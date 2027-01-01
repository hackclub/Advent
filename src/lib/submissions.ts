// Submitting a day's mission: checks everything, saves it, sends it to Ari.
import { HACKATIME_MIN_MINUTES } from 'astro:env/server';
import { and, asc, count, eq, inArray, isNull, ne, notInArray } from 'drizzle-orm';
import { db, missions, modelFiles, submissionDrafts, submissions, timeWaivers, users, type Mission, type Submission, type TimeWaiver, type User } from '../db';
import { sendToAri, withdrawFromAri } from './ari';
import { addressShared } from './hca';
import { queueSubmissionMessage } from './slackMessages';
import { kickQueue } from './slackQueue';
import { formatDuration, HackatimeError, lapseProjects, listProjects, secondsBetween } from './hackatime';
import { lapseApiEnabled, LapseError, timelapseOptions, type TimelapseOption } from './lapse';
import { parseRepo } from '../../checker/gitHosts.mjs';
import { blocking, hardwareChecks, MAX_FEATURES, MIN_FEATURES, readmeProblem, slackBotChecks } from './shipChecks';
import { isSourceName, isStepName, MAX_MODEL_FILES, pickedFiles } from './modelFiles';
import { acceptingSubmissions, localMidnight, MISSION_TIME_ZONE, shipWindow, submitsUntil, TOTAL_DAYS, TRACKING_START_DATE } from './schedule';
import { isLive } from './missions';
import { deleteObject, isOurAudio, isOurScreenshot } from './storage';
import { comboKind, isComboKind } from './combo';
import type { FeatureCheckResult, SubmissionDraftFields } from '../db/schema';

/** Days complete: the missions you've shipped (in review, changes asked
 *  for, or approved; not ones a reviewer rejected). The calendar's
 *  counter uses this. */

/** The least time (Hackatime or Lapse) a project needs for this mission, in
 *  minutes: its own minimum (set at /admin/missions/N), or the site's
 *  HACKATIME_MIN_MINUTES setting. */
export function minMinutes(mission: Pick<Mission, 'minMinutes'>): number {
  return mission.minMinutes ?? HACKATIME_MIN_MINUTES;
}

export async function daysComplete(userId: string): Promise<number> {
  const [shipped] = await db
    .select({ n: count() })
    .from(submissions)
    .where(and(eq(submissions.userId, userId), notInArray(submissions.status, ['rejected'])));
  return shipped?.n ?? 0;
}

/** Each of the 10 days and how its ship is going (null = nothing shipped):
 *  the "Your ships" card. */
export async function shipStatuses(userId: string): Promise<{ day: number; status: Submission['status'] | null }[]> {
  const rows = await db
    .select({ day: submissions.day, status: submissions.status })
    .from(submissions)
    .where(eq(submissions.userId, userId));
  const byDay = new Map(rows.map((r) => [r.day, r.status]));
  return Array.from({ length: TOTAL_DAYS }, (_, i) => ({ day: i + 1, status: byDay.get(i + 1) ?? null }));
}

/** Projects a reviewer sent back for changes, oldest day first: the
 *  banner, the calendar's amber doors and the pop-up use these. `key`
 *  changes each time one is sent back, so the pop-up shows again. */
export async function returnedProjects(userId: string) {
  const rows = await db
    .select({
      id: submissions.id,
      day: submissions.day,
      title: missions.title,
      note: submissions.reviewNote,
      reviewedAt: submissions.reviewedAt,
      updatedAt: submissions.updatedAt,
    })
    .from(submissions)
    .innerJoin(missions, eq(missions.day, submissions.day))
    .where(and(eq(submissions.userId, userId), eq(submissions.status, 'changes')))
    .orderBy(asc(submissions.day));
  return rows.map((r) => ({
    day: r.day,
    title: r.title,
    note: r.note?.trim() || null,
    href: `/app/mission/${r.day}/submit`,
    key: `${r.id}:${(r.reviewedAt ?? r.updatedAt).getTime()}`,
  }));
}

export async function findSubmission(userId: string, day: number): Promise<Submission | null> {
  const [row] = await db
    .select()
    .from(submissions)
    .where(and(eq(submissions.userId, userId), eq(submissions.day, day)))
    .limit(1);
  return row ?? null;
}

type Span = { start: Date; end: Date };

/** Lapse's createdAt may be when it started or when it stopped: take both,
 *  so the span is wide enough either way */
const timelapseSpan = (t: TimelapseOption): Span => ({
  start: new Date(t.createdAt.getTime() - t.seconds * 1000),
  end: new Date(t.createdAt.getTime() + t.seconds * 1000),
});

/** Hackatime time this person already sent with another day's mission, by
 *  project, each span with the day it went with. A project can go with
 *  any number of missions, but its time counts for one only: a mission
 *  picked directly counted its window (through its grace), and timelapses
 *  sent with a hardware mission counted their own span of their project. */
