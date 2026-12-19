import { CreateApiKeyInputSchema, UpdateApiKeyInputSchema } from '@agentmesh/shared';
import type { FastifyInstance } from 'fastify';
import { ApiKeyConflictError, type ApiKeyStore } from '../security/api-key-store.js';

export interface ApiKeyRoutesDeps {
  apiKeyStore: ApiKeyStore;
}

/**
 * Management CRUD for external OpenAI-compatible API keys (`am_...`).
 * These routes are admin-plane (OIDC / STATIC_API_KEY authenticated); the raw
 * key is returned exactly once at creation. The `/v1/*` inference endpoints
 * are registered separately in `openai-v1.ts`.
 */
export function registerApiKeyRoutes(app: FastifyInstance, deps: ApiKeyRoutesDeps): void {
  app.get('/api/api-keys', async () => {
    const apiKeys = await deps.apiKeyStore.list();
    return { apiKeys };
  });

  app.post('/api/api-keys', async (request, reply) => {
    const parsed = CreateApiKeyInputSchema.parse(request.body);
    try {
      const created = await deps.apiKeyStore.create(parsed.name, {
        ...(parsed.enabled !== undefined ? { enabled: parsed.enabled } : {}),
        ...(parsed.allowedProviderIds !== undefined
          ? { allowedProviderIds: parsed.allowedProviderIds }
          : {}),
        ...(parsed.allowedModels !== undefined ? { allowedModels: parsed.allowedModels } : {}),
      });
      return reply.code(201).send(created);
    } catch (err) {
      if (err instanceof ApiKeyConflictError) {
        return reply.code(409).send({ error: 'conflict', message: err.message });
      }
      throw err;
    }
  });

  app.patch<{ Params: { id: string } }>('/api/api-keys/:id', async (request, reply) => {
    const parsed = UpdateApiKeyInputSchema.parse(request.body);
    const updated = await deps.apiKeyStore.update(request.params.id, {
      ...(parsed.name !== undefined ? { name: parsed.name } : {}),
      ...(parsed.enabled !== undefined ? { enabled: parsed.enabled } : {}),
      ...(parsed.allowedProviderIds !== undefined
        ? { allowedProviderIds: parsed.allowedProviderIds }
        : {}),
      ...(parsed.allowedModels !== undefined ? { allowedModels: parsed.allowedModels } : {}),
      ...(parsed.revoked !== undefined ? { revoked: parsed.revoked } : {}),
    });
    if (!updated) {
      return reply.code(404).send({ error: 'not_found', message: 'API key not found' });
    }
    return { apiKey: updated };
  });

  app.delete<{ Params: { id: string } }>('/api/api-keys/:id', async (request, reply) => {
    const deleted = await deps.apiKeyStore.delete(request.params.id);
    if (!deleted) {
      return reply.code(404).send({ error: 'not_found', message: 'API key not found' });
    }
    return reply.code(204).send();
  });
}