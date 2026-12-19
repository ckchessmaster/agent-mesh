import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import Fastify from 'fastify';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  constantTimeEqual,
  createAuthVerifier,
  registerAuthHook,
  verifyRunnerAuth,
  verifyRunnerSecret,
} from './auth.js';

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
});
