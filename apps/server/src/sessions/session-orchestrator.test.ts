import { randomBytes } from 'node:crypto';
import type { RunnerTurnEvent, ServerToRunnerMessage } from '@agentmesh/shared';
import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import { InMemoryPushSubscriptionStore, WebPushService } from '../notifications/webpush.js';
import { OpenRouterBalancePoller } from '../routing/quota-health.js';
import type {
  DispatchTurnOptions,
  RunnerCommandResultMessage,
  RunnerDiffResultMessage,
  RunnerDispatcher,
  RunnerTurnResultMessage,
  RunnerWorktreeGcResultMessage,
  ServerDispatchTurnInput,
} from '../runner/runner-hub.js';

interface RecordedDispatch {
  input: ServerDispatchTurnInput;
}

class MockRunnerDispatcher implements RunnerDispatcher {
  readonly dispatches: RecordedDispatch[] = [];
  readonly cancelledTurnIds: string[] = [];
  private handler: (
    input: ServerDispatchTurnInput,
    options?: DispatchTurnOptions,
  ) => Promise<RunnerTurnResultMessage>;

  constructor(
    handler?: (
      input: ServerDispatchTurnInput,
      options?: DispatchTurnOptions,
    ) => Promise<RunnerTurnResultMessage>,
  ) {
    this.handler =
      handler ??
      (async (input) => ({
        type: 'turn_result',
        requestId: 'mock-req',
        sessionId: input.sessionId,
        turnId: input.turnId,
        status: 'completed',
        finalText: `Handled by ${input.accountId}`,
        externalSessionId: `ext-${input.accountId}-1`,
        usage: {
          inputTokens: 120,
          outputTokens: 60,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          estimatedCostUsd: 0.002,
        },
        durationMs: 250,
      }));
  }

  setHandler(
    fn: (
      input: ServerDispatchTurnInput,
      options?: DispatchTurnOptions,
    ) => Promise<RunnerTurnResultMessage>,
  ): void {
    this.handler = fn;
  }

  listRunners() {
    return [
      {
        runnerId: 'mock-runner-1',
        hostname: 'spence-dev',
        platform: 'linux',
        version: '3.0.0',
        capabilities: [
          { harness: 'agy' as const, available: true },
          { harness: 'copilot' as const, available: true },
          { harness: 'claude' as const, available: true },
          { harness: 'codex' as const, available: true },
        ],
        activeTurnIds: [],
        connectedAt: new Date().toISOString(),
        lastHeartbeatAt: new Date().toISOString(),
      },
    ];
  }

  hasOnlineRunner() {
    return true;
  }

  async dispatchTurn(
    input: ServerDispatchTurnInput,
    options?: DispatchTurnOptions,
  ): Promise<RunnerTurnResultMessage> {
    this.dispatches.push({ input });
    return this.handler(input, options);
  }

  async cancelTurn(params: { sessionId: string; turnId: string }): Promise<boolean> {
    this.cancelledTurnIds.push(params.turnId);
    return true;
  }

  async requestDiff(input: { sessionId: string; baseBranch: string }): Promise<RunnerDiffResultMessage> {
    return {
      type: 'diff_result',
      requestId: 'mock-diff',
      sessionId: input.sessionId,
      branchName: 'agentmesh/test',
      baseBranch: input.baseBranch,
      files: [{ path: 'src/index.ts', status: 'modified', additions: 5, deletions: 1 }],
      patch: 'diff --git a/src/index.ts b/src/index.ts\n+console.log("hi");\n',
      truncated: false,
    };
  }

  async requestShipAction(): Promise<RunnerCommandResultMessage> {
    return {
      type: 'command_result',
      requestId: 'mock-cmd',
      command: 'ship',
      exitCode: 0,
      stdout: 'ok',
      stderr: '',
      durationMs: 100,
    };
  }

  async requestWorktreeCleanup(): Promise<RunnerWorktreeGcResultMessage> {
    return {
      type: 'worktree_gc_result',
      requestId: 'mock-gc',
      removedPaths: [],
      keptPaths: [],
      errors: [],
    };
  }
}

