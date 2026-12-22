// Which repo a link means, on GitHub or any other public git host (Codeberg,
// GitLab, Tangled, someone's own server), and how to clone from it safely.
// Shared by the feature checker (server.mjs, here) and Advent's pre-ship
// checks (src/lib/gitRead.ts), so it only uses Node's own modules.
//
// The host is a stranger's choice, and both servers run inside our cluster,
// so a link must never make git talk to something in there:
// - only https, on the usual port, to a real domain name: no IP addresses,
//   no user:password@
// - every address the name has must be public, and git is told to use the
//   addresses checked (http.curloptResolve), so the name can't point
//   somewhere else by the time git connects
// - git never follows redirects. Some hosts need one (Tangled sends git to the
//   server that has the repo, GitLab adds .git), so openHost follows them
//   itself, checking each host the same way
import { lookup } from 'node:dns/promises';
import { readdir, stat } from 'node:fs/promises';
import { request } from 'node:https';
import { BlockList, isIPv4 } from 'node:net';
import { join } from 'node:path';

/**
 * @typedef {object} RepoRef
 * @property {string} url what git clones
 * @property {string} host
 * @property {string} key the same for every link to the same repo
 * @property {{ owner: string, repo: string } | null} github null: another host
 */

// GitHub's rules for names (no "..", slashes or encoded characters)
const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO = /^[A-Za-z0-9._-]{1,100}$/;
// other hosts: a domain name, and a path of plain characters (~user on
// SourceHut, @user and did:plc:... on Tangled)
const HOST = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/;
const SEGMENT = /^[A-Za-z0-9._~@:+-]{1,150}$/;
// hosts whose repos are always /owner/repo, so a link to a page inside one works too
const OWNER_REPO_HOSTS = new Set(['codeberg.org', 'tangled.org', 'tangled.sh', 'bitbucket.org', 'gitea.com']);

/** @param {string} host @param {string[]} parts */
const plainPath = (host, parts) => HOST.test(host) && parts.length > 0 && parts.length <= 12 && parts.every((p) => SEGMENT.test(p) && p !== '.' && p !== '..');

/** The repo a link points to, or null if it can't be one.
 *  @param {string} link @returns {RepoRef | null} */
export function parseRepo(link) {
  let url;
  try {
    url = new URL(link.trim());
  } catch {
    return null;
  }
  let parts = url.pathname.split('/').filter(Boolean);
  if (url.hostname === 'github.com' || url.hostname === 'www.github.com') {
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    const owner = parts[0] ?? '';
    const repo = (parts[1] ?? '').replace(/\.git$/, '');
    if (!OWNER.test(owner) || !REPO.test(repo) || repo === '.' || repo === '..') return null;
    return { url: `https://github.com/${owner}/${repo}.git`, host: 'github.com', key: `github.com/${owner}/${repo}`.toLowerCase(), github: { owner, repo } };
  }
  if (url.protocol !== 'https:' || url.port || url.username || url.password) return null;
  const inside = parts.indexOf('-'); // GitLab: /group/repo/-/tree/main
  if (inside > 0) parts = parts.slice(0, inside);
  if (OWNER_REPO_HOSTS.has(url.hostname)) {
    if (parts.length < 2) return null;
    parts = parts.slice(0, 2);
  }
  if (!plainPath(url.hostname, parts)) return null;
  const path = `${url.hostname}/${parts.join('/')}`;
  return { url: `https://${path}`, host: url.hostname, key: path, github: null };
}

