// Reads a public repo's file list with git itself, for the pre-ship checks
// (src/lib/shipChecks.ts): that works on any git host, and doesn't use up
// GitHub's API limit.
//
// The repo is someone else's, so git is kept on a short leash:
// - only links parseRepo made, and on hosts other than GitHub only at public
//   addresses (checker/gitHosts.mjs), with git told to use https and nothing
//   else, not to follow redirects, not to ask for a password and not to read
//   any git config on this machine
// - a bare clone of the latest commit with no file contents (--filter=blob:none)
//   and nothing checked out, so none of the repo's files are written to disk
//   and none of its hooks, filters or submodules can run. Only the few files
//   the checks read (KiCad files' sizes, the README) are fetched, one by one
// - as the "nobody" user when the server runs as root, in a new empty folder
//   that's deleted afterwards
// - with time limits, a cap on how much it prints and downloads, and a few at
//   a time
import { spawn } from 'node:child_process';
import { chown, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { killTree, openHost, watchSize, type RepoRef } from '../../checker/gitHosts.mjs';

export type GitTreeEntry = { path: string; type: string; sha: string; size?: number };
export type GitRepoFiles =
  | { ok: true; tree: GitTreeEntry[]; readme: string | null }
  | { ok: false; status: 404 | 409 | 0 }; // 404: private or missing; 409: empty; 0: couldn't tell

const NOBODY = 65534;
const CLONE_TIMEOUT = 25_000;
const READ_TIMEOUT = 15_000;
const MAX_OUTPUT = 8 * 1024 * 1024;
const MAX_DOWNLOAD = 300 * 1024 * 1024;
const MAX_AT_ONCE = 4;
const MAX_SIZED = 12; // KiCad files whose size is looked up
const README_MAX = 1_000_000;

// settings for every git run: https only, no redirects, prompts, hooks,
// credentials or this machine's config
const CONFIG = [
  '-c', 'protocol.allow=never',
  '-c', 'protocol.https.allow=always',
  '-c', 'http.followRedirects=false',
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'credential.helper=',
  '-c', 'core.askPass=',
  '-c', 'core.fsmonitor=false',
  '-c', 'submodule.recurse=false',
  '-c', 'fetch.recurseSubmodules=false',
  '-c', 'transfer.fsckObjects=true',
];

let available: Promise<boolean> | null = null;
/** Whether this server has git (the container installs it: railpack.json). */
export function gitAvailable(): Promise<boolean> {
  available ??= run(['--version'], tmpdir(), 5000).then(
    (r) => r.code === 0,
    () => false,
  );
  return available;
}

type Result = { code: number | null; stdout: string; stderr: string };

function run(args: string[], cwd: string, timeout: number, input?: string): Promise<Result> {
  return new Promise((resolve, reject) => {
    const asRoot = process.getuid?.() === 0;
    const child = spawn('git', [...CONFIG, ...args], {
      cwd,
      // never a shell: the arguments go to git as they are
      shell: false,
      detached: process.platform !== 'win32', // its own process group, for killTree
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: cwd,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_TERMINAL_PROMPT: '0',
        GIT_ASKPASS: '/bin/false',
        SSH_ASKPASS: '/bin/false',
        GIT_PROTOCOL_FROM_USER: '0',
        GIT_ALLOW_PROTOCOL: 'https',
        LC_ALL: 'C',
      },
      ...(asRoot ? { uid: NOBODY, gid: NOBODY } : {}),
      // stdin only when there's something to send it (cat-file --batch-check)
      stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let size = 0;
    const kill = () => killTree(child);
    const timer = setTimeout(kill, timeout);
    const unwatch = cwd === tmpdir() ? () => {} : watchSize(cwd, MAX_DOWNLOAD, kill);
    child.stdout!.on('error', () => {});
    child.stderr!.on('error', () => {});
    child.stdout!.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_OUTPUT) return kill();
      stdout += chunk.toString('utf8');
    });
    child.stderr!.on('data', (chunk: Buffer) => {
      if (stderr.length < 4000) stderr += chunk.toString('utf8');
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      unwatch();
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      unwatch();
      resolve({ code: size > MAX_OUTPUT ? null : code, stdout, stderr });
    });
    if (child.stdin) {
      // git can exit before reading it all (a bad repo, the time limit):
      // writing then fails with EPIPE, which must not crash the server
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
  });
}

