import {
  CreateMemoryInputSchema,
  MemoryCategorySchema,
  MemoryScopeSchema,
  MemorySearchQuerySchema,
  MemorySourceSchema,
  UpdateMemoryInputSchema,
  normalizeMemoryTags,
} from '@agentmesh/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { MemoryStore } from '../memories/memory-store.js';
import {
  extractBearerTokenFromHeader,
  verifyMemoryTurnToken,
  type MemoryTurnTokenPayload,
} from '../memories/memory-token.js';
import type { ProjectStore } from '../projects/project-store.js';

/** Public (user-auth bypassing) path prefix guarded by the memory turn token middleware. */
export const RUNNER_MEMORY_PUBLIC_PATH = '/api/runner/memories';

declare module 'fastify' {
  interface FastifyRequest {
    memoryTurnToken?: MemoryTurnTokenPayload;
  }
}

export interface MemoryRoutesDeps {
  memoryStore: MemoryStore;
  /** HMAC secret used to verify runner memory turn tokens. */
  memoryTokenSecret: string | Buffer;
  projectStore?: ProjectStore;
  now?: () => Date;
}

const RunnerMemorySearchQuerySchema = z.object({
  q: z.string().trim().max(500).optional(),
  scope: z.union([MemoryScopeSchema, z.literal('all')]).optional(),
  category: MemoryCategorySchema.optional(),
  tags: z.string().trim().max(500).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(10),
});

/**
 * Agent-facing create body. `scope` stays optional (no default) so the route
 * can apply its own default: project scope when the turn has a project,
 * otherwise global. `source`/`sourceSessionId` are always server-assigned.
 */
const RunnerMemoryCreateBodySchema = z.object({
  scope: MemoryScopeSchema.optional(),
  projectId: z
    .union([z.string().trim().min(1), z.literal(''), z.null()])
    .optional()
    .transform((v) => (v === '' || v === undefined ? null : v)),
  title: z.string().trim().min(1).max(200),
  content: z.string().trim().min(1).max(32_000),
  category: MemoryCategorySchema.optional(),
  tags: z.array(z.string().trim().min(1).max(48)).max(16).optional(),
  pinned: z.boolean().optional(),
});

const RunnerMemoryUpdateBodySchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  content: z.string().trim().min(1).max(32_000).optional(),
  category: MemoryCategorySchema.optional(),
  tags: z.array(z.string().trim().min(1).max(48)).max(16).optional(),
  pinned: z.boolean().optional(),
  scope: MemoryScopeSchema.optional(),
  projectId: z.string().trim().min(1).nullable().optional(),
  source: MemorySourceSchema.optional(),
});

function parseTagsParam(raw: string | undefined): string[] | undefined {
  if (!raw) return undefined;
  const tags = normalizeMemoryTags(raw.split(','));
  return tags.length > 0 ? tags : undefined;
}

function forbidden(reply: FastifyReply, message: string) {
  return reply.code(403).send({ error: 'forbidden', message });
}

/**
 * Ensures the turn token may access the given memory: global memories are
 * always reachable; project memories only when they belong to the turn's project.
 */
function canAccessMemory(
  token: MemoryTurnTokenPayload,
  memory: { scope: string; projectId: string | null },
): boolean {
  if (memory.scope === 'global') return true;
  return token.projectId !== null && memory.projectId === token.projectId;
}

