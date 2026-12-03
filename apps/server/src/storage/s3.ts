import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import {
  CreateBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import type { Attachment } from '@agentmesh/shared';
import type { AppConfig } from '../config.js';

export interface UploadAttachmentInput {
  sessionId: string;
  messageId?: string | null;
  filename: string;
  contentType: string;
  body: Buffer | Uint8Array | Readable;
}

export interface AttachmentStreamResult {
  stream: Readable;
  contentType: string;
  contentLength?: number;
  etag?: string;
}

export interface AttachmentStorageHealth {
  ok: boolean;
  mode: 's3' | 'memory' | 'local';
  detail?: string;
}

export interface AttachmentStorage {
  readonly mode: 's3' | 'memory' | 'local';
  uploadAttachment(input: UploadAttachmentInput): Promise<Attachment>;
  getAttachmentStream(storageKey: string): Promise<AttachmentStreamResult | null>;
  deleteAttachment(storageKey: string): Promise<void>;
  healthCheck(): Promise<AttachmentStorageHealth>;
}

const MAX_FILENAME_LENGTH = 120;

/**
 * Sanitizes an arbitrary filename or path segment for safe S3/filesystem keys.
 */
export function sanitizeStorageSegment(value: string, fallback = 'file'): string {
  // Strip any directory prefix first
  const basename = value.split(/[\\/]/).pop() ?? '';
  const cleaned = basename
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/\.{2,}/g, '.')
    .replace(/^[._-]+|[._-]+$/g, '');

  if (!cleaned) {
    return fallback;
  }
  return cleaned.slice(0, MAX_FILENAME_LENGTH);
}

/**
 * Validates that a storage key is a safe relative S3 key without traversal.
 */
export function isValidStorageKey(key: string): boolean {
  if (!key || key.startsWith('/') || key.includes('\\')) return false;
  const segments = key.split('/');
  if (segments.some((s) => s.length === 0 || s === '.' || s === '..')) return false;
  return true;
}

/**
 * Builds the canonical attachment key: `sessions/<sessionId>/<uuid>-<sanitizedFilename>`.
 */
export function buildAttachmentStorageKey(
  sessionId: string,
  filename: string,
  id: string = randomUUID(),
): string {
  const safeSessionId = sanitizeStorageSegment(sessionId, 'general');
  const safeFilename = sanitizeStorageSegment(filename, 'attachment');
  return `sessions/${safeSessionId}/${id}-${safeFilename}`;
}

export function buildAttachmentUrl(storageKey: string): string {
  const encodedPath = storageKey
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  return `/api/attachments/${encodedPath}`;
}

async function bodyToBuffer(body: Buffer | Uint8Array | Readable): Promise<Buffer> {
  if (Buffer.isBuffer(body)) {
    return body;
  }
  if (body instanceof Uint8Array) {
    return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  }
  const chunks: Buffer[] = [];
  for await (const chunk of body) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
  }
  return Buffer.concat(chunks);
}

function isS3NotFoundError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const candidate = err as { name?: string; Code?: string; $metadata?: { httpStatusCode?: number } };
  return (
    candidate.name === 'NoSuchKey' ||
    candidate.name === 'NoSuchBucket' ||
    candidate.name === 'NotFound' ||
    candidate.Code === 'NoSuchKey' ||
    candidate.Code === 'NoSuchBucket' ||
    candidate.$metadata?.httpStatusCode === 404
  );
}

function isS3NoSuchBucketError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const candidate = err as { name?: string; Code?: string };
  return candidate.name === 'NoSuchBucket' || candidate.Code === 'NoSuchBucket';
}

function isS3BucketAlreadyExistsError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const candidate = err as { name?: string; Code?: string; $metadata?: { httpStatusCode?: number } };
  return (
    candidate.name === 'BucketAlreadyOwnedByYou' ||
    candidate.name === 'BucketAlreadyExists' ||
    candidate.Code === 'BucketAlreadyOwnedByYou' ||
    candidate.Code === 'BucketAlreadyExists' ||
    candidate.$metadata?.httpStatusCode === 409
  );
}

function hasAwsEnvCredentials(): boolean {
  return Boolean(
    process.env.AWS_ACCESS_KEY_ID ||
      process.env.AWS_SECRET_ACCESS_KEY ||
      process.env.AWS_WEB_IDENTITY_TOKEN_FILE ||
      process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI ||
      process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI,
  );
}

export interface S3AttachmentStorageOptions {
  endpoint: string;
  bucket: string;
  region?: string;
  accessKey?: string;
  secretKey?: string;
  /** Optional injected S3Client (useful for testing). */
  client?: S3Client;
}

export class S3AttachmentStorage implements AttachmentStorage {
  readonly mode = 's3' as const;
  readonly client: S3Client;
  readonly bucket: string;