export async function countedProjectTime(user: User, day: number, projects: string[]): Promise<Map<string, (Span & { day: number })[]>> {
  const counted = new Map<string, (Span & { day: number })[]>();
  if (!projects.length) return counted;
  const wanted = new Set(projects);
  const add = (p: string, span: Span & { day: number }) => counted.set(p, [...(counted.get(p) ?? []), span]);
  const rows = await db
    .select({
      day: submissions.day,
      projects: submissions.hackatimeProjects,
      viaLapse: submissions.lapseHackatimeProjects,
      timelapses: submissions.lapseTimelapses,
      start: submissions.windowStart,
      end: submissions.windowEnd,
    })
    .from(submissions)
    .where(and(eq(submissions.userId, user.id), ne(submissions.day, day)));
  for (const row of rows) {
    const window = { day: row.day, start: row.start, end: submitsUntil({ start: row.start, end: row.end }) };
    for (const p of row.projects) if (wanted.has(p)) add(p, window);
  }
  // time sent as timelapses: their own spans, from Lapse
  const viaLapse = rows.filter((r) => r.timelapses.length && r.viaLapse.some((p) => wanted.has(p)));
  if (viaLapse.length) {
    const sentWith = new Map(viaLapse.flatMap((r) => r.timelapses.map((t) => [t, r.day] as const)));
    if (lapseApiEnabled()) {
      const all = await timelapseOptions(user, localMidnight(TRACKING_START_DATE, MISSION_TIME_ZONE), new Date());
      for (const t of all) {
        const sent = sentWith.get(t.id);
        if (sent !== undefined && t.hackatimeProject && wanted.has(t.hackatimeProject)) add(t.hackatimeProject, { day: sent, ...timelapseSpan(t) });
      }
    } else {
      // can't ask Lapse: everything up to that mission's close counted
      for (const r of viaLapse) {
        const span = { day: r.day, start: localMidnight(TRACKING_START_DATE, MISSION_TIME_ZONE), end: submitsUntil({ start: r.start, end: r.end }) };
        for (const p of r.viaLapse) if (wanted.has(p)) add(p, span);
      }
    }
  }
  return counted;
}

/** `span` without the parts any of `taken` covers. */
function subtract(span: Span, taken: Span[]): Span[] {
  let left = [span];
  for (const t of taken) {
    left = left.flatMap((s) => {
      if (t.end <= s.start || t.start >= s.end) return [s];
      return [
        ...(t.start > s.start ? [{ start: s.start, end: t.start }] : []),
        ...(t.end < s.end ? [{ start: t.end, end: s.end }] : []),
      ];
    });
  }
  return left;
}

/** Seconds in these projects between `start` and `end`, leaving out time
 *  already sent with another day's mission (countedProjectTime), and the
 *  days whose time was left out. */
export async function uncountedSeconds(
  user: User,
  day: number,
  projects: string[],
  start: Date,
  end: Date,
): Promise<{ seconds: number; overlapDays: number[] }> {
  const counted = await countedProjectTime(user, day, projects);
  // what's left of the window for each project, grouped by span so each
  // span is one Hackatime call (almost always the whole window)
  const bySpan = new Map<string, { span: Span; projects: string[] }>();
  const overlapDays = new Set<number>();
  for (const p of projects) {
    const taken = (counted.get(p) ?? []).filter((t) => t.start < end && t.end > start);
    for (const t of taken) overlapDays.add(t.day);
    for (const span of subtract({ start, end }, taken)) {
      const key = `${span.start.getTime()}-${span.end.getTime()}`;
      bySpan.set(key, { span, projects: [...(bySpan.get(key)?.projects ?? []), p] });
    }
  }
  const parts = await Promise.all([...bySpan.values()].map((g) => secondsBetween(user.slackId!, g.projects, g.span.start, g.span.end)));
  return { seconds: parts.reduce((a, b) => a + b, 0), overlapDays: [...overlapDays].sort((a, b) => a - b) };
}

/** The Lapse timelapses this person has already sent with another day's
 *  mission, each with the day it went with: a timelapse counts for one
 *  mission only. */
export async function usedTimelapses(userId: string, day: number): Promise<Map<string, number>> {
  const rows = await db
    .select({ day: submissions.day, timelapses: submissions.lapseTimelapses })
    .from(submissions)
    .where(and(eq(submissions.userId, userId), ne(submissions.day, day)));
  const used = new Map<string, number>();
  for (const row of rows) for (const t of row.timelapses) if (!used.has(t)) used.set(t, row.day);
  return used;
}

/** The time each Hackatime project this person picked directly (not
 *  through timelapses) with another day's mission was counted for: that
 *  mission's window, through its grace. */
async function pickedProjectWindows(userId: string, day: number): Promise<Map<string, { day: number; start: Date; end: Date }[]>> {
  const rows = await db
    .select({ day: submissions.day, projects: submissions.hackatimeProjects, start: submissions.windowStart, end: submissions.windowEnd })
    .from(submissions)
    .where(and(eq(submissions.userId, userId), ne(submissions.day, day)));
  const windows = new Map<string, { day: number; start: Date; end: Date }[]>();
  for (const row of rows) {
    const counted = { day: row.day, start: row.start, end: submitsUntil({ start: row.start, end: row.end }) };
    for (const p of row.projects) windows.set(p, [...(windows.get(p) ?? []), counted]);
  }
  return windows;
}

