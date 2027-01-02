import { describe, expect, it, vi } from 'vitest';
import { K8sServiceEndpointResolver } from './k8s-service-lookup.js';

function createResolver(overrides: {
  httpGet: ConstructorParameters<typeof K8sServiceEndpointResolver>[0]['httpGet'];
  now?: () => number;
  cacheTtlMs?: number;
  errorCacheTtlMs?: number;
  namespace?: string;
  env?: NodeJS.ProcessEnv;
  readFile?: (path: string) => Promise<string>;
}) {
  return new K8sServiceEndpointResolver({
    serviceName: 'agent-mesh-ephemeral-pg-lan',
    namespace: overrides.namespace ?? 'agent-mesh',
    serviceAccountDir: '/fake/sa',
    cacheTtlMs: overrides.cacheTtlMs ?? 60_000,
    errorCacheTtlMs: overrides.errorCacheTtlMs ?? 5_000,
    env: overrides.env ?? {
      KUBERNETES_SERVICE_HOST: '10.43.0.1',
      KUBERNETES_SERVICE_PORT_HTTPS: '443',
    },
    readFile:
      overrides.readFile ??
      (async (p) => {
        if (p.endsWith('/token')) return 'super-secret-sa-token-value\n';
        if (p.endsWith('/ca.crt')) return 'FAKE-CA-CERT';
        if (p.endsWith('/namespace')) return 'agent-mesh\n';
        throw new Error(`unexpected path: ${p}`);
      }),
    httpGet: overrides.httpGet,
    now: overrides.now,
  });
}

describe('K8sServiceEndpointResolver', () => {
  it('prefers loadBalancer.ingress[0].hostname over ip', async () => {
    const httpGet = vi.fn(async () => ({
      statusCode: 200,
      body: JSON.stringify({
        status: {
          loadBalancer: {
            ingress: [{ hostname: 'pg-test.lan.example.com', ip: '192.168.1.99' }],
          },
        },
      }),
    }));
    const resolver = createResolver({ httpGet });

    await expect(resolver.resolve()).resolves.toBe('pg-test.lan.example.com');
    expect(httpGet).toHaveBeenCalledTimes(1);
    expect(httpGet).toHaveBeenCalledWith(
      expect.objectContaining({
        url: 'https://10.43.0.1:443/api/v1/namespaces/agent-mesh/services/agent-mesh-ephemeral-pg-lan',
        headers: {
          Authorization: 'Bearer super-secret-sa-token-value',
          Accept: 'application/json',
        },
        ca: 'FAKE-CA-CERT',
      }),
    );
  });

  it('returns ip when hostname is absent', async () => {
    const httpGet = vi.fn(async () => ({
      statusCode: 200,
      body: JSON.stringify({
        status: { loadBalancer: { ingress: [{ ip: '192.168.1.55' }] } },
      }),
    }));
    const resolver = createResolver({ httpGet });

    await expect(resolver.resolve()).resolves.toBe('192.168.1.55');
  });

  it('throws a clear error when ingress is empty', async () => {
    const httpGet = vi.fn(async () => ({
      statusCode: 200,
      body: JSON.stringify({ status: { loadBalancer: { ingress: [] } } }),
    }));
    const resolver = createResolver({ httpGet });

    await expect(resolver.resolve()).rejects.toThrow(
      /no LoadBalancer IP or hostname assigned yet/i,
    );
  });

  it('handles HTTP 403/404 and transport errors without leaking the bearer token', async () => {
    const resolver403 = createResolver({
      httpGet: vi.fn(async () => ({ statusCode: 403, body: 'forbidden' })),
    });
    await expect(resolver403.resolve()).rejects.toThrow(/HTTP 403/);

    const resolver404 = createResolver({
      httpGet: vi.fn(async () => ({ statusCode: 404, body: 'not found' })),
    });
    await expect(resolver404.resolve()).rejects.toThrow(/HTTP 404/);

    const resolverErr = createResolver({
      httpGet: vi.fn(async () => {
        throw new Error('connect failed with super-secret-sa-token-value');
      }),
    });
    await expect(resolverErr.resolve()).rejects.toSatisfy((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      return !msg.includes('super-secret-sa-token-value') && msg.includes('[REDACTED]');
    });
  });

  it('caches successes for cacheTtlMs and errors for errorCacheTtlMs', async () => {
    let nowMs = 1_000;
    const httpGet = vi
      .fn()
      .mockResolvedValueOnce({
        statusCode: 200,
        body: JSON.stringify({ status: { loadBalancer: { ingress: [{ ip: '10.0.0.5' }] } } }),
      })
      .mockResolvedValueOnce({ statusCode: 500, body: 'boom' })
      .mockResolvedValueOnce({
        statusCode: 200,
        body: JSON.stringify({ status: { loadBalancer: { ingress: [{ ip: '10.0.0.6' }] } } }),
      });

    const resolver = createResolver({
      httpGet,
      now: () => nowMs,
      cacheTtlMs: 60_000,
      errorCacheTtlMs: 5_000,
    });

    await expect(resolver.resolve()).resolves.toBe('10.0.0.5');
    nowMs += 30_000;
    await expect(resolver.resolve()).resolves.toBe('10.0.0.5');
    expect(httpGet).toHaveBeenCalledTimes(1);

    // Success TTL expired -> error cached briefly
    nowMs += 31_000;
    await expect(resolver.resolve()).rejects.toThrow(/HTTP 500/);
    nowMs += 2_000;
    await expect(resolver.resolve()).rejects.toThrow(/HTTP 500/);
    expect(httpGet).toHaveBeenCalledTimes(2);

    // Error TTL expired -> recovers with new IP
    nowMs += 4_000;
    await expect(resolver.resolve()).resolves.toBe('10.0.0.6');
    expect(httpGet).toHaveBeenCalledTimes(3);
  });

  it('deduplicates concurrent in-flight requests', async () => {
    let resolveHttp!: (v: { statusCode: number; body: string }) => void;
    const httpGet = vi.fn(
      () =>
        new Promise<{ statusCode: number; body: string }>((r) => {
          resolveHttp = r;
        }),
    );
    const resolver = createResolver({ httpGet });

    const p1 = resolver.resolve();
    const p2 = resolver.resolve();
    // Yield so both enter resolve() after readFile completes
    await new Promise((r) => setImmediate(r));
    resolveHttp({
      statusCode: 200,
      body: JSON.stringify({ status: { loadBalancer: { ingress: [{ ip: '10.0.0.9' }] } } }),
    });

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toBe('10.0.0.9');
    expect(r2).toBe('10.0.0.9');
    expect(httpGet).toHaveBeenCalledTimes(1);
  });
});