  constructor(options: S3AttachmentStorageOptions) {
    this.bucket = options.bucket;
    const credentials =
      options.accessKey && options.secretKey
        ? {
            accessKeyId: options.accessKey,
            secretAccessKey: options.secretKey,
          }
        : options.endpoint && !hasAwsEnvCredentials()
          ? {
              accessKeyId: 'anonymous',
              secretAccessKey: 'anonymous',
            }
          : undefined;

    this.client =
      options.client ??
      new S3Client({
        endpoint: options.endpoint,
        region: options.region ?? 'us-east-1',
        // Required for SeaweedFS S3 gateway compatibility
        forcePathStyle: true,
        // Disable automatic CRC32 flexible checksum headers that break SeaweedFS PutObject/GetObject
        requestChecksumCalculation: 'WHEN_REQUIRED',
        responseChecksumValidation: 'WHEN_REQUIRED',
        credentials,
      });
  }

  private async ensureBucketExists(): Promise<void> {
    try {
      await this.client.send(new CreateBucketCommand({ Bucket: this.bucket }));
    } catch (err) {
      if (!isS3BucketAlreadyExistsError(err)) {
        throw err;
      }
    }
  }

  async uploadAttachment(input: UploadAttachmentInput): Promise<Attachment> {
    const id = randomUUID();
    const buffer = await bodyToBuffer(input.body);
    const sha256 = createHash('sha256').update(buffer).digest('hex');
    const storageKey = buildAttachmentStorageKey(input.sessionId, input.filename, id);
    const contentType = input.contentType || 'application/octet-stream';

    const putCommand = () =>
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: storageKey,
        Body: buffer,
        ContentType: contentType,
        ContentLength: buffer.byteLength,
        Metadata: {
          'session-id': sanitizeStorageSegment(input.sessionId, 'general'),
          'original-filename': sanitizeStorageSegment(input.filename, 'attachment'),
          sha256,
        },
      });

    try {
      await this.client.send(putCommand());
    } catch (err) {
      if (isS3NoSuchBucketError(err)) {
        await this.ensureBucketExists();
        await this.client.send(putCommand());
      } else {
        throw err;
      }
    }

    return {
      id,
      sessionId: input.sessionId,
      messageId: input.messageId ?? null,
      filename: input.filename,
      mimeType: contentType,
      sizeBytes: buffer.byteLength,
      storageKey,
      url: buildAttachmentUrl(storageKey),
      sha256,
      createdAt: new Date().toISOString(),
    };
  }

  async getAttachmentStream(storageKey: string): Promise<AttachmentStreamResult | null> {
    if (!isValidStorageKey(storageKey)) {
      return null;
    }

    try {
      const response = await this.client.send(
        new GetObjectCommand({
          Bucket: this.bucket,
          Key: storageKey,
        }),
      );

      if (!response.Body) {
        return null;
      }

      let stream: Readable;
      if (response.Body instanceof Readable) {
        stream = response.Body;
      } else if (typeof (response.Body as { transformToByteArray?: unknown }).transformToByteArray === 'function') {
        const bytes = await (response.Body as { transformToByteArray(): Promise<Uint8Array> }).transformToByteArray();
        stream = Readable.from(Buffer.from(bytes));
      } else {
        stream = Readable.from(response.Body as AsyncIterable<Uint8Array>);
      }

      return {
        stream,
        contentType: response.ContentType ?? 'application/octet-stream',
        contentLength: response.ContentLength,
        etag: response.ETag,
      };
    } catch (err) {
      if (isS3NotFoundError(err)) {
        return null;
      }
      throw err;
    }
  }

  async deleteAttachment(storageKey: string): Promise<void> {
    if (!isValidStorageKey(storageKey)) return;
    await this.client.send(
      new DeleteObjectCommand({
        Bucket: this.bucket,
        Key: storageKey,
      }),
    );
  }

  async healthCheck(): Promise<AttachmentStorageHealth> {
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
      return { ok: true, mode: 's3' };
    } catch (err) {
      if (isS3NotFoundError(err)) {
        try {
          await this.ensureBucketExists();
          await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
          return { ok: true, mode: 's3' };
        } catch (createErr) {
          return {
            ok: false,
            mode: 's3',
            detail: createErr instanceof Error ? createErr.message : String(createErr),
          };
        }
      }
      return {
        ok: false,
        mode: 's3',
        detail: err instanceof Error ? err.message : String(err),
      };
    }
  }
}

interface StoredMemoryObject {
  data: Buffer;
  contentType: string;
  etag: string;
}

/**
 * In-memory attachment store used as a safe fallback for local development and tests
 * when `S3_ENDPOINT` is not configured.
 */
export class InMemoryAttachmentStorage implements AttachmentStorage {
  readonly mode = 'memory' as const;
  private readonly store = new Map<string, StoredMemoryObject>();

  async uploadAttachment(input: UploadAttachmentInput): Promise<Attachment> {
    const id = randomUUID();
    const buffer = await bodyToBuffer(input.body);
    const sha256 = createHash('sha256').update(buffer).digest('hex');
    const storageKey = buildAttachmentStorageKey(input.sessionId, input.filename, id);
    const contentType = input.contentType || 'application/octet-stream';

    this.store.set(storageKey, {
      data: buffer,
      contentType,
      etag: `"${sha256.slice(0, 32)}"`,
    });

    return {
      id,
      sessionId: input.sessionId,
      messageId: input.messageId ?? null,
      filename: input.filename,
      mimeType: contentType,
      sizeBytes: buffer.byteLength,
      storageKey,
      url: buildAttachmentUrl(storageKey),
      sha256,
      createdAt: new Date().toISOString(),
    };
  }

