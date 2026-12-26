// Pre-ship checks for a hardware mission's repo, like Fallen's
// SubmissionChecks: the submit page runs them as soon as the repo link is in
// (src/pages/api/ship-checks.ts) and shows each one passing, warning or
// failing, and sending the form runs them again (src/lib/submissions.ts), so
// a failure can't be skipped. Warnings don't block.
//
// They only ask what any PCB project has, not what one guide makes: PCB
// source files from any EDA tool, a bill of materials (bom.csv), a README.
// They read the repo with git (src/lib/gitRead.ts), which works on any git
// host, and which GitHub doesn't limit like its API. Where there's no git
// (local dev), they can only read GitHub repos, with the API instead: one call for the file list (60 an hour for the whole server
// without a token) and raw.githubusercontent.com for the README.
import { GITHUB_TOKEN } from 'astro:env/server';
import type { RepoRef } from '../../checker/gitHosts.mjs';
import type { FeatureCheckResult } from '../db/schema';
import { checkFeatures } from './featureChecker';
import { gitAvailable, gitRepoFiles } from './gitRead';
import { channelInfo, channelMembers, slackUser } from './slack';

// pending: still being worked out (the Slack bot feature check), so the
// page asks again in a few seconds
export type CheckStatus = 'pass' | 'warn' | 'fail' | 'pending';
// optional: never stops a submission, even while it's pending
export type ShipCheck = { key: string; label: string; status: CheckStatus; detail?: string; optional?: boolean };

/** What stops a submission: a failing check, or one that isn't done yet. */
export const blocking = (checks: ShipCheck[]) => checks.find((c) => !c.optional && (c.status === 'fail' || c.status === 'pending')) ?? null;

/** The same check, as advice: a failure is only a warning. */
const advisory = (c: ShipCheck): ShipCheck => ({ ...c, status: c.status === 'fail' ? 'warn' : c.status, optional: true });

const UNREACHABLE = 'repo_unreachable';

// PCB projects, from any tool: KiCad, EasyEDA (Pro; Standard's exported
// source is a .json named SCH_..., Schematic_... or PCB_...), Altium,
// Eagle / Fusion Electronics, Fritzing
const PCB_SOURCE =
  /\.(?:kicad_pro|kicad_sch|kicad_pcb|epro2?|eprj2?|epru|pcbdoc|schdoc|prjpcb|brd|sch|fzz|lch)$|easyeda[^/]*\.json$|(?:^|\/)(?:sch|schematic|pcb)_[^/]*\.json$/i;
const GERBERS = /gerber|\.(?:gbr|gtl|gbl|gto|gbo|gts|gbs|gko|gm1|drl|xln)$/i;
const BOM = /(?:^|\/)[^/]*bom[^/]*\.csv$/i;
const README = /^readme(?:\.(?:md|markdown|txt))?$/i;
const IMAGE = /!\[[^\]]*\]\([^)]+\)|<img\b/i;

// The empty KiCad template the guide hands out (its git blob hashes), and
// how small an untouched schematic / board is: a design's files are far bigger
const TEMPLATE_BLOBS = new Set(['5153cb2fdb26e3e92d08e7e54b3e3f9cc5a6e9b1', 'ee3356fa58e845cd84b54fa849054bd2883fce5b']);
const EMPTY_SCHEMATIC = 1000;
const EMPTY_BOARD = 4000;

type Tree = { path: string; type: string; sha: string; size?: number }[];
// readme: its text when git read it (undefined: fetch it)
type RepoFiles = { ok: true; tree: Tree; readme?: string | null } | { ok: false; status: number };

// short, so someone who fixes their repo and checks again sees it soon
const CACHE_FOR = 30_000;
const CACHE_MAX = 2000;
const cache = ((globalThis as { __adventShipChecks?: Map<string, { at: number; files: RepoFiles }> }).__adventShipChecks ??= new Map());

async function github(path: string): Promise<Response> {
  return fetch(`https://api.github.com/${path}`, {
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'advent.hackclub.com',
      ...(GITHUB_TOKEN ? { Authorization: `Bearer ${GITHUB_TOKEN}` } : {}),
    },
    signal: AbortSignal.timeout(8000),
  });
}

