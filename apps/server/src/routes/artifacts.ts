import { ArtifactKindSchema, isAutopilotMode } from '@agentmesh/shared';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  extractBearerTokenFromHeader,
  verifyMemoryTurnToken,
  type MemoryTurnTokenPayload,
} from '../memories/memory-token.js';
import type { ProjectStore } from '../projects/project-store.js';
import type { SessionStore } from '../sessions/session-store.js';
import type { SessionEventBus } from '../sessions/event-bus.js';

/**
 * Public (user-auth bypassing) path prefix guarded by the per-turn HMAC token.
 * Backs the built-in `agentmesh-artifacts` MCP server staged into runner turns.
 * Session-scoped endpoints are INTERNAL ONLY (never exposed on external `/mcp`);
 * project-scoped endpoints mirror the external `/mcp` artifact tools.
 */
export const RUNNER_ARTIFACTS_PUBLIC_PATH = '/api/runner/artifacts';

declare module 'fastify' {
  interface FastifyRequest {
    artifactTurnToken?: MemoryTurnTokenPayload;
  }
}

export interface ArtifactRunnerRoutesDeps {
  sessionStore: SessionStore;
  projectStore: ProjectStore;
  eventBus: SessionEventBus;
  /** HMAC secret used to verify runner turn tokens (same subkey as memory turn tokens). */
  turnTokenSecret: string | Buffer;
  now?: () => Date;
}

/** Maximum artifact content size (1 MiB, measured as UTF-8 byte length). */
export const MAX_ARTIFACT_CONTENT_BYTES = 1_048_576;

/** Only plain-text and JSON content types are accepted. */
const CONTENT_TYPE_RE = /^text\/[a-z0-9.+ -]+$|^application\/json$/i;

const ArtifactUploadBodySchema = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .refine((name) => !/[\u0000-\u001f]/.test(name), {
      message: 'Artifact name must not contain control characters.',
    })
    .refine((name) => !name.includes('\\'), {
      message: 'Artifact name must not contain backslashes.',
    })
    .refine((name) => !name.split('/').some((segment) => segment === '..'), {
      message: 'Artifact name must not contain path traversal segments.',
    }),
  content: z
    .string()
    .max(2_000_000)
    .refine((content) => !content.includes('\u0000'), {
      message: 'Artifact content must not contain NUL bytes.',
    }),
  kind: ArtifactKindSchema.optional(),
  contentType: z.string().trim().max(200).optional(),
});

const ArtifactLookupQuerySchema = z.object({
  artifactId: z.string().trim().min(1).max(200).optional(),
  name: z.string().trim().min(1).max(200).optional(),
});

const ArtifactListQuerySchema = z.object({
  includeContent: z.enum(['true', 'false']).optional(),
});

function validateArtifactBody(
  body: unknown,
  reply: FastifyReply,
): { name: string; content: string; kind?: z.infer<typeof ArtifactKindSchema>; contentType?: string } | null {
  const parsed = ArtifactUploadBodySchema.safeParse(body ?? {});
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    void reply.code(400).send({
      error: 'bad_request',
      message: issue?.message ?? 'Invalid artifact upload body.',
    });
    return null;
  }
  if (Buffer.byteLength(parsed.data.content, 'utf8') > MAX_ARTIFACT_CONTENT_BYTES) {
    void reply.code(400).send({
      error: 'content_too_large',
      message: `Artifact content exceeds the ${MAX_ARTIFACT_CONTENT_BYTES}-byte limit.`,
    });
    return null;
  }
  if (parsed.data.contentType && !CONTENT_TYPE_RE.test(parsed.data.contentType)) {
    void reply.code(400).send({
      error: 'bad_request',
      message: 'contentType must be a text/* type or application/json.',
    });
    return null;
  }
  return parsed.data;
}

