import {
  API_KEY_PREFIX,
  MCP_KEY_PREFIX,
  type McpKeyScope,
} from '@agentmesh/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { decodeJwt } from 'jose';
import {
  handleMcpPayload,
  type McpPolicyConfig,
  type McpToolDeps,
} from '../mcp/mcp-http-server.js';
import {
  createOidcTokenVerifier,
  extractGroupAndRoleClaims,
  type CreateOidcTokenVerifierOptions,
  type OidcTokenVerifier,
} from '../security/auth.js';
import type { McpKeyDto, McpKeyStore } from '../security/mcp-key-store.js';
import type {
  McpOAuthClientDto,
  McpOAuthClientStore,
  WebUiOidcGuard,
} from '../security/mcp-oauth-client-store.js';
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
  /** DB-backed store of managed Authentik OAuth 2.1 MCP clients. */
  clientStore: McpOAuthClientStore;
  /** Optional Authentik base URL advertised when configured but no clients exist yet. */
  authentikBaseUrl?: string;
  /** Canonical public MCP resource URL (e.g. https://mcp.chriskingdon.com/mcp). */
  publicResourceUrl?: string;
  /** Guards against ever accepting tokens issued for the Web UI OIDC provider. */
  webUiGuard?: WebUiOidcGuard;
  /** Optional server-level email allowlist inherited from `OIDC_ALLOWED_EMAILS`. */
  allowedEmails?: string[];
  /** Optional server-level group allowlist inherited from `OIDC_ALLOWED_GROUPS` when a client omits per-client `allowedGroups`. */
  allowedGroups?: string[];
  /** Optional override options passed to `createOidcTokenVerifier` (e.g. test JWKS). */
  verifierOptions?: CreateOidcTokenVerifierOptions;
}