function createTestConfig(overrides: Partial<NodeJS.ProcessEnv> = {}) {
  return loadConfig(
    {
      NODE_ENV: 'test',
      MASTER_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
      STATIC_API_KEY: 'test-api-key',
      RUNNER_SHARED_SECRET: 'runner-secret-123',
      ...overrides,
    },
    { warn: () => {} },
  );
}

async function seedStandardRepoAndProviders(
  app: Awaited<ReturnType<typeof buildApp>>,
  headers: Record<string, string>,
) {
  const repoRes = await app.inject({
    method: 'POST',
    url: '/api/repos',
    headers,
    payload: {
      name: 'AgentMesh',
      cloneUrl: 'https://github.com/ckingdon/agent-mesh.git',
      defaultBranch: 'main',
    },
  });
  const repo = repoRes.json().repo;

  const providers = [
    {
      id: 'antigravity',
      name: 'Antigravity',
      harnessType: 'agy',
      modelId: 'claude-opus-4-6',
      credentials: { apiKey: 'agy-secret-key' },
    },
    {
      id: 'copilot',
      name: 'Copilot',
      harnessType: 'copilot',
      modelId: 'claude-sonnet-4-5',
      credentials: { apiKey: 'ghp-copilot-secret' },
      scheduleJson: [
        {
          daysOfWeek: [1, 2, 3, 4, 5],
          startHour: 8,
          startMinute: 0,
          endHour: 17,
          endMinute: 0,
          timezone: 'America/New_York',
        },
      ],
    },
    {
      id: 'spence-qwen',
      name: 'Spence Qwen',
      harnessType: 'claude',
      modelId: 'qwen3-coder-32b',
      baseUrl: 'http://spence.homelab.local:8080/v1',
      credentials: { apiKey: 'qwen-local-key' },
    },
    {
      id: 'openrouter-deepseek',
      name: 'OpenRouter DeepSeek',
      harnessType: 'codex',
      modelId: 'deepseek/deepseek-chat',
      baseUrl: 'https://openrouter.ai/api/v1',
      credentials: { apiKey: 'sk-or-deepseek-secret' },
      quotaConfigJson: { openRouterKeyCheck: true },
    },
  ];

  for (const p of providers) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/providers',
      headers,
      payload: p,
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().provider.hasCredentials).toBe(true);
    expect(JSON.stringify(res.json())).not.toContain('secret');
  }

  return repo;
}

