import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import Fastify, { type FastifyInstance } from 'fastify';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  allowsQueryTokenPath,
  constantTimeEqual,
  createAuthVerifier,
  isOpenAiApiPath,
  looksLikeJwt,
  registerAuthHook,
  verifyRunnerAuth,
  verifyRunnerSecret,
} from './auth.js';
import { InMemoryApiKeyStore } from './api-key-store.js';
import { RateLimiter } from './rate-limiter.js';

async function buildProtectedTestApp(config: Parameters<typeof createAuthVerifier>[0]) {
  const app = Fastify({ logger: false });
  const verifier = createAuthVerifier(config);
  registerAuthHook(app, verifier);

  app.get('/healthz', async () => ({ status: 'ok' }));
  app.get('/api/auth/config', async () => verifier.getPublicAuthConfig());
  app.get('/api/repos', async (req) => ({ user: req.user }));
  app.get('/api/sessions/:id/stream', async (req) => ({ user: req.user }));
  app.get('/api/benchmarks/runs/:id/stream', async (req) => ({ user: req.user }));
  app.get('/ws/cli-login', async (req) => ({ user: req.user }));
  app.get('/ws/npx-skill-install', async (req) => ({ user: req.user }));

  return app;
}

describe('Authentication middleware (dual static API key + Authentik OIDC JWT)', () => {
  let jwksServer: ReturnType<typeof createServer>;
  let issuerUrl: string;
  let privateKey: Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];
  const keyId = 'test-rsa-key-1';

  beforeAll(async () => {
    const keypair = await generateKeyPair('RS256');
    privateKey = keypair.privateKey;
    const publicJwk = await exportJWK(keypair.publicKey);
    publicJwk.kid = keyId;
    publicJwk.alg = 'RS256';
    publicJwk.use = 'sig';

    jwksServer = createServer((req, res) => {
      if (req.url === '/.well-known/openid-configuration') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            issuer: issuerUrl,
            jwks_uri: `${issuerUrl}/jwks`,
          }),
        );
        return;
      }
      if (req.url === '/jwks') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ keys: [publicJwk] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => {
      jwksServer.listen(0, '127.0.0.1', () => resolve());
    });
    const address = jwksServer.address() as AddressInfo;
    issuerUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      jwksServer.close((err) => (err ? reject(err) : resolve()));
    });
  });

  it('authenticates valid static API key via Bearer and X-Api-Key headers', async () => {
    const app = await buildProtectedTestApp({ staticApiKey: 'super-secret-api-key-99' });

    const bearerRes = await app.inject({
      method: 'GET',
      url: '/api/repos',
      headers: { authorization: 'Bearer super-secret-api-key-99' },
    });
    expect(bearerRes.statusCode).toBe(200);
    expect(bearerRes.json().user).toMatchObject({
      subject: 'static-api-key',
      authMethod: 'static_api_key',
    });

    const apiKeyRes = await app.inject({
      method: 'GET',
      url: '/api/repos',
      headers: { 'x-api-key': 'super-secret-api-key-99' },
    });
    expect(apiKeyRes.statusCode).toBe(200);
    expect(apiKeyRes.json().user.authMethod).toBe('static_api_key');

    await app.close();
  });

  it('rejects missing or invalid credentials with 401 while keeping public endpoints open', async () => {
    const app = await buildProtectedTestApp({ staticApiKey: 'valid-key-123' });

    const healthRes = await app.inject({ method: 'GET', url: '/healthz' });
    expect(healthRes.statusCode).toBe(200);

    const authConfigRes = await app.inject({ method: 'GET', url: '/api/auth/config' });
    expect(authConfigRes.statusCode).toBe(200);
    expect(authConfigRes.json()).toMatchObject({
      authEnabled: true,
      staticApiKeyEnabled: true,
      devBypass: false,
    });

    const missingRes = await app.inject({ method: 'GET', url: '/api/repos' });
    expect(missingRes.statusCode).toBe(401);

    const wrongKeyRes = await app.inject({
      method: 'GET',
      url: '/api/repos',
      headers: { authorization: 'Bearer wrong-key' },
    });
    expect(wrongKeyRes.statusCode).toBe(401);

    const wrongApiKeyHeader = await app.inject({
      method: 'GET',
      url: '/api/repos',
      headers: { 'x-api-key': 'wrong-key' },
    });
    expect(wrongApiKeyHeader.statusCode).toBe(401);

    await app.close();
  });

  it('allows ?token= query auth ONLY on SSE streams and /ws/cli-login routes', async () => {
    const app = await buildProtectedTestApp({ staticApiKey: 'sse-secret-key' });

    const streamRes = await app.inject({
      method: 'GET',
      url: '/api/sessions/sess-123/stream?token=sse-secret-key',
    });
    expect(streamRes.statusCode).toBe(200);

    const benchStreamRes = await app.inject({
      method: 'GET',
      url: '/api/benchmarks/runs/run-123/stream?token=sse-secret-key',
    });
    expect(benchStreamRes.statusCode).toBe(200);

    const cliLoginRes = await app.inject({
      method: 'GET',
      url: '/ws/cli-login?token=sse-secret-key',
    });
    expect(cliLoginRes.statusCode).toBe(200);

    const npxSkillWsRes = await app.inject({
      method: 'GET',
      url: '/ws/npx-skill-install?token=sse-secret-key',
    });
    expect(npxSkillWsRes.statusCode).toBe(200);

    const normalRouteWithQuery = await app.inject({
      method: 'GET',
      url: '/api/repos?token=sse-secret-key',
    });
    expect(normalRouteWithQuery.statusCode).toBe(401);

    await app.close();
  });

  it('verifies valid OIDC RS256 JWT via remote JWKS and rejects bad issuer/audience/expired tokens', async () => {
    const app = await buildProtectedTestApp({
      oidcIssuer: issuerUrl,
      oidcAudience: 'agentmesh-web',
      oidcClientId: 'agentmesh-web',
    });

    const validJwt = await new SignJWT({
      email: 'alice@example.com',
      name: 'Alice Dev',
      scope: 'openid profile email',
    })
      .setProtectedHeader({ alg: 'RS256', kid: keyId })
      .setSubject('user-alice')
      .setIssuer(issuerUrl)
      .setAudience('agentmesh-web')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(privateKey);

    const okRes = await app.inject({
      method: 'GET',
      url: '/api/repos',
      headers: { authorization: `Bearer ${validJwt}` },
    });
    expect(okRes.statusCode).toBe(200);
    expect(okRes.json().user).toMatchObject({
      subject: 'user-alice',
      authMethod: 'oidc_jwt',
      email: 'alice@example.com',
      name: 'Alice Dev',
      scopes: ['openid', 'profile', 'email'],
    });

    const wrongAudJwt = await new SignJWT({})
      .setProtectedHeader({ alg: 'RS256', kid: keyId })
      .setSubject('user-alice')
      .setIssuer(issuerUrl)
      .setAudience('other-app')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(privateKey);

    const badAudRes = await app.inject({
      method: 'GET',
      url: '/api/repos',
      headers: { authorization: `Bearer ${wrongAudJwt}` },
    });
    expect(badAudRes.statusCode).toBe(401);

    const expiredJwt = await new SignJWT({})
      .setProtectedHeader({ alg: 'RS256', kid: keyId })
      .setSubject('user-alice')
      .setIssuer(issuerUrl)
      .setAudience('agentmesh-web')
      .setIssuedAt(Math.floor(Date.now() / 1000) - 3600)
      .setExpirationTime(Math.floor(Date.now() / 1000) - 10)
      .sign(privateKey);

    const expiredRes = await app.inject({
      method: 'GET',
      url: '/api/repos',
      headers: { authorization: `Bearer ${expiredJwt}` },
    });
    expect(expiredRes.statusCode).toBe(401);

    await app.close();
  });

  it('enables dev bypass ONLY when neither OIDC nor static API key is configured', async () => {
    const app = await buildProtectedTestApp({});

    const res = await app.inject({ method: 'GET', url: '/api/repos' });
    expect(res.statusCode).toBe(200);
    expect(res.json().user).toMatchObject({
      subject: 'dev-local',
      authMethod: 'dev_bypass',
    });

    const cfg = await app.inject({ method: 'GET', url: '/api/auth/config' });
    expect(cfg.json()).toMatchObject({
      authEnabled: false,
      devBypass: true,
    });

    await app.close();
  });

  it('validates constantTimeEqual, verifyRunnerSecret, and verifyRunnerAuth helpers', () => {
    expect(constantTimeEqual('abc', 'abc')).toBe(true);
    expect(constantTimeEqual('abc', 'abcd')).toBe(false);
    expect(verifyRunnerSecret('runner-token', 'runner-token')).toBe(true);
    expect(verifyRunnerSecret('wrong', 'runner-token')).toBe(false);
    expect(verifyRunnerSecret(undefined, 'runner-token')).toBe(false);
    expect(verifyRunnerSecret(undefined, undefined)).toBe(true);

    expect(verifyRunnerAuth(undefined, {})).toEqual({
      authenticated: true,
      authMethod: 'none',
      tokenId: null,
    });
    expect(
      verifyRunnerAuth(undefined, {
        runnerTokens: [{ id: 'win-desktop', token: 'tok-123' }],
      }),
    ).toEqual({
      authenticated: false,
      authMethod: 'none',
      tokenId: null,
    });
    expect(
      verifyRunnerAuth('tok-123', {
        sharedSecret: 'legacy-secret',
        runnerTokens: [{ id: 'win-desktop', token: 'tok-123' }],
      }),
    ).toEqual({
      authenticated: true,
      authMethod: 'runner_token',
      tokenId: 'win-desktop',
    });
    expect(
      verifyRunnerAuth('legacy-secret', {
        sharedSecret: 'legacy-secret',
        runnerTokens: [{ id: 'win-desktop', token: 'tok-123' }],
      }),
    ).toEqual({
      authenticated: true,
      authMethod: 'shared_secret',
      tokenId: null,
    });
    expect(
      verifyRunnerAuth('wrong-secret', {
        sharedSecret: 'legacy-secret',
        runnerTokens: [{ id: 'win-desktop', token: 'tok-123' }],
      }),
    ).toEqual({
      authenticated: false,
      authMethod: 'none',
      tokenId: null,
    });
  });

  it('enforces oidcAllowedEmails and oidcAllowedGroups claims', async () => {
    const app = await buildProtectedTestApp({
      oidcIssuer: issuerUrl,
      oidcAudience: 'agentmesh-web',
      oidcAllowedEmails: ['alice@example.com'],
      oidcAllowedGroups: ['admins', 'devs'],
    });

    const sign = async (claims: Record<string, unknown>) =>
      new SignJWT(claims)
        .setProtectedHeader({ alg: 'RS256', kid: keyId })
        .setIssuer(issuerUrl)
        .setAudience('agentmesh-web')
        .setSubject('user-1')
        .setExpirationTime('10m')
        .sign(privateKey);

    const allowedToken = await sign({
      email: 'Alice@Example.com',
      groups: ['users', 'admins'],
    });
    const badEmailToken = await sign({
      email: 'mallory@example.com',
      groups: ['admins'],
    });
    const badGroupToken = await sign({
      email: 'alice@example.com',
      groups: ['guests'],
    });
    const missingClaimsToken = await sign({});

    expect(
      (await app.inject({ method: 'GET', url: '/api/repos', headers: { authorization: `Bearer ${allowedToken}` } })).statusCode,
    ).toBe(200);
    expect(
      (await app.inject({ method: 'GET', url: '/api/repos', headers: { authorization: `Bearer ${badEmailToken}` } })).statusCode,
    ).toBe(401);
    expect(
      (await app.inject({ method: 'GET', url: '/api/repos', headers: { authorization: `Bearer ${badGroupToken}` } })).statusCode,
    ).toBe(401);
    expect(
      (await app.inject({ method: 'GET', url: '/api/repos', headers: { authorization: `Bearer ${missingClaimsToken}` } })).statusCode,
    ).toBe(401);

    await app.close();
  });

  it('fails closed in verifyRunnerAuth when requireAuth is true', () => {
    expect(verifyRunnerAuth(undefined, { requireAuth: true })).toEqual({
      authenticated: false,
      authMethod: 'none',
      tokenId: null,
    });
    expect(verifyRunnerAuth('anything', { requireAuth: true })).toEqual({
      authenticated: false,
      authMethod: 'none',
      tokenId: null,
    });
    expect(verifyRunnerAuth(undefined, { requireAuth: false }).authenticated).toBe(true);
  });
});

