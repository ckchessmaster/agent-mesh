import { createHash, timingSafeEqual } from 'node:crypto';
import { API_KEY_PREFIX } from '@agentmesh/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import type { JWTPayload, JWTVerifyGetKey } from 'jose';
import type { ApiKeyStore } from './api-key-store.js';
import { RateLimiter } from './rate-limiter.js';

export type AuthMethod = 'static_api_key' | 'oidc_jwt' | 'dev_bypass' | 'api_key';

/** Scoping metadata attached to requests authenticated with an `am_...` API key. */
export interface AuthenticatedApiKeyScope {
  id: string;
  name: string;
  /** `null` = unrestricted; otherwise only these provider account ids may serve `/v1/*` requests. */
  allowedProviderIds: string[] | null;
  /** `null` = unrestricted; otherwise only these raw model ids may be requested via `/v1/*`. */
  allowedModels: string[] | null;
}

export interface AuthenticatedUser {
  subject: string;
  authMethod: AuthMethod;
  email?: string;
  name?: string;
  scopes?: string[];
  claims?: Record<string, unknown>;
  /** Present only for `authMethod: 'api_key'` (external OpenAI-compatible keys). */
  apiKey?: AuthenticatedApiKeyScope;
}

export interface PublicAuthConfig {
  authEnabled: boolean;
  oidcEnabled: boolean;
  oidcAuthority: string | null;
  oidcClientId: string | null;
  staticApiKeyEnabled: boolean;
  devBypass: boolean;
}

export interface AuthConfigInput {
  staticApiKey?: string;
  oidcIssuer?: string;
  oidcAudience?: string;
  oidcClientId?: string;
  oidcJwksUri?: string;
  oidcAllowedGroups?: string[];
  oidcAllowedEmails?: string[];
}

export interface CreateAuthVerifierOptions {
  /** Optional custom JWKS resolver (useful for unit tests or custom key sets). */
  jwks?: JWTVerifyGetKey;
  /** Optional custom fetch implementation for OIDC discovery. */
  fetchFn?: typeof fetch;
  /** Routes that bypass standard API auth (defaults to health/ready/auth-config/runner-ws). */
  publicPathPrefixes?: string[];
  /** Custom matcher for routes allowed to authenticate via `?token=` (defaults to SSE session stream and CLI login WS). */
  allowQueryToken?: (pathname: string) => boolean;
  /**
   * Optional external API key store (`am_...` keys). When set, keys authenticate
   * requests to the OpenAI-compatible `/v1/*` surface via `Authorization: Bearer`
   * or `X-Api-Key`; they are never accepted on other routes.
   */
  apiKeyStore?: Pick<ApiKeyStore, 'verifyKey' | 'recordUsage'>;
}

export interface AuthVerifier {
  readonly isAuthEnabled: boolean;
  readonly isDevBypass: boolean;
  verifyToken(token: string): Promise<AuthenticatedUser | null>;
  verifyRequest(request: FastifyRequest): Promise<AuthenticatedUser | null>;
  /**
   * Verifies a token strictly as an OIDC JWT (cached JWKS + issuer/audience/
   * allowlist rules). Never consults the static API key or the external
   * `am_...` API key store, so a structurally valid OIDC JWT can safely bypass
   * a locked-out IP's failed-auth bucket without weakening brute-force
   * protection. Optional (absent when OIDC is not configured).
   */
  verifyOidcToken?(token: string): Promise<AuthenticatedUser | null>;
  isPublicPath(pathname: string): boolean;
  getPublicAuthConfig(): PublicAuthConfig;
}

declare module 'fastify' {
  interface FastifyRequest {
    user?: AuthenticatedUser;
  }
}

export const DEFAULT_PUBLIC_PATHS = [
  '/healthz',
  '/readyz',
  '/health',
  '/api/auth/config',
  '/ws/runner',
];

/** True for the OpenAI-compatible external API surface (`/v1`, `/v1/...`). */
export function isOpenAiApiPath(pathname: string): boolean {
  return pathname === '/v1' || pathname.startsWith('/v1/');
}

