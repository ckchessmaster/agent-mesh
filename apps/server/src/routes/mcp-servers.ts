import {
  CreateMcpServerInputSchema,
  DiscoverMcpServerToolsResponseSchema,
  TestMcpServerRequestSchema,
  TestMcpServerResultSchema,
  UpdateMcpServerInputSchema,
} from '@agentmesh/shared';
import type { FastifyInstance } from 'fastify';
import {
  RunnerRpcTimeoutError,
  RunnerUnavailableError,
  type RunnerHub,
} from '../runner/runner-hub.js';
import {
  McpServerConflictError,
  McpServerError,
  type McpServerStore,
} from '../mcp/mcp-server-store.js';
import type { DelegatedMcpClient } from '../mcp/delegated-mcp-client.js';

export interface McpServerRoutesDeps {
  mcpServerStore?: McpServerStore;
  runnerHub?: RunnerHub;
  delegatedMcpClient?: DelegatedMcpClient;
  /**
   * Default probe budget for the runner-side "Test connection" RPC. May be a
   * getter so the system settings store can adjust it live.
   */
  mcpTestTimeoutMs?: number | (() => number);
}

const DEFAULT_TEST_TIMEOUT_MS = 20_000;

export function registerMcpServerRoutes(app: FastifyInstance, deps: McpServerRoutesDeps): void {
  app.get<{ Querystring: { projectId?: string; all?: string } }>('/api/mcp-servers', async (request) => {
    if (!deps.mcpServerStore) {
      return { servers: [] };
    }
    // `?all=true` lists servers across every project (global + all projects).
    // Used by admin surfaces (MCP Keys / OAuth Clients delegation pickers) that
    // must see project-scoped delegated servers, not just global ones.
    // Default (no params) stays global-only for backwards compatibility.
    const listAll = request.query.all?.trim().toLowerCase() === 'true';
    const rawProjectId = request.query.projectId?.trim();
    const servers = await deps.mcpServerStore.list(
      listAll
        ? {}
        : {
            projectId: rawProjectId || null,
            includeGlobal: true,
          },
    );
    return { servers };
  });

  app.post('/api/mcp-servers', async (request, reply) => {
    if (!deps.mcpServerStore) {
      return reply.code(501).send({ error: 'mcp_servers_unavailable', message: 'MCP server store is not configured' });
    }
    const input = CreateMcpServerInputSchema.parse(request.body);
    try {
      const server = await deps.mcpServerStore.create(input);
      return reply.code(201).send({ server });
    } catch (err) {
      if (err instanceof McpServerConflictError) {
        return reply.code(409).send({ error: 'mcp_server_conflict', message: err.message });
      }
      if (err instanceof McpServerError) {
        return reply.code(400).send({ error: 'mcp_server_invalid', message: err.message });
      }
      throw err;
    }
  });

  app.patch<{ Params: { id: string } }>('/api/mcp-servers/:id', async (request, reply) => {
    if (!deps.mcpServerStore) {
      return reply.code(501).send({ error: 'mcp_servers_unavailable', message: 'MCP server store is not configured' });
    }
    const input = UpdateMcpServerInputSchema.parse(request.body);
    try {
      const server = await deps.mcpServerStore.update(request.params.id, input);
      if (!server) {
        return reply.code(404).send({ error: 'mcp_server_not_found', message: 'MCP server not found' });
      }
      deps.delegatedMcpClient?.invalidate(request.params.id);
      return { server };
    } catch (err) {
      if (err instanceof McpServerConflictError) {
        return reply.code(409).send({ error: 'mcp_server_conflict', message: err.message });
      }
      if (err instanceof McpServerError) {
        return reply.code(400).send({ error: 'mcp_server_invalid', message: err.message });
      }
      throw err;
    }
  });

  app.delete<{ Params: { id: string } }>('/api/mcp-servers/:id', async (request, reply) => {
    if (!deps.mcpServerStore) {
      return reply.code(501).send({ error: 'mcp_servers_unavailable', message: 'MCP server store is not configured' });
    }
    const deleted = await deps.mcpServerStore.delete(request.params.id);
    if (!deleted) {
      return reply.code(404).send({ error: 'mcp_server_not_found', message: 'MCP server not found' });
    }
    deps.delegatedMcpClient?.invalidate(request.params.id);
    return { deleted: true };
  });

  app.post<{ Params: { id: string }; Body: unknown }>(
    '/api/mcp-servers/:id/test',
    async (request, reply) => {
      if (!deps.mcpServerStore) {
        return reply.code(501).send({ error: 'mcp_servers_unavailable', message: 'MCP server store is not configured' });
      }
      if (!deps.runnerHub?.testMcpServer) {
        return reply.code(501).send({ error: 'runner_unavailable', message: 'No runner hub configured for MCP connection tests' });
      }
      const body = TestMcpServerRequestSchema.parse(request.body ?? {});
      const spec = await deps.mcpServerStore.resolveSpecForTest(request.params.id);
      if (!spec) {
        return reply.code(404).send({ error: 'mcp_server_not_found', message: 'MCP server not found' });
      }

      const configuredTimeoutMs =
        typeof deps.mcpTestTimeoutMs === 'function'
          ? deps.mcpTestTimeoutMs()
          : deps.mcpTestTimeoutMs;
      const timeoutMs = configuredTimeoutMs ?? DEFAULT_TEST_TIMEOUT_MS;
      try {
        const result = await deps.runnerHub.testMcpServer(
          {
            runnerId: body.runnerId,
            spec,
            timeoutMs,
          },
          timeoutMs,
        );
        const parsed = TestMcpServerResultSchema.parse({
          ok: result.ok,
          latencyMs: result.latencyMs,
          toolCount: result.toolCount,
          tools: result.tools,
          error: result.error ?? null,
        });
        return { result: parsed };
      } catch (err) {
        if (err instanceof RunnerUnavailableError) {
          return reply.code(503).send({ error: 'runner_unavailable', message: err.message });
        }
        if (err instanceof RunnerRpcTimeoutError) {
          return reply.code(504).send({ error: 'runner_timeout', message: err.message });
        }
        throw err;
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/mcp-servers/:id/discover-tools',
    async (request, reply) => {
      if (!deps.mcpServerStore) {
        return reply
          .code(501)
          .send({ error: 'mcp_servers_unavailable', message: 'MCP server store is not configured' });
      }
      if (!deps.delegatedMcpClient) {
        return reply
          .code(501)
          .send({ error: 'delegation_unavailable', message: 'Delegated MCP client is not configured' });
      }
      const existing = await deps.mcpServerStore.getById(request.params.id);
      if (!existing) {
        return reply.code(404).send({ error: 'mcp_server_not_found', message: 'MCP server not found' });
      }
      if (existing.transport !== 'http') {
        return reply.code(400).send({
          error: 'unsupported_transport',
          message: 'Tool discovery for delegation is only supported for Streamable HTTP (http) MCP servers.',
        });
      }
      const result = await deps.delegatedMcpClient.discoverTools(request.params.id, {
        forceRefresh: true,
      });
      return DiscoverMcpServerToolsResponseSchema.parse(result);
    },
  );
}