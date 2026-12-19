import { randomBytes } from 'node:crypto';
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InMemoryProviderAccountStore } from '../routing/provider-store.js';
import type { CreateProviderBody } from '../routing/provider-store.js';
import { ProviderConcurrencyLimiter } from '../routing/provider-concurrency.js';
import { QuotaHealthTracker } from '../routing/quota-health.js';
import { InMemoryUsageLedgerStore } from '../routing/usage-store.js';
import type { RunnerDispatcher } from '../runner/runner-hub.js';
import type { AuthenticatedUser } from '../security/auth.js';
import { registerOpenAiV1Routes } from './openai-v1.js';

interface MockInstanceStatus {
  instanceId: string;
  state: string;
  installed: boolean;
  autoStartEnabled: boolean;
  switchOnRequest: boolean;
  preset: string | null;
  modelId: string | null;
  availableModels: string[];
  installedModels: Array<{ id: string; ready?: boolean; missingFiles?: string[] }>;
  bindOk: boolean;
  lastError: string | null;
}

interface MockTunnelResponse {
  status?: number;
  headers?: Record<string, string>;
  chunks?: string[];
  error?: string | null;
  record?: { promptTokens?: number; outputTokens?: number } | null;
}

interface MockDispatcherOptions {
  instances?: Record<string, MockInstanceStatus>;
  tunnel?: (params: {
    runnerId: string;
    instanceId: string;
    path: string;
    bodyBase64?: string;
  }) => MockTunnelResponse;
  controlOk?: boolean;
  /** Invoked synchronously when a start/switch_model control RPC is issued. */
  onControl?: (params: Record<string, unknown>) => void;
  /**
   * When true, tunnel calls are not auto-driven: the test receives the raw
   * onHead/onChunk/onEnd callbacks via `heldTunnels` and drives them itself
   * (needed for client-disconnect and keepalive scenarios).
   */
  tunnelHold?: boolean;
}

interface HeldTunnelCallbacks {
  onHead: (status: number, headers: Record<string, string>) => void;
  onChunk: (chunk: Buffer) => void;
  onEnd: (result: { durationMs: number; record?: unknown; error?: string | null }) => void;
  /** Last abort reason passed to the tunnel handle, if aborted. */
  abortedWith: string | null;
}

interface RecordedTunnelCall {
  runnerId: string;
  instanceId: string;
  method: string;
  path: string;
  headers: Record<string, string>;
  body: Record<string, unknown> | null;
}

function createMockDispatcher(options: MockDispatcherOptions = {}) {
  const instances = options.instances ?? {};
  const controlCalls: Array<Record<string, unknown>> = [];
  const tunnelCalls: RecordedTunnelCall[] = [];
  const activityCalls: string[] = [];
  const heldTunnels: HeldTunnelCallbacks[] = [];

  const dispatcher = {
    findStrataRunnerForInstance: (runnerId: string, instanceId: string) => {
      const status = instances[`${runnerId}/${instanceId}`];
      if (!status) return null;
      return {
        runnerId,
        hostname: runnerId,
        strataInstances: [status],
        strata: instanceId === 'default' ? status : null,
      };
    },
    controlStrata: vi.fn(async (params: Record<string, unknown>) => {
      controlCalls.push(params);
      options.onControl?.(params);
      const ok = options.controlOk !== false;
      return {
        ok,
        runner: { runnerId: params.runnerId, hostname: params.runnerId },
        strata: { bindOk: ok, lastError: ok ? null : 'simulated control failure' },
        ...(ok ? {} : { error: 'simulated control failure' }),
        durationMs: 5,
      };
    }),
    strataHttpRequest: vi.fn(
      (params: {
        runnerId: string;
        instanceId: string;
        method: string;
        path: string;
        headers?: Record<string, string>;
        bodyBase64?: string;
        onHead: (status: number, headers: Record<string, string>) => void;
        onChunk: (chunk: Buffer) => void;
        onEnd: (result: { durationMs: number; record?: unknown; error?: string | null }) => void;
      }) => {
        tunnelCalls.push({
          runnerId: params.runnerId,
          instanceId: params.instanceId,
          method: params.method,
          path: params.path,
          headers: params.headers ?? {},
          body: params.bodyBase64
            ? (JSON.parse(Buffer.from(params.bodyBase64, 'base64').toString('utf8')) as Record<
                string,
                unknown
              >)
            : null,
        });
        const response =
          options.tunnel?.({
            runnerId: params.runnerId,
            instanceId: params.instanceId,
            path: params.path,
            ...(params.bodyBase64 !== undefined ? { bodyBase64: params.bodyBase64 } : {}),
          }) ?? { status: 200, chunks: ['{}'] };

        if (options.tunnelHold) {
          // Test-driven mode: expose the raw callbacks so the test can emit
          // head/chunks/end (or abort) at precise moments.
          const held: HeldTunnelCallbacks = {
            onHead: params.onHead,
            onChunk: params.onChunk,
            onEnd: params.onEnd,
            abortedWith: null,
          };
          heldTunnels.push(held);
          return {
            abort: (reason?: string) => {
              held.abortedWith = reason ?? 'Aborted';
              params.onEnd({ durationMs: 0, error: reason ?? 'Aborted' });
            },
          };
        }

        const timer = setTimeout(() => {
          // Transport failure before any response head (e.g. ECONNREFUSED on
          // the runner's loopback): mirror the real tunnel, which never fires
          // onHead in this case.
          if (response.error && (response.chunks?.length ?? 0) === 0) {
            params.onEnd({ durationMs: 0, error: response.error });
            return;
          }
          const status = response.status ?? 200;
          params.onHead(status, {
            'content-type': 'application/json',
            connection: 'close',
            ...(response.headers ?? {}),
          });
          for (const chunk of response.chunks ?? []) {
            params.onChunk(Buffer.from(chunk, 'utf8'));
          }
          params.onEnd({ durationMs: 12, ...(response.record ? { record: response.record } : {}), error: response.error ?? null });
        }, 5);
        return {
          abort: (reason?: string) => {
            clearTimeout(timer);
            params.onEnd({ durationMs: 0, error: reason ?? 'Aborted' });
          },
        };
      },
    ),
    markStrataActivity: vi.fn((runnerId: string, delta: number, instanceId?: string) => {
      activityCalls.push(`${runnerId}:${delta}:${instanceId ?? ''}`);
    }),
  };

  return {
    dispatcher: dispatcher as unknown as RunnerDispatcher,
    controlCalls,
    tunnelCalls,
    activityCalls,
    heldTunnels,
    controlStrataMock: dispatcher.controlStrata,
  };
}