const SSE_STREAM_PATH_REGEX = /^\/api\/sessions\/[^/]+\/stream$/;
const BENCHMARK_STREAM_PATH_REGEX = /^\/api\/benchmarks\/runs\/[^/]+\/stream$/;
const STRATA_STREAM_PATH = '/api/strata/stream';
const CLI_LOGIN_WS_PATH = '/ws/cli-login';
const NPX_SKILL_INSTALL_WS_PATH = '/ws/npx-skill-install';

/** Routes permitted to authenticate via `?token=` (SSE streams + CLI WS routes). */
export function allowsQueryTokenPath(pathname: string): boolean {
  return (
    SSE_STREAM_PATH_REGEX.test(pathname) ||
    BENCHMARK_STREAM_PATH_REGEX.test(pathname) ||
    pathname === STRATA_STREAM_PATH ||
    pathname === CLI_LOGIN_WS_PATH ||
    pathname === NPX_SKILL_INSTALL_WS_PATH
  );
}

/**
 * Constant-time string comparison via SHA-256 digest comparison so differing
 * string lengths do not throw or leak timing information.
 */
export function constantTimeEqual(a: string, b: string): boolean {
  const hashA = createHash('sha256').update(a, 'utf8').digest();
  const hashB = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(hashA, hashB);
}

export interface RunnerTokenConfig {
  id: string;
  token: string;
}

export interface RunnerAuthResult {
  authenticated: boolean;
  authMethod: 'none' | 'shared_secret' | 'runner_token';
  tokenId: string | null;
}

/**
 * Constant-time verification for Runner WebSocket shared secret authentication.
 */
export function verifyRunnerSecret(
  providedSecret: string | undefined,
  expectedSecret: string | undefined,
): boolean {
  if (!expectedSecret) {
    return true;
  }
  if (!providedSecret) {
    return false;
  }
  return constantTimeEqual(providedSecret, expectedSecret);
}

/**
 * Authenticates a runner WebSocket connection against configured `RUNNER_TOKENS`
 * and/or legacy `RUNNER_SHARED_SECRET`, returning safe token identity metadata.
 */
export function verifyRunnerAuth(
  providedSecret: string | undefined,
  options: {
    sharedSecret?: string;
    runnerTokens?: readonly RunnerTokenConfig[];
    requireAuth?: boolean;
  },
): RunnerAuthResult {
  const tokens = (options.runnerTokens ?? []).filter((t) => t.token.length > 0);
  const sharedSecret = options.sharedSecret;

  if (!sharedSecret && tokens.length === 0) {
    if (options.requireAuth) {
      return { authenticated: false, authMethod: 'none', tokenId: null };
    }
    return { authenticated: true, authMethod: 'none', tokenId: null };
  }
  if (!providedSecret) {
    return { authenticated: false, authMethod: 'none', tokenId: null };
  }

  for (const entry of tokens) {
    if (constantTimeEqual(providedSecret, entry.token)) {
      return { authenticated: true, authMethod: 'runner_token', tokenId: entry.id };
    }
  }

  if (sharedSecret && constantTimeEqual(providedSecret, sharedSecret)) {
    return { authenticated: true, authMethod: 'shared_secret', tokenId: null };
  }

  return { authenticated: false, authMethod: 'none', tokenId: null };
}

function getPathname(url: string): string {
  const qIdx = url.indexOf('?');
  return qIdx === -1 ? url : url.slice(0, qIdx);
}

function extractBearerToken(authHeader: string | undefined): string | null {
  if (!authHeader) return null;
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  return match?.[1]?.trim() || null;
}

/**
 * Structural pre-check for OIDC JWT bypass candidates: three non-empty
 * dot-separated base64url segments, and not an AgentMesh API key
 * (`am_...` static key or `amm_...` MCP key). Never proves cryptographic
 * validity — that is `verifyOidcToken`'s job — but stops obvious non-JWT
 * tokens from burning bypass CPU.
 */
export function looksLikeJwt(token: string): boolean {
  const trimmed = token.trim();
  if (!trimmed || trimmed.startsWith('am_') || trimmed.startsWith('amm_')) return false;
  const parts = trimmed.split('.');
  return parts.length === 3 && parts.every((part) => part.length > 0);
}

