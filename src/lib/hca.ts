// Hack Club Auth (auth.hackclub.com): OAuth 2 / OpenID Connect sign-in.
// Docs: https://auth.hackclub.com/docs/oidc-guide
import { HCA_CLIENT_ID, HCA_CLIENT_SECRET, HCA_ISSUER, HCA_SCOPE } from 'astro:env/server';

/** Asked for only when someone submits (or has submitted) a project, so
 *  signing up doesn't ask for it. The same as Fallen. */
export const ADDRESS_SCOPE = 'address';
/** Asked for together with the address: Unified needs a birthday with every
 *  approved project. */
export const BIRTHDATE_SCOPE = 'birthdate';

const scopeIn = (scope: string) => (scopes: string | null | undefined) => (scopes ?? '').split(/\s+/).includes(scope);
export const addressIn = scopeIn(ADDRESS_SCOPE);
export const birthdateIn = scopeIn(BIRTHDATE_SCOPE);

/** Whether they've shared their address with us through Hack Club Auth. */
export const addressShared = (user: { hcaScopes: string | null }) => addressIn(user.hcaScopes);

/** Whether they've shared both their address and their birthday. */
export const profileShared = (user: { hcaScopes: string | null }) => addressIn(user.hcaScopes) && birthdateIn(user.hcaScopes);

/** Where someone adds an address to their Hack Club Auth account; it sends
 *  them back to `returnTo` (a full URL). */
export const addressPortalUrl = (returnTo: string) =>
  `${HCA_ISSUER}/portal/address?${new URLSearchParams({ return_to: returnTo })}`;

export function authorizeUrl(opts: { redirectUri: string; state: string; loginHint?: string; address?: boolean }): string {
  const params = new URLSearchParams({
    client_id: HCA_CLIENT_ID,
    redirect_uri: opts.redirectUri,
    response_type: 'code',
    scope: opts.address ? `${HCA_SCOPE} ${ADDRESS_SCOPE} ${BIRTHDATE_SCOPE}` : HCA_SCOPE,
    state: opts.state,
  });
  if (opts.loginHint) params.set('login_hint', opts.loginHint);
  return `${HCA_ISSUER}/oauth/authorize?${params}`;
}

export async function exchangeCode(opts: { code: string; redirectUri: string }): Promise<{ token: string; scope: string | null }> {
  const res = await fetch(`${HCA_ISSUER}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      client_id: HCA_CLIENT_ID,
      client_secret: HCA_CLIENT_SECRET,
      redirect_uri: opts.redirectUri,
      code: opts.code,
      grant_type: 'authorization_code',
    }),
  });
  if (!res.ok) throw new Error(`Hack Club Auth token exchange failed: ${res.status} ${await res.text()}`);
  const body = (await res.json()) as { access_token?: string; scope?: string };
  if (!body.access_token) throw new Error('Hack Club Auth returned no access token');
  return { token: body.access_token, scope: body.scope?.trim() || null };
}

/** What /api/v1/me returns. Fields only appear for granted scopes, and
 *  blank or false values are left out (so ysws_eligible is missing when false). */
export interface HcaIdentity {
  id: string;
  first_name?: string;
  last_name?: string;
  primary_email?: string;
  slack_id?: string;
  verification_status?: 'needs_submission' | 'pending' | 'verified' | 'ineligible';
  ysws_eligible?: boolean;
  /** only with the address scope (empty if they have none on file) */
  addresses?: HcaAddress[];
  /** only with the birthdate scope (YYYY-MM-DD; missing if none on file) */
  birthday?: string;
}

export interface HcaAddress {
  primary?: boolean;
  first_name?: string;
  last_name?: string;
  line_1?: string;
  line_2?: string;
  city?: string;
  state?: string;
  postal_code?: string;
  country?: string;
}

export async function fetchIdentity(accessToken: string): Promise<HcaIdentity> {
  const res = await fetch(`${HCA_ISSUER}/api/v1/me`, {
    headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
  });
  if (!res.ok) throw new Error(`Hack Club Auth /api/v1/me failed: ${res.status} ${await res.text()}`);
  const body = (await res.json()) as { identity?: HcaIdentity };
  if (!body.identity?.id) throw new Error('Hack Club Auth returned no identity');
  return body.identity;
}
