// /git/<submission id>.git/...: a CAD submission as a read-only git repo, for
// Ari to clone (see src/lib/gitrepo.ts). Public like any repo link, but only
// someone who has a submission's ID can find it.
import type { APIRoute } from 'astro';
import { and, asc, eq, or } from 'drizzle-orm';
import { db, missions, modelFiles, submissions } from '../../../db';
import { buildCadRepo, repoPage, serveRepoFile, type GitRepo } from '../../../lib/gitrepo';
import { getObject } from '../../../lib/storage';

export const prerender = false;

const SUBMISSION_ID = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(\.git)?$/i;

const notFound = () => new Response('Not found', { status: 404 });

// One clone is several requests (refs, HEAD, then each object), and building
// a repo hashes and compresses every file in it, so the last few built are
// kept. The key changes whenever what's in the repo would.
const cache = new Map<string, GitRepo>();
const CACHE_SIZE = 6;

/** "part.step", "part (2).step"...: a folder can't hold two of one name */
function uniqueNames(names: string[]): string[] {
  const taken = new Set<string>();
  return names.map((name) => {
    const dot = name.lastIndexOf('.');
    const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
    let candidate = name;
    for (let n = 2; taken.has(candidate.toLowerCase()); n++) candidate = `${stem} (${n})${ext}`;
    taken.add(candidate.toLowerCase());
    return candidate;
  });
}

export const GET: APIRoute = async ({ params, url }) => {
  const id = SUBMISSION_ID.exec(params.repo ?? '')?.[1];
  if (!id) return notFound();

  const [row] = await db
    .select({ s: submissions, title: missions.title })
    .from(submissions)
    .innerJoin(missions, eq(missions.day, submissions.day))
    .where(and(eq(submissions.id, id), or(eq(missions.cad, true), eq(missions.combo, true))))
    .limit(1);
  if (!row) return notFound();
  const { s, title } = row;

  const files = await db
    .select({ id: modelFiles.id, name: modelFiles.name, key: modelFiles.key })
    .from(modelFiles)
    .where(eq(modelFiles.submissionId, s.id))
    .orderBy(asc(modelFiles.createdAt), asc(modelFiles.id));
  const key = [s.id, s.submittedAt.getTime(), ...files.map((f) => f.id)].join(':');

  let repo = cache.get(key);
  if (!repo) {
    // the files themselves, from R2
    const data = new Map<string, Buffer>();
    await Promise.all(
      files.map(async (f) => {
        const bytes = await getObject(f.key);
        if (bytes) data.set(f.id, bytes);
      }),
    );
    const names = uniqueNames(files.map((f) => f.name));
    repo = buildCadRepo({
      day: s.day,
      missionTitle: title,
      description: s.description,
      printablesUrl: s.codeUrl,
      sourceUrls: s.sourceUrls,
      screenshotUrl: s.screenshotUrl,
      hackatimeProjects: s.hackatimeProjects,
      hackatimeSeconds: s.hackatimeSeconds,
      submittedAt: s.submittedAt,
      files: files.flatMap((f, i) => (data.has(f.id) ? [{ name: names[i], data: data.get(f.id)! }] : [])),
    });
    cache.set(key, repo);
    while (cache.size > CACHE_SIZE) cache.delete(cache.keys().next().value!);
  }

  const path = params.path ?? '';
  // opened in a browser: a plain page with the design and its files
  if (path === '') {
    const self = `${url.origin}/git/${s.id}.git`;
    return new Response(repoPage(repo, self), { headers: { 'Content-Type': 'text/html; charset=utf-8', 'X-Content-Type-Options': 'nosniff' } });
  }
  // one of its files, to download
  const model = /^models\/([^/]+)$/.exec(path);
  if (model) {
    const name = decodeURIComponent(model[1]);
    const f = repo.input.files.find((x) => x.name === name);
    if (!f) return notFound();
    return new Response(new Uint8Array(f.data), {
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(f.name)}`,
        'X-Content-Type-Options': 'nosniff',
      },
    });
  }

  const file = serveRepoFile(repo, path);
  if (!file) return notFound();
  return new Response(file.body, { headers: { 'Content-Type': file.type } });
};
