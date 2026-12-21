import { open, readFile, stat } from 'node:fs/promises';

import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

import type { StorageProvider, StorageResultT } from './contracts.ts';

export type R2Config = {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
  publicBaseUrl: string;
};

/**
 * P2.4 — Cloudflare R2 implementation of StorageProvider. Reads config from
 * the caller (not @signal-studio/config), same reasoning as llm-anthropic:
 * this package shouldn't force the whole platform's required env vars just
 * to talk to R2. `readR2ConfigFromEnv()` below is the convenience path for
 * callers that do want process.env (apps/worker, scripts).
 */
export function createR2StorageProvider(cfg: R2Config): StorageProvider {
  const client = new S3Client({
    region: 'auto',
    endpoint: `https://${cfg.accountId}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey },
  });

  return {
    async put({ localPath, key }): Promise<StorageResultT> {
      const { size } = await stat(localPath);
      if (size > MULTIPART_THRESHOLD_BYTES) {
        await putMultipart(client, cfg.bucket, key, localPath, size);
      } else {
        await client.send(
          new PutObjectCommand({
            Bucket: cfg.bucket,
            Key: key,
            Body: await readFile(localPath),
            ContentType: contentTypeFor(key),
          }),
        );
      }
      return { url: `${cfg.publicBaseUrl}/${key}` };
    },
    async signedUrl(key: string): Promise<string> {
      return getSignedUrl(client, new GetObjectCommand({ Bucket: cfg.bucket, Key: key }), {
        expiresIn: 3600,
      });
    },
    async presignUpload(key: string): Promise<string> {
      return getSignedUrl(client, new PutObjectCommand({ Bucket: cfg.bucket, Key: key }), {
        expiresIn: 3600,
      });
    },
  };
}

// Track F: a long documentary's MP4 runs to hundreds of MB; reading it into
// memory whole for one PUT is what a 4 GB host can't afford. Above this size
// the file goes up in parts, one part in memory at a time.
export const MULTIPART_THRESHOLD_BYTES = 64 * 1024 * 1024;
export const MULTIPART_PART_BYTES = 16 * 1024 * 1024;

type S3Sender = Pick<S3Client, 'send'>;

export async function putMultipart(
  client: S3Sender,
  bucket: string,
  key: string,
  localPath: string,
  size: number,
  partBytes = MULTIPART_PART_BYTES,
): Promise<void> {
  const created = (await client.send(
    new CreateMultipartUploadCommand({
      Bucket: bucket,
      Key: key,
      ContentType: contentTypeFor(key),
    }),
  )) as { UploadId?: string };
  const uploadId = created.UploadId;
  if (!uploadId) throw new Error(`R2 multipart upload of ${key}: no upload id`);
  const file = await open(localPath, 'r');
  try {
    const parts: Array<{ ETag?: string; PartNumber: number }> = [];
    for (let offset = 0, n = 1; offset < size; offset += partBytes, n++) {
      const length = Math.min(partBytes, size - offset);
      const buffer = Buffer.alloc(length);
      await file.read(buffer, 0, length, offset);
      const res = (await client.send(
        new UploadPartCommand({
          Bucket: bucket,
          Key: key,
          UploadId: uploadId,
          PartNumber: n,
          Body: buffer,
        }),
      )) as { ETag?: string };
      parts.push({ ETag: res.ETag, PartNumber: n });
    }
    await client.send(
      new CompleteMultipartUploadCommand({
        Bucket: bucket,
        Key: key,
        UploadId: uploadId,
        MultipartUpload: { Parts: parts },
      }),
    );
  } catch (err) {
    await client
      .send(new AbortMultipartUploadCommand({ Bucket: bucket, Key: key, UploadId: uploadId }))
      .catch(() => undefined);
    throw err;
  } finally {
    await file.close();
  }
}

export function readR2ConfigFromEnv(bucketEnvVar = 'R2_BUCKET_RENDERED'): R2Config {
  const { R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_PUBLIC_BASE_URL } = process.env;
  const bucket = process.env[bucketEnvVar];
  const missing = Object.entries({
    R2_ACCOUNT_ID,
    R2_ACCESS_KEY_ID,
    R2_SECRET_ACCESS_KEY,
    R2_PUBLIC_BASE_URL,
    [bucketEnvVar]: bucket,
  })
    .filter(([, v]) => !v)
    .map(([k]) => k);
  if (missing.length > 0) {
    throw new Error(`readR2ConfigFromEnv: missing env var(s): ${missing.join(', ')}`);
  }
  return {
    accountId: R2_ACCOUNT_ID!,
    accessKeyId: R2_ACCESS_KEY_ID!,
    secretAccessKey: R2_SECRET_ACCESS_KEY!,
    bucket: bucket!,
    publicBaseUrl: R2_PUBLIC_BASE_URL!,
  };
}

function contentTypeFor(key: string): string {
  if (key.endsWith('.mp4')) return 'video/mp4';
  if (key.endsWith('.wav')) return 'audio/wav';
  if (key.endsWith('.mp3')) return 'audio/mpeg';
  if (key.endsWith('.m4a')) return 'audio/mp4';
  if (key.endsWith('.json')) return 'application/json';
  if (key.endsWith('.png')) return 'image/png';
  if (key.endsWith('.jpg') || key.endsWith('.jpeg')) return 'image/jpeg';
  return 'application/octet-stream';
}
