import { MCP_KEY_PREFIX } from '@agentmesh/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  handleMcpPayload,
  type McpPolicyConfig,
  type McpToolDeps,
} from '../mcp/mcp-http-server.js';
import type { McpKeyDto, McpKeyStore } from '../security/mcp-key-store.js';
import { RateLimiter } from '../security/rate-limiter.js';

/** Stateless Streamable HTTP MCP endpoint (JSON-RPC 2.0 over POST). */
export const MCP_ENDPOINT_PATH = '/mcp';

const DEFAULT_BODY_LIMIT_BYTES = 1024 * 1024;
const RATE_LIMIT_WINDOW_MS = 60_000;

export interface McpEndpointSecurityOptions extends McpPolicyConfig {
  /** Exact browser `Origin` headers allowed (empty = reject any request with an `Origin` header). */
  allowedOrigins?: string[];
  /** Requests per minute per authenticated MCP key (default 60). */
  rateLimitMax?: number;
  /** Requests per minute per client IP before auth (default 120). */
  ipRateLimitMax?: number;
  /** Failed auth attempts per minute per client IP (default 15). */
  authFailRateLimitMax?: number;
  /** Maximum request body bytes for POST /mcp (default 1 MiB). */
  bodyLimitBytes?: number;
}

export interface McpEndpointRoutesDeps extends McpToolDeps {
  mcpKeyStore: McpKeyStore;
  security?: McpEndpointSecurityOptions;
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

/** JSON-RPC-style 401 envelope with WWW-Authenticate challenge. */
function unauthorized(reply: FastifyReply, message: string) {
  reply.header('WWW-Authenticate', 'Bearer realm="agentmesh-mcp"');
  return reply.code(401).send({
    jsonrpc: '2.0',
    id: null,
    error: { code: -32000, message },
  });
}

function tooManyRequests(reply: FastifyReply, resetAfterSec: number, message: string) {
  reply.header('Retry-After', String(resetAfterSec));
  return reply.code(429).send({
    jsonrpc: '2.0',
    id: null,
    error: { code: -32001, message },
  });
}

function summarizePayload(body: unknown): { methods: string[]; toolsCalled: string[] } {
  const entries = Array.isArray(body) ? body : [body];
  const methods: string[] = [];
  const toolsCalled: string[] = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    if (typeof rec['method'] === 'string') {
      methods.push(rec['method']);
      if (
        rec['method'] === 'tools/call' &&
        rec['params'] &&
        typeof rec['params'] === 'object' &&
        !Array.isArray(rec['params'])
      ) {
        const toolName = (rec['params'] as Record<string, unknown>)['name'];
        if (typeof toolName === 'string') {
          toolsCalled.push(toolName);
        }
      }
    }
  }
  return { methods, toolsCalled };
}

/**
 * Registers the inbound MCP endpoint. This route is a public path for the
 * global OIDC/static hook (see `app.ts`) and authenticates EXCLUSIVELY
 * against `amm_...` MCP keys via `Authorization: Bearer` or `X-Api-Key`.
 * `am_...` inference keys and runner tokens are never accepted here.
 */