export function registerMemoryRoutes(app: FastifyInstance, deps: MemoryRoutesDeps): void {
  // -------------------------------------------------------------------------
  // User management routes (standard API auth via the global hook)
  // -------------------------------------------------------------------------

  app.get('/api/memories', async (request) => {
    const query = MemorySearchQuerySchema.parse(request.query ?? {});
    const result = await deps.memoryStore.search({
      q: query.q,
      scope: query.scope,
      projectId: query.projectId,
      category: query.category,
      tag: query.tag,
      source: query.source,
      pinned: query.pinned,
      limit: query.limit,
      offset: query.offset,
    });
    return result;
  });

  app.get<{ Params: { id: string } }>('/api/memories/:id', async (request, reply) => {
    const memory = await deps.memoryStore.getById(request.params.id);
    if (!memory) {
      return reply.code(404).send({ error: 'not_found', message: 'Memory not found' });
    }
    return { memory };
  });

  app.post('/api/memories', async (request, reply) => {
    const parsed = CreateMemoryInputSchema.parse(request.body);
    if (parsed.projectId && deps.projectStore) {
      const proj = await deps.projectStore.getById(parsed.projectId);
      if (!proj) {
        return reply
          .code(404)
          .send({ error: 'not_found', message: `Project "${parsed.projectId}" not found` });
      }
    }
    // User-created memories are always attributed to the user.
    const memory = await deps.memoryStore.create({
      ...parsed,
      source: 'user',
      sourceSessionId: null,
    });
    return reply.code(201).send({ memory });
  });

  app.patch<{ Params: { id: string } }>('/api/memories/:id', async (request, reply) => {
    const parsed = UpdateMemoryInputSchema.parse(request.body);
    if (parsed.projectId && deps.projectStore) {
      const proj = await deps.projectStore.getById(parsed.projectId);
      if (!proj) {
        return reply
          .code(404)
          .send({ error: 'not_found', message: `Project "${parsed.projectId}" not found` });
      }
    }
    const memory = await deps.memoryStore.update(request.params.id, parsed);
    if (!memory) {
      return reply.code(404).send({ error: 'not_found', message: 'Memory not found' });
    }
    return { memory };
  });

  app.delete<{ Params: { id: string } }>('/api/memories/:id', async (request, reply) => {
    const deleted = await deps.memoryStore.delete(request.params.id);
    if (!deleted) {
      return reply.code(404).send({ error: 'not_found', message: 'Memory not found' });
    }
    return { deleted: true };
  });

  // -------------------------------------------------------------------------
  // Runner MCP routes (public auth path; guarded by the scoped turn token)
  // -------------------------------------------------------------------------

  app.register(
    async (runnerApp) => {
      runnerApp.addHook('onRequest', async (request: FastifyRequest, reply: FastifyReply) => {
        const token = extractBearerTokenFromHeader(request.headers.authorization);
        if (!token) {
          return reply.code(401).send({
            error: 'unauthorized',
            message: 'A memory turn token is required (Authorization: Bearer <token>).',
          });
        }
        const payload = verifyMemoryTurnToken(deps.memoryTokenSecret, token, {
          nowMs: (deps.now ?? (() => new Date()))().getTime(),
        });
        if (!payload) {
          return reply.code(401).send({
            error: 'unauthorized',
            message: 'Invalid or expired memory turn token.',
          });
        }
        request.memoryTurnToken = payload;
      });

      runnerApp.get('/search', async (request) => {
        const token = request.memoryTurnToken!;
        const query = RunnerMemorySearchQuerySchema.parse(request.query ?? {});
        const scope = query.scope ?? 'all';

        // Scope the search to what this turn may see: global memories always,
        // project memories only for the turn's own project.
        const result = await deps.memoryStore.search({
          q: query.q,
          scope: scope === 'project' ? 'project' : 'all',
          projectId: scope === 'global' ? undefined : token.projectId,
          category: query.category,
          tags: parseTagsParam(query.tags),
          limit: query.limit,
        });

        const memories =
          scope === 'global'
            ? result.memories.filter((m) => m.scope === 'global')
            : scope === 'project'
              ? result.memories.filter(
                  (m) => m.scope === 'project' && m.projectId === token.projectId,
                )
              : result.memories;

        return { memories, total: memories.length, projectId: token.projectId };
      });

      runnerApp.get<{ Params: { id: string } }>('/:id', async (request, reply) => {
        const token = request.memoryTurnToken!;
        const memory = await deps.memoryStore.getById(request.params.id);
        if (!memory) {
          return reply.code(404).send({ error: 'not_found', message: 'Memory not found' });
        }
        if (!canAccessMemory(token, memory)) {
          return forbidden(
            reply,
            'This memory belongs to a different project and is not accessible from this turn.',
          );
        }
        await deps.memoryStore.touchAccessed(memory.id);
        return { memory };
      });

      runnerApp.post('/', async (request, reply) => {
        const token = request.memoryTurnToken!;
        const parsed = RunnerMemoryCreateBodySchema.parse(request.body);

        let scope = parsed.scope ?? (token.projectId ? 'project' : 'global');
        let projectId: string | null = null;

        if (scope === 'project') {
          if (!token.projectId) {
            return reply.code(400).send({
              error: 'bad_request',
              message: 'This session is not attached to a project; save with scope "global" instead.',
            });
          }
          if (parsed.projectId && parsed.projectId !== token.projectId) {
            return forbidden(
              reply,
              'Project-scoped memories can only be created for the current session project.',
            );
          }
          projectId = token.projectId;
        }

        const memory = await deps.memoryStore.create({
          scope,
          projectId,
          title: parsed.title,
          content: parsed.content,
          category: parsed.category,
          tags: parsed.tags,
          pinned: parsed.pinned ?? false,
          source: 'agent',
          sourceSessionId: token.sessionId,
        });
        return reply.code(201).send({ memory });
      });

      runnerApp.patch<{ Params: { id: string } }>('/:id', async (request, reply) => {
        const token = request.memoryTurnToken!;
        const parsed = RunnerMemoryUpdateBodySchema.parse(request.body);

        const existing = await deps.memoryStore.getById(request.params.id);
        if (!existing) {
          return reply.code(404).send({ error: 'not_found', message: 'Memory not found' });
        }
        if (!canAccessMemory(token, existing)) {
          return forbidden(
            reply,
            'This memory belongs to a different project and is not accessible from this turn.',
          );
        }

        if (existing.pinned) {
          return forbidden(
            reply,
            'Pinned memories are protected from model updates. Ask the user to unpin or edit it.',
          );
        }
        if (existing.source === 'user') {
          return forbidden(
            reply,
            'User-created memories are protected from model updates.',
          );
        }

        if (parsed.source !== undefined) {
          return forbidden(reply, 'Models cannot change the source of a memory.');
        }
        if (parsed.scope !== undefined || parsed.projectId !== undefined) {
          return forbidden(
            reply,
            'Models cannot move memories between global and project scope; ask the user to do that.',
          );
        }
        if (parsed.pinned !== undefined && parsed.pinned !== existing.pinned) {
          return forbidden(
            reply,
            'Models cannot change the pinned state of a memory; ask the user to pin or unpin it.',
          );
        }

        const memory = await deps.memoryStore.update(existing.id, {
          title: parsed.title,
          content: parsed.content,
          category: parsed.category,
          tags: parsed.tags,
        });
        if (!memory) {
          return reply.code(404).send({ error: 'not_found', message: 'Memory not found' });
        }
        return { memory };
      });

      runnerApp.delete<{ Params: { id: string } }>('/:id', async (request, reply) => {
        const token = request.memoryTurnToken!;
        const existing = await deps.memoryStore.getById(request.params.id);
        if (!existing) {
          return reply.code(404).send({ error: 'not_found', message: 'Memory not found' });
        }
        if (!canAccessMemory(token, existing)) {
          return forbidden(
            reply,
            'This memory belongs to a different project and is not accessible from this turn.',
          );
        }
        if (existing.pinned) {
          return forbidden(
            reply,
            'Pinned memories are protected from model deletion. Ask the user to unpin or remove it.',
          );
        }
        if (existing.source === 'user') {
          return forbidden(
            reply,
            'User-created memories are protected from model deletion.',
          );
        }
        const deleted = await deps.memoryStore.delete(existing.id);
        if (!deleted) {
          return reply.code(404).send({ error: 'not_found', message: 'Memory not found' });
        }
        return { deleted: true };
      });
    },
    { prefix: RUNNER_MEMORY_PUBLIC_PATH },
  );
}