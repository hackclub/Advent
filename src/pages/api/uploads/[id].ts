// PUT the file itself, a picture or a tune (.wav) (see src/lib/storage.ts):
// it's put in R2. Only to an upload this person started, only once.
import type { APIRoute } from 'astro';
import { and, eq, isNull } from 'drizzle-orm';
import { db, screenshots } from '../../../db';
import { isAudio, looksLike, maxBytes, NOT_SET_UP, putObject, storageConfigured, uploadKey, type UploadType } from '../../../lib/storage';

export const prerender = false;

export const PUT: APIRoute = async ({ params, request, locals }) => {
  const user = locals.user!; // the middleware only lets signed-in people here
  const [row] = await db
    .select({ type: screenshots.type })
    .from(screenshots)
    .where(and(eq(screenshots.id, params.id!), eq(screenshots.userId, user.id), isNull(screenshots.data), isNull(screenshots.storedAt)))
    .limit(1);
  if (!row) return Response.json({ error: "That upload has expired. Pick the file again." }, { status: 404 });

  const type = row.type as UploadType;
  const audio = isAudio(type);
  const tooBig = audio ? 'Tunes can be up to 50 MB.' : 'Screenshots can be up to 8 MB.';
  if (request.headers.get('content-type') !== type) {
    return Response.json({ error: audio ? 'Tunes must be .wav files.' : 'Screenshots must be PNG, JPEG, WebP or GIF.' }, { status: 400 });
  }
  if (Number(request.headers.get('content-length')) > maxBytes(type)) {
    return Response.json({ error: tooBig }, { status: 413 });
  }
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.length === 0 || bytes.length > maxBytes(type)) {
    return Response.json({ error: tooBig }, { status: 413 });
  }
  if (!looksLike(type, bytes)) {
    return Response.json({ error: audio ? "That file doesn't look like a WAV. Export your tune as .wav." : "That file doesn't look like a picture. Try a PNG or JPEG." }, { status: 400 });
  }

  if (!storageConfigured()) return Response.json({ error: NOT_SET_UP }, { status: 503 });
  await putObject(uploadKey(params.id!, type), bytes, type);
  await db.update(screenshots).set({ storedAt: new Date() }).where(eq(screenshots.id, params.id!));
  return new Response(null, { status: 204 });
};
