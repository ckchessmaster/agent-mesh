import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createStrataProxyToken } from './strata-proxy-token.js';
import { registerStrataRoutes } from './strata-routes.js';
import { StrataTelemetryStore } from './strata-telemetry-store.js';

describe('registerStrataRoutes proxy HTTP lifecycle', () => {
  const servers: Array<ReturnType<typeof Fastify>> = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const srv = servers.pop();
      if (srv) {
        await srv.close();
      }
    }
  });

  it('completes POST requests with JSON bodies without aborting when request.raw emits close', async () => {
    const app = Fastify();
    servers.push(app);
    const secret = 'test-strata-proxy-secret-32-bytes!';
    const abortCalls: string[] = [];

    const mockRunnerHub = {
      listStrataInstances: () => [],
      setStrataTelemetryViewers: vi.fn(),
      strataHttpRequest: vi.fn((params: {
        method: string;
        path: string;
        headers?: Record<string, string>;
        bodyBase64?: string;
        onHead: (status: number, headers: Record<string, string>) => void;
        onChunk: (chunk: Buffer) => void;
        onEnd: (result: { durationMs: number; error?: string | null }) => void;
      }) => {
        let aborted = false;
        const timer = setTimeout(() => {
          if (aborted) return;
          params.onHead(200, {
            'content-type': 'application/json',
            connection: 'close',
            'transfer-encoding': 'chunked',
            'x-custom-upstream': 'ok',
          });
          params.onChunk(
            Buffer.from(
              JSON.stringify({
                method: params.method,
                path: params.path,
                echo: params.bodyBase64
                  ? JSON.parse(Buffer.from(params.bodyBase64, 'base64').toString('utf8'))
                  : null,
              }),
              'utf8',
            ),
          );
          params.onEnd({ durationMs: 30, error: null });
        }, 30);

        return {
          abort: () => {
            aborted = true;
            clearTimeout(timer);
            abortCalls.push(params.path);
            params.onEnd({ durationMs: 0, error: 'Aborted' });
          },
        };
      }),
    };

    registerStrataRoutes(app, {
      runnerHub: mockRunnerHub as never,
      telemetryStore: new StrataTelemetryStore(),
      proxyTokenSecret: secret,
    });

    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const token = createStrataProxyToken(secret, {
      runnerId: 'Chris Desktop',
      instanceId: 'default',
      sessionId: 'sess-1',
      turnId: 'turn-1',
    });

    const response = await fetch(`${address}/api/strata/proxy/Chris%20Desktop/default/v1/messages?beta=true`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ model: 'qwen4-35b-a3b', messages: [{ role: 'user', content: 'hi' }] }),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('x-custom-upstream')).toBe('ok');
    expect(response.headers.get('connection')).not.toBe('close');
    const json = (await response.json()) as {
      method: string;
      path: string;
      echo: { model: string };
    };
    expect(json).toEqual({
      method: 'POST',
      path: '/v1/messages?beta=true',
      echo: { model: 'qwen4-35b-a3b', messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(abortCalls).toEqual([]);
  });

  it('aborts the upstream tunnel when the client disconnects before the response completes', async () => {
    const app = Fastify();
    servers.push(app);
    const secret = 'test-strata-proxy-secret-32-bytes!';
    let tunnelAbortedResolve: (() => void) | null = null;
    const tunnelAborted = new Promise<void>((resolve) => {
      tunnelAbortedResolve = resolve;
    });

    const mockRunnerHub = {
      listStrataInstances: () => [],
      setStrataTelemetryViewers: vi.fn(),
      strataHttpRequest: vi.fn((params: {
        onEnd: (result: { durationMs: number; error?: string | null }) => void;
      }) => ({
        abort: () => {
          tunnelAbortedResolve?.();
          params.onEnd({ durationMs: 0, error: 'Aborted' });
        },
      })),
    };

    registerStrataRoutes(app, {
      runnerHub: mockRunnerHub as never,
      telemetryStore: new StrataTelemetryStore(),
      proxyTokenSecret: secret,
    });

    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const token = createStrataProxyToken(secret, {
      runnerId: 'Chris Desktop',
      instanceId: 'default',
      sessionId: 'sess-1',
      turnId: 'turn-1',
    });

    const ac = new AbortController();
    setTimeout(() => ac.abort(), 30);

    await expect(
      fetch(`${address}/api/strata/proxy/Chris%20Desktop/default/v1/messages`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ hello: 'world' }),
        signal: ac.signal,
      }),
    ).rejects.toThrow();

    await tunnelAborted;
  });
});
