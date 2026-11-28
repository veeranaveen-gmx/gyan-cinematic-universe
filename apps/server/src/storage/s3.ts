import { GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { StorageConfig } from '@gcu/shared/server';

/** Presigned URLs are valid for 15 minutes (KICKOFF.md section 7). */
const URL_TTL_SECONDS = 15 * 60;

export interface PresignedPut {
  url: string;
  headers: Record<string, string>;
  expiresAt: string;
}

export interface ObjectStorage {
  presignPut(key: string, contentType: string, sizeBytes: number): Promise<PresignedPut>;
  presignGet(key: string, downloadName?: string): Promise<string>;
  head(key: string): Promise<{ sizeBytes: number; contentType: string | null } | null>;
  putBytes(key: string, bytes: Uint8Array, contentType: string): Promise<void>;
  getBytes(key: string, maxBytes: number): Promise<Uint8Array>;
}

export class StorageError extends Error {
  constructor(
    readonly code: 'not_found' | 'too_large',
    message: string,
  ) {
    super(message);
  }
}

/** Private bucket; the browser reads and writes only through short-lived presigned URLs. */
export class S3Storage implements ObjectStorage {
  readonly #client: S3Client;
  readonly #bucket: string;

  constructor(cfg: StorageConfig) {
    this.#bucket = cfg.bucket;
    this.#client = new S3Client({
      region: cfg.region,
      credentials: { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey },
    });
  }

  async presignPut(key: string, contentType: string, sizeBytes: number): Promise<PresignedPut> {
    // Content type and length are signed, so the browser cannot upload a different or larger file.
    const command = new PutObjectCommand({
      Bucket: this.#bucket,
      Key: key,
      ContentType: contentType,
      ContentLength: sizeBytes,
    });
    const url = await getSignedUrl(this.#client, command, { expiresIn: URL_TTL_SECONDS });
    return {
      url,
      headers: { 'content-type': contentType },
      expiresAt: new Date(Date.now() + URL_TTL_SECONDS * 1000).toISOString(),
    };
  }

  presignGet(key: string, downloadName?: string): Promise<string> {
    const command = new GetObjectCommand({
      Bucket: this.#bucket,
      Key: key,
      ...(downloadName
        ? { ResponseContentDisposition: `attachment; filename="${downloadName.replace(/["\\\r\n]/g, '')}"` }
        : {}),
    });
    return getSignedUrl(this.#client, command, { expiresIn: URL_TTL_SECONDS });
  }

  async head(key: string): Promise<{ sizeBytes: number; contentType: string | null } | null> {
    try {
      const res = await this.#client.send(new HeadObjectCommand({ Bucket: this.#bucket, Key: key }));
      return { sizeBytes: res.ContentLength ?? 0, contentType: res.ContentType ?? null };
    } catch (e) {
      if (
        (e as { name?: string }).name === 'NotFound' ||
        (e as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 404
      ) {
        return null;
      }
      throw e;
    }
  }

  async putBytes(key: string, bytes: Uint8Array, contentType: string): Promise<void> {
    await this.#client.send(
      new PutObjectCommand({
        Bucket: this.#bucket,
        Key: key,
        Body: bytes,
        ContentType: contentType,
        ServerSideEncryption: 'AES256',
      }),
    );
  }

  async getBytes(key: string, maxBytes: number): Promise<Uint8Array> {
    const res = await this.#client.send(new GetObjectCommand({ Bucket: this.#bucket, Key: key }));
    if ((res.ContentLength ?? 0) > maxBytes) throw new StorageError('too_large', 'the file is larger than allowed');
    if (!res.Body) throw new StorageError('not_found', 'the file is empty or missing');
    return res.Body.transformToByteArray();
  }
}

export function createStorage(cfg: StorageConfig | null): ObjectStorage | null {
  return cfg ? new S3Storage(cfg) : null;
}

export const storageKeys = {
  upload: (tenantId: string, uploadId: string) => `tenants/${tenantId}/uploads/${uploadId}`,
  pdf: (tenantId: string, projectId: string, version: number) =>
    `tenants/${tenantId}/projects/${projectId}/pdf/v${version}.pdf`,
  /** Track 02 images: one object per version, never overwritten. */
  lookImage: (
    tenantId: string,
    projectId: string,
    planVersion: number,
    kind: string,
    subject: string,
    version: number,
  ) => `tenants/${tenantId}/projects/${projectId}/look/p${planVersion}/${kind}/${subject}-v${version}.png`,
  lookUpload: (tenantId: string, projectId: string, id: string) =>
    `tenants/${tenantId}/projects/${projectId}/look/uploads/${id}`,
  lookExport: (tenantId: string, projectId: string, stamp: string) =>
    `tenants/${tenantId}/projects/${projectId}/look/exports/${stamp}.zip`,
};
