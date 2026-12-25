import { CreateMcpKeyInputSchema, UpdateMcpKeyInputSchema } from '@agentmesh/shared';
import type { FastifyInstance } from 'fastify';
import {
  McpKeyConflictError,
  McpKeyValidationError,
  type McpKeyStore,
} from '../security/mcp-key-store.js';

export interface McpKeyRoutesDeps {
  mcpKeyStore: McpKeyStore;
}

/**
 * Management CRUD for inbound MCP keys (`amm_...`). These routes are
 * admin-plane (OIDC / STATIC_API_KEY authenticated via the global hook); the
 * raw key is returned exactly once at creation. The `/mcp` Streamable HTTP
 * endpoint is registered separately in `mcp-endpoint.ts` and authenticates
 * exclusively against these keys.
 */
export function registerMcpKeyRoutes(app: FastifyInstance, deps: McpKeyRoutesDeps): void {
  app.get('/api/mcp-keys', async () => {
    const mcpKeys = await deps.mcpKeyStore.list();
    return { mcpKeys };
  });

  app.post('/api/mcp-keys', async (request, reply) => {
    const parsed = CreateMcpKeyInputSchema.parse(request.body);
    try {
      const created = await deps.mcpKeyStore.create(parsed.name, {
        scopes: parsed.scopes,
        ...(parsed.enabled !== undefined ? { enabled: parsed.enabled } : {}),
        ...(parsed.allowedProjectIds !== undefined
          ? { allowedProjectIds: parsed.allowedProjectIds }
          : {}),
        ...(parsed.allowedDelegatedServerIds !== undefined
          ? { allowedDelegatedServerIds: parsed.allowedDelegatedServerIds }
          : {}),
        ...(parsed.delegatedToolAllowlist !== undefined
          ? { delegatedToolAllowlist: parsed.delegatedToolAllowlist }
          : {}),
        ...(parsed.expiresAt !== undefined
          ? { expiresAt: parsed.expiresAt === null ? null : new Date(parsed.expiresAt) }
          : {}),
      });
      return reply.code(201).send(created);
    } catch (err) {
      if (err instanceof McpKeyConflictError) {
        return reply.code(409).send({ error: 'conflict', message: err.message });
      }
      if (err instanceof McpKeyValidationError) {
        return reply.code(400).send({ error: 'validation_error', message: err.message });
      }
      throw err;
    }
  });

  app.patch<{ Params: { id: string } }>('/api/mcp-keys/:id', async (request, reply) => {
    const parsed = UpdateMcpKeyInputSchema.parse(request.body);
    try {
      const updated = await deps.mcpKeyStore.update(request.params.id, {
        ...(parsed.name !== undefined ? { name: parsed.name } : {}),
        ...(parsed.enabled !== undefined ? { enabled: parsed.enabled } : {}),
        ...(parsed.scopes !== undefined ? { scopes: parsed.scopes } : {}),
        ...(parsed.allowedProjectIds !== undefined
          ? { allowedProjectIds: parsed.allowedProjectIds }
          : {}),
        ...(parsed.allowedDelegatedServerIds !== undefined
          ? { allowedDelegatedServerIds: parsed.allowedDelegatedServerIds }
          : {}),
        ...(parsed.delegatedToolAllowlist !== undefined
          ? { delegatedToolAllowlist: parsed.delegatedToolAllowlist }
          : {}),
        ...(parsed.expiresAt !== undefined
          ? { expiresAt: parsed.expiresAt === null ? null : new Date(parsed.expiresAt) }
          : {}),
        ...(parsed.revoked !== undefined ? { revoked: parsed.revoked } : {}),
      });
      if (!updated) {
        return reply.code(404).send({ error: 'not_found', message: 'MCP key not found' });
      }
      return { mcpKey: updated };
    } catch (err) {
      if (err instanceof McpKeyConflictError) {
        return reply.code(409).send({ error: 'conflict', message: err.message });
      }
      if (err instanceof McpKeyValidationError) {
        return reply.code(400).send({ error: 'validation_error', message: err.message });
      }
      throw err;
    }
  });

  app.delete<{ Params: { id: string } }>('/api/mcp-keys/:id', async (request, reply) => {
    const deleted = await deps.mcpKeyStore.delete(request.params.id);
    if (!deleted) {
      return reply.code(404).send({ error: 'not_found', message: 'MCP key not found' });
    }
    return reply.code(204).send();
  });
}