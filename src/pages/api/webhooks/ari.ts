// Ari calls this when a review changes. Set its URL in Ari to
// https://advent.hackclub.com/api/webhooks/ari
import type { APIRoute } from 'astro';
import { Ari, type AriWebhookEvent } from '@hackclub/ari';
import { ARI_WEBHOOK_SECRET } from 'astro:env/server';
import { eq } from 'drizzle-orm';
import { ariDeliveries, db, submissions } from '../../../db';
import { readBody } from '../../../lib/body';
import { queueSubmissionMessage, reviewKind } from '../../../lib/slackMessages';
import { kickQueue } from '../../../lib/slackQueue';

export const prerender = false;

type Status = (typeof submissions.$inferSelect)['status'];

// Advent's submission IDs (what we send Ari as external_id) are UUIDs
const SUBMISSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const decisions: Partial<Record<AriWebhookEvent['event'], Status>> = {
  'review.approved': 'approved',
  'review.changes': 'changes',
  'review.rejected': 'rejected',
  // a decision was undone: back to waiting
  'review.reverted': 'in_review',
  'review.requeued': 'in_review',
};

const UNFIXABLE = /over 18|banned on Hackatime/i;

/** Whether Ari rejected it by itself, with no person deciding: say, a repo it
 *  couldn't clone because it's private. Those are things the participant can
 *  fix, so on Advent they're "changes" (they can send it again, even after
 *  the mission's day) and not a final "rejected". Ari's own reviewer shows up
 *  as system@ari, or as no reviewer at all. */
function automatic(review: {
  reviewer: { email: string } | null;
  audit_note?: string;
  note_to_maker?: string | null;
}): boolean {
  // except the ones sending it again can't fix: they're over 18, or banned
  // on Hackatime. Those stay rejected, so they aren't told to "fix it".
  if (UNFIXABLE.test(review.note_to_maker ?? '')) return false;
  return (
    !review.reviewer ||
    review.reviewer.email.toLowerCase().endsWith('@ari') ||
    /^auto-rejected/i.test(review.audit_note ?? '')
  );
}

const handler = ARI_WEBHOOK_SECRET
  ? Ari.webhooks.createHandler({
      secret: ARI_WEBHOOK_SECRET,
      async on_event(event, { delivery_id }) {
        const name = event.event === 'unknown' ? event.event_name : event.event;
        await db.transaction(async (tx) => {
          // a delivery Ari resends after a timeout is only applied once
          const fresh = await tx
            .insert(ariDeliveries)
            .values({ deliveryId: delivery_id, event: name })
            .onConflictDoNothing()
            .returning();
          if (!fresh.length || event.event === 'unknown') return;
          // not one of ours, such as the test event Ari sends from its settings
          // (external_id "test-ping"): note it and say thanks, nothing to update
          if (!SUBMISSION_ID.test(event.external_id)) {
            console.info(`[ari] ${name} for ${event.external_id}, which isn't an Advent submission: ignored`);
            return;
          }

          let status = decisions[event.event];
          if (event.event === 'review.rejected' && automatic(event.review)) {
            console.info(`[ari] ${event.external_id} was rejected automatically: saved as changes so they can fix it`);
            status = 'changes';
          }
          if (status) {
            const note = 'review' in event ? event.review.note_to_maker || null : null;
            const updated = await tx
              .update(submissions)
              .set({
                status,
                ariId: event.id,
                reviewNote: status === 'in_review' ? null : note,
                reviewedAt: status === 'in_review' ? null : new Date(),
              })
              .where(eq(submissions.id, event.external_id))
              .returning({ id: submissions.id });
            if (!updated.length) console.warn(`[ari] ${name} for unknown submission ${event.external_id}`);
            // DM them the decision (if that message is on at /admin/slack),
            // queued with the change so it's sent exactly once
            const kind = reviewKind(status);
            if (updated.length && kind) await queueSubmissionMessage(kind, event.external_id, tx);
          } else if (event.event === 'review.fraud' && event.fraud.verdict === 'failed') {
            console.warn('[ari] fraud check failed', event.external_id, event.fraud.checks);
          }
        });
        kickQueue();
      },
    })
  : null;

// Anyone can POST here, and the signature can only be checked once the whole
// body is read, so only this much is. Ari's events are a few KB
const MAX_BYTES = 1024 * 1024;

export const POST: APIRoute = async ({ request }) => {
  if (!handler) return new Response('Ari webhooks are not set up', { status: 503 });
  const body = await readBody(request, MAX_BYTES);
  if (!body) return Response.json({ error: 'Too big.' }, { status: 413 });
  return handler(new Request(request.url, { method: 'POST', headers: request.headers, body }));
};

// Ari only POSTs here. A GET is someone checking the address (a browser, an
// uptime check, or Ari testing the destination URL): just say it's here.
export const GET: APIRoute = () =>
  new Response('This is where Ari sends review updates (by POST).', {
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  });
