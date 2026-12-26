import { sql } from 'drizzle-orm';
import {
  boolean,
  customType,
  date,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';

/** What the Slack bot feature checker (checker/server.mjs) said about a
 *  repo: pass, fail, or error (it couldn't check). */
export type FeatureCheckResult = {
  status: 'pass' | 'fail' | 'error';
  reason: string;
  features?: { name: string; file: string; confirmed: boolean }[];
  sha?: string;
};

const timestamps = {
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
};

/** Someone who signed in with Hack Club Auth. */
export const users = pgTable('users', {
  id: uuid('id').primaryKey().defaultRandom(),
  /** Hack Club Auth's public ID ("ident!...") */
  hcaId: text('hca_id').notNull().unique(),
  slackId: text('slack_id'),
  email: text('email'),
  name: text('name'),
  /** IANA time zone, e.g. "Europe/London", from the browser at sign-up.
   *  Missions open at midnight ET for everyone; this is passed on to reviews. */
  timezone: text('timezone').notNull(),
  /** from Hack Club Auth's verification_status scope */
  verificationStatus: text('verification_status'),
  yswsEligible: boolean('ysws_eligible').notNull().default(false),
  bannedAt: timestamp('banned_at', { withTimezone: true }),
  /** asked on their first submission, then filled in for them after that
   *  (they can change it on any submission) */
  githubUsername: text('github_username'),
  /** Hack Club Auth's access token and the scopes it was given, kept so
   *  their address (the `address` scope, asked for when they first submit,
   *  as Fallen does) can be read later for prizes. A plain sign-in doesn't
   *  swap a token that can read the address for one that can't. */
  hcaToken: text('hca_token'),
  hcaScopes: text('hca_scopes'),
  /** the Slack bot's messages they've turned off at /app/settings
   *  (see MESSAGE_CHOICES in src/lib/slackMessages.ts) */
  slackMuted: text('slack_muted')
    .array()
    .notNull()
    .default(sql`'{}'::text[]`),
  ...timestamps,
});

/** A signed-in browser. The cookie holds a random token; only its SHA-256 is stored. */
export const sessions = pgTable('sessions', {
  id: text('id').primaryKey(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

/** One door of the calendar. Edited by admins at /admin/missions. */
export const missions = pgTable('missions', {
  day: integer('day').primaryKey(),
  /** the calendar date it runs; it opens at midnight ET that day */
  date: date('date').notNull(),
  title: text('title').notNull().default(''),
  /** the overview's short intro under the title, in Markdown */
  description: text('description').notNull().default(''),
  /** the picture on the overview's right (an image address) */
  imageUrl: text('image_url').notNull().default(''),
  /** who wrote the guide: their Slack name ("javi", shown as @javi) and
   *  Slack ID (for their photo) */
  authorName: text('author_name').notNull().default(''),
  authorSlackId: text('author_slack_id').notNull().default(''),
  /** the "Already an expert?" box: what to make instead of following the guide */
  expertText: text('expert_text').notNull().default(''),
  /** the "Requirements" box: one requirement per line */
  requirements: text('requirements').notNull().default(''),
  /** the guide, in Markdown. Each "# Heading" starts a section (its own
   *  page in the guide), each "## Heading" a part inside that section */
  guide: text('guide').notNull().default(''),
  /** a second, expert version of the guide (Markdown, like `guide`). When
   *  it's filled in, the overview offers both: a card for each version
   *  (picture, short description, button), and `guide` is the beginner one */
  expertGuide: text('expert_guide').notNull().default(''),
  /** the two cards: each version's picture (an image address) and short
   *  description (Markdown) */
  beginnerImage: text('beginner_image').notNull().default(''),
  beginnerBlurb: text('beginner_blurb').notNull().default(''),
  expertImage: text('expert_image').notNull().default(''),
  expertBlurb: text('expert_blurb').notNull().default(''),
  /** the expert version's own overview: its description, picture, "Already
   *  an expert?" box and requirements (each left empty = the same as the
   *  beginner version's) */
  expertDescription: text('expert_description').notNull().default(''),
  /** the expert version's picture on the overview's right (empty = the same) */
  expertImageUrl: text('expert_image_url').notNull().default(''),
  expertExpertText: text('expert_expert_text').notNull().default(''),
  expertRequirements: text('expert_requirements').notNull().default(''),
  /** a CAD mission: the submit form asks for a Printables link instead of a
   *  GitHub repo and playable link (time still comes from Hackatime, where
   *  Lapse shows up as a project) */
  cad: boolean('cad').notNull().default(false),
  /** a game dev mission: the playable link has to be an itch.io page */
  game: boolean('game').notNull().default(false),
  /** a hardware mission (PCBs in KiCad and the like): the submit form asks
   *  for a GitHub repo and a screenshot, no playable link, and the time has
   *  to be Lapse recordings (Hackatime projects in the "Lapse" language) */
  hardware: boolean('hardware').notNull().default(false),
  /** the submit form asks "What did you make your own?" (required), for
   *  guided missions where a copy of the tutorial isn't approved */
  askTwist: boolean('ask_twist').notNull().default(false),
  /** the submit form has an optional "Your tune" box for a .wav file, for
   *  music missions (served at /uploads/<id>.wav, like screenshots) */
  askAudio: boolean('ask_audio').notNull().default(false),
  /** the least time (Hackatime or Lapse) a project needs to be sent to this
   *  mission, in minutes; empty: the site's HACKATIME_MIN_MINUTES setting
   *  (minMinutes in src/lib/submissions.ts) */
  minMinutes: integer('min_minutes'),
  /** a "combine 2 or more past missions" mission: people pick what their
   *  project involves (web dev, game dev, Slack bot, CAD, hardware), and the
   *  submit form asks for what each of those needs (src/lib/combo.ts) */
  combo: boolean('combo').notNull().default(false),
  /** a Slack bot mission: the playable link is the public Slack channel the
   *  bot lives in, and the pre-ship checks look at that channel and ask
   *  opencode whether the bot does 2 things beyond its welcome message
   *  (src/lib/shipChecks.ts, checker/) */
  slackBot: boolean('slack_bot').notNull().default(false),
  /** unpublished missions never open, even on their date */
  published: boolean('published').notNull().default(false),
  /** on hold: a published mission that doesn't open, even once its time
   *  comes, until an admin releases it (the hold button at
   *  /admin/missions/N), for when it isn't ready on time */
  held: boolean('held').notNull().default(false),
  /** when its hold was last lifted, so a late release still gets its
   *  Slack announcement */
  releasedAt: timestamp('released_at', { withTimezone: true }),
  ...timestamps,
});

export const submissionStatus = pgEnum('submission_status', [
  'in_review', // waiting for (or being) reviewed in Ari
  'changes', // the reviewer asked for changes: it can be sent again
  'approved',
  'rejected',
]);

/** Someone's project for one day's mission. One per person per day. */
export const submissions = pgTable(
  'submissions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    day: integer('day')
      .notNull()
      .references(() => missions.day),
    /** the git repo, or the Printables page (CAD missions) */
    codeUrl: text('code_url').notNull(),
    /** the playable link (none for CAD missions) */
    demoUrl: text('demo_url'),
    /** CAD missions on Onshape: the public share link of each document (a design can span several) */
    sourceUrls: text('source_urls')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    screenshotUrl: text('screenshot_url').notNull(),
    description: text('description').notNull(),
    hackatimeProjects: text('hackatime_projects')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    /** hardware missions with LAPSE_PROGRAM_KEY set: the Lapse timelapses
     *  picked (their IDs), whose durations are the time (src/lib/lapse.ts) */
    lapseTimelapses: text('lapse_timelapses')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    /** ...and the Hackatime projects Lapse synced those timelapses to, so
     *  the timelapses' time in them isn't counted again for another day's
     *  mission (not sent to Ari: the timelapses' time goes as program time) */
    lapseHackatimeProjects: text('lapse_hackatime_projects')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    /** coding time in those projects inside the mission's window, at submit time */
    hackatimeSeconds: integer('hackatime_seconds').notNull(),
    /** sent without the time check, because an admin waived it for them
     *  (time_waivers): why, as the admin wrote it */
    timeWaiver: text('time_waiver'),
    /** "What did you make your own?": their twist on the tutorial, on
     *  missions that ask (missions.askTwist) */
    twist: text('twist'),
    /** music missions (missions.askAudio): the .wav of their tune, if they
     *  sent one (optional): its address, /uploads/<id>.wav on this site */
    audioUrl: text('audio_url'),
    /** combo missions (missions.combo): what the project involves, from
     *  COMBO_KINDS in src/lib/combo.ts ('web', 'game', 'slackBot', 'cad', 'hardware') */
    projectKinds: text('project_kinds').array(),
    /** combo missions with a CAD part and a repo: the design's Printables
     *  page (codeUrl is the repo then; with no repo, codeUrl is this page) */
    printablesUrl: text('printables_url'),
    /** combo missions with a game dev part: its itch.io page, and with a
     *  Slack bot part: the public channel the bot is in. demoUrl is the first
     *  of their site, this itch.io page and this channel they have */
    itchUrl: text('itch_url'),
    botChannelUrl: text('bot_channel_url'),
    /** missions with two versions of the guide: which one they followed,
     *  'beginner' or 'expert', or (picking Other) what they did instead,
     *  in their words */
    guideTrack: text('guide_track'),
    /** Slack bot missions: the bot's extra features, as they described them
     *  for the pre-ship check */
    botFeatures: text('bot_features'),
    /** Slack bot missions: which bot is theirs (its app's page on
     *  api.slack.com/apps, or its Slack profile link) */
    botLink: text('bot_link'),
    /** Slack bot missions: whether they say it's hosted on Nest, Hack
     *  Club's free Linux server (those get a Nest sticker) */
    onNest: boolean('on_nest'),
    /** Slack bot missions: what the feature checker said at submit time
     *  ({ status, reason, features }), for reviewers */
    featureCheck: jsonb('feature_check').$type<FeatureCheckResult>(),
    /** "How did you find today's guide?" (optional) */
    guideFeedback: text('guide_feedback'),
    /** the mission's 24 hours (midnight to midnight ET) */
    windowStart: timestamp('window_start', { withTimezone: true }).notNull(),
    windowEnd: timestamp('window_end', { withTimezone: true }).notNull(),
    status: submissionStatus('status').notNull().default('in_review'),
    /** Ari's ID for this submission, once it was sent */
    ariId: text('ari_id'),
    /** why it couldn't be sent to Ari, if it couldn't */
    ariError: text('ari_error'),
    /** the reviewer's note to the participant */
    reviewNote: text('review_note'),
    reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
    submittedAt: timestamp('submitted_at', { withTimezone: true }).notNull().defaultNow(),
    ...timestamps,
  },
  (t) => [unique('submissions_user_day').on(t.userId, t.day)],
);

/**
 * What someone had sent for a day before they took it back ("Undo ship",
 * allowed until the mission closes while the review is still open). The
 * submit form fills itself in from this, so sending it again (say, after
 * moving their bot to Nest) is quick. One per person per day; replaced by
 * the next undo, deleted once they send it again.
 */
export const submissionDrafts = pgTable(
  'submission_drafts',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    day: integer('day')
      .notNull()
      .references(() => missions.day),
    /** the form's fields as they were sent (see SubmissionDraftFields) */
    fields: jsonb('fields').$type<SubmissionDraftFields>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.day] })],
);

