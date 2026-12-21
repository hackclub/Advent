// Sends the Slack bot's queued messages (slack_messages), one at a time and
// a little apart, so a message to everyone keeps to Slack's limits. Once a
// minute it also checks whether a mission has just opened (announcement),
// whether it's 3pm somewhere (3pm reminders, and the 3pm email in
// src/lib/email.ts) or a mission closes soon (closing-soon reminders), and
// carries on with anything left queued after a restart. The middleware starts it on the first request.
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { db, slackMessages } from '../db';
import { allMissions, isLive } from './missions';
import { missionWindow, windowState } from './schedule';
import { postMessage } from './slack';
import { kickEmails, queueAfternoonEmails, requeueStuckEmails } from './email';
import { CLOSING_SOON, messageBlocks, queueAfternoonReminders, queueAnnouncement, queueReminders } from './slackMessages';

/** Time between messages: Slack allows about one a second per conversation,
 *  with short bursts; this keeps well inside that overall. */
const GAP = 700;
/** Tries before a message that couldn't reach Slack is given up on. */
const MAX_ATTEMPTS = 3;
/** Slack errors that won't go away by trying again. Anything else (a
 *  timeout, Slack being down) is tried again later. */
const RETRYABLE = new Set(['ratelimited', 'internal_error', 'fatal_error', 'service_unavailable', 'request_timeout']);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// kept on globalThis so the dev server's reloads don't start a second one
const state = ((globalThis as { __adventSlack?: { draining: boolean; started: boolean } }).__adventSlack ??= {
  draining: false,
  started: false,
});

/** Takes the oldest queued message for sending (skipping any another
 *  worker has), or null when the queue is empty. */
async function claimNext() {
  const next = db
    .select({ id: slackMessages.id })
    .from(slackMessages)
    .where(eq(slackMessages.status, 'queued'))
    .orderBy(asc(slackMessages.createdAt))
    .limit(1)
    .for('update', { skipLocked: true });
  const [message] = await db
    .update(slackMessages)
    .set({ status: 'sending', attempts: sql`${slackMessages.attempts} + 1` })
    .where(inArray(slackMessages.id, next))
    .returning();
  return message ?? null;
}

async function sendOne(message: NonNullable<Awaited<ReturnType<typeof claimNext>>>): Promise<number> {
  let result;
  try {
    result = await postMessage(message.channel, message.text, messageBlocks(message.text, message.footer) ?? undefined);
  } catch (error) {
    result = { ok: false as const, error: `Couldn't reach Slack: ${error instanceof Error ? error.message : error}` };
  }
  if (result.ok) {
    await db
      .update(slackMessages)
      .set({ status: 'sent', slackTs: result.ts, error: null, sentAt: new Date() })
      .where(eq(slackMessages.id, message.id));
    return GAP;
  }
  const retry = (RETRYABLE.has(result.error) || result.error.startsWith("Couldn't reach")) && message.attempts < MAX_ATTEMPTS;
  // being rate limited isn't the message's fault: it doesn't use up a try
  const rateLimited = result.error === 'ratelimited';
  await db
    .update(slackMessages)
    .set({
      status: retry || rateLimited ? 'queued' : 'failed',
      error: result.error,
      ...(rateLimited ? { attempts: message.attempts - 1 } : {}),
    })
    .where(eq(slackMessages.id, message.id));
  if (rateLimited) return (('retryAfter' in result && result.retryAfter) || 30) * 1000;
  return retry ? 5000 : GAP;
}

/** Starts sending whatever is queued, if it isn't already. Returns at once. */
export function kickQueue(): void {
  if (state.draining) return;
  state.draining = true;
  (async () => {
    for (let message = await claimNext(); message; message = await claimNext()) {
      await sleep(await sendOne(message));
    }
  })()
    .catch((error) => console.error(`[slack] the queue stopped: ${error}`))
    .finally(() => {
      state.draining = false;
    });
}

/** Mission openings and reminders, when they're on. */
async function checkMissions(): Promise<void> {
  const now = new Date();
  for (const m of await allMissions()) {
    if (!isLive(m)) continue;
    const w = missionWindow(m.date);
    if (windowState(w, now) !== 'open') continue;
    // announce in its first 2 hours only (counted from its release, if it
    // was held past its opening), so turning announcements on late in a
    // day doesn't post about a mission that opened long ago
    const opened = Math.max(w.start.getTime(), m.releasedAt?.getTime() ?? 0);
    if (now.getTime() - opened < 2 * 3600_000) await queueAnnouncement(m.day, m.title);
    await queueAfternoonReminders(m.day, m.title, w, now);
    // a problem with email mustn't hold up the Slack reminders
    await queueAfternoonEmails(m.day, m.title, w, now).catch((error) => console.error(`[email] 3pm emails failed: ${error}`));
    const left = w.end.getTime() - now.getTime();
    if (left <= CLOSING_SOON && left > 15 * 60_000) await queueReminders(m.day, m.title, Math.ceil(left / 3600_000));
  }
}

/** Starts the worker (once per server). */
export function startSlackWorker(): void {
  if (state.started) return;
  state.started = true;
  // anything left "sending" when the server last stopped goes back in the queue
  db.update(slackMessages)
    .set({ status: 'queued' })
    .where(and(eq(slackMessages.status, 'sending')))
    .then(() => kickQueue())
    .catch((error) => console.error(`[slack] couldn't start: ${error}`));
  requeueStuckEmails()
    .then(() => kickEmails())
    .catch((error) => console.error(`[email] couldn't start: ${error}`));
  setInterval(() => {
    checkMissions()
      .catch((error) => console.error(`[slack] mission check failed: ${error}`))
      .finally(() => {
        kickQueue();
        kickEmails();
      });
  }, 60_000).unref();
}

/** Sends a failed message (or every failed one in a batch) again. */
export async function retryFailed(where: { id?: string; batchId?: string }): Promise<void> {
  const target = where.id ? eq(slackMessages.id, where.id) : where.batchId ? eq(slackMessages.batchId, where.batchId) : undefined;
  if (!target) return;
  await db
    .update(slackMessages)
    .set({ status: 'queued', error: null, attempts: 0 })
    .where(and(target, eq(slackMessages.status, 'failed')));
  kickQueue();
}

/** Stops a batch: whatever of it hasn't gone yet won't be sent. */
export async function cancelBatch(batchId: string): Promise<void> {
  await db
    .update(slackMessages)
    .set({ status: 'failed', error: 'Cancelled' })
    .where(and(eq(slackMessages.batchId, batchId), eq(slackMessages.status, 'queued')));
}
