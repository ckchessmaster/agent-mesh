import {
  API_KEY_PREFIX,
  MCP_KEY_PREFIX,
  MCP_KEY_PRESET_SCOPES,
  MCP_KEY_SCOPES,
  type McpKeyScope,
} from '@agentmesh/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  handleMcpPayload,
  type McpPolicyConfig,
  type McpToolDeps,
} from '../mcp/mcp-http-server.js';
import {
  extractGroupAndRoleClaims,
  type OidcTokenVerifier,
} from '../security/auth.js';
import type { McpKeyDto, McpKeyStore } from '../security/mcp-key-store.js';
import { RateLimiter } from '../security/rate-limiter.js';

/** Stateless Streamable HTTP MCP endpoint (JSON-RPC 2.0 over POST). */
export const MCP_ENDPOINT_PATH = '/mcp';
export const MCP_PROTECTED_RESOURCE_METADATA_PATH = '/.well-known/oauth-protected-resource';
export const MCP_PROTECTED_RESOURCE_MCP_PATH = '/.well-known/oauth-protected-resource/mcp';
const RUNNER_TOKEN_PREFIX = 'amr_';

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

export interface McpOAuthEndpointConfig {
  enabled: boolean;
  issuer: string;
  resourceUrl?: string;
  verifier: OidcTokenVerifier;
  defaultScopes: readonly McpKeyScope[];
  readOnlyGroups?: readonly string[];
  agentGroups?: readonly string[];
  adminGroups?: readonly string[];
}