function extractQueryToken(request: FastifyRequest): string | null {
  const query = request.query as Record<string, unknown> | undefined;
  const raw = query?.['token'];
  if (typeof raw === 'string' && raw.trim().length > 0) {
    return raw.trim();
  }
  return null;
}

function extractScopes(payload: JWTPayload): string[] | undefined {
  if (typeof payload.scope === 'string') {
    return payload.scope.split(/\s+/).filter(Boolean);
  }
  if (Array.isArray(payload['scp'])) {
    return payload['scp'].filter((s): s is string => typeof s === 'string');
  }
  return undefined;
}

export function extractGroupAndRoleClaims(payload: Record<string, unknown> | undefined): string[] {
  if (!payload) return [];
  const seen = new Set<string>();
  for (const key of ['groups', 'roles'] as const) {
    const raw = payload[key];
    if (!Array.isArray(raw)) continue;
    for (const item of raw) {
      if (typeof item === 'string') {
        const trimmed = item.trim();
        if (trimmed) seen.add(trimmed);
      }
    }
  }
  return Array.from(seen);
}

export interface OidcTokenVerifierConfig {
  issuer: string;
  audience?: string;
  jwksUri?: string;
  allowedGroups?: string[];
  allowedEmails?: string[];
  /** When true, email allowlist checks also require `email_verified === true`. */
  requireEmailVerified?: boolean;
}

export interface CreateOidcTokenVerifierOptions {
  /** Optional custom JWKS resolver (useful for unit tests or custom key sets). */
  jwks?: JWTVerifyGetKey;
  /** Optional custom fetch implementation for OIDC discovery. */
  fetchFn?: typeof fetch;
}

export type OidcTokenVerificationResult =
  | { ok: true; user: AuthenticatedUser }
  | { ok: false; reason: 'invalid' | 'forbidden'; message: string };

export interface OidcTokenVerifier {
  verify(token: string): Promise<OidcTokenVerificationResult>;
}

/**
 * Creates a standalone OIDC JWT verifier with its own JWKS cache, issuer,
 * audience, and allowlist rules. Used both by the Web UI verifier and by the
 * dedicated `/mcp` OAuth verifier so their trust roots never mingle.
 */
export function createOidcTokenVerifier(
  config: OidcTokenVerifierConfig,
  options: CreateOidcTokenVerifierOptions = {},
): OidcTokenVerifier {
  const issuer = config.issuer;
  const audience = config.audience;
  const jwksUri = config.jwksUri;
  const allowedGroups = config.allowedGroups;
  const allowedEmails = config.allowedEmails?.map((e) => e.toLowerCase());
  const requireEmailVerified = config.requireEmailVerified ?? false;
  const fetchFn = options.fetchFn ?? fetch;

  let jwksPromise: Promise<JWTVerifyGetKey> | null = options.jwks
    ? Promise.resolve(options.jwks)
    : null;

  const getJwks = async (): Promise<JWTVerifyGetKey> => {
    if (!jwksPromise) {
      jwksPromise = resolveOidcJwks(issuer, jwksUri, fetchFn).catch((err) => {
        jwksPromise = null;
        throw err;
      });
    }
    return jwksPromise;
  };

  const verify = async (token: string): Promise<OidcTokenVerificationResult> => {
    let payload: JWTPayload;
    try {
      const jwks = await getJwks();
      const verifyOptions: Parameters<typeof jwtVerify>[2] = {
        issuer,
        ...(audience ? { audience } : {}),
      };
      ({ payload } = await jwtVerify(token, jwks, verifyOptions));
    } catch {
      return { ok: false, reason: 'invalid', message: 'Invalid or expired OAuth token.' };
    }

    if (allowedEmails && allowedEmails.length > 0) {
      const email =
        typeof payload['email'] === 'string' ? payload['email'].toLowerCase() : null;
      if (requireEmailVerified && payload['email_verified'] !== true) {
        return {
          ok: false,
          reason: 'forbidden',
          message: 'Authenticated email address must be verified.',
        };
      }
      if (!email || !allowedEmails.includes(email)) {
        return {
          ok: false,
          reason: 'forbidden',
          message: 'Authenticated user is not allowed to access this resource.',
        };
      }
    }

    if (allowedGroups && allowedGroups.length > 0) {
      const groups = extractGroupAndRoleClaims(payload as Record<string, unknown>);
      if (!groups.some((g) => allowedGroups.includes(g))) {
        return {
          ok: false,
          reason: 'forbidden',
          message: 'Authenticated user is not in an allowed group.',
        };
      }
    }

    const subject = typeof payload.sub === 'string' && payload.sub.length > 0 ? payload.sub : 'oidc-user';
    return {
      ok: true,
      user: {
        subject,
        authMethod: 'oidc_jwt',
        email: typeof payload['email'] === 'string' ? payload['email'] : undefined,
        name:
          typeof payload['name'] === 'string'
            ? payload['name']
            : typeof payload['preferred_username'] === 'string'
              ? payload['preferred_username']
              : undefined,
        scopes: extractScopes(payload),
        claims: payload as Record<string, unknown>,
      },
    };
  };

  return { verify };
}