export interface SubmissionDraftFields {
  codeUrl: string;
  demoUrl: string | null;
  sourceUrls: string[];
  screenshotUrl: string;
  description: string;
  hackatimeProjects: string[];
  /** hardware missions: the Lapse timelapses picked */
  lapseTimelapses?: string[];
  guideFeedback: string | null;
  twist: string | null;
  /** music missions: their tune's .wav, if they sent one */
  audioUrl?: string | null;
  /** combo missions: what the project involves, and their Printables page */
  projectKinds?: string[] | null;
  printablesUrl?: string | null;
  itchUrl?: string | null;
  botChannelUrl?: string | null;
  guideTrack?: string | null;
  botFeatures: string | null;
  botLink: string | null;
  onNest: boolean | null;
  /** CAD missions: the files that were sent (they stay uploaded, unattached) */
  modelFileIds: string[];
}

/**
 * An admin letting one person send one day's mission without the
 * Hackatime/Lapse time check (they forgot to record it, Hackatime was down...),
 * added at /admin/missions/N. Their submission notes the waiver, and Ari is told.
 */
export const timeWaivers = pgTable(
  'time_waivers',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    day: integer('day')
      .notNull()
      .references(() => missions.day),
    /** why, as the admin wrote it ("forgot to start Lapse, PCB checked in #advent") */
    reason: text('reason').notNull(),
    /** no Hackatime/Lapse time check (picking projects is optional, no minimum) */
    skipTime: boolean('skip_time').notNull().default(true),
    /** they can send it after the mission closes (the time still counts from its 24 hours) */
    late: boolean('late').notNull().default(false),
    /** the admin who added it */
    grantedBy: uuid('granted_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique('time_waivers_user_day').on(t.userId, t.day)],
);

export type TimeWaiver = typeof timeWaivers.$inferSelect;

/** Ari webhook deliveries already handled, so a resend isn't applied twice. */
export const ariDeliveries = pgTable('ari_deliveries', {
  deliveryId: text('delivery_id').primaryKey(),
  event: text('event').notNull(),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
});

export type User = typeof users.$inferSelect;
export type Mission = typeof missions.$inferSelect;
export type Submission = typeof submissions.$inferSelect;

/** Site-wide settings that admins change at /admin, one row per key. */
export const settings = pgTable('settings', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
});