/** The timelapses this person can pick for a day's mission: every one
 *  recorded since time tracking started (13 December, so one that crosses
 *  midnight is fine), except ones already sent with another day's mission.
 *  Lapse puts all of someone's timelapses into whichever Hackatime project
 *  they choose, often the same one every day, so a timelapse whose project
 *  went with another mission still counts, as long as that mission didn't
 *  count it: its project was picked directly (Hackatime time in that
 *  mission's window) and the timelapse could overlap that window. Newest
 *  first. */
export async function availableTimelapses(user: User, day: number, end: Date): Promise<TimelapseOption[]> {
  const [timelapses, usedT, picked] = await Promise.all([
    timelapseOptions(user, localMidnight(TRACKING_START_DATE, MISSION_TIME_ZONE), end),
    usedTimelapses(user.id, day),
    pickedProjectWindows(user.id, day),
  ]);
  const overlaps = (t: TimelapseOption, w: Span) => timelapseSpan(t).start < w.end && timelapseSpan(t).end > w.start;
  return timelapses.filter(
    (t) => !usedT.has(t.id) && !(t.hackatimeProject && picked.get(t.hackatimeProject)?.some((w) => overlaps(t, w))),
  );
}

/** An admin's waiver for this person on this day, if there is one: of the
 *  time check, of the deadline (sending it after it closes), or both */
export async function findTimeWaiver(userId: string, day: number): Promise<TimeWaiver | null> {
  const [row] = await db
    .select()
    .from(timeWaivers)
    .where(and(eq(timeWaivers.userId, userId), eq(timeWaivers.day, day)))
    .limit(1);
  return row ?? null;
}

/** Whether this person may send this mission now, and if not, why. A
 *  waiver with "late" lets them send it after it closes. */
export function canSubmit(user: User, mission: Mission, existing: Submission | null, waiver?: TimeWaiver | null): string | null {
  if (user.bannedAt) return "Your account can't submit missions. Ask in #advent if you think that's a mistake.";
  if (!user.slackId) return 'Your Hack Club account has no Slack ID linked, which submissions need.';
  if (!isLive(mission)) return 'This mission is closed.';
  if (existing && existing.status !== 'changes') return "You've already sent this mission.";
  // after "changes", it can be sent again even once the day is over:
  // the time still has to come from the original 24 hours
  if (!existing && !waiver?.late && !acceptingSubmissions(shipWindow(mission.date))) {
    return 'This mission is closed.';
  }
  return null;
}

/** Whether this person may take back ("Undo ship") what they sent, and if
 *  not, why. Only until the mission closes, and only while it's waiting
 *  for review (Ari can't withdraw one a reviewer has decided on). */
export function canUndo(user: User, mission: Mission, existing: Submission | null): string | null {
  if (!existing) return "You haven't sent this mission.";
  if (user.bannedAt) return "Your account can't change submissions.";
  if (existing.status !== 'in_review') return 'This one has already been reviewed.';
  if (!isLive(mission) || !acceptingSubmissions(shipWindow(mission.date))) {
    return "This mission has closed, so it can't be taken back any more.";
  }
  return null;
}

class JustReviewed extends Error {}

/** "Undo ship": takes it back out of review and deletes it, keeping what
 *  they'd filled in (submissionDrafts) so the form is ready to send again. */
export async function undoSubmission(user: User, mission: Mission, existing: Submission | null): Promise<SubmitResult> {
  const blocked = canUndo(user, mission, existing);
  if (blocked) return { ok: false, error: blocked };
  const s = existing!;
  const refused = await withdrawFromAri(s.id);
  if (refused) return { ok: false, error: refused };

  const deleted = await db.transaction(async (tx) => {
    const files = await tx
      .select({ id: modelFiles.id })
      .from(modelFiles)
      .where(eq(modelFiles.submissionId, s.id));
    const fields: SubmissionDraftFields = {
      codeUrl: s.codeUrl,
      demoUrl: s.demoUrl,
      sourceUrls: s.sourceUrls,
      screenshotUrl: s.screenshotUrl,
      description: s.description,
      hackatimeProjects: s.hackatimeProjects,
      lapseTimelapses: s.lapseTimelapses,
      guideFeedback: s.guideFeedback,
      twist: s.twist,
      audioUrl: s.audioUrl,
      projectKinds: s.projectKinds,
      printablesUrl: s.printablesUrl,
      itchUrl: s.itchUrl,
      botChannelUrl: s.botChannelUrl,
      guideTrack: s.guideTrack,
      botFeatures: s.botFeatures,
      botLink: s.botLink,
      onNest: s.onNest,
      modelFileIds: files.map((f) => f.id),
    };
    await tx
      .insert(submissionDrafts)
      .values({ userId: user.id, day: s.day, fields })
      .onConflictDoUpdate({ target: [submissionDrafts.userId, submissionDrafts.day], set: { fields, createdAt: new Date() } });
    // CAD files stay uploaded (theirs, unattached) so they can be sent again,
    // instead of going with the submission
    await tx.update(modelFiles).set({ submissionId: null }).where(eq(modelFiles.submissionId, s.id));
    // only if it's still waiting for review (a decision could land
    // meanwhile); if not, none of this happens
    const gone = await tx
      .delete(submissions)
      .where(and(eq(submissions.id, s.id), eq(submissions.status, 'in_review')))
      .returning({ id: submissions.id });
    if (!gone.length) throw new JustReviewed();
    return true;
  }).catch((error) => {
    if (error instanceof JustReviewed) return false;
    throw error;
  });
  if (!deleted) return { ok: false, error: "This one has just been reviewed, so it can't be taken back." };
  return { ok: true };
}

