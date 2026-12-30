// Ari, Hack Club's review platform: every submission is sent there as a
// "ship", and Ari tells us the reviewer's decision through a webhook
// (src/pages/api/webhooks/ari.ts).
import { Ari, AriApiError, AriInputError } from '@hackclub/ari';
import { comboKind, comboLabel } from './combo';
import { ARI_PROGRAM_ID, ARI_SIGNING_SECRET } from 'astro:env/server';
import { eq } from 'drizzle-orm';
import { db, missions, submissions, users } from '../db';
import { timelapseUrl } from './lapse';

let client: Ari | null = null;

export function ariConfigured(): boolean {
  return Boolean(ARI_PROGRAM_ID && ARI_SIGNING_SECRET);
}

/** The ship's review page in Ari, for organisers. */
export function ariUrl(ariId: string): string | null {
  if (!ARI_PROGRAM_ID) return null;
  return `https://ari.hackclub.com/p/${encodeURIComponent(ARI_PROGRAM_ID)}/review/${encodeURIComponent(ariId)}`;
}

function ari(): Ari {
  client ??= new Ari({ programId: ARI_PROGRAM_ID!, signingSecret: ARI_SIGNING_SECRET! });
  return client;
}

function describe(error: unknown): string {
  if (error instanceof AriInputError) return `Ari refused ${error.field}: ${error.message}`.slice(0, 300);
  if (error instanceof AriApiError) return `Ari refused it: ${error.code} (HTTP ${error.status})`.slice(0, 300);
  return error instanceof Error ? error.message.slice(0, 300) : "Couldn't reach Ari.";
}

/** Takes a ship back out of Ari's review ("Undo ship"). Ari only allows it
 *  while the review is still open. Resolves null once Ari no longer has it
 *  open (or never had it), or why it can't be taken back. */
export async function withdrawFromAri(submissionId: string): Promise<string | null> {
  if (!ariConfigured()) return null;
  const reviewed = "A reviewer has already looked at this one, so it can't be taken back.";
  try {
    await ari().ships.withdraw(submissionId);
    return null;
  } catch (error) {
    if (error instanceof AriApiError && error.code === 'not_found') return null;   // Ari never got it
    if (error instanceof AriApiError && error.code === 'not_queued') {
      // nothing open: already withdrawn (a retry), or already reviewed
      // ...or Ari never took it (it refused the ship when it was sent)
      try {
        const status = await ari().ships.status({ external_id: submissionId });
        return status.phase === 'withdrawn' ? null : reviewed;
      } catch (statusError) {
        if (statusError instanceof AriApiError && statusError.code === 'not_found') return null;
        console.error('[ari] status failed', submissionId, statusError);
        return "Couldn't reach the review system to take it back. Try again in a minute.";
      }
    }
    // the SDK doesn't retry a withdrawal: ask Ari whether it went through
    const status = await ari().ships.status({ external_id: submissionId }).catch(() => null);
    if (status?.phase === 'withdrawn') return null;
    console.error('[ari] withdraw failed', submissionId, error);
    return "Couldn't reach the review system to take it back. Try again in a minute.";
  }
}

/** Send (or, after "changes", send again) a submission for review.
 *  The outcome is saved on the submission: ariId, or ariError.
 *  reopen (an admin sending a rejected one again): once Ari takes it, it's
 *  back to in_review, without the old reviewer's note.
 *  updateMessage: send it as an update to the ship Ari has, with this note
 *  (resend is the same, with the note for changes a reviewer asked for).
 *  replace: Ari refuses an update to a ship still in its queue
 *  (already_queued), so withdraw that one first. Resolves whether Ari took it. */
