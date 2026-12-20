// Copies every user to a Users table in Airtable, where staff look at
// program data, every 5 minutes, the way Fallen does (AirtableUsers there),
// and every submission to a Submissions table for review (further down).
//
// The table is filled through Airtable's Sync API: each upload is the whole
// table as CSV, and Airtable adds, updates and (with the table's default
// deletion setting) removes records to match it, keyed on ID (Advent's user
// id). Set it up once in Airtable as a Sync API table with ID as its unique
// field; its sync settings show the sync id (AIRTABLE_USERS_SYNC_ID). A
// user deleted here drops out of Airtable on the next upload. Tokens never
// leave the app. https://airtable.com/developers/web/api/post-sync-api-endpoint
//
// AIRTABLE_API_KEY is a personal access token with data.records:write and
// schema.bases:write on AIRTABLE_BASE_ID. Unset, nothing is synced.
import {
  AIRTABLE_API_KEY,
  AIRTABLE_BASE_ID,
  AIRTABLE_SUBMISSIONS_TABLE,
  AIRTABLE_USERS_SYNC_ID,
  AIRTABLE_USERS_TABLE,
} from 'astro:env/server';
import { asc, eq, inArray, sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { airtableSubmissions, clubMembers, clubs, db, missions, modelFiles, submissions, users } from '../db';
import { ariUrl } from './ari';
import { hackatimeUserId } from './hackatime';
import { addressShared, fetchIdentity, type HcaIdentity } from './hca';

/** Airtable takes 10k rows and 2 MB per upload; anything bigger is refused
 *  here rather than half synced. */
const MAX_ROWS = 10_000;
const MAX_BYTES = 2 * 1024 * 1024;
const EVERY = 5 * 60_000;
/** The Advent mailing list in Loops, which every user who isn't banned is added to. */
const ADVENT_LOOPS_LIST = 'cmxqlp60e0ukw0kybaqkif4z0';

type Cell = string | number | boolean | null | undefined | string[];
type Row = Record<string, Cell>;

export const airtableConfigured = () => Boolean(AIRTABLE_API_KEY && AIRTABLE_BASE_ID && AIRTABLE_USERS_SYNC_ID);

// ---------- the Sync API ----------

/** RFC 4180: a cell with a comma, quote or line break is quoted, with quotes
 *  doubled. Arrays become a multiple select. */
function csvCell(value: Cell): string {
  const text = Array.isArray(value) ? value.join(',') : value == null ? '' : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function csv(rows: Row[]): string {
  const header = Object.keys(rows[0]);
  return [header, ...rows.map((row) => header.map((key) => row[key]))]
    .map((cells) => cells.map((cell) => csvCell(cell as Cell)).join(',') + '\n')
    .join('');
}

/** Uploads the whole table. Rows are objects with the same keys, which
 *  become the column names. A failed connection is tried a couple more
 *  times; since each upload is the whole table, sending again is safe. */
async function syncTable(table: string, syncId: string, rows: Row[]): Promise<void> {
  if (rows.length > MAX_ROWS) throw new Error(`Airtable sync of ${table} has ${rows.length} rows, over ${MAX_ROWS}`);
  const body = csv(rows);
  const bytes = Buffer.byteLength(body);
  if (bytes > MAX_BYTES) throw new Error(`Airtable sync of ${table} is ${bytes} bytes, over ${MAX_BYTES}`);

  const url = `https://api.airtable.com/v0/${AIRTABLE_BASE_ID}/${encodeURIComponent(table)}/sync/${encodeURIComponent(syncId)}`;
  for (let attempt = 1; ; attempt++) {
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${AIRTABLE_API_KEY}`, 'Content-Type': 'text/csv' },
        body,
        signal: AbortSignal.timeout(60_000),
      });
    } catch (error) {
      if (attempt >= 3) throw error;
      await new Promise((resolve) => setTimeout(resolve, 2 ** attempt * 1000));
      continue;
    }
    if (!res.ok) throw new Error(`Airtable sync of ${table} failed: ${res.status} ${(await res.text()).slice(0, 300)}`);
    return;
  }
}

// ---------- users ----------

const iso = (date: Date | string | null | undefined) => (date ? new Date(date).toISOString() : null);

export async function userRows(): Promise<Row[]> {
  const people = await db.select().from(users).orderBy(asc(users.createdAt));
  const stats = await db
    .select({
      userId: submissions.userId,
      total: sql<number>`count(*)::int`,
      approved: sql<number>`count(*) filter (where ${submissions.status} = 'approved')::int`,
      inReview: sql<number>`count(*) filter (where ${submissions.status} = 'in_review')::int`,
      changes: sql<number>`count(*) filter (where ${submissions.status} = 'changes')::int`,
      rejected: sql<number>`count(*) filter (where ${submissions.status} = 'rejected')::int`,
      seconds: sql<number>`coalesce(sum(${submissions.hackatimeSeconds}), 0)::int`,
      approvedSeconds: sql<number>`coalesce(sum(${submissions.hackatimeSeconds}) filter (where ${submissions.status} = 'approved'), 0)::int`,
      days: sql<number[]>`array_agg(${submissions.day} order by ${submissions.day})`,
      approvedDays: sql<number[] | null>`array_agg(${submissions.day} order by ${submissions.day}) filter (where ${submissions.status} = 'approved')`,
      first: sql<string | null>`min(${submissions.submittedAt})`,
      firstApproved: sql<string | null>`min(${submissions.reviewedAt}) filter (where ${submissions.status} = 'approved')`,
      last: sql<string | null>`max(${submissions.submittedAt})`,
    })
    .from(submissions)
    .groupBy(submissions.userId);
  const byUser = new Map(stats.map((s) => [s.userId, s]));

  return people.map((user) => {
    const s = byUser.get(user.id);
    return {
      ID: user.id,
      Name: user.name,
      Email: user.email,
      'HCA ID': user.hcaId,
      'Slack ID': user.slackId,
      'GitHub Username': user.githubUsername,
      Timezone: user.timezone,
      'Verification Status': user.verificationStatus,
      'YSWS Eligible': user.yswsEligible,
      Banned: Boolean(user.bannedAt),
      'Address Shared': addressShared(user),
      Submissions: s?.total ?? 0,
      Approved: s?.approved ?? 0,
      'In Review': s?.inReview ?? 0,
      'Changes Requested': s?.changes ?? 0,
      Rejected: s?.rejected ?? 0,
      Days: (s?.days ?? []).map((day) => `Day ${day}`),
      'Approved Days': (s?.approvedDays ?? []).map((day) => `Day ${day}`),
      Hours: Math.round(((s?.seconds ?? 0) / 3600) * 100) / 100,
      'Approved Hours': Math.round(((s?.approvedSeconds ?? 0) / 3600) * 100) / 100,
      'First Submission At': iso(s?.first),
      'Last Submission At': iso(s?.last),
      'Muted Messages': user.slackMuted,
      'Signed Up At': iso(user.createdAt),
      // Hack Club's Email Tools copies these to the person's Loops contact
      // (matched on Email): "Loops - x" sets the property x (left alone
      // when empty), and "Loops List - ..." adds them to that mailing list,
      // never re-subscribing someone who left it.
      // https://github.com/hackclub/email-tools
      'Loops - adventSignedUpAt': iso(user.createdAt),
      'Loops - adventFirstSubmittedAt': iso(s?.first),
      'Loops - adventLastSubmittedAt': iso(s?.last),
      'Loops - adventFirstApprovedAt': iso(s?.firstApproved),
      'Loops List - Advent': user.bannedAt ? null : ADVENT_LOOPS_LIST,
    };
  });
}

/** Uploads every user. Returns how many went. */
export async function syncUsers(): Promise<number> {
  const rows = await userRows();
  if (rows.length) await syncTable(AIRTABLE_USERS_TABLE, AIRTABLE_USERS_SYNC_ID!, rows);
  return rows.length;
}

// ---------- submissions, for review ----------
//
// The Submissions table is an ordinary table (not a Sync API one), because
// reviewers write in it and it holds the screenshot as an attachment: one
// record per person per day, with what Unified YSWS needs (field names are
// Unified's). The sync only writes the fields below; the reviewer's ones
// (Override Hours Spent, the justification fields...) are never touched.
// Records are matched on Submission Key ("<user id>:<day>"), so sending a day
// again after Undo ship updates the same record. A submission taken back is
// marked Withdrawn rather than deleted, keeping anything a reviewer wrote.
// What was last sent is kept in airtable_submissions, so each sync sends
// only what changed. The address (and name, and birthday when Hack Club Auth
// gives it) is read from Hack Club Auth with the person's own token.

const SITE = 'https://advent.hackclub.com';
const STATUS = { in_review: 'In Review', changes: 'Changes Requested', approved: 'Approved', rejected: 'Rejected' } as const;
/** Airtable allows 5 requests a second on a base */
const PAUSE = 250;
const IDENTITY_TTL = 6 * 60 * 60_000;

const absolute = (url: string | null | undefined) => (url ? new URL(url, SITE).toString() : null);
const hours = (seconds: number) => Math.round((seconds / 3600) * 100) / 100;
const usDate = (date: Date) =>
  date.toLocaleDateString('en-US', { timeZone: 'America/New_York', year: 'numeric', month: 'numeric', day: 'numeric' });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Hack Club Auth identities by user id: null when their token no longer
 *  works. Kept a few hours, on globalThis so the dev server's reloads keep it. */
const identities = ((globalThis as { __adventIdentities?: Map<string, { at: number; identity: HcaIdentity | null }> })
  .__adventIdentities ??= new Map());

/** Their identity, or undefined when Hack Club Auth couldn't be asked right
 *  now (their records then wait for the next sync rather than lose their
 *  address). */
async function identityOf(user: { id: string; hcaToken: string | null }): Promise<HcaIdentity | null | undefined> {
  if (!user.hcaToken) return null;
  const known = identities.get(user.id);
  if (known && Date.now() - known.at < IDENTITY_TTL) return known.identity;
  try {
    const identity = await fetchIdentity(user.hcaToken);
    identities.set(user.id, { at: Date.now(), identity });
    return identity;
  } catch (error) {
    // a token that's expired or revoked: there's nothing more to read
    if (/failed: 40[13]/.test(String(error))) {
      identities.set(user.id, { at: Date.now(), identity: null });
      return null;
    }
    console.error(`[airtable] Hack Club Auth identity for ${user.id} failed: ${error}`);
    return known?.identity ?? undefined;
  }
}

/** Runs fn over items, a few at a time. */
async function eachLimited<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) await fn(items[next++]);
    }),
  );
}

function missionType(m: { cad: boolean; game: boolean; hardware: boolean; slackBot: boolean }) {
  return m.cad ? 'CAD' : m.hardware ? 'Hardware' : m.slackBot ? 'Slack Bot' : m.game ? 'Game' : 'Software';
}

/** Every submission as the Submissions table's fields (no Screenshot: that's
 *  attached separately), keyed on Submission Key. Submissions whose person
 *  couldn't be looked up right now are left out. */
export async function submissionRows(): Promise<Map<string, { fields: Row; screenshot: string | null }>> {
  const rows = await db
    .select({ s: submissions, u: users, m: missions })
    .from(submissions)
    .innerJoin(users, eq(users.id, submissions.userId))
    .innerJoin(missions, eq(missions.day, submissions.day))
    .orderBy(asc(submissions.day), asc(submissions.submittedAt));

  const ids = rows.map((r) => r.s.id);
  const files = ids.length
    ? await db
        .select({ submissionId: modelFiles.submissionId, name: modelFiles.name })
        .from(modelFiles)
        .where(inArray(modelFiles.submissionId, ids))
    : [];
  const filesOf = new Map<string, string[]>();
  for (const f of files) filesOf.set(f.submissionId!, [...(filesOf.get(f.submissionId!) ?? []), f.name]);

  const memberships = await db
    .select({ userId: clubMembers.userId, name: clubs.name })
    .from(clubMembers)
    .innerJoin(clubs, eq(clubs.id, clubMembers.clubId));
  const clubsOf = new Map<string, string[]>();
  for (const c of memberships) clubsOf.set(c.userId, [...(clubsOf.get(c.userId) ?? []), c.name]);

  // each person once: their Hack Club Auth identity and Hackatime ID
  const people = [...new Map(rows.map((r) => [r.u.id, r.u])).values()];
  const identity = new Map<string, HcaIdentity | null | undefined>();
  const hackatime = new Map<string, number | null | undefined>();
  await eachLimited(people, 4, async (u) => {
    identity.set(u.id, await identityOf(u));
    hackatime.set(u.id, u.slackId ? await hackatimeUserId(u.slackId).catch(() => undefined) : null);
  });

  const out = new Map<string, { fields: Row; screenshot: string | null }>();
  for (const { s, u, m } of rows) {
    const who = identity.get(u.id);
    const htId = hackatime.get(u.id);
    if (who === undefined || htId === undefined) continue; // try again next time
    const address = who?.addresses?.find((a) => a.primary) ?? who?.addresses?.[0];
    const [first, ...rest] = (u.name ?? '').trim().split(/\s+/);
    const firstName = who?.first_name ?? address?.first_name ?? first ?? null;
    const lastName = who?.last_name ?? address?.last_name ?? (rest.join(' ') || null);
    const birthday = (who as { birthday?: string } | null)?.birthday ?? null;
    const lastDay = new Date(s.windowEnd.getTime() - 1);
    const range = `${usDate(s.windowStart)}-${usDate(lastDay)}`;
    // the same links Ari is given: CAD designs are served as a git repo here,
    // the design's own page is what can be looked at; hardware has no demo
    const codeUrl = m.cad ? `${SITE}/git/${s.id}.git` : s.codeUrl;
    const playableUrl = m.cad || m.hardware ? s.codeUrl : s.demoUrl;
    const check = s.featureCheck;

    out.set(`${u.id}:${s.day}`, {
      screenshot: absolute(s.screenshotUrl),
      fields: {
        Project: `Day ${s.day} · ${[firstName, lastName].filter(Boolean).join(' ') || u.email || u.id}`,
        Status: STATUS[s.status],
        Day: s.day,
        Mission: m.title,
        'Mission Type': missionType(m),
        'Code URL': codeUrl,
        'Playable URL': playableUrl,
        Description: s.description,
        'Hours Tracked': hours(s.hackatimeSeconds),
        'Hackatime Project Name(s) and Date Range(s)': s.hackatimeProjects.map((p) => `${p} ${range}`).join(', ') || null,
        'Submitter Hackatime ID': htId == null ? null : String(htId),
        'Time Waiver': s.timeWaiver,
        'Guide Track': s.guideTrack,
        'What They Made Their Own': s.twist,
        'Onshape Links': s.sourceUrls.join('\n') || null,
        'CAD Files': filesOf.get(s.id)?.join('\n') ?? null,
        'Bot Link': s.botLink,
        'Bot Features': s.botFeatures,
        'On Nest': Boolean(s.onNest),
        'Feature Check': check
          ? [`${check.status}: ${check.reason}`, ...(check.features ?? []).map((f) => `${f.confirmed ? '✓' : '✗'} ${f.name} (${f.file})`)].join('\n')
          : null,
        'First Name': firstName,
        'Last Name': lastName,
        Email: u.email,
        Birthday: birthday,
        'Address (Line 1)': address?.line_1 ?? null,
        'Address (Line 2)': address?.line_2 ?? null,
        City: address?.city ?? null,
        'State / Province': address?.state ?? null,
        Country: address?.country ?? null,
        'ZIP / Postal Code': address?.postal_code ?? null,
        'Slack ID': u.slackId,
        'GitHub Username': u.githubUsername,
        Club: clubsOf.get(u.id)?.join(', ') ?? null,
        'Verification Status': u.verificationStatus,
        'YSWS Eligible': u.yswsEligible,
        Banned: Boolean(u.bannedAt),
        Timezone: u.timezone,
        'Guide Feedback': s.guideFeedback,
        'Review Note': s.reviewNote,
        'Submitted At': iso(s.submittedAt),
        'Reviewed At': iso(s.reviewedAt),
        'Window Start': iso(s.windowStart),
        'Window End': iso(s.windowEnd),
        'Advent Admin': `${SITE}/admin/submissions/${s.id}`,
        'Ari Review': s.ariId ? ariUrl(s.ariId) : null,
        'Submission ID': s.id,
        'User ID': u.id,
        'Submission Key': `${u.id}:${s.day}`,
      },
    });
  }
  return out;
}

/** One request to the Submissions table (PATCH: update or upsert). */
async function patchSubmissions(body: object): Promise<{ id: string; fields: Row }[]> {
  const url = `https://api.airtable.com/v0/${AIRTABLE_BASE_ID}/${encodeURIComponent(AIRTABLE_SUBMISSIONS_TABLE)}`;
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(url, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${AIRTABLE_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...body, typecast: true }),
      signal: AbortSignal.timeout(60_000),
    }).catch((error) => error as Error);
    // too many requests (or no answer): wait and send it again
    if ((res instanceof Error || res.status === 429 || res.status >= 500) && attempt < 4) {
      await sleep(attempt * 30_000);
      continue;
    }
    if (res instanceof Error) throw res;
    if (!res.ok) throw new Error(`Airtable submissions sync failed: ${res.status} ${(await res.text()).slice(0, 300)}`);
    return ((await res.json()) as { records: { id: string; fields: Row }[] }).records;
  }
}