/** What they'd sent before taking it back, to fill the form in with */
export async function findDraft(userId: string, day: number): Promise<SubmissionDraftFields | null> {
  const [row] = await db
    .select({ fields: submissionDrafts.fields })
    .from(submissionDrafts)
    .where(and(eq(submissionDrafts.userId, userId), eq(submissionDrafts.day, day)))
    .limit(1);
  return row?.fields ?? null;
}

function httpUrl(value: FormDataEntryValue | null): string | null {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value.trim());
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.toString() : null;
  } catch {
    return null;
  }
}

/** How many Onshape documents one CAD submission can link */
export const MAX_ONSHAPE_LINKS = 5;

/** The document id of an Onshape document link, or null if it isn't one */
function onshapeDocument(value: string): string | null {
  const url = httpUrl(value);
  if (!url) return null;
  const { hostname, pathname } = new URL(url);
  if (!/(^|\.)onshape\.com$/.test(hostname)) return null;
  return pathname.match(/^\/documents\/([0-9a-f]+)/i)?.[1]?.toLowerCase() ?? null;
}

/** One Printables model page: several links pasted into the field make one
 *  link that doesn't open (and Unified needs a Playable URL that does) */
function onePrintablesModel(url: string): boolean {
  return /^\/(?:[a-z-]+\/)?model\/\d+/.test(new URL(url).pathname) && !/\s|%20|https?:\/\/.*https?:\/\//i.test(url);
}
const ONE_PRINTABLES_MODEL = 'Add one Printables link, to your model page (printables.com/model/...). Several ornaments? Put them all in one model.';

function text(form: FormData, name: string, max = 200): string {
  return String(form.get(name) ?? '').trim().slice(0, max);
}

/** Whether the GitHub repo has a README. Asks GitHub; if GitHub doesn't
 *  answer (or limits us), it lets it through rather than blocking someone. */
async function hasReadme(owner: string, repo: string): Promise<boolean> {
  try {
    const res = await fetch(`https://api.github.com/repos/${owner}/${repo}/readme`, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'advent.hackclub.com' },
      signal: AbortSignal.timeout(8000),
    });
    return res.status !== 404;
  } catch {
    return true;
  }
}

// fromChecks: the error is a pre-ship check failing (or still running).
// The page checks again by itself when it loads, so it can take the message
// down once its own check has the newer answer
export type SubmitResult = { ok: true } | { ok: false; error: string; fromChecks?: boolean };

/** What the form asks for. CAD missions (ticked at /admin) ask for a
 *  Printables link instead of a playable link and a git repo; everything
 *  else is the same (Lapse shows up in Hackatime as a project, and with
 *  LAPSE_PROGRAM_KEY set they can pick timelapses instead). Game dev
 *  missions (also ticked at /admin) want the playable link on itch.io.
 *  Hardware missions (ticked at /admin too) want only the git repo and
 *  screenshot, no playable link, and their time has to be Lapse recordings:
 *  with LAPSE_PROGRAM_KEY set, they pick their timelapses straight from
 *  Lapse (lapseApi), otherwise Hackatime projects in the "Lapse" language. */
