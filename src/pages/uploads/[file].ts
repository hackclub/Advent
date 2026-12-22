// A screenshot (or a music mission's tune, .wav), at /uploads/<id>.<extension>:
// from R2, or from the database for ones from before R2 (see
// src/lib/storage.ts). Public, so reviewers on Ari can see (or hear) it.
import type { APIRoute } from 'astro';
import { eq } from 'drizzle-orm';
import { db, screenshots } from '../../db';
import { getObject, UPLOAD_TYPES, uploadKey, type UploadType } from '../../lib/storage';

export const prerender = false;

export const GET: APIRoute = async ({ params }) => {
  const match = /^([A-Za-z0-9_-]+)\.(png|jpg|webp|gif|wav)$/.exec(params.file ?? '');
  if (!match) return new Response('Not found', { status: 404 });
  const [row] = await db
    .select({ type: screenshots.type, data: screenshots.data, storedAt: screenshots.storedAt })
    .from(screenshots)
    .where(eq(screenshots.id, match[1]))
    .limit(1);
  // the extension has to match too
  const type = row?.type as UploadType | undefined;
  if (!row || !type || UPLOAD_TYPES[type] !== match[2]) return new Response('Not found', { status: 404 });
  const data = row.data ?? (row.storedAt ? await getObject(uploadKey(match[1], type)) : null);
  if (!data) return new Response('Not found', { status: 404 });
  return new Response(new Uint8Array(data), {
    headers: {
      'Content-Type': row.type,
      'Content-Length': String(data.length),
      // never changes: browsers (and Cloudflare) can keep it for a year
      'Cache-Control': 'public, max-age=31536000, immutable',
      // just a picture or a tune: nothing in it may run
      'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
    },
  });
};
