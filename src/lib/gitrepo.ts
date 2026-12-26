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

export function readme(s: CadRepoInput): string {
  return [
    `# Advent day ${s.day}: ${s.missionTitle}`,
    '',
    `**Design on Printables:** ${s.printablesUrl}`,
    '',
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
    '---',
    '',
    'This was a CAD mission: the design itself is on Printables, not in git.',
    'Advent generated this repository from the submission so it can be reviewed in Ari.',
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

/** A plain page for people who open the repo link in a browser: the design,
 *  its files to download, and how to clone it. `url` is the repo's own URL. */
export function repoPage(repo: GitRepo, url: string): string {
  const s = repo.input;
  const printables = safeUrl(s.printablesUrl);
  const shot = safeUrl(s.screenshotUrl);
  const files = s.files.length
    ? `<ul>${s.files.map((f) => `<li><a href="${esc(url)}/models/${encodeURIComponent(f.name)}" download>${esc(f.name)}</a> <span>${size(f.data.length)}</span></li>`).join('')}</ul>`
    : '<p><span>No files were uploaded with this submission.</span></p>';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>Advent day ${s.day}: ${esc(s.missionTitle)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:720px;margin:40px auto;padding:0 16px;color:#222}img{max-width:100%;border:1px solid #ddd}span{color:#777;font-size:14px}pre{background:#f4f4f4;padding:8px;overflow:auto}p.d{white-space:pre-wrap}</style>
</head><body>
<h1>Advent day ${s.day}: ${esc(s.missionTitle)}</h1>
${printables ? `<p>Design on Printables: <a href="${esc(printables)}">${esc(printables)}</a></p>` : ''}
${shot ? `<p><img src="${esc(shot)}" alt="Screenshot of the design"></p>` : ''}
<h2>About it</h2>
<p class="d">${esc(s.description)}</p>
<h2>Files</h2>
${files}
<h2>Time</h2>
<p>${hours(s.hackatimeSeconds)} in Hackatime (${esc(s.hackatimeProjects.join(', '))}) during the mission's 24 hours.</p>
<h2>Clone</h2>
<pre>git clone ${esc(url)}</pre>
<p><span>Advent generated this repository from the submission so it can be reviewed. The design itself is on Printables.</span></p>
</body></html>
`;
}