export function formFor(
  mission: Pick<Mission, 'cad' | 'game' | 'hardware' | 'askTwist' | 'askAudio' | 'slackBot' | 'expertGuide' | 'combo'>,
  /** combo missions: what they ticked their project involves (src/lib/combo.ts).
   *  null: every part (the submit page shows them all, and its script hides
   *  the parts they didn't tick) */
  kinds: readonly string[] | null = null,
) {
  if (mission.combo) {
    // a combo project asks for what each kind of mission it involves would
    // (src/lib/combo.ts). Its time can be Hackatime projects or Lapse
    // timelapses (a hardware part), with no Lapse-only rule, since the other
    // parts are tracked on Hackatime
    const k = comboKind(kinds ?? ['software', 'web', 'game', 'slackBot', 'cad', 'hardware']);
    return {
      combo: true,
      playable: k.web,               // web dev: a live, deployed site
      itch: k.game,                  // game dev: the itch.io page (its own box)
      lapse: false,
      lapseApi: k.hardware && lapseApiEnabled(),
      repo: k.repo,                  // anything but CAD alone: their git repo
      hardware: k.hardware,          // ...checked like a hardware mission's
      github: k.repo,
      printables: k.cad,             // CAD: the Printables page (its own box), files and source
      models: k.cad,
      source: k.cad,
      twist: mission.askTwist,
      audio: mission.askAudio,
      track: mission.expertGuide.trim() !== '',
      slackBot: k.slackBot,          // Slack bot: its channel (its own box), app link, features, Nest
    } as const;
  }
  return {
    combo: false,
    hardware: !mission.cad && mission.hardware,  // the hardware pre-ship checks on the repo
    printables: false,
    playable: !mission.cad && !mission.hardware, // a live, deployed link
    itch: !mission.cad && !mission.hardware && mission.game, // ...and on game dev missions, the game's itch.io page
    lapse: !mission.cad && mission.hardware,     // the time: Lapse recordings only
    lapseApi: (mission.cad || mission.hardware) && lapseApiEnabled(),   // timelapses can be picked from Lapse's API (CAD: or any Hackatime projects)
    repo: !mission.cad,            // a public git repo with a README, on any host (CAD: a Printables link instead)
    github: !mission.cad,          // GitHub username required (not asked on CAD missions)
    models: mission.cad,           // CAD files, a STEP export among them
    source: mission.cad,           // the source files: Onshape's public share link, or (other editors) the file
    twist: mission.askTwist,       // "What did you make your own?" (ticked at /admin)
    audio: mission.askAudio,       // music missions: their tune as a .wav (optional, ticked at /admin)
    track: mission.expertGuide.trim() !== '',   // two versions of the guide: which one they followed
    // Slack bot missions (ticked at /admin): the playable link is their public
    // Slack channel, and they describe the bot's 2 extra features, which the
    // pre-ship checks look for in the code (src/lib/shipChecks.ts)
    slackBot: !mission.cad && !mission.hardware && mission.slackBot,
  } as const;
}

