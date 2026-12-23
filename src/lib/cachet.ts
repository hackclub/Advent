// Cachet (cachet.dunkirk.sh): a cache of Hack Club Slack profiles, used for
// people's Slack photo and username, so we don't show their real name to
// others.

const FRESH = 60 * 60_000;
const names = new Map<string, { name: string | null; at: number }>();

/** Someone's Slack username (display name), or null if Cachet doesn't know it. */
export async function slackUsername(slackId: string): Promise<string | null> {
  const cached = names.get(slackId);
  if (cached && Date.now() - cached.at < FRESH) return cached.name;
  try {
    const response = await fetch(`https://cachet.dunkirk.sh/users/${encodeURIComponent(slackId)}`, {
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) throw new Error(`Cachet said ${response.status}`);
    const body = (await response.json()) as { displayName?: string };
    // Cachet says "Unknown" for someone with no display name set
    const given = body.displayName?.trim();
    const name = given && given.toLowerCase() !== 'unknown' ? given : null;
    names.set(slackId, { name, at: Date.now() });
    return name;
  } catch (error) {
    console.error(`Couldn't get ${slackId}'s Slack username: ${error}`);
    return cached?.name ?? null;
  }
}

/** Someone's Slack photo. */
export function slackAvatar(slackId: string): string {
  return `https://cachet.dunkirk.sh/users/${encodeURIComponent(slackId)}/r`;
}

const emojis = new Map<string, { url: string | null; at: number }>();

/** An emoji's picture by its name (no colons), one of the Hack Club Slack's
 *  own or a standard one; null if there's no such emoji. */
export async function slackEmoji(name: string): Promise<string | null> {
  const cached = emojis.get(name);
  if (cached && Date.now() - cached.at < FRESH) return cached.url;
  try {
    const response = await fetch(`https://cachet.dunkirk.sh/emojis/${encodeURIComponent(name)}`, {
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok && response.status !== 404) throw new Error(`Cachet said ${response.status}`);
    const body = response.ok ? ((await response.json()) as { imageUrl?: string }) : null;
    const url = body?.imageUrl?.startsWith('https://') ? body.imageUrl : null;
    emojis.set(name, { url, at: Date.now() });
    return url;
  } catch (error) {
    console.error(`Couldn't get the :${name}: emoji: ${error}`);
    return cached?.url ?? null;
  }
}