// a few clones at a time; the rest wait their turn
let running = 0;
const waiting: (() => void)[] = [];
async function slot<T>(fn: () => Promise<T>): Promise<T> {
  if (running >= MAX_AT_ONCE) await new Promise<void>((r) => waiting.push(r));
  running++;
  try {
    return await fn();
  } finally {
    running--;
    waiting.shift()?.();
  }
}

/** The repo's files (sizes for KiCad files only) and its README, read with
 *  git. */
export function gitRepoFiles(ref: RepoRef, readmeName: RegExp): Promise<GitRepoFiles> {
  return slot(async () => {
    const opened = await openHost(ref);
    if (!opened.ok) return opened;
    const { url, config } = opened;
    const dir = await mkdtemp(join(tmpdir(), 'advent-repo-'));
    try {
      if (process.getuid?.() === 0) await chown(dir, NOBODY, NOBODY);
      const clone = await run(
        [...config, 'clone', '--bare', '--depth=1', '--single-branch', '--no-tags', '--filter=blob:none', '--quiet', '--',
          url, 'repo.git'],
        dir,
        CLONE_TIMEOUT,
      );
      if (clone.code !== 0) {
        // hosts ask for a password for private and missing repos alike
        if (/not found|could not read Username|terminal prompts disabled|Authentication failed/i.test(clone.stderr)) {
          return { ok: false, status: 404 };
        }
        console.error(`[ship checks] git clone of ${ref.key} failed: ${clone.stderr.trim().slice(0, 300)}`);
        return { ok: false, status: 0 };
      }
      const git = join(dir, 'repo.git');
      const list = await run(['ls-tree', '-r', '--full-tree', '-z', 'HEAD'], git, READ_TIMEOUT);
      if (list.code !== 0) {
        // a clone with no commits: an empty repo
        return /not a valid object name|bad revision|Not a valid object/i.test(list.stderr) ? { ok: false, status: 409 } : { ok: false, status: 0 };
      }
      const tree: GitTreeEntry[] = [];
      for (const line of list.stdout.split('\0')) {
        const tab = line.indexOf('\t');
        if (tab < 0) continue;
        const [, type, sha] = line.slice(0, tab).split(' ');
        tree.push({ path: line.slice(tab + 1), type, sha });
      }

      // sizes, only for the KiCad files the checks look at (fetched one by
      // one, so these runs reach the host too and need `config`)
      const sized = tree.filter((f) => f.type === 'blob' && /\.kicad_(?:sch|pcb)$/i.test(f.path)).slice(0, MAX_SIZED);
      const readmeFile = tree.find((f) => f.type === 'blob' && !f.path.includes('/') && readmeName.test(f.path));
      const lookup = [...sized, ...(readmeFile ? [readmeFile] : [])];
      if (lookup.length) {
        const sizes = await run([...config, 'cat-file', '--batch-check=%(objectname) %(objectsize)'], git, READ_TIMEOUT, lookup.map((f) => f.sha).join('\n') + '\n');
        const bySha = new Map(sizes.stdout.split('\n').map((l) => l.split(' ')).filter((p) => p.length === 2).map(([sha, n]) => [sha, Number(n)]));
        for (const f of lookup) f.size = bySha.get(f.sha);
      }

      let readme: string | null = null;
      if (readmeFile && (readmeFile.size ?? Infinity) <= README_MAX) {
        const text = await run([...config, 'cat-file', 'blob', readmeFile.sha], git, READ_TIMEOUT);
        readme = text.code === 0 ? text.stdout : null;
      }
      return { ok: true, tree, readme };
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });
}