export async function sendToAri(
  submissionId: string,
  opts: { resend?: boolean; reopen?: boolean; updateMessage?: string; replace?: boolean } = {},
): Promise<boolean> {
  if (!ariConfigured()) {
    await db.update(submissions).set({ ariError: 'Ari is not set up yet.' }).where(eq(submissions.id, submissionId));
    return false;
  }
  const [row] = await db
    .select({ s: submissions, u: users, m: missions })
    .from(submissions)
    .innerJoin(users, eq(users.id, submissions.userId))
    .innerJoin(missions, eq(missions.day, submissions.day))
    .where(eq(submissions.id, submissionId))
    .limit(1);
  if (!row) throw new Error(`no submission ${submissionId}`);
  const { s, u, m } = row;

  try {
    if (!u.email || !u.slackId) throw new Error('This account has no email or Slack ID from Hack Club Auth.');
    if (opts.replace) {
      // not_queued: nothing open to withdraw (say, a retry after the withdrawal
      // went through but the send didn't), so just send it
      await ari().ships.withdraw(s.id).catch((error) => {
        if (!(error instanceof AriApiError && error.code === 'not_queued')) throw error;
      });
    }
    // CAD missions go on Ari's hardware track. Ari auto-rejects any repo it
    // can't git clone, and a Printables page isn't one, so the repo is the one
    // Advent serves for the submission (src/pages/git) and the Printables page
    // is the demo link. Hardware missions go there too, with their GitHub
    // repo (there's no playable link, so the repo is the demo link as well).
    // The rest go on its software track.
    // Combo missions: as the parts the project involves would go. CAD alone
    // goes like a CAD mission; with a repo (hardware or software too), the
    // real repo, on the hardware track when there's a CAD or hardware part
    const combo = m.combo ? comboKind(s.projectKinds ?? []) : null;
    const designOnly = combo ? combo.cad && !combo.repo : m.cad;
    const track = designOnly
      ? { track: 'hardware' as const, repo_url: `${import.meta.env.SITE}/git/${s.id}.git`, demo_url: s.codeUrl }
      : combo && (combo.cad || combo.hardware)
        ? { track: 'hardware' as const, repo_url: s.codeUrl, demo_url: s.demoUrl ?? s.printablesUrl ?? s.codeUrl }
        : m.hardware
          ? { track: 'hardware' as const, repo_url: s.codeUrl, demo_url: s.codeUrl }
          : { track: 'software' as const, repo_url: s.codeUrl, demo_url: s.demoUrl ?? s.codeUrl };
    const result = await ari().ships.create({
      external_id: s.id,
      title: `Advent day ${s.day}: ${m.title}`.slice(0, 200),
      // their twist goes under the description, so reviewers see it in Ari;
      // so does a time waiver, since Ari will measure little or no time
      description: [
        s.description,
        // combo missions: which past missions it combines
        s.projectKinds?.length && `My project involves: ${comboLabel(s.projectKinds)}`,
        s.printablesUrl && `My design on Printables: ${s.printablesUrl}`,
        s.itchUrl && s.itchUrl !== s.demoUrl && `My game on itch.io: ${s.itchUrl}`,
        s.botChannelUrl && s.botChannelUrl !== s.demoUrl && `My bot's channel: ${s.botChannelUrl}`,
        s.guideTrack && `Guide I followed: ${s.guideTrack}`,
        s.twist && `What I made my own: ${s.twist}`,
        // music missions: their tune, to listen to
        s.audioUrl && `My tune (.wav): ${s.audioUrl}`,
        // Slack bot missions: the extra features, and what the checker found
        s.botLink && `My bot: ${s.botLink}`,
        s.botFeatures && `My bot's extra features: ${s.botFeatures}`,
        s.onNest !== null && `Hosted on Nest: ${s.onNest ? 'yes' : 'no'}`,
        // a pass is just "pass": the model's own words only matter when it has doubts
        s.featureCheck && (s.featureCheck.status === 'pass'
          ? `[Advent's feature check (opencode): pass]`
          : `[Advent's feature check (opencode): ${s.featureCheck.status}. ${s.featureCheck.reason}${
              s.featureCheck.features?.some((f) => f.confirmed)
                ? ` Found in the code: ${s.featureCheck.features.filter((f) => f.confirmed).map((f) => `${f.name} (${f.file})`).join('; ')}.`
                : ''
            }]`),
        s.lapseTimelapses.length > 0 && `My Lapse timelapses: ${s.lapseTimelapses.map(timelapseUrl).join(' ')}`,
        s.timeWaiver && `[Advent organizers waived the time requirement for this ship: ${s.timeWaiver}]`,
      ].filter(Boolean).join('\n\n'),
      maker: {
        email: u.email,
        name: u.name ?? u.email,
        slack_id: u.slackId,
        // Hackatime time: no program_minutes, since Ari measures it itself
        // from hackatime_projects and adds program time on top as
        // "Program-added", so sending it counted the same time twice.
        // Timelapses picked straight from Lapse are the other way round: Ari
        // can't be given them, so their time (checked here, src/lib/lapse.ts)
        // is program time, and no Hackatime projects are sent with them
        ...(s.lapseTimelapses.length ? { program_minutes: Math.round(s.hackatimeSeconds / 60) } : {}),
      },
      ...track,
      thumbnail_url: s.screenshotUrl,
      hackatime_projects: s.lapseTimelapses.length ? [] : s.hackatimeProjects,
      // Ari only hands a hardware ship to fraud review (Telescreen) when it has
      // journal entries; without one it skips straight to review. The
      // description makes that entry, with no minutes: Ari adds a journal's
      // minutes to the Lapse time it measures ("Devlogs"), which would count
      // the same work twice. Software ships go to fraud review on their commits.
      // A ship with nothing for Ari to measure time from (a time waiver with
      // no Hackatime projects or timelapses picked) gets that entry too: Ari
      // refuses a ship with no Hackatime project, journal or program time.
      ...(designOnly
        ? { journals: [{ at: s.submittedAt, minutes: 0, text: s.description }] }
        : {
            evidence: ['commits'] as const,
            ...(!s.hackatimeProjects.length && !s.lapseTimelapses.length
              ? { journals: [{ at: s.submittedAt, minutes: 0, text: s.description }] }
              : {}),
          }),
      // Ari counts a ship with the same ship date as one it already has
      // ("duplicate") and keeps the old version, so an update an admin sends
      // (nothing resubmitted, so submittedAt hasn't moved) is dated now
      shipped_at: opts.updateMessage ? new Date() : s.submittedAt,
      // Ari refuses the whole ship if this has more than 24 keys (empty ones
      // count too). Combo missions' extras are only in the description above
      meta: {
        advent_day: s.day,
        mission_title: m.title,
        cad_mission: m.cad,
        hardware_mission: m.hardware,   // its time is Lapse recordings only
        lapse_timelapses: s.lapseTimelapses.map(timelapseUrl),   // ...picked straight from Lapse (LAPSE_PROGRAM_KEY): their durations are the program-added time
        twist: s.twist,                 // "What did you make your own?" (missions that ask)
        audio_url: s.audioUrl,          // music missions: their tune (.wav), if they sent one
        guide_track: s.guideTrack,      // two-version missions: 'beginner', 'expert', or what they did instead
        slack_bot_mission: m.slackBot,
        bot_features: s.botFeatures,     // Slack bot missions: their 2 extra features, in their words
        bot_link: s.botLink,             // ...and which bot is theirs
        on_nest: s.onNest,               // ...and whether they say it's on Nest (Nest sticker)
        // ...and what the feature checker said (pass, fail, error), and found
        feature_check: s.featureCheck?.status ?? null,
        feature_check_reason: s.featureCheck?.reason ?? null,
        feature_check_found: (s.featureCheck?.features ?? []).filter((f) => f.confirmed).map((f) => `${f.name} (${f.file})`),
        time_waived: Boolean(s.timeWaiver),   // an admin let them send it without the time check
        time_waiver_reason: s.timeWaiver,
        github_username: u.githubUsername,
        source_url: s.sourceUrls[0] ?? null,   // the first Onshape document (kept for older readers)
        source_urls: s.sourceUrls,             // every Onshape document
        window_start: s.windowStart.toISOString(),
        window_end: s.windowEnd.toISOString(),
        time_zone: u.timezone,
      },
      ...(opts.updateMessage || opts.resend
        ? { is_update: true, update_message: opts.updateMessage ?? 'Sent again after the changes the reviewer asked for.' }
        : {}),
    });
    if (result.status === 'duplicate' && (opts.updateMessage || opts.resend)) {
      console.warn('[ari] update came back as a duplicate: Ari kept the version it had', submissionId, result.id);
    }
    await db
      .update(submissions)
      .set({
        ariId: result.id,
        ariError: null,
        ...(opts.reopen ? { status: 'in_review' as const, reviewNote: null, reviewedAt: null } : {}),
      })
      .where(eq(submissions.id, s.id));
    return true;
  } catch (error) {
    console.error('[ari] send failed', submissionId, error);
    await db.update(submissions).set({ ariError: describe(error) }).where(eq(submissions.id, s.id));
    return false;
  }
}
