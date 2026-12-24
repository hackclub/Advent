// Hack Club Auth sends people back here after they sign in.
import type { APIRoute } from 'astro';
import { db, users } from '../../db';
import { eq } from 'drizzle-orm';
import { addressIn, addressPortalUrl, birthdateIn, exchangeCode, fetchIdentity } from '../../lib/hca';
import { currentUser, safeReturnTo, startSession } from '../../lib/session';
import { isAdmin } from '../../lib/admin';
import { platformOpen } from '../../lib/settings';
import { addRsvp, cleanEmail } from '../../lib/rsvps';
import { addToAdventChannel } from '../../lib/slack';
import { syncClubs } from '../../lib/clubs';

export const prerender = false;

export const GET: APIRoute = async ({ url, cookies, redirect }) => {
  const state = cookies.get('advent_oauth_state')?.value;
  const timezone = cookies.get('advent_tz')?.value ?? 'UTC';
  cookies.delete('advent_oauth_state', { path: '/auth' });
  cookies.delete('advent_tz', { path: '/auth' });
  const returnTo = safeReturnTo(cookies.get('advent_return_to')?.value) ?? '/app/';
  cookies.delete('advent_return_to', { path: '/auth' });

  // turning down the address ask leaves someone already signed in where they were
  if (url.searchParams.get('error') && (await currentUser(cookies))) return redirect(returnTo);

  const code = url.searchParams.get('code');
  if (!code || !state || url.searchParams.get('state') !== state) {
    return new Response('That sign-in link expired. Go back and try again.', { status: 400 });
  }

  const { token: accessToken, scope } = await exchangeCode({
    code,
    redirectUri: new URL('/auth/callback', url).toString(),
  });
  const identity = await fetchIdentity(accessToken);
  // without a scope from Hack Club Auth, the identity says: it has
  // `addresses` only when the address was shared (and `birthday` only with
  // the birthdate scope, if they have one on file)
  const scopes = scope ?? ([...('addresses' in identity ? ['address'] : []), ...('birthday' in identity ? ['birthdate'] : [])].join(' ') || null);
  // everyone who signs in (or RSVPs by signing in) joins #advent
  addToAdventChannel(identity.slack_id);

  // Before the platform opens only organisers get in. Anyone else is
  // RSVPed with their Hack Club email and sent back to the landing page.
  if (!(await isAdmin({ slackId: identity.slack_id ?? null })) && !(await platformOpen())) {
    const email = cleanEmail(identity.primary_email);
    if (email) await addRsvp(email, timezone);
    return redirect('/?rsvp=thanks');
  }

  const details = {
    slackId: identity.slack_id ?? null,
    email: identity.primary_email ?? null,
    name: [identity.first_name, identity.last_name].filter(Boolean).join(' ') || null,
    verificationStatus: identity.verification_status ?? null,
    yswsEligible: identity.ysws_eligible === true,
  };
  const [user] = await db
    .insert(users)
    // the time zone is only set the first time: it decides when missions open
    .values({ hcaId: identity.id, timezone, ...details })
    .onConflictDoUpdate({ target: users.hcaId, set: details })
    .returning();
  // the token is kept for reading their address and birthday later, so a
  // plain sign-in doesn't swap one that can read them for one that can't
  const keeps = (has: (s: string | null | undefined) => boolean) => !has(user!.hcaScopes) || has(scopes);
  if (keeps(addressIn) && keeps(birthdateIn)) {
    await db.update(users).set({ hcaToken: accessToken, hcaScopes: scopes }).where(eq(users.id, user!.id));
  }

  // attach them to their club(s), if ClubAPI knows of any. In the background:
  // sign-in never waits for it, and never fails because of it
  void syncClubs(user!, true);
  await startSession(cookies, user!.id);
  // shared their address, but Hack Club Auth has none on file: add one there first
  if (addressIn(scopes) && !identity.addresses?.length) {
    return redirect(addressPortalUrl(new URL(returnTo, url).toString()));
  }
  return redirect(returnTo);
};
