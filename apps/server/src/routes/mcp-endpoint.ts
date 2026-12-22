import { MCP_KEY_PREFIX } from '@agentmesh/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { handleMcpPayload, type McpToolDeps } from '../mcp/mcp-http-server.js';
import type { McpKeyDto, McpKeyStore } from '../security/mcp-key-store.js';

/** Stateless Streamable HTTP MCP endpoint (JSON-RPC 2.0 over POST). */
export const MCP_ENDPOINT_PATH = '/mcp';

export interface McpEndpointRoutesDeps extends McpToolDeps {
  mcpKeyStore: McpKeyStore;
}

declare module 'fastify' {
  interface FastifyRequest {
    mcpKey?: McpKeyDto;
  }
}

function extractBearerToken(authHeader: string | undefined): string | null {
  if (!authHeader) return null;
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  return match?.[1]?.trim() || null;
}

/** JSON-RPC-style 401 envelope so MCP clients surface a useful message. */
function unauthorized(reply: FastifyReply, message: string) {
  return reply.code(401).send({
    jsonrpc: '2.0',
    id: null,
    error: { code: -32000, message },
  });
}

/**
 * Registers the inbound MCP endpoint. This route is a public path for the
 * global OIDC/static hook (see `app.ts`) and authenticates EXCLUSIVELY
 * against `amm_...` MCP keys via `Authorization: Bearer` or `X-Api-Key`.
 * `am_...` inference keys and runner tokens are never accepted here.
 */
export function registerMcpEndpointRoutes(app: FastifyInstance, deps: McpEndpointRoutesDeps): void {
  void app.register(
    async (mcpApp) => {
      mcpApp.addHook('onRequest', async (request: FastifyRequest, reply: FastifyReply) => {
        const authHeader =
          typeof request.headers.authorization === 'string'
            ? request.headers.authorization
            : undefined;
        const headerKey =
          typeof request.headers['x-api-key'] === 'string' ? request.headers['x-api-key'].trim() : '';
        const rawKey = (extractBearerToken(authHeader) ?? headerKey).trim();

        if (!rawKey) {
          return unauthorized(
            reply,
            'Authentication required: provide an AgentMesh MCP key (amm_...) via "Authorization: Bearer <key>" or the "X-Api-Key" header.',
          );
        }
        // Strict surface isolation: only `amm_...` keys authenticate here.
        if (!rawKey.startsWith(MCP_KEY_PREFIX)) {
          return unauthorized(
            reply,
            'Invalid credentials: the /mcp endpoint accepts AgentMesh MCP keys (amm_...) only.',
          );
        }

        const key = await deps.mcpKeyStore.verifyKey(rawKey);
        if (!key) {
          return unauthorized(reply, 'Invalid, disabled, revoked, or expired MCP key.');
        }

        void deps.mcpKeyStore.recordUsage(key.id).catch(() => {
          // best-effort telemetry; never fail the request over it
        });
        request.mcpKey = key;
      });

      mcpApp.post('/', async (request, reply) => {
        const key = request.mcpKey!;
        const outcome = await handleMcpPayload(request.body, { key, deps });
        if (outcome.status === 202 || outcome.body === null) {
          return reply.code(202).send();
        }
        return reply.code(200).send(outcome.body);
      });

      // Stateless mode: no server-initiated streams or session teardown.
      const methodNotAllowed = (_request: FastifyRequest, reply: FastifyReply) =>
        reply.code(405).send({
          error: 'method_not_allowed',
          message: 'The AgentMesh MCP endpoint is stateless Streamable HTTP; use POST /mcp.',
        });
      mcpApp.get('/', methodNotAllowed);
      mcpApp.delete('/', methodNotAllowed);
    },
    { prefix: MCP_ENDPOINT_PATH },
  );
}