import {
  CreateMcpOAuthClientInputSchema,
  UpdateMcpOAuthClientInputSchema,
  slugifyMcpOAuthClientName,
} from '@agentmesh/shared';
import type { FastifyInstance } from 'fastify';
import {
  AuthentikAdminError,
  type AuthentikAdminClient,
} from '../security/authentik-admin.js';
import {
  McpOAuthClientConflictError,
  McpOAuthClientValidationError,
  type McpOAuthClientStore,
} from '../security/mcp-oauth-client-store.js';

export interface McpOAuthClientRoutesDeps {
  mcpOAuthClientStore: McpOAuthClientStore;
  authentikAdmin: AuthentikAdminClient;
}

/**
 * Admin-plane CRUD routes for Authentik-backed OAuth 2.1 MCP clients.
 * Guarded by the global OIDC/STATIC_API_KEY auth hook (never exposed on /mcp).
 */
export function registerMcpOAuthClientRoutes(
  app: FastifyInstance,
  deps: McpOAuthClientRoutesDeps,
): void {
  const { mcpOAuthClientStore, authentikAdmin } = deps;

  app.get('/api/mcp-oauth-clients/status', async () => ({
    authentikConfigured: authentikAdmin.isConfigured(),
    authentikBaseUrl: authentikAdmin.getBaseUrl(),
  }));

  app.get('/api/mcp-oauth-clients/groups', async (_request, reply) => {
    try {
      const groups = await authentikAdmin.listGroups();
      return { groups };
    } catch (err) {
      if (err instanceof AuthentikAdminError) {
        return reply.code(err.statusCode).send({
          error: err.statusCode === 503 ? 'service_unavailable' : 'authentik_error',
          message: err.message,
        });
      }
      throw err;
    }
  });

  app.get('/api/mcp-oauth-clients', async () => {
    const clients = await mcpOAuthClientStore.list();
    return { clients };
  });

  app.post('/api/mcp-oauth-clients', async (request, reply) => {
    const parsed = CreateMcpOAuthClientInputSchema.parse(request.body);
    const slug = parsed.slug ?? slugifyMcpOAuthClientName(parsed.name);

    let provisioned: Awaited<ReturnType<AuthentikAdminClient['createOAuthClient']>>;
    try {
      provisioned = await authentikAdmin.createOAuthClient({
        name: parsed.name,
        slug,
        redirectUris: parsed.redirectUris,
        allowedGroups: parsed.allowedGroups ?? null,
      });
    } catch (err) {
      if (err instanceof AuthentikAdminError) {
        return reply.code(err.statusCode).send({
          error: err.statusCode === 503 ? 'service_unavailable' : 'authentik_error',
          message: err.message,
        });
      }
      throw err;
    }

    try {
      const client = await mcpOAuthClientStore.create({
        name: parsed.name,
        slug,
        clientId: provisioned.clientId,
        issuer: provisioned.issuer,
        authentikProviderId: provisioned.providerId,
        authentikAppPk: provisioned.appPk,
        redirectUris: parsed.redirectUris,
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
        ...(parsed.allowedGroups !== undefined ? { allowedGroups: parsed.allowedGroups } : {}),
        ...(parsed.groupScopeOverrides !== undefined
          ? { groupScopeOverrides: parsed.groupScopeOverrides }
          : {}),
        ...(parsed.expiresAt !== undefined
          ? { expiresAt: parsed.expiresAt === null ? null : new Date(parsed.expiresAt) }
          : {}),
      });
      return reply.code(201).send({ client, clientSecret: provisioned.clientSecret });
    } catch (err) {
      // Roll back the Authentik provider/app if persisting to Postgres fails.
      await authentikAdmin
        .deleteOAuthClient({ providerId: provisioned.providerId, slug })
        .catch(() => {});
      if (err instanceof McpOAuthClientConflictError) {
        return reply.code(409).send({ error: 'conflict', message: err.message });
      }
      if (err instanceof McpOAuthClientValidationError) {
        return reply.code(400).send({ error: 'validation_error', message: err.message });
      }
      throw err;
    }
  });

  app.patch<{ Params: { id: string } }>('/api/mcp-oauth-clients/:id', async (request, reply) => {
    const parsed = UpdateMcpOAuthClientInputSchema.parse(request.body);
    const existing = await mcpOAuthClientStore.getById(request.params.id);
    if (!existing) {
      return reply.code(404).send({ error: 'not_found', message: 'MCP OAuth client not found' });
    }

    const needsAuthentikSync =
      authentikAdmin.isConfigured() &&
      (parsed.name !== undefined ||
        parsed.redirectUris !== undefined ||
        parsed.allowedGroups !== undefined);

    if (needsAuthentikSync) {
      try {
        await authentikAdmin.updateOAuthClient({
          providerId: existing.authentikProviderId,
          appPk: existing.authentikAppPk,
          ...(parsed.name !== undefined ? { name: parsed.name } : {}),
          ...(parsed.redirectUris !== undefined ? { redirectUris: parsed.redirectUris } : {}),
          ...(parsed.allowedGroups !== undefined ? { allowedGroups: parsed.allowedGroups } : {}),
        });
      } catch (err) {
        if (err instanceof AuthentikAdminError) {
          return reply.code(err.statusCode).send({
            error: err.statusCode === 503 ? 'service_unavailable' : 'authentik_error',
            message: err.message,
          });
        }
        throw err;
      }
    }

    try {
      const updated = await mcpOAuthClientStore.update(request.params.id, {
        ...(parsed.name !== undefined ? { name: parsed.name } : {}),
        ...(parsed.redirectUris !== undefined ? { redirectUris: parsed.redirectUris } : {}),
        ...(parsed.scopes !== undefined ? { scopes: parsed.scopes } : {}),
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
        ...(parsed.allowedGroups !== undefined ? { allowedGroups: parsed.allowedGroups } : {}),
        ...(parsed.groupScopeOverrides !== undefined
          ? { groupScopeOverrides: parsed.groupScopeOverrides }
          : {}),
        ...(parsed.expiresAt !== undefined
          ? { expiresAt: parsed.expiresAt === null ? null : new Date(parsed.expiresAt) }
          : {}),
        ...(parsed.revoked !== undefined ? { revoked: parsed.revoked } : {}),
      });
      if (!updated) {
        return reply.code(404).send({ error: 'not_found', message: 'MCP OAuth client not found' });
      }
      return { client: updated };
    } catch (err) {
      if (err instanceof McpOAuthClientConflictError) {
        return reply.code(409).send({ error: 'conflict', message: err.message });
      }
      if (err instanceof McpOAuthClientValidationError) {
        return reply.code(400).send({ error: 'validation_error', message: err.message });
      }
      throw err;
    }
  });

  app.get<{ Params: { id: string } }>(
    '/api/mcp-oauth-clients/:id/secret',
    async (request, reply) => {
      const existing = await mcpOAuthClientStore.getById(request.params.id);
      if (!existing) {
        return reply.code(404).send({ error: 'not_found', message: 'MCP OAuth client not found' });
      }
      if (existing.authentikProviderId === null) {
        return reply.code(400).send({
          error: 'validation_error',
          message: 'This client is not linked to an Authentik OAuth2 provider.',
        });
      }
      try {
        const clientSecret = await authentikAdmin.getOAuthClientSecret(
          existing.authentikProviderId,
        );
        return { clientId: existing.clientId, clientSecret };
      } catch (err) {
        if (err instanceof AuthentikAdminError) {
          return reply.code(err.statusCode).send({
            error: err.statusCode === 503 ? 'service_unavailable' : 'authentik_error',
            message: err.message,
          });
        }
        throw err;
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/mcp-oauth-clients/:id/regenerate-secret',
    async (request, reply) => {
      const existing = await mcpOAuthClientStore.getById(request.params.id);
      if (!existing) {
        return reply.code(404).send({ error: 'not_found', message: 'MCP OAuth client not found' });
      }
      if (existing.authentikProviderId === null) {
        return reply.code(400).send({
          error: 'validation_error',
          message: 'This client is not linked to an Authentik OAuth2 provider.',
        });
      }
      try {
        const clientSecret = await authentikAdmin.regenerateOAuthClientSecret(
          existing.authentikProviderId,
        );
        return { clientId: existing.clientId, clientSecret };
      } catch (err) {
        if (err instanceof AuthentikAdminError) {
          return reply.code(err.statusCode).send({
            error: err.statusCode === 503 ? 'service_unavailable' : 'authentik_error',
            message: err.message,
          });
        }
        throw err;
      }
    },
  );

  app.delete<{ Params: { id: string }; Querystring: { skipAuthentik?: string } }>(
    '/api/mcp-oauth-clients/:id',
    async (request, reply) => {
      const existing = await mcpOAuthClientStore.getById(request.params.id);
      if (!existing) {
        return reply.code(404).send({ error: 'not_found', message: 'MCP OAuth client not found' });
      }
      const skipAuthentik = request.query.skipAuthentik === 'true';
      if (!skipAuthentik && authentikAdmin.isConfigured()) {
        try {
          await authentikAdmin.deleteOAuthClient({
            providerId: existing.authentikProviderId,
            slug: existing.slug,
          });
        } catch (err) {
          if (err instanceof AuthentikAdminError) {
            return reply.code(err.statusCode).send({
              error: err.statusCode === 503 ? 'service_unavailable' : 'authentik_error',
              message: err.message,
            });
          }
          throw err;
        }
      }
      await mcpOAuthClientStore.delete(request.params.id);
      return reply.code(204).send();
    },
  );
}