export interface McpEndpointRoutesDeps extends McpToolDeps {
  mcpKeyStore: McpKeyStore;
  security?: McpEndpointSecurityOptions;
  oauth?: McpOAuthEndpointConfig;
  /**
   * Optional getter for live gateway tuning from the system settings store.
   * When provided, rate-limit maxima and batch size are re-applied on every
   * request so changes take effect without a restart.
   */
  getDynamicSecurity?: () => {
    maxBatchSize?: number;
    rateLimitMax?: number;
    ipRateLimitMax?: number;
    authFailRateLimitMax?: number;
  };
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

function normalizeIssuer(url: string): string {
  return url.trim().replace(/\/+$/, '').toLowerCase();
}

function isWebUiToken(iss: string, aud: string, guard?: WebUiOidcGuard): boolean {
  if (!guard?.issuer) return false;
  if (normalizeIssuer(iss) !== normalizeIssuer(guard.issuer)) return false;
  if (!guard.audience) return true;
  return aud === guard.audience;
}

function extractJwtIssAud(token: string): { iss: string; audiences: string[] } | null {
  try {
    const payload = decodeJwt(token);
    if (typeof payload.iss !== 'string' || !payload.iss.trim()) return null;
    const rawAud = payload.aud;
    const audiences =
      typeof rawAud === 'string'
        ? [rawAud]
        : Array.isArray(rawAud)
          ? rawAud.filter((a): a is string => typeof a === 'string')
          : [];
    if (audiences.length === 0) return null;
    return { iss: payload.iss, audiences };
  } catch {
    return null;
  }
}

function deriveResourceMetadataOrigin(
  request: FastifyRequest,
  oauth: McpOAuthEndpointConfig,
): string {
  if (oauth.publicResourceUrl) {
    return new URL(oauth.publicResourceUrl).origin;
  }
  return deriveRequestOrigin(request);
}

function buildWwwAuthenticate(
  request: FastifyRequest,
  oauth: McpOAuthEndpointConfig | undefined,
  oauthActive: boolean,
): string {
  if (oauth && oauthActive) {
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
  oauth: McpOAuthEndpointConfig | undefined,
  oauthActive: boolean,
) {
  reply.header('WWW-Authenticate', buildWwwAuthenticate(request, oauth, oauthActive));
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

function resolveClientEffectiveScopes(
  claims: Record<string, unknown> | undefined,
  client: McpOAuthClientDto,
): McpKeyScope[] {
  const overrides = client.groupScopeOverrides;
  if (!overrides || Object.keys(overrides).length === 0) {
    return [...client.scopes];
  }
  const ceiling = new Set(client.scopes);
  const memberships = new Set(extractGroupAndRoleClaims(claims));
  const matched = new Set<McpKeyScope>();
  let anyMatched = false;

  for (const [group, scopes] of Object.entries(overrides)) {
    if (!memberships.has(group)) continue;
    anyMatched = true;
    for (const scope of scopes) {
      if (ceiling.has(scope)) {
        matched.add(scope);
      }
    }
  }
  if (!anyMatched) {
    return [...client.scopes];
  }
  return Array.from(matched);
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
  const oauth = deps.oauth;
  const verifierCache = new Map<string, OidcTokenVerifier>();

  const getVerifierForClient = (client: McpOAuthClientDto): OidcTokenVerifier => {
    const cacheKey = `${normalizeIssuer(client.issuer)}|${client.clientId}`;
    let cached = verifierCache.get(cacheKey);
    if (!cached) {
      cached = createOidcTokenVerifier(
        {
          issuer: client.issuer,
          audience: client.clientId,
          allowedEmails: oauth?.allowedEmails,
          requireEmailVerified: true,
        },
        oauth?.verifierOptions,
      );
      verifierCache.set(cacheKey, cached);
    }
    return cached;
  };

  const getActiveAuthorizationServers = async (): Promise<string[]> => {
    if (!oauth) return [];
    const active = await oauth.clientStore.listActive();
    const issuers = Array.from(new Set(active.map((c) => c.issuer)));
    if (issuers.length > 0) return issuers;
    if (oauth.authentikBaseUrl) return [oauth.authentikBaseUrl];
    return [];
  };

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

  // Live gateway tuning from the system settings store (no restart required).
  const getDynamicSecurity = deps.getDynamicSecurity;
  const syncDynamicSecurity = (): void => {
    if (!getDynamicSecurity) return;
    let dynamic: ReturnType<NonNullable<typeof getDynamicSecurity>>;
    try {
      dynamic = getDynamicSecurity();
    } catch {
      return;
    }
    if (typeof dynamic.ipRateLimitMax === 'number') ipLimiter.setMax(dynamic.ipRateLimitMax);
    if (typeof dynamic.authFailRateLimitMax === 'number')
      authFailLimiter.setMax(dynamic.authFailRateLimitMax);
    if (typeof dynamic.rateLimitMax === 'number') keyLimiter.setMax(dynamic.rateLimitMax);
    if (typeof dynamic.maxBatchSize === 'number') policy.maxBatchSize = dynamic.maxBatchSize;
  };

  // RFC 9728 Protected Resource Metadata discovery routes (public paths).
  const serveProtectedResourceMetadata = async (request: FastifyRequest, reply: FastifyReply) => {
    if (!oauth) {
      return reply.code(404).send({
        error: 'not_found',
        message: 'MCP OAuth is not enabled.',
      });
    }
    const authorizationServers = await getActiveAuthorizationServers();
    if (authorizationServers.length === 0) {
      return reply.code(404).send({
        error: 'not_found',
        message: 'No active MCP OAuth clients or Authentik provider configured.',
      });
    }
    const resource = oauth.publicResourceUrl ?? `${deriveRequestOrigin(request)}${MCP_ENDPOINT_PATH}`;
    reply.header('Cache-Control', 'public, max-age=300');
    return reply.code(200).send({
      resource,
      authorization_servers: authorizationServers,
      // Advertise standard OIDC scopes that Authentik accepts, including
      // `offline_access` so Authentik issues a refresh_token for persistent
      // account linking (e.g. Gemini Connected Apps). AgentMesh enforces
      // granular MCP tool scopes server-side from the DB client and group claims.
      scopes_supported: ['openid', 'profile', 'email', 'offline_access'],
      bearer_methods_supported: ['header'],
    });
  };
  app.get(MCP_PROTECTED_RESOURCE_METADATA_PATH, serveProtectedResourceMetadata);
  app.get(MCP_PROTECTED_RESOURCE_MCP_PATH, serveProtectedResourceMetadata);

  void app.register(
    async (mcpApp) => {
      mcpApp.addHook('onRequest', async (request: FastifyRequest, reply: FastifyReply) => {
        // 0. Re-apply live gateway tuning (rate-limit maxima, batch size) from
        //    the system settings store before enforcing anything.
        syncDynamicSecurity();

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

        const oauthActive = oauth
          ? (await getActiveAuthorizationServers()).length > 0
          : false;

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
          return unauthorized(request, reply, message, oauth, oauthActive);
        };

        if (!rawKey) {
          return failAuth(
            'missing_key',
            oauthActive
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
        let oauthClientIdToRecord: string | null = null;

        if (rawKey.startsWith(MCP_KEY_PREFIX)) {
          const key = await deps.mcpKeyStore.verifyKey(rawKey);
          if (!key) {
            return failAuth('invalid_key', 'Invalid, disabled, revoked, or expired MCP key.');
          }
          resolvedKey = key;
          recordDbUsage = true;
        } else if (oauth && bearerToken) {
          const claimsHint = extractJwtIssAud(bearerToken);
          if (!claimsHint) {
            return failAuth('invalid_oauth_token', 'Invalid or malformed OAuth token.');
          }
          let matchedClient: McpOAuthClientDto | null = null;
          for (const aud of claimsHint.audiences) {
            if (isWebUiToken(claimsHint.iss, aud, oauth.webUiGuard)) {
              return failAuth(
                'wrong_audience',
                'Web UI OAuth tokens are not accepted on /mcp.',
              );
            }
            matchedClient = await oauth.clientStore.findActiveByIssuerAndAudience(
              claimsHint.iss,
              aud,
            );
            if (matchedClient) break;
          }
          if (!matchedClient) {
            return failAuth(
              'unknown_oauth_client',
              'OAuth token does not match any active MCP OAuth client.',
            );
          }

          const verifier = getVerifierForClient(matchedClient);
          const result = await verifier.verify(bearerToken);
          if (!result.ok) {
            if (result.reason === 'forbidden') {
              request.log.warn(
                {
                  event: 'mcp_oauth_forbidden',
                  ip: request.ip,
                  clientId: matchedClient.id,
                  reason: result.message,
                },
                'mcp_oauth_forbidden',
              );
              return forbidden(reply, result.message);
            }
            return failAuth('invalid_oauth_token', result.message);
          }

          const effectiveAllowedGroups =
            matchedClient.allowedGroups && matchedClient.allowedGroups.length > 0
              ? matchedClient.allowedGroups
              : oauth.allowedGroups;
          if (effectiveAllowedGroups && effectiveAllowedGroups.length > 0) {
            const memberships = extractGroupAndRoleClaims(result.user.claims);
            if (!memberships.some((g) => effectiveAllowedGroups.includes(g))) {
              const reason = 'Authenticated user is not in an allowed group.';
              request.log.warn(
                {
                  event: 'mcp_oauth_forbidden',
                  ip: request.ip,
                  clientId: matchedClient.id,
                  reason,
                },
                'mcp_oauth_forbidden',
              );
              return forbidden(reply, reason);
            }
          }

          const scopes = resolveClientEffectiveScopes(result.user.claims, matchedClient);
          if (scopes.length === 0) {
            return forbidden(reply, 'Authenticated user has no effective MCP scopes for this client.');
          }
          const nowIso = new Date().toISOString();
          const displayName = result.user.email ?? result.user.name ?? result.user.subject;
          resolvedKey = {
            id: `oauth:${matchedClient.id}:${result.user.subject}`,
            name: `oauth:${matchedClient.slug}:${displayName}`,
            keyPrefix: 'oauth',
            enabled: true,
            scopes,
            allowedProjectIds: matchedClient.allowedProjectIds,
            allowedDelegatedServerIds: matchedClient.allowedDelegatedServerIds ?? [],
            delegatedToolAllowlist: matchedClient.delegatedToolAllowlist ?? null,
            expiresAt: matchedClient.expiresAt,
            lastUsedAt: nowIso,
            revokedAt: null,
            createdAt: nowIso,
            updatedAt: nowIso,
          };
          oauthClientIdToRecord = matchedClient.id;
        } else {
          return failAuth(
            'wrong_prefix',
            oauthActive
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
        if (oauthClientIdToRecord && oauth) {
          void oauth.clientStore.recordUsage(oauthClientIdToRecord).catch(() => {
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
