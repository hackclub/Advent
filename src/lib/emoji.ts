// Slack emojis (:katethumbsup:) as pictures, in guides and Slack previews:
// the Hack Club Slack's own ones and the standard ones (from Cachet).
import { slackEmoji } from './cachet';

export const EMOJI = /:([\p{L}\p{N}_'+-]+)(?:::skin-tone-[2-6])?:/gu;
/** the same, but not mid-word, so times (10:30:45) aren't looked up */
const IN_TEXT = new RegExp(`(?<![\\p{L}\\p{N}])${EMOJI.source}(?![\\p{L}\\p{N}])`, 'gu');

const escape = (text: string) =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

/** The pictures of these emojis (names without colons, any case), by
 *  lower-case name; null for ones that don't exist. */
export async function findEmojis(names: Iterable<string>): Promise<Map<string, string | null>> {
  const unique = new Set([...names].map((name) => name.toLowerCase()));
  return new Map(await Promise.all([...unique].map(async (name) => [name, await slackEmoji(name)] as const)));
}

/** An emoji's picture as HTML; `code` is how it was written (:tada:). */
export const emojiImg = (code: string, url: string) =>
  `<img class="emoji" src="${escape(url)}" alt="${escape(code)}" title="${escape(code)}">`;

// a comment, a whole code block (or script or style), or a single tag
const NOT_TEXT = /(<!--[\s\S]*?-->|<(code|pre|script|style)\b[\s\S]*?<\/\2>|<\/?[a-z](?:"[^"]*"|'[^']*'|[^'">])*>)/gi;

/** Swaps the :emoji: names in some HTML's text for their pictures, leaving
 *  code, and names that don't exist, as they are. */
export async function emojify(html: string): Promise<string> {
  // split() also gives the tag's name (the second group): every third piece
  // from the first is text
  const pieces = html.split(NOT_TEXT);
  const isText = (i: number) => i % 3 === 0;
  const found = await findEmojis(pieces.flatMap((piece, i) => (isText(i) ? [...piece.matchAll(IN_TEXT)].map((m) => m[1]) : [])));
  if (!found.size) return html;
  return pieces
    .map((piece, i) => {
      if (i % 3 === 2) return '';
      if (!isText(i)) return piece;
      return piece.replace(IN_TEXT, (code, name: string) => {
        const url = found.get(name.toLowerCase());
        return url ? emojiImg(code, url) : code;
      });
    })
    .join('');
}

/** Plain text as HTML, with its emojis. */
export const emojiText = (text: string) => emojify(escape(text));
