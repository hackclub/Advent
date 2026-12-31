// Runs before every server-rendered page and API route: works out who's
// signed in, and keeps banned people out of everything, signed-out people
// out of the platform, everyone but admins out of it before it opens, and
// non-admins out of /admin (the Clubs Team may open /admin/clubs).
import { defineMiddleware } from 'astro:middleware';
import type { APIContext, MiddlewareNext } from 'astro';
import { currentUser } from './lib/session';
import { isAdmin, isClubsTeam } from './lib/admin';
import { platformOpen } from './lib/settings';
import { startSlackWorker } from './lib/slackQueue';
import { startAirtableSync } from './lib/airtable';
import { and, eq, inArray } from 'drizzle-orm';
import { db, submissions, type User } from './db';
import { profileShared } from './lib/hca';

// Sent with every page: no other site may show ours in a frame (so nobody
// can trick an organiser into clicking "Open the platform" through one),
// and other sites aren't told which page someone came from.
const SECURITY_HEADERS = {
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "frame-ancestors 'none'",
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'X-Content-Type-Options': 'nosniff',
};

// Pages rendered on request depend on who's asking, so no cache in front of
// us (Cloudflare caches by file extension, .csv included) may keep a copy
// and hand one person's page, or the admin RSVP export, to someone else.
const NO_STORE = 'private, no-store';

export const onRequest = defineMiddleware(async (context, next) => {
  const response = await guard(context, next);
  try {
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
      if (!response.headers.has(name)) response.headers.set(name, value);   // a stricter one of its own stays
    }
    // screenshots (/uploads/...) are the same for everyone and set their own
    if (!context.isPrerendered && !context.url.pathname.startsWith('/uploads/')) {
      response.headers.set('Cache-Control', NO_STORE);
    }
  } catch {
    // some responses' headers can't be changed: send them as they are
  }
  return response;
});

async function guard(context: APIContext, next: MiddlewareNext): Promise<Response> {
  context.locals.user = null;
  context.locals.isAdmin = false;
  context.locals.isClubsTeam = false;
  // prerendered pages (the landing page) are built ahead of time: no user
  if (context.isPrerendered) return next();
  // the Slack bot's queue and its once-a-minute checks (started once)
  startSlackWorker();
  // every user copied to Airtable every 5 minutes (started once, if set up)
  startAirtableSync();

  const user = await currentUser(context.cookies);
  context.locals.user = user;
  // banned: nothing but the page that says so, whatever they ask for
  if (user?.bannedAt) {
    if (context.url.pathname.startsWith('/api/')) return Response.json({ error: "You've been banned from Advent." }, { status: 403 });
    return next('/banned');
  }
  context.locals.isAdmin = await isAdmin(user);
  // Clubs Team members only get /admin/clubs. (They have no early access to
  // the platform: before it opens they can't sign in, like anyone else.)
  context.locals.isClubsTeam = !context.locals.isAdmin && (await isClubsTeam(user));

  const path = context.url.pathname;
  if (path.startsWith('/admin')) {
    if (!user) return context.redirect('/auth/login');
    const clubsPage = path === '/admin/clubs' || path.startsWith('/admin/clubs/');
    if (!context.locals.isAdmin && !(context.locals.isClubsTeam && clubsPage)) {
      // an empty 404: Astro fills it with the 404 page
      return new Response(null, { status: 404 });
    }
    return next();
  }

  const platform = path.startsWith('/app') || path.startsWith('/api/uploads') || path.startsWith('/api/model-files') ||
    path.startsWith('/api/ship-checks');
  if (platform && !context.locals.isAdmin && !(await platformOpen())) {
    // not open yet (switch at /admin): back to the landing page's RSVP box
    return context.redirect('/');
  }
  if (platform && !user) return context.redirect('/auth/login');
  if (user && path.startsWith('/app') && context.request.method === 'GET' && (await owesAddress(user))) {
    return context.redirect(`/auth/login?${new URLSearchParams({ address: '1', return_to: path + context.url.search })}`);
  }
  return next();
}

/** Like Fallen: someone who sent a project before submitting asked for
 *  their address (and, since Unified needs it, their birthday) has to share
 *  it, signing in again with Hack Club Auth's address and birthdate scopes,
 *  before they can use the platform. */
async function owesAddress(user: User): Promise<boolean> {
  if (profileShared(user)) return false;
  const [sent] = await db
    .select({ id: submissions.id })
    .from(submissions)
    .where(and(eq(submissions.userId, user.id), inArray(submissions.status, ['in_review', 'changes', 'approved'])))
    .limit(1);
  return Boolean(sent);
}
