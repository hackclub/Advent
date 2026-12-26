// Uploaded files (screenshots and CAD files) are kept in an S3-compatible
// bucket (Cloudflare R2), set up with the S3_ settings. The bucket can be
// private: every file is uploaded through this server and served by it.
// - screenshots: POST /api/uploads says where to PUT it (/api/uploads/<id>),
//   and it's served at /uploads/<id>.<extension>. Older screenshots kept in
//   the database (before R2) are still served from there.
// - tunes (music missions' optional .wav, missions.askAudio): the same way,
//   kept at audio/<id>.wav and served at /uploads/<id>.wav. They share the
//   screenshots table (its type says which it is).
// - CAD files: see src/lib/modelFiles.ts.
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import {
  S3_ACCESS_KEY_ID,
  S3_BUCKET,
  S3_ENDPOINT,
  S3_PUBLIC_URL,
  S3_REGION,
  S3_SECRET_ACCESS_KEY,
} from 'astro:env/server';
import { and, count, eq, gt, isNotNull, like, notLike, or, sql } from 'drizzle-orm';
import { db, screenshots } from '../db';
import { randomToken } from './session';

export const IMAGE_TYPES = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
} as const;
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024; // 8 MB

/** music missions' tunes: WAV only */
export const AUDIO_TYPES = {
  'audio/wav': 'wav',
} as const;
export const MAX_AUDIO_BYTES = 50 * 1024 * 1024; // 50 MB (about 5 minutes of CD-quality stereo)

/** everything that can be uploaded this way: pictures and tunes */
export const UPLOAD_TYPES = { ...IMAGE_TYPES, ...AUDIO_TYPES } as const;
export type UploadType = keyof typeof UPLOAD_TYPES;
export const isAudio = (type: string): type is keyof typeof AUDIO_TYPES => type in AUDIO_TYPES;
export const maxBytes = (type: UploadType) => (isAudio(type) ? MAX_AUDIO_BYTES : MAX_IMAGE_BYTES);

export const NOT_SET_UP = "Uploads aren't set up yet. Tell the organisers in #advent.";

let client: S3Client | null = null;

export function storageConfigured(): boolean {
  return Boolean(S3_ENDPOINT && S3_BUCKET && S3_ACCESS_KEY_ID && S3_SECRET_ACCESS_KEY);
}

function s3(): S3Client {
  client ??= new S3Client({
    endpoint: S3_ENDPOINT,
    region: S3_REGION,
    forcePathStyle: true,
    credentials: { accessKeyId: S3_ACCESS_KEY_ID!, secretAccessKey: S3_SECRET_ACCESS_KEY! },
  });
  return client;
}

export async function putObject(key: string, bytes: Uint8Array, type: string): Promise<void> {
  await s3().send(new PutObjectCommand({ Bucket: S3_BUCKET, Key: key, Body: bytes, ContentType: type, ContentLength: bytes.length }));
}

/** The object's bytes, or null if there's no such object. */
export async function getObject(key: string): Promise<Buffer | null> {
  try {
    const res = await s3().send(new GetObjectCommand({ Bucket: S3_BUCKET, Key: key }));
    return Buffer.from(await res.Body!.transformToByteArray());
  } catch (error) {
    if ((error as { name?: string }).name === 'NoSuchKey') return null;
    throw error;
  }
}

export async function deleteObject(key: string): Promise<void> {
  await s3().send(new DeleteObjectCommand({ Bucket: S3_BUCKET, Key: key }));
}

/** Where it's kept in the bucket: screenshots/<id>.png, audio/<id>.wav */
export const uploadKey = (id: string, type: UploadType) =>
  `${isAudio(type) ? 'audio' : 'screenshots'}/${id}.${UPLOAD_TYPES[type]}`;
export const screenshotKey = uploadKey;

// how many each person can upload in 24 hours, so nobody can fill the bucket.
// The most a participant really sent was 11 pictures and 2 tunes
export const DAILY_IMAGES = 40;
export const DAILY_AUDIO = 10;

/** Where the browser PUTs the file (a picture or a tune), and where it'll be
 *  public after, or null if they've uploaded too many today. origin: the
 *  address this site is being visited at. unlimited: for admins. */