describe('Locked-out IP JWT bypass (mobile wake-up 429-storm regression)', () => {
  let jwksServer: ReturnType<typeof createServer>;
  let issuerUrl: string;
  let privateKey: Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];
  const keyId = 'test-rsa-key-lockout';

  beforeAll(async () => {
    const keypair = await generateKeyPair('RS256');
    privateKey = keypair.privateKey;
    const publicJwk = await exportJWK(keypair.publicKey);
    publicJwk.kid = keyId;
    publicJwk.alg = 'RS256';
    publicJwk.use = 'sig';

    jwksServer = createServer((req, res) => {
      if (req.url === '/.well-known/openid-configuration') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            issuer: issuerUrl,
            jwks_uri: `${issuerUrl}/jwks`,
          }),
        );
        return;
      }
      if (req.url === '/jwks') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ keys: [publicJwk] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => {
      jwksServer.listen(0, '127.0.0.1', () => resolve());
    });
    const address = jwksServer.address() as AddressInfo;
    issuerUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      jwksServer.close((err) => (err ? reject(err) : resolve()));
    });
  });

  // Lazy: `issuerUrl` is only assigned in beforeAll, after the describe body runs.
  const oidcConfig = (): Parameters<typeof createAuthVerifier>[0] => ({
    oidcIssuer: issuerUrl,
    oidcAudience: 'agentmesh-web',
    oidcClientId: 'agentmesh-web',
    staticApiKey: 'lockout-test-static-key',
  });

  async function buildLockoutApp(verifier = createAuthVerifier(oidcConfig())) {
    const app = Fastify({ logger: false });
    const authFailLimiter = new RateLimiter({ windowMs: 60_000, max: 2 });
    registerAuthHook(app, verifier, { authFailLimiter });
    app.get('/api/repos', async (req) => ({ user: req.user }));
    app.get('/api/sessions/:id/stream', async (req) => ({ user: req.user }));
    app.post('/v1/chat/completions', async (req) => ({ user: req.user }));
    return { app, authFailLimiter, verifier };
  }

  async function validJwt(overrides: Record<string, unknown> = {}): Promise<string> {
    return new SignJWT({
      email: 'alice@example.com',
      ...overrides,
    })
      .setProtectedHeader({ alg: 'RS256', kid: keyId })
      .setSubject('user-alice')
      .setIssuer(issuerUrl)
      .setAudience('agentmesh-web')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(privateKey);
  }

  /** Drives the shared IP failure bucket to lockout (max 2 within the window). */
  async function tripLockout(app: FastifyInstance): Promise<void> {
    const bad = { authorization: 'Bearer definitely-not-a-valid-token' };
    const r1 = await app.inject({ method: 'GET', url: '/api/repos', headers: bad });
    const r2 = await app.inject({ method: 'GET', url: '/api/repos', headers: bad });
    expect(r1.statusCode).toBe(401);
    expect(r2.statusCode).toBe(401);
    const locked = await app.inject({ method: 'GET', url: '/api/repos' });
    expect(locked.statusCode).toBe(429);
  }

  it('lets a valid OIDC JWT bypass the lockout without clearing the failure bucket', async () => {
    const { app } = await buildLockoutApp();
    await tripLockout(app);
    const jwt = await validJwt();

    // Regular (non-/v1/*) routes accept a freshly verified OIDC JWT during lockout.
    const okRes = await app.inject({
      method: 'GET',
      url: '/api/repos',
      headers: { authorization: `Bearer ${jwt}` },
    });
    expect(okRes.statusCode).toBe(200);
    expect(okRes.json().user).toMatchObject({
      subject: 'user-alice',
      authMethod: 'oidc_jwt',
    });

    // SSE stream routes may also present the JWT via ?token= query.
    const streamRes = await app.inject({
      method: 'GET',
      url: `/api/sessions/sess-1/stream?token=${encodeURIComponent(jwt)}`,
    });
    expect(streamRes.statusCode).toBe(200);
    expect(streamRes.json().user).toMatchObject({ authMethod: 'oidc_jwt' });

    // The bypass NEVER resets the IP failure bucket: unauthenticated requests
    // from the same IP keep getting 429 with Retry-After.
    const stillLocked = await app.inject({ method: 'GET', url: '/api/repos' });
    expect(stillLocked.statusCode).toBe(429);
    expect(stillLocked.headers['retry-after']).toBeTruthy();

    // Query tokens only count on query-token-allowed paths (SSE/WS), not REST routes.
    const queryOnRest = await app.inject({
      method: 'GET',
      url: `/api/repos?token=${encodeURIComponent(jwt)}`,
    });
    expect(queryOnRest.statusCode).toBe(429);

    await app.close();
  });

  it('keeps /v1/*, expired JWTs, static API keys, and unauthenticated requests fail-closed during lockout', async () => {
    const { app } = await buildLockoutApp();
    await tripLockout(app);
    const jwt = await validJwt();

    // /v1/* stays strictly pre-verify fail-closed even with a valid JWT.
    const v1Res = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: `Bearer ${jwt}` },
    });
    expect(v1Res.statusCode).toBe(429);
    expect(v1Res.json().error.code).toBe('rate_limit_exceeded');

    // A valid static API key does NOT bypass (verifyOidcToken never accepts it).
    const staticRes = await app.inject({
      method: 'GET',
      url: '/api/repos',
      headers: { authorization: 'Bearer lockout-test-static-key' },
    });
    expect(staticRes.statusCode).toBe(429);

    // Expired OIDC JWTs do not bypass either.
    const expiredJwt = await new SignJWT({})
      .setProtectedHeader({ alg: 'RS256', kid: keyId })
      .setSubject('user-alice')
      .setIssuer(issuerUrl)
      .setAudience('agentmesh-web')
      .setIssuedAt(Math.floor(Date.now() / 1000) - 3600)
      .setExpirationTime(Math.floor(Date.now() / 1000) - 10)
      .sign(privateKey);
    const expiredRes = await app.inject({
      method: 'GET',
      url: '/api/repos',
      headers: { authorization: `Bearer ${expiredJwt}` },
    });
    expect(expiredRes.statusCode).toBe(429);

    // am_/amm_ prefixed keys never look like JWTs and never bypass.
    for (const key of ['am_realkey123', 'amm_realkey123']) {
      const res = await app.inject({
        method: 'GET',
        url: '/api/repos',
        headers: { authorization: `Bearer ${key}` },
      });
      expect(res.statusCode).toBe(429);
    }

    await app.close();
  });

  it('trips the secondary bypass limiter on forged JWTs and stops re-verifying them', async () => {
    // Real verifier shape, but verifyOidcToken is a spy that always rejects:
    // models an attacker spamming forged 3-segment tokens during a lockout.
    const real = createAuthVerifier(oidcConfig());
    const verifyOidcToken = vi.fn(async () => null);
    const verifier = { ...real, verifyOidcToken };
    const { app } = await buildLockoutApp(verifier);
    await tripLockout(app);

    // The default bypass limiter allows at most 5 failed verifications per
    // IP per 10 s; the 6th forged token must not reach verifyOidcToken.
    const forged = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJhdnN1YiJ9.Zm9yZ2VkLXNpZw';
    for (let i = 0; i < 6; i += 1) {
      const res = await app.inject({
        method: 'GET',
        url: '/api/repos',
        headers: { authorization: `Bearer ${forged}` },
      });
      expect(res.statusCode).toBe(429);
    }
    expect(verifyOidcToken).toHaveBeenCalledTimes(5);

    await app.close();
  });

  it('classifies JWT-shaped tokens and query-token paths structurally', () => {
    expect(looksLikeJwt('aaa.bbb.ccc')).toBe(true);
    expect(looksLikeJwt('  aaa.bbb.ccc  ')).toBe(true);
    expect(looksLikeJwt('am_statickey123')).toBe(false);
    expect(looksLikeJwt('amm_mcpkey123')).toBe(false);
    expect(looksLikeJwt('')).toBe(false);
    expect(looksLikeJwt('   ')).toBe(false);
    expect(looksLikeJwt('twosegment.key')).toBe(false);
    expect(looksLikeJwt('four.segments.here.now')).toBe(false);
    expect(looksLikeJwt('header..signature')).toBe(false);
    // A 3-segment string with empty middle segment is rejected.
    expect(looksLikeJwt('a..c')).toBe(false);

    expect(allowsQueryTokenPath('/api/sessions/sess-1/stream')).toBe(true);
    expect(allowsQueryTokenPath('/api/benchmarks/runs/run-1/stream')).toBe(true);
    expect(allowsQueryTokenPath('/api/strata/stream')).toBe(true);
    expect(allowsQueryTokenPath('/ws/cli-login')).toBe(true);
    expect(allowsQueryTokenPath('/ws/npx-skill-install')).toBe(true);
    expect(allowsQueryTokenPath('/api/repos')).toBe(false);
    expect(allowsQueryTokenPath('/api/auth/me')).toBe(false);
  });
});

