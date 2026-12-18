import { describe, expect, it, vi } from 'vitest';
import { probeCustomEndpoint } from './endpoint-probe.js';

describe('probeCustomEndpoint error detail surfacing', () => {
  it('appends the JSON error.message from a non-2xx response body to detail', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            error: {
              message:
                'Strata loopback request failed (http://127.0.0.1:8080/v1/models): fetch failed (ECONNREFUSED 127.0.0.1:8080)',
              type: 'strata_proxy_error',
            },
          }),
          { status: 502, headers: { 'content-type': 'application/json' } },
        ),
    );

    const res = await probeCustomEndpoint('http://beeline-laptop:8080/v1', {
      timeoutMs: 1_000,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(res.reachable).toBe(false);
    expect(res.httpStatus).toBe(502);
    expect(res.detail).toContain('Custom endpoint returned HTTP 502');
    expect(res.detail).toContain('ECONNREFUSED 127.0.0.1:8080');
  });

  it('falls back to a bounded plain-text snippet for non-JSON error bodies', async () => {
    const fetchImpl = vi.fn(
      async () => new Response('gateway exploded for reasons too long'.repeat(20), {
        status: 503,
      }),
    );

    const res = await probeCustomEndpoint('http://x/v1', {
      timeoutMs: 1_000,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(res.httpStatus).toBe(503);
    expect(res.detail).toContain('Custom endpoint returned HTTP 503');
    expect(res.detail).toContain('gateway exploded');
    // Bounded snippet: the appended detail never exceeds the cap.
    const appended = res.detail.split(')')[1] ?? '';
    expect(appended.length).toBeLessThanOrEqual(240 + 2);
  });

  it('includes the fetch cause (ECONNREFUSED address:port) for network errors', async () => {
    const cause = new Error('connect ECONNREFUSED 127.0.0.1:8080') as Error & {
      code: string;
      address: string;
      port: number;
    };
    cause.code = 'ECONNREFUSED';
    cause.address = '127.0.0.1';
    cause.port = 8080;
    const fetchImpl = vi.fn(async () => {
      throw Object.assign(new TypeError('fetch failed'), { cause });
    });

    const res = await probeCustomEndpoint('http://x/v1', {
      timeoutMs: 1_000,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(res.reachable).toBe(false);
    expect(res.httpStatus).toBe(503);
    expect(res.detail).toContain('Custom endpoint unreachable');
    expect(res.detail).toContain('fetch failed');
    expect(res.detail).toContain('ECONNREFUSED 127.0.0.1:8080');
  });
});