export function registerMcpEndpointRoutes(app: FastifyInstance, deps: McpEndpointRoutesDeps): void {
  const security = deps.security ?? {};
  const allowedOrigins = new Set((security.allowedOrigins ?? []).map((o) => o.trim()).filter(Boolean));
  const ipLimiter = new RateLimiter({
    windowMs: RATE_LIMIT_WINDOW_MS,
    max: security.ipRateLimitMax ?? 120,
  });
  const authFailLimiter = new RateLimiter({
    windowMs: RATE_LIMIT_WINDOW_MS,
    max: security.authFailRateLimitMax ?? 15,
  });
  const keyLimiter = new RateLimiter({
    windowMs: RATE_LIMIT_WINDOW_MS,
    max: security.rateLimitMax ?? 60,
  });
  const bodyLimit = security.bodyLimitBytes ?? DEFAULT_BODY_LIMIT_BYTES;
  const policy: McpPolicyConfig = {
    readOnly: security.readOnly,
    allowStdioRegistration: security.allowStdioRegistration,
    allowPrivateServerUrls: security.allowPrivateServerUrls,
    allowSessionWrites: security.allowSessionWrites,
    maxBatchSize: security.maxBatchSize,
  };

  void app.register(
    async (mcpApp) => {
      mcpApp.addHook('onRequest', async (request: FastifyRequest, reply: FastifyReply) => {
        // 1. DNS rebinding / browser CSRF defense: reject disallowed Origins before auth.
        const originHeader = request.headers.origin;
        if (typeof originHeader === 'string' && originHeader.trim().length > 0) {
          const origin = originHeader.trim();
          if (!allowedOrigins.has(origin)) {
            request.log.warn(
              { event: 'mcp_origin_rejected', ip: request.ip, origin },
              'mcp_origin_rejected',
            );
            return reply.code(403).send({
              jsonrpc: '2.0',
              id: null,
              error: { code: -32000, message: 'Forbidden origin' },
            });
          }
        }

        // 2. Pre-auth IP rate limit & failed-auth lockout (before touching Postgres).
        const ipResult = ipLimiter.consume(request.ip);
        if (!ipResult.allowed) {
          return tooManyRequests(reply, ipResult.resetAfterSec, 'Rate limit exceeded');
        }
        const failCheck = authFailLimiter.check(request.ip);
        if (!failCheck.allowed) {
          return tooManyRequests(
            reply,
            failCheck.resetAfterSec,
            'Too many failed authentication attempts',
          );
        }

        // 3. Extract and validate credential format (only `amm_...` allowed).
        const authHeader =
          typeof request.headers.authorization === 'string'
            ? request.headers.authorization
            : undefined;
        const headerKey =
          typeof request.headers['x-api-key'] === 'string' ? request.headers['x-api-key'].trim() : '';
        const hasAuthHeader = Boolean(authHeader || headerKey);
        const rawKey = (extractBearerToken(authHeader) ?? headerKey).trim();

        const failAuth = (reason: string, message: string) => {
          authFailLimiter.consume(request.ip);
          request.log.warn(
            {
              event: 'mcp_auth_failed',
              ip: request.ip,
              reason,
              hasAuthHeader,
              origin: typeof originHeader === 'string' ? originHeader : undefined,
            },
            'mcp_auth_failed',
          );
          return unauthorized(reply, message);
        };

        if (!rawKey) {
          return failAuth(
            'missing_key',
            'Authentication required: provide an AgentMesh MCP key (amm_...) via "Authorization: Bearer <key>" or the "X-Api-Key" header.',
          );
        }
        // Strict surface isolation: only `amm_...` keys authenticate here.
        if (!rawKey.startsWith(MCP_KEY_PREFIX)) {
          return failAuth(
            'wrong_prefix',
            'Invalid credentials: the /mcp endpoint accepts AgentMesh MCP keys (amm_...) only.',
          );
        }

        const key = await deps.mcpKeyStore.verifyKey(rawKey);
        if (!key) {
          return failAuth('invalid_key', 'Invalid, disabled, revoked, or expired MCP key.');
        }

        // 4. Post-auth per-key rate limit.
        const keyResult = keyLimiter.consume(key.id);
        if (!keyResult.allowed) {
          return tooManyRequests(reply, keyResult.resetAfterSec, 'MCP key rate limit exceeded');
        }

        void deps.mcpKeyStore.recordUsage(key.id).catch(() => {
          // best-effort telemetry; never fail the request over it
        });
        request.mcpKey = key;
      });

      mcpApp.post('/', { bodyLimit }, async (request, reply) => {
        const key = request.mcpKey!;
        const startMs = Date.now();
        const { methods, toolsCalled } = summarizePayload(request.body);
        const outcome = await handleMcpPayload(request.body, {
          key,
          deps,
          policy,
          logger: request.log,
        });
        const durationMs = Date.now() - startMs;
        request.log.info(
          {
            event: 'mcp_rpc_call',
            keyId: key.id,
            keyName: key.name,
            ip: request.ip,
            methods,
            toolsCalled,
            outcome: outcome.status,
            durationMs,
          },
          'mcp_rpc_call',
        );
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
