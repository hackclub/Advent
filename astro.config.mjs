// @ts-check
import { defineConfig, envField } from 'astro/config';
import node from '@astrojs/node';

const secret = /** @type {const} */ ({ context: 'server', access: 'secret' });

// Pages are prerendered to plain HTML by default (the landing page).
// Platform pages that need the signed-in user opt out with
// `export const prerender = false` and are rendered by the Node server.
export default defineConfig({
  site: 'https://advent.hackclub.com',
  // no request may be bigger than this (the default is 1 GB, enough to run the
  // server out of memory). The biggest real ones are 50 MB CAD files and tunes
  adapter: node({ mode: 'standalone', bodySizeLimit: 55 * 1024 * 1024 }),
  trailingSlash: 'ignore',

  // The addresses the server may believe it's being visited at. Orchard's proxy
  // passes the real one along (Host / X-Forwarded-*), but Astro only trusts it
  // if it's listed here; otherwise every request looks like it came to
  // http://localhost:4321, which breaks sign-in links and form posts.
  security: {
    allowedDomains: [{ hostname: 'advent.hackclub.com', protocol: 'https' }],
  },

  // Every setting the server reads, checked on startup. Values come from
  // the environment (or .env when developing; see .env.example).
  env: {
    schema: {
      DATABASE_URL: envField.string({ ...secret }),

      // Hack Club Auth (auth.hackclub.com): an app registered at
      // https://auth.hackclub.com/developer/apps
      HCA_ISSUER: envField.string({ ...secret, default: 'https://auth.hackclub.com', url: true }),
      HCA_CLIENT_ID: envField.string({ ...secret }),
      HCA_CLIENT_SECRET: envField.string({ ...secret }),
      HCA_SCOPE: envField.string({ ...secret, default: 'openid email name slack_id verification_status' }),

      // comma-separated Slack IDs who can use /admin
      ADMIN_SLACK_IDS: envField.string({ ...secret, default: '' }),
      // Advent's Slack bot (slack-manifest.yml). For now it checks who's in the
      // organisers' channel below, whose members are admins too
      SLACK_BOT_TOKEN: envField.string({ ...secret, optional: true }),
      SLACK_ADMIN_CHANNEL: envField.string({ ...secret, default: 'C0CQ4BPBS04' }),
      // #advent: everyone who signs in or RSVPs is added to it (email RSVPs
      // are DMed why) (the bot must be in it; empty turns this off)
      SLACK_ADVENT_CHANNEL: envField.string({ ...secret, default: 'C0CPEUY6RQV' }),

      // Hackatime: coding time needed inside a mission's 24 hours to submit
      HACKATIME_URL: envField.string({ ...secret, default: 'https://hackatime.hackclub.com', url: true }),
      HACKATIME_MIN_MINUTES: envField.number({ ...secret, default: 30, int: true, min: 0 }),
      // a Hackatime admin API key (scopes users:read and project_time:read):
      // reads coding time through the admin API, so private stats work too.
      // Unset, it's read from the public stats API.
      HACKATIME_ADMIN_KEY: envField.string({ ...secret, optional: true }),
      // Lapse (lapse.hackclub.com): a program key (pk_lapse_..., scopes
      // timelapse:read, user:read and admin:read). With it, hardware missions
      // pick their Lapse timelapses straight from Lapse (src/lib/lapse.ts),
      // and their time is those timelapses' durations. Unset, they pick
      // Hackatime projects in the "Lapse" language instead.
      LAPSE_API_URL: envField.string({ ...secret, default: 'https://api.lapse.hackclub.com/api', url: true }),
      LAPSE_PROGRAM_KEY: envField.string({ ...secret, optional: true }),
      // optional: lets the hardware ship checks (src/lib/shipChecks.ts) use more than GitHub's 60 calls an hour
      GITHUB_TOKEN: envField.string({ ...secret, optional: true }),
      // the Slack bot feature checker (checker/: its own deployment, inside
      // the cluster) and the secret it wants with every request. Unset, Slack
      // bot missions skip the feature check (reviewers check by hand)
      CHECKER_URL: envField.string({ context: 'server', access: 'secret', optional: true }),
      CHECKER_SECRET: envField.string({ ...secret, optional: true }),

      // Ari (Hack Club's review platform). Leave unset to keep
      // submissions in Advent without sending them for review.
      ARI_PROGRAM_ID: envField.string({ ...secret, optional: true }),
      ARI_SIGNING_SECRET: envField.string({ ...secret, optional: true }),
      ARI_WEBHOOK_SECRET: envField.string({ ...secret, optional: true }),

      // ClubAPI (clubapi.hackclub.com): which club a person leads or belongs to.
      // Needs a key with Read permission; leave it unset and the clubs box
      // simply never shows.
      CLUBAPI_URL: envField.string({ ...secret, default: 'https://clubapi.hackclub.com', url: true }),
      CLUBAPI_KEY: envField.string({ ...secret, optional: true }),

      // Loops (app.loops.so), for email: an API key (Settings > API).
      // The 3pm reminder sends the event below, and a workflow in Loops
      // triggered by it sends the email. Unset, no email goes.
      LOOPS_API_KEY: envField.string({ ...secret, optional: true }),
      LOOPS_NUDGE_EVENT: envField.string({ ...secret, default: 'advent.nudge' }),

      // Airtable, where staff look at program data: every user is uploaded
      // to a Sync API table every 5 minutes (src/lib/airtable.ts). The key is
      // a personal access token with data.records:write and
      // schema.bases:write on the base. Unset, nothing is synced.
      AIRTABLE_API_KEY: envField.string({ ...secret, optional: true }),
      AIRTABLE_BASE_ID: envField.string({ ...secret, optional: true }),
      // the Sync API table's name or id, and the sync id shown when setting
      // it up (and in its sync settings)
      AIRTABLE_USERS_TABLE: envField.string({ ...secret, default: 'Users' }),
      AIRTABLE_USERS_SYNC_ID: envField.string({ ...secret, optional: true }),

      // S3-compatible bucket (Cloudflare R2) for every upload: screenshots and
      // CAD files. Uploads go through this server, so it can be private.
      S3_ENDPOINT: envField.string({ ...secret, optional: true, url: true }),
      S3_REGION: envField.string({ ...secret, default: 'auto' }),
      S3_BUCKET: envField.string({ ...secret, optional: true }),
      S3_ACCESS_KEY_ID: envField.string({ ...secret, optional: true }),
      S3_SECRET_ACCESS_KEY: envField.string({ ...secret, optional: true }),
      // public address of the bucket, e.g. https://cdn.example.com
      S3_PUBLIC_URL: envField.string({ ...secret, optional: true, url: true }),
    },
  },
});