const PRIVATE_V4 = new BlockList();
for (const [net, bits] of /** @type {[string, number][]} */ ([
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
])) PRIVATE_V4.addSubnet(net, bits, 'ipv4');
// IPv6: only the public range, without the parts of it that wrap an IPv4
// address (Teredo, 6to4) or are set aside
const PUBLIC_V6 = new BlockList();
PUBLIC_V6.addSubnet('2000::', 3, 'ipv6');
const RESERVED_V6 = new BlockList();
for (const [net, bits] of /** @type {[string, number][]} */ ([['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]])) {
  RESERVED_V6.addSubnet(net, bits, 'ipv6');
}

/** @param {string} address */
export function isPublicAddress(address) {
  if (isIPv4(address)) return !PRIVATE_V4.check(address, 'ipv4');
  return PUBLIC_V6.check(address, 'ipv6') && !RESERVED_V6.check(address, 'ipv6');
}

const HOP_TIMEOUT = 8000;
const MAX_HOPS = 4;
const REFS = '/info/refs';
const SERVICE = '?service=git-upload-pack';

/** Asks a host for a repo the way git does, at the addresses given only.
 *  @param {string} url @param {{ address: string, family: number }[]} addresses
 *  @returns {Promise<{ status: number, type: string, location: string }>} */
function askHost(url, addresses) {
  return new Promise((done, fail) => {
    const req = request(
      url + REFS + SERVICE,
      {
        agent: false,
        headers: { 'User-Agent': 'git/2.39.5', Accept: '*/*' },
        signal: AbortSignal.timeout(HOP_TIMEOUT),
        lookup: (_host, options, callback) =>
          options.all ? callback(null, addresses) : callback(null, addresses[0].address, addresses[0].family),
      },
      (res) => {
        done({ status: res.statusCode ?? 0, type: String(res.headers['content-type'] ?? ''), location: String(res.headers.location ?? '') });
        res.destroy();
      },
    );
    req.on('error', fail);
    req.end();
  });
}

/** Where git should clone a repo from, and the settings that keep it there.
 *  status 404: there's no public repo at that link; 0: the host didn't answer.
 *  @param {RepoRef} ref
 *  @returns {Promise<{ ok: true, url: string, config: string[] } | { ok: false, status: 404 | 0 }>} */
export async function openHost(ref) {
  if (ref.github) return { ok: true, url: ref.url, config: [] };
  let url = ref.url;
  for (let hop = 0; hop < MAX_HOPS; hop++) {
    const { hostname } = new URL(url);
    let addresses;
    try {
      addresses = await lookup(hostname, { all: true });
    } catch (error) {
      return { ok: false, status: /** @type {NodeJS.ErrnoException} */ (error).code === 'ENOTFOUND' ? 404 : 0 };
    }
    if (!addresses.length || !addresses.every((a) => isPublicAddress(a.address))) return { ok: false, status: 404 };
    const v4 = addresses.filter((a) => a.family === 4);
    if (v4.length) addresses = v4;

    let answer;
    try {
      answer = await askHost(url, addresses);
    } catch {
      return { ok: false, status: 0 };
    }
    if (answer.status === 200) {
      // a web page, not a repo
      if (!answer.type.startsWith('application/x-git-upload-pack-advertisement')) return { ok: false, status: 404 };
      const pinned = addresses.map((a) => (a.family === 6 ? `[${a.address}]` : a.address)).join(',');
      return { ok: true, url, config: ['-c', `http.curloptResolve=${hostname}:443:${pinned}`] };
    }
    if (answer.status >= 300 && answer.status < 400) {
      const next = redirected(answer.location, url);
      if (!next) return { ok: false, status: 404 };
      url = next;
      continue;
    }
    return { ok: false, status: answer.status === 429 || answer.status >= 500 ? 0 : 404 };
  }
  return { ok: false, status: 404 };
}

/** The repo a redirect points to, held to the same rules as a link.
 *  @param {string} location @param {string} from */
function redirected(location, from) {
  let to;
  try {
    to = new URL(location, from + REFS);
  } catch {
    return null;
  }
  if (to.protocol !== 'https:' || to.port || to.username || to.password || !to.pathname.endsWith(REFS) || to.search !== SERVICE) return null;
  const parts = to.pathname.slice(0, -REFS.length).split('/').filter(Boolean);
  return plainPath(to.hostname, parts) ? `https://${to.hostname}/${parts.join('/')}` : null;
}

/** Stops a git run whose folder grows past `max` bytes: other hosts may not
 *  support --filter, and could send anything. Returns how to stop watching.
 *  @param {string} dir @param {number} max @param {() => void} kill */
export function watchSize(dir, max, kill) {
  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      let total = 0;
      for (const f of await readdir(dir, { recursive: true, withFileTypes: true })) {
        if (f.isFile()) total += await stat(join(f.parentPath, f.name)).then((s) => s.size, () => 0);
      }
      if (total > max) kill();
    } catch {
      // files come and go while git works: look again next time
    } finally {
      busy = false;
    }
  }, 250);
  return () => clearInterval(timer);
}

/** Kills a process and everything it started (git downloads in processes of
 *  its own, which outlive it). It must have been spawned with `detached`
 *  anywhere but Windows.
 *  @param {import('node:child_process').ChildProcess} child */
export function killTree(child) {
  try {
    if (process.platform === 'win32' || !child.pid) child.kill('SIGKILL');
    else process.kill(-child.pid, 'SIGKILL');
  } catch {
    // already gone
  }
}
