import { randomBytes } from 'node:crypto';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InMemoryProviderAccountStore } from '../routing/provider-store.js';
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

  it('serves PolyStrata catalog, install, remove, switch, cancel REST routes and job_progress SSE events', async () => {
    const app = Fastify();
    servers.push(app);
    const telemetryStore = new StrataTelemetryStore();

    const mockRunnerHub = {
      listStrataInstances: () => [],
      setStrataTelemetryViewers: vi.fn(),
      strataHttpRequest: vi.fn(),
      requestStrataCatalog: vi.fn(async () => ({
        type: 'strata_catalog_result' as const,
        requestId: 'cat-1',
        ok: true,
        families: [
          {
            id: 'qwen36',
            name: 'Qwen 3.6',
            contexts: ['32k', '128k'],
            vision: true,
            models: [{ id: 'qwen3.6-35b', quant: 'IQ4_XS', downloadGb: 20, ramGb: 24, vision: true, installed: false }],
          },
        ],
        defaultDataDir: 'E:\\AI\\LLM\\PolyStrata-data',
        diskFreeByPath: [{ path: 'E:\\', freeMb: 400_000 }],
        gpus: [{ vendor: 'nvidia' as const, name: 'RTX 3060 Ti', vramMb: 8192 }],
      })),
      installStrataModel: vi.fn(async () => ({
        type: 'strata_job_action_result' as const,
        requestId: 'inst-1',
        runnerId: 'chris-desktop',
        instanceId: 'default',
        ok: true,
        job: {
          jobId: 'job-1',
          kind: 'install_model' as const,
          state: 'running' as const,
          family: 'qwen36',
          model: 'qwen3.6-35b',
          startedAt: '2026-12-15T00:00:00.000Z',
          updatedAt: '2026-12-15T00:00:00.000Z',
        },
      })),
      removeStrataModel: vi.fn(async () => ({
        type: 'strata_job_action_result' as const,
        requestId: 'rm-1',
        runnerId: 'chris-desktop',
        instanceId: 'default',
        ok: true,
      })),
      controlStrata: vi.fn(async () => ({
        ok: true,
        runner: { runnerId: 'chris-desktop', hostname: 'CHRIS-DESKTOP' },
        strata: { state: 'running', modelId: 'qwen3.6-35b', bindOk: true },
        durationMs: 20,
      })),
      cancelStrataJob: vi.fn(async () => ({
        type: 'strata_job_action_result' as const,
        requestId: 'can-1',
        runnerId: 'chris-desktop',
        instanceId: 'default',
        ok: true,
        job: {
          jobId: 'job-1',
          kind: 'install_model' as const,
          state: 'cancelled' as const,
          startedAt: '2026-12-15T00:00:00.000Z',
          updatedAt: '2026-12-15T00:00:01.000Z',
        },
      })),
      requestStrataLogs: vi.fn(async () => ({
        type: 'strata_logs_result' as const,
        requestId: 'logs-1',
        ok: true,
        instanceId: 'default',
        logPath: 'C:\\AgentMesh\\.state\\polystrata-server-default.log',
        content: 'EngineDied: cannot open shard 2',
        truncated: false,
      })),
    };

    registerStrataRoutes(app, {
      runnerHub: mockRunnerHub as never,
      telemetryStore,
      proxyTokenSecret: 'test-strata-proxy-secret-32-bytes!',
    });

    const catRes = await app.inject({
      method: 'GET',
      url: '/api/strata/chris-desktop/default/catalog',
    });
    expect(catRes.statusCode).toBe(200);
    expect(catRes.json().families[0].id).toBe('qwen36');

    const instRes = await app.inject({
      method: 'POST',
      url: '/api/strata/chris-desktop/default/models/install',
      payload: { family: 'qwen36', model: 'qwen3.6-35b', dataDir: 'E:\\AI\\LLM\\PolyStrata-data' },
    });
    expect(instRes.statusCode).toBe(200);
    expect(instRes.json().job.jobId).toBe('job-1');

    const swRes = await app.inject({
      method: 'POST',
      url: '/api/strata/chris-desktop/default/models/switch',
      payload: { model: 'qwen3.6-35b' },
    });
    expect(swRes.statusCode).toBe(200);
    expect(mockRunnerHub.controlStrata).toHaveBeenCalledWith({
      runnerId: 'chris-desktop',
      instanceId: 'default',
      action: 'switch_model',
      model: 'qwen3.6-35b',
      reason: 'manual',
    });

    const rmRes = await app.inject({
      method: 'DELETE',
      url: '/api/strata/chris-desktop/default/models/qwen3.6-35b?deleteFiles=true',
    });
    expect(rmRes.statusCode).toBe(200);
    expect(mockRunnerHub.removeStrataModel).toHaveBeenCalledWith({
      runnerId: 'chris-desktop',
      instanceId: 'default',
      model: 'qwen3.6-35b',
      deleteFiles: true,
    });

    const logsRes = await app.inject({
      method: 'GET',
      url: '/api/strata/chris-desktop/default/logs?lines=100',
    });
    expect(logsRes.statusCode).toBe(200);
    expect(logsRes.json().content).toContain('cannot open shard 2');
    expect(mockRunnerHub.requestStrataLogs).toHaveBeenCalledWith({
      runnerId: 'chris-desktop',
      instanceId: 'default',
      maxLines: 100,
    });

    const cancelRes = await app.inject({
      method: 'POST',
      url: '/api/strata/chris-desktop/default/jobs/cancel',
      payload: { jobId: 'job-1' },
    });
    expect(cancelRes.statusCode).toBe(200);
    expect(cancelRes.json().job.state).toBe('cancelled');

    // Verify telemetryStore broadcasts job_progress events
    const received: unknown[] = [];
    const unsub = telemetryStore.subscribe((ev) => received.push(ev));
    telemetryStore.recordJobProgress('chris-desktop', 'default', {
      jobId: 'job-1',
      kind: 'install_model',
      state: 'running',
      doneBytes: 1024,
      totalBytes: 2048,
      startedAt: '2026-12-15T00:00:00.000Z',
      updatedAt: '2026-12-15T00:00:01.000Z',
    });
    unsub();
    expect(received).toHaveLength(1);
    expect((received[0] as { type: string }).type).toBe('job_progress');
  });
});

