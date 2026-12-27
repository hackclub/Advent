// A one-commit git repository for a CAD submission, served over git's "dumb"
// HTTP protocol (plain files) at /git/<submission id>.git.
//
// Why: Ari reviews every ship by cloning its repo_url, and auto-rejects any it
// can't clone. A CAD design lives on Printables, not in git, so Advent makes a
// small repo for it instead: the CAD files the maker uploaded (models/, a
// STEP export among them) and a README with the design, its Printables link
// and screenshot. The Printables link goes to Ari as demo_url.
//
// Everything is built from the submission's row, the same bytes every time
// (the commit is dated when it was sent), so its SHA never changes between
// requests and nothing is stored.
import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';

export type CadRepoInput = {
  day: number;
  missionTitle: string;
  description: string;
  printablesUrl: string;
  /** the Onshape documents they linked */
  sourceUrls: string[];
  screenshotUrl: string;
  hackatimeProjects: string[];
  hackatimeSeconds: number;
  submittedAt: Date;
  /** the uploaded CAD files (none on submissions from before uploads) */
  files: { name: string; data: Buffer }[];
};

export type GitRepo = {
  /** the commit main points to */
  head: string;
  /** every object, by SHA-1, zlib-compressed as git stores loose objects */
  objects: Map<string, Buffer>;
  /** what it was built from, for the browser view and file downloads */
  input: CadRepoInput;
};

const AUTHOR = 'Advent <advent@hackclub.com>';

function gitObject(type: 'blob' | 'tree' | 'commit', body: Buffer): { sha: string; stored: Buffer } {
  const raw = Buffer.concat([Buffer.from(`${type} ${body.length}\0`), body]);
  return { sha: createHash('sha1').update(raw).digest('hex'), stored: deflateSync(raw) };
}

function hours(seconds: number): string {
  const m = Math.round(seconds / 60);
  return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`;
}

/**
 * Every link in a field that should have held one. Early CAD submissions put
 * several in it, joined by spaces, "%20", ",%20", " , " or "%20and%20", which
 * makes one broken URL; this splits them back apart (duplicates dropped).
 */
export function splitLinks(...raw: string[]): string[] {
  const text = raw.join(' ').replace(/%20/gi, ' ');
  return [...new Set((text.match(/https?:\/\/[^\s,]+/g) ?? []).map((l) => l.replace(/[.,;)]+$/, '')))];
}

export function readme(s: CadRepoInput): string {
  const printables = splitLinks(s.printablesUrl);
  const onshape = splitLinks(...s.sourceUrls);
  const list = (label: string, urls: string[]) =>
    urls.length === 1 ? [`**${label}:** ${urls[0]}`, ''] : urls.length ? [`**${label}:**`, '', ...urls.map((u) => `- ${u}`), ''] : [];
  return [
    `# Advent day ${s.day}: ${s.missionTitle}`,
    '',
    ...list('Design on Printables', printables),
    ...list('Onshape', onshape),
    `![Screenshot](${s.screenshotUrl})`,
    '',
    '## About it',
    '',
    s.description,
    '',
    ...(s.files.length
      ? ['## Files', '', ...s.files.map((f) => `- [models/${f.name}](models/${encodeURI(f.name)})`), '']
      : []),
    '## Time',
    '',
    `${hours(s.hackatimeSeconds)} in Hackatime (${s.hackatimeProjects.join(', ')}) during the mission's 24 hours.`,
    '',
  ].join('\n');
}

export function buildCadRepo(s: CadRepoInput): GitRepo {
  const objects = new Map<string, Buffer>();
  const add = (type: 'blob' | 'tree' | 'commit', body: Buffer) => {
    const o = gitObject(type, body);
    objects.set(o.sha, o.stored);
    return o.sha;
  };

  // a tree lists its entries sorted by name (a folder's name compared as if it
  // ended in "/"), each as "<mode> <name>\0<20-byte SHA>"
  const tree = (entries: { mode: string; name: string; sha: string }[]) =>
    add(
      'tree',
      Buffer.concat(
        entries
          .sort((a, b) => Buffer.compare(Buffer.from(a.name + (a.mode === '40000' ? '/' : '')), Buffer.from(b.name + (b.mode === '40000' ? '/' : ''))))
          .flatMap((e) => [Buffer.from(`${e.mode} ${e.name}\0`), Buffer.from(e.sha, 'hex')]),
      ),
    );

  const root = [{ mode: '100644', name: 'README.md', sha: add('blob', Buffer.from(readme(s))) }];
  if (s.files.length) {
    root.push({
      mode: '40000',
      name: 'models',
      sha: tree(s.files.map((f) => ({ mode: '100644', name: f.name, sha: add('blob', f.data) }))),
    });
  }
  const top = tree(root);
  const when = `${Math.floor(s.submittedAt.getTime() / 1000)} +0000`;
  const head = add(
    'commit',
    Buffer.from(
      `tree ${top}\nauthor ${AUTHOR} ${when}\ncommitter ${AUTHOR} ${when}\n\n` +
        `Advent day ${s.day}: ${s.missionTitle}\n\nDesign: ${s.printablesUrl}\n`,
    ),
  );
  return { head, objects, input: s };
}

