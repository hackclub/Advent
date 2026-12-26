// POST {day, repo} -> the pre-ship checks for a hardware mission's repo;
// POST {day, repo, channel, features} -> a Slack bot mission's (its channel,
// and the feature checker on its code) (src/lib/shipChecks.ts), for the
// submit page's checklist. Sending the form runs them again, so this is only
// to show them early.
import type { APIRoute } from 'astro';
import { eq } from 'drizzle-orm';
import { db, missions } from '../../db';
import { parseRepo } from '../../../checker/gitHosts.mjs';
import { hardwareChecks, MAX_FEATURES, slackBotChecks } from '../../lib/shipChecks';

export const prerender = false;

// each person can check a few times a minute, so nobody can use up what
// GitHub lets us ask (src/lib/shipChecks.ts)
const LIMIT = 15;
const PER = 5 * 60_000;
const asked = ((globalThis as { __adventShipCheckUses?: Map<string, number[]> }).__adventShipCheckUses ??= new Map<string, number[]>());

// the feature checker costs money each time it reads new code or a new
// description, so those have their own, smaller limit: asking again about
// the same repo and description (the page waiting for an answer) is free
const FEATURE_LIMIT = 12;
const FEATURE_PER = 60 * 60_000;
const featureAsks = ((globalThis as { __adventFeatureChecks?: Map<string, { last: string; at: number[] }> }).__adventFeatureChecks ??= new Map());
// the page asks again every few seconds while one is pending: those don't count
const POLL_LIMIT = 120;

export const POST: APIRoute = async ({ request, locals }) => {
  const user = locals.user!; // the middleware only lets signed-in people here
  const now = Date.now();
  if (Number(request.headers.get('content-length') ?? 0) > 6000) {
    return Response.json({ error: 'That description is too long.' }, { status: 400 });
  }
  const body = (await request.json().catch(() => null)) as { repo?: string; day?: number; channel?: string; features?: string; botLink?: string; poll?: boolean; kind?: string } | null;
  const recent = (asked.get(user.id) ?? []).filter((at) => now - at < PER);
  // a poll (the page waiting on a pending check) has a bigger allowance
  if (recent.length >= (body?.poll ? POLL_LIMIT : LIMIT)) {
    return Response.json({ error: "That's a lot of checks: wait a few minutes, then check again." }, { status: 429 });
  }
  asked.set(user.id, [...recent, now]);
  if (asked.size > 5000) for (const [id, times] of asked) if (times.every((at) => now - at >= PER)) asked.delete(id);

  const repo = parseRepo(String(body?.repo ?? ''));
  if (!repo) return Response.json({ error: 'Paste your GitHub repo link (github.com/you/project).' }, { status: 400 });

  const day = Number(body?.day);
  const [mission] = Number.isInteger(day) ? await db.select().from(missions).where(eq(missions.day, day)).limit(1) : [];
  // which checks come from the mission itself, never from what's missing: a
  // request that doesn't name a hardware or Slack bot mission gets an error,
  // not the PCB checks (a Slack bot got asked for gerbers that way)
  if (!mission) return Response.json({ error: "We couldn't tell which mission this is. Reload the page and check again." }, { status: 400 });
  // combo missions: the page says which (a Slack bot part, or a hardware one)
  const bot = mission.slackBot || (mission.combo && body?.kind === 'slackBot');
  if (mission.hardware || (mission.combo && !bot)) return Response.json({ checks: await hardwareChecks(repo) });
  if (!bot) return Response.json({ error: "This mission doesn't have pre-ship checks." }, { status: 400 });

  // Slack bot missions
  if (!user.slackId) return Response.json({ error: 'Your account has no Slack ID linked.' }, { status: 400 });
  const features = String(body?.features ?? '').trim().slice(0, MAX_FEATURES);
  const key = repo.key + '\n' + features;
  const uses = featureAsks.get(user.id) ?? { last: '', at: [] };
  uses.at = uses.at.filter((at: number) => now - at < FEATURE_PER);
  if (features && key !== uses.last) {
    if (uses.at.length >= FEATURE_LIMIT) {
      return Response.json({ error: "You've checked your features a lot this hour: wait a bit, then check again." }, { status: 429 });
    }
    uses.at.push(now);
    uses.last = key;
    featureAsks.set(user.id, uses);
  }
  const { checks } = await slackBotChecks({
    repo,
    channel: String(body?.channel ?? ''),
    features,
    botLink: String(body?.botLink ?? '').slice(0, 300),
    slackId: user.slackId,
    userId: user.id,
    waitMs: 20_000,
    anyBot: !mission.slackBot,   // a combo mission's bot can be any bot
  });
  return Response.json({ checks });
};
