import { randomBytes } from 'node:crypto';
import type { RunnerTurnEvent, ServerToRunnerMessage } from '@agentmesh/shared';
import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import { InMemoryMcpServerStore } from '../mcp/mcp-server-store.js';
import { InMemoryPushSubscriptionStore, WebPushService } from '../notifications/webpush.js';
import { OpenRouterBalancePoller } from '../routing/quota-health.js';
import { RunnerUnavailableError } from '../runner/runner-hub.js';
import {
  computeEffectiveRequiredLabels,
  selectMessagesForActiveNativeSession,
} from './session-orchestrator.js';
import { verifyMemoryTurnToken } from '../memories/memory-token.js';
import { deriveSubkey } from '../security/crypto.js';
import { stripNullBytes } from './session-store.js';
import type {
  DispatchTurnOptions,
  RunnerBranchPreparedResultMessage,
  RunnerCommandResultMessage,
  RunnerDiffResultMessage,
  RunnerDispatcher,
  RunnerTurnResultMessage,
  RunnerWorktreeGcResultMessage,
  ServerDispatchTurnInput,
  ServerPrepareBranchInput,
} from '../runner/runner-hub.js';

interface RecordedDispatch {
  input: ServerDispatchTurnInput;
}

class MockRunnerDispatcher implements RunnerDispatcher {
  readonly dispatches: RecordedDispatch[] = [];
  readonly diffRequests: Array<{ sessionId: string; baseBranch: string; requiredLabels?: string[]; useWorktrees?: boolean }> = [];
  readonly preparedBranches: ServerPrepareBranchInput[] = [];
  readonly cancelledTurnIds: string[] = [];
  findStrataRunnerForBaseUrl?: RunnerDispatcher['findStrataRunnerForBaseUrl'];
  controlStrata?: RunnerDispatcher['controlStrata'];
  markStrataActivity?: RunnerDispatcher['markStrataActivity'];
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
        role: 'pooled' as const,
        labels: [],
        priority: 100,
        dedicated: false,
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
    this.diffRequests.push(input);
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

  async prepareBranch(input: ServerPrepareBranchInput): Promise<RunnerBranchPreparedResultMessage> {
    this.preparedBranches.push(input);
    return {
      type: 'branch_prepared_result',
      requestId: 'mock-prep-branch',
      sessionId: input.sessionId,
      branchName: input.newBranchName,
      worktreePath: input.worktreePath,
      headCommit: 'new-main-sha',
      dirtyWorktree: false,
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

  const policyRes = await app.inject({
    method: 'PUT',
    url: '/api/routing/policy',
    headers,
    payload: {
      tiers: {
        high: [{ providerId: 'antigravity' }, { providerId: 'copilot' }],
        medium: [
          { providerId: 'spence-qwen' },
          { providerId: 'openrouter-deepseek' },
          { providerId: 'copilot' },
          { providerId: 'antigravity' },
        ],
        low: [{ providerId: 'spence-qwen' }, { providerId: 'openrouter-deepseek' }],
      },
    },
  });
  expect(policyRes.statusCode).toBe(200);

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
      payload: { tier: 'medium', prompt: 'Include unit tests' },
    });
    expect(autoRes.statusCode).toBe(202);
    await app.ctx.sessionOrchestrator.waitForSessionIdle(sessionId);

    const autoDispatch = mockRunner.dispatches[2]!.input;
    expect(autoDispatch.mode).toBe('autopilot');
    expect(autoDispatch.phase).toBe('implement');
    expect(autoDispatch.accountId).toBe('spence-qwen');
    expect(autoDispatch.tier).toBe('medium');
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