/** The dumb-protocol file at `path` inside the repo, or null (a 404). */
export function serveRepoFile(repo: GitRepo, path: string): { body: string | Uint8Array<ArrayBuffer>; type: string } | null {
  if (path === 'info/refs') return { body: `${repo.head}\trefs/heads/main\n`, type: 'text/plain; charset=utf-8' };
  if (path === 'HEAD') return { body: 'ref: refs/heads/main\n', type: 'text/plain; charset=utf-8' };
  const loose = /^objects\/([0-9a-f]{2})\/([0-9a-f]{38})$/.exec(path);
  if (loose) {
    const stored = repo.objects.get(loose[1] + loose[2]);
    if (stored) return { body: new Uint8Array(stored), type: 'application/x-git-loose-object' };
  }
  // objects/info/packs, alternates and anything else: git takes a 404 as "none"
  return null;
}

const esc = (v: string) => v.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const size = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);
const safeUrl = (u: string) => (/^https?:\/\//i.test(u) ? u : '');

const svg = (d: string) => `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="${d}" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const FILE = svg('M4 1.5h5.5L13 5v9.5H4zM9.5 1.5V5H13');
const FOLDER = svg('M1.8 4.2c0-.6.5-1.1 1.1-1.1h3.3l1.5 1.6h5.4c.6 0 1.1.5 1.1 1.1v6.6c0 .6-.5 1.1-1.1 1.1H2.9c-.6 0-1.1-.5-1.1-1.1z');
const DOWN = svg('M8 2.5v8M4.5 7 8 10.5 11.5 7M3 13.5h10');

const CSS = `
:root{--bg:#fff;--side:#f7f7f8;--fg:#1d1d1f;--muted:#6e6e73;--line:rgba(0,0,0,.08);--hover:rgba(0,0,0,.05);--accent:#ec3750;color-scheme:light dark}
@media (prefers-color-scheme:dark){:root{--bg:#161617;--side:#1c1c1e;--fg:#f5f5f7;--muted:#98989d;--line:rgba(255,255,255,.1);--hover:rgba(255,255,255,.07)}}
*{box-sizing:border-box}
body{margin:0;font:14px/1.55 -apple-system,BlinkMacSystemFont,Inter,"Segoe UI",system-ui,sans-serif;color:var(--fg);background:var(--bg);-webkit-font-smoothing:antialiased}
a{color:inherit;text-decoration:none}
svg{width:15px;height:15px;flex:none}
.wrap{display:grid;grid-template-columns:280px 1fr;min-height:100vh}
nav{background:var(--side);border-right:1px solid var(--line);padding:20px 10px}
.item{display:flex;align-items:center;gap:8px;padding:6px 10px;border-radius:7px;font-size:13px;color:var(--fg)}
.item svg{color:var(--muted)}
.item .n{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.item .s{font-size:11px;color:var(--muted)}
.item.on{background:var(--hover);font-weight:500}
a.item:hover{background:var(--hover)}
a.item .d{display:none;color:var(--fg)}
a.item:hover .d{display:block}
a.item:hover .s{display:none}
.kids{margin-left:17px;border-left:1px solid var(--line);padding-left:4px}
main{padding:44px clamp(20px,5vw,64px);max-width:820px}
h1{font-size:24px;line-height:1.25;letter-spacing:-.02em;margin:0 0 6px}
.sub{color:var(--muted);font-size:13px;margin:0 0 24px}
.sub a{color:var(--accent)}
.sub a:hover{text-decoration:underline}
img{display:block;max-width:100%;max-height:420px;border-radius:10px;border:1px solid var(--line);margin-bottom:24px}
p{margin:0;white-space:pre-wrap;overflow-wrap:anywhere}
code{display:block;margin-top:32px;padding:10px 12px;border-radius:8px;background:var(--side);border:1px solid var(--line);font:12px ui-monospace,"SF Mono",Menlo,monospace;color:var(--muted);overflow-x:auto;white-space:nowrap}
@media (max-width:720px){.wrap{grid-template-columns:1fr}nav{border-right:0;border-bottom:1px solid var(--line)}}
`;

/** What someone who opens the repo link in a browser sees: the files on the
 *  left (each downloads when clicked), the README on the right. `url` is the
 *  repo's own URL. */
export function repoPage(repo: GitRepo, url: string): string {
  const s = repo.input;
  // every Printables model and Onshape document, each its own link
  const n = (urls: string[], one: string) => urls.map((u, i) => [u, urls.length > 1 ? `${one} ${i + 1}` : one] as const);
  const links = [
    ...n(splitLinks(s.printablesUrl), 'View on Printables'),
    ...n(splitLinks(...s.sourceUrls), 'Onshape'),
  ].filter(([u]) => safeUrl(u));
  const shot = safeUrl(s.screenshotUrl);
  const title = `Advent day ${s.day}: ${s.missionTitle}`;
  const files = s.files
    .map((f) => `<a class="item" href="${esc(`${url}/models/${encodeURIComponent(f.name)}`)}" download title="Download ${esc(f.name)}">${FILE}<span class="n">${esc(f.name)}</span><span class="s">${size(f.data.length)}</span><span class="d">${DOWN}</span></a>`)
    .join('');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>${esc(title)}</title>
<style>${CSS}</style>
</head><body><div class="wrap">
<nav aria-label="Files">
<div class="item on">${FILE}<span class="n">README.md</span></div>
${s.files.length ? `<div class="item">${FOLDER}<span class="n">models</span></div><div class="kids">${files}</div>` : ''}
</nav>
<main>
<h1>${esc(title)}</h1>
${links.length ? `<p class="sub">${links.map(([u, label]) => `<a href="${esc(u)}" target="_blank" rel="noopener">${esc(label)}</a>`).join(' · ')}</p>` : ''}
${shot ? `<img src="${esc(shot)}" alt="Screenshot of the design">` : ''}
<p>${esc(s.description)}</p>
<code>git clone ${esc(url)}</code>
</main>
</div></body></html>
`;
}
