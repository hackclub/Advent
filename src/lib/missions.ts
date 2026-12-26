import { asc } from 'drizzle-orm';
import { marked, type Token, type TokensList } from 'marked';
import { db, missions, type Mission } from '../db';
import { addDays, FIRST_DATE, TOTAL_DAYS } from './schedule';

/** All the calendar's missions, creating empty drafts for any missing day. */
export async function allMissions(): Promise<Mission[]> {
  const rows = await db.select().from(missions).orderBy(asc(missions.day));
  if (rows.length >= TOTAL_DAYS) return rows;
  await db
    .insert(missions)
    .values(
      Array.from({ length: TOTAL_DAYS }, (_, i) => ({
        day: i + 1,
        date: addDays(FIRST_DATE, i),
        title: `Day ${i + 1}`,
      })),
    )
    .onConflictDoNothing();
  return db.select().from(missions).orderBy(asc(missions.day));
}

/** Whether people can see a mission and it can open: published and not
 *  on hold. */
export function isLive(m: Pick<Mission, 'published' | 'held'>): boolean {
  return m.published && !m.held;
}

/** A mission's guide as HTML. Only admins write guides, so it's trusted. */
export function renderGuide(markdown: string): string {
  return marked.parse(markdown, { async: false });
}

/** One section of a guide: everything from one "# Heading" to the next.
 *  Each section is its own page in the guide; its "## Headings" are the
 *  parts listed under it in the navigation. */
export interface GuideSection {
  title: string;
  html: string;
  parts: { id: string; title: string }[];
}

/** HTML -> plain text, for the names in the navigation */
function plain(html: string): string {
  return html
    .replace(/<[^>]*>/g, '')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .trim();
}

/** A guide split into its sections (see GuideSection). Anything written
 *  before the first "# Heading" becomes a section called "Introduction"
 *  (or "Guide", if there are no "# Headings" at all). */
export function guideSections(markdown: string): GuideSection[] {
  const tokens = marked.lexer(markdown);
  const groups: { title: string; tokens: Token[] }[] = [];
  for (const token of tokens) {
    if (token.type === 'heading' && token.depth === 1) {
      groups.push({ title: plain(marked.parseInline(token.text, { async: false })), tokens: [token] });
    } else {
      if (!groups.length) {
        if (token.type === 'space') continue;
        groups.push({ title: '', tokens: [] });
      }
      groups.at(-1)!.tokens.push(token);
    }
  }

  return groups.map((group, i) => {
    const parts: GuideSection['parts'] = [];
    const list = Object.assign(group.tokens, { links: tokens.links }) as TokensList;
    const html = marked
      .parser(list, { async: false })
      // give each "## Heading" an id, so the navigation can jump to it
      .replace(/<h2>([\s\S]*?)<\/h2>/g, (_, inner: string) => {
        const id = `part-${i + 1}-${parts.length + 1}`;
        parts.push({ id, title: plain(inner) });
        return `<h2 id="${id}">${inner}</h2>`;
      })
      // links to other sites open in a new tab, so the guide stays open
      .replace(/<a href="(https?:)/g, '<a target="_blank" rel="noopener" href="$1');
    return { title: group.title || (groups.length > 1 ? 'Introduction' : 'Guide'), html, parts };
  });
}

/** The mission's fields from the editor at /admin/missions/N, as they'd be
 *  saved. Used both to save them and to preview them before saving (an
 *  admin's POST to /app/mission/N?preview: see previewMission). */
export function missionFromForm(form: FormData) {
  const text = (name: string) => String(form.get(name) ?? '');
  const ticked = (name: string) => form.get(name) === 'on';
  const kind = text('kind');
  return {
    date: text('date'),
    title: text('title').trim(),
    description: text('description'),
    imageUrl: text('imageUrl').trim(),
    authorName: text('authorName').trim().replace(/^@/, ''),
    authorSlackId: text('authorSlackId').trim(),
    expertText: text('expertText'),
    requirements: text('requirements'),
    guide: text('guide'),
    // a second, expert version of the guide (empty: just the one guide).
    // Unticking "Two versions" removes it; the rest is kept for next time.
    expertGuide: ticked('twoVersions') ? text('expertGuide') : '',
    beginnerImage: text('beginnerImage').trim(),
    beginnerBlurb: text('beginnerBlurb'),
    expertImage: text('expertImage').trim(),
    expertBlurb: text('expertBlurb'),
    expertDescription: text('expertDescription'),
    expertImageUrl: text('expertImageUrl').trim(),
    expertExpertText: text('expertExpertText'),
    expertRequirements: text('expertRequirements'),
    // what people send ("kind", one of these or none: a software project,
    // a GitHub repo and a playable link).
    // A CAD mission: the submit form asks for a Printables link instead of a repo
    cad: kind === 'cad',
    // a hardware mission: a GitHub repo and screenshot, time from Lapse only
    hardware: kind === 'hardware',
    // a Slack bot mission: the playable link is their public Slack channel,
    // and the pre-ship checks look at it and at the bot's extra features
    slackBot: kind === 'slackBot',
    // a combo mission ("combine 2 or more past missions"): people pick the
    // missions they combined, and the form asks for what those would
    combo: kind === 'combo',
    // asks "What did you make your own?" (required)
    askTwist: ticked('askTwist'),
    // music missions: an optional "Your tune" box for a .wav
    askAudio: ticked('askAudio'),
    // the least time tracked for this mission (empty: the site's setting)
    minMinutes: /^\d+$/.test(text('minMinutes').trim()) ? Number(text('minMinutes').trim()) : null,
    published: ticked('published'),
  } satisfies Partial<Mission>;
}

/** The live preview beside the editor at /admin/missions/N: the editor's
 *  form is posted (unsaved) into a frame showing /app/mission/N?preview (or
 *  its pick page). For an admin's preview post, this puts the unsaved fields
 *  over the saved mission and lets our own admin page show it in a frame
 *  (every other page refuses frames: src/middleware.ts). Returns whether
 *  this is a preview. */
export async function previewMission(
  astro: { request: Request; url: URL; locals: App.Locals; response: { headers: Headers } },
  mission: Mission,
): Promise<boolean> {
  if (astro.request.method !== 'POST' || !astro.locals.isAdmin || !astro.url.searchParams.has('preview')) return false;
  const form = await astro.request.formData();
  const changes = missionFromForm(form);
  // a blank date would break the page's countdown: keep the saved one
  if (!/^\d{4}-\d{2}-\d{2}$/.test(changes.date)) changes.date = mission.date;
  Object.assign(mission, changes);
  astro.response.headers.set('X-Frame-Options', 'SAMEORIGIN');
  astro.response.headers.set('Content-Security-Policy', "frame-ancestors 'self'");
  return true;
}
