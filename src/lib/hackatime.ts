// Hackatime (hackatime.hackclub.com): coding time.
//
// With HACKATIME_ADMIN_KEY (an admin API key with the users:read and
// project_time:read scopes) it's read through Hackatime's admin API, which
// works for people whose stats are private too. The person's Hackatime
// account is found by their Hack Club Auth ID (or failing that their
// email) and remembered while the server runs. Without the key, or for
// someone the admin API can't find, it's read from the public stats API by
// Slack ID, where private stats get a 403.
import { HACKATIME_ADMIN_KEY, HACKATIME_URL } from 'astro:env/server';
import { eq } from 'drizzle-orm';
import { db, users } from '../db';

export class HackatimeError extends Error {}

const NOT_FOUND = "We couldn't find you on Hackatime. Sign up at hackatime.hackclub.com with your Slack account.";
const UNAVAILABLE = "Hackatime didn't answer. Try again in a minute.";

async function request(url: URL, init: RequestInit = {}): Promise<Response> {
  try {
    return await fetch(url, {
      ...init,
      headers: { Accept: 'application/json', ...init.headers },
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new HackatimeError(UNAVAILABLE);
  }
}

// ---------- the public stats API (by Slack ID) ----------

async function get<T>(path: string, params: Record<string, string> = {}): Promise<T> {
  const url = new URL(`/api/v1/users/${path}`, HACKATIME_URL);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const res = await request(url);
  if (res.status === 404) throw new HackatimeError(NOT_FOUND);
  if (res.status === 403) {
    throw new HackatimeError('Your Hackatime stats are private. Turn on public stats in your Hackatime settings.');
  }
  if (!res.ok) throw new HackatimeError(`Hackatime didn't answer (${res.status}). Try again in a minute.`);
  return res.json() as Promise<T>;
}

// ---------- the admin API (by Hackatime user ID) ----------

/** An admin API call; null when Hackatime says there's no such user. */
async function admin<T>(path: string, params: Record<string, string>, method: 'GET' | 'POST' = 'GET'): Promise<T | null> {
  const url = new URL(`/api/admin/v1/${path}`, HACKATIME_URL);
  const init: RequestInit = { method, headers: { Authorization: `Bearer ${HACKATIME_ADMIN_KEY}` } };
  if (method === 'GET') for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  else {
    init.body = JSON.stringify(params);
    init.headers = { ...init.headers, 'Content-Type': 'application/json' };
  }
  const res = await request(url, init);
  if (res.status === 404) return null;
  if (!res.ok) {
    console.error(`[hackatime] admin ${path} answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
    throw new HackatimeError(`Hackatime didn't answer (${res.status}). Try again in a minute.`);
  }
  return res.json() as Promise<T>;
}

/** Slack ID → Hackatime user ID, for people the admin API has found.
 *  Kept on globalThis so the dev server's reloads keep it. */
const accounts = ((globalThis as { __adventHackatime?: Map<string, number> }).__adventHackatime ??= new Map());

/** The person's Hackatime user ID, or null to use the public API (no admin
 *  key, or the admin API doesn't know them). */
async function accountId(slackId: string): Promise<number | null> {
  if (!HACKATIME_ADMIN_KEY) return null;
  const known = accounts.get(slackId);
  if (known) return known;
  const [person] = await db
    .select({ hcaId: users.hcaId, email: users.email })
    .from(users)
    .where(eq(users.slackId, slackId))
    .limit(1);
  if (!person) return null;
  let id = (await admin<{ user?: { id: number } }>('user/info', { hca_id: person.hcaId }))?.user?.id ?? null;
  if (!id && person.email) {
    id = (await admin<{ user_id?: number }>('user/get_user_by_email', { email: person.email }, 'POST'))?.user_id ?? null;
  }
  if (id) accounts.set(slackId, id);
  return id;
}

/** The person's numeric Hackatime user ID, when the admin API knows them
 *  (null without the admin key), for Unified's "Submitter Hackatime ID". */
export const hackatimeUserId = (slackId: string) => accountId(slackId);

/** Epoch seconds, as the admin API takes them (start included, end not). */
const epoch = (date: Date) => String(Math.floor(date.getTime() / 1000));

type AdminProjects = {
  projects?: { name: string; total_duration: number; last_heartbeat: number | null; archived?: boolean; languages?: string[] }[];
};

async function adminProjects(id: number, range?: { start: Date; end: Date }) {
  const params: Record<string, string> = { id: String(id) };
  if (range) Object.assign(params, { start_date: epoch(range.start), end_date: epoch(range.end) });
  const body = await admin<AdminProjects>('user/projects', params);
  if (!body) throw new HackatimeError(NOT_FOUND);
  return body.projects ?? [];
}

// ---------- what the rest of Advent uses ----------

/** Names of the person's Hackatime projects. */
export async function listProjects(slackId: string): Promise<string[]> {
  const id = await accountId(slackId);
  if (id) return (await adminProjects(id)).map((p) => p.name);
  const body = await get<{ projects: string[] }>(`${encodeURIComponent(slackId)}/projects`);
  return body.projects ?? [];
}

// Hackatime's own placeholders, never something you worked on
const IGNORED = new Set(['Other', '<<LAST_PROJECT>>', 'Unknown']);

export interface ProjectOption {
  name: string;
  /** seconds in the window asked for (today's mission, on the submit page) */
  seconds: number;
  /** when you last coded in it (ISO), or null */
  lastActive: string | null;
  /** a Lapse recording: Lapse sends its time to Hackatime as projects in
   *  the "Lapse" language */
  lapse: boolean;
}

/** Hackatime's language for time sent by Lapse */
export const LAPSE_LANGUAGE = 'Lapse';

const isLapse = (languages: string[] | undefined) => (languages ?? []).includes(LAPSE_LANGUAGE);

type Details = {
  projects?: { name: string; total_seconds: number; last_heartbeat: string | null; archived?: boolean; languages?: string[] }[];
};

/** Both APIs' projects, as the public API's projects/details gives them. */
async function details(slackId: string, start: Date, end: Date): Promise<NonNullable<Details['projects']>> {
  const id = await accountId(slackId);
  if (id) {
    return (await adminProjects(id, { start, end })).map((p) => ({
      name: p.name,
      total_seconds: p.total_duration,
      last_heartbeat: p.last_heartbeat ? new Date(p.last_heartbeat * 1000).toISOString() : null,
      archived: p.archived,
      languages: p.languages,
    }));
  }
  const body = await get<Details>(`${encodeURIComponent(slackId)}/projects/details`, {
    start_date: start.toISOString(),
    end_date: end.toISOString(),
  });
  return body.projects ?? [];
}

/** The person's projects with time since `since` that are Lapse recordings. */
export async function lapseProjects(slackId: string, since: Date, end: Date): Promise<Set<string>> {
  return new Set((await details(slackId, since, end)).filter((p) => p.name && isLapse(p.languages)).map((p) => p.name));
}

/**
 * The projects for the picker: only ones with time since `since`, each with
 * the time in it between `start` and `end` and when it was last worked on.
 * Most recent first, archived ones left out.
 */
export async function projectOptions(slackId: string, since: Date, start: Date, end: Date): Promise<ProjectOption[]> {
  const [recent, today] = await Promise.all([details(slackId, since, end), details(slackId, start, end)]);
  const inWindow = new Map(today.map((p) => [p.name, p.total_seconds ?? 0]));
  return recent
    .filter((p) => p.name && !IGNORED.has(p.name) && !p.archived && (p.total_seconds ?? 0) > 0)
    .map((p) => ({
      name: p.name,
      seconds: Math.round(inWindow.get(p.name) ?? 0),
      lastActive: p.last_heartbeat ?? null,
      lapse: isLapse(p.languages),
    }))
    .sort((a, b) => (b.lastActive ? Date.parse(b.lastActive) : 0) - (a.lastActive ? Date.parse(a.lastActive) : 0));
}

/**
 * Seconds coded in these projects between `start` and `end`: each project's
 * own time, added up, exactly as the picker shows it. Not Hackatime's
 * project filters (the admin API's project_time, the stats API's
 * filter_by_project): those miss names they don't match as typed, such as
 * one with a comma in it ("Trust Me, it Flaps") or two spaces in a row
 * ("Slack-bot  day 4"), and answered 0m for time the picker showed.
 */
export async function secondsBetween(
  slackId: string,
  projects: string[],
  start: Date,
  end: Date,
): Promise<number> {
  if (!projects.length || end <= start) return 0;
  const picked = new Set(projects);
  const total = (await details(slackId, start, end))
    .filter((p) => picked.has(p.name))
    .reduce((sum, p) => sum + (p.total_seconds ?? 0), 0);
  return Math.round(total);
}

/** "1h 25m" */
export function formatDuration(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return h ? `${h}h ${m}m` : `${m}m`;
}