describe('registerStrataRoutes provider auto-disable sync', () => {
  const servers: Array<ReturnType<typeof Fastify>> = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const srv = servers.pop();
      if (srv) {
        await srv.close();
      }
    }
  });

  const seedProvider = async (
    store: InMemoryProviderAccountStore,
    overrides: {
      id: string;
      modelId?: string;
      strataInstanceId?: string | null;
      enabled?: boolean;
    },
  ) =>
    store.create({
      id: overrides.id,
      name: overrides.id,
      kind: 'strata',
      harnessType: 'claude',
      modelId: overrides.modelId ?? 'qwen4-35b',
      commandPrefix: [],
      strataRunnerId: 'beeline-laptop',
      strataInstanceId: overrides.strataInstanceId ?? null,
      scheduleJson: [],
      quotaConfigJson: {},
      enabled: overrides.enabled ?? true,
    });

  it('does not persistently disable providers when auto-start is toggled off, and re-enables them when toggled back on', async () => {
    const app = Fastify();
    servers.push(app);
    const providerStore = new InMemoryProviderAccountStore(randomBytes(32));
    const target = await seedProvider(providerStore, { id: 'strata-beeline' });
    const otherInstance = await seedProvider(providerStore, {
      id: 'strata-gpu-a',
      strataInstanceId: 'gpu-a',
    });

    const mockRunnerHub = {
      listStrataInstances: () => [],
      setStrataTelemetryViewers: vi.fn(),
      strataHttpRequest: vi.fn(),
      updateStrataConfig: vi.fn(async () => ({
        ok: true,
        runner: { runnerId: 'beeline-laptop', hostname: 'DESKTOP-DL0S000' },
        strata: { state: 'stopped', installed: true, autoStartEnabled: false },
      })),
    };

    registerStrataRoutes(app, {
      runnerHub: mockRunnerHub as never,
      telemetryStore: new StrataTelemetryStore(),
      proxyTokenSecret: 'test-strata-proxy-secret-32-bytes!',
      providerStore,
    });

    // Toggling auto-start OFF must NOT persistently disable providers:
    // runtime state is transient and the routing guard skips stopped
    // instances dynamically.
    const offRes = await app.inject({
      method: 'PUT',
      url: '/api/strata/beeline-laptop/default/config',
      payload: { autoStartEnabled: false },
    });
    expect(offRes.statusCode).toBe(200);
    expect((await providerStore.getById(target.id))?.enabled).toBe(true);
    expect((await providerStore.getById(otherInstance.id))?.enabled).toBe(true);

    // Toggling auto-start back ON re-enables providers left disabled
    // (e.g. by an older deployment) for this instance only.
    await providerStore.update(target.id, { enabled: false });
    const onRes = await app.inject({
      method: 'PUT',
      url: '/api/strata/beeline-laptop/default/config',
      payload: { autoStartEnabled: true },
    });
    expect(onRes.statusCode).toBe(200);
    const reenabled = await providerStore.getById(target.id);
    expect(reenabled?.enabled).toBe(true);
    expect((await providerStore.getById(otherInstance.id))?.enabled).toBe(true);
  });

  it('re-enables matching providers when a stopped instance is manually started via control', async () => {
    const app = Fastify();
    servers.push(app);
    const providerStore = new InMemoryProviderAccountStore(randomBytes(32));
    const target = await seedProvider(providerStore, { id: 'strata-beeline', enabled: false });
    const otherInstance = await seedProvider(providerStore, {
      id: 'strata-gpu-a',
      strataInstanceId: 'gpu-a',
      enabled: false,
    });

    const mockRunnerHub = {
      listStrataInstances: () => [],
      setStrataTelemetryViewers: vi.fn(),
      strataHttpRequest: vi.fn(),
      controlStrata: vi.fn(async () => ({
        ok: true,
        runner: { runnerId: 'beeline-laptop', hostname: 'DESKTOP-DL0S000' },
        strata: { state: 'running', installed: true, autoStartEnabled: false },
      })),
    };

    registerStrataRoutes(app, {
      runnerHub: mockRunnerHub as never,
      telemetryStore: new StrataTelemetryStore(),
      proxyTokenSecret: 'test-strata-proxy-secret-32-bytes!',
      providerStore,
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/strata/beeline-laptop/default/control',
      payload: { action: 'start' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().ok).toBe(true);
    // The manually started instance can serve turns again.
    expect((await providerStore.getById(target.id))?.enabled).toBe(true);
    // Providers on other instances stay disabled.
    expect((await providerStore.getById(otherInstance.id))?.enabled).toBe(false);
  });

  it('does not re-enable providers when the control start action fails', async () => {
    const app = Fastify();
    servers.push(app);
    const providerStore = new InMemoryProviderAccountStore(randomBytes(32));
    const target = await seedProvider(providerStore, { id: 'strata-beeline', enabled: false });

    const mockRunnerHub = {
      listStrataInstances: () => [],
      setStrataTelemetryViewers: vi.fn(),
      strataHttpRequest: vi.fn(),
      controlStrata: vi.fn(async () => ({
        ok: false,
        runner: { runnerId: 'beeline-laptop', hostname: 'DESKTOP-DL0S000' },
        strata: { state: 'stopped', installed: true, autoStartEnabled: false },
        error: 'start failed',
      })),
    };

    registerStrataRoutes(app, {
      runnerHub: mockRunnerHub as never,
      telemetryStore: new StrataTelemetryStore(),
      proxyTokenSecret: 'test-strata-proxy-secret-32-bytes!',
      providerStore,
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/strata/beeline-laptop/default/control',
      payload: { action: 'start' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().ok).toBe(false);
    expect((await providerStore.getById(target.id))?.enabled).toBe(false);
  });

  it('does not touch provider config sync when autoStartEnabled is not part of the update', async () => {
    const app = Fastify();
    servers.push(app);
    const providerStore = new InMemoryProviderAccountStore(randomBytes(32));
    const target = await seedProvider(providerStore, { id: 'strata-beeline' });

    const mockRunnerHub = {
      listStrataInstances: () => [],
      setStrataTelemetryViewers: vi.fn(),
      strataHttpRequest: vi.fn(),
      updateStrataConfig: vi.fn(async () => ({
        ok: true,
        runner: { runnerId: 'beeline-laptop', hostname: 'DESKTOP-DL0S000' },
        strata: { state: 'running', installed: true, autoStartEnabled: true },
      })),
    };

    registerStrataRoutes(app, {
      runnerHub: mockRunnerHub as never,
      telemetryStore: new StrataTelemetryStore(),
      proxyTokenSecret: 'test-strata-proxy-secret-32-bytes!',
      providerStore,
    });

    const res = await app.inject({
      method: 'PUT',
      url: '/api/strata/beeline-laptop/default/config',
      payload: { idleStopMinutes: 15 },
    });
    expect(res.statusCode).toBe(200);
    expect((await providerStore.getById(target.id))?.enabled).toBe(true);
  });

  it('auto-disables providers pinned to a removed Strata model', async () => {
    const app = Fastify();
    servers.push(app);
    const providerStore = new InMemoryProviderAccountStore(randomBytes(32));
    const qwen = await seedProvider(providerStore, { id: 'strata-qwen', modelId: 'qwen4-35b' });
    const llama = await seedProvider(providerStore, { id: 'strata-llama', modelId: 'llama3-70b' });

    const mockRunnerHub = {
      listStrataInstances: () => [],
      setStrataTelemetryViewers: vi.fn(),
      strataHttpRequest: vi.fn(),
      removeStrataModel: vi.fn(async () => ({
        type: 'strata_job_action_result' as const,
        requestId: 'rm-1',
        runnerId: 'beeline-laptop',
        instanceId: 'default',
        ok: true,
      })),
    };

    registerStrataRoutes(app, {
      runnerHub: mockRunnerHub as never,
      telemetryStore: new StrataTelemetryStore(),
      proxyTokenSecret: 'test-strata-proxy-secret-32-bytes!',
      providerStore,
    });

    const res = await app.inject({
      method: 'DELETE',
      url: '/api/strata/beeline-laptop/default/models/qwen4-35b',
    });
    expect(res.statusCode).toBe(200);
    expect((await providerStore.getById(qwen.id))?.enabled).toBe(false);
    expect((await providerStore.getById(llama.id))?.enabled).toBe(true);
  });
});

describe('registerStrataRoutes proxy 502 diagnostics', () => {
  const servers: Array<ReturnType<typeof Fastify>> = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const srv = servers.pop();
      if (srv) {
        await srv.close();
      }
    }
  });

  it('logs strata_proxy_upstream_error with the runner-side error when the tunnel fails', async () => {
    const warnLines: Array<Record<string, unknown>> = [];
    const app = Fastify({
      logger: {
        level: 'warn',
        stream: {
          write: (line: string) => {
            try {
              warnLines.push(JSON.parse(line) as Record<string, unknown>);
            } catch {
              // non-JSON log lines are irrelevant here
            }
          },
        },
      },
    });
    servers.push(app);

    const upstreamError =
      'Strata loopback request failed (http://127.0.0.1:8080/v1/models): fetch failed (ECONNREFUSED 127.0.0.1:8080)';
    const mockRunnerHub = {
      listStrataInstances: () => [],
      setStrataTelemetryViewers: vi.fn(),
      strataHttpRequest: vi.fn((params: {
        onEnd: (result: { durationMs: number; error?: string | null }) => void;
      }) => {
        params.onEnd({ durationMs: 17, error: upstreamError });
        return { abort: () => {} };
      }),
    };

    registerStrataRoutes(app, {
      runnerHub: mockRunnerHub as never,
      telemetryStore: new StrataTelemetryStore(),
      proxyTokenSecret: 'test-strata-proxy-secret-32-bytes!',
    });

    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const token = createStrataProxyToken('test-strata-proxy-secret-32-bytes!', {
      runnerId: 'Beeline Laptop',
      instanceId: 'default',
      sessionId: 'sess-1',
      turnId: 'turn-1',
    });

    const response = await fetch(`${address}/api/strata/proxy/Beeline%20Laptop/default/v1/models`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(response.status).toBe(502);
    const body = (await response.json()) as { error: { message: string } };
    expect(body.error.message).toContain('ECONNREFUSED');

    expect(warnLines).toContainEqual(
      expect.objectContaining({
        event: 'strata_proxy_upstream_error',
        runnerId: 'Beeline Laptop',
        instanceId: 'default',
        method: 'GET',
        error: upstreamError,
      }),
    );
  });
});
