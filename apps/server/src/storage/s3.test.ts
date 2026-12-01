import { Readable } from 'node:stream';
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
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
});