  async getAttachmentStream(storageKey: string): Promise<AttachmentStreamResult | null> {
    if (!isValidStorageKey(storageKey)) return null;
    const item = this.store.get(storageKey);
    if (!item) return null;

    return {
      stream: Readable.from(item.data),
      contentType: item.contentType,
      contentLength: item.data.byteLength,
      etag: item.etag,
    };
  }

  async deleteAttachment(storageKey: string): Promise<void> {
    this.store.delete(storageKey);
  }

  async healthCheck(): Promise<AttachmentStorageHealth> {
    return {
      ok: true,
      mode: 'memory',
      detail: `${this.store.size} attachment(s) in memory`,
    };
  }

  size(): number {
    return this.store.size;
  }
}

/**
 * Optional local-disk attachment store for single-host development without SeaweedFS.
 */
export class LocalDiskAttachmentStorage implements AttachmentStorage {
  readonly mode = 'local' as const;
  private readonly rootDir: string;

  constructor(rootDir: string) {
    this.rootDir = resolve(rootDir);
  }

  private resolveObjectPath(storageKey: string): string | null {
    if (!isValidStorageKey(storageKey)) return null;
    const target = resolve(this.rootDir, storageKey);
    if (!target.startsWith(this.rootDir)) return null;
    return target;
  }

  async uploadAttachment(input: UploadAttachmentInput): Promise<Attachment> {
    const id = randomUUID();
    const buffer = await bodyToBuffer(input.body);
    const sha256 = createHash('sha256').update(buffer).digest('hex');
    const storageKey = buildAttachmentStorageKey(input.sessionId, input.filename, id);
    const contentType = input.contentType || 'application/octet-stream';

    const targetPath = this.resolveObjectPath(storageKey);
    if (!targetPath) {
      throw new Error(`Invalid generated storage key: ${storageKey}`);
    }

    await mkdir(dirname(targetPath), { recursive: true });
    await writeFile(targetPath, buffer);
    await writeFile(
      `${targetPath}.meta.json`,
      JSON.stringify({ contentType, sizeBytes: buffer.byteLength, sha256 }),
      'utf8',
    );

    return {
      id,
      sessionId: input.sessionId,
      messageId: input.messageId ?? null,
      filename: input.filename,
      mimeType: contentType,
      sizeBytes: buffer.byteLength,
      storageKey,
      url: buildAttachmentUrl(storageKey),
      sha256,
      createdAt: new Date().toISOString(),
    };
  }

  async getAttachmentStream(storageKey: string): Promise<AttachmentStreamResult | null> {
    const targetPath = this.resolveObjectPath(storageKey);
    if (!targetPath || !existsSync(targetPath)) return null;

    let contentType = 'application/octet-stream';
    let contentLength: number | undefined;
    let etag: string | undefined;

    const metaPath = `${targetPath}.meta.json`;
    if (existsSync(metaPath)) {
      try {
        const meta = JSON.parse(await readFile(metaPath, 'utf8')) as {
          contentType?: string;
          sizeBytes?: number;
          sha256?: string;
        };
        if (meta.contentType) contentType = meta.contentType;
        if (typeof meta.sizeBytes === 'number') contentLength = meta.sizeBytes;
        if (meta.sha256) etag = `"${meta.sha256.slice(0, 32)}"`;
      } catch {
        // Ignore corrupt sidecar metadata
      }
    }

    return {
      stream: createReadStream(targetPath),
      contentType,
      contentLength,
      etag,
    };
  }

  async deleteAttachment(storageKey: string): Promise<void> {
    const targetPath = this.resolveObjectPath(storageKey);
    if (!targetPath) return;
    await rm(targetPath, { force: true });
    await rm(`${targetPath}.meta.json`, { force: true });
  }

  async healthCheck(): Promise<AttachmentStorageHealth> {
    try {
      await mkdir(this.rootDir, { recursive: true });
      return { ok: true, mode: 'local', detail: join(this.rootDir) };
    } catch (err) {
      return {
        ok: false,
        mode: 'local',
        detail: err instanceof Error ? err.message : String(err),
      };
    }
  }
}

export function createAttachmentStorage(config: Pick<
  AppConfig,
  's3Endpoint' | 's3Bucket' | 's3AccessKey' | 's3SecretKey' | 's3Region'
>): AttachmentStorage {
  if (config.s3Endpoint) {
    return new S3AttachmentStorage({
      endpoint: config.s3Endpoint,
      bucket: config.s3Bucket,
      region: config.s3Region,
      accessKey: config.s3AccessKey,
      secretKey: config.s3SecretKey,
    });
  }
  return new InMemoryAttachmentStorage();
}