    // Respond to provider_quota_request over /ws/runner
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8')) as ServerToRunnerMessage;
      if (msg.type === 'provider_quota_request') {
        ws.send(
          JSON.stringify({
            type: 'provider_quota_result',
            requestId: msg.requestId,
            snapshots: msg.targets.map((target) => ({
              providerId: target.providerId,
              source: target.harness,
              supported: target.harness === 'claude',
              plan: target.harness === 'claude' ? 'max' : null,
              windows:
                target.harness === 'claude'
                  ? [
                      {
                        id: 'five_hour',
                        label: '5h session',
                        remainingPct: 72,
                        unit: 'percent',
                        unlimited: false,
                      },
                    ]
                  : [],
              checkedAt: new Date().toISOString(),
            })),
          }),
        );
      }
    });

    // Check /api/providers/status shows spence-qwen cooldown + OpenRouter live balance + runner quota!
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
      providerQuota: { source: string; windows: Array<{ remainingPct?: number }> } | null;
    }>;
    const qwenStatus = statuses.find((s) => s.provider.id === 'spence-qwen');
    expect(qwenStatus?.inCooldown).toBe(true);
    expect(qwenStatus?.providerQuota).toBeNull();
    const orStatus = statuses.find((s) => s.provider.id === 'openrouter-deepseek');
    expect(orStatus?.openRouterBalance?.remainingUsd).toBe(18.5);
    expect(orStatus?.providerQuota?.source).toBe('openrouter');
    const claudeStatus = statuses.find((s) => s.provider.id === 'claude-work');
    if (claudeStatus) {
      expect(claudeStatus.providerQuota?.source).toBe('claude');
      expect(claudeStatus.providerQuota?.windows[0]?.remainingPct).toBe(72);
    }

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
        failoverConfig: { allowCrossTierFallback: false, maxFailoverHops: 4 },
      },
    });
    expect(putPolicy.statusCode).toBe(200);
    expect(putPolicy.json().policy.name).toBe('Custom Policy');
    expect(putPolicy.json().policy.failoverConfig).toEqual({
      allowCrossTierFallback: false,
      maxFailoverHops: 4,
    });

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

  it('forwards provider commandPrefix and custom env vars in dispatchTurn', async () => {
    const mockRunner = new MockRunnerDispatcher();
    const app = await buildApp({
      config: createTestConfig(),
      runnerDispatcher: mockRunner,
      now: () => new Date('2026-07-15T14:00:00Z'),
    });

    const repo = await seedStandardRepoAndProviders(app, headers);
    const providerRes = await app.inject({
      method: 'POST',
      url: '/api/providers',
      headers,
      payload: {
        id: 'aip-codex-1',
        name: 'AIP Codex',
        harnessType: 'codex',
        modelId: 'gpt-5',
        commandPrefix: ['aip'],
        maxAutopilotContinues: 25,
        credentials: {
          env: {
            AIP_ENV: 'tailscale',
          },
        },
      },
    });
    expect(providerRes.statusCode).toBe(201);

    const sessRes = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers,
      payload: {
        repoId: repo.id,
        title: 'Wrapped turn',
        routingOverride: 'aip-codex-1',
      },
    });
    const sessionId = sessRes.json().session.id;

    const msgRes = await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/messages`,
      headers,
      payload: { content: 'Run check' },
    });
    expect(msgRes.statusCode).toBe(201);
    await app.ctx.sessionOrchestrator.waitForSessionIdle(sessionId);

    expect(mockRunner.dispatches).toHaveLength(1);
    const dispatched = mockRunner.dispatches[0]!.input;
    expect(dispatched.accountId).toBe('aip-codex-1');
    expect(dispatched.commandPrefix).toEqual(['aip']);
    expect(dispatched.maxAutopilotContinues).toBe(25);
    expect(dispatched.env?.AIP_ENV).toBe('tailscale');

    await app.close();
  });

  it('resolves user MCP servers into dispatchTurn with Plan Mode filtering', async () => {
    const mockRunner = new MockRunnerDispatcher();
    const mcpStore = new InMemoryMcpServerStore(randomBytes(32));
    await mcpStore.create({
      scope: 'global',
      name: 'plan-safe-tools',
      transport: 'stdio',
      command: 'search-cmd',
      allowInPlanMode: true,
      env: [{ kind: 'env', key: 'API_KEY', value: 'sk-test-1', isSecret: true }],
    });
    await mcpStore.create({
      scope: 'global',
      name: 'exec-tools',
      transport: 'stdio',
      command: 'exec-cmd',
      allowInPlanMode: false,
    });

    const app = await buildApp({
      config: createTestConfig(),
      runnerDispatcher: mockRunner,
      mcpServerStore: mcpStore,
      now: () => new Date('2026-07-15T14:00:00Z'),
    });

    const repo = await seedStandardRepoAndProviders(app, headers);

    // Default session mode is `interactive` (Plan Mode): only allowInPlanMode
    // servers may be dispatched.
    const planSessRes = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers,
      payload: { repoId: repo.id, title: 'Plan MCP turn' },
    });
    const planSessionId = planSessRes.json().session.id;
    await app.inject({
      method: 'POST',
      url: `/api/sessions/${planSessionId}/messages`,
      headers,
      payload: { content: 'Search the docs' },
    });
    await app.ctx.sessionOrchestrator.waitForSessionIdle(planSessionId);

    expect(mockRunner.dispatches).toHaveLength(1);
    const planDispatched = mockRunner.dispatches[0]!.input;
    expect(planDispatched.mcpServers?.map((s) => s.name)).toEqual(['plan-safe-tools']);
    // Decrypted secret env values ride along in the dispatch spec.
    expect(planDispatched.mcpServers?.[0]?.env?.API_KEY).toBe('sk-test-1');

    // Autopilot turns receive every enabled server.
    await app.inject({
      method: 'PATCH',
      url: `/api/sessions/${planSessionId}`,
      headers,
      payload: { mode: 'autopilot' },
    });
    await app.inject({
      method: 'POST',
      url: `/api/sessions/${planSessionId}/messages`,
      headers,
      payload: { content: 'Now run the checks' },
    });
    await app.ctx.sessionOrchestrator.waitForSessionIdle(planSessionId);

    expect(mockRunner.dispatches).toHaveLength(2);
    const autoDispatched = mockRunner.dispatches[1]!.input;
    expect(autoDispatched.mcpServers?.map((s) => s.name).sort()).toEqual([
      'exec-tools',
      'plan-safe-tools',
    ]);

    await app.close();
  });

  it('attaches companion healthCheckCommand to dispatched turns when baseUrl is unset', async () => {
    const mockRunner = new MockRunnerDispatcher();
    const app = await buildApp({
      config: createTestConfig(),
      runnerDispatcher: mockRunner,
      now: () => new Date('2026-07-15T14:00:00Z'),
    });

    const repo = await seedStandardRepoAndProviders(app, headers);
    const compRes = await app.inject({
      method: 'POST',
      url: '/api/companions',
      headers,
      payload: {
        name: 'AIP',
        binary: 'aip',
        authCheckCommand: 'aip status',
      },
    });
    expect(compRes.statusCode).toBe(201);
    const companionId = compRes.json().companion.id as string;

    const providerRes = await app.inject({
      method: 'POST',
      url: '/api/providers',
      headers,
      payload: {
        id: 'aip-codex-health',
        name: 'AIP Codex Health',
        harnessType: 'codex',
        modelId: 'gpt-5',
        companionId,
        baseUrl: null,
      },
    });
    expect(providerRes.statusCode).toBe(201);

    const sessRes = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers,
      payload: {
        repoId: repo.id,
        title: 'Companion health preflight',
        routingOverride: 'aip-codex-health',
      },
    });
    const sessionId = sessRes.json().session.id;

    const msgRes = await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/messages`,
      headers,
      payload: { content: 'Check companion health' },
    });
    expect(msgRes.statusCode).toBe(201);
    await app.ctx.sessionOrchestrator.waitForSessionIdle(sessionId);

    expect(mockRunner.dispatches).toHaveLength(1);
    const dispatched = mockRunner.dispatches[0]!.input;
    expect(dispatched.accountId).toBe('aip-codex-health');
    expect(dispatched.healthCheckCommand).toEqual(['aip', 'status']);

    await app.close();
  });

  it('filters duplicate runner lifecycle events, suppresses runner turn_failed on failover, separates activity from final content, and propagates repo githubPat', async () => {
    const mockRunner = new MockRunnerDispatcher(async (input, opts) => {
      const nowIso = new Date().toISOString();
      if (input.accountId === 'spence-qwen') {
        // Runner emits its own turn_started and turn_failed on transient 503 -> must NOT leak to SSE!
        await opts?.onEvent?.({
          type: 'turn_started',
          sessionId: input.sessionId,
          turnId: input.turnId,
          timestamp: nowIso,
          harness: input.harness,
          accountId: input.accountId,
          model: input.model,
          tier: input.tier,
          phase: input.phase,
        });
        await opts?.onEvent?.({
          type: 'assistant_delta',
          sessionId: input.sessionId,
          turnId: input.turnId,
          timestamp: nowIso,
          delta: 'Partial text from failed attempt',
        });
        await opts?.onEvent?.({
          type: 'turn_failed',
          sessionId: input.sessionId,
          turnId: input.turnId,
          timestamp: nowIso,
          error: '503 companion offline',
          httpStatus: 503,
        });
        return {
          type: 'turn_result',
          requestId: 'req-fail-503',
          sessionId: input.sessionId,
          turnId: input.turnId,
          status: 'failed',
          error: '503 companion offline',
          errorCode: 'companion_offline',
          httpStatus: 503,
          durationMs: 90,
        };
      }

      // Second provider succeeds after failover: emits runner lifecycle duplicates + thought/narration/tools/final reply
      await opts?.onEvent?.({
        type: 'turn_started',
        sessionId: input.sessionId,
        turnId: input.turnId,
        timestamp: nowIso,
        harness: input.harness,
        accountId: input.accountId,
        model: input.model,
        tier: input.tier,
        phase: input.phase,
      });
      await opts?.onEvent?.({
        type: 'thought_delta',
        sessionId: input.sessionId,
        turnId: input.turnId,
        timestamp: nowIso,
        delta: 'Let me inspect ',
      });
      await opts?.onEvent?.({
        type: 'thought_delta',
        sessionId: input.sessionId,
        turnId: input.turnId,
        timestamp: nowIso,
        delta: 'the files first.',
      });
      await opts?.onEvent?.({
        type: 'assistant_delta',
        sessionId: input.sessionId,
        turnId: input.turnId,
        timestamp: nowIso,
        delta: 'Checking README.md now...',
      });
      await opts?.onEvent?.({
        type: 'tool_call',
        sessionId: input.sessionId,
        turnId: input.turnId,
        timestamp: nowIso,
        toolCallId: 'tool-1',
        toolName: 'read_file',
        input: { path: 'README.md' },
      });
      await opts?.onEvent?.({
        type: 'tool_result',
        sessionId: input.sessionId,
        turnId: input.turnId,
        timestamp: nowIso,
        toolCallId: 'tool-1',
        toolName: 'read_file',
        status: 'completed',
        output: '# AgentMesh',
        durationMs: 18,
      });
      await opts?.onEvent?.({
        type: 'assistant_delta',
        sessionId: input.sessionId,
        turnId: input.turnId,
        timestamp: nowIso,
        delta: 'Here is the clean final answer.',
      });
      // Runner emits duplicate assistant_message, usage_recorded, turn_completed -> must be filtered!
      await opts?.onEvent?.({
        type: 'usage_recorded',
        sessionId: input.sessionId,
        turnId: input.turnId,
        timestamp: nowIso,
        accountId: input.accountId,
        harness: input.harness,
        tier: input.tier,
        model: input.model,
        inputTokens: 1,
        outputTokens: 1,
      });
      await opts?.onEvent?.({
        type: 'assistant_message',
        sessionId: input.sessionId,
        turnId: input.turnId,
        timestamp: nowIso,
        messageId: 'runner-temp-msg-id',
        content: 'Runner duplicate message',
        harness: input.harness,
        accountId: input.accountId,
        model: input.model,
      });
      await opts?.onEvent?.({
        type: 'turn_completed',
        sessionId: input.sessionId,
        turnId: input.turnId,
        timestamp: nowIso,
        messageId: 'runner-temp-msg-id',
        durationMs: 333,
      });

      return {
        type: 'turn_result',
        requestId: 'req-ok-2',
        sessionId: input.sessionId,
        turnId: input.turnId,
        status: 'completed',
        finalText: 'Checking README.md now...\nHere is the clean final answer.',
        externalSessionId: 'ext-deepseek-2',
        usage: {
          inputTokens: 400,
          outputTokens: 150,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          estimatedCostUsd: 0.002,
        },
        durationMs: 333,
      };
    });

    const app = await buildApp({
      config: createTestConfig(),
      runnerDispatcher: mockRunner,
      now: () => new Date('2026-07-15T14:00:00Z'),
    });

    await seedStandardRepoAndProviders(app, headers);
    const repoWithPatRes = await app.inject({
      method: 'POST',
      url: '/api/repos',
      headers,
      payload: {
        name: 'PrivateRepo',
        cloneUrl: 'https://github.com/ckingdon/private-repo.git',
        defaultBranch: 'main',
        githubPat: 'ghp_turn_dispatch_pat',
      },
    });
    expect(repoWithPatRes.statusCode).toBe(201);
    const repoWithPat = repoWithPatRes.json().repo;

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers,
      payload: {
        repoId: repoWithPat.id,
        title: 'Activity & lifecycle test',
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
      payload: { content: 'Inspect README and summarize' },
    });
    await app.ctx.sessionOrchestrator.waitForSessionIdle(sessionId);
    unsub();

    // Both dispatches receive decrypted githubPat
    expect(mockRunner.dispatches).toHaveLength(2);
    expect(mockRunner.dispatches[0]!.input.githubPat).toBe('ghp_turn_dispatch_pat');
    expect(mockRunner.dispatches[1]!.input.githubPat).toBe('ghp_turn_dispatch_pat');

    // Runner-emitted turn_failed was suppressed during auto-failover
    expect(events.filter((e) => e.type === 'turn_failed')).toHaveLength(0);
    // Authoritative orchestrator emitted exactly 2 turn_started (1 per attempt, NOT 4),
    // 1 usage_recorded, 1 assistant_message, 1 turn_completed
    expect(events.filter((e) => e.type === 'turn_started')).toHaveLength(2);
    expect(events.filter((e) => e.type === 'usage_recorded')).toHaveLength(1);
    expect(events.filter((e) => e.type === 'assistant_message')).toHaveLength(1);
    expect(events.filter((e) => e.type === 'turn_completed')).toHaveLength(1);

    const detail = await app.inject({ method: 'GET', url: `/api/sessions/${sessionId}`, headers });
    expect(detail.statusCode).toBe(200);
    const assistantMsg = detail
      .json()
      .messages.find((m: { role: string }) => m.role === 'assistant');
    expect(assistantMsg.content).toBe('Here is the clean final answer.');
    expect(assistantMsg.turnDurationMs).toBe(333);
    expect(assistantMsg.activity).toEqual([
      expect.objectContaining({ kind: 'thought', text: 'Let me inspect the files first.' }),
      expect.objectContaining({ kind: 'note', text: 'Checking README.md now...' }),
      expect.objectContaining({
        kind: 'tool',
        toolCallId: 'tool-1',
        toolName: 'read_file',
        status: 'completed',
        output: '# AgentMesh',
        durationMs: 18,
      }),
    ]);

    const assistantEvt = events.find((e) => e.type === 'assistant_message');
    expect(assistantEvt).toBeDefined();
    if (assistantEvt && assistantEvt.type === 'assistant_message') {
      expect(assistantEvt.messageId).toBe(assistantMsg.id);
      expect(assistantEvt.content).toBe('Here is the clean final answer.');
      expect(assistantEvt.turnDurationMs).toBe(333);
      expect(assistantEvt.activity).toHaveLength(3);
      expect(assistantEvt.toolEvents).toHaveLength(1);
    }

    await app.close();
  });

  it('replays active-turn SSE events on fresh connect and supports Last-Event-ID catch-up after turn completion', async () => {
    let releaseTurn!: () => void;
    const turnGate = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    let firstDeltaSent!: () => void;
    const firstDeltaReady = new Promise<void>((resolve) => {
      firstDeltaSent = resolve;
    });

    const mockRunner = new MockRunnerDispatcher(async (input, opts) => {
      await opts?.onEvent?.({
        type: 'assistant_delta',
        sessionId: input.sessionId,
        turnId: input.turnId,
        timestamp: new Date().toISOString(),
        delta: 'Part 1 ',
      });
      firstDeltaSent();
      await turnGate;
      await opts?.onEvent?.({
        type: 'assistant_delta',
        sessionId: input.sessionId,
        turnId: input.turnId,
        timestamp: new Date().toISOString(),
        delta: 'Part 2',
      });
      return {
        type: 'turn_result',
        requestId: 'req-replay',
        sessionId: input.sessionId,
        turnId: input.turnId,
        status: 'completed',
        finalText: 'Part 1 Part 2',
        durationMs: 120,
      };
    });

    const app = await buildApp({
      config: createTestConfig(),
      runnerDispatcher: mockRunner,
      sseHeartbeatMs: 60_000,
    });

    const repo = await seedStandardRepoAndProviders(app, headers);
    const sessRes = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers,
      payload: { repoId: repo.id, title: 'SSE Replay Test', phase: 'chat' },
    });
    const sessionId = sessRes.json().session.id;

    // Start turn BEFORE connecting to SSE (simulates page refresh / tab switch mid-turn)
    await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/messages`,
      headers,
      payload: { content: 'Stream two parts' },
    });
    await firstDeltaReady;

    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const decoder = new TextDecoder();
    const controllers: AbortController[] = [];

    try {
      // 1. Fresh SSE connect mid-turn replays turn_started + Part 1 delta!
      const c1 = new AbortController();
      controllers.push(c1);
      const res1 = await fetch(`${address}/api/sessions/${sessionId}/stream?token=test-api-key`, {
        signal: c1.signal,
      });
      expect(res1.status).toBe(200);
      const reader1 = res1.body!.getReader();
      let buf1 = '';
      while (!buf1.includes('"delta":"Part 1 "')) {
        const { value, done } = await reader1.read();
        if (done) break;
        buf1 += decoder.decode(value, { stream: true });
      }
      expect(buf1).toContain('event: turn_started');
      expect(buf1).toContain('event: assistant_delta');
      expect(buf1).toContain('"delta":"Part 1 "');

      // Grab the last event id seen before disconnecting
      const idMatches = [...buf1.matchAll(/^id:\s*(.+)$/gm)];
      const lastSeenId = idMatches.at(-1)?.[1]?.trim();
      expect(lastSeenId).toBeTruthy();

      c1.abort();
      await reader1.cancel().catch(() => {});

      // Complete the turn while disconnected
      releaseTurn();
      await app.ctx.sessionOrchestrator.waitForSessionIdle(sessionId);

      // 2. Fresh connect without Last-Event-ID after turn completed -> NO stale replay
      expect(app.ctx.sessionEventBus.getReplayEvents(sessionId)).toEqual([]);

      // 3. Reconnect WITH Last-Event-ID header -> catches up Part 2, assistant_message, turn_completed!
      const c2 = new AbortController();
      controllers.push(c2);
      const res2 = await fetch(`${address}/api/sessions/${sessionId}/stream?token=test-api-key`, {
        headers: { 'last-event-id': lastSeenId! },
        signal: c2.signal,
      });
      expect(res2.status).toBe(200);
      const reader2 = res2.body!.getReader();
      let buf2 = '';
      while (!buf2.includes('event: turn_completed')) {
        const { value, done } = await reader2.read();
        if (done) break;
        buf2 += decoder.decode(value, { stream: true });
      }
      expect(buf2).not.toContain('"delta":"Part 1 "');
      expect(buf2).toContain('"delta":"Part 2"');
      expect(buf2).toContain('event: assistant_message');
      expect(buf2).toContain('event: turn_completed');

      c2.abort();
      await reader2.cancel().catch(() => {});

      // 4. Reconnect WITH ?lastEventId= query param -> also catches up cleanly!
      const c3 = new AbortController();
      controllers.push(c3);
      const res3 = await fetch(
        `${address}/api/sessions/${sessionId}/stream?token=test-api-key&lastEventId=${encodeURIComponent(lastSeenId!)}`,
        { signal: c3.signal },
      );
      expect(res3.status).toBe(200);
      const reader3 = res3.body!.getReader();
      let buf3 = '';
      while (!buf3.includes('event: turn_completed')) {
        const { value, done } = await reader3.read();
        if (done) break;
        buf3 += decoder.decode(value, { stream: true });
      }
      expect(buf3).not.toContain('"delta":"Part 1 "');
      expect(buf3).toContain('"delta":"Part 2"');
      expect(buf3).toContain('event: turn_completed');

      c3.abort();
      await reader3.cancel().catch(() => {});
    } finally {
      for (const c of controllers) {
        c.abort();
      }
      await app.close();
    }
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

  it('strips PostgreSQL-incompatible NUL bytes recursively from nested JSONB payloads', () => {
    const cleaned = stripNullBytes({
      content: 'build output\u0000done',
      toolEvents: [
        {
          id: 't1',
          output: 'transforming (11) \u0000react.production.js',
          nested: { key: 'a\u0000b' },
        },
      ],
      createdAt: new Date('2026-12-03T22:40:53.000Z'),
    });

    expect(cleaned.content).toBe('build outputdone');
    expect(cleaned.toolEvents[0]?.output).toBe('transforming (11) react.production.js');
    expect(cleaned.toolEvents[0]?.nested.key).toBe('ab');
    expect(cleaned.createdAt).toBeInstanceOf(Date);
  });

  it('reconciles orphaned running/queued sessions on startup and catches background loop persistence errors', async () => {
    const mockRunner = new MockRunnerDispatcher();
    const app = await buildApp({
      config: createTestConfig(),
      runnerDispatcher: mockRunner,
    });

    const repo = await seedStandardRepoAndProviders(app, headers);
    const s1 = await app.ctx.sessionStore.create({
      repoId: repo.id,
      title: 'Orphaned running session',
      phase: 'ci_fix',
      status: 'running',
    });
    const s2 = await app.ctx.sessionStore.create({
      repoId: repo.id,
      title: 'Orphaned queued session',
      status: 'queued',
    });

    const reconciled = await app.ctx.sessionOrchestrator.reconcileOrphanedSessions();
    expect(reconciled).toBe(2);
    expect((await app.ctx.sessionStore.getById(s1.id))?.status).toBe('idle');
    expect((await app.ctx.sessionStore.getById(s2.id))?.status).toBe('idle');

    // Simulate an unexpected DB failure during assistant message persistence
    const origAppend = app.ctx.sessionStore.appendMessage.bind(app.ctx.sessionStore);
    const appendSpy = vi
      .spyOn(app.ctx.sessionStore, 'appendMessage')
      .mockImplementation(async (input) => {
        if (input.role === 'assistant') {
          throw new Error('simulated db error');
        }
        return origAppend(input);
      });

    const events: RunnerTurnEvent[] = [];
    const unsub = app.ctx.sessionEventBus.subscribe(s1.id, (env) => events.push(env.event));

    await app.inject({
      method: 'POST',
      url: `/api/sessions/${s1.id}/messages`,
      headers,
      payload: { content: 'Trigger assistant persistence error' },
    });
    await app.ctx.sessionOrchestrator.waitForSessionIdle(s1.id);
    unsub();
    appendSpy.mockRestore();

    expect((await app.ctx.sessionStore.getById(s1.id))?.status).toBe('error');
    const failedEvt = events.find((e) => e.type === 'turn_failed');
    expect(failedEvt).toBeDefined();
    if (failedEvt && failedEvt.type === 'turn_failed') {
      expect(failedEvt.error).toContain('simulated db error');
    }

    // Simulate a normal turn failure (e.g. runner failure) -> persists durable system message
    mockRunner.setHandler(async (input) => ({
      type: 'turn_result',
      requestId: 'mock-fail-unrecoverable',
      sessionId: input.sessionId,
      turnId: input.turnId,
      status: 'failed',
      error: 'Tool execution failed',
      errorCode: 'process_error',
      durationMs: 50,
    }));

    await app.inject({
      method: 'POST',
      url: `/api/sessions/${s2.id}/messages`,
      headers,
      payload: { content: 'Trigger runner failure' },
    });
    await app.ctx.sessionOrchestrator.waitForSessionIdle(s2.id);

    const s2Detail = await app.inject({
      method: 'GET',
      url: `/api/sessions/${s2.id}`,
      headers,
    });
    expect(s2Detail.statusCode).toBe(200);
    const s2Messages = s2Detail.json().messages as Array<{ role: string; content: string }>;
    expect(s2Messages.some((m) => m.role === 'system' && m.content.includes('Tool execution failed'))).toBe(
      true,
    );

    await app.close();
  });

  it('auto-recovers from stale native CLI conversation not found errors without penalizing provider quota', async () => {
    let attemptCount = 0;
    const mockRunner = new MockRunnerDispatcher(async (input) => {
      attemptCount += 1;
      if (attemptCount === 1) {
        return {
          type: 'turn_result',
          requestId: 'req-stale-1',
          sessionId: input.sessionId,
          turnId: input.turnId,
          status: 'failed',
          error: 'conversation "9c1f7608-b63c-4a20-9918-7c9cea3bc1c5" not found',
          errorCode: 'session_not_found',
          durationMs: 40,
        };
      }
      return {
        type: 'turn_result',
        requestId: 'req-stale-2',
        sessionId: input.sessionId,
        turnId: input.turnId,
        status: 'completed',
        finalText: 'Recovered seamlessly from session history.',
        externalSessionId: 'new-conv-id-2',
        durationMs: 120,
      };
    });

    const app = await buildApp({
      config: createTestConfig(),
      runnerDispatcher: mockRunner,
    });

    const repo = await seedStandardRepoAndProviders(app, headers);
    const session = await app.ctx.sessionStore.create({
      repoId: repo.id,
      title: 'Budget UI polish',
      mode: 'autopilot',
      phase: 'triage',
    });
    await app.ctx.sessionStore.update(session.id, {
      activeProviderId: 'antigravity',
      nativeSessionMap: { antigravity: '9c1f7608-b63c-4a20-9918-7c9cea3bc1c5' },
    });

    const events: RunnerTurnEvent[] = [];
    const unsub = app.ctx.sessionEventBus.subscribe(session.id, (env) => events.push(env.event));

    const sendRes = await app.inject({
      method: 'POST',
      url: `/api/sessions/${session.id}/messages`,
      headers,
      payload: { content: 'Couple of small fixes still needed' },
    });
    expect(sendRes.statusCode).toBe(201);
    await app.ctx.sessionOrchestrator.waitForSessionIdle(session.id);
    unsub();

    // Retried automatically on the SAME provider with cleared externalSessionId & handoffBrief
    expect(mockRunner.dispatches).toHaveLength(2);
    expect(mockRunner.dispatches[0]!.input.externalSessionId).toBe(
      '9c1f7608-b63c-4a20-9918-7c9cea3bc1c5',
    );
    expect(mockRunner.dispatches[1]!.input.accountId).toBe('antigravity');
    expect(mockRunner.dispatches[1]!.input.externalSessionId).toBeNull();
    expect(mockRunner.dispatches[1]!.input.handoffBrief).toContain('Cross-Harness Handoff Brief');

    // Emitted recovery notice and NO turn_failed
    expect(events.filter((e) => e.type === 'turn_failed')).toHaveLength(0);
    const notice = events.find((e) => e.type === 'session_notice');
    expect(notice).toMatchObject({
      type: 'session_notice',
      kind: 'session_recovered',
    });

    const updated = await app.ctx.sessionStore.getById(session.id);
    expect(updated?.status).toBe('idle');
    expect(updated?.consecutiveFailures).toBe(0);
    expect(updated?.nativeSessionMap.antigravity).toBe('new-conv-id-2');

    // Provider health was not degraded
    const antigravity = await app.ctx.providerStore.getById('antigravity');
    expect(antigravity?.healthState).toBe('healthy');

    await app.close();
  });

  it('auto-recovers from Copilot corrupted/unloadable session errors even when reported as process_error', async () => {
    let attemptCount = 0;
    const mockRunner = new MockRunnerDispatcher(async (input) => {
      attemptCount += 1;
      if (attemptCount === 1) {
        return {
          type: 'turn_result',
          requestId: 'req-copilot-corrupt-1',
          sessionId: input.sessionId,
          turnId: input.turnId,
          status: 'failed',
          error:
            "Error: Session '9c1f7608-b63c-4a20-9918-7c9cea3bc1c5' was found but could not be loaded. Error: Session file is corrupted or incompatible",
          errorCode: 'process_error',
          durationMs: 40,
        };
      }
      return {
        type: 'turn_result',
        requestId: 'req-copilot-corrupt-2',
        sessionId: input.sessionId,
        turnId: input.turnId,
        status: 'completed',
        finalText: 'Recovered from corrupted session state.',
        externalSessionId: 'new-conv-id-copilot-2',
        durationMs: 120,
      };
    });

    const app = await buildApp({
      config: createTestConfig(),
      runnerDispatcher: mockRunner,
    });

    const repo = await seedStandardRepoAndProviders(app, headers);
    const session = await app.ctx.sessionStore.create({
      repoId: repo.id,
      title: 'Copilot resume loop',
      mode: 'autopilot',
      phase: 'triage',
    });
    await app.ctx.sessionStore.update(session.id, {
      activeProviderId: 'antigravity',
      nativeSessionMap: { antigravity: '9c1f7608-b63c-4a20-9918-7c9cea3bc1c5' },
    });

    const events: RunnerTurnEvent[] = [];
    const unsub = app.ctx.sessionEventBus.subscribe(session.id, (env) => events.push(env.event));

    const sendRes = await app.inject({
      method: 'POST',
      url: `/api/sessions/${session.id}/messages`,
      headers,
      payload: { content: 'Continue where we left off' },
    });
    expect(sendRes.statusCode).toBe(201);
    await app.ctx.sessionOrchestrator.waitForSessionIdle(session.id);
    unsub();

    // Fallback regex matches the corrupted-session error despite process_error code
    expect(mockRunner.dispatches).toHaveLength(2);
    expect(mockRunner.dispatches[0]!.input.externalSessionId).toBe(
      '9c1f7608-b63c-4a20-9918-7c9cea3bc1c5',
    );
    expect(mockRunner.dispatches[1]!.input.externalSessionId).toBeNull();
    expect(mockRunner.dispatches[1]!.input.handoffBrief).toContain('Cross-Harness Handoff Brief');

    expect(events.filter((e) => e.type === 'turn_failed')).toHaveLength(0);
    const notice = events.find((e) => e.type === 'session_notice');
    expect(notice).toMatchObject({
      type: 'session_notice',
      kind: 'session_recovered',
      summary: 'Previous runner conversation was missing or corrupted; resumed from session history.',
    });

    const updated = await app.ctx.sessionStore.getById(session.id);
    expect(updated?.status).toBe('idle');
    expect(updated?.nativeSessionMap.antigravity).toBe('new-conv-id-copilot-2');

    const antigravity = await app.ctx.providerStore.getById('antigravity');
    expect(antigravity?.healthState).toBe('healthy');

    await app.close();
  });

  it('auto-recovers from corrupt_state SQLite errors without penalizing provider quota (both resuming and fresh turns)', async () => {
    let attemptCount = 0;
    const mockRunner = new MockRunnerDispatcher(async (input) => {
      attemptCount += 1;
      if (attemptCount === 1 || attemptCount === 3) {
        return {
          type: 'turn_result',
          requestId: `req-corrupt-${attemptCount}`,
          sessionId: input.sessionId,
          turnId: input.turnId,
          status: 'failed',
          error:
            'ERROR codex_state::sqlite: SQLite quick check detected corruption database=/root/.codex/thread_history_1.sqlite\nerror returned from database: (code: 11) database disk image is malformed',
          errorCode: 'corrupt_state',
          durationMs: 35,
        };
      }
      return {
        type: 'turn_result',
        requestId: `req-ok-${attemptCount}`,
        sessionId: input.sessionId,
        turnId: input.turnId,
        status: 'completed',
        finalText: `Recovered cleanly on attempt ${attemptCount}.`,
        externalSessionId: `new-thread-${attemptCount}`,
        durationMs: 90,
      };
    });

    const app = await buildApp({
      config: createTestConfig(),
      runnerDispatcher: mockRunner,
    });

    const repo = await seedStandardRepoAndProviders(app, headers);

    // 1. Resuming turn hits corrupt_state -> clears stale native ID, retries with handoffBrief
    const resumingSession = await app.ctx.sessionStore.create({
      repoId: repo.id,
      title: 'Codex SQLite recovery (resuming)',
      mode: 'autopilot',
      phase: 'implement',
      routingOverride: 'openrouter-deepseek',
    });
    await app.ctx.sessionStore.update(resumingSession.id, {
      activeProviderId: 'openrouter-deepseek',
      nativeSessionMap: { 'openrouter-deepseek': 'old-corrupt-thread-1' },
    });

    const resumingEvents: RunnerTurnEvent[] = [];
    const unsub1 = app.ctx.sessionEventBus.subscribe(resumingSession.id, (env) =>
      resumingEvents.push(env.event),
    );
    const res1 = await app.inject({
      method: 'POST',
      url: `/api/sessions/${resumingSession.id}/messages`,
      headers,
      payload: { content: 'keep going' },
    });
    expect(res1.statusCode).toBe(201);
    await app.ctx.sessionOrchestrator.waitForSessionIdle(resumingSession.id);
    unsub1();

    expect(mockRunner.dispatches).toHaveLength(2);
    expect(mockRunner.dispatches[0]!.input.externalSessionId).toBe('old-corrupt-thread-1');
    expect(mockRunner.dispatches[1]!.input.accountId).toBe('openrouter-deepseek');
    expect(mockRunner.dispatches[1]!.input.externalSessionId).toBeNull();
    expect(mockRunner.dispatches[1]!.input.handoffBrief).toContain('Cross-Harness Handoff Brief');
    expect(resumingEvents.filter((e) => e.type === 'turn_failed')).toHaveLength(0);
    expect(resumingEvents.find((e) => e.type === 'session_notice')).toMatchObject({
      type: 'session_notice',
      kind: 'session_recovered',
    });

    // 2. Fresh (non-resuming) turn hits corrupt_state -> retries once cleanly on same provider
    const freshSession = await app.ctx.sessionStore.create({
      repoId: repo.id,
      title: 'Codex SQLite recovery (fresh)',
      mode: 'autopilot',
      phase: 'implement',
      routingOverride: 'openrouter-deepseek',
    });
    await app.ctx.sessionStore.update(freshSession.id, {
      activeProviderId: 'openrouter-deepseek',
    });

    const freshEvents: RunnerTurnEvent[] = [];
    const unsub2 = app.ctx.sessionEventBus.subscribe(freshSession.id, (env) =>
      freshEvents.push(env.event),
    );
    const res2 = await app.inject({
      method: 'POST',
      url: `/api/sessions/${freshSession.id}/messages`,
      headers,
      payload: { content: 'start fresh task' },
    });
    expect(res2.statusCode).toBe(201);
    await app.ctx.sessionOrchestrator.waitForSessionIdle(freshSession.id);
    unsub2();

    expect(mockRunner.dispatches).toHaveLength(4);
    expect(mockRunner.dispatches[2]!.input.externalSessionId).toBeNull();
    expect(mockRunner.dispatches[3]!.input.accountId).toBe('openrouter-deepseek');
    expect(mockRunner.dispatches[3]!.input.externalSessionId).toBeNull();
    expect(freshEvents.filter((e) => e.type === 'turn_failed')).toHaveLength(0);

    // Provider health was not degraded in either case
    const codexProvider = await app.ctx.providerStore.getById('openrouter-deepseek');
    expect(codexProvider?.healthState).toBe('healthy');

    await app.close();
  });

  it('auto-compacts oversized native sessions on VRAM exhaustion and retries once on the same provider', async () => {
    let attemptCount = 0;
    const mockRunner = new MockRunnerDispatcher(async (input) => {
      attemptCount += 1;
      if (attemptCount === 1) {
        return {
          type: 'turn_result',
          requestId: 'req-vram-1',
          sessionId: input.sessionId,
          turnId: input.turnId,
          status: 'failed',
          error:
            'API Error: 400 not enough VRAM to grow the attention cache to 180224 rows (550 MiB more needed)',
          errorCode: 'vram_exhausted',
          durationMs: 40,
        };
      }
      return {
        type: 'turn_result',
        requestId: 'req-vram-2',
        sessionId: input.sessionId,
        turnId: input.turnId,
        status: 'completed',
        finalText: 'Recovered after compacting the oversized native session.',
        externalSessionId: 'compact-retry-sess-2',
        durationMs: 110,
      };
    });

    const app = await buildApp({
      config: createTestConfig(),
      runnerDispatcher: mockRunner,
      now: () => new Date('2026-07-15T14:00:00Z'),
    });

    const repo = await seedStandardRepoAndProviders(app, headers);
    const session = await app.ctx.sessionStore.create({
      repoId: repo.id,
      title: 'Oversized Strata session',
      mode: 'interactive',
      phase: 'chat',
      routingOverride: 'spence-qwen',
    });
    await app.ctx.sessionStore.update(session.id, {
      activeProviderId: 'spence-qwen',
      nativeSessionMap: { 'spence-qwen': 'bloated-session-1' },
    });

    const events: RunnerTurnEvent[] = [];
    const unsub = app.ctx.sessionEventBus.subscribe(session.id, (env) => events.push(env.event));

    await app.inject({
      method: 'POST',
      url: `/api/sessions/${session.id}/messages`,
      headers,
      payload: { content: 'Keep going with the refactor' },
    });
    await app.ctx.sessionOrchestrator.waitForSessionIdle(session.id);
    unsub();

    // Stage 1: retried automatically on the SAME provider with cleared externalSessionId
    // and a compact handoff brief
    expect(mockRunner.dispatches).toHaveLength(2);
    expect(mockRunner.dispatches[0]!.input.externalSessionId).toBe('bloated-session-1');
    expect(mockRunner.dispatches[1]!.input.accountId).toBe('spence-qwen');
    expect(mockRunner.dispatches[1]!.input.externalSessionId).toBeNull();
    expect(mockRunner.dispatches[1]!.input.handoffBrief).toContain('Cross-Harness Handoff Brief');

    // Recovery notice emitted, no turn_failed, provider never penalized
    expect(events.filter((e) => e.type === 'turn_failed')).toHaveLength(0);
    expect(events.filter((e) => e.type === 'failover_notice')).toHaveLength(0);
    expect(events.find((e) => e.type === 'session_notice')).toMatchObject({
      type: 'session_notice',
      kind: 'session_recovered',
    });

    const updated = await app.ctx.sessionStore.getById(session.id);
    expect(updated?.status).toBe('idle');
    expect(updated?.nativeSessionMap['spence-qwen']).toBe('compact-retry-sess-2');

    // VRAM exhaustion is session-size dependent: Strata must NOT be in cooldown
    const spence = await app.ctx.providerStore.getById('spence-qwen');
    expect(spence?.healthState).toBe('healthy');
    expect(spence?.cooldownUntil).toBeNull();

    await app.close();
  });

  it('fails over with zero provider cooldown when the compacted retry still hits VRAM exhaustion, and on fresh context-overflow turns', async () => {
    let attemptCount = 0;
    const mockRunner = new MockRunnerDispatcher(async (input) => {
      attemptCount += 1;
      if (input.accountId === 'spence-qwen') {
        return {
          type: 'turn_result',
          requestId: `req-vram-${attemptCount}`,
          sessionId: input.sessionId,
          turnId: input.turnId,
          status: 'failed',
          error:
            'API Error: 400 not enough VRAM to grow the attention cache to 180224 rows (550 MiB more needed)',
          errorCode: 'vram_exhausted',
          durationMs: 40,
        };
      }
      return {
        type: 'turn_result',
        requestId: `req-ok-${attemptCount}`,
        sessionId: input.sessionId,
        turnId: input.turnId,
        status: 'completed',
        finalText: 'Finished on DeepSeek after zero-cooldown failover.',
        externalSessionId: `deepseek-sess-${attemptCount}`,
        durationMs: 90,
      };
    });

    const app = await buildApp({
      config: createTestConfig(),
      runnerDispatcher: mockRunner,
      now: () => new Date('2026-07-15T14:00:00Z'),
    });

    const repo = await seedStandardRepoAndProviders(app, headers);

    // 1. Resumed session: compact once (Stage 1), then zero-cooldown failover (Stage 2)
    // NOTE: title deliberately avoids the words "failover"/"claude -> codex" so the
    // brief assertions below cannot pass coincidentally via the embedded session title.
    const resumingSession = await app.ctx.sessionStore.create({
      repoId: repo.id,
      title: 'VRAM overflow escalation path',
      mode: 'interactive',
      phase: 'chat',
    });
    await app.ctx.sessionStore.update(resumingSession.id, {
      activeProviderId: 'spence-qwen',
      nativeSessionMap: { 'spence-qwen': 'bloated-session-2' },
    });

    const events: RunnerTurnEvent[] = [];
    const unsub = app.ctx.sessionEventBus.subscribe(resumingSession.id, (env) =>
      events.push(env.event),
    );
    await app.inject({
      method: 'POST',
      url: `/api/sessions/${resumingSession.id}/messages`,
      headers,
      payload: { content: 'Continue the migration' },
    });
    await app.ctx.sessionOrchestrator.waitForSessionIdle(resumingSession.id);
    unsub();

    expect(mockRunner.dispatches.map((d) => d.input.accountId)).toEqual([
      'spence-qwen',
      'spence-qwen',
      'openrouter-deepseek',
    ]);
    // Stage 1: same-provider compact retry uses the compaction-specific reason
    expect(mockRunner.dispatches[1]!.input.externalSessionId).toBeNull();
    expect(mockRunner.dispatches[1]!.input.handoffBrief).toContain('Cross-Harness Handoff Brief');
    expect(mockRunner.dispatches[1]!.input.handoffBrief).toContain('vram_context_overflow_compacted');
    // Stage 2: after the compacted retry fails, the sticky recovery flag must NOT
    // shadow the cross-provider failover brief (from claude harness -> codex harness)
    expect(mockRunner.dispatches[2]!.input.handoffBrief).toContain('claude -> codex');
    expect(mockRunner.dispatches[2]!.input.handoffBrief).toContain('failover:');
    expect(events.find((e) => e.type === 'session_notice')).toMatchObject({
      kind: 'session_recovered',
    });
    const failoverEvt = events.find((e) => e.type === 'failover_notice');
    expect(failoverEvt).toBeDefined();
    if (failoverEvt && failoverEvt.type === 'failover_notice') {
      expect(failoverEvt.cooldownSeconds).toBe(0);
    }
    // The cross-provider switch must still emit model_switched
    const modelSwitchEvt = events.find((e) => e.type === 'model_switched');
    expect(modelSwitchEvt).toBeDefined();
    if (modelSwitchEvt && modelSwitchEvt.type === 'model_switched') {
      expect(modelSwitchEvt.fromAccountId).toBe('spence-qwen');
      expect(modelSwitchEvt.toAccountId).toBe('openrouter-deepseek');
      expect(modelSwitchEvt.reason).toContain('failover:');
    }

    // Strata was never put into cooldown: smaller sessions keep routing to it
    const spence = await app.ctx.providerStore.getById('spence-qwen');
    expect(spence?.healthState).toBe('healthy');
    expect(spence?.cooldownUntil).toBeNull();

    // 2. Fresh (non-resuming) turn hits a context-overflow 400 reported as generic
    // process_error -> server-side message matcher still fails over instantly at 0s cooldown
    attemptCount = 0;
    const overflowMock = new MockRunnerDispatcher(async (input) => {
      attemptCount += 1;
      if (input.accountId === 'spence-qwen') {
        return {
          type: 'turn_result',
          requestId: `req-overflow-${attemptCount}`,
          sessionId: input.sessionId,
          turnId: input.turnId,
          status: 'failed',
          error: 'API Error: 400 prompt is too long: 213992 tokens > 200000 maximum',
          errorCode: 'process_error',
          durationMs: 30,
        };
      }
      return {
        type: 'turn_result',
        requestId: `req-overflow-ok-${attemptCount}`,
        sessionId: input.sessionId,
        turnId: input.turnId,
        status: 'completed',
        finalText: 'Recovered on DeepSeek from context overflow.',
        externalSessionId: `deepseek-overflow-${attemptCount}`,
        durationMs: 80,
      };
    });
    const overflowApp = await buildApp({
      config: createTestConfig(),
      runnerDispatcher: overflowMock,
      now: () => new Date('2026-07-15T14:00:00Z'),
    });
    const overflowRepo = await seedStandardRepoAndProviders(overflowApp, headers);
    const freshSession = await overflowApp.ctx.sessionStore.create({
      repoId: overflowRepo.id,
      title: 'Fresh context overflow',
      mode: 'interactive',
      phase: 'chat',
    });

    const overflowEvents: RunnerTurnEvent[] = [];
    const unsub2 = overflowApp.ctx.sessionEventBus.subscribe(freshSession.id, (env) =>
      overflowEvents.push(env.event),
    );
    await overflowApp.inject({
      method: 'POST',
      url: `/api/sessions/${freshSession.id}/messages`,
      headers,
      payload: { content: 'Summarize the whole repo' },
    });
    await overflowApp.ctx.sessionOrchestrator.waitForSessionIdle(freshSession.id);
    unsub2();

    expect(overflowMock.dispatches.map((d) => d.input.accountId)).toEqual([
      'spence-qwen',
      'openrouter-deepseek',
    ]);
    const overflowFailover = overflowEvents.find((e) => e.type === 'failover_notice');
    expect(overflowFailover).toBeDefined();
    if (overflowFailover && overflowFailover.type === 'failover_notice') {
      expect(overflowFailover.cooldownSeconds).toBe(0);
    }
    const overflowSpence = await overflowApp.ctx.providerStore.getById('spence-qwen');
    expect(overflowSpence?.healthState).toBe('healthy');

    await app.close();
    await overflowApp.close();
  });

  it('supports manual Compact & Retry and surfaces an actionable VRAM/context message when pinned with no fallback', async () => {
    const mockRunner = new MockRunnerDispatcher(async (input) => {
      return {
        type: 'turn_result',
        requestId: `req-pinned-vram-${input.turnId}`,
        sessionId: input.sessionId,
        turnId: input.turnId,
        status: 'failed',
        error:
          'API Error: 400 not enough VRAM to grow the attention cache to 180224 rows (550 MiB more needed)',
        errorCode: 'vram_exhausted',
        durationMs: 35,
      };
    });

    const app = await buildApp({
      config: createTestConfig(),
      runnerDispatcher: mockRunner,
      now: () => new Date('2026-07-15T14:00:00Z'),
    });

    const repo = await seedStandardRepoAndProviders(app, headers);
    const session = await app.ctx.sessionStore.create({
      repoId: repo.id,
      title: 'Pinned Strata VRAM wall',
      mode: 'interactive',
      phase: 'chat',
      routingOverride: 'spence-qwen',
    });
    await app.ctx.sessionStore.update(session.id, {
      activeProviderId: 'spence-qwen',
      nativeSessionMap: { 'spence-qwen': 'bloated-pinned-1' },
    });

    const events: RunnerTurnEvent[] = [];
    const unsub = app.ctx.sessionEventBus.subscribe(session.id, (env) => events.push(env.event));

    // Original turn: Stage 1 auto-compacts, compacted retry still fails -> pinned,
    // no fallback -> actionable error recommending Compact & Retry
    await app.inject({
      method: 'POST',
      url: `/api/sessions/${session.id}/messages`,
      headers,
      payload: { content: 'Refactor the billing module' },
    });
    await app.ctx.sessionOrchestrator.waitForSessionIdle(session.id);

    expect(mockRunner.dispatches).toHaveLength(2);
    expect(mockRunner.dispatches[0]!.input.externalSessionId).toBe('bloated-pinned-1');
    expect(mockRunner.dispatches[1]!.input.externalSessionId).toBeNull();
    expect(mockRunner.dispatches[1]!.input.handoffBrief).toContain('Cross-Harness Handoff Brief');

    const failedDetail = await app.inject({
      method: 'GET',
      url: `/api/sessions/${session.id}`,
      headers,
    });
    expect(failedDetail.json().session.status).toBe('error');
    const systemMessages = failedDetail
      .json()
      .messages.filter((m: { role: string }) => m.role === 'system');
    expect(
      systemMessages.some(
        (m: { content: string }) =>
          m.content.includes('Compact & Retry') && m.content.includes('VRAM/context limits'),
      ),
    ).toBe(true);

    // Manual Compact & Retry: replays from a compact handoff brief even though the
    // native session id would otherwise be reused (map was already cleared by Stage 1)
    unsub();
    await app.ctx.sessionStore.update(session.id, {
      nativeSessionMap: { 'spence-qwen': 'bloated-pinned-1' },
    });
    const retryEvents: RunnerTurnEvent[] = [];
    const unsub2 = app.ctx.sessionEventBus.subscribe(session.id, (env) =>
      retryEvents.push(env.event),
    );
    const retryRes = await app.inject({
      method: 'POST',
      url: `/api/sessions/${session.id}/retry`,
      headers,
      payload: { compact: true },
    });
    expect(retryRes.statusCode).toBe(202);
    await app.ctx.sessionOrchestrator.waitForSessionIdle(session.id);
    unsub2();

    expect(mockRunner.dispatches).toHaveLength(3);
    expect(mockRunner.dispatches[2]!.input.accountId).toBe('spence-qwen');
    expect(mockRunner.dispatches[2]!.input.externalSessionId).toBeNull();
    expect(mockRunner.dispatches[2]!.input.handoffBrief).toContain('Cross-Harness Handoff Brief');
    // Manual compact request forces the compaction brief even when the native map
    // was re-seeded (flag must be consumed exactly once, on this attempt)
    expect(mockRunner.dispatches[2]!.input.handoffBrief).toContain('user_requested_compact_retry');
    expect(retryEvents.some((e) => e.type === 'session_notice' && e.kind === 'session_recovered')).toBe(
      true,
    );
    // User message was NOT duplicated by the compact retry
    const retriedDetail = await app.inject({
      method: 'GET',
      url: `/api/sessions/${session.id}`,
      headers,
    });
    const userMsgs = retriedDetail
      .json()
      .messages.filter((m: { role: string }) => m.role === 'user');
    expect(userMsgs).toHaveLength(1);

    await app.close();
  });

  it('lazily rolls over merged branches on post-ship Chat edits, preserves branch on read-only Plan/QA, and supports follow-up-patch + fork routes', async () => {
    const mockRunner = new MockRunnerDispatcher();
    const app = await buildApp({
      config: createTestConfig(),
      runnerDispatcher: mockRunner,
    });

    const repo = await seedStandardRepoAndProviders(app, headers);
    const session = await app.ctx.sessionStore.create({
      repoId: repo.id,
      title: 'Top bar spacing fix',
      mode: 'grill_me',
      phase: 'qa',
      branchName: 'agentmesh/top-bar-1',
    });
    await app.ctx.sessionStore.upsertArtifact(session.id, 'spec.md', {
      kind: 'spec',
      content: '# Spec\nFix top bar overlap',
    });

    // Record a merged ship run on the current branch
    await app.ctx.shipStore.create({
      sessionId: session.id,
      branchName: 'agentmesh/top-bar-1',
      prNumber: 12,
      prUrl: 'https://github.com/ckingdon/agent-mesh/pull/12',
      status: 'completed',
      ciStatus: 'passing',
    });
    const runs = await app.ctx.shipStore.listBySession(session.id);
    await app.ctx.shipStore.update(runs[0]!.id, { mergedAt: new Date('2026-12-04T01:00:00Z') });

    // 1. Read-only Plan/QA message does NOT rotate the branch
    await app.inject({
      method: 'POST',
      url: `/api/sessions/${session.id}/messages`,
      headers,
      payload: { content: 'Check pod logs for the live release' },
    });
    await app.ctx.sessionOrchestrator.waitForSessionIdle(session.id);
    expect(mockRunner.preparedBranches).toHaveLength(0);
    expect((await app.ctx.sessionStore.getById(session.id))?.branchName).toBe('agentmesh/top-bar-1');

    // 2. Switching to Chat (autopilot) and sending a fix lazily rotates to -patch-1 from main
    await app.inject({
      method: 'PATCH',
      url: `/api/sessions/${session.id}`,
      headers,
      payload: { mode: 'autopilot' },
    });
    await app.inject({
      method: 'POST',
      url: `/api/sessions/${session.id}/messages`,
      headers,
      payload: { content: 'Fix the header padding on mobile' },
    });
    await app.ctx.sessionOrchestrator.waitForSessionIdle(session.id);

    expect(mockRunner.preparedBranches).toHaveLength(1);
    expect(mockRunner.preparedBranches[0]).toMatchObject({
      baseBranch: 'main',
      newBranchName: 'agentmesh/top-bar-1-patch-1',
      previousBranchName: 'agentmesh/top-bar-1',
    });
    const afterChat = await app.ctx.sessionStore.getById(session.id);
    expect(afterChat?.branchName).toBe('agentmesh/top-bar-1-patch-1');
    expect(afterChat?.phase).toBe('implement');
    expect(mockRunner.dispatches.at(-1)?.input.branchName).toBe('agentmesh/top-bar-1-patch-1');

    // 3. Explicit POST /follow-up-patch rotates again cleanly to -patch-2
    const patchRes = await app.inject({
      method: 'POST',
      url: `/api/sessions/${session.id}/follow-up-patch`,
      headers,
      payload: {},
    });
    expect(patchRes.statusCode).toBe(200);
    expect(patchRes.json().branchName).toBe('agentmesh/top-bar-1-patch-2');
    expect(patchRes.json().previousBranchName).toBe('agentmesh/top-bar-1-patch-1');

    // 4. POST /fork creates linked child session with parentSessionId, spec artifact, and handoff message
    const forkRes = await app.inject({
      method: 'POST',
      url: `/api/sessions/${session.id}/fork`,
      headers,
      payload: { title: 'Follow-up rules page polish' },
    });
    expect(forkRes.statusCode).toBe(201);
    const forkedId = forkRes.json().session.id as string;
    expect(forkRes.json().session.parentSessionId).toBe(session.id);
    expect(forkRes.json().session.branchName).not.toBe('agentmesh/top-bar-1-patch-2');

    const forkedDetail = await app.inject({
      method: 'GET',
      url: `/api/sessions/${forkedId}`,
      headers,
    });
    expect(forkedDetail.statusCode).toBe(200);
    expect(forkedDetail.json().artifacts.some((a: { name: string }) => a.name === 'spec.md')).toBe(
      true,
    );
    expect(
      forkedDetail.json().messages.some((m: { role: string }) => m.role === 'handoff'),
    ).toBe(true);

    await app.close();
  });

  it('strips ship retry limits when forking follow-up sessions so they inherit global Settings', async () => {
    const mockRunner = new MockRunnerDispatcher();
    const app = await buildApp({
      config: createTestConfig(),
      runnerDispatcher: mockRunner,
    });

    const repo = await seedStandardRepoAndProviders(app, headers);

    // Parent with a mixed policy: legacy frozen retry limits + other fields
    const parent = await app.ctx.sessionStore.create({
      repoId: repo.id,
      title: 'Parent with frozen retry limits',
      shipPolicy: {
        mode: 'pr_only',
        enablePrReview: true,
        maxCiFixAttempts: 3,
        maxReviewFixAttempts: 2,
      },
    });

    const forkRes = await app.inject({
      method: 'POST',
      url: `/api/sessions/${parent.id}/fork`,
      headers,
      payload: {},
    });
    expect(forkRes.statusCode).toBe(201);
    const forked = await app.ctx.sessionStore.getById(forkRes.json().session.id as string);
    expect(forked?.shipPolicy).toMatchObject({ mode: 'pr_only', enablePrReview: true });
    expect(forked?.shipPolicy).not.toHaveProperty('maxCiFixAttempts');
    expect(forked?.shipPolicy).not.toHaveProperty('maxReviewFixAttempts');

    // The parent's own policy is untouched (no mutation of the stored row)
    const parentAfter = await app.ctx.sessionStore.getById(parent.id);
    expect(parentAfter?.shipPolicy).toMatchObject({
      maxCiFixAttempts: 3,
      maxReviewFixAttempts: 2,
    });

    // Parent whose policy only contained retry limits -> fork stores shipPolicy: null
    const retryOnlyParent = await app.ctx.sessionStore.create({
      repoId: repo.id,
      title: 'Retry-only policy parent',
      shipPolicy: { maxCiFixAttempts: 3, maxReviewFixAttempts: 2 },
    });
    const retryOnlyForkRes = await app.inject({
      method: 'POST',
      url: `/api/sessions/${retryOnlyParent.id}/fork`,
      headers,
      payload: {},
    });
    expect(retryOnlyForkRes.statusCode).toBe(201);
    const retryOnlyForked = await app.ctx.sessionStore.getById(
      retryOnlyForkRes.json().session.id as string,
    );
    expect(retryOnlyForked?.shipPolicy).toBeNull();

    await app.close();
  });

  it('auto-fails over tier-routed sessions on Codex Reconnecting network errors, fails fast when pinned, and syncs custom provider probes on connect and CRUD', async () => {
    const mockRunner = new MockRunnerDispatcher(async (input) => {
      if (input.accountId === 'spence-qwen') {
        return {
          type: 'turn_result',
          requestId: 'req-spence-down',
          sessionId: input.sessionId,
          turnId: input.turnId,
          status: 'failed',
          error: 'Reconnecting... waiting for network (Connection failed: error sending request)',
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
        finalText: `Handled by ${input.accountId}`,
        externalSessionId: `ext-${input.accountId}`,
        durationMs: 40,
      };
    });

    const app = await buildApp({
      config: createTestConfig(),
      runnerDispatcher: mockRunner,
    });
    await app.ready();
    const repo = await seedStandardRepoAndProviders(app, headers);
    const repoId = repo.id as string;

    // Update spence-qwen to use a friendly name
    await app.inject({
      method: 'PATCH',
      url: '/api/providers/spence-qwen',
      headers,
      payload: { name: 'Spence Local Qwen' },
    });

    // 1. Tier-routed session (local-fast -> spence-qwen first, openrouter-deepseek fallback)
    const tierSessRes = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers,
      payload: { repoId, title: 'Tier failover test', phase: 'chat' },
    });
    const tierSessId = tierSessRes.json().session.id as string;

    await app.inject({
      method: 'POST',
      url: `/api/sessions/${tierSessId}/messages`,
      headers,
      payload: { content: 'Run check' },
    });
    await app.ctx.sessionOrchestrator.waitForSessionIdle(tierSessId);

    // Failed over from spence-qwen to openrouter-deepseek automatically
    expect(mockRunner.dispatches.map((d) => d.input.accountId)).toEqual([
      'spence-qwen',
      'openrouter-deepseek',
    ]);
    const tierDetail = await app.inject({
      method: 'GET',
      url: `/api/sessions/${tierSessId}`,
      headers,
    });
    expect(
      tierDetail.json().messages.some((m: { content: string }) =>
        m.content.includes('Handled by openrouter-deepseek'),
      ),
    ).toBe(true);

    // 2. Pinned session to spence-qwen while in cooldown -> fails fast with friendly name, NO failover dispatch!
    const dispatchesBeforePinned = mockRunner.dispatches.length;
    const pinnedSessRes = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers,
      payload: {
        repoId,
        title: 'Pinned custom provider test',
        routingOverride: 'spence-qwen',
      },
    });
    const pinnedSessId = pinnedSessRes.json().session.id as string;

    await app.inject({
      method: 'POST',
      url: `/api/sessions/${pinnedSessId}/messages`,
      headers,
      payload: { content: 'Hello pinned provider' },
    });
    await app.ctx.sessionOrchestrator.waitForSessionIdle(pinnedSessId);

    expect(mockRunner.dispatches).toHaveLength(dispatchesBeforePinned);
    const pinnedDetail = await app.inject({
      method: 'GET',
      url: `/api/sessions/${pinnedSessId}`,
      headers,
    });
    expect(pinnedDetail.json().session.status).toBe('error');
    const sysMsg = pinnedDetail
      .json()
      .messages.find((m: { role: string }) => m.role === 'system');
    expect(sysMsg?.content).toContain('Spence Local Qwen');
    expect(sysMsg?.content).toContain('unavailable');

    // Reset health -> pinned session tries spence-qwen once and fails fast without falling over to openrouter-deepseek
    await app.inject({
      method: 'POST',
      url: '/api/providers/spence-qwen/reset-health',
      headers,
    });
    await app.inject({
      method: 'POST',
      url: `/api/sessions/${pinnedSessId}/messages`,
      headers,
      payload: { content: 'Retry pinned provider' },
    });
    await app.ctx.sessionOrchestrator.waitForSessionIdle(pinnedSessId);
    expect(
      mockRunner.dispatches.slice(dispatchesBeforePinned).map((d) => d.input.accountId),
    ).toEqual(['spence-qwen']);

    // 3. Provider CRUD & runner connect sync_provider_probes filtering (excludes openrouter.ai & disabled)
    const ws = await app.injectWS('/ws/runner?secret=runner-secret-123');
    const wsReceived: ServerToRunnerMessage[] = [];
    ws.on('message', (raw) => {
      wsReceived.push(JSON.parse(raw.toString('utf8')) as ServerToRunnerMessage);
    });
    ws.send(
      JSON.stringify({
        type: 'runner_hello',
        runnerId: 'runner-probe-test',
        hostname: 'runner',
        platform: 'linux',
        version: '3.0.0',
        capabilities: [{ harness: 'codex', available: true }],
        activeTurnIds: [],
        timestamp: new Date().toISOString(),
      }),
    );
    await new Promise((r) => setTimeout(r, 40));

    const connectSync = wsReceived.find((m) => m.type === 'sync_provider_probes');
    expect(connectSync).toBeDefined();
    if (connectSync && connectSync.type === 'sync_provider_probes') {
      expect(connectSync.targets.map((t) => t.accountId)).toEqual(['spence-qwen']);
    }

    // Create a second custom provider via POST /api/providers -> synced immediately
    await app.inject({
      method: 'POST',
      url: '/api/providers',
      headers,
      payload: {
        id: 'tailscale-codex',
        name: 'Tailscale Codex',
        harnessType: 'codex',
        modelId: 'gpt-5',
        baseUrl: 'http://spence.tail123.ts.net:8080/v1',
        enabled: true,
      },
    });
    await new Promise((r) => setTimeout(r, 30));
    const afterCreateSync = wsReceived
      .filter((m) => m.type === 'sync_provider_probes')
      .at(-1);
    if (afterCreateSync && afterCreateSync.type === 'sync_provider_probes') {
      expect(afterCreateSync.targets.map((t) => t.accountId).sort()).toEqual([
        'spence-qwen',
        'tailscale-codex',
      ]);
    }

    // Disable it via PATCH -> removed from targets
    await app.inject({
      method: 'PATCH',
      url: '/api/providers/tailscale-codex',
      headers,
      payload: { enabled: false },
    });
    await new Promise((r) => setTimeout(r, 30));
    const afterDisableSync = wsReceived
      .filter((m) => m.type === 'sync_provider_probes')
      .at(-1);
    if (afterDisableSync && afterDisableSync.type === 'sync_provider_probes') {
      expect(afterDisableSync.targets.map((t) => t.accountId)).toEqual(['spence-qwen']);
    }

    // Delete it -> still clean
    await app.inject({
      method: 'DELETE',
      url: '/api/providers/tailscale-codex',
      headers,
    });

    ws.close();
    await app.close();
  });

  it('dispatches per-tier model overrides, prunes deleted providers from policy, and retries failed turns on High', async () => {
    const mockRunner = new MockRunnerDispatcher(async (input) => {
      if (input.accountId === 'spence-qwen' && input.model === 'failing-model') {
        return {
          type: 'turn_result',
          requestId: 'req-fail',
          sessionId: input.sessionId,
          turnId: input.turnId,
          status: 'failed',
          error: 'Model failed',
          errorCode: 'process_error',
          durationMs: 50,
        };
      }
      return {
        type: 'turn_result',
        requestId: 'req-ok',
        sessionId: input.sessionId,
        turnId: input.turnId,
        status: 'completed',
        finalText: `Ran ${input.accountId} with ${input.model}`,
        durationMs: 80,
      };
    });

    const app = await buildApp({
      config: createTestConfig(),
      runnerDispatcher: mockRunner,
    });
    await app.ready();
    const repo = await seedStandardRepoAndProviders(app, headers);

    // Configure antigravity with different models in high vs low, plus a dangling provider ref
    const putPolicyRes = await app.inject({
      method: 'PUT',
      url: '/api/routing/policy',
      headers,
      payload: {
        tiers: {
          high: [{ providerId: 'antigravity', modelId: 'gemini-2.5-pro' }],
          medium: [{ providerId: 'spence-qwen', modelId: 'failing-model' }],
          low: [
            { providerId: 'antigravity', modelId: 'gemini-2.5-flash' },
            { providerId: 'nonexistent-placeholder' },
          ],
        },
        failoverConfig: { allowCrossTierFallback: false },
      },
    });
    expect(putPolicyRes.statusCode).toBe(200);
    expect(putPolicyRes.json().policy.tiers.low).toEqual([
      { providerId: 'antigravity', modelId: 'gemini-2.5-flash' },
    ]);

    // GET /api/routing/policy automatically strips nonexistent provider IDs
    const getPolicyRes = await app.inject({
      method: 'GET',
      url: '/api/routing/policy',
      headers,
    });
    expect(getPolicyRes.statusCode).toBe(200);
    expect(getPolicyRes.json().policy.tiers.low).toEqual([
      { providerId: 'antigravity', modelId: 'gemini-2.5-flash' },
    ]);

    // Deleting a provider prunes it from the stored routing policy
    await app.inject({
      method: 'DELETE',
      url: '/api/providers/copilot',
      headers,
    });
    const policyAfterDelete = await app.ctx.policyStore.getDefault();
    expect(
      policyAfterDelete.tiers.high.some((t) => t.providerId === 'copilot'),
    ).toBe(false);

    // Session runs on medium (spence-qwen + failing-model) and fails cleanly
    const sessRes = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers,
      payload: { repoId: repo.id, title: 'Retry on High test', mode: 'autopilot', phase: 'chat' },
    });
    const sessionId = sessRes.json().session.id as string;

    await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/messages`,
      headers,
      payload: { content: 'Solve tricky bug' },
    });
    await app.ctx.sessionOrchestrator.waitForSessionIdle(sessionId);

    expect(mockRunner.dispatches).toHaveLength(1);
    expect(mockRunner.dispatches[0]!.input.accountId).toBe('spence-qwen');
    expect(mockRunner.dispatches[0]!.input.model).toBe('failing-model');

    const failedDetail = await app.inject({
      method: 'GET',
      url: `/api/sessions/${sessionId}`,
      headers,
    });
    expect(failedDetail.json().session.status).toBe('error');

    // Retry on High via POST /api/sessions/:id/retry
    const retryRes = await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/retry`,
      headers,
      payload: { tier: 'high' },
    });
    expect(retryRes.statusCode).toBe(202);
    await app.ctx.sessionOrchestrator.waitForSessionIdle(sessionId);

    expect(mockRunner.dispatches).toHaveLength(2);
    expect(mockRunner.dispatches[1]!.input.accountId).toBe('antigravity');
    expect(mockRunner.dispatches[1]!.input.model).toBe('gemini-2.5-pro');
    expect(mockRunner.dispatches[1]!.input.tier).toBe('high');

    const retriedDetail = await app.inject({
      method: 'GET',
      url: `/api/sessions/${sessionId}`,
      headers,
    });
    expect(retriedDetail.json().session.status).toBe('idle');
    // User message was NOT duplicated
    const userMsgs = retriedDetail
      .json()
      .messages.filter((m: { role: string }) => m.role === 'user');
    expect(userMsgs).toHaveLength(1);
    const assistantMsg = retriedDetail
      .json()
      .messages.find((m: { role: string }) => m.role === 'assistant');
    expect(assistantMsg.modelId).toBe('gemini-2.5-pro');

    await app.close();
  });

  it('threads project requiredLabels & useWorktrees into dispatchTurn and requestDiff, and surfaces missing-label errors without provider failover', async () => {
    const mockRunner = new MockRunnerDispatcher(async (input) => {
      if (input.prompt.includes('missing-label-trigger')) {
        throw new RunnerUnavailableError(
          'No online runner with labels [godot] — runners offline or missing labels',
          'missing_labels',
        );
      }
      return {
        type: 'turn_result',
        requestId: 'req-ok',
        sessionId: input.sessionId,
        turnId: input.turnId,
        status: 'completed',
        finalText: 'Scene updated',
        durationMs: 40,
      };
    });

    const app = await buildApp({
      config: createTestConfig(),
      runnerDispatcher: mockRunner,
    });
    await app.ready();
    const repo = await seedStandardRepoAndProviders(app, headers);

    const project = await app.ctx.projectStore.create({
      name: 'Godot Arena',
      requiredLabels: ['godot', 'windows'],
      useWorktrees: false,
      repoIds: [repo.id],
    });

    const sessRes = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers,
      payload: {
        projectId: project.id,
        repoId: repo.id,
        title: 'Build player controller',
        mode: 'autopilot',
        phase: 'implement',
      },
    });
    const sessionId = sessRes.json().session.id as string;

    await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/messages`,
      headers,
      payload: { content: 'Add jump physics' },
    });
    await app.ctx.sessionOrchestrator.waitForSessionIdle(sessionId);

    expect(mockRunner.dispatches).toHaveLength(1);
    expect(mockRunner.dispatches[0]!.input.requiredLabels).toEqual(['godot', 'windows']);
    expect(mockRunner.dispatches[0]!.input.useWorktrees).toBe(false);

    const diffRes = await app.inject({
      method: 'GET',
      url: `/api/sessions/${sessionId}/diff`,
      headers,
    });
    expect(diffRes.statusCode).toBe(200);
    expect(mockRunner.diffRequests.at(-1)).toMatchObject({
      requiredLabels: ['godot', 'windows'],
      useWorktrees: false,
    });

    // Missing-label RunnerUnavailableError fails immediately without penalizing provider health or triggering failover
    await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/messages`,
      headers,
      payload: { content: 'missing-label-trigger' },
    });
    await app.ctx.sessionOrchestrator.waitForSessionIdle(sessionId);

    // Only 1 dispatch attempt (no failover across providers)
    expect(mockRunner.dispatches).toHaveLength(2);
    const detail = await app.inject({
      method: 'GET',
      url: `/api/sessions/${sessionId}`,
      headers,
    });
    expect(detail.json().session.status).toBe('error');
    const systemFailureMsg = (detail.json().messages as Array<{ role: string; content: string }>)
      .filter((m) => m.role === 'system')
      .at(-1);
    expect(systemFailureMsg?.content).toContain('No online runner with labels [godot]');
    const activeProvider = await app.ctx.providerStore.getById('antigravity');
    expect(activeProvider?.healthState).toBe('healthy');

    await app.close();
  });

  it('threads computerUse flag, merges computer-use into requiredLabels, and persists screenshot artifacts', async () => {
    const mockRunner = new MockRunnerDispatcher(async (input, opts) => {
      await opts?.onEvent?.({
        type: 'artifact_updated',
        sessionId: input.sessionId,
        turnId: input.turnId,
        timestamp: new Date().toISOString(),
        artifactId: `${input.sessionId}:screenshot:screenshots/notepad.png`,
        kind: 'screenshot',
        title: 'screenshots/notepad.png',
        content: 'data:image/png;base64,iVBORw0KGgo=',
        version: 1,
      });
      return {
        type: 'turn_result',
        requestId: 'req-cu',
        sessionId: input.sessionId,
        turnId: input.turnId,
        status: 'completed',
        finalText: 'Captured screenshot of Notepad.',
        durationMs: 35,
      };
    });

    const app = await buildApp({
      config: createTestConfig(),
      runnerDispatcher: mockRunner,
    });
    await app.ready();
    const repo = await seedStandardRepoAndProviders(app, headers);

    const project = await app.ctx.projectStore.create({
      name: 'Desktop QA',
      requiredLabels: ['windows'],
      repoIds: [repo.id],
    });

    const sessRes = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers,
      payload: {
        projectId: project.id,
        repoId: repo.id,
        title: 'Desktop test',
        mode: 'autopilot',
        phase: 'implement',
        computerUse: true,
      },
    });
    expect(sessRes.statusCode).toBe(201);
    const sessionId = sessRes.json().session.id as string;
    expect(sessRes.json().session.computerUse).toBe(true);

    await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/messages`,
      headers,
      payload: { content: 'Open Notepad and take a screenshot' },
    });
    await app.ctx.sessionOrchestrator.waitForSessionIdle(sessionId);

    expect(mockRunner.dispatches).toHaveLength(1);
    expect(mockRunner.dispatches[0]!.input.computerUse).toBe(true);
    expect(mockRunner.dispatches[0]!.input.requiredLabels).toEqual([
      'windows',
      'computer-use',
    ]);

    const detail = await app.inject({
      method: 'GET',
      url: `/api/sessions/${sessionId}`,
      headers,
    });
    expect(detail.statusCode).toBe(200);
    const screenshotArtifact = (
      detail.json().artifacts as Array<{ name: string; kind: string; content: string }>
    ).find((a) => a.kind === 'screenshot');
    expect(screenshotArtifact).toMatchObject({
      name: 'screenshots/notepad.png',
      kind: 'screenshot',
      content: 'data:image/png;base64,iVBORw0KGgo=',
    });

    // Toggling computerUse off via PATCH updates session state
    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/api/sessions/${sessionId}`,
      headers,
      payload: { computerUse: false },
    });
    expect(patchRes.statusCode).toBe(200);
    expect(patchRes.json().session.computerUse).toBe(false);

    await app.close();
  });

  it('computes effective required labels as the deduplicated project ∪ session ∪ computer-use union', () => {
    expect(computeEffectiveRequiredLabels(null, null)).toEqual([]);
    expect(computeEffectiveRequiredLabels(undefined, { requiredLabels: null })).toEqual([]);
    expect(
      computeEffectiveRequiredLabels(
        { requiredLabels: ['godot', 'windows'] },
        { requiredLabels: ['windows', 'gpu'] },
      ),
    ).toEqual(['godot', 'windows', 'gpu']);
    expect(
      computeEffectiveRequiredLabels(
        { requiredLabels: ['windows'] },
        { requiredLabels: [], computerUse: true },
      ),
    ).toEqual(['windows', 'computer-use']);
    expect(computeEffectiveRequiredLabels({ requiredLabels: ['godot'] }, null)).toEqual(['godot']);
  });

  it('unions session requiredLabels with project labels for dispatch/diff, updates them via PATCH, and preserves them on fork', async () => {
    const mockRunner = new MockRunnerDispatcher();
    const app = await buildApp({
      config: createTestConfig(),
      runnerDispatcher: mockRunner,
    });
    await app.ready();
    const repo = await seedStandardRepoAndProviders(app, headers);

    const project = await app.ctx.projectStore.create({
      name: 'Mixed Labels',
      requiredLabels: ['godot'],
      repoIds: [repo.id],
    });

    const sessRes = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers,
      payload: {
        projectId: project.id,
        repoId: repo.id,
        title: 'Session-level labels',
        mode: 'autopilot',
        phase: 'implement',
        requiredLabels: ['windows', 'gpu'],
      },
    });
    expect(sessRes.statusCode).toBe(201);
    const sessionId = sessRes.json().session.id as string;
    expect(sessRes.json().session.requiredLabels).toEqual(['windows', 'gpu']);

    await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/messages`,
      headers,
      payload: { content: 'Build scene' },
    });
    await app.ctx.sessionOrchestrator.waitForSessionIdle(sessionId);

    expect(mockRunner.dispatches).toHaveLength(1);
    expect(mockRunner.dispatches[0]!.input.requiredLabels).toEqual(['godot', 'windows', 'gpu']);

    const diffRes = await app.inject({
      method: 'GET',
      url: `/api/sessions/${sessionId}/diff`,
      headers,
    });
    expect(diffRes.statusCode).toBe(200);
    expect(mockRunner.diffRequests.at(-1)).toMatchObject({
      requiredLabels: ['godot', 'windows', 'gpu'],
    });

    // PATCH replaces the session's labels
    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/api/sessions/${sessionId}`,
      headers,
      payload: { requiredLabels: ['gpu'] },
    });
    expect(patchRes.statusCode).toBe(200);
    expect(patchRes.json().session.requiredLabels).toEqual(['gpu']);

    await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/messages`,
      headers,
      payload: { content: 'Another turn' },
    });
    await app.ctx.sessionOrchestrator.waitForSessionIdle(sessionId);
    expect(mockRunner.dispatches[1]!.input.requiredLabels).toEqual(['godot', 'gpu']);

    // Forking preserves the parent's session-level labels
    const forkRes = await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/fork`,
      headers,
      payload: { title: 'Forked with labels' },
    });
    expect(forkRes.statusCode).toBe(201);
    expect(forkRes.json().session.requiredLabels).toEqual(['gpu']);

    // Clearing session labels falls back to project labels only
    const patchClear = await app.inject({
      method: 'PATCH',
      url: `/api/sessions/${sessionId}`,
      headers,
      payload: { requiredLabels: null },
    });
    expect(patchClear.statusCode).toBe(200);
    expect(patchClear.json().session.requiredLabels).toEqual([]);

    await app.close();
  });

  it('invokes custom skills via /command with project-scope precedence, modeHint transitions, and autoInject deduplication', async () => {
    const mockRunner = new MockRunnerDispatcher();
    const app = await buildApp({
      config: createTestConfig(),
      runnerDispatcher: mockRunner,
    });
    await app.ready();
    const repo = await seedStandardRepoAndProviders(app, headers);

    const project = await app.ctx.projectStore.create({
      name: 'Skill Project',
      repoIds: [repo.id],
    });

    // Global skill with /review and modeHint: grill_me
    await app.ctx.customSkillStore.create({
      name: 'Global Review',
      slashCommand: '/review',
      modeHint: 'grill_me',
      autoInject: false,
      content: 'GLOBAL_REVIEW_INSTRUCTIONS',
    });

    // Project-scoped override for /review with modeHint: grill_me
    await app.ctx.customSkillStore.create({
      name: 'Project Review',
      projectId: project.id,
      slashCommand: '/review',
      modeHint: 'grill_me',
      autoInject: true,
      content: 'PROJECT_REVIEW_OVERRIDE',
    });

    // Global auto-inject skill
    await app.ctx.customSkillStore.create({
      name: 'TypeScript Strict',
      slashCommand: '/ts-strict',
      modeHint: 'inherit',
      autoInject: true,
      content: 'TS_STRICT_ALWAYS',
    });

    // Disabled auto-inject skill should NOT be injected
    await app.ctx.customSkillStore.create({
      name: 'Disabled Skill',
      slashCommand: '/disabled-cmd',
      autoInject: true,
      enabled: false,
      content: 'NEVER_INJECT_ME',
    });

    // Skill that switches to autopilot mode
    await app.ctx.customSkillStore.create({
      name: 'Quick Fix',
      slashCommand: '/quick-fix',
      modeHint: 'autopilot',
      content: 'QUICK_FIX_BODY',
    });

    const sessRes = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers,
      payload: {
        projectId: project.id,
        repoId: repo.id,
        title: 'Custom skill session',
        mode: 'autopilot',
        phase: 'implement',
      },
    });
    expect(sessRes.statusCode).toBe(201);
    const sessionId = sessRes.json().session.id as string;

    // 1. Invoke /review -> project override wins, switches modeHint to grill_me,
    //    auto-injects TS_STRICT_ALWAYS, and deduplicates Project Review (not double-injected).
    const reviewRes = await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/messages`,
      headers,
      payload: { content: '/review Check auth.ts' },
    });
    expect(reviewRes.statusCode).toBe(201);
    expect(reviewRes.json().slashCommand).toBe('/review');
    expect(reviewRes.json().session.mode).toBe('grill_me');
    expect(reviewRes.json().session.phase).toBe('grill_me');
    expect(reviewRes.json().message.content).toBe('/review Check auth.ts');

    await app.ctx.sessionOrchestrator.waitForSessionIdle(sessionId);
    expect(mockRunner.dispatches).toHaveLength(1);
    const firstPrompt = mockRunner.dispatches[0]!.input.prompt;
    expect(firstPrompt).toContain('PROJECT_REVIEW_OVERRIDE');
    expect(firstPrompt).not.toContain('GLOBAL_REVIEW_INSTRUCTIONS');
    expect(firstPrompt).toContain('Check auth.ts');
    expect(firstPrompt).toContain('TS_STRICT_ALWAYS');
    expect(firstPrompt).not.toContain('NEVER_INJECT_ME');
    // Deduplication: PROJECT_REVIEW_OVERRIDE appears only once (via slash command wrapper, not autoInject)
    expect(firstPrompt.split('PROJECT_REVIEW_OVERRIDE')).toHaveLength(2);

    // 2. Invoke /quick-fix -> switches modeHint back to autopilot, auto-injects both Project Review and TS_STRICT_ALWAYS
    const fixRes = await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/messages`,
      headers,
      payload: { content: '/quick-fix' },
    });
    expect(fixRes.statusCode).toBe(201);
    expect(fixRes.json().slashCommand).toBe('/quick-fix');
    expect(fixRes.json().session.mode).toBe('autopilot');
    expect(fixRes.json().session.phase).toBe('chat');

    await app.ctx.sessionOrchestrator.waitForSessionIdle(sessionId);
    expect(mockRunner.dispatches).toHaveLength(2);
    const secondPrompt = mockRunner.dispatches[1]!.input.prompt;
    expect(secondPrompt).toContain('QUICK_FIX_BODY');
    expect(secondPrompt).toContain('Follow the skill instructions above.');
    expect(secondPrompt).toContain('PROJECT_REVIEW_OVERRIDE');
    expect(secondPrompt).toContain('TS_STRICT_ALWAYS');

    await app.close();
  });

  it('populates skillContext with enabled triggerMode=auto skills (project-over-global precedence, slash deduplication)', async () => {
    const mockRunner = new MockRunnerDispatcher();
    const app = await buildApp({
      config: createTestConfig(),
      runnerDispatcher: mockRunner,
    });
    await app.ready();
    const repo = await seedStandardRepoAndProviders(app, headers);

    const project = await app.ctx.projectStore.create({
      name: 'Auto Skill Project',
      repoIds: [repo.id],
    });

    // Global auto-trigger skill (will be overridden by project skill with same name)
    await app.ctx.customSkillStore.create({
      name: 'Memory Manager',
      description: 'Global memory rules',
      slashCommand: '/memory',
      triggerMode: 'auto',
      content: 'GLOBAL_MEMORY_SKILL',
    });

    // Project override for Memory Manager
    await app.ctx.customSkillStore.create({
      name: 'Memory Manager',
      projectId: project.id,
      description: 'Project memory rules',
      slashCommand: '/memory',
      triggerMode: 'auto',
      content: 'PROJECT_MEMORY_SKILL',
    });

    // Global auto-trigger skill without slash command
    await app.ctx.customSkillStore.create({
      name: 'K8s Diagnostics',
      description: 'Inspect pods and logs',
      triggerMode: 'auto',
      content: 'K8S_DIAG_SKILL',
    });

    // Manual skill should NOT appear in skillContext
    await app.ctx.customSkillStore.create({
      name: 'Manual Only',
      slashCommand: '/manual-only',
      triggerMode: 'manual',
      content: 'MANUAL_ONLY_SKILL',
    });

    // Always skill should be injected in prompt, NOT in skillContext
    await app.ctx.customSkillStore.create({
      name: 'Always On',
      triggerMode: 'always',
      content: 'ALWAYS_ON_SKILL',
    });

    // Disabled auto skill should NOT appear in skillContext
    await app.ctx.customSkillStore.create({
      name: 'Disabled Auto',
      triggerMode: 'auto',
      enabled: false,
      content: 'DISABLED_AUTO_SKILL',
    });

    const sessRes = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers,
      payload: {
        projectId: project.id,
        repoId: repo.id,
        title: 'Auto-trigger skill session',
        mode: 'autopilot',
        phase: 'implement',
      },
    });
    expect(sessRes.statusCode).toBe(201);
    const sessionId = sessRes.json().session.id as string;

    // Normal prompt: Memory Manager (project override) + K8s Diagnostics appear in skillContext
    await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/messages`,
      headers,
      payload: { content: 'Please check our memory setup' },
    });
    await app.ctx.sessionOrchestrator.waitForSessionIdle(sessionId);
    expect(mockRunner.dispatches).toHaveLength(1);
    const firstDispatch = mockRunner.dispatches[0]!.input;
    expect(firstDispatch.prompt).toContain('ALWAYS_ON_SKILL');
    expect(firstDispatch.skillContext?.skills.map((s) => s.name)).toEqual([
      'K8s Diagnostics',
      'Memory Manager',
    ]);
    expect(
      firstDispatch.skillContext?.skills.find((s) => s.name === 'Memory Manager')?.content,
    ).toBe('PROJECT_MEMORY_SKILL');

    // Explicit /memory slash command: Memory Manager is injected via slash and excluded from skillContext
    await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/messages`,
      headers,
      payload: { content: '/memory save this fact' },
    });
    await app.ctx.sessionOrchestrator.waitForSessionIdle(sessionId);
    expect(mockRunner.dispatches).toHaveLength(2);
    const secondDispatch = mockRunner.dispatches[1]!.input;
    expect(secondDispatch.prompt).toContain('PROJECT_MEMORY_SKILL');
    expect(secondDispatch.skillContext?.skills.map((s) => s.name)).toEqual(['K8s Diagnostics']);

    await app.close();
  });
});

describe('Session memory context dispatch', () => {
  const headers = { authorization: 'Bearer test-api-key' };

  it('attaches memoryContext with a scoped turn token for every session (persistent memory is always on)', async () => {
    const mockRunner = new MockRunnerDispatcher(async (input) => ({
      type: 'turn_result',
      requestId: 'req-1',
      sessionId: input.sessionId,
      turnId: input.turnId,
      status: 'completed',
      finalText: 'Done',
      durationMs: 10,
    }));

    const config = createTestConfig();
    const app = await buildApp({
      config,
      runnerDispatcher: mockRunner,
    });

    const repo = await seedStandardRepoAndProviders(app, headers);

    // Seed a pinned global memory via the user API
    const memRes = await app.inject({
      method: 'POST',
      url: '/api/memories',
      headers,
      payload: {
        scope: 'global',
        title: 'Pinned rule',
        content: 'Always run typecheck before committing.',
        pinned: true,
      },
    });
    expect(memRes.statusCode).toBe(201);

    // Session with memory enabled (default)
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers,
      payload: {
        repoId: repo.id,
        title: 'Memory session',
        initialMessage: 'Hello',
      },
    });
    expect(createRes.statusCode).toBe(201);
    const sessionId = createRes.json().session.id;
    expect(createRes.json().session.memoryEnabled).toBe(true);

    await app.ctx.sessionOrchestrator.waitForSessionIdle(sessionId);

    expect(mockRunner.dispatches).toHaveLength(1);
    const dispatchInput = mockRunner.dispatches[0]!.input;
    const memoryContext = dispatchInput.memoryContext;
    expect(memoryContext).toBeDefined();
    expect(memoryContext!.enabled).toBe(true);
    expect(memoryContext!.projectId).toBeNull();
    expect(memoryContext!.promptBlock).toContain('Pinned rule');
    expect(memoryContext!.promptBlock).toContain('Always run typecheck');
    expect(memoryContext!.turnToken).toBeTruthy();

    const tokenPayload = verifyMemoryTurnToken(
      deriveSubkey(config.masterEncryptionKey, 'agentmesh-memory-turn-token-v1'),
      memoryContext!.turnToken!,
    );
    expect(tokenPayload).not.toBeNull();
    expect(tokenPayload!.sessionId).toBe(sessionId);
    expect(tokenPayload!.turnId).toBe(dispatchInput.turnId);
    expect(tokenPayload!.projectId).toBeNull();

    // Persistent memory is always on: even a session whose legacy
    // `memoryEnabled` flag is false still receives memory context. The
    // column is kept in Postgres for backwards compatibility only.
    const createOff = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers,
      payload: {
        repoId: repo.id,
        title: 'Legacy memory-flag session',
        memoryEnabled: false,
        initialMessage: 'Hello',
      },
    });
    expect(createOff.statusCode).toBe(201);
    const offSessionId = createOff.json().session.id;
    expect(createOff.json().session.memoryEnabled).toBe(false);

    await app.ctx.sessionOrchestrator.waitForSessionIdle(offSessionId);

    expect(mockRunner.dispatches).toHaveLength(2);
    const offContext = mockRunner.dispatches[1]!.input.memoryContext;
    expect(offContext).toBeDefined();
    expect(offContext!.enabled).toBe(true);
    expect(offContext!.promptBlock).toContain('Pinned rule');

    // The memoryEnabled field remains patchable for API backwards compatibility
    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/api/sessions/${offSessionId}`,
      headers,
      payload: { memoryEnabled: true },
    });
    expect(patchRes.statusCode).toBe(200);
    expect(patchRes.json().session.memoryEnabled).toBe(true);

    await app.close();
  });
});

