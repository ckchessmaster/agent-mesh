import http from 'node:http';
import { Readable } from 'node:stream';
import {
  CreateBucketCommand,
  GetObjectCommand,
  HeadBucketCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { AttachmentSchema } from '@agentmesh/shared';
import { describe, expect, it, vi } from 'vitest';
import {
  buildAttachmentStorageKey,
  InMemoryAttachmentStorage,
  isValidStorageKey,
  S3AttachmentStorage,
  sanitizeStorageSegment,
} from './s3.js';

async function streamToBuffer(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
  }
  return Buffer.concat(chunks);
}

describe('SeaweedFS S3 attachment storage', () => {
  it('sanitizes filenames and generates canonical session-scoped keys', () => {
    expect(sanitizeStorageSegment('../../etc/passwd')).toBe('passwd');
    expect(sanitizeStorageSegment('my screenshot (1).png')).toBe('my_screenshot_1_.png');
    expect(sanitizeStorageSegment('   ...   ', 'fallback')).toBe('fallback');

    const key = buildAttachmentStorageKey('sess/42', 'bug report #1.png', 'uuid-123');
    expect(key).toBe('sessions/42/uuid-123-bug_report_1.png');

    expect(isValidStorageKey(key)).toBe(true);
    expect(isValidStorageKey('../escape.txt')).toBe(false);
    expect(isValidStorageKey('sessions/../secret')).toBe(false);
    expect(isValidStorageKey('/leading/slash')).toBe(false);
  });

  it('uploads, downloads, and deletes attachments with InMemoryAttachmentStorage', async () => {
    const storage = new InMemoryAttachmentStorage();
    const payload = Buffer.from('fake-png-binary-content');

    const attachment = await storage.uploadAttachment({
      sessionId: 'session-abc',
      filename: 'error screenshot.png',
      contentType: 'image/png',
      body: payload,
    });

    // Must conform to @agentmesh/shared AttachmentSchema
    const parsed = AttachmentSchema.parse(attachment);
    expect(parsed.storageKey).toMatch(/^sessions\/session-abc\/[0-9a-f-]+-error_screenshot\.png$/);
    expect(parsed.sizeBytes).toBe(payload.byteLength);
    expect(parsed.mimeType).toBe('image/png');
    expect(parsed.url).toBe(`/api/attachments/${parsed.storageKey}`);

    const downloaded = await storage.getAttachmentStream(parsed.storageKey);
    expect(downloaded).not.toBeNull();
    expect(downloaded?.contentType).toBe('image/png');
    expect(downloaded?.contentLength).toBe(payload.byteLength);
    const bytes = await streamToBuffer(downloaded!.stream);
    expect(bytes.equals(payload)).toBe(true);

    expect(await storage.getAttachmentStream('sessions/session-abc/does-not-exist')).toBeNull();

    await storage.deleteAttachment(parsed.storageKey);
    expect(await storage.getAttachmentStream(parsed.storageKey)).toBeNull();
  });

  it('configures S3Client with forcePathStyle: true and dispatches Put/Get commands', async () => {
    const s3WithDefaultClient = new S3AttachmentStorage({
      endpoint: 'http://seaweedfs-s3.storage.svc:8333',
      bucket: 'agentmesh-attachments',
      region: 'us-east-1',
      accessKey: 'test-ak',
      secretKey: 'test-sk',
    });
    expect(s3WithDefaultClient.client.config.forcePathStyle).toBe(true);

    const sendMock = vi.fn();
    const mockClient = { send: sendMock } as unknown as S3Client;
    const storage = new S3AttachmentStorage({
      endpoint: 'http://seaweedfs-s3.storage.svc:8333',
      bucket: 'agentmesh-attachments',
      client: mockClient,
    });

    sendMock.mockResolvedValueOnce({});
    const attachment = await storage.uploadAttachment({
      sessionId: 'sess-99',
      filename: 'trace.log',
      contentType: 'text/plain',
      body: Buffer.from('hello seaweed'),
    });

    expect(sendMock).toHaveBeenCalledTimes(1);
    const putCmd = sendMock.mock.calls[0]?.[0];
    expect(putCmd).toBeInstanceOf(PutObjectCommand);
    expect((putCmd as PutObjectCommand).input).toMatchObject({
      Bucket: 'agentmesh-attachments',
      Key: attachment.storageKey,
      ContentType: 'text/plain',
    });

    sendMock.mockResolvedValueOnce({
      Body: Readable.from([Buffer.from('hello seaweed')]),
      ContentType: 'text/plain',
      ContentLength: 13,
      ETag: '"abc123"',
    });

    const fetched = await storage.getAttachmentStream(attachment.storageKey);
    expect(fetched).not.toBeNull();
    expect((sendMock.mock.calls[1]?.[0] as GetObjectCommand).input).toMatchObject({
      Bucket: 'agentmesh-attachments',
      Key: attachment.storageKey,
    });
    const content = await streamToBuffer(fetched!.stream);
    expect(content.toString('utf8')).toBe('hello seaweed');

    // Verify 404 / NoSuchKey maps to null
    sendMock.mockRejectedValueOnce({ name: 'NoSuchKey', $metadata: { httpStatusCode: 404 } });
    expect(await storage.getAttachmentStream('sessions/sess-99/missing')).toBeNull();
  });

  it('disables automatic CRC32 flexible checksum headers and falls back to anonymous credentials for SeaweedFS', async () => {
    const capturedHeaders: Array<Record<string, string | string[] | undefined>> = [];
    const server = http.createServer((req, res) => {
      capturedHeaders.push(req.headers);
      req.resume();
      req.on('end', () => {
        res.writeHead(200);
        res.end();
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;

    const prevEnv = {
      AWS_ACCESS_KEY_ID: process.env.AWS_ACCESS_KEY_ID,
      AWS_SECRET_ACCESS_KEY: process.env.AWS_SECRET_ACCESS_KEY,
      AWS_WEB_IDENTITY_TOKEN_FILE: process.env.AWS_WEB_IDENTITY_TOKEN_FILE,
      AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI,
      AWS_CONTAINER_CREDENTIALS_FULL_URI: process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI,
    };
    delete process.env.AWS_ACCESS_KEY_ID;
    delete process.env.AWS_SECRET_ACCESS_KEY;
    delete process.env.AWS_WEB_IDENTITY_TOKEN_FILE;
    delete process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI;
    delete process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI;

    try {
      const storage = new S3AttachmentStorage({
        endpoint: `http://127.0.0.1:${port}`,
        bucket: 'agent-mesh-artifacts',
        region: 'us-east-1',
      });

      const attachment = await storage.uploadAttachment({
        sessionId: 'sess-seaweed',
        filename: 'image.png',
        contentType: 'image/png',
        body: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
      });

      expect(attachment.filename).toBe('image.png');
      expect(capturedHeaders).toHaveLength(1);
      expect(capturedHeaders[0]?.['x-amz-sdk-checksum-algorithm']).toBeUndefined();
      expect(capturedHeaders[0]?.['x-amz-checksum-crc32']).toBeUndefined();
      expect(String(capturedHeaders[0]?.authorization ?? '')).toContain('Credential=anonymous/');
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v !== undefined) process.env[k] = v;
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('auto-creates missing bucket on NoSuchBucket during upload and healthCheck', async () => {
    const sendMock = vi.fn();
    const mockClient = { send: sendMock } as unknown as S3Client;
    const storage = new S3AttachmentStorage({
      endpoint: 'http://seaweedfs-s3.storage.svc:8333',
      bucket: 'agent-mesh-artifacts',
      client: mockClient,
    });

    // PutObject fails with NoSuchBucket -> CreateBucket -> retry PutObject succeeds
    sendMock
      .mockRejectedValueOnce({ name: 'NoSuchBucket', $metadata: { httpStatusCode: 404 } })
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});

    const uploaded = await storage.uploadAttachment({
      sessionId: 'sess-bucket',
      filename: 'screenshot.png',
      contentType: 'image/png',
      body: Buffer.from('png-bytes'),
    });
    expect(uploaded.filename).toBe('screenshot.png');
    expect(sendMock).toHaveBeenCalledTimes(3);
    expect(sendMock.mock.calls[0]?.[0]).toBeInstanceOf(PutObjectCommand);
    expect(sendMock.mock.calls[1]?.[0]).toBeInstanceOf(CreateBucketCommand);
    expect(sendMock.mock.calls[2]?.[0]).toBeInstanceOf(PutObjectCommand);

    // HeadBucket fails with 404 -> CreateBucket -> retry HeadBucket succeeds
    sendMock.mockReset();
    sendMock
      .mockRejectedValueOnce({ name: 'NotFound', $metadata: { httpStatusCode: 404 } })
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});

    const health = await storage.healthCheck();
    expect(health).toEqual({ ok: true, mode: 's3' });
    expect(sendMock).toHaveBeenCalledTimes(3);
    expect(sendMock.mock.calls[0]?.[0]).toBeInstanceOf(HeadBucketCommand);
    expect(sendMock.mock.calls[1]?.[0]).toBeInstanceOf(CreateBucketCommand);
    expect(sendMock.mock.calls[2]?.[0]).toBeInstanceOf(HeadBucketCommand);
  });
});
