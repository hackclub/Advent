// Lapse (lapse.hackclub.com): timelapses of people working, which hardware
// missions use for their time.
//
// With LAPSE_PROGRAM_KEY (a program key with the timelapse:read, user:read
// and admin:read scopes), the submit form lists the person's timelapses
// straight from Lapse's API (https://api.lapse.hackclub.com/docs), and the
// time is those timelapses' durations. The person's Lapse account is found
// by their email (or failing that their Hackatime account) and remembered
// while the server runs. Without the key, hardware missions fall back to
// Hackatime projects in the "Lapse" language (src/lib/hackatime.ts).
import { LAPSE_API_URL, LAPSE_PROGRAM_KEY } from 'astro:env/server';
import type { User } from '../db';
import { hackatimeUserId } from './hackatime';

export class LapseError extends Error {}

/** Whether hardware missions pick timelapses from Lapse's API */
export const lapseApiEnabled = () => Boolean(LAPSE_PROGRAM_KEY);

/** A timelapse's page on Lapse */
export const timelapseUrl = (id: string) => `https://lapse.hackclub.com/timelapse/${encodeURIComponent(id)}`;

const NOT_FOUND = "We couldn't find you on Lapse. Sign in at lapse.hackclub.com with your Hack Club account, record your work, then come back here.";
const UNAVAILABLE = "Lapse didn't answer. Try again in a minute.";

type LapseUser = { id: string; handle: string; slackId: string | null; hackatimeId: string | null };

type ApiTimelapse = {
  id: string;
  name: string;
  visibility: 'UNLISTED' | 'PUBLIC' | 'FAILED_PROCESSING';
  createdAt: number;
  duration: number;
  playbackUrl: string | null;
  thumbnailUrl: string | null;
  owner: LapseUser;
  /** given to program keys too */
  private?: { hackatimeProject: string | null } | null;
};

type Envelope<T> = { ok: true; data: T } | { ok: false; error: string; message: string };

async function get<T>(path: string, params: Record<string, string>): Promise<T> {
  const url = new URL(`${LAPSE_API_URL.replace(/\/$/, '')}/${path}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  let res: Response;
  try {
    res = await fetch(url, {
      headers: { Accept: 'application/json', Authorization: `Bearer ${LAPSE_PROGRAM_KEY}` },
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new LapseError(UNAVAILABLE);
  }
  // errors come as { ok: false, error, message }, or (a bad key, say) as
  // { code: "UNAUTHORIZED", status, message }
  const body = (await res.json().catch(() => null)) as (Envelope<T> & { code?: string }) | null;
  if (!res.ok || !body || body.ok !== true) {
    const code = (body && 'error' in body ? body.error : undefined) ?? body?.code ?? res.status;
    console.error(`[lapse] ${path} answered ${res.status}: ${code} ${body && 'message' in body ? body.message : ''}`);
    throw new LapseError(res.status >= 500 || !body ? UNAVAILABLE : `Lapse didn't answer (${code}). Try again in a minute.`);
  }
  return body.data;
}

/** Advent user ID → Lapse user ID. Kept on globalThis so the dev server's
 *  reloads keep it. */
const accounts = ((globalThis as { __adventLapse?: Map<string, string> }).__adventLapse ??= new Map());

/** The person's Lapse account, by their email (Lapse's lookup is
 *  case-sensitive, so as given and then lowercased), or failing that by
 *  their Hackatime account (Lapse signs in through Hackatime). */
async function accountId(user: User): Promise<string> {
  const known = accounts.get(user.id);
  if (known) return known;
  let found: LapseUser | null = null;
  for (const email of new Set([user.email, user.email?.toLowerCase()].filter((e): e is string => Boolean(e)))) {
    found = (await get<{ user: LapseUser | null }>('user/queryByEmail', { email })).user;
    if (found) break;
  }
  if (!found && user.slackId) {
    const hackatimeId = await hackatimeUserId(user.slackId).catch(() => null);
    if (hackatimeId) found = (await get<{ user: LapseUser | null }>('user/query', { hackatimeId: String(hackatimeId) })).user;
  }
  // a Lapse account linked to someone else's Slack is never theirs
  if (!found || (found.slackId && user.slackId && found.slackId !== user.slackId)) throw new LapseError(NOT_FOUND);
  accounts.set(user.id, found.id);
  return found.id;
}

export interface TimelapseOption {
  id: string;
  name: string;
  /** how long it recorded, in seconds */
  seconds: number;
  createdAt: Date;
  thumbnailUrl: string | null;
  /** still being processed by Lapse (no video yet) */
  processing: boolean;
  /** the Hackatime project Lapse sent its time to, if it was synced */
  hackatimeProject: string | null;
}

/** The person's timelapses made between `start` and `end` (by when Lapse
 *  says they were made), newest first. Ones that failed processing are left
 *  out. */
export async function timelapseOptions(user: User, start: Date, end: Date): Promise<TimelapseOption[]> {
  const id = await accountId(user);
  const { timelapses } = await get<{ timelapses: ApiTimelapse[] }>('timelapse/findByUser', { user: id });
  return timelapses
    .filter((t) => t.owner.id === id && t.visibility !== 'FAILED_PROCESSING')
    .filter((t) => t.createdAt >= start.getTime() && t.createdAt < end.getTime())
    .map((t) => ({
      id: t.id,
      name: t.name,
      seconds: Math.round(t.duration),
      createdAt: new Date(t.createdAt),
      thumbnailUrl: t.thumbnailUrl,
      processing: !t.playbackUrl,
      hackatimeProject: t.private?.hackatimeProject ?? null,
    }))
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
}