describe('SessionOrchestrator, Auto-Failover, Routes & RunnerHub', () => {
  const headers = { authorization: 'Bearer test-api-key' };

  it('executes a normal turn, persists native session id + artifacts, and uses native resume on turn 2', async () => {
    const mockRunner = new MockRunnerDispatcher(async (input, opts) => {
      await opts?.onEvent?.({
        type: 'assistant_delta',
        sessionId: input.sessionId,
        turnId: input.turnId,
        timestamp: new Date().toISOString(),
        delta: 'Working on it...',
      });
      await opts?.onEvent?.({
        type: 'tool_call',
        sessionId: input.sessionId,
        turnId: input.turnId,
        timestamp: new Date().toISOString(),
        toolCallId: 'tc-1',
        toolName: 'read_file',
        input: { path: 'README.md' },
      });
      await opts?.onEvent?.({
        type: 'tool_result',
        sessionId: input.sessionId,
        turnId: input.turnId,
        timestamp: new Date().toISOString(),
        toolCallId: 'tc-1',
        toolName: 'read_file',
        status: 'completed',
        output: 'ok',
        durationMs: 12,
      });
      await opts?.onEvent?.({
        type: 'artifact_updated',
        sessionId: input.sessionId,
        turnId: input.turnId,
        timestamp: new Date().toISOString(),
        artifactId: 'art-1',
        kind: 'spec',
        title: 'spec.md',
        content: '# Spec\nBuild feature X',
        version: 1,
      });
      return {
        type: 'turn_result',
        requestId: 'req-1',
        sessionId: input.sessionId,
        turnId: input.turnId,
        status: 'completed',
        finalText: `Done by ${input.accountId}`,
        externalSessionId: 'claude-native-sess-42',
        usage: {
          inputTokens: 500,
          outputTokens: 200,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          estimatedCostUsd: 0.004,
        },
        durationMs: 420,
      };
    });

    const app = await buildApp({
      config: createTestConfig(),
      runnerDispatcher: mockRunner,
      now: () => new Date('2026-07-15T14:00:00Z'), // Wed 10am EDT
    });

    const repo = await seedStandardRepoAndProviders(app, headers);

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers,
      payload: {
        repoId: repo.id,
        title: 'Quick chat session',
        mode: 'interactive',
        phase: 'chat',
        initialMessage: 'Explain src/index.ts',
      },
    });
    expect(createRes.statusCode).toBe(201);
    const sessionId = createRes.json().session.id;

    await app.ctx.sessionOrchestrator.waitForSessionIdle(sessionId);

    // First turn dispatched to spence-qwen (local-fast for chat)
    expect(mockRunner.dispatches).toHaveLength(1);
    expect(mockRunner.dispatches[0]!.input.accountId).toBe('spence-qwen');
    expect(mockRunner.dispatches[0]!.input.externalSessionId).toBeNull();
    expect(mockRunner.dispatches[0]!.input.handoffBrief).toBeNull();

    // Artifact persisted & readable via API
    const artRes = await app.inject({
      method: 'GET',
      url: `/api/sessions/${sessionId}/artifacts/spec.md`,
      headers,
    });
    expect(artRes.statusCode).toBe(200);
    expect(artRes.json().artifact.content).toContain('Build feature X');

    // Persisted tool_events consolidate tool_call + tool_result by toolCallId
    const detailRes = await app.inject({
      method: 'GET',
      url: `/api/sessions/${sessionId}`,
      headers,
    });
    expect(detailRes.statusCode).toBe(200);
    const assistantMsg = detailRes
      .json()
      .messages.find((m: { role: string }) => m.role === 'assistant');
    expect(assistantMsg.toolEvents).toHaveLength(1);
    expect(assistantMsg.toolEvents[0]).toMatchObject({
      toolCallId: 'tc-1',
      toolName: 'read_file',
      status: 'completed',
      input: { path: 'README.md' },
      output: 'ok',
      durationMs: 12,
    });

    // Second turn on same provider -> zero-overhead native resume!
    const msg2Res = await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/messages`,
      headers,
      payload: { content: 'Follow-up question' },
    });
    expect(msg2Res.statusCode).toBe(201);
    await app.ctx.sessionOrchestrator.waitForSessionIdle(sessionId);

    expect(mockRunner.dispatches).toHaveLength(2);
    expect(mockRunner.dispatches[1]!.input.accountId).toBe('spence-qwen');
    expect(mockRunner.dispatches[1]!.input.externalSessionId).toBe('claude-native-sess-42');
    expect(mockRunner.dispatches[1]!.input.handoffBrief).toBeNull();

    // Usage rollup recorded both turns
    const usageRes = await app.inject({
      method: 'GET',
      url: '/api/routing/usage',
      headers,
    });
    expect(usageRes.statusCode).toBe(200);
    expect(usageRes.json().usage.totals.successTurns).toBe(2);

    await app.close();
  });

  it('builds a compact cross-harness handoff brief on mid-session model switch', async () => {
    const mockRunner = new MockRunnerDispatcher();
    const app = await buildApp({
      config: createTestConfig(),
      runnerDispatcher: mockRunner,
      now: () => new Date('2026-07-15T14:00:00Z'),
    });

    const repo = await seedStandardRepoAndProviders(app, headers);

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers,
      payload: {
        repoId: repo.id,
        title: 'Refactor auth layer',
        phase: 'chat',
        initialMessage: 'Inspect auth.ts',
      },
    });
    const sessionId = createRes.json().session.id;
    await app.ctx.sessionOrchestrator.waitForSessionIdle(sessionId);

    // Save a living spec.md artifact
    const putArt = await app.inject({
      method: 'PUT',
      url: `/api/sessions/${sessionId}/artifacts/spec.md`,
      headers,
      payload: { kind: 'spec', content: '# Auth Spec\nSupport OIDC + Static Key' },
    });
    expect(putArt.statusCode).toBe(200);

    // Switch mid-session to antigravity (agy harness)
    const switchRes = await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/switch-model`,
      headers,
      payload: { providerId: 'antigravity' },
    });
    expect(switchRes.statusCode).toBe(200);
    expect(switchRes.json().session.routingOverride).toBe('antigravity');

    const events: RunnerTurnEvent[] = [];
    const unsub = app.ctx.sessionEventBus.subscribe(sessionId, (env) => events.push(env.event));

    // Send next turn -> should switch harness and include compact handoff brief
    await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/messages`,
      headers,
      payload: { content: 'Now design the migration plan' },
    });
    await app.ctx.sessionOrchestrator.waitForSessionIdle(sessionId);
    unsub();

    expect(mockRunner.dispatches).toHaveLength(2);
    const secondDispatch = mockRunner.dispatches[1]!.input;
    expect(secondDispatch.accountId).toBe('antigravity');
    expect(secondDispatch.harness).toBe('agy');
    expect(secondDispatch.externalSessionId).toBeNull();
    expect(secondDispatch.handoffBrief).toBeTruthy();
    expect(secondDispatch.handoffBrief!).toContain('claude -> agy');
    expect(secondDispatch.handoffBrief!).toContain('Support OIDC + Static Key');
    expect(Buffer.byteLength(secondDispatch.handoffBrief!, 'utf8')).toBeLessThanOrEqual(4096);
    expect(events.some((e) => e.type === 'model_switched')).toBe(true);

    await app.close();
  });

  it('automatically fails over on 503 from spence-qwen to openrouter-deepseek without user intervention', async () => {
    const mockRunner = new MockRunnerDispatcher(async (input) => {
      if (input.accountId === 'spence-qwen') {
        return {
          type: 'turn_result',
          requestId: 'req-fail',
          sessionId: input.sessionId,
          turnId: input.turnId,
          status: 'failed',
          error: '503 companion offline',
          errorCode: 'companion_offline',
          httpStatus: 503,
          durationMs: 120,
        };
      }
      return {
        type: 'turn_result',
        requestId: 'req-ok',
        sessionId: input.sessionId,
        turnId: input.turnId,
        status: 'completed',
        finalText: 'Recovered seamlessly on DeepSeek!',
        externalSessionId: 'codex-ext-99',
        usage: {
          inputTokens: 300,
          outputTokens: 150,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          estimatedCostUsd: 0.001,
        },
        durationMs: 310,
      };
    });

    const app = await buildApp({
      config: createTestConfig(),
      runnerDispatcher: mockRunner,
      now: () => new Date('2026-07-15T14:00:00Z'),
    });

    const repo = await seedStandardRepoAndProviders(app, headers);
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers,
      payload: {
        repoId: repo.id,
        title: 'Fix CI failure',
        phase: 'ci_fix',
      },
    });
    const sessionId = createRes.json().session.id;

    const events: RunnerTurnEvent[] = [];
    const unsub = app.ctx.sessionEventBus.subscribe(sessionId, (env) => events.push(env.event));

    await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/messages`,
      headers,
      payload: { content: 'Fix the failing vitest suite' },
    });
    await app.ctx.sessionOrchestrator.waitForSessionIdle(sessionId);
    unsub();

    // Dispatched first to spence-qwen (503), then immediately retried on openrouter-deepseek!
    expect(mockRunner.dispatches.map((d) => d.input.accountId)).toEqual([
      'spence-qwen',
      'openrouter-deepseek',
    ]);
    // Second dispatch got cross-harness handoff brief
    expect(mockRunner.dispatches[1]!.input.handoffBrief).toContain('claude -> codex');
    expect(mockRunner.dispatches[1]!.input.handoffBrief).toContain('failover');

    // Emitted inline failover_notice + model_switched + turn_completed
    const failoverEvt = events.find((e) => e.type === 'failover_notice');
    expect(failoverEvt).toBeDefined();
    if (failoverEvt && failoverEvt.type === 'failover_notice') {
      expect(failoverEvt.fromAccountId).toBe('spence-qwen');
      expect(failoverEvt.toAccountId).toBe('openrouter-deepseek');
      expect(failoverEvt.cooldownSeconds).toBe(30);
    }
    expect(events.some((e) => e.type === 'model_switched')).toBe(true);
    expect(events.some((e) => e.type === 'turn_completed')).toBe(true);

    // spence-qwen is now in cooldown
    const qwenProvider = await app.ctx.providerStore.getById('spence-qwen');
    expect(qwenProvider?.healthState).toBe('cooldown');
    expect(qwenProvider?.cooldownUntil).toBeTruthy();

    // Usage ledger recorded 503_failover + success
    const entries = await app.ctx.usageStore.list();
    expect(entries.map((e) => e.outcome).sort()).toEqual(['503_failover', 'success']);

    // Session detail has recovered assistant message & activeProviderId = openrouter-deepseek
    const detail = await app.inject({ method: 'GET', url: `/api/sessions/${sessionId}`, headers });
    expect(detail.json().session.status).toBe('idle');
    expect(detail.json().session.activeProviderId).toBe('openrouter-deepseek');
    expect(detail.json().messages.at(-1).content).toBe('Recovered seamlessly on DeepSeek!');

    // Reset health endpoint restores spence-qwen to healthy
    const resetRes = await app.inject({
      method: 'POST',
      url: '/api/providers/spence-qwen/reset-health',
      headers,
    });
    expect(resetRes.statusCode).toBe(200);
    expect(resetRes.json().provider.healthState).toBe('healthy');

    await app.close();
  });

  it('queues mid-flight steering prompts while running and drains them automatically', async () => {
    let releaseFirstTurn!: () => void;
    const firstTurnGate = new Promise<void>((resolve) => {
      releaseFirstTurn = resolve;
    });

    let callIndex = 0;
    const mockRunner = new MockRunnerDispatcher(async (input) => {
      callIndex += 1;
      if (callIndex === 1) {
        await firstTurnGate;
      }
      return {
        type: 'turn_result',
        requestId: `req-${callIndex}`,
        sessionId: input.sessionId,
        turnId: input.turnId,
        status: 'completed',
        finalText: `Response #${callIndex}: ${input.prompt}`,
        durationMs: 50,
      };
    });

    const app = await buildApp({
      config: createTestConfig(),
      runnerDispatcher: mockRunner,
      now: () => new Date('2026-07-15T14:00:00Z'),
    });

    const repo = await seedStandardRepoAndProviders(app, headers);
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers,
      payload: { repoId: repo.id, title: 'Mid-flight steering test', phase: 'chat' },
    });
    const sessionId = createRes.json().session.id;

    // Turn 1 starts running
    const send1 = await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/messages`,
      headers,
      payload: { content: 'First prompt' },
    });
    expect(send1.statusCode).toBe(201);
    expect(send1.json().queued).toBe(false);

    // Turn 2 sent mid-flight -> accepted & queued instead of rejected!
    const send2 = await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/messages`,
      headers,
      payload: { content: 'Also update unit tests' },
    });
    expect(send2.statusCode).toBe(202);
    expect(send2.json().queued).toBe(true);
    expect(send2.json().session.queuedPrompts).toHaveLength(1);

    // Release turn 1 -> orchestrator automatically drains queued prompt!
    releaseFirstTurn();
    await app.ctx.sessionOrchestrator.waitForSessionIdle(sessionId);

    expect(mockRunner.dispatches).toHaveLength(2);
    expect(mockRunner.dispatches[0]!.input.prompt).toBe('First prompt');
    expect(mockRunner.dispatches[1]!.input.prompt).toBe('Also update unit tests');

    const detail = await app.inject({ method: 'GET', url: `/api/sessions/${sessionId}`, headers });
    expect(detail.json().session.queuedPrompts).toHaveLength(0);
    expect(detail.json().session.status).toBe('idle');

    await app.close();
  });

  it('transitions /grill-me -> Execute in Autopilot with spec.md and sends push only on meaningful events', async () => {
    const pushSendFn = vi.fn().mockResolvedValue({ statusCode: 201 });
    const pushStore = new InMemoryPushSubscriptionStore();
    await pushStore.upsert({
      endpoint: 'https://push.example.com/device-1',
      p256dh: 'key',
      auth: 'auth',
    });
    const webPushService = new WebPushService({
      vapidPublicKey:
        'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U',
      vapidPrivateKey: 'UUxI4O8-FbRouAevSmBQ6o18hgE4nSG3qwvJTfKc-ls',
      store: pushStore,
      sendFn: pushSendFn as unknown as typeof import('web-push').default.sendNotification,
    });

    const mockRunner = new MockRunnerDispatcher(async (input, opts) => {
      if (input.phase === 'grill_me') {
        await opts?.onEvent?.({
          type: 'artifact_updated',
          sessionId: input.sessionId,
          turnId: input.turnId,
          timestamp: new Date().toISOString(),
          artifactId: 'spec-1',
          kind: 'spec',
          title: 'spec.md',
          content: '# Payment Spec\n1. Use Stripe\n2. Add webhook verification',
          version: 1,
        });
      }
      return {
        type: 'turn_result',
        requestId: 'req-grill',
        sessionId: input.sessionId,
        turnId: input.turnId,
        status: 'completed',
        finalText: input.phase === 'grill_me' ? 'What currency defaults?' : 'Implemented Stripe!',
        durationMs: 100,
      };
    });

    const app = await buildApp({
      config: createTestConfig(),
      runnerDispatcher: mockRunner,
      pushSubscriptionStore: pushStore,
      webPushService,
      now: () => new Date('2026-07-15T14:00:00Z'), // Wed 10am EDT
    });

    const repo = await seedStandardRepoAndProviders(app, headers);
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers,
      payload: { repoId: repo.id, title: 'Stripe integration' },
    });
    const sessionId = createRes.json().session.id;

    // 1. Plain interactive message -> NO push notification
    await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/messages`,
      headers,
      payload: { content: 'Hello!' },
    });
    await app.ctx.sessionOrchestrator.waitForSessionIdle(sessionId);
    expect(pushSendFn).toHaveBeenCalledTimes(0);

    // 2. /grill-me slash command -> switches mode & phase to grill_me (heavy tier = antigravity)
    const grillRes = await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/messages`,
      headers,
      payload: { content: '/grill-me Build Stripe checkout flow' },
    });
    expect(grillRes.statusCode).toBe(201);
    expect(grillRes.json().slashCommand).toBe('grill_me');
    await app.ctx.sessionOrchestrator.waitForSessionIdle(sessionId);

    expect(mockRunner.dispatches[1]!.input.phase).toBe('grill_me');
    expect(mockRunner.dispatches[1]!.input.accountId).toBe('antigravity');
    // Waiting for user input -> triggers meaningful push notification!
    expect(pushSendFn).toHaveBeenCalledTimes(1);

    const afterGrill = await app.inject({
      method: 'GET',
      url: `/api/sessions/${sessionId}`,
      headers,
    });
    expect(afterGrill.json().session.status).toBe('waiting_user');

    // 3. Execute in Autopilot -> transitions to autopilot + implement, embeds spec.md!
    const autoRes = await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/autopilot`,
      headers,
      payload: { tier: 'workhorse', prompt: 'Include unit tests' },
    });
    expect(autoRes.statusCode).toBe(202);
    await app.ctx.sessionOrchestrator.waitForSessionIdle(sessionId);

    const autoDispatch = mockRunner.dispatches[2]!.input;
    expect(autoDispatch.mode).toBe('autopilot');
    expect(autoDispatch.phase).toBe('implement');
    expect(autoDispatch.accountId).toBe('copilot'); // workhorse during work hours
    expect(autoDispatch.prompt).toContain('Use Stripe');
    expect(autoDispatch.prompt).toContain('Include unit tests');

    // Autopilot finished -> triggers meaningful push notification!
    expect(pushSendFn).toHaveBeenCalledTimes(2);

    await app.close();
  });

  it('connects runners over /ws/runner, enforces shared secret, updates provider health, and proxies diff', async () => {
    const openRouterFetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        data: { label: 'or-key', usage: 1.5, limit: 20, limit_remaining: 18.5 },
      }),
    });

    const app = await buildApp({
      config: createTestConfig(),
      openRouterPoller: new OpenRouterBalancePoller({
        fetchFn: openRouterFetch as unknown as typeof fetch,
      }),
      now: () => new Date('2026-07-15T14:00:00Z'),
    });

    const repo = await seedStandardRepoAndProviders(app, headers);

    // Reject runner with invalid secret
    const badWs = await app.injectWS('/ws/runner?secret=wrong');
    await new Promise<void>((resolve) => {
      badWs.on('close', (code) => {
        expect(code).toBe(4401);
        resolve();
      });
    });

    // Connect valid runner
    const ws = await app.injectWS('/ws/runner?secret=runner-secret-123');
    ws.send(
      JSON.stringify({
        type: 'runner_hello',
        runnerId: 'runner-spence-1',
        hostname: 'spence',
        platform: 'linux',
        version: '3.0.0',
        capabilities: [
          { harness: 'claude', available: true },
          { harness: 'codex', available: true },
        ],
        activeTurnIds: [],
        timestamp: new Date().toISOString(),
      }),
    );

    // Wait a tick for hello to be processed
    await new Promise((r) => setTimeout(r, 20));
    expect(app.ctx.runnerHub.listRunners()).toHaveLength(1);
    expect(app.ctx.runnerHub.listRunners()[0]?.runnerId).toBe('runner-spence-1');

    // Runner emits provider_health_report marking spence-qwen in cooldown
    ws.send(
      JSON.stringify({
        type: 'provider_health_report',
        runnerId: 'runner-spence-1',
        reports: [
          {
            accountId: 'spence-qwen',
            harness: 'claude',
            healthState: 'cooldown',
            detail: 'Ollama companion offline',
            cooldownSeconds: 60,
            checkedAt: new Date().toISOString(),
          },
        ],
      }),
    );
    await new Promise((r) => setTimeout(r, 30));

    // Check /api/providers/status shows spence-qwen cooldown + OpenRouter live balance!
    const statusRes = await app.inject({
      method: 'GET',
      url: '/api/providers/status',
      headers,
    });
    expect(statusRes.statusCode).toBe(200);
    const statuses = statusRes.json().providers as Array<{
      provider: { id: string; healthState: string };
      inCooldown: boolean;
      openRouterBalance: { remainingUsd: number | null } | null;
    }>;
    const qwenStatus = statuses.find((s) => s.provider.id === 'spence-qwen');
    expect(qwenStatus?.inCooldown).toBe(true);
    const orStatus = statuses.find((s) => s.provider.id === 'openrouter-deepseek');
    expect(orStatus?.openRouterBalance?.remainingUsd).toBe(18.5);

    // Test routing work-hours override endpoint
    const whRes = await app.inject({
      method: 'POST',
      url: '/api/routing/work-hours',
      headers,
      payload: { override: 'force_off' },
    });
    expect(whRes.statusCode).toBe(200);
    expect(whRes.json().workHoursOverride).toBe('force_off');

    // Test GET /api/sessions/:id/diff proxying over WebSocket RPC
    const sessRes = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers,
      payload: { repoId: repo.id, title: 'Diff test' },
    });
    const sessionId = sessRes.json().session.id;

    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8')) as ServerToRunnerMessage;
      if (msg.type === 'request_diff') {
        ws.send(
          JSON.stringify({
            type: 'diff_result',
            requestId: msg.requestId,
            sessionId: msg.sessionId,
            branchName: 'agentmesh/diff',
            baseBranch: msg.baseBranch,
            files: [{ path: 'README.md', status: 'modified', additions: 2, deletions: 0 }],
            patch: '+hello',
            truncated: false,
          }),
        );
      }
    });

    const diffRes = await app.inject({
      method: 'GET',
      url: `/api/sessions/${sessionId}/diff`,
      headers,
    });
    expect(diffRes.statusCode).toBe(200);
    expect(diffRes.json().diff.files).toHaveLength(1);
    expect(diffRes.json().diff.patch).toBe('+hello');

    ws.close();
    await app.close();
  });

  it('streams live SSE events via /api/sessions/:id/stream and supports PUT /api/routing/policy and cancel', async () => {
    const app = await buildApp({
      config: createTestConfig(),
      runnerDispatcher: new MockRunnerDispatcher(),
      sseHeartbeatMs: 60_000,
    });

    const repo = await seedStandardRepoAndProviders(app, headers);

    // Update routing policy
    const putPolicy = await app.inject({
      method: 'PUT',
      url: '/api/routing/policy',
      headers,
      payload: {
        name: 'Custom Policy',
        escalationConfig: { consecutiveFailureThreshold: 3 },
      },
    });
    expect(putPolicy.statusCode).toBe(200);
    expect(putPolicy.json().policy.name).toBe('Custom Policy');
    expect(putPolicy.json().policy.escalationConfig.consecutiveFailureThreshold).toBe(3);

    // Create session & connect real HTTP SSE stream with ?token= query auth
    const sessRes = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers,
      payload: { repoId: repo.id, title: 'SSE Stream Test' },
    });
    const sessionId = sessRes.json().session.id;

    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const controller = new AbortController();

    try {
      const response = await fetch(
        `${address}/api/sessions/${sessionId}/stream?token=test-api-key`,
        { signal: controller.signal },
      );
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('text/event-stream');

      const reader = response.body!.getReader();
      const decoder = new TextDecoder();

      // Read initial connected comment
      const firstChunk = await reader.read();
      expect(decoder.decode(firstChunk.value)).toContain(`: connected ${sessionId}`);

      // Trigger cancel -> publishes turn_cancelled event over SSE
      const cancelRes = await fetch(`${address}/api/sessions/${sessionId}/cancel`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ reason: 'User clicked stop' }),
      });
      expect(cancelRes.status).toBe(200);

      const eventChunk = await reader.read();
      const eventText = decoder.decode(eventChunk.value);
      expect(eventText).toContain('event: turn_cancelled');
      expect(eventText).toContain('User clicked stop');

      controller.abort();
      await reader.cancel().catch(() => {});
    } finally {
      await app.close();
    }
  });

  it('materializes stored attachments into dispatchTurn attachments payload instead of raw S3 storageKeys', async () => {
    const mockRunner = new MockRunnerDispatcher();
    const app = await buildApp({
      config: createTestConfig(),
      runnerDispatcher: mockRunner,
      now: () => new Date('2026-07-15T14:00:00Z'),
    });

    const repo = await seedStandardRepoAndProviders(app, headers);
    const sessRes = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers,
      payload: { repoId: repo.id, title: 'Screenshot attachment dispatch' },
    });
    const sessionId = sessRes.json().session.id;

    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const uploaded = await app.ctx.attachmentStorage.uploadAttachment({
      sessionId,
      filename: 'screenshot.png',
      contentType: 'image/png',
      body: pngBytes,
    });

    const msgRes = await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/messages`,
      headers,
      payload: {
        content: 'Inspect this screenshot',
        attachments: [uploaded],
      },
    });
    expect(msgRes.statusCode).toBe(201);
    await app.ctx.sessionOrchestrator.waitForSessionIdle(sessionId);

    expect(mockRunner.dispatches).toHaveLength(1);
    const dispatched = mockRunner.dispatches[0]!.input;
    expect(dispatched.attachmentPaths).toEqual([]);
    expect(dispatched.attachments).toEqual([
      {
        filename: 'screenshot.png',
        mimeType: 'image/png',
        contentBase64: pngBytes.toString('base64'),
      },
    ]);

    await app.close();
  });

  it('dispatches initial turn when creating a session with attachments even if initialMessage is omitted', async () => {
    const mockRunner = new MockRunnerDispatcher();
    const app = await buildApp({
      config: createTestConfig(),
      runnerDispatcher: mockRunner,
      now: () => new Date('2026-07-15T14:00:00Z'),
    });

    const repo = await seedStandardRepoAndProviders(app, headers);
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const uploaded = await app.ctx.attachmentStorage.uploadAttachment({
      sessionId: 'general',
      filename: 'initial-paste.png',
      contentType: 'image/png',
      body: pngBytes,
    });

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers,
      payload: {
        repoId: repo.id,
        attachments: [uploaded],
      },
    });
    expect(createRes.statusCode).toBe(201);
    const body = createRes.json();
    expect(body.session.title).toBe('Attached: initial-paste.png');
    expect(body.initialDispatch).toBeDefined();

    await app.ctx.sessionOrchestrator.waitForSessionIdle(body.session.id);

    expect(mockRunner.dispatches).toHaveLength(1);
    const dispatched = mockRunner.dispatches[0]!.input;
    expect(dispatched.prompt).toBe('(Attached screenshot)');
    expect(dispatched.attachments).toEqual([
      {
        filename: 'initial-paste.png',
        mimeType: 'image/png',
        contentBase64: pngBytes.toString('base64'),
      },
    ]);

    await app.close();
  });
});
