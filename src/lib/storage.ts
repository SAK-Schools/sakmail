import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { createHash, randomBytes } from 'node:crypto';

/**
 * Attachment storage, with two interchangeable backends.
 *
 * Cloudinary is the default because its free plan needs no payment method on
 * file, which R2 does even though R2's free tier costs nothing. R2 is the better
 * long-term home, mainly because it charges nothing for reading files back and a
 * mailbox is read far more often than it is written.
 *
 * Which one is used is decided by whichever credentials are present, so moving
 * from one to the other is four environment variables and a redeploy. Nothing in
 * the database or the routes changes, because a stored reference records which
 * backend produced it.
 *
 * Either way files are PRIVATE in the sense that matters: nothing is ever served
 * from the provider to a browser. Every read goes back out through a route that
 * checks which addresses the reader may work in. An attachment on a school
 * mailbox is as likely to be a medical form or a fee statement as a photograph.
 */

type Backend = 'r2' | 'cloudinary' | null;

export function activeBackend(): Backend {
  if (
    process.env.R2_ACCOUNT_ID &&
    process.env.R2_ACCESS_KEY_ID &&
    process.env.R2_SECRET_ACCESS_KEY &&
    process.env.R2_BUCKET
  ) {
    return 'r2';
  }
  if (
    process.env.CLOUDINARY_CLOUD_NAME &&
    process.env.CLOUDINARY_API_KEY &&
    process.env.CLOUDINARY_API_SECRET
  ) {
    return 'cloudinary';
  }
  return null;
}

export function isStorageConfigured(): boolean {
  return activeBackend() !== null;
}

// ── Cloudflare R2 ────────────────────────────────────────────────────────────

function r2(): S3Client {
  return new S3Client({
    region: 'auto',
    // R2_ENDPOINT overrides the derived host, which lets this point at any
    // S3-compatible store, including a local one for testing.
    endpoint:
      process.env.R2_ENDPOINT || `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId: process.env.R2_ACCESS_KEY_ID as string,
      secretAccessKey: process.env.R2_SECRET_ACCESS_KEY as string,
    },
  });
}

// ── Cloudinary ───────────────────────────────────────────────────────────────

/**
 * Cloudinary signs an upload with a SHA-1 of the alphabetically sorted
 * parameters plus the api_secret, so the secret itself never leaves the server.
 */
async function cloudinaryUpload(
  content: Buffer,
  fileName: string,
  mimeType: string,
  prefix: string,
): Promise<string | null> {
  const cloud = process.env.CLOUDINARY_CLOUD_NAME as string;
  const key = process.env.CLOUDINARY_API_KEY as string;
  const secret = process.env.CLOUDINARY_API_SECRET as string;

  const timestamp = Math.floor(Date.now() / 1000);
  const folder = `sakmail/${prefix}`;
  // Anything that is not a plain picture goes up as raw. Uploaded as auto, a PDF
  // becomes an image resource, and Cloudinary refuses to deliver PDF and ZIP
  // image resources on accounts that have not ticked "Allow delivery of PDF and
  // ZIP files", which is the default.
  const isPicture = /^image\//.test(mimeType) && mimeType !== 'image/svg+xml';
  const resourceType = isPicture ? 'image' : 'raw';
  // Random, so the address cannot be guessed from the file name. A raw file
  // keeps its extension in the id, since raw ids carry no separate format.
  const ext = isPicture ? '' : (fileName.match(/\.[a-zA-Z0-9]{1,10}$/)?.[0] ?? '').toLowerCase();
  const publicId = `${randomBytes(12).toString('hex')}${ext}`;
  const toSign = `folder=${folder}&public_id=${publicId}&timestamp=${timestamp}`;
  const signature = createHash('sha1').update(toSign + secret).digest('hex');

  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(content)], { type: mimeType }), fileName);
  form.append('api_key', key);
  form.append('timestamp', String(timestamp));
  form.append('folder', folder);
  form.append('public_id', publicId);
  form.append('signature', signature);

  try {
    const res = await fetch(`https://api.cloudinary.com/v1_1/${cloud}/${resourceType}/upload`, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) {
      console.error(`cloudinary upload failed: ${res.status} ${await res.text().catch(() => '')}`);
      return null;
    }
    const data = (await res.json()) as { secure_url?: string; url?: string };
    const url = data.secure_url ?? data.url;
    return url ?? null;
  } catch {
    return null;
  }
}

/**
 * Reads a stored file through Cloudinary's signed download API rather than its
 * public delivery address. This is the way in for PDFs stored before uploads
 * switched to raw: delivery refuses them, the authenticated API does not.
 */