async function resolveOidcJwks(
  issuer: string,
  explicitJwksUri: string | undefined,
  fetchFn: typeof fetch,
): Promise<JWTVerifyGetKey> {
  if (explicitJwksUri) {
    return createRemoteJWKSet(new URL(explicitJwksUri));
  }

  const normalizedIssuer = issuer.replace(/\/+$/, '');
  const discoveryUrl = `${normalizedIssuer}/.well-known/openid-configuration`;

  try {
    const response = await fetchFn(discoveryUrl, {
      headers: { accept: 'application/json' },
    });
    if (response.ok) {
      const metadata = (await response.json()) as { jwks_uri?: unknown };
      if (typeof metadata.jwks_uri === 'string' && metadata.jwks_uri.length > 0) {
        return createRemoteJWKSet(new URL(metadata.jwks_uri));
      }
    }
  } catch {
    // Fall through to Authentik/standard convention
  }

  return createRemoteJWKSet(new URL(`${normalizedIssuer}/jwks/`));
}

export function createAuthVerifier(
  config: AuthConfigInput,
  options: CreateAuthVerifierOptions = {},
): AuthVerifier {
  const staticApiKey = config.staticApiKey;
  const oidcIssuer = config.oidcIssuer;
  const oidcAudience = config.oidcAudience ?? config.oidcClientId;
  const oidcClientId = config.oidcClientId;
  const oidcJwksUri = config.oidcJwksUri;
  const oidcAllowedGroups = config.oidcAllowedGroups;
  const oidcAllowedEmails = config.oidcAllowedEmails?.map((e) => e.toLowerCase());

  const isAuthEnabled = Boolean(staticApiKey || oidcIssuer);
  const isDevBypass = !isAuthEnabled;
  const publicPaths = options.publicPathPrefixes ?? DEFAULT_PUBLIC_PATHS;
  const allowQueryToken = options.allowQueryToken ?? allowsQueryTokenPath;
  const fetchFn = options.fetchFn ?? fetch;

  const oidcVerifier = oidcIssuer
    ? createOidcTokenVerifier(
        {
          issuer: oidcIssuer,
          audience: oidcAudience,
          jwksUri: oidcJwksUri,
          allowedGroups: oidcAllowedGroups,
          allowedEmails: oidcAllowedEmails,
          requireEmailVerified: false,
        },
        {
          jwks: options.jwks,
          fetchFn,
        },
      )
    : null;

  const verifyStaticKey = (candidate: string): AuthenticatedUser | null => {
    if (!staticApiKey) return null;
    if (!constantTimeEqual(candidate, staticApiKey)) return null;
    return {
      subject: 'static-api-key',
      authMethod: 'static_api_key',
      name: 'API Key Client',
    };
  };

  /**
   * Verifies an external `am_...` API key. Only ever attempted for
   * OpenAI-compatible `/v1/*` requests (see {@link isOpenAiApiPath}); returns
   * `null` for non-`am_` candidates, unknown/disabled/revoked keys, or when
   * no store is configured. Records `lastUsedAt` fire-and-forget on success.
   */
  const verifyApiKey = async (candidate: string): Promise<AuthenticatedUser | null> => {
    const apiKeyStore = options.apiKeyStore;
    if (!apiKeyStore) return null;
    const trimmed = candidate.trim();
    if (!trimmed.startsWith(API_KEY_PREFIX)) return null;
    const apiKey = await apiKeyStore.verifyKey(trimmed);
    if (!apiKey) return null;
    void apiKeyStore.recordUsage(apiKey.id).catch(() => {
      // best-effort telemetry; never fail the request over it
    });
    return {
      subject: `api-key:${apiKey.id}`,
      authMethod: 'api_key',
      name: apiKey.name,
      apiKey: {
        id: apiKey.id,
        name: apiKey.name,
        allowedProviderIds: apiKey.allowedProviderIds ? [...apiKey.allowedProviderIds] : null,
        allowedModels: apiKey.allowedModels ? [...apiKey.allowedModels] : null,
      },
    };
  };

  const verifyOidcJwt = async (token: string): Promise<AuthenticatedUser | null> => {
    if (!oidcVerifier) return null;
    const result = await oidcVerifier.verify(token);
    return result.ok ? result.user : null;
  };

  const verifyToken = async (token: string): Promise<AuthenticatedUser | null> => {
    const trimmed = token.trim();
    if (!trimmed) return null;

    const apiKeyUser = verifyStaticKey(trimmed);
    if (apiKeyUser) return apiKeyUser;

    return verifyOidcJwt(trimmed);
  };

  const isPublicPath = (pathname: string): boolean => {
    return publicPaths.some(
      (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
    );
  };

  const verifyRequest = async (request: FastifyRequest): Promise<AuthenticatedUser | null> => {
    if (isDevBypass) {
      return {
        subject: 'dev-local',
        authMethod: 'dev_bypass',
        name: 'Local Developer',
      };
    }

    const pathname = getPathname(request.url);
    // External `am_...` API keys authenticate the OpenAI-compatible surface
    // only; they are never accepted on admin/control-plane routes.
    const isOpenAiPath = isOpenAiApiPath(pathname);

    // 1. Check X-Api-Key header (external API key on /v1/*, then static API key)
    const apiKeyHeader = request.headers['x-api-key'];
    if (typeof apiKeyHeader === 'string' && apiKeyHeader.trim().length > 0) {
      const trimmedHeader = apiKeyHeader.trim();
      if (isOpenAiPath) {
        const apiKeyUser = await verifyApiKey(trimmedHeader);
        if (apiKeyUser) return apiKeyUser;
      }
      return verifyStaticKey(trimmedHeader);
    }

    // 2. Check Authorization: Bearer <token> (external API key on /v1/*,
    //    then static API key OR OIDC JWT)
    const authHeader = request.headers.authorization;
    const bearer = extractBearerToken(
      typeof authHeader === 'string' ? authHeader : undefined,
    );
    if (bearer) {
      if (isOpenAiPath) {
        const apiKeyUser = await verifyApiKey(bearer);
        if (apiKeyUser) return apiKeyUser;
      }
      return verifyToken(bearer);
    }

    // 3. Query token fallback ONLY on permitted SSE stream and WebSocket endpoints
    if (allowQueryToken(pathname)) {
      const queryToken = extractQueryToken(request);
      if (queryToken) {
        return verifyToken(queryToken);
      }
    }

    return null;
  };

  const getPublicAuthConfig = (): PublicAuthConfig => ({
    authEnabled: isAuthEnabled,
    oidcEnabled: Boolean(oidcIssuer),
    oidcAuthority: oidcIssuer ?? null,
    oidcClientId: oidcClientId ?? null,
    staticApiKeyEnabled: Boolean(staticApiKey),
    devBypass: isDevBypass,
  });

  return {
    isAuthEnabled,
    isDevBypass,
    verifyToken,
    verifyRequest,
    // OIDC-only verification for the locked-out-IP JWT bypass path; never
    // consults static API keys or the external `am_...` key store.
    verifyOidcToken: oidcIssuer ? verifyOidcJwt : undefined,
    isPublicPath,
    getPublicAuthConfig,
  };
}

export interface RegisterAuthHookOptions {
  /** Optional IP failed-auth limiter applied before touching `apiKeyStore` / Postgres. */
  authFailLimiter?: Pick<import('./rate-limiter.js').RateLimiter, 'check' | 'consume'>;
  /**
   * Secondary limiter for OIDC-JWT bypass attempts during an active lockout:
   * at most this many *failed* bypass verifications per IP per window, so
   * forged 3-segment JWTs cannot turn the bypass into a CPU DoS. Defaults to
   * 5 failed bypass checks per IP per 10 s.
   */
  jwtBypassFailLimiter?: Pick<import('./rate-limiter.js').RateLimiter, 'check' | 'consume'>;
}

export function registerAuthHook(
  app: FastifyInstance,
  verifier: AuthVerifier,
  options: RegisterAuthHookOptions = {},
): void {
  if (verifier.isDevBypass) {
    app.log.warn(
      'Authentication dev bypass is ACTIVE (neither OIDC_ISSUER nor STATIC_API_KEY is configured). Do NOT expose this server to untrusted networks.',
    );
  }

  const authFailLimiter = options.authFailLimiter;
  const jwtBypassFailLimiter =
    options.jwtBypassFailLimiter ??
    new RateLimiter({ windowMs: 10_000, max: 5 });

  app.addHook('onRequest', async (request: FastifyRequest, reply: FastifyReply) => {
    if (request.method === 'OPTIONS') {
      return;
    }

    const pathname = getPathname(request.url);
    if (verifier.isPublicPath(pathname)) {
      return;
    }

    if (authFailLimiter) {
      const check = authFailLimiter.check(request.ip);
      if (!check.allowed) {
        reply.header('Retry-After', String(check.resetAfterSec));
        // Valid OIDC JWTs may bypass a locked-out IP bucket (never on /v1/*,
        // which stays strictly fail-closed). The bypass never resets the IP
        // failure bucket; repeated forged JWTs trip `jwtBypassFailLimiter`.
        if (!isOpenAiApiPath(pathname) && verifier.verifyOidcToken) {
          const authHeader = request.headers.authorization;
          const bearer = extractBearerToken(
            typeof authHeader === 'string' ? authHeader : undefined,
          );
          const candidate =
            bearer ??
            (allowsQueryTokenPath(pathname) ? extractQueryToken(request) : null);
          if (candidate && looksLikeJwt(candidate) && jwtBypassFailLimiter.check(request.ip).allowed) {
            const bypassedUser = await verifier.verifyOidcToken(candidate);
            if (bypassedUser) {
              request.user = bypassedUser;
              return;
            }
            jwtBypassFailLimiter.consume(request.ip);
          }
        }
        if (isOpenAiApiPath(pathname)) {
          return reply.code(429).send({
            error: {
              message: 'Too many failed authentication attempts. Please try again later.',
              type: 'rate_limit_error',
              code: 'rate_limit_exceeded',
            },
          });
        }
        return reply.code(429).send({
          error: 'too_many_requests',
          message: 'Too many failed authentication attempts. Please try again later.',
        });
      }
    }

    const user = await verifier.verifyRequest(request);
    if (!user) {
      authFailLimiter?.consume(request.ip);
      // OpenAI-compatible clients expect the `{"error": {...}}` envelope.
      if (isOpenAiApiPath(pathname)) {
        return reply.code(401).send({
          error: {
            message:
              'Invalid authentication credentials. Provide an AgentMesh API key (am_...) via "Authorization: Bearer <key>" or the "X-Api-Key" header.',
            type: 'invalid_request_error',
            code: 'invalid_api_key',
          },
        });
      }
      return reply.code(401).send({
        error: 'unauthorized',
        message: 'Valid authentication credentials are required.',
      });
    }

    request.user = user;
  });
}