/** The repo's files, or why we couldn't see them (0: its host didn't answer). */
async function repoFiles(ref: RepoRef): Promise<RepoFiles> {
  const { key } = ref;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_FOR) return hit.files;
  let files: RepoFiles;
  // git first: it doesn't count against GitHub's API limit (src/lib/gitRead.ts)
  if (await gitAvailable()) {
    files = await gitRepoFiles(ref, README).catch((error) => {
      console.error(`[ship checks] git failed for ${key}: ${error}`);
      return { ok: false as const, status: 0 as const };
    });
    if (!files.ok && files.status === 0) return files; // not kept: try again next time
    return keep(key, files);
  }
  if (!ref.github) return { ok: false, status: 0 };
  const { owner, repo } = ref.github;
  try {
    const res = await github(`repos/${owner}/${repo}/git/trees/HEAD?recursive=1`);
    if (res.ok) {
      const body = (await res.json()) as { tree?: Tree };
      files = { ok: true, tree: body.tree ?? [] };
    } else if (res.status === 404 || res.status === 409) {
      // 404: private or missing; 409: an empty repo
      files = { ok: false, status: res.status };
    } else {
      console.error(`[ship checks] GitHub answered ${res.status} for ${key}`);
      return { ok: false, status: 0 }; // rate limited and the like: not kept
    }
  } catch {
    return { ok: false, status: 0 };
  }
  return keep(key, files);
}

function keep(key: string, files: RepoFiles): RepoFiles {
  // kept in order of being asked, so the oldest goes first when it's full
  cache.delete(key);
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value!);
  cache.set(key, { at: Date.now(), files });
  return files;
}

async function readme(owner: string, repo: string, path: string): Promise<string> {
  try {
    const res = await fetch(`https://raw.githubusercontent.com/${owner}/${repo}/HEAD/${path.split('/').map(encodeURIComponent).join('/')}`, {
      signal: AbortSignal.timeout(8000),
    });
    return res.ok ? (await res.text()).slice(0, 200_000) : '';
  } catch {
    return '';
  }
}

const check = (key: string, label: string, ok: boolean, detail: string, level: CheckStatus = 'fail'): ShipCheck =>
  ok ? { key, label, status: 'pass' } : { key, label, status: level, detail };

/** The repo's files, or the failing check that says why we can't see them. */
async function openRepo(ref: RepoRef): Promise<{ ok: true; files: Extract<RepoFiles, { ok: true }> } | { ok: false; checks: ShipCheck[] }> {
  const files = await repoFiles(ref);
  if (files.ok) return { ok: true, files };
  return { ok: false, checks: await unreachable(ref, files.status) };
}

/** What's wrong with a repo that only has to open and have a README, or null.
 *  A host that doesn't answer is a problem too: anyone can pick one that
 *  never will. (Without git, in local dev, we can't tell: it's let through.) */
export async function readmeProblem(ref: RepoRef): Promise<string | null> {
  const files = await repoFiles(ref);
  if (files.ok) return files.tree.some((f) => f.type === 'blob' && !f.path.includes('/') && README.test(f.path)) ? null : 'Your repo needs a README.';
  return blocking(await unreachable(ref, files.status))?.detail ?? null;
}

/** The check for a repo we couldn't open (status: as RepoFiles has it). */
async function unreachable(ref: RepoRef, status: number): Promise<ShipCheck[]> {
  if (status === 0) {
    // with git (or a token), the host not answering isn't our rate limit, so
    // it blocks like any failure; with neither, it's let through and
    // reviewers check the repo
    const strict = Boolean(ref.github && GITHUB_TOKEN) || (await gitAvailable());
    return [
      {
        key: UNREACHABLE,
        label: 'Repository is public',
        status: strict ? 'fail' : 'warn',
        detail: `${ref.github ? 'GitHub' : ref.host} didn't answer, so we couldn't check your repo. Try again in a minute.`,
      },
    ];
  }
  return [
    check(
      'repo',
      'Repository is public',
      false,
      status === 409 ? 'Your repo is empty. Upload your project folder to it.' : "We couldn't open your repo. Make sure the link is right and the repo is public.",
    ),
  ];
}