async function cloudinaryDownload(
  url: string,
): Promise<{ body: Uint8Array; contentType?: string } | null> {
  const key = process.env.CLOUDINARY_API_KEY;
  const secret = process.env.CLOUDINARY_API_SECRET;
  // https://res.cloudinary.com/<cloud>/<resource_type>/upload/v<version>/<public_id>
  const m = url.match(/^https?:\/\/res\.cloudinary\.com\/([^/]+)\/(image|video|raw)\/upload\/(?:v\d+\/)?(.+)$/);
  if (!key || !secret || !m) return null;
  const [, cloud, resourceType, path] = m;

  const params: Record<string, string> = {
    public_id: path,
    timestamp: String(Math.floor(Date.now() / 1000)),
    type: 'upload',
  };
  if (resourceType !== 'raw') {
    // Image and video ids are stored without the extension, which is the format.
    const dot = path.lastIndexOf('.');
    if (dot > path.lastIndexOf('/')) {
      params.public_id = path.slice(0, dot);
      params.format = path.slice(dot + 1);
    }
  }
  const toSign = Object.keys(params)
    .sort()
    .map((k) => `${k}=${params[k]}`)
    .join('&');
  const signature = createHash('sha1').update(toSign + secret).digest('hex');
  const query = new URLSearchParams({ ...params, api_key: key, signature });

  try {
    const res = await fetch(
      `https://api.cloudinary.com/v1_1/${cloud}/${resourceType}/download?${query}`,
      { signal: AbortSignal.timeout(30_000) },
    );
    if (!res.ok) {
      console.error(`cloudinary download failed: ${res.status} for ${params.public_id}`);
      return null;
    }
    return {
      body: new Uint8Array(await res.arrayBuffer()),
      contentType: res.headers.get('content-type') ?? undefined,
    };
  } catch (err) {
    console.error('cloudinary download failed:', err);
    return null;
  }
}

// ── The interface the rest of the app uses ───────────────────────────────────

/** A key that cannot collide and cannot be guessed from the file name. */
function keyFor(fileName: string, prefix: string): string {
  const safe = fileName.replace(/[^a-zA-Z0-9.\-_]/g, '_').slice(-60);
  return `${prefix}/${Date.now()}-${randomBytes(6).toString('hex')}-${safe}`;
}

/**
 * Stores a file and returns a reference, or null when storage is not set up.
 *
 * The reference records its backend, so a mailbox that moves from Cloudinary to
 * R2 can still read everything stored before the move.
 *
 * Null rather than throwing: an attachment must never cost the school the
 * message it came with. A delivery that fails because a bucket is misconfigured
 * loses mail, which is far worse than losing the file.
 */
export async function putFile(
  content: Buffer,
  fileName: string,
  mimeType: string,
  prefix = 'mail',
): Promise<string | null> {
  const backend = activeBackend();

  if (backend === 'r2') {
    const key = keyFor(fileName, prefix);
    try {
      await r2().send(
        new PutObjectCommand({
          Bucket: process.env.R2_BUCKET,
          Key: key,
          Body: content,
          ContentType: mimeType || 'application/octet-stream',
        }),
      );
      return `r2:${key}`;
    } catch {
      return null;
    }
  }

  if (backend === 'cloudinary') {
    const url = await cloudinaryUpload(content, fileName, mimeType, prefix);
    return url ? `cld:${url}` : null;
  }

  return null;
}

/** Reads a file back, whichever backend holds it. */
export async function getFile(
  reference: string,
): Promise<{ body: Uint8Array; contentType?: string } | null> {
  // A Cloudinary URL is a capability: it is held server side, handed to nobody,
  // and every read is checked here first.
  if (reference.startsWith('cld:')) {
    const url = reference.slice(4);
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
      if (res.ok) {
        return {
          body: new Uint8Array(await res.arrayBuffer()),
          contentType: res.headers.get('content-type') ?? undefined,
        };
      }
      console.error(`cloudinary delivery refused: ${res.status} ${res.headers.get('x-cld-error') ?? ''}`);
    } catch (err) {
      console.error('cloudinary delivery failed:', err);
    }
    return cloudinaryDownload(url);
  }

  // Bare keys predate the prefix and are always R2.
  const key = reference.startsWith('r2:') ? reference.slice(3) : reference;
  if (!process.env.R2_BUCKET) return null;
  try {
    const res = await r2().send(new GetObjectCommand({ Bucket: process.env.R2_BUCKET, Key: key }));
    const body = await res.Body?.transformToByteArray();
    if (!body) return null;
    return { body, contentType: res.ContentType };
  } catch {
    return null;
  }
}