export async function submitMission(
  user: User,
  mission: Mission,
  existing: Submission | null,
  form: FormData,
): Promise<SubmitResult> {
  // an admin can waive the time check and/or the deadline for someone (at /admin/missions/N)
  const waiver = await findTimeWaiver(user.id, mission.day);
  const blocked = canSubmit(user, mission, existing, waiver);
  if (blocked) return { ok: false, error: blocked };
  if (!addressShared(user)) return { ok: false, error: 'Share your address with Hack Club Auth first.' };
  // combo missions: what the project involves decides what's asked
  const kinds = mission.combo ? [...new Set(form.getAll('projectKinds').map(String).filter(isComboKind))] : null;
  if (kinds && !kinds.length) return { ok: false, error: 'Tick what your project involves (web dev, game dev, CAD...).' };
  const asks = formFor(mission, kinds);

  // combo missions: the Printables page has its own box; with no repo
  // (CAD missions only), it's the code link, as on CAD missions
  const printablesUrl = asks.printables ? httpUrl(form.get('printablesUrl')) : null;
  let codeUrl = asks.combo && !asks.repo ? printablesUrl : httpUrl(form.get('codeUrl'));
  // combo missions: the game's itch.io page and the bot's channel have their
  // own boxes (on game dev and Slack bot missions, they're the playable link)
  const itchUrl = asks.combo && asks.itch ? httpUrl(form.get('itchUrl')) : null;
  const botChannelUrl = asks.combo && asks.slackBot ? httpUrl(form.get('botChannelUrl')) : null;
  const demoUrl = httpUrl(form.get('demoUrl'));
  // Slack bot: the channel (combo missions: its own box)
  const channelUrl = asks.combo ? botChannelUrl : demoUrl;
  const usedOnshape = String(form.get('usedOnshape') ?? '');   // "yes" / "no"
  // one link per Onshape document (a design can span several); blank rows are skipped
  const sourceLinks = usedOnshape === 'yes'
    ? form.getAll('sourceUrl').map((v) => String(v).trim()).filter(Boolean)
    : [];
  const screenshotUrl = String(form.get('screenshotUrl') ?? '');
  const description = String(form.get('description') ?? '').trim();
  // CAD and hardware missions with the Lapse API: timelapses, unless the form
  // was on "Choose by project" (Hackatime projects; on hardware missions only
  // ones in the "Lapse" language, as without the API)
  const asksTimelapses = asks.lapseApi && form.get('lapseMode') !== 'projects';
  let projects = asksTimelapses ? [] : [...new Set(form.getAll('hackatimeProjects').map(String).filter(Boolean))];
  const timelapseIds = asksTimelapses ? [...new Set(form.getAll('lapseTimelapses').map(String).filter(Boolean))].slice(0, 50) : [];
  const githubUsername = asks.github ? text(form, 'githubUsername', 39).replace(/^@/, '') : '';
  const guideFeedback = String(form.get('guideFeedback') ?? '').trim().slice(0, 2000) || null;
  const twist = asks.twist ? String(form.get('twist') ?? '').trim() : '';
  const audioUrl = asks.audio ? String(form.get('audioUrl') ?? '').trim() : '';
  // "beginner" / "expert", or for Other: what they typed
  const trackPick = asks.track ? String(form.get('guideTrack') ?? '') : '';
  const trackOther = String(form.get('guideTrackOther') ?? '').trim().slice(0, 200);
  const guideTrack = trackPick === 'other' ? trackOther : trackPick;
  const botFeatures = asks.slackBot ? String(form.get('botFeatures') ?? '').trim() : '';
  const botLink = asks.slackBot ? String(form.get('botLink') ?? '').trim().slice(0, 300) : '';
  const onNest = asks.slackBot ? String(form.get('onNest') ?? '') : '';   // "yes" / "no"

  // the links
  if (asks.playable && !demoUrl) {
    return { ok: false, error: asks.slackBot && !asks.combo ? 'Add the link to the public Slack channel your bot is in.' : 'Add the playable link: a live, deployed link to your project.' };
  }
  if (asks.combo && asks.slackBot && !botChannelUrl) return { ok: false, error: 'Add the link to the public Slack channel your bot is in.' };
  if (asks.slackBot) {
    if (botFeatures.length < MIN_FEATURES) return { ok: false, error: 'List what your bot does beyond welcoming people: at least 2 things.' };
    if (botFeatures.length > MAX_FEATURES) return { ok: false, error: `Keep the description of your features under ${MAX_FEATURES} characters.` };
    if (onNest !== 'yes' && onNest !== 'no') return { ok: false, error: "Tell us if your bot is hosted on Hack Club's Nest." };
  }
  // game dev missions: the game's page on itch.io (itch.io/... or you.itch.io/...)
  const itchLink = asks.combo ? itchUrl : demoUrl;
  if (asks.itch && !(itchLink && /(^|\.)itch\.io$/.test(new URL(itchLink).hostname))) {
    return { ok: false, error: 'Add the link to your game on itch.io (you.itch.io/your-game).' };
  }
  let featureCheck: FeatureCheckResult | null = null;
  if (asks.repo) {
    if (!codeUrl) return { ok: false, error: 'Add a link to your GitHub repo.' };
    // other public git hosts work too, but the site only mentions GitHub, on
    // purpose: it's what we want people to use
    const repo = parseRepo(codeUrl);
    if (!repo) return { ok: false, error: 'The code link has to be a GitHub repo (github.com/you/project).' };
    // Ari clones this link: on other hosts, the repo itself, not a page in it
    if (!repo.github) codeUrl = repo.url;
    if (asks.slackBot) {
      // the pre-ship checks the page shows, again, so a failure can't be
      // skipped (the feature check is usually already done and kept). On
      // combo missions the bot's own checks only warn, so just the repo blocks
      const result = await slackBotChecks({
        repo,
        channel: channelUrl ?? '',
        features: botFeatures,
        botLink,
        slackId: user.slackId!,
        userId: user.id,
        waitMs: 25_000,
        anyBot: asks.combo,   // a combo mission's bot can be any bot
      });
      const failed = blocking(result.checks);
      if (failed) {
        return {
          ok: false,
          fromChecks: true,
          error: failed.status === 'pending'
            ? "We're still checking your bot's features. Wait a few seconds, then press Submit again."
            : `${failed.label}: ${failed.detail}`,
        };
      }
      featureCheck = result.features;
    }
    if (asks.hardware) {
      // the pre-ship checks the page shows, again, so a failure can't be skipped
      const failed = blocking(await hardwareChecks(repo));
      if (failed) return { ok: false, fromChecks: true, error: `${failed.label}: ${failed.detail}` };
    }
    if (asks.slackBot || asks.hardware) {
      // checked above
    } else if (repo.github) {
      if (!(await hasReadme(repo.github.owner, repo.github.repo))) return { ok: false, error: 'Your GitHub repo needs a README.' };
    } else {
      const problem = await readmeProblem(repo);
      if (problem) return { ok: false, error: problem };
    }
  } else {
    if (!codeUrl || !/(^|\.)printables\.com$/.test(new URL(codeUrl).hostname)) {
      return { ok: false, error: 'Add the link to your design on Printables (printables.com/model/...).' };
    }
    if (!onePrintablesModel(codeUrl)) return { ok: false, error: ONE_PRINTABLES_MODEL };
  }

  // combo missions with a CAD part and a repo: the Printables page too
  if (asks.printables && asks.repo && !(printablesUrl && /(^|\.)printables\.com$/.test(new URL(printablesUrl).hostname))) {
    return { ok: false, error: 'Add the link to your design on Printables (printables.com/model/...).' };
  }
  if (asks.printables && asks.repo && !onePrintablesModel(printablesUrl!)) return { ok: false, error: ONE_PRINTABLES_MODEL };

  // CAD missions: the source files (Onshape: its public share link)
  if (asks.source) {
    if (usedOnshape !== 'yes' && usedOnshape !== 'no') return { ok: false, error: 'Tell us if you used Onshape.' };
    if (usedOnshape === 'yes') {
      if (!sourceLinks.length) return { ok: false, error: 'Add your Onshape document link.' };
      if (sourceLinks.length > MAX_ONSHAPE_LINKS) return { ok: false, error: `Add up to ${MAX_ONSHAPE_LINKS} Onshape documents.` };
      const seen = new Set<string>();
      for (const [i, link] of sourceLinks.entries()) {
        const doc = onshapeDocument(link);
        const which = sourceLinks.length > 1 ? `Link ${i + 1}` : 'That link';
        if (!doc) return { ok: false, error: `${which} isn't an Onshape document link (cad.onshape.com/documents/...).` };
        if (seen.has(doc)) return { ok: false, error: `${which} is the same Onshape document as one above it.` };
        seen.add(doc);
      }
    }
  }
  const sourceUrls = sourceLinks.map((link) => httpUrl(link)!);

  // CAD missions: the files themselves, a STEP export among them
  const fileIds = asks.models ? [...new Set(form.getAll('modelFiles').map(String).filter(Boolean))] : [];
  if (asks.models) {
    if (!fileIds.length) return { ok: false, error: 'Upload your design files, a STEP export (.step) among them.' };
    if (fileIds.length > MAX_MODEL_FILES) return { ok: false, error: `Upload up to ${MAX_MODEL_FILES} files.` };
    const files = await pickedFiles(user.id, fileIds, existing?.id ?? null);
    if (!files) return { ok: false, error: "One of those files didn't finish uploading. Remove it and add it again." };
    if (!files.some((f) => isStepName(f.name))) return { ok: false, error: 'Add a STEP export of your design (.step or .stp).' };
    // not Onshape: the source file itself, uploaded
    if (asks.source && usedOnshape === 'no' && !files.some((f) => isSourceName(f.name))) {
      return { ok: false, error: 'Upload your source files (.f3d, .sldprt, .FCStd, or a .zip of them).' };
    }
  }

  if (!(await isOurScreenshot(screenshotUrl, user.id))) return { ok: false, error: 'Upload a screenshot of your project.' };
  // music missions: the tune is optional, but has to be one they uploaded
  if (audioUrl && !(await isOurAudio(audioUrl, user.id))) {
    return { ok: false, error: "Your tune didn't finish uploading. Pick the .wav again, or remove it." };
  }
  if (description.length < 20) return { ok: false, error: 'Tell us a bit more about what you made (20 characters or more).' };
  if (description.length > 2000) return { ok: false, error: 'Keep the description under 2000 characters.' };
  if (asks.track && !['beginner', 'expert', 'other'].includes(trackPick)) {
    return { ok: false, error: 'Tell us which guide you followed: beginner, expert or other.' };
  }
  if (asks.track && trackPick === 'other' && trackOther.length < 3) {
    return { ok: false, error: 'You picked Other for the guide: tell us what you did instead.' };
  }
  if (asks.twist) {
    if (twist.length < 20) return { ok: false, error: 'Tell us what you made your own (20 characters or more): it won\'t be approved without your own twist.' };
    if (twist.length > 1000) return { ok: false, error: 'Keep "What did you make your own?" under 1000 characters.' };
  }

  // with the time check waived, picking projects is optional, and there's no minimum
  const skipTime = Boolean(waiver?.skipTime);

  // time: Hackatime (Lapse recordings show up there as projects too)
  if (!projects.length && !timelapseIds.length && !skipTime) {
    return { ok: false, error: asksTimelapses ? 'Pick the Lapse timelapse(s) of your work.' : asks.lapse ? 'Pick the Lapse recording(s) of your work.' : 'Pick the Hackatime project(s) you worked in.' };
  }

  // their GitHub username
  if (githubUsername && !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(githubUsername)) {
    return { ok: false, error: "That doesn't look like a GitHub username." };
  }
  if (asks.github && !githubUsername) return { ok: false, error: 'Add your GitHub username.' };

  const window = existing
    ? { start: existing.windowStart, end: existing.windowEnd }
    : shipWindow(mission.date);   // (on the bonus day: all the time since it started)
  const now = new Date();
  // the Hackatime check: those projects are theirs, with enough time today
  // (with a waiver and nothing picked, there's nothing to check)
  let seconds = 0;
  let lapseHackatimeProjects: string[] = [];
  let overlapDays: number[] = [];   // days whose time in those projects was left out
  const end = now < submitsUntil(window) ? now : submitsUntil(window);
  if (timelapseIds.length) {
    // Lapse timelapses: theirs, recorded since tracking started, and not
    // sent (themselves, or as time in their Hackatime project) with
    // another mission;
    // the time is their durations added up
    const used = await usedTimelapses(user.id, mission.day);
    const reused = timelapseIds.find((t) => used.has(t));
    if (reused) {
      return { ok: false, error: `You already sent one of those timelapses with day ${used.get(reused)}: pick ones you recorded for today's mission.` };
    }
    try {
      const options = new Map((await availableTimelapses(user, mission.day, end)).map((t) => [t.id, t]));
      const picked = timelapseIds.map((t) => options.get(t));
      if (picked.some((t) => !t)) {
        return { ok: false, error: "One of those timelapses can't be sent with this mission: it's from before 13 December, or its time already went with another day." };
      }
      // Ari gets this as program-added time (src/lib/ari.ts), not as
      // Hackatime projects, so it isn't counted twice
      seconds = picked.reduce((sum, t) => sum + t!.seconds, 0);
      lapseHackatimeProjects = [...new Set(picked.map((t) => t!.hackatimeProject).filter((p): p is string => Boolean(p)))];
    } catch (error) {
      if (error instanceof LapseError) return { ok: false, error: error.message };
      throw error;
    }
  } else if (projects.length) {
    // a project can go with more than one mission, but its time counts once
    try {
      const known = new Set(await listProjects(user.slackId!));
      if (projects.some((p) => !known.has(p))) return { ok: false, error: "One of those isn't one of your Hackatime projects." };
      // hardware missions: every project picked has to be a Lapse recording
      if (asks.lapse) {
        const lapse = await lapseProjects(user.slackId!, localMidnight(TRACKING_START_DATE, MISSION_TIME_ZONE), now);
        if (projects.some((p) => !lapse.has(p))) {
          return { ok: false, error: "Today's mission needs your time recorded with Lapse: pick only your Lapse recordings." };
        }
      }
      ({ seconds, overlapDays } = await uncountedSeconds(user, mission.day, projects, window.start, end));
    } catch (error) {
      if (error instanceof HackatimeError || error instanceof LapseError) return { ok: false, error: error.message };
      throw error;
    }
  }
  const needed = minMinutes(mission);
  // (on the bonus day, all the time since it started counts)
  const today = 'bonus' in window && window.bonus ? 'since 15 December' : 'today';
  if (!skipTime && seconds < needed * 60) {
    return {
      ok: false,
      error: asksTimelapses
        ? `Those timelapses add up to ${formatDuration(seconds)}: you need at least ${needed} minutes.`
        : asks.lapse
        ? `Lapse shows ${formatDuration(seconds)} recorded ${today}: you need at least ${needed} minutes.`
        : `Hackatime shows ${formatDuration(seconds)} in those projects ${today}${overlapDays.length ? ` (not counting time already sent with day ${overlapDays.join(' and ')})` : ''}: you need at least ${needed} minutes.`,
    };
  }

  // remember their GitHub username for next time
  if (githubUsername && githubUsername !== user.githubUsername) {
    await db.update(users).set({ githubUsername }).where(eq(users.id, user.id));
  }

  const fields = {
    codeUrl,
    // combo missions: the first of their site, itch.io page and bot channel
    demoUrl: asks.combo ? (asks.playable ? demoUrl : null) ?? itchUrl ?? botChannelUrl : asks.playable ? demoUrl : null,
    sourceUrls: asks.source ? sourceUrls : [],
    screenshotUrl,
    description,
    hackatimeProjects: projects,
    lapseTimelapses: timelapseIds,
    lapseHackatimeProjects,
    hackatimeSeconds: seconds,
    timeWaiver: skipTime ? waiver!.reason : null,
    guideFeedback,
    twist: asks.twist ? twist : null,
    audioUrl: audioUrl || null,
    projectKinds: kinds,
    printablesUrl: asks.printables ? printablesUrl : null,
    itchUrl,
    botChannelUrl,
    guideTrack: asks.track ? guideTrack : null,
    botFeatures: asks.slackBot ? botFeatures : null,
    botLink: asks.slackBot ? botLink : null,
    onNest: asks.slackBot ? onNest === 'yes' : null,
    featureCheck: asks.slackBot ? featureCheck : null,
    status: 'in_review' as const,
    ariError: null,
    reviewNote: null,
    reviewedAt: null,
    submittedAt: now,
  };
  let id: string;
  if (existing) {
    await db.update(submissions).set(fields).where(eq(submissions.id, existing.id));
    id = existing.id;
  } else {
    const [row] = await db
      .insert(submissions)
      .values({ ...fields, userId: user.id, day: mission.day, windowStart: window.start, windowEnd: window.end })
      .onConflictDoNothing()
      .returning({ id: submissions.id });
    if (!row) return { ok: false, error: "You've already sent this mission." };
    id = row.id;
    // sent again after "Undo ship": the saved answers aren't needed now
    await db.delete(submissionDrafts).where(and(eq(submissionDrafts.userId, user.id), eq(submissionDrafts.day, mission.day)));
  }

  // the files go with it (before Ari clones its repo); any it had before
  // that weren't sent again are dropped
  if (asks.models) {
    const dropped = await db.transaction(async (tx) => {
      const gone = await tx
        .delete(modelFiles)
        .where(and(eq(modelFiles.submissionId, id), notInArray(modelFiles.id, fileIds)))
        .returning({ key: modelFiles.key });
      await tx
        .update(modelFiles)
        .set({ submissionId: id })
        .where(and(inArray(modelFiles.id, fileIds), eq(modelFiles.userId, user.id), isNull(modelFiles.submissionId)));
      return gone;
    });
    await Promise.all(dropped.map((f) => deleteObject(f.key).catch(() => {})));
  }

  await sendToAri(id, { resend: Boolean(existing) });
  // "Got it!" on Slack, if that message is on; Slack trouble never blocks a submission
  await queueSubmissionMessage('received', id)
    .then((queued) => queued && kickQueue())
    .catch((error) => console.error(`[slack] couldn't queue the received message: ${error}`));
  return { ok: true };
}
