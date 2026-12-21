// Clubs on Advent. There's no signing a club up: when someone who leads or
// belongs to a club (as ClubAPI knows it) signs in, they're attached to it,
// and the club counts as on Advent. Only admins see this, at /admin/clubs.
//
// People are checked against ClubAPI when they sign in, and again when they
// use the platform if it's been a day, so leaving a club takes them off it.
// If ClubAPI is down nobody is removed.
import { and, count, countDistinct, eq, inArray, ne, not, notInArray, sql } from 'drizzle-orm';
import { clubMembers, clubs, db, submissions, users, type User } from '../db';
import { clubsEnabled, clubsFor } from './clubapi';

const DAY = 24 * 60 * 60_000;
// when each user was last checked (kept in memory: after a restart everyone
// is simply checked again)
const checked = new Map<string, number>();
// At most this many people are being looked up at once. After a deploy
// everyone signed in is due a check, and this stops that being a burst of
// requests to ClubAPI (and our database). People over the limit wait in a
// queue that works through them in the background, so they're checked
// shortly even if they never load another page.
const MAX_AT_ONCE = 3;
const MAX_WAITING = 5000;
let running = 0;
type Person = Pick<User, 'id' | 'slackId' | 'email'>;
// people who just signed in go first
const signedIn = new Map<string, Person>();
const waiting = new Map<string, Person>();

const due = (id: string) => Date.now() - (checked.get(id) ?? 0) >= DAY;

let swept = Date.now();
/** Forgets checks over a day old (hourly), so `checked` doesn't keep everyone. */
function forgetOld(): void {
  const now = Date.now();
  if (now - swept < 60 * 60_000) return;
  swept = now;
  for (const [id, at] of checked) if (now - at >= DAY) checked.delete(id);
}

/** Starts the next people in the queue, as many as there's room for. */
function startWaiting(): void {
  for (const [id, user] of signedIn) {
    if (running >= MAX_AT_ONCE) return;
    signedIn.delete(id);
    waiting.delete(id);
    void attach(user);
  }
  for (const [id, user] of waiting) {
    if (running >= MAX_AT_ONCE) return;
    waiting.delete(id);
    if (due(id)) void attach(user);   // (not if they were checked while waiting)
  }
}

/** Brings this person's club attachments up to date with ClubAPI. Never
 *  throws. `force` checks them even if they were checked today. */
export async function syncClubs(user: Person, force = false): Promise<void> {
  if (!clubsEnabled || (!user.slackId && !user.email)) return;
  forgetOld();
  if (!force && !due(user.id)) return;
  if (running >= MAX_AT_ONCE) {
    const queue = force ? signedIn : waiting;
    if (queue.size < MAX_WAITING) queue.set(user.id, user);
    return;
  }
  await attach(user);
}

async function attach(user: Person): Promise<void> {
  running++;
  // set first, so a slow or failing ClubAPI isn't asked again by every page
  // load (a failure is retried in an hour)
  checked.set(user.id, Date.now() - DAY + 60 * 60_000);
  try {
    const links = await clubsFor(user);
    if (!links) return;
    await db.transaction(async (tx) => {
      if (!links.length) {
        await tx.delete(clubMembers).where(eq(clubMembers.userId, user.id));
        return;
      }
      for (const link of links) {
        await tx
          .insert(clubs)
          .values({ id: link.id, name: link.name })
          .onConflictDoUpdate({ target: clubs.id, set: { name: link.name } });
        await tx
          .insert(clubMembers)
          .values({ clubId: link.id, userId: user.id, role: link.role })
          .onConflictDoUpdate({ target: [clubMembers.clubId, clubMembers.userId], set: { role: link.role } });
      }
      await tx
        .delete(clubMembers)
        .where(and(eq(clubMembers.userId, user.id), notInArray(clubMembers.clubId, links.map((l) => l.id))));
    });
    checked.set(user.id, Date.now());
  } catch (error) {
    console.error(`Couldn't update someone's clubs: ${error}`);
  } finally {
    running--;
    startWaiting();
  }
}

export interface ClubStats {
  id: string;
  name: string;
  members: number;
  leaders: number;
  /** members who've sent at least one submission */
  shipped: number;
  /** how many different days the club has a submission for */
  days: number;
  /** submissions sent, and how many a reviewer approved */
  submissions: number;
  approved: number;
  /** in review, or sent back for changes */
  waiting: number;
  /** time logged in those submissions */
  seconds: number;
}

/** Every club with someone on Advent, for /admin/clubs. */
export async function clubStats(): Promise<ClubStats[]> {
  const rows = await db
    .select({
      id: clubs.id,
      name: clubs.name,
      members: sql<number>`count(distinct ${clubMembers.userId})::int`,
      leaders: sql<number>`count(distinct ${clubMembers.userId}) filter (where ${clubMembers.role} <> 'member')::int`,
    })
    .from(clubs)
    .innerJoin(clubMembers, eq(clubMembers.clubId, clubs.id))
    .groupBy(clubs.id, clubs.name);
  // (someone is in a club once, so each of their submissions is counted
  // once per club they're in)
  const work = await db
    .select({
      clubId: clubMembers.clubId,
      shipped: sql<number>`count(distinct ${submissions.userId})::int`,
      days: sql<number>`count(distinct ${submissions.day})::int`,
      submissions: sql<number>`count(${submissions.id})::int`,
      approved: sql<number>`count(${submissions.id}) filter (where ${submissions.status} = 'approved')::int`,
      waiting: sql<number>`count(${submissions.id}) filter (where ${submissions.status} in ('in_review', 'changes'))::int`,
      seconds: sql<number>`coalesce(sum(${submissions.hackatimeSeconds}), 0)::int`,
    })
    .from(clubMembers)
    .innerJoin(submissions, eq(submissions.userId, clubMembers.userId))
    .groupBy(clubMembers.clubId);
  const byClub = new Map(work.map(({ clubId, ...w }) => [clubId, w]));
  const none = { shipped: 0, days: 0, submissions: 0, approved: 0, waiting: 0, seconds: 0 };
  return rows
    .map((r) => ({ ...r, ...(byClub.get(r.id) ?? none) }))
    .sort((a, b) => b.approved - a.approved || b.members - a.members || a.name.localeCompare(b.name));
}

