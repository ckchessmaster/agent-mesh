import type { FastifyInstance } from 'fastify';
import { isValidStorageKey } from '../storage/s3.js';
import type { AttachmentStorage } from '../storage/s3.js';

export interface AttachmentRouteOptions {
  /** May be a getter so the system settings store can adjust it live. */
  maxAttachmentBytes: number | (() => number);
}

function resolveMaxAttachmentBytes(options: AttachmentRouteOptions): number {
  return typeof options.maxAttachmentBytes === 'function'
    ? options.maxAttachmentBytes()
    : options.maxAttachmentBytes;
}

function readFieldValue(fields: Record<string, unknown> | undefined, key: string): string | undefined {
  if (!fields) return undefined;
  const raw = fields[key];
  if (!raw) return undefined;
  const entry = Array.isArray(raw) ? raw[0] : raw;
  if (entry && typeof entry === 'object' && 'value' in entry) {
    const value = (entry as { value?: unknown }).value;
    if (typeof value === 'string' && value.trim().length > 0) {
      return value.trim();
    }
  }
  return undefined;
}

export function registerAttachmentRoutes(
  app: FastifyInstance,
  storage: AttachmentStorage,
  options: AttachmentRouteOptions,
): void {
  app.post<{ Querystring: { sessionId?: string; messageId?: string } }>(
    '/api/attachments',
    async (request, reply) => {
      if (!request.isMultipart()) {
        return reply.code(400).send({
          error: 'bad_request',
          message: 'Expected multipart/form-data upload',
        });
      }

      const maxAttachmentBytes = resolveMaxAttachmentBytes(options);
      const filePart = await request.file({
        limits: {
          fileSize: maxAttachmentBytes,
          files: 1,
        },
      });

      if (!filePart) {
        return reply.code(400).send({
          error: 'bad_request',
          message: 'No file part provided in multipart upload',
        });
      }

      const buffer = await filePart.toBuffer();
      if (filePart.file.truncated) {
        return reply.code(413).send({
          error: 'payload_too_large',
          message: `Attachment exceeds maximum size of ${maxAttachmentBytes} bytes`,
        });
      }

      const fields = filePart.fields as Record<string, unknown> | undefined;
      const sessionId =
        readFieldValue(fields, 'sessionId') ??
        request.query.sessionId?.trim() ??
        'general';
      const messageId =
        readFieldValue(fields, 'messageId') ??
        request.query.messageId?.trim() ??
        null;

      try {
        const attachment = await storage.uploadAttachment({
          sessionId,
          messageId,
          filename: filePart.filename || 'attachment',
          contentType: filePart.mimetype || 'application/octet-stream',
          body: buffer,
        });

        return reply.code(201).send({ attachment });
      } catch (err) {
        request.log.error(
          {
            err,
            storageMode: storage.mode,
            sessionId,
            filename: filePart.filename || 'attachment',
            contentType: filePart.mimetype || 'application/octet-stream',
            sizeBytes: buffer.byteLength,
          },
          'Failed to store uploaded attachment',
        );
        throw err;
      }
    },
  );

  app.get<{ Params: { '*': string } }>('/api/attachments/*', async (request, reply) => {
    const rawKey = request.params['*'];
    let decodedKey: string;
    try {
      decodedKey = rawKey
        .split('/')
        .map((seg) => decodeURIComponent(seg))
        .join('/');
    } catch {
      return reply.code(400).send({ error: 'bad_request', message: 'Invalid attachment key encoding' });
    }

    if (!isValidStorageKey(decodedKey)) {
      return reply.code(400).send({ error: 'bad_request', message: 'Invalid attachment key' });
    }

    const result = await storage.getAttachmentStream(decodedKey);
    if (!result) {
      return reply.code(404).send({ error: 'not_found', message: 'Attachment not found' });
    }

    reply.header('Content-Type', result.contentType);
    if (typeof result.contentLength === 'number') {
      reply.header('Content-Length', String(result.contentLength));
    }
    if (result.etag) {
      reply.header('ETag', result.etag);
    }
    reply.header('Cache-Control', 'private, max-age=3600');
    reply.header('X-Content-Type-Options', 'nosniff');

    return reply.send(result.stream);
  });
}