/** Emails from the landing page's form, collected before the platform opens. */
export const rsvps = pgTable('rsvps', {
  email: text('email').primaryKey(),   // lowercased
  timezone: text('timezone'),          // the browser's, if it sent one
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export type Rsvp = typeof rsvps.$inferSelect;

/** Postgres' type for raw bytes (drizzle has no built-in one). */
const bytea = customType<{ data: Buffer }>({ dataType: () => 'bytea' });

/**
 * Screenshots, kept in the database when no S3 bucket is set up (see
 * src/lib/storage.ts). The row is made when the upload starts (data is
 * empty until the file arrives), and the picture is served at
 * /uploads/<id>.<extension>.
 */
export const screenshots = pgTable('screenshots', {
  id: text('id').primaryKey(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  type: text('type').notNull(),
  /** the picture, for screenshots from before R2 */
  data: bytea('data'),
  /** when the picture was put in R2 (at screenshots/<id>.<extension>) */
  storedAt: timestamp('stored_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * CAD files for a CAD mission (a STEP export is required; the rest are
 * optional), kept in R2. Uploaded from the submit form with FilePond
 * (src/pages/api/model-files), linked to the submission when it's sent, and
 * served inside its git repo for Ari (src/pages/git). Until then
 * submissionId is empty.
 */
export const modelFiles = pgTable('model_files', {
  id: text('id').primaryKey(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  submissionId: uuid('submission_id').references(() => submissions.id, { onDelete: 'cascade' }),
  /** the file's name, cleaned up (see src/lib/modelFiles.ts) */
  name: text('name').notNull(),
  size: integer('size').notNull(),
  /** where it is in R2 */
  key: text('key').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export type ModelFile = typeof modelFiles.$inferSelect;

/** One send from the Slack console (/admin/slack): who it went to and what
 *  it said. Its messages are slackMessages with this batchId. */
export const slackBatches = pgTable('slack_batches', {
  id: uuid('id').primaryKey().defaultRandom(),
  /** who it went to, in words ("Everyone who sent day 3") */
  audience: text('audience').notNull(),
  /** the message as written, placeholders and all */
  text: text('text').notNull(),
  sentBy: uuid('sent_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const slackMessageStatus = pgEnum('slack_message_status', ['queued', 'sending', 'sent', 'failed']);

/**
 * Every message the Slack bot sends, as a queue: rows are made "queued" and
 * a worker (src/lib/slackQueue.ts) sends them in order, a few a second, so
 * big sends keep to Slack's limits and carry on after a restart.
 */
export const slackMessages = pgTable(
  'slack_messages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    batchId: uuid('batch_id').references(() => slackBatches.id, { onDelete: 'cascade' }),
    /** why it was sent: custom, test, received, approved, changes, rejected,
     *  announce, afternoon or reminder (see src/lib/slackMessages.ts) */
    kind: text('kind').notNull(),
    /** a Slack user ID (a DM) or a channel ID */
    channel: text('channel').notNull(),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    submissionId: uuid('submission_id').references(() => submissions.id, { onDelete: 'set null' }),
    /** the message, placeholders filled in (Slack mrkdwn) */
    text: text('text').notNull(),
    /** the grey line under a DM ("_Reminders_ · Choose which
     *  messages you get"): the message's group, or null for none */
    footer: text('footer'),
    /** for messages sent once per person (say, day 3's 3pm reminder to
     *  someone): a second one with the same key isn't queued */
    dedupeKey: text('dedupe_key').unique(),
    status: slackMessageStatus('status').notNull().default('queued'),
    error: text('error'),
    attempts: integer('attempts').notNull().default(0),
    /** Slack's timestamp for the sent message */
    slackTs: text('slack_ts'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    sentAt: timestamp('sent_at', { withTimezone: true }),
  },
  (t) => [index('slack_messages_status').on(t.status, t.createdAt), index('slack_messages_batch').on(t.batchId)],
);

export type SlackMessage = typeof slackMessages.$inferSelect;

export const emailStatus = pgEnum('email_status', ['queued', 'sending', 'sent', 'failed']);

/**
 * Every email sent through Loops, as a queue like slack_messages: each row
 * is an event sent to Loops, whose workflow sends the email (designed in
 * Loops). src/lib/email.ts makes the rows and sends them a few a second.
 */
export const emails = pgTable(
  'emails',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** why it was sent: afternoon (the 3pm reminder) */
    kind: text('kind').notNull(),
    to: text('to').notNull(),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    /** the Loops event sent (advent.nudge), whose workflow sends the email */
    event: text('event').notNull(),
    /** the event's properties (day, title, hours, missionUrl) */
    data: jsonb('data').$type<Record<string, string>>().notNull(),
    /** one email per key (day 3's 3pm email to someone); also sent to
     *  Loops as the Idempotency-Key, so a retry is never a second email */
    dedupeKey: text('dedupe_key').unique(),
    status: emailStatus('status').notNull().default('queued'),
    error: text('error'),
    attempts: integer('attempts').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    sentAt: timestamp('sent_at', { withTimezone: true }),
  },
  (t) => [index('emails_status').on(t.status, t.createdAt)],
);

/**
 * A Hack Club club that has someone on Advent. Made automatically the first
 * time one of the club's leaders or members signs in (src/lib/clubs.ts):
 * there's no activating. The ID is ClubAPI's (the club's Airtable record ID).
 */
export const clubs = pgTable('clubs', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  ...timestamps,
});

/** Someone on Advent who ClubAPI says belongs to a club. Kept in step with
 *  ClubAPI each time they sign in (and daily while they use the site). */
export const clubMembers = pgTable(
  'club_members',
  {
    clubId: text('club_id')
      .notNull()
      .references(() => clubs.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** 'leader', 'co-leader' or 'member' */
    role: text('role').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.clubId, t.userId] }), index('club_members_user').on(t.userId)],
);

/** Clubs Team members, added at /admin/clubs by an admin. Once the platform
 *  is open they sign in like anyone else, and can use /admin/clubs only. */
export const clubsTeam = pgTable('clubs_team', {
  slackId: text('slack_id').primaryKey(),
  /** who added them (their name, for the list) */
  addedBy: text('added_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export type Club = typeof clubs.$inferSelect;

/**
 * The gift shop's prizes (Tier II onwards: Tier I's stickers are fixed in
 * src/lib/prizes.ts), added at /admin/prizes. The picture is uploaded there
 * and served like a screenshot, at /uploads/<id>.<extension>.
 */
export const prizes = pgTable('prizes', {
  id: uuid('id').primaryKey().defaultRandom(),
  /** 'tier-2', 'tier-3', 'tier-4' or 'bonus' (see PRIZE_TIERS) */
  tier: text('tier').notNull(),
  title: text('title').notNull(),
  description: text('description').notNull().default(''),
  /** the picture's address, e.g. /uploads/abc.webp */
  image: text('image').notNull(),
  /** order inside its tier (lowest first) */
  position: integer('position').notNull().default(0),
  ...timestamps,
});

export type Prize = typeof prizes.$inferSelect;

/**
 * What was last sent to Airtable for each person's day (each mission has its own table)
 * (src/lib/airtable.ts), so only changed submissions are sent again and a
 * screenshot is attached once rather than on every sync.
 */
export const airtableSubmissions = pgTable('airtable_submissions', {
  /** "<user id>:<day>", the record's Submission Key in Airtable */
  key: text('key').primaryKey(),
  /** the day's table it's in (one table per mission) */
  tableId: text('table_id'),
  /** Airtable's record ID */
  recordId: text('record_id').notNull(),
  /** a hash of the fields last sent ('withdrawn' once marked Withdrawn) */
  hash: text('hash').notNull(),
  /** the screenshot address last attached */
  screenshotUrl: text('screenshot_url'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});