export interface ClubTotals {
  /** people in any club, and how many of them have sent a submission */
  members: number;
  shipped: number;
  /** their submissions, by where the review is */
  inReview: number;
  changes: number;
  approved: number;
  rejected: number;
  /** time logged in their submissions */
  seconds: number;
}

/** People in any club and their submissions: each person (and each
 *  submission) once, however many clubs they're in. */
export async function clubTotals(): Promise<ClubTotals> {
  const inClub = db.selectDistinct({ userId: clubMembers.userId }).from(clubMembers);
  const status = (s: string) => sql<number>`count(*) filter (where ${submissions.status} = ${s})::int`;
  const [[{ members }], [work]] = await Promise.all([
    db.select({ members: countDistinct(clubMembers.userId) }).from(clubMembers),
    db
      .select({
        shipped: sql<number>`count(distinct ${submissions.userId})::int`,
        inReview: status('in_review'),
        changes: status('changes'),
        approved: status('approved'),
        rejected: status('rejected'),
        seconds: sql<number>`coalesce(sum(${submissions.hackatimeSeconds}), 0)::int`,
      })
      .from(submissions)
      .where(inArray(submissions.userId, inClub)),
  ]);
  return { members, ...work };
}

export interface ClubPerson {
  userId: string;
  name: string | null;
  email: string | null;
  slackId: string | null;
  club: string;
  role: string;
  submissions: number;
  approved: number;
  lastSubmittedAt: Date | null;
}

export const PEOPLE_LIMIT = 100;

export const ROLES = { leaders: 'Leaders', members: 'Members' } as const;
export const ACTIVITY = {
  shipped: 'Have shipped',
  never: 'Never shipped',
  in_review: 'In review',
  changes: 'Changes asked',
} as const;

export interface PeopleFilters {
  /** matches their name, email, Slack ID or club */
  q: string;
  role: keyof typeof ROLES | '';
  activity: keyof typeof ACTIVITY | '';
}

/** The people attached to clubs (one row per person per club), for
 *  /admin/clubs. */
export async function clubPeople(f: PeopleFilters): Promise<{ people: ClubPerson[]; total: number; distinct: number }> {
  const like = `%${f.q.replace(/[\\%_]/g, '\\$&')}%`;
  const sent = (status?: string) =>
    sql`exists (select 1 from ${submissions} where ${submissions.userId} = ${users.id}${status ? sql` and ${submissions.status} = ${status}` : sql``})`;
  const where = and(
    f.q
      ? sql`(${users.name} ilike ${like} or ${users.email} ilike ${like} or ${users.slackId} ilike ${like} or ${clubs.name} ilike ${like})`
      : undefined,
    f.role === 'leaders' ? ne(clubMembers.role, 'member') : f.role === 'members' ? eq(clubMembers.role, 'member') : undefined,
    f.activity === 'shipped' ? sent()
      : f.activity === 'never' ? not(sent())
      : f.activity ? sent(f.activity)
      : undefined,
  );
  const [{ total, distinct }] = await db
    .select({ total: count(), distinct: countDistinct(clubMembers.userId) })
    .from(clubMembers)
    .innerJoin(users, eq(users.id, clubMembers.userId))
    .innerJoin(clubs, eq(clubs.id, clubMembers.clubId))
    .where(where);
  const people = await db
    .select({
      userId: users.id,
      name: users.name,
      email: users.email,
      slackId: users.slackId,
      club: clubs.name,
      role: clubMembers.role,
      submissions: sql<number>`(select count(*)::int from ${submissions} where ${submissions.userId} = ${users.id})`,
      approved: sql<number>`(select count(*)::int from ${submissions} where ${submissions.userId} = ${users.id} and ${submissions.status} = 'approved')`,
      lastSubmittedAt: sql<string | null>`(select max(${submissions.submittedAt}) from ${submissions} where ${submissions.userId} = ${users.id})`,
    })
    .from(clubMembers)
    .innerJoin(users, eq(users.id, clubMembers.userId))
    .innerJoin(clubs, eq(clubs.id, clubMembers.clubId))
    .where(where)
    .orderBy(clubs.name, sql`${clubMembers.role} = 'member'`, users.name)
    .limit(PEOPLE_LIMIT);
  // (a raw max() comes back as text, not a Date)
  return { people: people.map((p) => ({ ...p, lastSubmittedAt: p.lastSubmittedAt ? new Date(p.lastSubmittedAt) : null })), total, distinct };
}