/** The checks for a hardware mission's repo. */
export async function hardwareChecks(ref: RepoRef): Promise<ShipCheck[]> {
  const opened = await openRepo(ref);
  if (!opened.ok) return opened.checks;
  const { files } = opened;

  const blobs = files.tree.filter((f) => f.type === 'blob' && !/(^|\/)[^/]*-backups\//i.test(f.path));
  const paths = blobs.map((f) => f.path);
  const readmeFile = blobs.find((f) => !f.path.includes('/') && README.test(f.path));
  // a README too big to be one isn't read (it's only looked at for pictures)
  const text =
    files.readme !== undefined
      ? (files.readme ?? '')
      : ref.github && readmeFile && (readmeFile.size ?? 0) <= 1_000_000
        ? await readme(ref.github.owner, ref.github.repo, readmeFile.path)
        : '';

  // KiCad files that are still the empty template, or as small as it (not
  // every host lets git look a size up: unknown isn't empty)
  const kicad = blobs.filter((f) => /\.kicad_(?:sch|pcb)$/i.test(f.path));
  const empty = kicad.filter(
    (f) =>
      TEMPLATE_BLOBS.has(f.sha) ||
      (f.size !== undefined && f.size < (f.path.toLowerCase().endsWith('.kicad_sch') ? EMPTY_SCHEMATIC : EMPTY_BOARD)),
  );

  return [
    check('repo', 'Repository is public', true, ''),
    check('readme', 'Has a README', !!readmeFile, 'Add a README.md that says what your project is and how you made it.'),
    check(
      'pcb_source',
      'PCB source files',
      paths.some((p) => PCB_SOURCE.test(p)),
      'Add your PCB project. KiCad: the .kicad_pro, .kicad_sch and .kicad_pcb files. EasyEDA (Pro or Standard): File → Export → EasyEDA Source, keeping the name it gives. Altium, Eagle and Fritzing files work too.',
    ),
    // KiCad only: the template is a KiCad project
    ...(kicad.length
      ? [
          check(
            'designed',
            'Schematic and board are designed',
            empty.length < kicad.length,
            'Your KiCad schematic and board look empty, like the template. Save your work in KiCad (Ctrl + S) and upload the files again.',
          ),
        ]
      : []),
    check('bom', 'Bill of materials (bom.csv)', paths.some((p) => BOM.test(p)), 'Add your bill of materials as a bom.csv: the JLCPCB export makes one.'),
    check('gerbers', 'Gerbers', paths.some((p) => GERBERS.test(p)), "Add your gerbers (a .zip of them is fine), so your board can be made. Already uploaded a .zip of them? Rename it to gerbers.zip so we can find it.", 'warn'),
    ...(readmeFile ? [check('readme_images', 'README has pictures', IMAGE.test(text), 'Show your schematic and PCB in your README.', 'warn')] : []),
  ];
}

// ---------------------------------------------------------------- Slack bot missions
//
// The guide builds a welcomer bot and asks for 2 extra features, a README
// and the bot living in a public channel, whose link is the demo. So: the
// repo opens and has a README; the channel is real, public, not archived
// (and theirs, or it's a warning); and the feature checker (checker/, its
// own sandboxed deployment running opencode) agrees the code does 2 things
// beyond the welcome message they describe. A combo mission's bot can be
// any bot (anyBot): it needs 2 things, not a welcome, and what's checked
// about the bot (channel, bot, features) only warns: the repo still blocks.

/** The channel ID in a Slack channel link: hackclub.slack.com/archives/C...
 *  (Copy link in Slack) or app.slack.com/client/T.../C... (the address bar) */
export function slackChannelId(link: string): string | null {
  let url: URL;
  try {
    url = new URL(link.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || !/(^|\.)slack\.com$/.test(url.hostname)) return null;
  const parts = url.pathname.split('/').filter(Boolean);
  const id = parts[0] === 'archives' ? parts[1] : parts[0] === 'client' ? parts[2] : undefined;
  return id && /^C[A-Z0-9]{6,14}$/.test(id) ? id : null;
}

export const MIN_FEATURES = 40;
export const MAX_FEATURES = 1500;

export type SlackBotInput = {
  repo: RepoRef;
  channel: string;     // the link they pasted
  features: string;    // how they describe the extra features
  botLink: string;     // which bot is theirs: its app's page, or its Slack profile
  slackId: string;     // theirs, to tell if the channel is theirs
  userId: string;      // theirs, for the feature checker's daily limit
  waitMs: number;      // how long to wait for the feature checker before "pending"
  anyBot?: boolean;    // any Slack bot (combo missions), not the guide's welcomer bot
};

/** The checks for a Slack bot mission, and what the feature checker said
 *  (null: it didn't get that far, or isn't set up). */
export async function slackBotChecks(input: SlackBotInput): Promise<{ checks: ShipCheck[]; features: FeatureCheckResult | null }> {
  const checks: ShipCheck[] = [];
  let features: FeatureCheckResult | null = null;

  // the repo, and the channel, at the same time
  const [opened, channel] = await Promise.all([openRepo(input.repo), channelChecks(input.channel, input.slackId, input.botLink)]);
  let repoOk = false;
  if (!opened.ok) checks.push(...opened.checks);
  else {
    const readmeFile = opened.files.tree.find((f) => f.type === 'blob' && !f.path.includes('/') && README.test(f.path));
    checks.push(
      check('repo', 'Repository is public', true, ''),
      check('readme', 'Has a README', !!readmeFile, 'Add a README.md that says what your bot is, what it does, a link to your channel, and what you made it with.'),
    );
    repoOk = true;
  }
  checks.push(...channel);

  // the features: described, then checked against the code
  const label = input.anyBot ? 'Does at least 2 things' : 'Does 2 things beyond welcoming people';
  const text = input.features.trim();
  if (text.length < MIN_FEATURES) {
    checks.push({ key: 'features', label, status: 'fail', detail: input.anyBot ? 'List what your bot does (at least 2 things) in the box above.' : 'List what your bot does beyond welcoming people (at least 2 things) in the box above.' });
  } else if (!repoOk) {
    checks.push({ key: 'features', label, status: 'fail', detail: "We'll check your features once we can open your repo." });
  } else {
    const answer = await checkFeatures(input.repo, text.slice(0, MAX_FEATURES), input.userId, input.waitMs, input.anyBot);
    if (answer === 'pending') {
      checks.push({ key: 'features', label, status: 'pending', detail: 'Reading your code... this takes about 20 seconds.' });
    } else if (answer === null) {
      // not set up: reviewers check by hand
      checks.push({ key: 'features', label, status: 'warn', detail: `We can't check this automatically right now: reviewers will look for your 2 ${input.anyBot ? '' : 'extra '}features.` });
    } else {
      features = answer;
      checks.push(
        answer.status === 'pass'
          ? { key: 'features', label, status: 'pass' }
          : answer.status === 'fail'
            ? { key: 'features', label, status: 'fail', detail: answer.reason }
            : { key: 'features', label, status: 'warn', detail: `${answer.reason} You can still submit: reviewers will look for your 2 ${input.anyBot ? '' : 'extra '}features.` },
      );
    }
  }
  // a combo mission's bot checks are optional; the repo's aren't
  const repoChecks = new Set(['repo', 'readme', UNREACHABLE]);
  return { checks: input.anyBot ? checks.map((c) => (repoChecks.has(c.key) ? c : advisory(c))) : checks, features };
}

async function channelChecks(link: string, slackId: string, botLink: string): Promise<ShipCheck[]> {
  const label = 'Your Slack channel is public';
  const id = slackChannelId(link);
  if (!id) {
    return [{ key: 'channel', label, status: 'fail', detail: 'Paste the link to the channel your bot is in: in Slack, right-click the channel, then Copy → Copy link.' }];
  }
  let info;
  try {
    info = await channelInfo(id);
  } catch {
    return [{ key: 'channel', label, status: 'warn', detail: "Slack didn't answer, so we couldn't check your channel. Reviewers will." }];
  }
  if (!info.ok) {
    if (info.error === 'channel_not_found') {
      return [{ key: 'channel', label, status: 'fail', detail: "We couldn't find that channel. It has to be a public channel in the Hack Club Slack." }];
    }
    console.error(`[ship checks] conversations.info ${id}: ${info.error}`);
    return [{ key: 'channel', label, status: 'warn', detail: "We couldn't check your channel right now. Reviewers will." }];
  }
  if (info.isPrivate) return [{ key: 'channel', label, status: 'fail', detail: 'Your channel is private: make it public, so reviewers can see your bot.' }];
  if (info.isArchived) return [{ key: 'channel', label, status: 'fail', detail: 'That channel is archived. Use a channel that is still open.' }];
  return [
    { key: 'channel', label, status: 'pass', detail: `#${info.name}` },
    await botCheck(id, botLink),
    ...(info.creator && info.creator !== slackId
      ? [{ key: 'channel_owner', label: 'Your own channel', status: 'warn' as const, detail: `#${info.name} was made by someone else. That's OK if your bot really lives there, but reviewers will check.` }]
      : []),
  ];
}

/** Which bot they say is theirs: an app ID (A...) from their app's page on
 *  api.slack.com/apps/A... (or app.slack.com/app-settings/T.../A...), or a member ID (U...) from its Slack profile link
 *  (hackclub.slack.com/team/U...) or pasted as it is. */
export function slackBotRef(link: string): { app: string } | { user: string } | null {
  const text = link.trim();
  const app = /(?:^|\/apps\/|\/app-settings\/T[A-Z0-9]+\/)(A[A-Z0-9]{6,14})(?:[/?#]|$)/.exec(text)?.[1];
  if (app) return { app };
  const user = /(?:^|\/team\/|\/user\/)([UW][A-Z0-9]{6,14})(?:[/?#]|$)/.exec(text)?.[1];
  return user ? { user } : null;
}

// how many members' profiles we look through for a bot named by its app
const MAX_LOOKED_AT = 300;

/** Their bot (the one they linked) is in the channel, as it has to be to
 *  see people join, and has its own picture rather than Slack's default.
 *  A profile link can be a user account their code runs as (a selfbot). */
async function botCheck(channel: string, botLink: string): Promise<ShipCheck> {
  const label = 'The bot is in the channel with their own pfp';
  const ref = slackBotRef(botLink);
  if (!ref) {
    return { key: 'bot', label, status: 'fail', detail: "Paste your bot's link: on api.slack.com/apps, open your app and copy the page's address (api.slack.com/apps/A...)." };
  }
  try {
    const { members, complete } = await channelMembers(channel);
    let bot = null;
    if ('user' in ref) {
      // a bot user, or a user account their own code runs (a selfbot): both
      // have to be in the channel with their own picture
      const user = await slackUser(ref.user);
      if (!user) return { key: 'bot', label, status: 'fail', detail: "We couldn't find that Slack account. Paste your bot's link: api.slack.com/apps/A..., or its Slack profile link." };
      if (members.includes(user.id)) bot = user;
    } else {
      // named by its app: look through the channel's members for its bot user
      for (let i = 0; i < Math.min(members.length, MAX_LOOKED_AT) && !bot; i += 8) {
        const users = await Promise.all(members.slice(i, Math.min(i + 8, MAX_LOOKED_AT)).map(slackUser));
        bot = users.find((u) => u?.isBot && u.appId === ref.app) ?? null;
      }
      if (!bot && (!complete || members.length > MAX_LOOKED_AT)) {
        return { key: 'bot', label, status: 'warn', detail: "Your channel is big, so we couldn't find your bot in it. Reviewers will check." };
      }
    }
    if (!bot) {
      return { key: 'bot', label, status: 'fail', detail: "Your bot isn't in your channel, so it can't see people join. Add it: type /invite @your-bot's-name in your channel, then check again." };
    }
    if (!bot.customPicture) {
      return {
        key: 'bot',
        label,
        status: 'fail',
        detail: bot.isBot
          ? `${bot.name} still has Slack's default picture. Give it its own: api.slack.com/apps → your app → Basic Information → App icon, then check again.`
          : `${bot.name} still has Slack's default picture. Give the account its own profile picture, then check again.`,
      };
    }
    return { key: 'bot', label, status: 'pass', detail: bot.isBot ? bot.name : `${bot.name} (a selfbot: a user account)` };
  } catch (error) {
    console.error(`[ship checks] bot in ${channel}: ${error}`);
    return { key: 'bot', label, status: 'warn', detail: "We couldn't check your bot right now. Reviewers will." };
  }
}
