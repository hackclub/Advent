// POST {type, size} -> where to upload one file to, and its public URL: a
// screenshot, or a music mission's tune (.wav) (see src/lib/storage.ts).
import type { APIRoute } from 'astro';
import { DAILY_AUDIO, DAILY_IMAGES, isAudio, maxBytes, NOT_SET_UP, startUpload, storageConfigured, UPLOAD_TYPES, type UploadType } from '../../../lib/storage';

export const prerender = false;

export const POST: APIRoute = async ({ request, locals, url }) => {
  const user = locals.user!; // the middleware only lets signed-in people here

  const body = (await request.json().catch(() => null)) as { type?: string; size?: number } | null;
  const type = body?.type;
  const size = Number(body?.size);
  if (!type || !(type in UPLOAD_TYPES)) {
    return Response.json({ error: 'Screenshots must be PNG, JPEG, WebP or GIF.' }, { status: 400 });
  }
  if (!Number.isInteger(size) || size <= 0 || size > maxBytes(type as UploadType)) {
    return Response.json({ error: isAudio(type) ? 'Tunes can be up to 50 MB.' : 'Screenshots can be up to 8 MB.' }, { status: 400 });
  }
  if (!storageConfigured()) return Response.json({ error: NOT_SET_UP }, { status: 503 });
  const upload = await startUpload(user.id, type as UploadType, url.origin, locals.isAdmin);
  if (!upload) {
    const error = isAudio(type)
      ? `You can upload up to ${DAILY_AUDIO} tunes a day. Try again tomorrow, or ask in #advent.`
      : `You can upload up to ${DAILY_IMAGES} pictures a day. Try again tomorrow, or ask in #advent.`;
    return Response.json({ error }, { status: 429 });
  }
  return Response.json(upload);
};