describe('External API key authentication (am_... keys on /v1/*)', () => {
  const buildApp = async (config: Parameters<typeof createAuthVerifier>[0]) => {
    const app = Fastify({ logger: false });
    const apiKeyStore = new InMemoryApiKeyStore();
    const verifier = createAuthVerifier(config, { apiKeyStore });
    registerAuthHook(app, verifier);

    app.get('/healthz', async () => ({ status: 'ok' }));
    app.get('/api/repos', async (req) => ({ user: req.user }));
    app.get('/v1/models', async (req) => ({ user: req.user }));
    app.post('/v1/chat/completions', async (req) => ({ user: req.user }));

    return { app, apiKeyStore };
  };

  it('authenticates am_ keys on /v1/* via Bearer and X-Api-Key with scope metadata', async () => {
    const { app, apiKeyStore } = await buildApp({ staticApiKey: 'admin-static-key' });
    const { apiKey, key } = await apiKeyStore.create('External App', {
      allowedProviderIds: ['strata-main'],
      allowedModels: ['qwen4-35b'],
    });

    const bearer = await app.inject({
      method: 'GET',
      url: '/v1/models',
      headers: { authorization: `Bearer ${key}` },
    });
    expect(bearer.statusCode).toBe(200);
    expect(bearer.json().user).toMatchObject({
      authMethod: 'api_key',
      subject: `api-key:${apiKey.id}`,
      apiKey: {
        id: apiKey.id,
        name: 'External App',
        allowedProviderIds: ['strata-main'],
        allowedModels: ['qwen4-35b'],
      },
    });

    const header = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { 'x-api-key': key },
      payload: { model: 'qwen4-35b' },
    });
    expect(header.statusCode).toBe(200);
    expect(header.json().user.authMethod).toBe('api_key');

    // lastUsedAt is recorded asynchronously.
    await new Promise((resolve) => setTimeout(resolve, 10));
    const stored = await apiKeyStore.getById(apiKey.id);
    expect(stored?.lastUsedAt).toBeTruthy();

    await app.close();
  });

  it('never accepts am_ keys on admin routes and returns OpenAI-format 401s on /v1/*', async () => {
    const { app, apiKeyStore } = await buildApp({ staticApiKey: 'admin-static-key' });
    const { key } = await apiKeyStore.create('External App');

    // am_ key on an admin route: rejected (static key still works there).
    const adminWithApiKey = await app.inject({
      method: 'GET',
      url: '/api/repos',
      headers: { authorization: `Bearer ${key}` },
    });
    expect(adminWithApiKey.statusCode).toBe(401);
    const adminBody = adminWithApiKey.json() as { error: string };
    expect(adminBody.error).toBe('unauthorized');

    const adminWithStatic = await app.inject({
      method: 'GET',
      url: '/api/repos',
      headers: { authorization: 'Bearer admin-static-key' },
    });
    expect(adminWithStatic.statusCode).toBe(200);

    // Unknown / malformed keys on /v1/* get the OpenAI error envelope.
    const badKey = await app.inject({
      method: 'GET',
      url: '/v1/models',
      headers: { authorization: 'Bearer am_definitely_not_valid' },
    });
    expect(badKey.statusCode).toBe(401);
    expect(badKey.json()).toMatchObject({
      error: { type: 'invalid_request_error', code: 'invalid_api_key' },
    });

    const missing = await app.inject({ method: 'GET', url: '/v1/models' });
    expect(missing.statusCode).toBe(401);

    await app.close();
  });

  it('rejects disabled and revoked am_ keys on /v1/*', async () => {
    const { app, apiKeyStore } = await buildApp({ staticApiKey: 'admin-static-key' });
    const disabled = await apiKeyStore.create('Disabled', { enabled: false });
    const revoked = await apiKeyStore.create('Revoked');
    await apiKeyStore.update(revoked.apiKey.id, { revoked: true });

    const disabledRes = await app.inject({
      method: 'GET',
      url: '/v1/models',
      headers: { authorization: `Bearer ${disabled.key}` },
    });
    expect(disabledRes.statusCode).toBe(401);

    const revokedRes = await app.inject({
      method: 'GET',
      url: '/v1/models',
      headers: { 'x-api-key': revoked.key },
    });
    expect(revokedRes.statusCode).toBe(401);

    await app.close();
  });

  it('still allows STATIC_API_KEY and dev bypass on /v1/* without an API key store', async () => {
    const { app } = await buildApp({ staticApiKey: 'admin-static-key' });
    const res = await app.inject({
      method: 'GET',
      url: '/v1/models',
      headers: { authorization: 'Bearer admin-static-key' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().user.authMethod).toBe('static_api_key');
    await app.close();
  });

  it('exposes isOpenAiApiPath for /v1 and /v1/... only', () => {
    expect(isOpenAiApiPath('/v1')).toBe(true);
    expect(isOpenAiApiPath('/v1/models')).toBe(true);
    expect(isOpenAiApiPath('/v1/chat/completions')).toBe(true);
    expect(isOpenAiApiPath('/v1beta/models')).toBe(false);
    expect(isOpenAiApiPath('/api/repos')).toBe(false);
    expect(isOpenAiApiPath('/healthz')).toBe(false);
  });
});
