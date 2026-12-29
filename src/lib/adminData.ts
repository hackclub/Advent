// What the organisers' pages (/admin) show: counts for the overview, and the
// submissions list's filters (shared with its CSV export).
import { and, asc, count, desc, eq, ilike, isNull, notInArray, or, sql, type SQL } from 'drizzle-orm';
import { db, submissions, users, type Submission } from '../db';
import { sendToAri } from './ari';
import { bonusWindow, MISSION_TIME_ZONE } from './schedule';

export type Status = Submission['status'];
export const STATUSES: Status[] = ['in_review', 'changes', 'approved', 'rejected'];
export const STATUS_LABEL: Record<Status, string> = {
  in_review: 'In review',
  changes: 'Changes asked',
  approved: 'Approved',
  rejected: 'Rejected',
};

/** Where a submission is with Ari. */
export function ariState(s: Pick<Submission, 'ariId' | 'ariError'>): 'sent' | 'failed' | 'unsent' {
  // an error after an ariId: Ari has it, but refused the last send (an update)
  if (s.ariError) return 'failed';
  return s.ariId ? 'sent' : 'unsent';
}

/** Not sent to Ari and still undecided. Ones approved or rejected here
 *  without an Ari ship (say, Ari refused a 0-minute ship) don't need sending. */
export const notInAri = and(isNull(submissions.ariId), notInArray(submissions.status, ['approved', 'rejected']))!;

// ---------- the submissions list's filters ----------

export const SORTS = {
  newest: 'Newest first',
  oldest: 'Oldest first',
  time: 'Most Hackatime',
} as const;
export type Sort = keyof typeof SORTS;

export interface Filters {
  /** a status, "ari" (not taken by Ari), or "" for all */
  status: Status | 'ari' | '';
  day: number | null;
  q: string;
  sort: Sort;
  page: number;
}

export const PAGE_SIZE = 50;

export function parseFilters(url: URL): Filters {
  const p = url.searchParams;
  const status = p.get('status') ?? '';
  const day = Number(p.get('day'));
  const sort = p.get('sort') ?? '';
  return {
    status: status === 'ari' || (STATUSES as string[]).includes(status) ? (status as Filters['status']) : '',
    day: Number.isInteger(day) && day > 0 ? day : null,
    q: (p.get('q') ?? '').trim().slice(0, 100),
    sort: sort in SORTS ? (sort as Sort) : 'newest',
    page: Math.max(1, Math.floor(Number(p.get('page')) || 1)),
  };
}

/** The list's address with some filters changed (page goes back to 1
 *  unless it's the one being changed). */
export function filterHref(base: string, f: Filters, change: Partial<Filters>): string {
  const next = { ...f, page: 1, ...change };
  const p = new URLSearchParams();
  if (next.status) p.set('status', next.status);
  if (next.day) p.set('day', String(next.day));
  if (next.q) p.set('q', next.q);
  if (next.sort !== 'newest') p.set('sort', next.sort);
  if (next.page > 1) p.set('page', String(next.page));
  const query = p.toString();
  return query ? `${base}?${query}` : base;
}

