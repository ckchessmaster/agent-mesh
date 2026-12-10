import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import type { JWTPayload, JWTVerifyGetKey } from 'jose';

export type AuthMethod = 'static_api_key' | 'oidc_jwt' | 'dev_bypass';

export interface AuthenticatedUser {
  subject: string;
  authMethod: AuthMethod;
  email?: string;
  name?: string;
  scopes?: string[];
  claims?: Record<string, unknown>;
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
}

export interface AuthVerifier {
  readonly isAuthEnabled: boolean;
  readonly isDevBypass: boolean;
  verifyToken(token: string): Promise<AuthenticatedUser | null>;
  verifyRequest(request: FastifyRequest): Promise<AuthenticatedUser | null>;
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

const SSE_STREAM_PATH_REGEX = /^\/api\/sessions\/[^/]+\/stream$/;
const STRATA_STREAM_PATH = '/api/strata/stream';
const CLI_LOGIN_WS_PATH = '/ws/cli-login';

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
  },
): RunnerAuthResult {
  const tokens = (options.runnerTokens ?? []).filter((t) => t.token.length > 0);
  const sharedSecret = options.sharedSecret;

  if (!sharedSecret && tokens.length === 0) {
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

  const isAuthEnabled = Boolean(staticApiKey || oidcIssuer);
  const isDevBypass = !isAuthEnabled;
  const publicPaths = options.publicPathPrefixes ?? DEFAULT_PUBLIC_PATHS;
  const allowQueryToken =
    options.allowQueryToken ??
    ((pathname: string) =>
      SSE_STREAM_PATH_REGEX.test(pathname) ||
      pathname === STRATA_STREAM_PATH ||
      pathname === CLI_LOGIN_WS_PATH);
  const fetchFn = options.fetchFn ?? fetch;

  let jwksPromise: Promise<JWTVerifyGetKey> | null = options.jwks
    ? Promise.resolve(options.jwks)
    : null;

  const getJwks = async (): Promise<JWTVerifyGetKey> => {
    if (!oidcIssuer) {
      throw new Error('OIDC is not configured');
    }
    if (!jwksPromise) {
      jwksPromise = resolveOidcJwks(oidcIssuer, oidcJwksUri, fetchFn).catch((err) => {
        jwksPromise = null;
        throw err;
      });
    }
    return jwksPromise;
  };

  const verifyStaticKey = (candidate: string): AuthenticatedUser | null => {
    if (!staticApiKey) return null;
    if (!constantTimeEqual(candidate, staticApiKey)) return null;
    return {
      subject: 'static-api-key',
      authMethod: 'static_api_key',
      name: 'API Key Client',
    };
  };

  const verifyOidcJwt = async (token: string): Promise<AuthenticatedUser | null> => {
    if (!oidcIssuer) return null;
    try {
      const jwks = await getJwks();
      const verifyOptions: Parameters<typeof jwtVerify>[2] = {
        issuer: oidcIssuer,
        ...(oidcAudience ? { audience: oidcAudience } : {}),
      };
      const { payload } = await jwtVerify(token, jwks, verifyOptions);
      const subject = typeof payload.sub === 'string' && payload.sub.length > 0 ? payload.sub : 'oidc-user';
      return {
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
      };
    } catch {
      return null;
    }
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

    // 1. Check X-Api-Key header (static API key only)
    const apiKeyHeader = request.headers['x-api-key'];
    if (typeof apiKeyHeader === 'string' && apiKeyHeader.trim().length > 0) {
      return verifyStaticKey(apiKeyHeader.trim());
    }

    // 2. Check Authorization: Bearer <token> (static API key OR OIDC JWT)
    const authHeader = request.headers.authorization;
    const bearer = extractBearerToken(
      typeof authHeader === 'string' ? authHeader : undefined,
    );
    if (bearer) {
      return verifyToken(bearer);
    }

    // 3. Query token fallback ONLY on permitted SSE stream and WebSocket endpoints
    const pathname = getPathname(request.url);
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
    isPublicPath,
    getPublicAuthConfig,
  };
}

export function registerAuthHook(app: FastifyInstance, verifier: AuthVerifier): void {
  if (verifier.isDevBypass) {
    app.log.warn(
      'Authentication dev bypass is ACTIVE (neither OIDC_ISSUER nor STATIC_API_KEY is configured). Do NOT expose this server to untrusted networks.',
    );
  }

  app.addHook('onRequest', async (request: FastifyRequest, reply: FastifyReply) => {
    if (request.method === 'OPTIONS') {
      return;
    }

    const pathname = getPathname(request.url);
    if (verifier.isPublicPath(pathname)) {
      return;
    }

    const user = await verifier.verifyRequest(request);
    if (!user) {
      return reply.code(401).send({
        error: 'unauthorized',
        message: 'Valid authentication credentials are required.',
      });
    }

    request.user = user;
  });
}