export async function startUpload(userId: string, type: UploadType, origin: string, unlimited = false) {
  const id = randomToken(12);
  const started = await db.transaction(async (tx) => {
    if (!unlimited) {
      // one at a time per person, so many at once can't slip past the count
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`upload:${userId}`}, 0))`);
      const [{ n }] = await tx
        .select({ n: count() })
        .from(screenshots)
        .where(
          and(
            eq(screenshots.userId, userId),
            isAudio(type) ? like(screenshots.type, 'audio/%') : notLike(screenshots.type, 'audio/%'),
            gt(screenshots.createdAt, sql`now() - interval '24 hours'`),
          ),
        );
      if (n >= (isAudio(type) ? DAILY_AUDIO : DAILY_IMAGES)) return false;
    }
    await tx.insert(screenshots).values({ id, userId, type });
    return true;
  });
  if (!started) return null;
  return { uploadUrl: `/api/uploads/${id}`, publicUrl: `${origin}/uploads/${id}.${UPLOAD_TYPES[type]}` };
}

/** /uploads/<id>.<extension> on this site, uploaded by this person (to R2,
 *  or to the database before R2), with one of these extensions */
async function isOurUpload(url: string, userId: string, extensions: readonly string[]): Promise<boolean> {
  const local = /^https?:\/\/[^/]+\/uploads\/([A-Za-z0-9_-]+)\.([a-z0-9]+)$/.exec(url);
  if (!local || !extensions.includes(local[2])) return false;
  const host = new URL(url).hostname;
  if (host !== new URL(import.meta.env.SITE).hostname && host !== 'localhost' && host !== '127.0.0.1') return false;
  const [row] = await db
    .select({ id: screenshots.id })
    .from(screenshots)
    .where(
      and(
        eq(screenshots.id, local[1]),
        eq(screenshots.userId, userId),
        or(isNotNull(screenshots.data), isNotNull(screenshots.storedAt)),
      ),
    )
    .limit(1);
  return Boolean(row);
}

/** Only accept a tune (.wav) this person uploaded. */
export const isOurAudio = (url: string, userId: string) => isOurUpload(url, userId, Object.values(AUDIO_TYPES));

/** Only accept screenshots this person uploaded. */
export async function isOurScreenshot(url: string, userId: string): Promise<boolean> {
  // /uploads/<id>.<extension> on this site, uploaded by them (to R2, or to
  // the database before R2)
  if (/^https?:\/\/[^/]+\/uploads\/[A-Za-z0-9_-]+\.(png|jpg|webp|gif)$/.test(url)) return isOurUpload(url, userId, Object.values(IMAGE_TYPES));
  // a public bucket address, from when the browser uploaded straight to it
  if (!S3_PUBLIC_URL) return false;
  const base = `${S3_PUBLIC_URL.replace(/\/$/, '')}/screenshots/${userId}/`;
  // just a file name after the person's folder: no "../" or extra folders
  return url.startsWith(base) && /^[A-Za-z0-9_-]+\.(png|jpg|webp|gif)$/.test(url.slice(base.length));
}

/** Whether these bytes really start like a file of this type. */
export function looksLike(type: UploadType, bytes: Uint8Array): boolean {
  const starts = (...b: number[]) => b.every((v, i) => bytes[i] === v);
  switch (type) {
    // "RIFF", its size, then "WAVE"
    case 'audio/wav': return starts(0x52, 0x49, 0x46, 0x46) && bytes[8] === 0x57 && bytes[9] === 0x41 && bytes[10] === 0x56 && bytes[11] === 0x45;
    case 'image/png': return starts(0x89, 0x50, 0x4e, 0x47);
    case 'image/jpeg': return starts(0xff, 0xd8, 0xff);
    case 'image/gif': return starts(0x47, 0x49, 0x46, 0x38);
    case 'image/webp': return starts(0x52, 0x49, 0x46, 0x46) && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50;
  }
}

/** A picture an organiser uploads (a gift shop prize, at /admin/prizes): kept
 *  where screenshots are and served the same way (/uploads/<id>.<extension>).
 *  Without R2 (running it on your own computer) it goes in the database. */
export async function storePicture(userId: string, type: keyof typeof IMAGE_TYPES, bytes: Uint8Array): Promise<string> {
  const id = randomToken(12);
  if (storageConfigured()) {
    await putObject(screenshotKey(id, type), bytes, type);
    await db.insert(screenshots).values({ id, userId, type, storedAt: new Date() });
  } else {
    await db.insert(screenshots).values({ id, userId, type, data: Buffer.from(bytes) });
  }
  return `/uploads/${id}.${IMAGE_TYPES[type]}`;
}