describe('Session context usage tracking', () => {
  const headers = { authorization: 'Bearer test-api-key' };

  it('records per-turn context usage and hydrates SessionContextUsage on GET /api/sessions/:id', async () => {
    let turnSeq = 0;
    const mockRunner = new MockRunnerDispatcher(async (input) => {
      turnSeq += 1;
      return {
        type: 'turn_result',
        requestId: `req-ctx-${turnSeq}`,
        sessionId: input.sessionId,
        turnId: input.turnId,
        status: 'completed',
        finalText: 'Done',
        usage:
          turnSeq === 1
            ? {
                inputTokens: 1200,
                outputTokens: 340,
                cacheReadTokens: 40_000,
                cacheWriteTokens: 2_000,
                estimatedCostUsd: 0.05,
                contextTokens: 43_520,
                contextWindowTokens: 200_000,
              }
            : {
                inputTokens: 800,
                outputTokens: 160,
                cacheReadTokens: 43_000,
                cacheWriteTokens: 0,
                estimatedCostUsd: 0.03,
                contextTokens: 44_200,
                contextWindowTokens: 200_000,
              },
        durationMs: 100,
      };
    });

    const config = createTestConfig();
    const app = await buildApp({
      config,
      runnerDispatcher: mockRunner,
    });

    const repo = await seedStandardRepoAndProviders(app, headers);

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers,
      payload: {
        repoId: repo.id,
        title: 'Context usage session',
        initialMessage: 'Hello',
      },
    });
    expect(createRes.statusCode).toBe(201);
    const sessionId = createRes.json().session.id;

    await app.ctx.sessionOrchestrator.waitForSessionIdle(sessionId);

    const detail1 = await app.inject({
      method: 'GET',
      url: `/api/sessions/${sessionId}`,
      headers,
    });
    expect(detail1.statusCode).toBe(200);
    const usage1 = detail1.json().contextUsage;
    expect(usage1).not.toBeNull();
    expect(usage1.currentContextTokens).toBe(43_520);
    // Harness-reported limit wins over the built-in model map
    expect(usage1.contextWindowTokens).toBe(200_000);
    expect(usage1.lastInputTokens).toBe(1_200);
    expect(usage1.lastOutputTokens).toBe(340);
    expect(usage1.lastCacheReadTokens).toBe(40_000);
    expect(usage1.lastCacheWriteTokens).toBe(2_000);
    expect(usage1.turnCount).toBe(1);
    expect(usage1.model).toBeTruthy();
    expect(usage1.providerId).toBeTruthy();
    expect(usage1.updatedAt).toBeTruthy();

    // Second turn accumulates session totals and refreshes the latest snapshot
    const msgRes = await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/messages`,
      headers,
      payload: { content: 'Again' },
    });
    expect([200, 201, 202]).toContain(msgRes.statusCode);
    await app.ctx.sessionOrchestrator.waitForSessionIdle(sessionId);

    const detail2 = await app.inject({
      method: 'GET',
      url: `/api/sessions/${sessionId}`,
      headers,
    });
    const usage2 = detail2.json().contextUsage;
    expect(usage2.currentContextTokens).toBe(44_200);
    expect(usage2.turnCount).toBe(2);
    expect(usage2.totalInputTokens).toBe(2_000);
    expect(usage2.totalOutputTokens).toBe(500);
    expect(usage2.totalCacheReadTokens).toBe(83_000);
    expect(usage2.totalCacheWriteTokens).toBe(2_000);
    // CLI providers default to costTier: 'subscription', so synthetic CLI dollar estimates are zeroed out.
    expect(usage2.totalCostUsd).toBe(0);

    await app.close();
  });
});

describe('Per-provider max concurrency (queueing, spillover, cancellation)', () => {
  const headers = { authorization: 'Bearer test-api-key' };

  function createGate() {
    let release!: () => void;
    const promise = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { promise, release };
  }

  async function fetchSessionStatus(
    app: Awaited<ReturnType<typeof buildApp>>,
    sessionId: string,
  ): Promise<string> {
    const res = await app.inject({
      method: 'GET',
      url: `/api/sessions/${sessionId}`,
      headers,
    });
    return res.json().session.status as string;
  }

  async function waitForSessionStatus(
    app: Awaited<ReturnType<typeof buildApp>>,
    sessionId: string,
    expected: string,
  ): Promise<void> {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      if ((await fetchSessionStatus(app, sessionId)) === expected) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`Timed out waiting for session ${sessionId} to reach status "${expected}"`);
  }

  async function waitForDispatchCount(
    mockRunner: MockRunnerDispatcher,
    count: number,
  ): Promise<void> {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && mockRunner.dispatches.length < count) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(mockRunner.dispatches.length).toBeGreaterThanOrEqual(count);
  }

  function completedResult(input: ServerDispatchTurnInput): RunnerTurnResultMessage {
    return {
      type: 'turn_result',
      requestId: 'req-concurrency',
      sessionId: input.sessionId,
      turnId: input.turnId,
      status: 'completed',
      finalText: 'done',
      durationMs: 10,
    };
  }

  it('queues pinned turns at a full provider FIFO, emits session_notice, and dispatches when a slot frees', async () => {
    const gate = createGate();
    let blockerDispatched!: () => void;
    const blockerReady = new Promise<void>((resolve) => {
      blockerDispatched = resolve;
    });

    const mockRunner = new MockRunnerDispatcher(async (input) => {
      if (input.prompt.includes('Task A')) {
        blockerDispatched();
        await gate.promise;
      }
      return completedResult(input);
    });

    const app = await buildApp({
      config: createTestConfig(),
      runnerDispatcher: mockRunner,
    });
    const repo = await seedStandardRepoAndProviders(app, headers);

    const capRes = await app.inject({
      method: 'PATCH',
      url: '/api/providers/spence-qwen',
      headers,
      payload: { maxConcurrentTurns: 1 },
    });
    expect(capRes.statusCode).toBe(200);
    expect(capRes.json().provider.maxConcurrentTurns).toBe(1);

    // Session A pinned to spence-qwen holds the only slot
    const aRes = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers,
      payload: {
        repoId: repo.id,
        title: 'Concurrency A',
        mode: 'interactive',
        phase: 'chat',
        routingOverride: 'spence-qwen',
        initialMessage: 'Task A',
      },
    });
    expect(aRes.statusCode).toBe(201);
    const sessionA = aRes.json().session.id;
    await blockerReady;

    // Session B pinned to the same provider must queue. Create it first, then
    // subscribe, then send the message so the queue notice is deterministically
    // captured (a concurrent initialMessage dispatch could emit before we
    // attach).
    const bRes = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers,
      payload: {
        repoId: repo.id,
        title: 'Concurrency B',
        mode: 'interactive',
        phase: 'chat',
        routingOverride: 'spence-qwen',
      },
    });
    const sessionB = bRes.json().session.id;

    const notices: RunnerTurnEvent[] = [];
    const unsubscribe = app.ctx.sessionEventBus.subscribe(sessionB, (envelope) => {
      notices.push(envelope.event);
    });

    await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionB}/messages`,
      headers,
      payload: { content: 'Task B' },
    });

    await waitForSessionStatus(app, sessionB, 'queued');

    // B has NOT been dispatched yet; the limiter reports the queued waiter
    expect(mockRunner.dispatches).toHaveLength(1);
    expect(app.ctx.providerConcurrency.getSnapshot('spence-qwen', 1)).toEqual({
      activeTurns: 1,
      maxConcurrentTurns: 1,
      queuedTurns: 1,
    });

    const notice = notices.find((event) => event.type === 'session_notice');
    expect(notice).toBeTruthy();
    expect(notice && notice.type === 'session_notice' ? notice.summary : '').toContain(
      'Waiting for slot on Spence Qwen',
    );

    // Session C queues FIFO behind B
    const cRes = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers,
      payload: {
        repoId: repo.id,
        title: 'Concurrency C',
        mode: 'interactive',
        phase: 'chat',
        routingOverride: 'spence-qwen',
        initialMessage: 'Task C',
      },
    });
    const sessionC = cRes.json().session.id;
    await waitForSessionStatus(app, sessionC, 'queued');
    expect(app.ctx.providerConcurrency.getSnapshot('spence-qwen', 1).queuedTurns).toBe(2);
    expect(mockRunner.dispatches).toHaveLength(1);

    // Freeing A's slot dispatches B, then C (FIFO)
    gate.release();
    await app.ctx.sessionOrchestrator.waitForSessionIdle(sessionA);
    await waitForDispatchCount(mockRunner, 3);
    await app.ctx.sessionOrchestrator.waitForSessionIdle(sessionB);
    await app.ctx.sessionOrchestrator.waitForSessionIdle(sessionC);

    expect(mockRunner.dispatches.map((d) => d.input.accountId)).toEqual([
      'spence-qwen',
      'spence-qwen',
      'spence-qwen',
    ]);
    expect(mockRunner.dispatches[1]!.input.prompt).toContain('Task B');
    expect(mockRunner.dispatches[2]!.input.prompt).toContain('Task C');
    expect(app.ctx.providerConcurrency.getSnapshot('spence-qwen', 1).activeTurns).toBe(0);
    expect(await fetchSessionStatus(app, sessionB)).toBe('idle');

    unsubscribe();
    await app.close();
  });

  it('spills auto-routed turns over to the next provider when the primary is at capacity', async () => {
    const gate = createGate();
    let blockerDispatched!: () => void;
    const blockerReady = new Promise<void>((resolve) => {
      blockerDispatched = resolve;
    });

    const mockRunner = new MockRunnerDispatcher(async (input) => {
      if (input.prompt.includes('Blocker')) {
        blockerDispatched();
        await gate.promise;
      }
      return completedResult(input);
    });

    const app = await buildApp({
      config: createTestConfig(),
      runnerDispatcher: mockRunner,
    });
    const repo = await seedStandardRepoAndProviders(app, headers);

    await app.inject({
      method: 'PATCH',
      url: '/api/providers/spence-qwen',
      headers,
      payload: { maxConcurrentTurns: 1 },
    });

    // Session A takes spence-qwen's only slot (medium tier order: spence-qwen first)
    const aRes = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers,
      payload: {
        repoId: repo.id,
        title: 'Spillover A',
        mode: 'interactive',
        phase: 'chat',
        initialMessage: 'Blocker',
      },
    });
    const sessionA = aRes.json().session.id;
    await blockerReady;
    expect(mockRunner.dispatches[0]!.input.accountId).toBe('spence-qwen');

    // Session B (same tier routing) spills over to the next eligible provider
    const bRes = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers,
      payload: {
        repoId: repo.id,
        title: 'Spillover B',
        mode: 'interactive',
        phase: 'chat',
        initialMessage: 'Spillover',
      },
    });
    const sessionB = bRes.json().session.id;

    await app.ctx.sessionOrchestrator.waitForSessionIdle(sessionB);

    expect(mockRunner.dispatches).toHaveLength(2);
    expect(mockRunner.dispatches[1]!.input.accountId).toBe('openrouter-deepseek');
    expect(await fetchSessionStatus(app, sessionB)).toBe('idle');

    gate.release();
    await app.ctx.sessionOrchestrator.waitForSessionIdle(sessionA);
    await app.close();
  });

  it('cancels a queued turn immediately without dispatching it', async () => {
    const gate = createGate();
    let blockerDispatched!: () => void;
    const blockerReady = new Promise<void>((resolve) => {
      blockerDispatched = resolve;
    });

    const mockRunner = new MockRunnerDispatcher(async (input) => {
      if (input.prompt.includes('Blocker')) {
        blockerDispatched();
        await gate.promise;
      }
      return completedResult(input);
    });

    const app = await buildApp({
      config: createTestConfig(),
      runnerDispatcher: mockRunner,
    });
    const repo = await seedStandardRepoAndProviders(app, headers);

    await app.inject({
      method: 'PATCH',
      url: '/api/providers/spence-qwen',
      headers,
      payload: { maxConcurrentTurns: 1 },
    });

    const aRes = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers,
      payload: {
        repoId: repo.id,
        title: 'Cancel A',
        mode: 'interactive',
        phase: 'chat',
        routingOverride: 'spence-qwen',
        initialMessage: 'Blocker',
      },
    });
    const sessionA = aRes.json().session.id;
    await blockerReady;

    const bRes = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers,
      payload: {
        repoId: repo.id,
        title: 'Cancel B',
        mode: 'interactive',
        phase: 'chat',
        routingOverride: 'spence-qwen',
        initialMessage: 'Queued task',
      },
    });
    const sessionB = bRes.json().session.id;
    await waitForSessionStatus(app, sessionB, 'queued');

    const cancelRes = await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionB}/cancel`,
      headers,
      payload: { reason: 'User changed their mind' },
    });
    expect(cancelRes.statusCode).toBe(200);

    await waitForSessionStatus(app, sessionB, 'idle');
    expect(app.ctx.providerConcurrency.getSnapshot('spence-qwen', 1).queuedTurns).toBe(0);

    // Let the blocker finish; the cancelled turn must never dispatch
    gate.release();
    await app.ctx.sessionOrchestrator.waitForSessionIdle(sessionA);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(mockRunner.dispatches).toHaveLength(1);
    expect(mockRunner.dispatches[0]!.input.prompt).toContain('Blocker');

    await app.close();
  });

  it('releases the slot on provider failure so queued turns proceed during failover', async () => {
    const gate = createGate();
    let failDispatched!: () => void;
    const failReady = new Promise<void>((resolve) => {
      failDispatched = resolve;
    });

    const mockRunner = new MockRunnerDispatcher(async (input) => {
      if (input.prompt.includes('Fail503') && input.accountId === 'spence-qwen') {
        // Hold the slot until B has queued, then fail with 503
        failDispatched();
        await gate.promise;
        return {
          type: 'turn_result',
          requestId: 'req-503',
          sessionId: input.sessionId,
          turnId: input.turnId,
          status: 'failed',
          error: 'upstream unavailable',
          errorCode: 'service_unavailable',
          httpStatus: 503,
          durationMs: 15,
        };
      }
      return completedResult(input);
    });

    const app = await buildApp({
      config: createTestConfig(),
      runnerDispatcher: mockRunner,
    });
    const repo = await seedStandardRepoAndProviders(app, headers);

    await app.inject({
      method: 'PATCH',
      url: '/api/providers/spence-qwen',
      headers,
      payload: { maxConcurrentTurns: 1 },
    });

    // Session A occupies spence-qwen's only slot (gated, then fails with 503)
    const aRes = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers,
      payload: {
        repoId: repo.id,
        title: 'Failover A',
        mode: 'interactive',
        phase: 'chat',
        initialMessage: 'Fail503',
      },
    });
    const sessionA = aRes.json().session.id;
    await failReady;

    // Session B pinned to spence-qwen queues while A holds the slot
    const bRes = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers,
      payload: {
        repoId: repo.id,
        title: 'Failover B',
        mode: 'interactive',
        phase: 'chat',
        routingOverride: 'spence-qwen',
        initialMessage: 'QueuedTask',
      },
    });
    const sessionB = bRes.json().session.id;
    await waitForSessionStatus(app, sessionB, 'queued');

    // A's failed attempt releases the slot -> B proceeds; A fails over to
    // openrouter-deepseek
    gate.release();
    await waitForDispatchCount(mockRunner, 3);
    await app.ctx.sessionOrchestrator.waitForSessionIdle(sessionA);
    await app.ctx.sessionOrchestrator.waitForSessionIdle(sessionB);

    const accounts = mockRunner.dispatches.map((d) => d.input.accountId).sort();
    expect(accounts).toEqual(['openrouter-deepseek', 'spence-qwen', 'spence-qwen']);

    const bDispatch = mockRunner.dispatches.find((d) =>
      d.input.prompt.includes('QueuedTask'),
    );
    expect(bDispatch?.input.accountId).toBe('spence-qwen');

    const aFailover = mockRunner.dispatches.find(
      (d) => d.input.prompt.includes('Fail503') && d.input.accountId === 'openrouter-deepseek',
    );
    expect(aFailover).toBeTruthy();

    expect(app.ctx.providerConcurrency.getSnapshot('spence-qwen', 1).activeTurns).toBe(0);
    await app.close();
  });

  it('dispatches local custom provider with httpTimeoutMs/preflightRequired, fails over via fallbackProviderId on preflight_unreachable (pinned & tier & pre-dispatch cooldown), and surfaces clean error without fallback', async () => {
    let localHealthy = true;
    const mockRunner = new MockRunnerDispatcher(async (input) => {
      if (input.accountId === 'local-workstation' && !localHealthy) {
        return {
          type: 'turn_result',
          requestId: 'req-preflight-fail',
          sessionId: input.sessionId,
          turnId: input.turnId,
          status: 'failed',
          error: 'Custom endpoint unreachable (http://my-workstation:8080/v1/models): connect ECONNREFUSED',
          errorCode: 'preflight_unreachable',
          httpStatus: 503,
          durationMs: 12,
        };
      }
      return {
        type: 'turn_result',
        requestId: 'req-ok',
        sessionId: input.sessionId,
        turnId: input.turnId,
        status: 'completed',
        finalText: `Completed on ${input.accountId}`,
        externalSessionId: `ext-${input.accountId}`,
        durationMs: 50,
      };
    });

    const app = await buildApp({
      config: createTestConfig(),
      runnerDispatcher: mockRunner,
    });
    await app.ready();

    const warnSpy = vi.spyOn(app.log, 'warn');

    const repoRes = await app.inject({
      method: 'POST',
      url: '/api/repos',
      headers,
      payload: {
        name: 'local-repo',
        cloneUrl: 'https://github.com/org/local-repo.git',
      },
    });
    const repoId = repoRes.json().repo.id as string;

    // Seed cloud fallback, local primary with fallback, and local standalone without fallback
    await app.inject({
      method: 'POST',
      url: '/api/providers',
      headers,
      payload: {
        id: 'cloud-sonnet',
        name: 'OpenRouter Sonnet',
        kind: 'openrouter',
        harnessType: 'claude',
        modelId: 'anthropic/claude-sonnet-4.5',
        credentials: { apiKey: 'sk-or-test' },
      },
    });
    await app.inject({
      method: 'POST',
      url: '/api/providers',
      headers,
      payload: {
        id: 'other-tier-provider',
        name: 'Other Tier Provider',
        harnessType: 'copilot',
        modelId: 'gpt-5',
      },
    });
    await app.inject({
      method: 'POST',
      url: '/api/providers',
      headers,
      payload: {
        id: 'local-workstation',
        name: 'Local Workstation LLM',
        kind: 'custom',
        harnessType: 'codex',
        baseUrl: 'http://my-workstation:8080/v1',
        modelId: 'local-model',
        httpTimeoutMs: 180_000,
        fallbackProviderId: 'cloud-sonnet',
        credentials: { apiKey: 'local-secret-token' },
      },
    });
    await app.inject({
      method: 'POST',
      url: '/api/providers',
      headers,
      payload: {
        id: 'local-no-fallback',
        name: 'Local Workstation Standalone',
        kind: 'custom',
        harnessType: 'codex',
        baseUrl: 'http://my-workstation:8081/v1',
        modelId: 'local-model',
        httpTimeoutMs: 120_000,
      },
    });

    await app.inject({
      method: 'PUT',
      url: '/api/routing/policy',
      headers,
      payload: {
        tiers: {
          high: [{ providerId: 'cloud-sonnet' }],
          medium: [{ providerId: 'local-workstation' }, { providerId: 'other-tier-provider' }],
          low: [{ providerId: 'local-no-fallback' }],
        },
      },
    });

    // 1. Healthy local dispatch passes httpTimeoutMs + preflightRequired
    const healthySess = (
      await app.inject({
        method: 'POST',
        url: '/api/sessions',
        headers,
        payload: {
          repoId,
          title: 'Healthy Local',
          routingOverride: 'local-workstation',
          initialMessage: 'Hello local model',
        },
      })
    ).json().session.id as string;
    await app.ctx.sessionOrchestrator.waitForSessionIdle(healthySess);
    expect(mockRunner.dispatches).toHaveLength(1);
    expect(mockRunner.dispatches[0]?.input).toMatchObject({
      accountId: 'local-workstation',
      httpTimeoutMs: 180_000,
      preflightRequired: true,
    });

    // 2. Pinned local fails pre-flight -> immediately fails over to fallbackProviderId (cloud-sonnet)
    localHealthy = false;
    mockRunner.dispatches.length = 0;
    const pinnedSess = (
      await app.inject({
        method: 'POST',
        url: '/api/sessions',
        headers,
        payload: {
          repoId,
          title: 'Pinned Fallback',
          routingOverride: 'local-workstation',
        },
      })
    ).json().session.id as string;

    const pinnedEvents: RunnerTurnEvent[] = [];
    const unsubPinned = app.ctx.sessionEventBus.subscribe(pinnedSess, (env) =>
      pinnedEvents.push(env.event),
    );
    await app.inject({
      method: 'POST',
      url: `/api/sessions/${pinnedSess}/messages`,
      headers,
      payload: { content: 'Run while workstation endpoint is offline' },
    });
    await app.ctx.sessionOrchestrator.waitForSessionIdle(pinnedSess);
    unsubPinned();

    expect(mockRunner.dispatches.map((d) => d.input.accountId)).toEqual([
      'local-workstation',
      'cloud-sonnet',
    ]);
    const pinnedFailoverEvt = pinnedEvents.find((e) => e.type === 'failover_notice');
    expect(pinnedFailoverEvt).toMatchObject({
      type: 'failover_notice',
      fromAccountId: 'local-workstation',
      toAccountId: 'cloud-sonnet',
    });
    expect(pinnedEvents.some((e) => e.type === 'turn_completed')).toBe(true);
    expect(
      warnSpy.mock.calls.some(
        (args) =>
          typeof args[0] === 'object' &&
          args[0] !== null &&
          (args[0] as Record<string, unknown>).event === 'turn_failover' &&
          (args[0] as Record<string, unknown>).preflightFailed === true &&
          (args[0] as Record<string, unknown>).toProviderId === 'cloud-sonnet',
      ),
    ).toBe(true);

    // 3. Pre-dispatch cooldown on local-workstation -> tier-routed session routes via fallbackProviderId (cloud-sonnet) before other-tier-provider
    mockRunner.dispatches.length = 0;
    const tierSess = (
      await app.inject({
        method: 'POST',
        url: '/api/sessions',
        headers,
        payload: {
          repoId,
          title: 'Tier Pre-Dispatch Fallback',
          mode: 'autopilot',
          phase: 'chat',
        },
      })
    ).json().session.id as string;
    const tierEvents: RunnerTurnEvent[] = [];
    const unsubTier = app.ctx.sessionEventBus.subscribe(tierSess, (env) =>
      tierEvents.push(env.event),
    );
    await app.inject({
      method: 'POST',
      url: `/api/sessions/${tierSess}/messages`,
      headers,
      payload: { content: 'Tier task while local in cooldown' },
    });
    await app.ctx.sessionOrchestrator.waitForSessionIdle(tierSess);
    unsubTier();

    expect(mockRunner.dispatches.map((d) => d.input.accountId)).toEqual(['cloud-sonnet']);
    expect(tierEvents.find((e) => e.type === 'failover_notice')).toMatchObject({
      type: 'failover_notice',
      fromAccountId: 'local-workstation',
      toAccountId: 'cloud-sonnet',
    });

    // 4. Unreachable local provider WITHOUT fallbackProviderId -> surfaces clean structured error
    mockRunner.setHandler(async (input) => ({
      type: 'turn_result',
      requestId: 'req-no-fb',
      sessionId: input.sessionId,
      turnId: input.turnId,
      status: 'failed',
      error: 'Custom endpoint unreachable (http://my-workstation:8081/v1/models): timed out after 3000ms',
      errorCode: 'preflight_unreachable',
      httpStatus: 503,
      durationMs: 3_000,
    }));
    const noFbSess = (
      await app.inject({
        method: 'POST',
        url: '/api/sessions',
        headers,
        payload: {
          repoId,
          title: 'No Fallback Error',
          routingOverride: 'local-no-fallback',
        },
      })
    ).json().session.id as string;
    const noFbEvents: RunnerTurnEvent[] = [];
    const unsubNoFb = app.ctx.sessionEventBus.subscribe(noFbSess, (env) =>
      noFbEvents.push(env.event),
    );
    await app.inject({
      method: 'POST',
      url: `/api/sessions/${noFbSess}/messages`,
      headers,
      payload: { content: 'Should fail cleanly' },
    });
    await app.ctx.sessionOrchestrator.waitForSessionIdle(noFbSess);
    unsubNoFb();

    const failedEvt = noFbEvents.find((e) => e.type === 'turn_failed');
    expect(failedEvt).toBeDefined();
    if (failedEvt && failedEvt.type === 'turn_failed') {
      expect(failedEvt.errorCode).toBe('preflight_unreachable');
      expect(failedEvt.httpStatus).toBe(503);
      expect(failedEvt.error).toContain('no fallbackProviderId configured');
    }
    const noFbDetail = await app.inject({
      method: 'GET',
      url: `/api/sessions/${noFbSess}`,
      headers,
    });
    expect(noFbDetail.json().session.status).toBe('error');

    await app.close();
  });

  it('auto-starts Strata on demand when autoStartEnabled=true, fails over when disabled or start fails, and tracks activity', async () => {
    const mockRunner = new MockRunnerDispatcher();
    const baseStrata = {
      installed: true,
      state: 'stopped' as const,
      preset: 'qwen4-lan',
      availablePresets: ['qwen4-lan'],
      expectedAccess: 'lan' as const,
      configuredAccess: 'lan' as const,
      port: 8080,
      lanAddresses: ['192.168.20.159'],
      endpoints: ['http://192.168.20.159:8080'],
      bindStatus: 'not_listening' as const,
      bindOk: false,
      listenAddresses: [],
      healthOk: false,
      modelsOk: false,
      modelId: 'qwen4-35b-a3b',
      contextTokens: 262144,
      expectedContextTokens: 262144,
      freeMemoryMb: 32000,
      firewallRuleOk: true,
      autoStartEnabled: true,
      idleStopMinutes: 30,
      warnings: [],
      lastError: null,
      checkedAt: new Date().toISOString(),
    };

    let currentStrata: typeof baseStrata & { state: 'stopped' | 'running' | 'misconfigured' } = {
      ...baseStrata,
    };
    let controlOutcomeOk = true;
    let controlBindOk = true;
    const controlCalls: Array<{ runnerId: string; action: string; reason?: string }> = [];
    const activityCalls: number[] = [];

    mockRunner.findStrataRunnerForBaseUrl = (baseUrl) => {
      if (baseUrl?.includes('192.168.20.159:8080')) {
        return {
          runnerId: 'chris-desktop',
          hostname: 'CHRIS-DESKTOP',
          platform: 'win32',
          version: '3.14.0',
          role: 'local',
          labels: [],
          priority: 10,
          dedicated: false,
          capabilities: [],
          activeTurnIds: [],
          connectedAt: baseStrata.checkedAt,
          lastHeartbeatAt: baseStrata.checkedAt,
          strata: currentStrata,
        };
      }
      return null;
    };
    mockRunner.controlStrata = async ({ runnerId, action, reason }) => {
      controlCalls.push({ runnerId, action, reason });
      if (controlOutcomeOk) {
        currentStrata = {
          ...currentStrata,
          state: 'running',
          bindStatus: 'lan' as never,
          bindOk: controlBindOk,
          healthOk: true,
          modelsOk: true,
        };
      } else {
        currentStrata = {
          ...currentStrata,
          state: 'misconfigured',
          bindOk: false,
          lastError: 'Bound to 127.0.0.1 only',
        };
      }
      return {
        ok: controlOutcomeOk && controlBindOk,
        runner: mockRunner.findStrataRunnerForBaseUrl('http://192.168.20.159:8080/v1')!,
        strata: currentStrata,
        error: controlOutcomeOk ? null : 'Bound to 127.0.0.1 only',
        durationMs: 15,
      };
    };
    mockRunner.markStrataActivity = (_runnerId, delta = 0) => {
      activityCalls.push(delta);
    };

    const app = await buildApp({
      config: createTestConfig(),
      runnerDispatcher: mockRunner,
      startShipPoller: false,
      logger: false,
    });
    await app.ready();
    const headers = { authorization: 'Bearer test-api-key' };

    const repoRes = await app.inject({
      method: 'POST',
      url: '/api/repos',
      headers,
      payload: {
        name: 'strata-app',
        cloneUrl: 'https://github.com/acme/strata-app.git',
      },
    });
    expect(repoRes.statusCode).toBe(201);
    const repo = repoRes.json().repo as { id: string };

    await app.ctx.providerStore.create({
      id: 'cloud-sonnet',
      name: 'Cloud Sonnet',
      kind: 'openrouter',
      harnessType: 'claude',
      modelId: 'anthropic/claude-sonnet-4.5',
      scheduleJson: [],
      quotaConfigJson: {},
      enabled: true,
    });
    const strataProvider = await app.ctx.providerStore.create({
      id: 'strata-qwen4',
      name: 'Strata Qwen4',
      kind: 'custom',
      harnessType: 'codex',
      baseUrl: 'http://192.168.20.159:8080/v1',
      modelId: 'qwen4-35b-a3b',
      fallbackProviderId: 'cloud-sonnet',
      scheduleJson: [],
      quotaConfigJson: {},
      enabled: true,
    });
    await app.ctx.providerStore.updateHealth(strataProvider.id, {
      healthState: 'cooldown',
      cooldownUntil: new Date(Date.now() + 60_000).toISOString(),
      lastError: 'ECONNREFUSED',
    });
    await app.ctx.policyStore.updateDefault({
      modeDefaults: { plan: 'high', chat: 'medium' },
      tiers: {
        high: [{ providerId: 'cloud-sonnet' }],
        medium: [{ providerId: 'strata-qwen4' }, { providerId: 'cloud-sonnet' }],
        low: [{ providerId: 'cloud-sonnet' }],
      },
      failoverConfig: { allowCrossTierFallback: true, maxFailoverHops: 3 },
    });

    // 1. Auto-start ON + Strata stopped -> emits session_notice, calls controlStrata(start), resets health, dispatches turn & tracks activity
    const s1 = (
      await app.inject({
        method: 'POST',
        url: '/api/sessions',
        headers,
        payload: { repoId: repo.id, title: 'Auto-Start Success', mode: 'autopilot', phase: 'chat' },
      })
    ).json().session.id as string;
    const s1Events: RunnerTurnEvent[] = [];
    const unsub1 = app.ctx.sessionEventBus.subscribe(s1, (env) => s1Events.push(env.event));
    await app.inject({
      method: 'POST',
      url: `/api/sessions/${s1}/messages`,
      headers,
      payload: { content: 'Wake Strata and answer' },
    });
    await app.ctx.sessionOrchestrator.waitForSessionIdle(s1);
    unsub1();

    expect(controlCalls).toEqual([
      { runnerId: 'chris-desktop', action: 'start', reason: 'auto_start' },
    ]);
    expect(mockRunner.dispatches.map((d) => d.input.accountId)).toEqual(['strata-qwen4']);
    expect(activityCalls).toEqual([1, -1]);
    expect(
      s1Events.some(
        (e) =>
          e.type === 'session_notice' &&
          e.kind === 'info' &&
          e.summary.includes('Starting PolyStrata (qwen4-35b-a3b) on CHRIS-DESKTOP'),
      ),
    ).toBe(true);
    expect((await app.ctx.providerStore.getById('strata-qwen4'))?.healthState).toBe('healthy');

    // 2. Auto-start OFF + Strata stopped (in cooldown) -> does NOT call controlStrata, fails over immediately to cloud-sonnet
    controlCalls.length = 0;
    mockRunner.dispatches.length = 0;
    currentStrata = { ...baseStrata, state: 'stopped', autoStartEnabled: false };
    await app.ctx.providerStore.updateHealth('strata-qwen4', {
      healthState: 'cooldown',
      cooldownUntil: new Date(Date.now() + 60_000).toISOString(),
      lastError: 'ECONNREFUSED',
    });

    const s2 = (
      await app.inject({
        method: 'POST',
        url: '/api/sessions',
        headers,
        payload: { repoId: repo.id, title: 'Auto-Start Disabled', mode: 'autopilot', phase: 'chat' },
      })
    ).json().session.id as string;
    await app.inject({
      method: 'POST',
      url: `/api/sessions/${s2}/messages`,
      headers,
      payload: { content: 'Should failover without starting Strata' },
    });
    await app.ctx.sessionOrchestrator.waitForSessionIdle(s2);

    expect(controlCalls).toEqual([]);
    expect(mockRunner.dispatches.map((d) => d.input.accountId)).toEqual(['cloud-sonnet']);

    // 3. Auto-start ON + Strata start fails/misconfigured -> records failure and fails over to cloud-sonnet
    controlCalls.length = 0;
    mockRunner.dispatches.length = 0;
    controlOutcomeOk = false;
    controlBindOk = false;
    currentStrata = { ...baseStrata, state: 'stopped', autoStartEnabled: true };

    const s3 = (
      await app.inject({
        method: 'POST',
        url: '/api/sessions',
        headers,
        payload: { repoId: repo.id, title: 'Auto-Start Misconfigured Failover', mode: 'autopilot', phase: 'chat' },
      })
    ).json().session.id as string;
    const s3Events: RunnerTurnEvent[] = [];
    const unsub3 = app.ctx.sessionEventBus.subscribe(s3, (env) => s3Events.push(env.event));
    await app.inject({
      method: 'POST',
      url: `/api/sessions/${s3}/messages`,
      headers,
      payload: { content: 'Failover on misconfigured Strata' },
    });
    await app.ctx.sessionOrchestrator.waitForSessionIdle(s3);
    unsub3();

    expect(controlCalls).toEqual([
      { runnerId: 'chris-desktop', action: 'start', reason: 'auto_start' },
    ]);
    expect(mockRunner.dispatches.map((d) => d.input.accountId)).toEqual(['cloud-sonnet']);
    expect(
      s3Events.some(
        (e) =>
          e.type === 'failover_notice' &&
          e.fromAccountId === 'strata-qwen4' &&
          e.toAccountId === 'cloud-sonnet',
      ),
    ).toBe(true);

    await app.close();
  });

  it('auto-starts from unloaded and auto-switches PolyStrata model before dispatching a turn', async () => {
    const mockRunner = new MockRunnerDispatcher();
    const baseStrata = {
      installed: true,
      managed: true,
      gpuEligible: true,
      state: 'unloaded' as const,
      preset: null,
      availablePresets: [],
      expectedAccess: 'local' as const,
      configuredAccess: 'local' as const,
      port: 8080,
      lanAddresses: [],
      endpoints: ['http://127.0.0.1:8080'],
      bindStatus: 'loopback_only' as const,
      bindOk: true,
      listenAddresses: ['127.0.0.1:8080'],
      healthOk: false,
      modelsOk: false,
      modelId: 'qwen36',
      availableModels: ['qwen36', 'gemma4'],
      installedModels: [
        { id: 'qwen36', configName: 'strata-qwen36.json', vision: false, ready: true, active: false, missingFiles: [] },
        { id: 'gemma4', configName: 'strata-gemma4.json', vision: false, ready: true, active: false, missingFiles: [] },
      ],
      contextTokens: 131072,
      expectedContextTokens: 131072,
      freeMemoryMb: 32000,
      firewallRuleOk: null,
      autoStartEnabled: true,
      idleStopMinutes: 15,
      warnings: [],
      lastError: null,
      checkedAt: new Date().toISOString(),
    };

    let currentStrata: typeof baseStrata & {
      state: 'unloaded' | 'running';
      modelId: string | null;
    } = { ...baseStrata };
    const controlCalls: Array<{ action: string; model?: string }> = [];

    mockRunner.findStrataRunnerForInstance = (runnerId, instanceId) => {
      if (runnerId === 'chris-desktop' && instanceId === 'default') {
        return {
          runnerId: 'chris-desktop',
          hostname: 'CHRIS-DESKTOP',
          platform: 'win32',
          version: '3.20.0',
          role: 'local',
          labels: [],
          priority: 10,
          dedicated: false,
          capabilities: [],
          activeTurnIds: [],
          connectedAt: baseStrata.checkedAt,
          lastHeartbeatAt: baseStrata.checkedAt,
          strata: currentStrata,
          strataInstances: [{ ...currentStrata, instanceId: 'default' }],
        };
      }
      return null;
    };
    mockRunner.controlStrata = async ({ action, model }) => {
      controlCalls.push({ action, model });
      currentStrata = {
        ...currentStrata,
        state: 'running',
        bindOk: true,
        healthOk: true,
        modelsOk: true,
        modelId: model ?? currentStrata.modelId,
      };
      return {
        ok: true,
        runner: mockRunner.findStrataRunnerForInstance!('chris-desktop', 'default')!,
        strata: currentStrata,
        error: null,
        durationMs: 10,
      };
    };

    const app = await buildApp({
      config: createTestConfig(),
      runnerDispatcher: mockRunner,
      startShipPoller: false,
      logger: false,
    });
    await app.ready();
    const headers = { authorization: 'Bearer test-api-key' };

    const repo = (
      await app.inject({
        method: 'POST',
        url: '/api/repos',
        headers,
        payload: { name: 'poly-app', cloneUrl: 'https://github.com/acme/poly-app.git' },
      })
    ).json().repo as { id: string };

    await app.ctx.providerStore.create({
      id: 'strata-qwen36',
      name: 'PolyStrata Qwen36',
      kind: 'strata',
      harnessType: 'claude',
      modelId: 'qwen36',
      strataRunnerId: 'chris-desktop',
      strataInstanceId: 'default',
      scheduleJson: [],
      quotaConfigJson: {},
      enabled: true,
    });
    await app.ctx.providerStore.create({
      id: 'strata-gemma4',
      name: 'PolyStrata Gemma4',
      kind: 'strata',
      harnessType: 'claude',
      modelId: 'gemma4',
      strataRunnerId: 'chris-desktop',
      strataInstanceId: 'default',
      scheduleJson: [],
      quotaConfigJson: {},
      enabled: true,
    });

    // 1. Unloaded -> auto-starts qwen36
    const s1 = (
      await app.inject({
        method: 'POST',
        url: '/api/sessions',
        headers,
        payload: {
          repoId: repo.id,
          title: 'Wake Unloaded',
          mode: 'interactive',
          phase: 'chat',
          routingOverride: 'strata-qwen36',
        },
      })
    ).json().session.id as string;
    await app.inject({
      method: 'POST',
      url: `/api/sessions/${s1}/messages`,
      headers,
      payload: { content: 'Hello qwen' },
    });
    await app.ctx.sessionOrchestrator.waitForSessionIdle(s1);
    expect(controlCalls).toEqual([{ action: 'start', model: 'qwen36' }]);

    // 2. Running qwen36 -> turn routed to gemma4 triggers switch_model
    controlCalls.length = 0;
    const s2 = (
      await app.inject({
        method: 'POST',
        url: '/api/sessions',
        headers,
        payload: {
          repoId: repo.id,
          title: 'Hot Switch',
          mode: 'interactive',
          phase: 'chat',
          routingOverride: 'strata-gemma4',
        },
      })
    ).json().session.id as string;
    await app.inject({
      method: 'POST',
      url: `/api/sessions/${s2}/messages`,
      headers,
      payload: { content: 'Hello gemma' },
    });
    await app.ctx.sessionOrchestrator.waitForSessionIdle(s2);
    expect(controlCalls).toEqual([{ action: 'switch_model', model: 'gemma4' }]);

    await app.close();
  });

  it('skips strata providers whose instance is stopped with auto-start off (routing guard, no cooldown loop)', async () => {
    const mockRunner = new MockRunnerDispatcher();
    const baseStrata = {
      installed: true,
      managed: true,
      gpuEligible: true,
      state: 'stopped' as const,
      preset: null,
      availablePresets: [],
      expectedAccess: 'local' as const,
      configuredAccess: 'local' as const,
      port: 8080,
      lanAddresses: [],
      endpoints: ['http://127.0.0.1:8080'],
      bindStatus: 'loopback_only' as const,
      bindOk: true,
      listenAddresses: ['127.0.0.1:8080'],
      healthOk: false,
      modelsOk: false,
      modelId: 'qwen36',
      availableModels: ['qwen36'],
      installedModels: [
        { id: 'qwen36', configName: 'strata-qwen36.json', vision: false, ready: true, active: false, missingFiles: [] },
      ],
      contextTokens: 131072,
      expectedContextTokens: 131072,
      freeMemoryMb: 32000,
      firewallRuleOk: null,
      autoStartEnabled: false,
      idleStopMinutes: 15,
      warnings: [],
      lastError: null,
      checkedAt: new Date().toISOString(),
    };

    let currentStrata: typeof baseStrata & { state: string } = { ...baseStrata };
    const controlCalls: Array<{ action: string; model?: string }> = [];

    mockRunner.findStrataRunnerForInstance = (runnerId, instanceId) => {
      if (runnerId === 'beeline-laptop' && instanceId === 'default') {
        return {
          runnerId: 'beeline-laptop',
          hostname: 'DESKTOP-DL0S000',
          platform: 'win32',
          version: '3.23.12',
          role: 'local',
          labels: [],
          priority: 10,
          dedicated: false,
          capabilities: [],
          activeTurnIds: [],
          connectedAt: baseStrata.checkedAt,
          lastHeartbeatAt: baseStrata.checkedAt,
          strata: currentStrata,
          strataInstances: [{ ...currentStrata, instanceId: 'default' }],
        } as ReturnType<NonNullable<typeof mockRunner.findStrataRunnerForInstance>>;
      }
      return null;
    };
    mockRunner.controlStrata = async ({ action, model }) => {
      controlCalls.push({ action, model });
      currentStrata = { ...currentStrata, state: 'running', bindOk: true, healthOk: true, modelsOk: true };
      return {
        ok: true,
        runner: mockRunner.findStrataRunnerForInstance!('beeline-laptop', 'default')!,
        strata: currentStrata,
        error: null,
        durationMs: 10,
      } as Awaited<ReturnType<NonNullable<typeof mockRunner.controlStrata>>>;
    };

    const app = await buildApp({
      config: createTestConfig(),
      runnerDispatcher: mockRunner,
      startShipPoller: false,
      logger: false,
    });
    await app.ready();
    const headers = { authorization: 'Bearer test-api-key' };

    const repo = (
      await app.inject({
        method: 'POST',
        url: '/api/repos',
        headers,
        payload: { name: 'guard-app', cloneUrl: 'https://github.com/acme/guard-app.git' },
      })
    ).json().repo as { id: string };

    await app.ctx.providerStore.create({
      id: 'cloud-sonnet',
      name: 'Cloud Sonnet',
      kind: 'openrouter',
      harnessType: 'claude',
      modelId: 'anthropic/claude-sonnet-4.5',
      scheduleJson: [],
      quotaConfigJson: {},
      enabled: true,
    });
    await app.ctx.providerStore.create({
      id: 'strata-beeline',
      name: 'Strata Beeline Laptop',
      kind: 'strata',
      harnessType: 'claude',
      modelId: 'qwen36',
      strataRunnerId: 'beeline-laptop',
      strataInstanceId: 'default',
      fallbackProviderId: 'cloud-sonnet',
      scheduleJson: [],
      quotaConfigJson: {},
      enabled: true,
    });
    await app.ctx.policyStore.updateDefault({
      modeDefaults: { plan: 'high', chat: 'medium' },
      tiers: {
        high: [{ providerId: 'cloud-sonnet' }],
        medium: [{ providerId: 'strata-beeline' }, { providerId: 'cloud-sonnet' }],
        low: [{ providerId: 'cloud-sonnet' }],
      },
      failoverConfig: { allowCrossTierFallback: true, maxFailoverHops: 3 },
    });

    // 1. Stopped + auto-start OFF -> router skips strata-beeline with an
    // explicit reason and dispatches to cloud-sonnet without ever calling
    // controlStrata or putting strata-beeline into a 502 cooldown.
    const s1 = (
      await app.inject({
        method: 'POST',
        url: '/api/sessions',
        headers,
        payload: { repoId: repo.id, title: 'Guard Stopped', mode: 'autopilot', phase: 'chat' },
      })
    ).json().session.id as string;
    await app.inject({
      method: 'POST',
      url: `/api/sessions/${s1}/messages`,
      headers,
      payload: { content: 'Should fail over to cloud' },
    });
    await app.ctx.sessionOrchestrator.waitForSessionIdle(s1);

    expect(controlCalls).toEqual([]);
    expect(mockRunner.dispatches.map((d) => d.input.accountId)).toEqual(['cloud-sonnet']);
    const beeline = await app.ctx.providerStore.getById('strata-beeline');
    expect(beeline?.enabled).toBe(true);
    expect(beeline?.healthState).toBe('healthy');
    expect(beeline?.cooldownUntil).toBeNull();

    // 2. Auto-start turned back ON -> the same provider is dispatched after
    // an auto-start (providers recover without manual re-enabling).
    controlCalls.length = 0;
    mockRunner.dispatches.length = 0;
    currentStrata = { ...baseStrata, autoStartEnabled: true };
    const s2 = (
      await app.inject({
        method: 'POST',
        url: '/api/sessions',
        headers,
        payload: { repoId: repo.id, title: 'Guard AutoStart', mode: 'autopilot', phase: 'chat' },
      })
    ).json().session.id as string;
    await app.inject({
      method: 'POST',
      url: `/api/sessions/${s2}/messages`,
      headers,
      payload: { content: 'Should wake strata' },
    });
    await app.ctx.sessionOrchestrator.waitForSessionIdle(s2);

    expect(controlCalls).toEqual([{ action: 'start', model: 'qwen36' }]);
    expect(mockRunner.dispatches.map((d) => d.input.accountId)).toEqual(['strata-beeline']);

    await app.close();
  });
});

describe('Manual cancel lifecycle (no failover, queue clearing, send-now)', () => {
  const headers = { authorization: 'Bearer test-api-key' };

  function createGate() {
    let release!: () => void;
    const promise = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { promise, release };
  }

  async function fetchSessionDetail(
    app: Awaited<ReturnType<typeof buildApp>>,
    sessionId: string,
  ): Promise<any> {
    const res = await app.inject({
      method: 'GET',
      url: `/api/sessions/${sessionId}`,
      headers,
    });
    expect(res.statusCode).toBe(200);
    return res.json();
  }

  async function waitForDispatchCount(
    mockRunner: MockRunnerDispatcher,
    count: number,
  ): Promise<void> {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && mockRunner.dispatches.length < count) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  it('never fails over or penalizes a provider when a manually cancelled turn reports failure afterwards', async () => {
    const gate = createGate();
    let dispatched!: () => void;
    const dispatchedPromise = new Promise<void>((resolve) => {
      dispatched = resolve;
    });

    const mockRunner = new MockRunnerDispatcher(async (input) => {
      dispatched();
      // The runner keeps working while the user clicks Stop, then reports a
      // disconnect-style 503 for the cancelled turn.
      await gate.promise;
      return {
        type: 'turn_result',
        requestId: 'req-late-fail',
        sessionId: input.sessionId,
        turnId: input.turnId,
        status: 'failed',
        error: 'stream disconnected',
        errorCode: 'service_unavailable',
        httpStatus: 503,
        durationMs: 15,
      };
    });

    const app = await buildApp({
      config: createTestConfig(),
      runnerDispatcher: mockRunner,
    });
    const repo = await seedStandardRepoAndProviders(app, headers);

    const sessRes = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers,
      payload: {
        repoId: repo.id,
        title: 'Cancel mid-turn',
        mode: 'interactive',
        phase: 'chat',
        routingOverride: 'spence-qwen',
        initialMessage: 'Long task',
      },
    });
    expect(sessRes.statusCode).toBe(201);
    const sessionId = sessRes.json().session.id;
    await dispatchedPromise;
    expect(mockRunner.dispatches[0]!.input.accountId).toBe('spence-qwen');

    const events: RunnerTurnEvent[] = [];
    const unsub = app.ctx.sessionEventBus.subscribe(sessionId, (env) => events.push(env.event));

    const cancelRes = await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/cancel`,
      headers,
      payload: { reason: 'User stopped' },
    });
    expect(cancelRes.statusCode).toBe(200);
    expect(mockRunner.cancelledTurnIds).toHaveLength(1);

    // The runner reports a 503 failure for the already-cancelled turn.
    gate.release();
    await app.ctx.sessionOrchestrator.waitForSessionIdle(sessionId);
    await new Promise((resolve) => setTimeout(resolve, 50));
    unsub();

    // Zero failover hops: no re-dispatch, no failover_notice, no turn_failed.
    expect(mockRunner.dispatches).toHaveLength(1);
    expect(mockRunner.cancelledTurnIds).toHaveLength(1);
    expect(events.some((e) => e.type === 'failover_notice')).toBe(false);
    expect(events.some((e) => e.type === 'turn_failed')).toBe(false);
    expect(events.some((e) => e.type === 'turn_cancelled')).toBe(true);

    const detail = await fetchSessionDetail(app, sessionId);
    expect(detail.session.status).toBe('idle');

    // Provider quota health stays untouched: no cooldown, no 503 streak.
    const provider = await app.ctx.providerStore.getById('spence-qwen');
    expect(provider).not.toBeNull();
    expect(provider!.cooldownUntil).toBeNull();
    expect(app.ctx.quotaHealth.getConsecutive503Count('spence-qwen')).toBe(0);

    await app.close();
  });

  it('suppresses trailing runner events emitted after cancellation', async () => {
    const gate = createGate();
    let dispatched!: () => void;
    const dispatchedPromise = new Promise<void>((resolve) => {
      dispatched = resolve;
    });

    const mockRunner = new MockRunnerDispatcher(async (input, opts) => {
      dispatched();
      await gate.promise;
      // Trailing events flushed while the CLI subprocess is being killed
      await opts?.onEvent?.({
        type: 'assistant_delta',
        sessionId: input.sessionId,
        turnId: input.turnId,
        timestamp: new Date().toISOString(),
        delta: 'trailing text after cancel',
      });
      await opts?.onEvent?.({
        type: 'tool_call',
        sessionId: input.sessionId,
        turnId: input.turnId,
        timestamp: new Date().toISOString(),
        toolCallId: 'tc-late',
        toolName: 'bash',
        input: { cmd: 'late' },
      });
      return {
        type: 'turn_result',
        requestId: 'req-late',
        sessionId: input.sessionId,
        turnId: input.turnId,
        status: 'cancelled',
        errorCode: 'cancelled',
        durationMs: 5,
      };
    });

    const app = await buildApp({
      config: createTestConfig(),
      runnerDispatcher: mockRunner,
    });
    const repo = await seedStandardRepoAndProviders(app, headers);

    const sessRes = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers,
      payload: {
        repoId: repo.id,
        title: 'Trailing events',
        mode: 'interactive',
        phase: 'chat',
        routingOverride: 'spence-qwen',
        initialMessage: 'Task with trailing output',
      },
    });
    const sessionId = sessRes.json().session.id;
    await dispatchedPromise;

    const events: RunnerTurnEvent[] = [];
    const unsub = app.ctx.sessionEventBus.subscribe(sessionId, (env) => events.push(env.event));

    await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/cancel`,
      headers,
      payload: {},
    });
    gate.release();
    await app.ctx.sessionOrchestrator.waitForSessionIdle(sessionId);
    await new Promise((resolve) => setTimeout(resolve, 50));
    unsub();

    expect(events.some((e) => e.type === 'assistant_delta')).toBe(false);
    expect(events.some((e) => e.type === 'tool_call')).toBe(false);
    expect(events.some((e) => e.type === 'turn_cancelled')).toBe(true);

    const detail = await fetchSessionDetail(app, sessionId);
    expect(detail.session.status).toBe('idle');
    // No assistant message persisted for the cancelled turn
    expect(detail.messages.some((m: { role: string }) => m.role === 'assistant')).toBe(false);

    await app.close();
  });

  it('clears pending queued prompts on manual stop and leaves an active ship run untouched', async () => {
    const gate = createGate();
    let dispatched!: () => void;
    const dispatchedPromise = new Promise<void>((resolve) => {
      dispatched = resolve;
    });

    const mockRunner = new MockRunnerDispatcher(async (input) => {
      dispatched();
      await gate.promise;
      return {
        type: 'turn_result',
        requestId: 'req-gated',
        sessionId: input.sessionId,
        turnId: input.turnId,
        status: 'cancelled',
        errorCode: 'cancelled',
        durationMs: 5,
      };
    });

    const app = await buildApp({
      config: createTestConfig(),
      runnerDispatcher: mockRunner,
    });
    const repo = await seedStandardRepoAndProviders(app, headers);

    const sessRes = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers,
      payload: {
        repoId: repo.id,
        title: 'Clear queue on stop',
        mode: 'interactive',
        phase: 'chat',
        routingOverride: 'spence-qwen',
        initialMessage: 'Running task',
      },
    });
    const sessionId = sessRes.json().session.id;
    await dispatchedPromise;

    // Queue two steering prompts while the turn is running
    await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/messages`,
      headers,
      payload: { content: 'Queued one' },
    });
    await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/messages`,
      headers,
      payload: { content: 'Queued two' },
    });
    let detail = await fetchSessionDetail(app, sessionId);
    expect(detail.session.queuedPrompts).toHaveLength(2);

    // Create an active ship run for the same session
    const shipRun = await app.ctx.shipStore.create({
      sessionId,
      branchName: 'agentmesh/ship-cancel-test',
      status: 'pr_open',
    });
    expect(shipRun.status).toBe('pr_open');

    const cancelRes = await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/cancel`,
      headers,
      payload: { reason: 'User stopped' },
    });
    expect(cancelRes.statusCode).toBe(200);
    expect(cancelRes.json().session.queuedPrompts).toHaveLength(0);
    expect(cancelRes.json().session.status).toBe('idle');

    gate.release();
    await app.ctx.sessionOrchestrator.waitForSessionIdle(sessionId);

    detail = await fetchSessionDetail(app, sessionId);
    expect(detail.session.queuedPrompts).toHaveLength(0);
    expect(detail.session.status).toBe('idle');

    // The ship run is untouched: only POST /ship/cancel may cancel it.
    const untouched = await app.ctx.shipStore.getById(shipRun.id);
    expect(untouched?.status).toBe('pr_open');

    // Only the original turn dispatched; queued prompts were dropped, not run
    expect(mockRunner.dispatches).toHaveLength(1);

    await app.close();
  });

  it('runs a follow-up message cleanly when sent while a cancelled turn is still tearing down', async () => {
    const gate = createGate();
    let dispatched!: () => void;
    const dispatchedPromise = new Promise<void>((resolve) => {
      dispatched = resolve;
    });

    const mockRunner = new MockRunnerDispatcher(async (input) => {
      dispatched();
      await gate.promise;
      return {
        type: 'turn_result',
        requestId: 'req-teardown',
        sessionId: input.sessionId,
        turnId: input.turnId,
        status: 'cancelled',
        errorCode: 'cancelled',
        durationMs: 5,
      };
    });

    const app = await buildApp({
      config: createTestConfig(),
      runnerDispatcher: mockRunner,
    });
    const repo = await seedStandardRepoAndProviders(app, headers);

    const sessRes = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers,
      payload: {
        repoId: repo.id,
        title: 'Teardown race',
        mode: 'interactive',
        phase: 'chat',
        routingOverride: 'spence-qwen',
        initialMessage: 'First task',
      },
    });
    const sessionId = sessRes.json().session.id;
    await dispatchedPromise;

    await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/cancel`,
      headers,
      payload: {},
    });

    // Send a follow-up immediately while the cancelled run is still in-flight
    const followUpPromise = app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/messages`,
      headers,
      payload: { content: 'Second task' },
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    gate.release();
    const followUpRes = await followUpPromise;

    // The follow-up must start a fresh turn, not strand itself in queuedPrompts
    expect(followUpRes.statusCode).toBe(201);
    expect(followUpRes.json().queued).toBe(false);
    expect(followUpRes.json().turnId).toBeTruthy();

    await app.ctx.sessionOrchestrator.waitForSessionIdle(sessionId);
    await waitForDispatchCount(mockRunner, 2);

    expect(mockRunner.dispatches).toHaveLength(2);
    expect(mockRunner.dispatches[1]!.input.prompt).toContain('Second task');

    const detail = await fetchSessionDetail(app, sessionId);
    expect(detail.session.queuedPrompts).toHaveLength(0);
    expect(detail.session.status).toBe('idle');

    await app.close();
  });

  it('send-now interrupts the active turn without failover, runs the target prompt without duplicating it, and preserves FIFO order', async () => {
    const gate = createGate();
    let dispatched!: () => void;
    const dispatchedPromise = new Promise<void>((resolve) => {
      dispatched = resolve;
    });

    const mockRunner = new MockRunnerDispatcher(async (input) => {
      if (input.prompt.includes('First task')) {
        dispatched();
        await gate.promise;
      }
      return {
        type: 'turn_result',
        requestId: 'req-send-now',
        sessionId: input.sessionId,
        turnId: input.turnId,
        status: 'completed',
        finalText: 'done',
        durationMs: 5,
      };
    });

    const app = await buildApp({
      config: createTestConfig(),
      runnerDispatcher: mockRunner,
    });
    const repo = await seedStandardRepoAndProviders(app, headers);

    const sessRes = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers,
      payload: {
        repoId: repo.id,
        title: 'Send now',
        mode: 'interactive',
        phase: 'chat',
        routingOverride: 'spence-qwen',
        initialMessage: 'First task',
      },
    });
    const sessionId = sessRes.json().session.id;
    await dispatchedPromise;

    await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/messages`,
      headers,
      payload: { content: 'Queued B' },
    });
    await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/messages`,
      headers,
      payload: { content: 'Queued C' },
    });

    let detail = await fetchSessionDetail(app, sessionId);
    const queued = detail.session.queuedPrompts as Array<{ id: string; content: string }>;
    expect(queued.map((q) => q.content)).toEqual(['Queued B', 'Queued C']);
    const promptC = queued[1]!.id;

    const events: RunnerTurnEvent[] = [];
    const unsub = app.ctx.sessionEventBus.subscribe(sessionId, (env) => events.push(env.event));

    // Fire send-now for the *second* queued prompt; it must interrupt the
    // running turn (which is still gated) before it can proceed.
    const sendNowPromise = app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/queued-prompts/${promptC}/send-now`,
      headers,
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    gate.release();
    const sendNowRes = await sendNowPromise;
    unsub();

    expect(sendNowRes.statusCode).toBe(202);
    const body = sendNowRes.json();
    expect(body.interruptedPreviousTurn).toBe(true);
    expect(body.turnId).toBeTruthy();
    expect(body.session.status).toBe('running');

    // The interrupted turn was cancelled, never failed over
    expect(mockRunner.cancelledTurnIds).toHaveLength(1);
    expect(events.some((e) => e.type === 'failover_notice')).toBe(false);

    await app.ctx.sessionOrchestrator.waitForSessionIdle(sessionId);
    await waitForDispatchCount(mockRunner, 3);

    // Dispatch order: First (interrupted), C (sent now), then B drained FIFO
    expect(mockRunner.dispatches.map((d) => d.input.prompt)).toEqual([
      'First task',
      'Queued C',
      'Queued B',
    ]);

    detail = await fetchSessionDetail(app, sessionId);
    expect(detail.session.queuedPrompts).toHaveLength(0);
    expect(detail.session.status).toBe('idle');

    // The user message for "Queued C" is persisted exactly once (no duplicate)
    const cMessages = detail.messages.filter(
      (m: { role: string; content: string }) => m.role === 'user' && m.content.includes('Queued C'),
    );
    expect(cMessages).toHaveLength(1);

    await app.close();
  });

  it('DELETE /api/sessions/:id/queued-prompts/:promptId removes only that item and 404s otherwise', async () => {
    const gate = createGate();
    let dispatched!: () => void;
    const dispatchedPromise = new Promise<void>((resolve) => {
      dispatched = resolve;
    });

    const mockRunner = new MockRunnerDispatcher(async (input) => {
      dispatched();
      await gate.promise;
      return {
        type: 'turn_result',
        requestId: 'req-del',
        sessionId: input.sessionId,
        turnId: input.turnId,
        status: 'cancelled',
        errorCode: 'cancelled',
        durationMs: 5,
      };
    });

    const app = await buildApp({
      config: createTestConfig(),
      runnerDispatcher: mockRunner,
    });
    const repo = await seedStandardRepoAndProviders(app, headers);

    const sessRes = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers,
      payload: {
        repoId: repo.id,
        title: 'Remove queued',
        mode: 'interactive',
        phase: 'chat',
        routingOverride: 'spence-qwen',
        initialMessage: 'Running task',
      },
    });
    const sessionId = sessRes.json().session.id;
    await dispatchedPromise;

    await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/messages`,
      headers,
      payload: { content: 'Queued one' },
    });
    await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/messages`,
      headers,
      payload: { content: 'Queued two' },
    });

    let detail = await fetchSessionDetail(app, sessionId);
    const queued = detail.session.queuedPrompts as Array<{ id: string; content: string }>;
    expect(queued.map((q) => q.content)).toEqual(['Queued one', 'Queued two']);

    const delRes = await app.inject({
      method: 'DELETE',
      url: `/api/sessions/${sessionId}/queued-prompts/${queued[0]!.id}`,
      headers,
    });
    expect(delRes.statusCode).toBe(200);
    expect(delRes.json().removed).toBe(true);
    expect(delRes.json().session.queuedPrompts.map((q: { content: string }) => q.content)).toEqual([
      'Queued two',
    ]);

    // Deleting the same prompt again 404s; unknown session 404s
    const delAgain = await app.inject({
      method: 'DELETE',
      url: `/api/sessions/${sessionId}/queued-prompts/${queued[0]!.id}`,
      headers,
    });
    expect(delAgain.statusCode).toBe(404);

    const delMissingSession = await app.inject({
      method: 'DELETE',
      url: `/api/sessions/00000000-0000-4000-8000-000000000000/queued-prompts/whatever`,
      headers,
    });
    expect(delMissingSession.statusCode).toBe(404);

    // send-now for a missing prompt also 404s
    const sendNowMissing = await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/queued-prompts/does-not-exist/send-now`,
      headers,
    });
    expect(sendNowMissing.statusCode).toBe(404);

    gate.release();
    await app.ctx.sessionOrchestrator.waitForSessionIdle(sessionId);
    // The running turn was never dispatched a second time; only "Running task"
    expect(mockRunner.dispatches).toHaveLength(1);

    await app.close();
  });

  it('POST /api/sessions/:id/messages with sendNow: true interrupts cleanly with superseded: true and preserves queuedPrompts FIFO', async () => {
    const gate = createGate();
    let firstDispatched!: () => void;
    const firstDispatchedPromise = new Promise<void>((resolve) => {
      firstDispatched = resolve;
    });

    const mockRunner = new MockRunnerDispatcher(async (input) => {
      if (input.prompt === 'First task') {
        firstDispatched();
        await gate.promise;
        return {
          type: 'turn_result',
          requestId: 'req-1',
          sessionId: input.sessionId,
          turnId: input.turnId,
          status: 'cancelled',
          errorCode: 'cancelled',
          durationMs: 10,
        };
      }
      return {
        type: 'turn_result',
        requestId: `req-${input.turnId}`,
        sessionId: input.sessionId,
        turnId: input.turnId,
        status: 'completed',
        assistantContent: `Done: ${input.prompt}`,
        durationMs: 10,
      };
    });

    const app = await buildApp({
      config: createTestConfig(),
      runnerDispatcher: mockRunner,
    });
    const repo = await seedStandardRepoAndProviders(app, headers);

    const sessRes = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers,
      payload: {
        repoId: repo.id,
        title: 'Direct sendNow',
        mode: 'interactive',
        phase: 'chat',
        routingOverride: 'spence-qwen',
        initialMessage: 'First task',
      },
    });
    const sessionId = sessRes.json().session.id;
    await firstDispatchedPromise;

    // Queue a prompt first so we can verify FIFO preservation
    const queuedRes = await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/messages`,
      headers,
      payload: { content: 'Queued later' },
    });
    expect(queuedRes.statusCode).toBe(202);

    const events: Array<{ type: string; superseded?: boolean; kind?: string }> = [];
    const unsub = app.ctx.sessionEventBus.subscribe(sessionId, (env) => {
      events.push(env.event as { type: string; superseded?: boolean; kind?: string });
    });

    const sendNowPromise = app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/messages`,
      headers,
      payload: { content: 'Urgent message', sendNow: true },
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    gate.release();
    const sendNowRes = await sendNowPromise;
    unsub();

    expect(sendNowRes.statusCode).toBe(201);
    const body = sendNowRes.json();
    expect(body.queued).toBe(false);
    expect(body.interruptedPreviousTurn).toBe(true);
    expect(body.turnId).toBeTruthy();

    const cancelledEvents = events.filter((e) => e.type === 'turn_cancelled');
    expect(cancelledEvents).toHaveLength(1);
    expect(cancelledEvents[0]?.superseded).toBe(true);
    expect(events.some((e) => e.type === 'failover_notice')).toBe(false);
    expect(events.some((e) => e.type === 'session_notice' && e.kind === 'info')).toBe(true);

    await app.ctx.sessionOrchestrator.waitForSessionIdle(sessionId);
    await waitForDispatchCount(mockRunner, 3);

    expect(mockRunner.dispatches.map((d) => d.input.prompt)).toEqual([
      'First task',
      'Urgent message',
      'Queued later',
    ]);

    const detail = await fetchSessionDetail(app, sessionId);
    expect(detail.session.queuedPrompts).toHaveLength(0);
    expect(detail.session.status).toBe('idle');

    await app.close();
  });

  it('sendNow waits for slow teardown (>5s) on maxConcurrentTurns: 1 provider without triggering pre_dispatch_fallback', async () => {
    const teardownGate = createGate();
    let firstDispatched!: () => void;
    const firstDispatchedPromise = new Promise<void>((resolve) => {
      firstDispatched = resolve;
    });

    const mockRunner = new MockRunnerDispatcher(async (input) => {
      if (input.prompt === 'Slow teardown task') {
        firstDispatched();
        await teardownGate.promise;
        // Simulate runner teardown taking longer than the old 5s timeout
        await new Promise((resolve) => setTimeout(resolve, 5_150));
        return {
          type: 'turn_result',
          requestId: 'req-slow',
          sessionId: input.sessionId,
          turnId: input.turnId,
          status: 'cancelled',
          errorCode: 'cancelled',
          durationMs: 5_150,
        };
      }
      return {
        type: 'turn_result',
        requestId: `req-${input.turnId}`,
        sessionId: input.sessionId,
        turnId: input.turnId,
        status: 'completed',
        assistantContent: `Done: ${input.prompt}`,
        durationMs: 10,
      };
    });

    const app = await buildApp({
      config: createTestConfig(),
      runnerDispatcher: mockRunner,
    });
    const repo = await seedStandardRepoAndProviders(app, headers);

    // Constrain primary provider to maxConcurrentTurns: 1 with a fallback configured
    await app.inject({
      method: 'PATCH',
      url: '/api/providers/spence-qwen',
      headers,
      payload: {
        maxConcurrentTurns: 1,
        fallbackProviderId: 'claude-sonnet',
      },
    });

    const sessRes = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers,
      payload: {
        repoId: repo.id,
        title: 'Slow teardown',
        mode: 'interactive',
        phase: 'chat',
        routingOverride: 'spence-qwen',
        initialMessage: 'Slow teardown task',
      },
    });
    const sessionId = sessRes.json().session.id;
    await firstDispatchedPromise;

    const events: Array<{ type: string }> = [];
    const unsub = app.ctx.sessionEventBus.subscribe(sessionId, (env) => {
      events.push(env.event as { type: string });
    });

    const sendNowPromise = app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/messages`,
      headers,
      payload: { content: 'Follow-up after slow teardown', sendNow: true },
    });
    teardownGate.release();

    const sendNowRes = await sendNowPromise;
    unsub();

    expect(sendNowRes.statusCode).toBe(201);
    expect(sendNowRes.json().interruptedPreviousTurn).toBe(true);

    await app.ctx.sessionOrchestrator.waitForSessionIdle(sessionId);
    await waitForDispatchCount(mockRunner, 2);

    // Both turns ran on the primary provider with zero failover notices
    expect(mockRunner.dispatches.map((d) => d.input.accountId)).toEqual([
      'spence-qwen',
      'spence-qwen',
    ]);
    expect(events.some((e) => e.type === 'failover_notice')).toBe(false);

    await app.close();
  }, 15_000);

  it('cancelling during Strata auto-start does not record provider failure or trigger failover', async () => {
    const strataGate = createGate();
    let strataStartCalled!: () => void;
    const strataStartPromise = new Promise<void>((resolve) => {
      strataStartCalled = resolve;
    });

    const mockRunner = new MockRunnerDispatcher(async (input) => ({
      type: 'turn_result',
      requestId: `req-${input.turnId}`,
      sessionId: input.sessionId,
      turnId: input.turnId,
      status: 'completed',
      assistantContent: 'ok',
      durationMs: 5,
    }));

    const strataRunnerInfo = {
      runnerId: 'runner-strata-cancel',
      hostname: 'desktop-strata',
      role: 'local' as const,
      priority: 100,
      version: '3.0.0',
      labels: [],
      capabilities: ['claude' as const],
      maxConcurrentTurns: 2,
      activeTurnIds: [],
      lastHeartbeatAt: new Date().toISOString(),
      connectedAt: new Date().toISOString(),
      strata: {
        installed: true,
        state: 'stopped' as const,
        preset: 'qwen4',
        port: 18080,
        host: '127.0.0.1',
        bindOk: false,
        autoStartEnabled: true,
        idleStopMinutes: 30,
        lastError: null,
        activeTurns: 0,
      },
    };
    mockRunner.findStrataRunnerForBaseUrl = (baseUrl) =>
      baseUrl?.includes('18080') ? strataRunnerInfo : null;
    mockRunner.controlStrata = async () => {
      strataStartCalled();
      await strataGate.promise;
      throw new Error('Strata start aborted by cancel');
    };

    const app = await buildApp({
      config: createTestConfig(),
      runnerDispatcher: mockRunner,
    });
    const repo = await seedStandardRepoAndProviders(app, headers);

    await app.ctx.providerStore.create({
      id: 'strata-qwen-cancel',
      name: 'Strata Qwen Cancel',
      kind: 'custom',
      harnessType: 'codex',
      baseUrl: 'http://127.0.0.1:18080/v1',
      modelId: 'qwen4-35b-a3b',
      fallbackProviderId: 'openrouter-deepseek',
      scheduleJson: [],
      quotaConfigJson: {},
      enabled: true,
    });

    const sessRes = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers,
      payload: {
        repoId: repo.id,
        title: 'Strata cancel',
        mode: 'interactive',
        phase: 'chat',
        routingOverride: 'strata-qwen-cancel',
        initialMessage: 'Start strata then cancel',
      },
    });
    const sessionId = sessRes.json().session.id;
    await strataStartPromise;

    const events: Array<{ type: string }> = [];
    const unsub = app.ctx.sessionEventBus.subscribe(sessionId, (env) => {
      events.push(env.event as { type: string });
    });

    await app.ctx.sessionOrchestrator.cancelActiveTurn(sessionId, 'Cancelled during strata start');
    strataGate.release();
    await app.ctx.sessionOrchestrator.waitForSessionIdle(sessionId);
    unsub();

    expect(events.some((e) => e.type === 'failover_notice')).toBe(false);
    expect(mockRunner.dispatches).toHaveLength(0);
    const provider = await app.ctx.providerStore.getById('strata-qwen-cancel');
    expect(provider?.healthState).toBe('healthy');

    await app.close();
  });

  it('discards impossible contextTokens > contextWindowTokens and derives estimated contextTokens from enriched breakdown', async () => {
    const mockRunner = new MockRunnerDispatcher((input) => ({
      type: 'turn_result',
      requestId: 'req-ctx-guard',
      sessionId: input.sessionId,
      turnId: input.turnId,
      status: 'completed',
      finalText: 'Done with tool calls.',
      usage: {
        inputTokens: 17_010_000,
        outputTokens: 5_000,
        cacheReadTokens: 12_000_000,
        cacheWriteTokens: 0,
        estimatedCostUsd: 0.5,
        contextTokens: 17_010_000,
        contextWindowTokens: 200_000,
        contextBreakdown: {
          source: 'estimated',
          items: [
            { key: 'repo_instructions', label: 'Repo Instructions', tokens: 1_500 },
            { key: 'messages', label: 'Messages', tokens: 500 },
          ],
        },
      },
      durationMs: 100,
    }));

    const app = await buildApp({
      config: createTestConfig(),
      runnerDispatcher: mockRunner,
    });
    const repo = await seedStandardRepoAndProviders(app, headers);

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers,
      payload: {
        repoId: repo.id,
        title: 'Context guard session',
        initialMessage: 'Check my repo',
      },
    });
    expect(createRes.statusCode).toBe(201);
    const sessionId = createRes.json().session.id;

    await app.ctx.sessionOrchestrator.waitForSessionIdle(sessionId);

    const detail = await app.inject({
      method: 'GET',
      url: `/api/sessions/${sessionId}`,
      headers,
    });
    expect(detail.statusCode).toBe(200);
    const usage = detail.json().contextUsage;
    expect(usage).not.toBeNull();
    expect(usage.contextWindowTokens).toBe(200_000);
    // Impossible 17.01M was discarded; estimated breakdown sum (> 0 and <= 200k) is used instead
    expect(usage.currentContextTokens).toBeGreaterThan(0);
    expect(usage.currentContextTokens).toBeLessThanOrEqual(200_000);

    await app.close();
  });

  it('counts activity note/thought without double-counting toolEvents, attributes residual to unattributed, and scopes fresh-session switches', async () => {
    const noteText = 'a'.repeat(400); // 100 tokens added to messages
    const thoughtText = 'b'.repeat(800); // 200 tokens in reasoning
    const toolInput = { cmd: 'c'.repeat(400) };
    const toolOutput = { stdout: 'd'.repeat(400) };

    let turnNumber = 0;
    const mockRunner = new MockRunnerDispatcher(async (input, options) => {
      turnNumber += 1;
      const nowIso = new Date().toISOString();
      if (turnNumber === 1) {
        await options?.onEvent?.({
          type: 'thought_delta',
          sessionId: input.sessionId,
          turnId: input.turnId,
          delta: thoughtText,
          timestamp: nowIso,
        });
        await options?.onEvent?.({
          type: 'assistant_delta',
          sessionId: input.sessionId,
          turnId: input.turnId,
          delta: noteText,
          timestamp: nowIso,
        });
        await options?.onEvent?.({
          type: 'tool_call',
          sessionId: input.sessionId,
          turnId: input.turnId,
          toolCallId: 'tc-1',
          toolName: 'bash',
          input: toolInput,
          timestamp: nowIso,
        });
        await options?.onEvent?.({
          type: 'tool_result',
          sessionId: input.sessionId,
          turnId: input.turnId,
          toolCallId: 'tc-1',
          toolName: 'bash',
          status: 'completed',
          output: toolOutput,
          timestamp: nowIso,
        });
        return {
          type: 'turn_result',
          requestId: 'req-turn-1',
          sessionId: input.sessionId,
          turnId: input.turnId,
          status: 'completed',
          finalText: 'Final answer 1',
          externalSessionId: 'ext-turn-1',
          usage: {
            inputTokens: 10_000,
            outputTokens: 200,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            estimatedCostUsd: 0.01,
            contextTokens: 10_000,
            contextBreakdown: {
              source: 'estimated',
              items: [
                { key: 'repo_instructions', label: 'Repo Instructions', tokens: 100 },
                { key: 'system_prompt', label: 'System Prompt & Tools', tokens: 9_900 },
              ],
            },
          },
          durationMs: 100,
        };
      }

      if (turnNumber === 2) {
        // Fresh native session after model switch (resume=false)
        return {
          type: 'turn_result',
          requestId: 'req-turn-2',
          sessionId: input.sessionId,
          turnId: input.turnId,
          status: 'completed',
          finalText: 'Switched answer',
          externalSessionId: 'ext-agy-1',
          usage: {
            inputTokens: 2_000,
            outputTokens: 50,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            estimatedCostUsd: 0.01,
            contextTokens: 2_000,
            contextBreakdown: {
              source: 'estimated',
              items: [{ key: 'project_context', label: 'Project & Mode Context', tokens: 200 }],
            },
          },
          durationMs: 100,
        };
      }

      // Turn 3: Resumed on antigravity (resume=true)
      return {
        type: 'turn_result',
        requestId: 'req-turn-3',
        sessionId: input.sessionId,
        turnId: input.turnId,
        status: 'completed',
        finalText: 'Resumed answer',
        externalSessionId: 'ext-agy-1',
        usage: {
          inputTokens: 3_000,
          outputTokens: 50,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          estimatedCostUsd: 0.01,
          contextTokens: 3_000,
          contextBreakdown: {
            source: 'estimated',
            items: [{ key: 'project_context', label: 'Project & Mode Context', tokens: 200 }],
          },
        },
        durationMs: 100,
      };
    });

    const app = await buildApp({
      config: createTestConfig(),
      runnerDispatcher: mockRunner,
    });
    const repo = await seedStandardRepoAndProviders(app, headers);

    // Turn 1
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers,
      payload: {
        repoId: repo.id,
        title: 'Activity breakdown session',
        initialMessage: 'Inspect project',
      },
    });
    expect(createRes.statusCode).toBe(201);
    const sessionId = createRes.json().session.id;
    await app.ctx.sessionOrchestrator.waitForSessionIdle(sessionId);

    const detail1 = await app.inject({
      method: 'GET',
      url: `/api/sessions/${sessionId}`,
      headers,
    });
    const items1 = detail1.json().contextUsage.contextBreakdown.items as Array<{
      key: string;
      label: string;
      tokens: number;
      detail?: string;
    }>;
    const byKey1 = new Map(items1.map((i) => [i.key, i]));

    // Messages = user ('Inspect project' = 15) + finalText ('Final answer 1' = 14) + note (400) = 429 chars -> 108 tokens
    expect(byKey1.get('messages')?.tokens).toBe(Math.ceil((15 + 14 + 400) / 4));
    // Reasoning = thought (800 chars -> 200 tokens)
    expect(byKey1.get('reasoning')).toEqual({
      key: 'reasoning',
      label: 'Reasoning / Thinking',
      tokens: 200,
    });
    // Tool I/O = JSON.stringify(toolInput).length + JSON.stringify(toolOutput).length (counted once, NOT doubled by activity tool item)
    const expectedToolIoChars =
      JSON.stringify(toolInput).length + JSON.stringify(toolOutput).length;
    expect(byKey1.get('tool_io')?.tokens).toBe(Math.ceil(expectedToolIoChars / 4));
    // Residual attributed to unattributed, NOT system_prompt
    expect(byKey1.get('system_prompt')).toBeUndefined();
    expect(byKey1.get('unattributed')?.label).toBe('Harness & Unattributed');
    expect(byKey1.get('unattributed')?.detail).toContain('CLI system prompt');
    expect(items1.reduce((s, i) => s + i.tokens, 0)).toBe(10_000);

    // Turn 2: switch model -> fresh native session (resume=false)
    await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/switch-model`,
      headers,
      payload: { providerId: 'antigravity' },
    });
    await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/messages`,
      headers,
      payload: { content: 'Short prompt 2' },
    });
    await app.ctx.sessionOrchestrator.waitForSessionIdle(sessionId);

    const detail2 = await app.inject({
      method: 'GET',
      url: `/api/sessions/${sessionId}`,
      headers,
    });
    const items2 = detail2.json().contextUsage.contextBreakdown.items as Array<{
      key: string;
      tokens: number;
    }>;
    const byKey2 = new Map(items2.map((i) => [i.key, i]));
    // Scoped to Turn 2 only: 'Short prompt 2' (14) + 'Switched answer' (15) = 29 chars -> 8 tokens (not Turn 1's 108!)
    expect(byKey2.get('messages')?.tokens).toBe(Math.ceil((14 + 15) / 4));
    expect(byKey2.get('reasoning')).toBeUndefined();
    expect(byKey2.get('tool_io')).toBeUndefined();

    // Turn 3: resumed on antigravity (resume=true) -> accumulates Turn 2 + Turn 3, still excluding Turn 1
    await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/messages`,
      headers,
      payload: { content: 'Follow-up 3' },
    });
    await app.ctx.sessionOrchestrator.waitForSessionIdle(sessionId);

    const detail3 = await app.inject({
      method: 'GET',
      url: `/api/sessions/${sessionId}`,
      headers,
    });
    const items3 = detail3.json().contextUsage.contextBreakdown.items as Array<{
      key: string;
      tokens: number;
    }>;
    const byKey3 = new Map(items3.map((i) => [i.key, i]));
    // Turn 2 (14 + 15) + Turn 3 ('Follow-up 3' = 11 + 'Resumed answer' = 14) = 54 chars -> 14 tokens
    expect(byKey3.get('messages')?.tokens).toBe(Math.ceil((14 + 15 + 11 + 14) / 4));
    expect(byKey3.get('reasoning')).toBeUndefined();
    expect(byKey3.get('tool_io')).toBeUndefined();

    // Direct helper check for backwards compatibility with null providerId/modelId
    const scopedNulls = selectMessagesForActiveNativeSession(
      [
        {
          id: 'm1',
          sessionId,
          role: 'user',
          content: 'hi',
          attachments: [],
          providerId: null,
          modelId: null,
          toolEvents: [],
          activity: [],
          turnDurationMs: null,
          createdAt: new Date().toISOString(),
        },
        {
          id: 'm2',
          sessionId,
          role: 'assistant',
          content: 'hello',
          attachments: [],
          providerId: null,
          modelId: null,
          toolEvents: [],
          activity: [],
          turnDurationMs: 10,
          createdAt: new Date().toISOString(),
        },
      ],
      { providerId: 'antigravity', modelId: 'gemini-4-hydrogen-high', startedFreshNativeSession: false },
    );
    expect(scopedNulls).toHaveLength(2);

    await app.close();
  });

  it('fails over on runner-scoped model_unavailable without degrading global provider health', async () => {
    const calls: string[] = [];
    const mockRunner = new MockRunnerDispatcher(async (input) => {
      calls.push(`${input.accountId}:${input.model}`);
      if (input.accountId === 'copilot') {
        return {
          type: 'turn_result',
          requestId: 'req-model-unavail',
          sessionId: input.sessionId,
          turnId: input.turnId,
          status: 'failed',
          error: 'Execution failed: Model "gemini-4-neon" is not available. [runner "Chris Desktop"]',
          errorCode: 'model_unavailable',
          httpStatus: 400,
          durationMs: 25,
        };
      }
      return {
        type: 'turn_result',
        requestId: 'req-fallback-ok',
        sessionId: input.sessionId,
        turnId: input.turnId,
        status: 'completed',
        finalText: 'Completed on fallback provider.',
        durationMs: 25,
      };
    });

    const app = await buildApp({
      config: createTestConfig(),
      runnerDispatcher: mockRunner,
    });
    const repo = await seedStandardRepoAndProviders(app, headers);

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers,
      payload: {
        repoId: repo.id,
        title: 'Model unavailable failover test',
        initialMessage: 'Run prompt',
      },
    });
    expect(createRes.statusCode).toBe(201);
    const sessionId = createRes.json().session.id;

    await app.ctx.sessionOrchestrator.waitForSessionIdle(sessionId);

    // Seed policy prefers antigravity -> copilot? Let's verify whichever was first; if copilot was skipped/failed over,
    // let's make sure when copilot is first in policy it fails over cleanly and stays healthy!
    const detail = await app.inject({
      method: 'GET',
      url: `/api/sessions/${sessionId}`,
      headers,
    });
    expect(detail.json().session.status).toBe('idle');

    // Now force copilot as first target in high tier (and antigravity second).
    // workHoursOverride: 'force_on' keeps the seeded copilot business-hours
    // schedule from making this test wall-clock dependent (copilot would be
    // skipped as outside_schedule_window when run outside 8-17 America/New_York).
    await app.inject({
      method: 'PUT',
      url: '/api/routing/policy',
      headers,
      payload: {
        tiers: {
          high: [{ providerId: 'copilot', modelId: 'gemini-4-neon' }, { providerId: 'antigravity' }],
          medium: [{ providerId: 'copilot', modelId: 'gemini-4-neon' }, { providerId: 'antigravity' }],
          low: [{ providerId: 'antigravity' }],
        },
        modeDefaults: { plan: 'high', chat: 'high' },
        workHoursOverride: 'force_on',
      },
    });

    calls.length = 0;
    const msgRes = await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/messages`,
      headers,
      payload: { content: 'Try copilot first' },
    });
    expect(msgRes.statusCode).toBe(201);
    await app.ctx.sessionOrchestrator.waitForSessionIdle(sessionId);

    expect(calls).toEqual(['copilot:gemini-4-neon', 'antigravity:claude-opus-4-6']);
    const copilotProvider = await app.ctx.providerStore.getById('copilot');
    expect(copilotProvider?.healthState).toBe('healthy');
    expect(copilotProvider?.lastError).toBeNull();

    const finalDetail = await app.inject({
      method: 'GET',
      url: `/api/sessions/${sessionId}`,
      headers,
    });
    const lastAssistant = finalDetail
      .json()
      .messages.filter((m: { role: string }) => m.role === 'assistant')
      .pop();
    expect(lastAssistant?.content).toBe('Completed on fallback provider.');

    await app.close();
  });

  it('releases provider concurrency slot while waiting in runner queue and resumes cleanly once runner slot opens', async () => {
    const slotGate = createGate();
    let queuedNoticeSeen = false;
    let providerActiveWhileRunnerQueued = -1;
    let appRef: Awaited<ReturnType<typeof buildApp>> | null = null;

    const mockRunner = new MockRunnerDispatcher((input) => ({
      type: 'turn_result',
      requestId: `req-${input.turnId}`,
      sessionId: input.sessionId,
      turnId: input.turnId,
      status: 'completed',
      finalText: 'Completed after runner queue',
      durationMs: 10,
    }));
    mockRunner.acquireRunnerSlot = async (options) => {
      await options.onQueued?.({
        position: 1,
        activeTurns: 4,
        maxConcurrentTurns: 4,
      });
      // Give onQueued a tick to release the provider slot
      await new Promise((resolve) => setTimeout(resolve, 20));
      providerActiveWhileRunnerQueued =
        appRef?.ctx.providerConcurrency.getActiveCounts().get('antigravity') ?? 0;
      await slotGate.promise;
      return {
        runnerId: 'homelab-runner-1',
        release: () => {},
      };
    };

    const app = await buildApp({
      config: createTestConfig(),
      runnerDispatcher: mockRunner,
    });
    appRef = app;
    await seedStandardRepoAndProviders(app, headers);
    await app.inject({
      method: 'PATCH',
      url: '/api/providers/antigravity',
      headers,
      payload: { maxConcurrentTurns: 1 },
    });

    const repoRes = await app.inject({ method: 'GET', url: '/api/repos', headers });
    const repoId = repoRes.json().repos[0].id as string;

    const publishSpy = vi.spyOn(app.ctx.sessionEventBus, 'publish');

    const sessRes = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers,
      payload: {
        repoId,
        title: 'Runner queue test',
        mode: 'interactive',
        phase: 'chat',
        routingOverride: 'antigravity',
        initialMessage: 'Hello runner queue',
      },
    });
    const sessionId = sessRes.json().session.id as string;

    await vi.waitFor(async () => {
      const detail = await app.inject({
        method: 'GET',
        url: `/api/sessions/${sessionId}`,
        headers,
      });
      expect(detail.json().session.status).toBe('queued');
      expect(providerActiveWhileRunnerQueued).toBe(0);
    });

    slotGate.release();
    await app.ctx.sessionOrchestrator.waitForSessionIdle(sessionId);

    queuedNoticeSeen = publishSpy.mock.calls.some(
      ([sid, evt]) =>
        sid === sessionId &&
        (evt as { type?: string; summary?: string }).type === 'session_notice' &&
        (evt as { summary?: string }).summary?.includes('Waiting for runner slot'),
    );
    publishSpy.mockRestore();
    expect(queuedNoticeSeen).toBe(true);
    expect(mockRunner.dispatches).toHaveLength(1);
    const finalDetail = await app.inject({
      method: 'GET',
      url: `/api/sessions/${sessionId}`,
      headers,
    });
    expect(finalDetail.json().session.status).toBe('idle');

    await app.close();
  });

  it('never fails over or penalizes provider health on RUNNER_AT_CAPACITY and retries on the same provider', async () => {
    let attempts = 0;
    const mockRunner = new MockRunnerDispatcher((input) => {
      attempts += 1;
      if (attempts === 1) {
        return {
          type: 'turn_result',
          requestId: `req-${input.turnId}`,
          sessionId: input.sessionId,
          turnId: input.turnId,
          status: 'failed',
          error: 'Runner "homelab-runner-1" at concurrency capacity (4)',
          errorCode: 'RUNNER_AT_CAPACITY',
          durationMs: 5,
        };
      }
      return {
        type: 'turn_result',
        requestId: `req-${input.turnId}`,
        sessionId: input.sessionId,
        turnId: input.turnId,
        status: 'completed',
        finalText: 'Succeeded on retry',
        durationMs: 10,
      };
    });

    const app = await buildApp({
      config: createTestConfig(),
      runnerDispatcher: mockRunner,
    });
    const repo = await seedStandardRepoAndProviders(app, headers);

    const sessRes = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers,
      payload: {
        repoId: repo.id,
        title: 'RUNNER_AT_CAPACITY safety',
        mode: 'interactive',
        phase: 'chat',
        routingOverride: 'antigravity',
        initialMessage: 'Test capacity retry',
      },
    });
    const sessionId = sessRes.json().session.id as string;

    const events: Array<{ type: string }> = [];
    const unsub = app.ctx.sessionEventBus.subscribe(sessionId, (env) => {
      events.push(env.event as { type: string });
    });

    await app.ctx.sessionOrchestrator.waitForSessionIdle(sessionId);
    unsub();

    expect(attempts).toBe(2);
    expect(mockRunner.dispatches.map((d) => d.input.accountId)).toEqual(['antigravity', 'antigravity']);
    expect(events.some((e) => e.type === 'failover_notice')).toBe(false);
    const provider = await app.ctx.providerStore.getById('antigravity');
    expect(provider?.healthState).toBe('healthy');

    await app.close();
  });
});

describe('Runner targeting: inheritance, threading, lastRunnerId, fork carry-over, and target_unavailable fail-fast', () => {
  const headers = { authorization: 'Bearer test-api-key' };

  it('inherits the project default, threads it into dispatch/diff/prepareBranch, records lastRunnerId, and copies it on fork', async () => {
    const capturedDispatchOpts: Array<DispatchTurnOptions | undefined> = [];
    const capturedSlotOpts: Array<Record<string, unknown>> = [];
    const mockRunner = new MockRunnerDispatcher(async (input, opts) => {
      capturedDispatchOpts.push(opts);
      return {
        type: 'turn_result',
        requestId: `req-${input.turnId}`,
        sessionId: input.sessionId,
        turnId: input.turnId,
        status: 'completed',
        finalText: 'Targeted ok',
        durationMs: 20,
      };
    });
    mockRunner.acquireRunnerSlot = async (options) => {
      capturedSlotOpts.push(options as unknown as Record<string, unknown>);
      return {
        runnerId: 'chris-desktop',
        release: () => {},
      };
    };

    const app = await buildApp({
      config: createTestConfig(),
      runnerDispatcher: mockRunner,
    });
    await app.ready();
    const repo = await seedStandardRepoAndProviders(app, headers);

    const project = await app.ctx.projectStore.create({
      name: 'Desktop Pinned',
      preferredRunner: 'runner:chris-desktop',
      repoIds: [repo.id],
    });

    // Session creation inherits the project default when unspecified…
    const sessRes = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers,
      payload: { projectId: project.id, repoId: repo.id, title: 'Pinned session' },
    });
    expect(sessRes.statusCode).toBe(201);
    const session = sessRes.json().session;
    expect(session.preferredRunner).toBe('runner:chris-desktop');
    expect(session.lastRunnerId).toBeNull();

    // …but an explicit `null` forces Auto over the project default.
    const autoRes = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers,
      payload: {
        projectId: project.id,
        repoId: repo.id,
        title: 'Auto session',
        preferredRunner: null,
      },
    });
    expect(autoRes.json().session.preferredRunner).toBeNull();

    // Dispatch threads the target through slot acquisition and dispatch options.
    await app.inject({
      method: 'POST',
      url: `/api/sessions/${session.id}/messages`,
      headers,
      payload: { content: 'build it' },
    });
    await app.ctx.sessionOrchestrator.waitForSessionIdle(session.id);

    expect(capturedSlotOpts).toHaveLength(1);
    expect(capturedSlotOpts[0]?.preferredRunner).toBe('runner:chris-desktop');
    expect(capturedDispatchOpts).toHaveLength(1);
    expect(capturedDispatchOpts[0]?.preferredRunner).toBe('runner:chris-desktop');

    // The lease runner is persisted as lastRunnerId for the worktree-switch warning.
    const detail = await app.inject({
      method: 'GET',
      url: `/api/sessions/${session.id}`,
      headers,
    });
    expect(detail.json().session.lastRunnerId).toBe('chris-desktop');

    // Diff and follow-up branch preparation carry the session target.
    await app.inject({
      method: 'GET',
      url: `/api/sessions/${session.id}/diff`,
      headers,
    });
    expect((mockRunner.diffRequests.at(-1) as Record<string, unknown>).preferredRunner).toBe(
      'runner:chris-desktop',
    );

    const patchRes = await app.inject({
      method: 'POST',
      url: `/api/sessions/${session.id}/follow-up-patch`,
      headers,
      payload: {},
    });
    expect(patchRes.statusCode).toBe(200);
    expect(mockRunner.preparedBranches.at(-1)?.preferredRunner).toBe('runner:chris-desktop');

    // Fork copies the parent's target explicitly (never re-inherits the project default).
    const forkRes = await app.inject({
      method: 'POST',
      url: `/api/sessions/${session.id}/fork`,
      headers,
      payload: { title: 'Follow-up on same runner' },
    });
    expect(forkRes.statusCode).toBe(201);
    expect(forkRes.json().session.parentSessionId).toBe(session.id);
    expect(forkRes.json().session.preferredRunner).toBe('runner:chris-desktop');

    await app.close();
  });

  it('surfaces target_unavailable RunnerUnavailableError immediately without provider failover', async () => {
    const mockRunner = new MockRunnerDispatcher(async (input) => {
      if (input.prompt.includes('target-offline-trigger')) {
        throw new RunnerUnavailableError(
          'Targeted runner "chris-desktop" is offline',
          'target_unavailable',
        );
      }
      return {
        type: 'turn_result',
        requestId: 'req-target-ok',
        sessionId: input.sessionId,
        turnId: input.turnId,
        status: 'completed',
        finalText: 'ok',
        durationMs: 20,
      };
    });

    const app = await buildApp({
      config: createTestConfig(),
      runnerDispatcher: mockRunner,
    });
    await app.ready();
    const repo = await seedStandardRepoAndProviders(app, headers);

    const sessRes = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers,
      payload: {
        projectId: null,
        repoId: repo.id,
        title: 'Pinned to a machine',
        preferredRunner: 'runner:chris-desktop',
      },
    });
    const sessionId = sessRes.json().session.id as string;

    await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/messages`,
      headers,
      payload: { content: 'target-offline-trigger' },
    });
    await app.ctx.sessionOrchestrator.waitForSessionIdle(sessionId);

    // Exactly one dispatch attempt: an explicit target never fails over.
    expect(mockRunner.dispatches).toHaveLength(1);
    const detail = await app.inject({
      method: 'GET',
      url: `/api/sessions/${sessionId}`,
      headers,
    });
    expect(detail.json().session.status).toBe('error');
    const systemFailureMsg = (detail.json().messages as Array<{ role: string; content: string }>)
      .filter((m) => m.role === 'system')
      .at(-1);
    expect(systemFailureMsg?.content).toContain('Targeted runner "chris-desktop" is offline');
    // Provider health was not penalized by the targeted-runner failure.
    const activeProvider = await app.ctx.providerStore.getById('antigravity');
    expect(activeProvider?.healthState).toBe('healthy');

    await app.close();
  });

  it('omits artifactContext when dispatching read-only pr_review child sessions', async () => {
    const mockRunner = new MockRunnerDispatcher(async (input) => ({
      type: 'turn_result',
      requestId: `req-${input.sessionId}`,
      sessionId: input.sessionId,
      turnId: input.turnId,
      status: 'completed',
      finalText: 'ok',
      durationMs: 10,
    }));

    const app = await buildApp({
      config: createTestConfig(),
      runnerDispatcher: mockRunner,
    });
    await app.ready();
    const repo = await seedStandardRepoAndProviders(app, headers);

    const standard = await app.ctx.sessionStore.create({
      title: 'Standard session',
      sessionKind: 'standard',
      repoId: repo.id,
      mode: 'autopilot',
      phase: 'implement',
    });
    const review = await app.ctx.sessionStore.create({
      title: 'PR Review: Standard session',
      sessionKind: 'pr_review',
      parentSessionId: standard.id,
      repoId: repo.id,
      mode: 'interactive',
      phase: 'pr_review',
    });

    await app.ctx.sessionOrchestrator.sendMessage(standard.id, { content: 'hi' });
    await app.ctx.sessionOrchestrator.waitForSessionIdle(standard.id);
    await app.ctx.sessionOrchestrator.sendMessage(review.id, { content: 'review' });
    await app.ctx.sessionOrchestrator.waitForSessionIdle(review.id);

    const standardDispatch = mockRunner.dispatches.find((d) => d.input.sessionId === standard.id);
    const reviewDispatch = mockRunner.dispatches.find((d) => d.input.sessionId === review.id);
    expect(standardDispatch).toBeDefined();
    expect(reviewDispatch).toBeDefined();
    expect(standardDispatch?.input.artifactContext).toMatchObject({ enabled: true });
    expect(reviewDispatch?.input.artifactContext).toBeUndefined();

    await app.close();
  });
});
