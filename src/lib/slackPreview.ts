// Slack messages (mrkdwn) as HTML, to show admins what they'll look like in
// Slack: *bold*, _italic_, ~strike~, `code`, quotes, links, mentions, and
// the Hack Club Slack's emojis (from Cachet).
import { SLACK_ADVENT_CHANNEL } from 'astro:env/server';
import { slackEmoji, slackUsername } from './cachet';
import { channelInfo } from './slack';

const EMOJI = /:([\p{L}\p{N}_'+-]+)(?:::skin-tone-[2-6])?:/gu;
const USER = /<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/g;
const CHANNEL = /<#([CG][A-Z0-9]+)(?:\|([^>]*))?>/g;

/** Makes text safe as HTML. Slack text already has &amp; &lt; and &gt;. */
const escapeHtml = (text: string) =>
  text.replace(/&(?!(?:amp|lt|gt);)/g, '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

/** What the IDs and emoji names in a message stand for. */
interface Names {
  emoji: Map<string, string | null>;
  users: Map<string, string | null>;
  channels: Map<string, string | null>;
}

async function channelName(id: string): Promise<string | null> {
  if (id === SLACK_ADVENT_CHANNEL) return 'advent';
  try {
    const info = await channelInfo(id);
    return info.ok ? info.name : null;
  } catch {
    return null;   // Slack can't be reached: the ID will do
  }
}

async function lookUp(keys: Iterable<string>, find: (key: string) => Promise<string | null>) {
  return new Map(await Promise.all([...new Set(keys)].map(async (key) => [key, await find(key)] as const)));
}

const withEmoji = (html: string, names: Names) =>
  html.replace(EMOJI, (code, name: string) => {
    const url = names.emoji.get(name.toLowerCase());
    // Slack leaves names it doesn't know as they are
    return url ? `<img class="emoji" src="${escapeHtml(url)}" alt="${code}" title="${code}">` : code;
  });

const link = (url: string, label: string) =>
  `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${label}</a>`;

/** What's between < and >: a link, a mention, a channel or a date. */
function angled(inside: string, names: Names): string {
  const bar = inside.indexOf('|');
  const target = bar < 0 ? inside : inside.slice(0, bar);
  const label = bar < 0 ? '' : inside.slice(bar + 1);
  const chip = (text: string) => `<span class="mention">${escapeHtml(text)}</span>`;
  if (target.startsWith('@')) return chip(`@${names.users.get(target.slice(1)) || label || target.slice(1)}`);
  if (target.startsWith('#')) return chip(`#${label || names.channels.get(target.slice(1)) || target.slice(1)}`);
  if (/^!(here|channel|everyone)$/.test(target)) return chip(`@${target.slice(1)}`);
  if (target.startsWith('!')) return target.startsWith('!date') ? escapeHtml(label) : chip(label || target.slice(1));
  if (/^(https?:\/\/|mailto:|tel:)/i.test(target)) {
    return link(target, label ? withEmoji(escapeHtml(label), names) : escapeHtml(target.replace(/^(mailto|tel):/i, '')));
  }
  return escapeHtml(`<${inside}>`);
}

/** *bold* and the like: the marks must hug the text, and not be mid-word. */
const marked = (mark: string) =>
  new RegExp(`(^|[^\\p{L}\\p{N}${mark}])${mark}(?=\\S)([^${mark}\\n]*?\\S)${mark}(?![\\p{L}\\p{N}${mark}])`, 'gmu');
const STYLES = [[marked('\\*'), 'b'], [marked('_'), 'i'], [marked('~'), 's']] as const;

function inline(text: string, names: Names): string {
  // finished pieces are swapped for \uE000number\uE001 until the end, so
  // the _s in a link or an emoji's name aren't read as italics
  const done: string[] = [];
  const keep = (html: string) => `\uE000${done.push(html) - 1}\uE001`;
  let out = text
    .replace(/`([^`\n]+)`|<([^<>\n]+)>|https?:\/\/[^\s<>|]+/g, (all, code?: string, inside?: string) => {
      if (code) return keep(`<code>${escapeHtml(code)}</code>`);
      if (inside) return keep(angled(inside, names));
      // a bare link, without the marks or punctuation after it
      const url = all.replace(/(?:[.,!?:;'"*_~)\]]|&gt;)+$/, '');
      return keep(link(url, escapeHtml(url))) + all.slice(url.length);
    })
    .replace(EMOJI, (code) => {
      const html = withEmoji(code, names);
      return html === code ? code : keep(html);
    });
  out = escapeHtml(out);
  for (const [pattern, tag] of STYLES) out = out.replace(pattern, `$1<${tag}>$2</${tag}>`);
  return out.replace(/\uE000(\d+)\uE001/g, (_, i: string) => done[Number(i)]);
}

/** Lines, with runs of > ones as quotes. */
function lines(text: string, names: Names): string {
  const groups: { quote: boolean; lines: string[] }[] = [];
  let quoteRest = false;   // after >>>, everything is quoted
  for (let line of text.split('\n')) {
    const mark = quoteRest ? null : /^(?:(?:>|&gt;){3}|>|&gt;) ?/.exec(line);
    if (mark) {
      line = line.slice(mark[0].length);
      quoteRest = /^(?:>|&gt;){3}/.test(mark[0]);
    }
    const quote = Boolean(mark) || quoteRest;
    const last = groups.at(-1);
    if (last?.quote === quote) last.lines.push(line);
    else groups.push({ quote, lines: [line] });
  }
  return groups
    .map((g) => {
      const tag = g.quote ? 'blockquote' : 'div';
      // the last line break keeps a blank line's height
      return `<${tag}>${inline(g.lines.join('\n'), names)}\n</${tag}>`;
    })
    .join('');
}

/** A message as Slack would show it, as safe HTML (styled by
 *  .slack-preview). Never throws: what can't be looked up stays as it is. */
export async function slackHtml(message: string): Promise<string> {
  const text = message.replace(/[\uE000\uE001]/g, '').replace(/\r\n?/g, '\n');
  const [emoji, users, channels] = await Promise.all([
    lookUp([...text.matchAll(EMOJI)].map((m) => m[1].toLowerCase()), slackEmoji),
    lookUp([...text.matchAll(USER)].map((m) => m[1]), slackUsername),
    lookUp([...text.matchAll(CHANNEL)].filter((m) => !m[2]).map((m) => m[1]), channelName),
  ]);
  const names: Names = { emoji, users, channels };
  return text
    .split(/\n?```\n?([\s\S]+?)\n?```\n?/)
    // every other piece is the inside of a ``` block
    .map((piece, i) => (i % 2 ? `<pre>${escapeHtml(piece)}</pre>` : piece && lines(piece, names)))
    .join('');
}