export function registerArtifactRunnerRoutes(
  app: FastifyInstance,
  deps: ArtifactRunnerRoutesDeps,
): void {
  void app.register(
    async (runnerApp) => {
      runnerApp.addHook('onRequest', async (request: FastifyRequest, reply: FastifyReply) => {
        const token = extractBearerTokenFromHeader(request.headers.authorization);
        if (!token) {
          return reply.code(401).send({
            error: 'unauthorized',
            message: 'A turn token is required (Authorization: Bearer <token>).',
          });
        }
        const payload = verifyMemoryTurnToken(deps.turnTokenSecret, token, {
          nowMs: (deps.now ?? (() => new Date()))().getTime(),
        });
        if (!payload) {
          return reply.code(401).send({
            error: 'unauthorized',
            message: 'Invalid or expired turn token.',
          });
        }
        request.artifactTurnToken = payload;
      });

      // ---------------------------------------------------------------------
      // Session-scoped artifacts (internal-only; strictly token.sessionId)
      // ---------------------------------------------------------------------

      runnerApp.get('/session', async (request) => {
        const token = request.artifactTurnToken!;
        const query = ArtifactListQuerySchema.parse(request.query ?? {});
        const artifacts = await deps.sessionStore.listArtifacts(token.sessionId);
        return {
          artifacts: query.includeContent === 'false' ? stripContent(artifacts) : artifacts,
          total: artifacts.length,
        };
      });

      runnerApp.get('/session/lookup', async (request, reply) => {
        const token = request.artifactTurnToken!;
        const query = ArtifactLookupQuerySchema.parse(request.query ?? {});
        if (!query.artifactId && !query.name) {
          return reply.code(400).send({
            error: 'bad_request',
            message: 'Provide either "artifactId" or "name" to look up an artifact.',
          });
        }
        const artifacts = await deps.sessionStore.listArtifacts(token.sessionId);
        const artifact = query.artifactId
          ? artifacts.find((a) => a.id === query.artifactId)
          : artifacts.find((a) => a.name === query.name);
        if (!artifact) {
          return reply.code(404).send({
            error: 'not_found',
            message: 'Session artifact not found.',
          });
        }
        return { artifact };
      });

      runnerApp.post(
        '/session',
        {
          // Allow a full MAX_ARTIFACT_CONTENT_BYTES payload inside the JSON
          // envelope; the handler enforces the exact UTF-8 byte limit.
          bodyLimit: MAX_ARTIFACT_CONTENT_BYTES + 64 * 1024,
        },
        async (request, reply) => {
        const token = request.artifactTurnToken!;
        const session = await deps.sessionStore.getById(token.sessionId);
        if (session?.sessionKind === 'pr_review') {
          return reply.code(403).send({
            error: 'forbidden',
            message: 'PR review sessions are read-only and cannot upload artifacts.',
          });
        }
        const body = validateArtifactBody(request.body, reply);
        if (!body) return reply;
        const artifact = await deps.sessionStore.upsertArtifact(token.sessionId, body.name, {
          ...(body.kind ? { kind: body.kind } : {}),
          content: body.content,
        });
        deps.eventBus.publish(token.sessionId, {
          type: 'artifact_updated',
          sessionId: token.sessionId,
          turnId: token.turnId || `artifact-${randomUUID().slice(0, 8)}`,
          timestamp: artifact.updatedAt,
          artifactId: artifact.id,
          kind: artifact.kind,
          title: artifact.name,
          content: artifact.content,
          version: artifact.version,
        });
        return reply.code(201).send({ artifact });
        },
      );

      // ---------------------------------------------------------------------
      // Project-scoped artifacts (internal parity with external /mcp;
      // strictly token.projectId)
      // ---------------------------------------------------------------------

      runnerApp.get('/project', async (request, reply) => {
        const token = request.artifactTurnToken!;
        if (!token.projectId) {
          return reply.code(403).send({
            error: 'no_project',
            message: 'This session is not attached to a project.',
          });
        }
        const query = ArtifactListQuerySchema.parse(request.query ?? {});
        const artifacts = await deps.projectStore.listArtifacts(token.projectId);
        return {
          artifacts: query.includeContent === 'false' ? stripContent(artifacts) : artifacts,
          total: artifacts.length,
          projectId: token.projectId,
        };
      });

      runnerApp.get('/project/lookup', async (request, reply) => {
        const token = request.artifactTurnToken!;
        if (!token.projectId) {
          return reply.code(403).send({
            error: 'no_project',
            message: 'This session is not attached to a project.',
          });
        }
        const query = ArtifactLookupQuerySchema.parse(request.query ?? {});
        if (!query.artifactId && !query.name) {
          return reply.code(400).send({
            error: 'bad_request',
            message: 'Provide either "artifactId" or "name" to look up an artifact.',
          });
        }
        const artifact = query.artifactId
          ? await deps.projectStore.getArtifactById(token.projectId, query.artifactId)
          : await deps.projectStore.getArtifactByName(token.projectId, query.name!);
        if (!artifact) {
          return reply.code(404).send({
            error: 'not_found',
            message: 'Project artifact not found.',
          });
        }
        return { artifact };
      });

      runnerApp.post(
        '/project',
        {
          bodyLimit: MAX_ARTIFACT_CONTENT_BYTES + 64 * 1024,
        },
        async (request, reply) => {
        const token = request.artifactTurnToken!;
        if (!token.projectId) {
          return reply.code(403).send({
            error: 'no_project',
            message: 'This session is not attached to a project.',
          });
        }
        const session = await deps.sessionStore.getById(token.sessionId);
        if (session?.sessionKind === 'pr_review') {
          return reply.code(403).send({
            error: 'forbidden',
            message: 'PR review sessions are read-only and cannot upload artifacts.',
          });
        }
        if (session && !isAutopilotMode(session.mode)) {
          return reply.code(403).send({
            error: 'plan_mode_read_only',
            message:
              'Project artifact uploads are disabled in read-only Plan Mode. Use session_artifact_upload or switch to Autopilot.',
          });
        }
        const body = validateArtifactBody(request.body, reply);
        if (!body) return reply;
        const artifact = await deps.projectStore.upsertArtifact(token.projectId, body.name, {
          kind: body.kind,
          content: body.content,
          sourceSessionId: token.sessionId,
        });
        return reply.code(201).send({ artifact });
        },
      );
    },
    { prefix: RUNNER_ARTIFACTS_PUBLIC_PATH },
  );
}

function stripContent<T extends { content: string }>(artifacts: T[]): Omit<T, 'content'>[] {
  return artifacts.map(({ content: _content, ...rest }) => rest);
}