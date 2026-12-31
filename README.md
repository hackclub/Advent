# Advent

Hack Club's Advent: a daily coding mission for teens, 15–24 December 2026.

Built with [Astro](https://astro.build) and run as a Node server, with Postgres.

| Where | What |
| --- | --- |
| `src/pages/index.astro` | the landing page (advent.hackclub.com) |
| `src/pages/app/` | the platform (advent.hackclub.com/app) |
| `src/pages/app/mission/[day].astro` | a day's mission: guide, submission form, review status |
| `src/pages/admin/` | organisers: open the platform, RSVPs, edit missions, see submissions (admins: Slack IDs in `ADMIN_SLACK_IDS`, plus members of the organisers' Slack channel, looked up by the bot in `SLACK_BOT_TOKEN`: make it from `slack-manifest.yml`) |
| `src/pages/auth/` | signing in with Hack Club Auth |
| `src/pages/api/` | uploads (screenshots, CAD files), the Ari webhook |
| `src/layouts/Platform.astro` | the frame shared by every platform page |
| `src/styles/` | `style.css` (shared), `platform.css`, `admin.css` |
| `src/scripts/landing.ts` | the landing page's animations |
| `src/db/schema.ts` | the database tables (Drizzle); migrations are in `drizzle/` |
| `src/lib/` | schedule, Hackatime, Ari, R2 storage and session code |
| `public/assets/` | images and fonts, served as `/assets/...` |

## Running it

Needs Node 22.23.4+, [pnpm](https://pnpm.io) and Docker (for Postgres).

```sh
pnpm install
cp .env.example .env      # then fill it in: astro.config.mjs describes every setting
docker compose up -d      # Postgres on localhost:5433
pnpm dev                  # http://localhost:4321 (applies new migrations first)
```

Other commands: `pnpm check` (type-check), `pnpm build` then `pnpm start` (production server,
which also applies new migrations as it starts), `pnpm db:migrate` (just the migrations),
`pnpm db:generate` (a new migration after changing `src/db/schema.ts`), `pnpm db:studio`.

## How it works

- **Before launch**: until an admin presses "Open the platform" at `/admin`, the landing page only
  takes RSVPs (emails, downloadable as a CSV from `/admin`) and only admins can sign in. Anyone
  else who gets as far as Hack Club Auth is RSVPed with their account's email instead.
- **Signing in**: Hack Club Auth (OpenID Connect). The landing page's form sends the browser's time
  zone, which is saved once, at sign-up.
- **Missions**: 10 doors, written by admins at `/admin`. Each one opens at midnight Eastern Time
  on its date, for 24 hours, for everyone at once. Unpublished missions never open.
- **Submitting**: a code link, a demo link, a screenshot and the Hackatime projects worked in. CAD
  missions ask for a Printables link and the design files (a STEP export required) instead, and
  Ari reviews them through a git repo Advent serves at `/git/<submission id>.git`. Every upload
  is kept in Cloudflare R2 (the `S3_` settings). It needs `HACKATIME_MIN_MINUTES` (default 30) of
  Hackatime time inside the person's window.
- **Bans**: admins ban people at `/admin/bans` or from one of their submissions. Whatever page they
  open, they only see `src/pages/banned.astro` (`src/middleware.ts` checks every request).
- **Review**: every submission is sent to Ari. Ari's webhook (`/api/webhooks/ari`) marks it approved,
  changes or rejected. "Days complete" counts approved days. After "changes", it can be sent again.