/** Everything but the status: the status tabs count within these. */
function baseWhere(f: Filters): SQL[] {
  const where: SQL[] = [];
  if (f.day) where.push(eq(submissions.day, f.day));
  if (f.q) {
    const like = `%${f.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    where.push(
      or(
        ilike(users.name, like),
        ilike(users.email, like),
        ilike(users.slackId, like),
        ilike(users.githubUsername, like),
        ilike(submissions.codeUrl, like),
        ilike(submissions.ariId, like),
      )!,
    );
  }
  return where;
}

function statusWhere(status: Filters['status']): SQL | undefined {
  if (status === 'ari') return notInAri;
  if (status) return eq(submissions.status, status);
  return undefined;
}

const ORDER = {
  newest: [desc(submissions.submittedAt)],
  oldest: [asc(submissions.submittedAt)],
  time: [desc(submissions.hackatimeSeconds), desc(submissions.submittedAt)],
};

/** One page of submissions (or all of them, for the CSV) with their makers. */
export async function findSubmissions(f: Filters, opts: { all?: boolean } = {}) {
  const query = db
    .select({ s: submissions, u: users })
    .from(submissions)
    .innerJoin(users, eq(users.id, submissions.userId))
    .where(and(...baseWhere(f), statusWhere(f.status)))
    .orderBy(...ORDER[f.sort]);
  if (opts.all) return query;
  return query.limit(PAGE_SIZE).offset((f.page - 1) * PAGE_SIZE);
}

/** How many submissions each status tab holds, under the other filters. */
export async function tabCounts(f: Filters): Promise<Record<Filters['status'], number>> {
  const [row] = await db
    .select({
      all: count(),
      ari: sql<number>`count(*) filter (where ${submissions.ariId} is null)`.mapWith(Number),
      in_review: sql<number>`count(*) filter (where ${submissions.status} = 'in_review')`.mapWith(Number),
      changes: sql<number>`count(*) filter (where ${submissions.status} = 'changes')`.mapWith(Number),
      approved: sql<number>`count(*) filter (where ${submissions.status} = 'approved')`.mapWith(Number),
      rejected: sql<number>`count(*) filter (where ${submissions.status} = 'rejected')`.mapWith(Number),
    })
    .from(submissions)
    .innerJoin(users, eq(users.id, submissions.userId))
    .where(and(...baseWhere(f)));
  const { all, ...rest } = row;
  return { '': all, ...rest };
}

// ---------- the overview's numbers ----------

export interface DayStats {
  day: number;
  total: number;
  byStatus: Record<Status, number>;
  medianSeconds: number;
  withFeedback: number;
  /** how many were sent on the bonus day (sentOnBonusDay in schedule.ts) */
  bonus: number;
}

/** Submissions per mission, split by status, with the median Hackatime. */
export async function statsByDay(): Promise<Map<number, DayStats>> {
  const rows = await db
    .select({
      day: submissions.day,
      total: count(),
      in_review: sql<number>`count(*) filter (where ${submissions.status} = 'in_review')`.mapWith(Number),
      changes: sql<number>`count(*) filter (where ${submissions.status} = 'changes')`.mapWith(Number),
      approved: sql<number>`count(*) filter (where ${submissions.status} = 'approved')`.mapWith(Number),
      rejected: sql<number>`count(*) filter (where ${submissions.status} = 'rejected')`.mapWith(Number),
      median: sql<number>`coalesce(percentile_cont(0.5) within group (order by ${submissions.hackatimeSeconds}), 0)`.mapWith(Number),
      withFeedback: sql<number>`count(*) filter (where coalesce(${submissions.guideFeedback}, '') <> '')`.mapWith(Number),
      bonus: sql<number>`count(*) filter (where ${submissions.windowEnd} > ${bonusWindow().start.toISOString()}::timestamptz)`.mapWith(Number),
    })
    .from(submissions)
    .groupBy(submissions.day);
  return new Map(
    rows.map((r) => [
      r.day,
      {
        day: r.day,
        total: r.total,
        byStatus: { in_review: r.in_review, changes: r.changes, approved: r.approved, rejected: r.rejected },
        medianSeconds: Math.round(r.median),
        withFeedback: r.withFeedback,
        bonus: r.bonus,
      },
    ]),
  );
}

export interface Totals {
  submissions: number;
  last24h: number;
  makers: number;
  users: number;
  unsent: number;
  hackatimeSeconds: number;
}

export async function totals(): Promise<Totals> {
  const [s] = await db
    .select({
      submissions: count(),
      last24h: sql<number>`count(*) filter (where ${submissions.submittedAt} > now() - interval '24 hours')`.mapWith(Number),
      makers: sql<number>`count(distinct ${submissions.userId})`.mapWith(Number),
      unsent: sql<number>`count(*) filter (where ${notInAri})`.mapWith(Number),
      hackatimeSeconds: sql<number>`coalesce(sum(${submissions.hackatimeSeconds}), 0)`.mapWith(Number),
    })
    .from(submissions);
  const [u] = await db.select({ users: count() }).from(users);
  return { ...s, users: u.users };
}

/** Submissions in each of the last 24 hours, oldest first. */
export async function lastDayByHour(): Promise<{ hour: Date; count: number }[]> {
  const rows = await db.execute<{ hour: string; count: number }>(sql`
    select date_trunc('hour', ${submissions.submittedAt}) as hour, count(*)::int as count
    from ${submissions}
    where ${submissions.submittedAt} > date_trunc('hour', now()) - interval '23 hours'
    group by 1`);
  const found = new Map(rows.map((r) => [new Date(r.hour).getTime(), Number(r.count)]));
  const now = new Date();
  now.setUTCMinutes(0, 0, 0);
  return Array.from({ length: 24 }, (_, i) => {
    const hour = new Date(now.getTime() - (23 - i) * 3600_000);
    return { hour, count: found.get(hour.getTime()) ?? 0 };
  });
}

// ---------- shared bits ----------

/** "Send to Ari" (resend) and "Send to Ari again" (reship) buttons, wherever
 *  they are. Resolves true if the form held one. */
export async function handleAriAction(form: FormData): Promise<boolean> {
  const resend = String(form.get('resend') ?? '');
  if (resend) await sendToAri(resend);
  // rejected ones (such as CAD missions Ari auto-rejected before it got a
  // repo it could clone) go back to in_review once Ari takes them
  const reship = String(form.get('reship') ?? '');
  if (reship) await sendToAri(reship, { reopen: true });
  return Boolean(resend || reship);
}

const etFormat = new Intl.DateTimeFormat('en-US', {
  timeZone: MISSION_TIME_ZONE,
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
});

/** "Dec 15, 3:04 PM ET" */
export function formatEt(date: Date): string {
  return `${etFormat.format(date)} ET`;
}

/** "5m ago", "3h ago", "2d ago" */
export function ago(date: Date, now = Date.now()): string {
  const minutes = Math.max(0, Math.round((now - date.getTime()) / 60_000));
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

/** "3h 12m" until a moment */
export function until(date: Date, now = Date.now()): string {
  const minutes = Math.max(0, Math.round((date.getTime() - now) / 60_000));
  const h = Math.floor(minutes / 60);
  return h ? `${h}h ${minutes % 60}m` : `${minutes}m`;
}

/** Quotes a value for CSV (and stops spreadsheets treating it as a formula). */
export function csvCell(value: string): string {
  const safe = /^[=+\-@]/.test(value) ? `'${value}` : value;
  return `"${safe.replaceAll('"', '""')}"`;
}