/** Sends the submissions that changed since the last sync. Returns how many went. */
export async function syncSubmissions(): Promise<number> {
  const current = await submissionRows();
  const sent = new Map((await db.select().from(airtableSubmissions)).map((r) => [r.key, r]));

  const changed: { key: string; fields: Row; hash: string; screenshot: string | null }[] = [];
  for (const [key, row] of current) {
    const hash = createHash('sha256').update(JSON.stringify([row.fields, row.screenshot])).digest('base64url');
    const before = sent.get(key);
    if (before?.hash === hash) continue;
    const fields = { ...row.fields };
    // attached only when it's new: Airtable copies the file each time
    if (row.screenshot && row.screenshot !== before?.screenshotUrl) fields.Screenshot = [{ url: row.screenshot }] as never;
    changed.push({ key, fields, hash, screenshot: row.screenshot });
  }
  // taken back (Undo ship) or their account deleted
  const gone = [...sent.values()].filter((r) => !current.has(r.key) && r.hash !== 'withdrawn');

  for (let i = 0; i < changed.length; i += 10) {
    const batch = changed.slice(i, i + 10);
    const records = await patchSubmissions({
      performUpsert: { fieldsToMergeOn: ['Submission Key'] },
      records: batch.map((c) => ({ fields: c.fields })),
    });
    for (const record of records) {
      const c = batch.find((b) => b.key === record.fields['Submission Key'])!;
      const state = { recordId: record.id, hash: c.hash, screenshotUrl: c.screenshot, updatedAt: new Date() };
      await db
        .insert(airtableSubmissions)
        .values({ key: c.key, ...state })
        .onConflictDoUpdate({ target: airtableSubmissions.key, set: state });
    }
    await sleep(PAUSE);
  }
  for (let i = 0; i < gone.length; i += 10) {
    const batch = gone.slice(i, i + 10);
    await patchSubmissions({ records: batch.map((r) => ({ id: r.recordId, fields: { Status: 'Withdrawn' } })) });
    await db
      .update(airtableSubmissions)
      // the screenshot isn't sent again unless it changes when they resend
      .set({ hash: 'withdrawn', updatedAt: new Date() })
      .where(inArray(airtableSubmissions.key, batch.map((r) => r.key)));
    await sleep(PAUSE);
  }
  return changed.length + gone.length;
}

// ---------- every 5 minutes ----------

// kept on globalThis so the dev server's reloads don't start a second one
const state = ((globalThis as { __adventAirtable?: { started: boolean; running: boolean } }).__adventAirtable ??= {
  started: false,
  running: false,
});

function tick(): void {
  if (state.running) return;
  state.running = true;
  syncUsers()
    .catch((error) => console.error(`[airtable] users sync failed: ${error}`))
    .then(() => syncSubmissions())
    .catch((error) => console.error(`[airtable] submissions sync failed: ${error}`))
    .finally(() => {
      state.running = false;
    });
}

/** Starts the sync (once per server), if Airtable is set up. */
export function startAirtableSync(): void {
  if (state.started || !airtableConfigured()) return;
  state.started = true;
  tick();
  setInterval(tick, EVERY).unref();
}