function runningInstance(modelId: string, extra: Partial<MockInstanceStatus> = {}): MockInstanceStatus {
  return {
    instanceId: 'default',
    state: 'running',
    installed: true,
    autoStartEnabled: true,
    switchOnRequest: true,
    preset: modelId,
    modelId,
    availableModels: [modelId],
    installedModels: [{ id: modelId, ready: true, missingFiles: [] }],
    bindOk: true,
    lastError: null,
    ...extra,
  };
}

async function createStrataProvider(
  store: InMemoryProviderAccountStore,
  overrides: Partial<CreateProviderBody> & { id: string },
) {
  return store.create({
    name: overrides.id,
    kind: 'strata',
    harnessType: 'claude',
    modelId: 'qwen4-35b',
    commandPrefix: [],
    strataRunnerId: 'gpu-node-01',
    strataInstanceId: 'default',
    scheduleJson: [],
    quotaConfigJson: {},
    enabled: true,
    ...overrides,
  });
}

describe('registerOpenAiV1Routes', () => {
  const servers: Array<ReturnType<typeof Fastify>> = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const srv = servers.pop();
      if (srv) {
        await srv.close();
      }
    }
  });

  interface SetupOptions {
    providers?: Array<Partial<CreateProviderBody> & { id: string }>;
    instances?: Record<string, MockInstanceStatus>;
    tunnel?: MockDispatcherOptions['tunnel'];
    controlOk?: boolean;
    queueTimeoutMs?: number;
    user?: AuthenticatedUser;
    withQuotaHealth?: boolean;
    captureLogs?: Array<Record<string, unknown>>;
    tunnelHold?: boolean;
    sseKeepaliveIntervalMs?: number;
    streamHeadSilentWarnMs?: number;
    /** Observes control RPCs together with the limiter's live slot counts. */
    onControl?: (params: Record<string, unknown>, concurrency: ProviderConcurrencyLimiter) => void;
  }

  const setup = async (options: SetupOptions = {}) => {
    const app = Fastify(
      options.captureLogs
        ? {
            logger: {
              level: 'warn',
              stream: {
                write: (chunk: string) => {
                  for (const line of chunk.split('\n')) {
                    if (!line.trim()) continue;
                    try {
                      options.captureLogs!.push(JSON.parse(line) as Record<string, unknown>);
                    } catch {
                      // ignore
                    }
                  }
                },
              },
            },
          }
        : undefined,
    );
    servers.push(app);
    const providerStore = new InMemoryProviderAccountStore(randomBytes(32));
    for (const provider of options.providers ?? []) {
      await createStrataProvider(providerStore, provider);
    }
    const usageStore = new InMemoryUsageLedgerStore();
    const providerConcurrency = new ProviderConcurrencyLimiter();
    const quotaHealth = options.withQuotaHealth
      ? new QuotaHealthTracker(providerStore)
      : undefined;
    const mock = createMockDispatcher({
      ...(options.instances ? { instances: options.instances } : {}),
      ...(options.tunnel ? { tunnel: options.tunnel } : {}),
      ...(options.controlOk !== undefined ? { controlOk: options.controlOk } : {}),
      ...(options.tunnelHold !== undefined ? { tunnelHold: options.tunnelHold } : {}),
      ...(options.onControl
        ? { onControl: (params: Record<string, unknown>) => options.onControl!(params, providerConcurrency) }
        : {}),
    });
    if (options.user) {
      const user = options.user;
      app.addHook('onRequest', async (request) => {
        request.user = user;
      });
    }
    registerOpenAiV1Routes(app, {
      providerStore,
      runnerHub: mock.dispatcher,
      providerConcurrency,
      usageStore,
      ...(quotaHealth ? { quotaHealth } : {}),
      ...(options.queueTimeoutMs !== undefined ? { queueTimeoutMs: options.queueTimeoutMs } : {}),
      ...(options.sseKeepaliveIntervalMs !== undefined
        ? { sseKeepaliveIntervalMs: options.sseKeepaliveIntervalMs }
        : {}),
      ...(options.streamHeadSilentWarnMs !== undefined
        ? { streamHeadSilentWarnMs: options.streamHeadSilentWarnMs }
        : {}),
    });
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    return { app, address, providerStore, usageStore, providerConcurrency, quotaHealth, ...mock };
  };

  const post = async (
    address: string,
    path: string,
    body: Record<string, unknown>,
    headers: Record<string, string> = {},
  ) =>
    fetch(`${address}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });

  // -------------------------------------------------------------------
  // GET /v1/models
  // -------------------------------------------------------------------

  it('lists provider and installed instance models in OpenAI format', async () => {
    const { address } = await setup({
      providers: [{ id: 'strata-main', modelId: 'qwen4-35b' }],
      instances: {
        'gpu-node-01/default': runningInstance('qwen4-35b', {
          availableModels: ['qwen4-35b', 'llama3-8b'],
          installedModels: [
            { id: 'qwen4-35b', ready: true, missingFiles: [] },
            { id: 'llama3-8b', ready: true, missingFiles: [] },
            { id: 'broken-model', ready: false, missingFiles: ['shard.bin'] },
          ],
        }),
      },
    });

    const res = await fetch(`${address}/v1/models`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      object: string;
      data: Array<{ id: string; object: string; owned_by: string }>;
    };
    expect(body.object).toBe('list');
    const ids = body.data.map((m) => m.id);
    expect(ids).toContain('qwen4-35b');
    expect(ids).toContain('llama3-8b');
    // Unready installs (missing files) are not advertised.
    expect(ids).not.toContain('broken-model');
    expect(body.data[0]!.object).toBe('model');
    expect(body.data[0]!.owned_by).toBe('agentmesh');
  });

  it('applies the API key model allowlist to /v1/models', async () => {
    const { address } = await setup({
      providers: [{ id: 'strata-main', modelId: 'qwen4-35b' }],
      instances: {
        'gpu-node-01/default': runningInstance('qwen4-35b', {
          availableModels: ['qwen4-35b', 'llama3-8b'],
          installedModels: [
            { id: 'qwen4-35b', ready: true, missingFiles: [] },
            { id: 'llama3-8b', ready: true, missingFiles: [] },
          ],
        }),
      },
      user: {
        subject: 'api-key:k1',
        authMethod: 'api_key',
        apiKey: {
          id: 'k1',
          name: 'Scoped',
          allowedProviderIds: null,
          allowedModels: ['llama3-8b'],
        },
      },
    });

    const res = await fetch(`${address}/v1/models`);
    const body = (await res.json()) as { data: Array<{ id: string }> };
    expect(body.data.map((m) => m.id)).toEqual(['llama3-8b']);
  });

  // -------------------------------------------------------------------
  // POST /v1/chat/completions — buffered passthrough
  // -------------------------------------------------------------------

  it('tunnels buffered chat completions and records usage with a null session', async () => {
    const responseBody = {
      id: 'chatcmpl-1',
      object: 'chat.completion',
      choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 11, completion_tokens: 3, total_tokens: 14 },
    };
    const ctx = await setup({
      providers: [{ id: 'strata-main', modelId: 'qwen4-35b' }],
      instances: { 'gpu-node-01/default': runningInstance('qwen4-35b') },
      tunnel: () => ({ status: 200, chunks: [JSON.stringify(responseBody)] }),
    });

    const res = await post(ctx.address, '/v1/chat/completions', {
      model: 'qwen4-35b',
      messages: [{ role: 'user', content: 'hello' }],
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(responseBody);

    expect(ctx.tunnelCalls).toHaveLength(1);
    expect(ctx.tunnelCalls[0]!.path).toBe('/v1/chat/completions');
    expect(ctx.tunnelCalls[0]!.body).toMatchObject({
      model: 'qwen4-35b',
      messages: [{ role: 'user', content: 'hello' }],
    });

    const entries = await ctx.usageStore.list();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      sessionId: null,
      providerId: 'strata-main',
      modelId: 'qwen4-35b',
      phase: 'chat',
      inputTokens: 11,
      outputTokens: 3,
      outcome: 'success',
    });

    // GPU slot released + activity marked up then down.
    expect(ctx.providerConcurrency.getActiveCounts().get('strata-main') ?? 0).toBe(0);
    expect(ctx.activityCalls).toEqual(['gpu-node-01:1:default', 'gpu-node-01:-1:default']);
  });

  it('applies the provider thinking-level override to forwarded bodies', async () => {
    const ctx = await setup({
      providers: [{ id: 'strata-main', modelId: 'qwen4-35b', thinkingLevel: 'off' }],
      instances: { 'gpu-node-01/default': runningInstance('qwen4-35b') },
      tunnel: () => ({
        status: 200,
        chunks: [JSON.stringify({ usage: { prompt_tokens: 1, completion_tokens: 1 } })],
      }),
    });

    await post(ctx.address, '/v1/chat/completions', {
      model: 'qwen4-35b',
      messages: [{ role: 'user', content: 'hi' }],
    });

    expect(ctx.tunnelCalls[0]!.body).toMatchObject({
      reasoning_effort: 'none',
      chat_template_kwargs: { enable_thinking: false },
    });
  });

  // -------------------------------------------------------------------
  // POST /v1/chat/completions — streaming passthrough
  // -------------------------------------------------------------------

  it('streams SSE chunks through and extracts usage from the final frame', async () => {
    const frame = (delta: Record<string, unknown>, usage?: unknown) =>
      `data: ${JSON.stringify({ choices: [delta], ...(usage ? { usage } : {}) })}\n\n`;
    const ctx = await setup({
      providers: [{ id: 'strata-main', modelId: 'qwen4-35b' }],
      instances: { 'gpu-node-01/default': runningInstance('qwen4-35b') },
      tunnel: () => ({
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
        chunks: [
          frame({ index: 0, delta: { role: 'assistant', content: 'Hel' } }),
          frame({ index: 0, delta: { content: 'lo' } }),
          frame({ index: 0, delta: {}, finish_reason: 'stop' }, {
            prompt_tokens: 21,
            completion_tokens: 5,
            total_tokens: 26,
          }),
          'data: [DONE]\n\n',
        ],
      }),
    });

    const res = await post(ctx.address, '/v1/chat/completions', {
      model: 'qwen4-35b',
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const text = await res.text();
    expect(text).toContain('Hel');
    expect(text).toContain('data: [DONE]');

    const entries = await ctx.usageStore.list();
    expect(entries[0]).toMatchObject({
      inputTokens: 21,
      outputTokens: 5,
      outcome: 'success',
    });
  });

  // -------------------------------------------------------------------
  // Readiness: auto-start, model switch, and refusals
  // -------------------------------------------------------------------

  it('auto-starts a stopped instance before tunneling', async () => {
    const ctx = await setup({
      providers: [{ id: 'strata-main', modelId: 'qwen4-35b' }],
      instances: {
        'gpu-node-01/default': runningInstance('qwen4-35b', {
          state: 'stopped',
          modelId: null,
          preset: null,
        }),
      },
      tunnel: () => ({ status: 200, chunks: ['{}'] }),
    });

    const res = await post(ctx.address, '/v1/chat/completions', {
      model: 'qwen4-35b',
      messages: [],
    });
    expect(res.status).toBe(200);
    expect(ctx.controlCalls).toHaveLength(1);
    expect(ctx.controlCalls[0]).toMatchObject({
      runnerId: 'gpu-node-01',
      instanceId: 'default',
      action: 'start',
      model: 'qwen4-35b',
      reason: 'auto_start',
    });
    expect(ctx.tunnelCalls).toHaveLength(1);
  });

  it('switches the loaded model on demand when the target is installed', async () => {
    const ctx = await setup({
      providers: [{ id: 'strata-main', modelId: 'qwen4-35b' }],
      instances: {
        'gpu-node-01/default': runningInstance('other-model', {
          preset: 'other-model',
          availableModels: ['other-model', 'qwen4-35b'],
          installedModels: [
            { id: 'other-model', ready: true, missingFiles: [] },
            { id: 'qwen4-35b', ready: true, missingFiles: [] },
          ],
        }),
      },
      tunnel: () => ({ status: 200, chunks: ['{}'] }),
    });

    const res = await post(ctx.address, '/v1/chat/completions', {
      model: 'qwen4-35b',
      messages: [],
    });
    expect(res.status).toBe(200);
    expect(ctx.controlCalls).toHaveLength(1);
    expect(ctx.controlCalls[0]).toMatchObject({
      action: 'switch_model',
      model: 'qwen4-35b',
    });
  });

  it('refuses model switches when the instance disables switchOnRequest', async () => {
    const ctx = await setup({
      providers: [{ id: 'strata-main', modelId: 'qwen4-35b' }],
      instances: {
        'gpu-node-01/default': runningInstance('other-model', {
          switchOnRequest: false,
          availableModels: ['other-model', 'qwen4-35b'],
          installedModels: [
            { id: 'other-model', ready: true, missingFiles: [] },
            { id: 'qwen4-35b', ready: true, missingFiles: [] },
          ],
        }),
      },
      tunnel: () => ({ status: 200, chunks: ['{}'] }),
    });

    const res = await post(ctx.address, '/v1/chat/completions', {
      model: 'qwen4-35b',
      messages: [],
    });
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('strata_switch_on_request_disabled');
    expect(ctx.tunnelCalls).toHaveLength(0);
  });

  it('returns 503 and records a failure when auto-start fails', async () => {
    const ctx = await setup({
      providers: [{ id: 'strata-main', modelId: 'qwen4-35b' }],
      instances: {
        'gpu-node-01/default': runningInstance('qwen4-35b', { state: 'stopped' }),
      },
      controlOk: false,
      withQuotaHealth: true,
    });

    const res = await post(ctx.address, '/v1/chat/completions', {
      model: 'qwen4-35b',
      messages: [],
    });
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('strata_start_failed');
    expect(ctx.tunnelCalls).toHaveLength(0);

    await vi.waitFor(async () => {
      const provider = await ctx.providerStore.getById('strata-main');
      expect(provider?.healthState).toBe('cooldown');
    });
  });

  // -------------------------------------------------------------------
  // Request validation, scoping, and errors
  // -------------------------------------------------------------------

  it('404s unknown models and models outside the key allowlist', async () => {
    const { address } = await setup({
      providers: [{ id: 'strata-main', modelId: 'qwen4-35b' }],
      instances: { 'gpu-node-01/default': runningInstance('qwen4-35b') },
    });

    const unknown = await post(address, '/v1/chat/completions', {
      model: 'gpt-9000',
      messages: [],
    });
    expect(unknown.status).toBe(404);
    expect(((await unknown.json()) as { error: { code: string } }).error.code).toBe(
      'model_not_found',
    );

    const missingModel = await post(address, '/v1/chat/completions', { messages: [] });
    expect(missingModel.status).toBe(400);
  });

  it('404s models excluded by the key provider allowlist', async () => {
    const ctx = await setup({
      providers: [{ id: 'strata-main', modelId: 'qwen4-35b' }],
      instances: { 'gpu-node-01/default': runningInstance('qwen4-35b') },
      user: {
        subject: 'api-key:k1',
        authMethod: 'api_key',
        apiKey: {
          id: 'k1',
          name: 'Scoped',
          allowedProviderIds: ['some-other-provider'],
          allowedModels: null,
        },
      },
    });

    const res = await post(ctx.address, '/v1/chat/completions', {
      model: 'qwen4-35b',
      messages: [],
    });
    expect(res.status).toBe(404);
    expect(ctx.tunnelCalls).toHaveLength(0);
  });

  it('skips cooled-down providers with a 503 instead of a 404', async () => {
    const ctx = await setup({
      providers: [{ id: 'strata-main', modelId: 'qwen4-35b' }],
      instances: { 'gpu-node-01/default': runningInstance('qwen4-35b') },
    });
    await ctx.providerStore.updateHealth('strata-main', {
      healthState: 'cooldown',
      cooldownUntil: new Date(Date.now() + 600_000),
      lastError: 'simulated cooldown',
    });

    const res = await post(ctx.address, '/v1/chat/completions', {
      model: 'qwen4-35b',
      messages: [],
    });
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
      'strata_providers_unavailable',
    );
  });

  it('passes through upstream 4xx bodies without recording a provider failure', async () => {
    const ctx = await setup({
      providers: [{ id: 'strata-main', modelId: 'qwen4-35b' }],
      instances: { 'gpu-node-01/default': runningInstance('qwen4-35b') },
      tunnel: () => ({
        status: 400,
        chunks: [JSON.stringify({ error: { message: 'context length exceeded' } })],
      }),
      withQuotaHealth: true,
    });

    const res = await post(ctx.address, '/v1/chat/completions', {
      model: 'qwen4-35b',
      messages: [],
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: { message: 'context length exceeded' } });

    const provider = await ctx.providerStore.getById('strata-main');
    expect(provider?.healthState).toBe('healthy');
    const entries = await ctx.usageStore.list();
    expect(entries[0]?.outcome).toBe('error');
  });

  it('returns an OpenAI-format 502 when the tunnel fails before the head', async () => {
    const ctx = await setup({
      providers: [{ id: 'strata-main', modelId: 'qwen4-35b' }],
      instances: { 'gpu-node-01/default': runningInstance('qwen4-35b') },
      tunnel: () => ({ error: 'ECONNREFUSED 127.0.0.1:8080' }),
      withQuotaHealth: true,
    });

    const res = await post(ctx.address, '/v1/chat/completions', {
      model: 'qwen4-35b',
      messages: [],
    });
    expect(res.status).toBe(502);
    const body = (await res.json()) as { error: { message: string; type: string; code: string } };
    expect(body.error.code).toBe('upstream_error');
    expect(body.error.message).toContain('ECONNREFUSED');

    await vi.waitFor(async () => {
      const provider = await ctx.providerStore.getById('strata-main');
      expect(provider?.healthState).toBe('cooldown');
    });
    const entries = await ctx.usageStore.list();
    expect(entries[0]?.outcome).toBe('error');
    expect(ctx.providerConcurrency.getActiveCounts().get('strata-main') ?? 0).toBe(0);
  });

  // -------------------------------------------------------------------
  // Concurrency limiting
  // -------------------------------------------------------------------

  it('429s with an OpenAI error envelope when the GPU slot queue times out', async () => {
    const ctx = await setup({
      providers: [{ id: 'strata-main', modelId: 'qwen4-35b', maxConcurrentTurns: 1 }],
      instances: { 'gpu-node-01/default': runningInstance('qwen4-35b') },
      tunnel: () => ({ status: 200, chunks: ['{}'] }),
      queueTimeoutMs: 40,
    });

    // Occupy the only slot with a simulated agent turn.
    const blocker = ctx.providerConcurrency.tryAcquire('strata-main', 1, 'agent-turn-1');
    expect(blocker).not.toBeNull();

    const res = await post(ctx.address, '/v1/chat/completions', {
      model: 'qwen4-35b',
      messages: [],
    });
    expect(res.status).toBe(429);
    const body = (await res.json()) as { error: { type: string; code: string } };
    expect(body.error.type).toBe('rate_limit_error');
    expect(body.error.code).toBe('capacity_exceeded');
    expect(ctx.tunnelCalls).toHaveLength(0);

    blocker!.release();
    // Slot is reusable after release.
    const after = ctx.providerConcurrency.tryAcquire('strata-main', 1, 'after');
    expect(after).not.toBeNull();
    after!.release();
  });

  it('holds the GPU slot for the duration of the wake control RPC', async () => {
    let activeDuringControl = -1;
    const ctx = await setup({
      providers: [{ id: 'strata-main', modelId: 'qwen4-35b', maxConcurrentTurns: 1 }],
      instances: {
        'gpu-node-01/default': runningInstance('qwen4-35b', {
          state: 'stopped',
          modelId: null,
          preset: null,
        }),
      },
      tunnel: () => ({ status: 200, chunks: ['{}'] }),
      onControl: (_params, concurrency) => {
        activeDuringControl = concurrency.getActiveCounts().get('strata-main') ?? 0;
      },
    });

    const res = await post(ctx.address, '/v1/chat/completions', {
      model: 'qwen4-35b',
      messages: [],
    });
    expect(res.status).toBe(200);
    // The start RPC must run while the request owns the GPU slot.
    expect(activeDuringControl).toBe(1);
  });

  it('never issues switch_model while the GPU slot is held by an agent turn', async () => {
    const ctx = await setup({
      providers: [{ id: 'strata-main', modelId: 'qwen4-35b', maxConcurrentTurns: 1 }],
      instances: {
        // Serving a different model, so readiness would switch_model.
        'gpu-node-01/default': runningInstance('other-model', {
          preset: 'other-model',
          availableModels: ['other-model', 'qwen4-35b'],
          installedModels: [
            { id: 'other-model', ready: true, missingFiles: [] },
            { id: 'qwen4-35b', ready: true, missingFiles: [] },
          ],
        }),
      },
      tunnel: () => ({ status: 200, chunks: ['{}'] }),
      queueTimeoutMs: 40,
    });

    // An agent turn owns the only slot; the /v1 request must queue and 429
    // without ever touching the instance.
    const blocker = ctx.providerConcurrency.tryAcquire('strata-main', 1, 'agent-turn-1');
    expect(blocker).not.toBeNull();

    const res = await post(ctx.address, '/v1/chat/completions', {
      model: 'qwen4-35b',
      messages: [],
    });
    expect(res.status).toBe(429);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
      'capacity_exceeded',
    );
    expect(ctx.controlCalls).toHaveLength(0);
    expect(ctx.tunnelCalls).toHaveLength(0);

    blocker!.release();
  });

  it('releases the GPU slot when readiness fails after acquiring it', async () => {
    const ctx = await setup({
      providers: [{ id: 'strata-main', modelId: 'qwen4-35b', maxConcurrentTurns: 1 }],
      instances: { 'gpu-node-01/default': runningInstance('qwen4-35b', { state: 'stopped' }) },
      controlOk: false,
      queueTimeoutMs: 50,
    });

    const res = await post(ctx.address, '/v1/chat/completions', {
      model: 'qwen4-35b',
      messages: [],
    });
    expect(res.status).toBe(503);
    // Readiness ran (while holding the slot) and failed after the control RPC.
    expect(ctx.controlCalls).toHaveLength(1);
    expect(ctx.providerConcurrency.getActiveCounts().get('strata-main') ?? 0).toBe(0);

    // The slot is reusable afterwards.
    const after = ctx.providerConcurrency.tryAcquire('strata-main', 1, 'after');
    expect(after).not.toBeNull();
    after!.release();
  });

  it('queues and proceeds when the blocking slot is released mid-wait', async () => {
    const ctx = await setup({
      providers: [{ id: 'strata-main', modelId: 'qwen4-35b', maxConcurrentTurns: 1 }],
      instances: { 'gpu-node-01/default': runningInstance('qwen4-35b') },
      tunnel: () => ({ status: 200, chunks: ['{}'] }),
      queueTimeoutMs: 5_000,
    });

    const blocker = ctx.providerConcurrency.tryAcquire('strata-main', 1, 'agent-turn-1');
    expect(blocker).not.toBeNull();
    setTimeout(() => blocker!.release(), 60);

    const res = await post(ctx.address, '/v1/chat/completions', {
      model: 'qwen4-35b',
      messages: [],
    });
    expect(res.status).toBe(200);
    expect(ctx.tunnelCalls).toHaveLength(1);
  });

  // -------------------------------------------------------------------
  // Other endpoints
  // -------------------------------------------------------------------

  it('passes through /v1/completions and /v1/embeddings', async () => {
    const ctx = await setup({
      providers: [{ id: 'strata-main', modelId: 'qwen4-35b' }],
      instances: { 'gpu-node-01/default': runningInstance('qwen4-35b') },
      tunnel: () => ({
        status: 200,
        chunks: [JSON.stringify({ usage: { prompt_tokens: 7, total_tokens: 7 } })],
      }),
    });

    const completions = await post(ctx.address, '/v1/completions', {
      model: 'qwen4-35b',
      prompt: 'once upon',
    });
    expect(completions.status).toBe(200);
    expect(ctx.tunnelCalls[0]!.path).toBe('/v1/completions');

    const embeddings = await post(ctx.address, '/v1/embeddings', {
      model: 'qwen4-35b',
      input: 'hello',
    });
    expect(embeddings.status).toBe(200);
    expect(ctx.tunnelCalls[1]!.path).toBe('/v1/embeddings');

    const entries = await ctx.usageStore.list();
    expect(entries).toHaveLength(2);
    expect(entries.every((e) => e.sessionId === null && e.phase === 'chat')).toBe(true);
  });

  // -------------------------------------------------------------------
  // Structured error logging
  // -------------------------------------------------------------------

  it('logs upstream 400 error bodies for both buffered and streaming requests', async () => {
    const logs: Array<Record<string, unknown>> = [];
    const errorPayload = JSON.stringify({
      error: { message: 'Unsupported parameter: reasoning_effort', type: 'invalid_request_error' },
    });
    const ctx = await setup({
      providers: [{ id: 'strata-main', modelId: 'qwen4-35b' }],
      instances: { 'gpu-node-01/default': runningInstance('qwen4-35b') },
      tunnel: () => ({ status: 400, chunks: [errorPayload] }),
      captureLogs: logs,
    });

    const buffered = await post(ctx.address, '/v1/chat/completions', {
      model: 'qwen4-35b',
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(buffered.status).toBe(400);

    const streaming = await post(ctx.address, '/v1/chat/completions', {
      model: 'qwen4-35b',
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(streaming.status).toBe(400);

    const upstreamLogs = logs.filter((entry) => entry.event === 'openai_v1_upstream_error');
    expect(upstreamLogs).toHaveLength(2);
    expect(upstreamLogs[0]).toMatchObject({
      event: 'openai_v1_upstream_error',
      endpoint: '/v1/chat/completions',
      model: 'qwen4-35b',
      providerId: 'strata-main',
      upstreamStatus: 400,
      tunnelError: null,
      stream: false,
      errorBody: errorPayload,
    });
    expect(upstreamLogs[1]).toMatchObject({
      event: 'openai_v1_upstream_error',
      upstreamStatus: 400,
      stream: true,
      errorBody: errorPayload,
    });
  });

  it('logs tunnel transport failures with tunnelError', async () => {
    const logs: Array<Record<string, unknown>> = [];
    const ctx = await setup({
      providers: [{ id: 'strata-main', modelId: 'qwen4-35b' }],
      instances: { 'gpu-node-01/default': runningInstance('qwen4-35b') },
      tunnel: () => ({ error: 'connect ECONNREFUSED 127.0.0.1:18000' }),
      captureLogs: logs,
    });

    const res = await post(ctx.address, '/v1/chat/completions', {
      model: 'qwen4-35b',
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(res.status).toBe(502);

    const upstreamLogs = logs.filter((entry) => entry.event === 'openai_v1_upstream_error');
    expect(upstreamLogs).toHaveLength(1);
    expect(upstreamLogs[0]).toMatchObject({
      event: 'openai_v1_upstream_error',
      endpoint: '/v1/chat/completions',
      model: 'qwen4-35b',
      upstreamStatus: null,
      tunnelError: 'connect ECONNREFUSED 127.0.0.1:18000',
    });
  });

  // -------------------------------------------------------------------
  // Client disconnects, SSE keepalives, and silent-upstream observability
  // -------------------------------------------------------------------

  it('logs client disconnects explicitly without cooling down the provider', async () => {
    const logs: Array<Record<string, unknown>> = [];
    const ctx = await setup({
      providers: [{ id: 'strata-main', modelId: 'qwen4-35b' }],
      instances: { 'gpu-node-01/default': runningInstance('qwen4-35b') },
      tunnelHold: true,
      withQuotaHealth: true,
      captureLogs: logs,
    });

    const ac = new AbortController();
    const resPromise = fetch(`${ctx.address}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'qwen4-35b',
        stream: true,
        messages: [{ role: 'user', content: 'hi' }],
      }),
      signal: ac.signal,
    }).catch((err: unknown) => err);

    await vi.waitFor(() => {
      expect(ctx.heldTunnels).toHaveLength(1);
    });
    const held = ctx.heldTunnels[0]!;
    held.onHead(200, { 'content-type': 'text/event-stream' });
    held.onChunk(Buffer.from('data: {"choices":[{"delta":{"content":"Hel"}}]}\n\n'));

    // Client gives up mid-stream (its own timeout): abort the request.
    ac.abort();
    await resPromise;

    await vi.waitFor(() => {
      expect(held.abortedWith).toBe('Client disconnected');
    });
    await vi.waitFor(() => {
      expect(
        logs.some(
          (entry) =>
            entry.event === 'openai_v1_upstream_error' &&
            entry.tunnelError === 'Client disconnected',
        ),
      ).toBe(true);
    });

    const errorLog = logs.find(
      (entry) =>
        entry.event === 'openai_v1_upstream_error' &&
        entry.tunnelError === 'Client disconnected',
    )!;
    expect(errorLog).toMatchObject({
      headWritten: true,
      stream: true,
    });
    expect((errorLog.bytesToClient as number) ?? 0).toBeGreaterThan(0);
    expect(errorLog.firstByteMs).not.toBeNull();

    // GPU slot released despite the disconnect.
    expect(ctx.providerConcurrency.getActiveCounts().get('strata-main') ?? 0).toBe(0);
    // A flaky client must not put the provider into cooldown.
    const providers = await ctx.providerStore.list();
    expect(providers[0]!.healthState).not.toBe('cooldown');
    // Usage ledger records the abort as cancelled, not error.
    const entries = await ctx.usageStore.list();
    expect(entries[0]).toMatchObject({ outcome: 'cancelled' });
  });

  it('emits SSE keepalive comment frames while a streaming upstream is silent', async () => {
    const ctx = await setup({
      providers: [{ id: 'strata-main', modelId: 'qwen4-35b' }],
      instances: { 'gpu-node-01/default': runningInstance('qwen4-35b') },
      tunnelHold: true,
      sseKeepaliveIntervalMs: 25,
    });

    // Do not await fetch yet: the server only sends response headers when the
    // test drives the held tunnel's onHead.
    const resPromise = fetch(`${ctx.address}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'qwen4-35b',
        stream: true,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });

    await vi.waitFor(() => {
      expect(ctx.heldTunnels).toHaveLength(1);
    });
    const held = ctx.heldTunnels[0]!;
    held.onHead(200, { 'content-type': 'text/event-stream' });
    const res = await resPromise;
    expect(res.status).toBe(200);

    // Upstream goes silent: the first body bytes the client sees must be
    // keepalive comments (SSE clients ignore them per spec).
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(decoder.decode(first.value)).toContain(': agentmesh keepalive');

    // Resume the stream and let it finish.
    held.onChunk(Buffer.from('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n'));
    held.onEnd({ durationMs: 5, record: null, error: null });
    let text = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    expect(text).toContain('data: {"choices":[{"delta":{"content":"hi"}}]}');
  });

  it('warns once when a streaming request gets no upstream response head', async () => {
    const logs: Array<Record<string, unknown>> = [];
    const ctx = await setup({
      providers: [{ id: 'strata-main', modelId: 'qwen4-35b' }],
      instances: { 'gpu-node-01/default': runningInstance('qwen4-35b') },
      tunnelHold: true,
      streamHeadSilentWarnMs: 25,
      captureLogs: logs,
    });

    const resPromise = fetch(`${ctx.address}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'qwen4-35b',
        stream: true,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });

    await vi.waitFor(() => {
      expect(
        logs.some((entry) => entry.event === 'openai_v1_upstream_silent'),
      ).toBe(true);
    });
    const silentLog = logs.find((entry) => entry.event === 'openai_v1_upstream_silent')!;
    expect(silentLog).toMatchObject({
      endpoint: '/v1/chat/completions',
      model: 'qwen4-35b',
      providerId: 'strata-main',
    });

    // Head finally arrives: no further silent warnings, request completes.
    const held = ctx.heldTunnels[0]!;
    held.onHead(200, { 'content-type': 'text/event-stream' });
    held.onEnd({ durationMs: 5, record: null, error: null });
    const res = await resPromise;
    expect(res.status).toBe(200);
    expect(
      logs.filter((entry) => entry.event === 'openai_v1_upstream_silent'),
    ).toHaveLength(1);
  });
});