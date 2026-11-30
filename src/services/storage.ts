import AWS from 'aws-sdk';

/* Cloudflare R2 (S3-compatible) — one client for the whole app. */
export const r2 = new AWS.S3({
  endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  accessKeyId: process.env.R2_ACCESS_KEY_ID,
  secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
  region: 'auto',
  signatureVersion: 'v4',
});
export const BUCKET = process.env.R2_BUCKET || 'onlineconsultation';

export const signedPutUrl = (key: string, contentType: string, expires = 300) =>
  r2.getSignedUrl('putObject', { Bucket: BUCKET, Key: key, ContentType: contentType, Expires: expires });

export const signedGetUrl = (key: string, expires = 300) =>
  r2.getSignedUrl('getObject', { Bucket: BUCKET, Key: key, Expires: expires });

/** Reads a stored file as a data: URL (for small images such as signatures). Null if missing or too large. */
export async function dataUrl(key: string, maxBytes = 600 * 1024): Promise<string | null> {
  try {
    const obj = await r2.getObject({ Bucket: BUCKET, Key: key }).promise();
    const buf = obj.Body as Buffer;
    if (!buf?.length || buf.length > maxBytes) return null;
    const type = obj.ContentType || (key.endsWith('.png') ? 'image/png' : 'image/jpeg');
    return `data:${type};base64,${buf.toString('base64')}`;
  } catch { return null; }
}