export interface McpEndpointRoutesDeps extends McpToolDeps {
  mcpKeyStore: McpKeyStore;
  security?: McpEndpointSecurityOptions;
  oauth?: McpOAuthEndpointConfig;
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

function deriveRequestOrigin(request: FastifyRequest): string {
  const protocol = request.protocol || 'https';
  const host = request.host || request.headers.host || 'localhost';
  return `${protocol}://${host}`;
}

function deriveResourceMetadataOrigin(
  request: FastifyRequest,
  oauth: McpOAuthEndpointConfig,
): string {
  if (oauth.resourceUrl) {
    return new URL(oauth.resourceUrl).origin;
  }
  return deriveRequestOrigin(request);
}

function buildWwwAuthenticate(request: FastifyRequest, oauth?: McpOAuthEndpointConfig): string {
  if (oauth?.enabled) {
    const metadataUrl = `${deriveResourceMetadataOrigin(request, oauth)}${MCP_PROTECTED_RESOURCE_MCP_PATH}`;
    return `Bearer realm="agentmesh-mcp", resource_metadata="${metadataUrl}"`;
  }
  return 'Bearer realm="agentmesh-mcp"';
}

/** JSON-RPC-style 401 envelope with WWW-Authenticate challenge. */
function unauthorized(
  request: FastifyRequest,
  reply: FastifyReply,
  message: string,
  oauth?: McpOAuthEndpointConfig,
) {
  reply.header('WWW-Authenticate', buildWwwAuthenticate(request, oauth));
  return reply.code(401).send({
    jsonrpc: '2.0',
    id: null,
    error: { code: -32000, message },
  });
}

function forbidden(reply: FastifyReply, message: string) {
  return reply.code(403).send({
    jsonrpc: '2.0',
    id: null,
    error: { code: -32000, message },
  });
}

function resolveOAuthScopes(
  claims: Record<string, unknown> | undefined,
  oauth: McpOAuthEndpointConfig,
): McpKeyScope[] {
  const memberships = new Set(extractGroupAndRoleClaims(claims));
  const matched = new Set<McpKeyScope>();
  let anyGroupMatched = false;

  const addPresetIfMatched = (
    groups: readonly string[] | undefined,
    preset: keyof typeof MCP_KEY_PRESET_SCOPES,
  ) => {
    if (!groups || groups.length === 0) return;
    if (groups.some((g) => memberships.has(g))) {
      anyGroupMatched = true;
      for (const scope of MCP_KEY_PRESET_SCOPES[preset]) {
        matched.add(scope);
      }
    }
  };

  addPresetIfMatched(oauth.adminGroups, 'full');
  addPresetIfMatched(oauth.agentGroups, 'agent');
  addPresetIfMatched(oauth.readOnlyGroups, 'read_only');

  if (anyGroupMatched) {
    return Array.from(matched);
  }
  return oauth.defaultScopes.length > 0
    ? [...oauth.defaultScopes]
    : [...MCP_KEY_PRESET_SCOPES.read_only];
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
  const oauth = deps.oauth?.enabled ? deps.oauth : undefined;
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

  // RFC 9728 Protected Resource Metadata discovery routes (public paths).
  const serveProtectedResourceMetadata = async (request: FastifyRequest, reply: FastifyReply) => {
    if (!oauth) {
      return reply.code(404).send({
        error: 'not_found',
        message: 'MCP OAuth is not enabled.',
      });
    }
    const resource = oauth.resourceUrl ?? `${deriveRequestOrigin(request)}${MCP_ENDPOINT_PATH}`;
    reply.header('Cache-Control', 'public, max-age=300');
    return reply.code(200).send({
      resource,
      authorization_servers: [oauth.issuer],
      scopes_supported: [...MCP_KEY_SCOPES],
      bearer_methods_supported: ['header'],
    });
  };
  app.get(MCP_PROTECTED_RESOURCE_METADATA_PATH, serveProtectedResourceMetadata);
  app.get(MCP_PROTECTED_RESOURCE_MCP_PATH, serveProtectedResourceMetadata);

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
            return forbidden(reply, 'Forbidden origin');
          }
        }

        // 2. Pre-auth IP rate limit & failed-auth lockout (before touching Postgres / JWKS).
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

        // 3. Extract and validate credential format.
        const authHeader =
          typeof request.headers.authorization === 'string'
            ? request.headers.authorization
            : undefined;
        const headerKey =
          typeof request.headers['x-api-key'] === 'string' ? request.headers['x-api-key'].trim() : '';
        const hasAuthHeader = Boolean(authHeader || headerKey);
        const bearerToken = extractBearerToken(authHeader);
        const rawKey = (bearerToken ?? headerKey).trim();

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
          return unauthorized(request, reply, message, oauth);
        };

        if (!rawKey) {
          return failAuth(
            'missing_key',
            oauth
              ? 'Authentication required: provide a Bearer OAuth token or AgentMesh MCP key (amm_...).'
              : 'Authentication required: provide an AgentMesh MCP key (amm_...) via "Authorization: Bearer <key>" or the "X-Api-Key" header.',
          );
        }

        // Strict surface isolation: never accept `am_` inference keys or `amr_` runner tokens.
        if (rawKey.startsWith(API_KEY_PREFIX) || rawKey.startsWith(RUNNER_TOKEN_PREFIX)) {
          return failAuth(
            'wrong_prefix',
            'Invalid credentials: inference keys and runner tokens are not accepted on /mcp.',
          );
        }

        let resolvedKey: McpKeyDto;
        let recordDbUsage = false;

        if (rawKey.startsWith(MCP_KEY_PREFIX)) {
          const key = await deps.mcpKeyStore.verifyKey(rawKey);
          if (!key) {
            return failAuth('invalid_key', 'Invalid, disabled, revoked, or expired MCP key.');
          }
          resolvedKey = key;
          recordDbUsage = true;
        } else if (oauth && bearerToken) {
          const result = await oauth.verifier.verify(bearerToken);
          if (!result.ok) {
            if (result.reason === 'forbidden') {
              request.log.warn(
                {
                  event: 'mcp_oauth_forbidden',
                  ip: request.ip,
                  reason: result.message,
                },
                'mcp_oauth_forbidden',
              );
              return forbidden(reply, result.message);
            }
            return failAuth('invalid_oauth_token', result.message);
          }
          const scopes = resolveOAuthScopes(result.user.claims, oauth);
          const nowIso = new Date().toISOString();
          const displayName = result.user.email ?? result.user.name ?? result.user.subject;
          resolvedKey = {
            id: `oauth:${result.user.subject}`,
            name: `oauth:${displayName}`,
            keyPrefix: 'oauth',
            enabled: true,
            scopes,
            allowedProjectIds: null,
            expiresAt: null,
            lastUsedAt: nowIso,
            revokedAt: null,
            createdAt: nowIso,
            updatedAt: nowIso,
          };
        } else {
          return failAuth(
            'wrong_prefix',
            oauth
              ? 'Invalid credentials: provide a Bearer OAuth token or AgentMesh MCP key (amm_...).'
              : 'Invalid credentials: the /mcp endpoint accepts AgentMesh MCP keys (amm_...) only.',
          );
        }

        // 4. Post-auth per-key / per-user rate limit.
        const keyResult = keyLimiter.consume(resolvedKey.id);
        if (!keyResult.allowed) {
          return tooManyRequests(reply, keyResult.resetAfterSec, 'MCP key rate limit exceeded');
        }

        if (recordDbUsage) {
          void deps.mcpKeyStore.recordUsage(resolvedKey.id).catch(() => {
            // best-effort telemetry; never fail the request over it
          });
        }
        request.mcpKey = resolvedKey;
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
