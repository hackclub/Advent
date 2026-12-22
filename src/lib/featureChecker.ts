// Asks the Slack bot feature checker (checker/server.mjs: its own sandboxed
// deployment running opencode, reached inside the cluster at CHECKER_URL)
// whether a repo's bot does 2 things beyond its welcome message.
//
// A check takes 10-20 seconds, sometimes more. Each call waits up to waitMs;
// if it isn't done by then, the answer is "pending" and the checker carries
// on and keeps the result, so asking again a few seconds later gets it.
import { CHECKER_SECRET, CHECKER_URL } from 'astro:env/server';
import type { RepoRef } from '../../checker/gitHosts.mjs';
import type { FeatureCheckResult } from '../db/schema';

export const checkerConfigured = () => Boolean(CHECKER_URL && CHECKER_SECRET);

const clip = (value: unknown, max: number) => String(value ?? '').slice(0, max);

/** The checker's verdict, "pending" if it's still working, or null if it
 *  isn't set up. Never throws: trouble reaching it is an "error" verdict. */
export async function checkFeatures(repo: RepoRef, features: string, waitMs: number): Promise<FeatureCheckResult | 'pending' | null> {
  if (!checkerConfigured()) return null;
  try {
    const res = await fetch(new URL('/check', CHECKER_URL), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${CHECKER_SECRET}` },
      body: JSON.stringify({ url: repo.url, ...repo.github, features }),
      signal: AbortSignal.timeout(waitMs),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = (await res.json()) as Partial<FeatureCheckResult>;
    const status = body.status === 'pass' || body.status === 'fail' ? body.status : 'error';
    // what comes back was partly written by a model reading a stranger's
    // repo: it's only ever shown as text, and kept short
    return {
      status,
      reason: clip(body.reason, 500) || (status === 'error' ? "We couldn't check your features this time." : ''),
      features: Array.isArray(body.features)
        ? body.features.slice(0, 10).map((f) => ({ name: clip(f?.name, 80), file: clip(f?.file, 200), confirmed: f?.confirmed === true }))
        : [],
      sha: /^[0-9a-f]{40}$/.test(String(body.sha)) ? body.sha : undefined,
    };
  } catch (error) {
    if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) return 'pending';
    console.error(`[feature checker] ${repo.key}: ${error}`);
    return { status: 'error', reason: "We couldn't reach the feature checker." };
  }
}
