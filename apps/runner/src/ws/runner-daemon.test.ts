import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  RunnerToServerMessageSchema,
  type RunnerToServerMessage,
  type ServerToRunnerMessage,
} from '@agentmesh/shared';
import { loadRunnerConfig } from '../config.js';
import {
  DirectCheckoutDirtyError,
  type GitWorktreeManager,
} from '../git/worktree-manager.js';
import {
  RunnerDaemon,
  type TurnExecutor,
  type TurnExecutionRequest,
  type TurnEventCallback,
} from '../runner-daemon.js';

interface TestServerHarness {
  wss: WebSocketServer;
  url: string;
  messages: RunnerToServerMessage[];
  authHeaders: Array<string | undefined>;
  connections: WebSocket[];
  sendToLatest: (msg: ServerToRunnerMessage) => void;
  waitForMessage: <T extends RunnerToServerMessage['type']>(
    type: T,
    predicate?: (msg: Extract<RunnerToServerMessage, { type: T }>) => boolean,
    timeoutMs?: number,
  ) => Promise<Extract<RunnerToServerMessage, { type: T }>>;
  close: () => Promise<void>;
}

async function startTestWsServer(): Promise<TestServerHarness> {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => wss.once('listening', () => resolve()));

  const address = wss.address() as AddressInfo;
  const url = `ws://127.0.0.1:${address.port}/ws/runner`;

  const messages: RunnerToServerMessage[] = [];
  const authHeaders: Array<string | undefined> = [];
  const connections: WebSocket[] = [];
  const listeners = new Set<(msg: RunnerToServerMessage) => void>();

  wss.on('connection', (socket: WebSocket, req: IncomingMessage) => {
    connections.push(socket);
    authHeaders.push(req.headers.authorization);

    socket.on('message', (data) => {
      const parsed = RunnerToServerMessageSchema.parse(JSON.parse(data.toString('utf8')));
      messages.push(parsed);
      for (const listener of listeners) {
        listener(parsed);
      }
    });
  });

  function waitForMessage<T extends RunnerToServerMessage['type']>(
    type: T,
    predicate?: (msg: Extract<RunnerToServerMessage, { type: T }>) => boolean,
    timeoutMs = 5_000,
  ): Promise<Extract<RunnerToServerMessage, { type: T }>> {
    const existing = messages.find(
      (m): m is Extract<RunnerToServerMessage, { type: T }> =>
        m.type === type && (!predicate || predicate(m as Extract<RunnerToServerMessage, { type: T }>)),
    );
    if (existing) {
      return Promise.resolve(existing);
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        listeners.delete(onMsg);
        reject(new Error(`Timed out waiting for message type "${type}"`));
      }, timeoutMs);

      const onMsg = (msg: RunnerToServerMessage) => {
        if (
          msg.type === type &&
          (!predicate || predicate(msg as Extract<RunnerToServerMessage, { type: T }>))
        ) {
          clearTimeout(timer);
          listeners.delete(onMsg);
          resolve(msg as Extract<RunnerToServerMessage, { type: T }>);
        }
      };
      listeners.add(onMsg);
    });
  }

  return {
    wss,
    url,
    messages,
    authHeaders,
    connections,
    sendToLatest(msg) {
      const latest = connections[connections.length - 1];
      if (!latest) {
        throw new Error('No connected runner socket');
      }
      latest.send(JSON.stringify(msg));
    },
    waitForMessage,
    async close() {
      for (const conn of connections) {
        try {
          conn.terminate();
        } catch {
          // Ignore
        }
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    },
  };
}

function makeDispatchTurn(overrides: Partial<Extract<ServerToRunnerMessage, { type: 'dispatch_turn' }>> = {}): Extract<ServerToRunnerMessage, { type: 'dispatch_turn' }> {
  return {
    type: 'dispatch_turn',
    requestId: 'req-1',
    sessionId: 'sess-1',
    turnId: 'turn-1',
    repoLocalPath: '/workspaces/repo',
    repoRemoteUrl: 'https://github.com/acme/repo.git',
    worktreePath: '/workspaces/sessions/sess-1',
    branchName: 'mesh/sess-1',
    baseBranch: 'main',
    harness: 'copilot',
    accountId: 'acct-1',
    model: 'claude-sonnet-4',
    tier: 'medium',
    phase: 'implement',
    mode: 'interactive',
    prompt: 'Hello runner',
    attachmentPaths: [],
    ...overrides,
  };
}

const silentLogger = {
  info() {},
  warn() {},
  error() {},
};

// The real `syncCliAuthState` copies the host's actual home (`~/.codex`, `~/.local/bin`, ...)
// into STATE_ROOT. Unit tests must stay hermetic and fast, so daemons that do not assert on
// the sync opt out explicitly instead of copying the developer's home on every teardown.
const skipCliAuthSync = async (): Promise<void> => {};

describe('RunnerDaemon WebSocket RPC & Dispatcher', () => {
  let server: TestServerHarness;
  let daemon: RunnerDaemon | null = null;
  const testWorkspaceRoot = path.resolve(process.cwd(), '.test-tmp-daemon');

  beforeEach(async () => {
    await fs.mkdir(testWorkspaceRoot, { recursive: true });
    server = await startTestWsServer();
  });

  afterEach(async () => {
    if (daemon) {
      await daemon.stop();
      daemon = null;
    }
    await server.close();
    await fs.rm(testWorkspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it('authenticates with Bearer secret, sends runner_hello handshake, and emits periodic heartbeats', async () => {
    const config = loadRunnerConfig({
      SERVER_WS_URL: server.url,
      RUNNER_SHARED_SECRET: 'test-secret-xyz',
      RUNNER_ID: 'runner-test-1',
      WORKSPACES_ROOT: testWorkspaceRoot,
      HEARTBEAT_INTERVAL_MS: '80',
    });

    daemon = new RunnerDaemon({
      config,
      autoPrepareWorktree: false,
      logger: silentLogger,
      detectCapabilities: async () => [
        { harness: 'copilot', available: true, version: '1.2.3', binaryPath: '/usr/bin/copilot' },
        { harness: 'claude', available: false, version: null, binaryPath: null },
        { harness: 'codex', available: false, version: null, binaryPath: null },
        { harness: 'agy', available: false, version: null, binaryPath: null },
      ],
      syncCliAuthStateImpl: skipCliAuthSync,
    });
    daemon.start();

    const hello = await server.waitForMessage('runner_hello');
    expect(server.authHeaders[0]).toBe('Bearer test-secret-xyz');
    expect(hello.runnerId).toBe('runner-test-1');
    expect(hello.capabilities).toHaveLength(4);
    expect(hello.capabilities[0]?.available).toBe(true);
    expect(hello.activeTurnIds).toEqual([]);

    const hb = await server.waitForMessage('runner_heartbeat');
    expect(hb.runnerId).toBe('runner-test-1');
    expect(hb.activeTurnIds).toEqual([]);
    expect(typeof hb.freeMemoryMb).toBe('number');
    expect(typeof hb.diskFreeMb).toBe('number');
  });

  it('enforces maxConcurrentTurns and streams turn events and turn_result', async () => {
    let releaseFirstTurn!: () => void;
    const firstTurnGate = new Promise<void>((resolve) => {
      releaseFirstTurn = resolve;
    });

    const executor: TurnExecutor = {
      async executeTurn(req: TurnExecutionRequest, onEvent: TurnEventCallback) {
        onEvent({
          type: 'assistant_delta',
          sessionId: req.sessionId,
          turnId: req.turnId,
          delta: `running ${req.turnId}`,
          timestamp: new Date().toISOString(),
        });
        await firstTurnGate;
        return {
          status: 'completed',
          finalText: `done ${req.turnId}`,
          usage: {
            inputTokens: 100,
            outputTokens: 40,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            estimatedCostUsd: 0.01,
          },
        };
      },
    };

    const config = loadRunnerConfig({
      SERVER_WS_URL: server.url,
      RUNNER_SHARED_SECRET: 'secret',
      RUNNER_ID: 'runner-concurrency',
      WORKSPACES_ROOT: testWorkspaceRoot,
      MAX_CONCURRENT_TURNS: '1',
      HEARTBEAT_INTERVAL_MS: '60000',
    });

    daemon = new RunnerDaemon({
      config,
      turnExecutor: executor,
      autoPrepareWorktree: false,
      logger: silentLogger,
      detectCapabilities: async () => [],
      syncCliAuthStateImpl: skipCliAuthSync,
    });
    daemon.start();
    await server.waitForMessage('runner_hello');

    server.sendToLatest(makeDispatchTurn({ requestId: 'req-1', turnId: 'turn-1' }));
    const deltaEvent = await server.waitForMessage('turn_event', (m) => m.event.type === 'assistant_delta');
    expect(deltaEvent.event.turnId).toBe('turn-1');
    expect(daemon.activeTurnCount).toBe(1);

    // Second concurrent turn exceeds maxConcurrentTurns=1
    server.sendToLatest(makeDispatchTurn({ requestId: 'req-2', turnId: 'turn-2' }));
    const rejected = await server.waitForMessage('turn_result', (m) => m.turnId === 'turn-2');
    expect(rejected.status).toBe('failed');
    expect(rejected.errorCode).toBe('RUNNER_AT_CAPACITY');

    // Release first turn and verify clean completion
    releaseFirstTurn();
    const completed = await server.waitForMessage('turn_result', (m) => m.turnId === 'turn-1');
    expect(completed.status).toBe('completed');
    expect(completed.finalText).toBe('done turn-1');
    expect(completed.usage?.inputTokens).toBe(100);
    expect(daemon.activeTurnCount).toBe(0);
  });

  it('reports maxConcurrentTurns in runner_hello and updates it live via update_runner_config', async () => {
    let releaseTurns!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseTurns = resolve;
    });

    const executor: TurnExecutor = {
      async executeTurn(req: TurnExecutionRequest, onEvent: TurnEventCallback) {
        onEvent({
          type: 'assistant_delta',
          sessionId: req.sessionId,
          turnId: req.turnId,
          delta: `running ${req.turnId}`,
          timestamp: new Date().toISOString(),
        });
        await gate;
        return {
          status: 'completed',
          finalText: `done ${req.turnId}`,
          usage: {
            inputTokens: 10,
            outputTokens: 5,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            estimatedCostUsd: 0,
          },
        };
      },
    };

    const config = loadRunnerConfig({
      SERVER_WS_URL: server.url,
      RUNNER_SHARED_SECRET: 'secret',
      RUNNER_ID: 'runner-live-concurrency',
      WORKSPACES_ROOT: testWorkspaceRoot,
      MAX_CONCURRENT_TURNS: '1',
      HEARTBEAT_INTERVAL_MS: '60000',
    });

    daemon = new RunnerDaemon({
      config,
      turnExecutor: executor,
      autoPrepareWorktree: false,
      logger: silentLogger,
      detectCapabilities: async () => [],
      syncCliAuthStateImpl: skipCliAuthSync,
    });
    daemon.start();
    const hello = await server.waitForMessage('runner_hello');
    expect(hello.maxConcurrentTurns).toBe(1);

    try {
      server.sendToLatest(makeDispatchTurn({ requestId: 'req-live-1', turnId: 'turn-live-1' }));
      await server.waitForMessage('turn_event', (m) => m.event.turnId === 'turn-live-1');

      // Raise limit live while turn-live-1 is active
      server.sendToLatest({ type: 'update_runner_config', maxConcurrentTurns: 2 });
      await vi.waitFor(async () => {
        const status = await daemon?.getStatus();
        expect(status?.maxConcurrentTurns).toBe(2);
      });

      server.sendToLatest(makeDispatchTurn({ requestId: 'req-live-2', turnId: 'turn-live-2' }));
      await server.waitForMessage('turn_event', (m) => m.event.turnId === 'turn-live-2');
      expect(daemon.activeTurnCount).toBe(2);

      releaseTurns();
      const res1 = await server.waitForMessage('turn_result', (m) => m.turnId === 'turn-live-1');
      const res2 = await server.waitForMessage('turn_result', (m) => m.turnId === 'turn-live-2');
      expect(res1.status).toBe('completed');
      expect(res2.status).toBe('completed');
    } finally {
      releaseTurns();
    }
  });

  it('applies fleetDefaults from update_runner_config without clobbering maxConcurrentTurns', async () => {
    const config = loadRunnerConfig({
      SERVER_WS_URL: server.url,
      RUNNER_SHARED_SECRET: 'secret',
      RUNNER_ID: 'runner-fleet-defaults',
      WORKSPACES_ROOT: testWorkspaceRoot,
      MAX_CONCURRENT_TURNS: '1',
      HEARTBEAT_INTERVAL_MS: '60000',
    });

    daemon = new RunnerDaemon({
      config,
      turnExecutor: {
        async executeTurn() {
          return {
            status: 'completed' as const,
            finalText: 'unused',
            usage: {
              inputTokens: 0,
              outputTokens: 0,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              estimatedCostUsd: 0,
            },
          };
        },
      },
      autoPrepareWorktree: false,
      logger: silentLogger,
      detectCapabilities: async () => [],
      syncCliAuthStateImpl: skipCliAuthSync,
    });
    daemon.start();
    await server.waitForMessage('runner_hello');

    // Fleet-defaults-only message: every field applies, but the per-runner
    // maxConcurrentTurns override must be preserved (not reset to undefined).
    server.sendToLatest({
      type: 'update_runner_config',
      fleetDefaults: {
        worktreeTtlHours: 12,
        worktreeGcIntervalMs: 600_000,
        heartbeatIntervalMs: 30_000,
        gitAuthorName: 'Fleet Bot',
        gitAuthorEmail: 'fleet@example.com',
        autoManageHarnesses: false,
        harnessUpdateIntervalHours: 48,
        playwrightIdleTimeoutMs: 900_000,
      },
    });

    await vi.waitFor(() => {
      expect(daemon?.config.worktreeTtlHours).toBe(12);
      expect(daemon?.config.worktreeGcIntervalMs).toBe(600_000);
      expect(daemon?.config.heartbeatIntervalMs).toBe(30_000);
      expect(daemon?.config.gitAuthorName).toBe('Fleet Bot');
      expect(daemon?.config.gitAuthorEmail).toBe('fleet@example.com');
      expect(daemon?.config.harnessManagement.enabled).toBe(false);
      expect(daemon?.config.harnessManagement.updateIntervalHours).toBe(48);
      expect(daemon?.config.playwrightIdleTimeoutMs).toBe(900_000);
      expect(daemon?.config.maxConcurrentTurns).toBe(1);
    });

    // A subsequent concurrency-only message still works (backwards compatible).
    server.sendToLatest({ type: 'update_runner_config', maxConcurrentTurns: 3 });
    await vi.waitFor(() => {
      expect(daemon?.config.maxConcurrentTurns).toBe(3);
    });
  });

  it('re-arms the worktree GC timer when re-enabled live, including from a 0 boot interval', async () => {
    const config = loadRunnerConfig({
      SERVER_WS_URL: server.url,
      RUNNER_SHARED_SECRET: 'secret',
      RUNNER_ID: 'runner-gc-rearm',
      WORKSPACES_ROOT: testWorkspaceRoot,
      // Boot with periodic GC disabled: the timer is never created at start().
      WORKTREE_GC_INTERVAL_MS: '0',
    });

    daemon = new RunnerDaemon({
      config,
      turnExecutor: {
        async executeTurn() {
          return {
            status: 'completed' as const,
            finalText: 'unused',
            usage: {
              inputTokens: 0,
              outputTokens: 0,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              estimatedCostUsd: 0,
            },
          };
        },
      },
      autoPrepareWorktree: false,
      logger: silentLogger,
      detectCapabilities: async () => [],
      syncCliAuthStateImpl: skipCliAuthSync,
    });
    daemon.start();
    await server.waitForMessage('runner_hello');

    const internals = daemon as unknown as {
      worktreeGcTimer: ReturnType<typeof setInterval> | null;
    };
    expect(internals.worktreeGcTimer).toBeNull();

    // Enabling GC live must create the timer (re-arm used to return early
    // when no timer existed, making GC impossible to enable without restart).
    server.sendToLatest({
      type: 'update_runner_config',
      fleetDefaults: { worktreeGcIntervalMs: 600_000 },
    });
    await vi.waitFor(() => {
      expect(daemon?.config.worktreeGcIntervalMs).toBe(600_000);
      expect(internals.worktreeGcTimer).not.toBeNull();
    });

    // Disabling then re-enabling live also works (timer torn down, recreated).
    server.sendToLatest({
      type: 'update_runner_config',
      fleetDefaults: { worktreeGcIntervalMs: 0 },
    });
    await vi.waitFor(() => {
      expect(internals.worktreeGcTimer).toBeNull();
    });
    server.sendToLatest({
      type: 'update_runner_config',
      fleetDefaults: { worktreeGcIntervalMs: 120_000 },
    });
    await vi.waitFor(() => {
      expect(internals.worktreeGcTimer).not.toBeNull();
    });
  });

  it('reverts fleet-pushed defaults to boot values when the managed set shrinks or clears', async () => {
    const config = loadRunnerConfig({
      SERVER_WS_URL: server.url,
      RUNNER_SHARED_SECRET: 'secret',
      RUNNER_ID: 'runner-fleet-revert',
      WORKSPACES_ROOT: testWorkspaceRoot,
      // Boot with GC disabled and harness auto-management off so reverts are
      // observable without triggering background syncs.
      WORKTREE_GC_INTERVAL_MS: '0',
      RUNNER_AUTO_MANAGE_HARNESSES: 'false',
      RUNNER_PLAYWRIGHT_IDLE_TIMEOUT_MS: '1200000',
    });

    daemon = new RunnerDaemon({
      config,
      turnExecutor: {
        async executeTurn() {
          return {
            status: 'completed' as const,
            finalText: 'unused',
            usage: {
              inputTokens: 0,
              outputTokens: 0,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              estimatedCostUsd: 0,
            },
          };
        },
      },
      autoPrepareWorktree: false,
      logger: silentLogger,
      detectCapabilities: async () => [],
      syncCliAuthStateImpl: skipCliAuthSync,
    });
    daemon.start();
    await server.waitForMessage('runner_hello');

    const internals = daemon as unknown as {
      worktreeGcTimer: ReturnType<typeof setInterval> | null;
      appliedFleetKeys: Set<string>;
      worktreeManager: GitWorktreeManager;
    };
    expect(internals.worktreeGcTimer).toBeNull();
    expect(internals.appliedFleetKeys.size).toBe(0);
    // Boot-effective git author defaults (no GIT_AUTHOR_NAME/EMAIL env).
    expect(internals.worktreeManager.getDefaultAuthor()).toEqual({
      name: 'AgentMesh Runner',
      email: 'runner@agentmesh.local',
    });

    // Full managed-set push: every key applies.
    server.sendToLatest({
      type: 'update_runner_config',
      fleetDefaults: {
        worktreeTtlHours: 12,
        worktreeGcIntervalMs: 600_000,
        heartbeatIntervalMs: 30_000,
        gitAuthorName: 'Fleet Bot',
        gitAuthorEmail: 'fleet@example.com',
        autoManageHarnesses: false,
        harnessUpdateIntervalHours: 48,
        playwrightIdleTimeoutMs: 900_000,
      },
    });
    await vi.waitFor(() => {
      expect(daemon?.config.worktreeTtlHours).toBe(12);
      expect(daemon?.config.worktreeGcIntervalMs).toBe(600_000);
      expect(internals.worktreeGcTimer).not.toBeNull();
      expect(daemon?.config.heartbeatIntervalMs).toBe(30_000);
      expect(daemon?.config.gitAuthorName).toBe('Fleet Bot');
      expect(daemon?.config.gitAuthorEmail).toBe('fleet@example.com');
      expect(internals.worktreeManager.getDefaultAuthor()).toEqual({
        name: 'Fleet Bot',
        email: 'fleet@example.com',
      });
      expect(daemon?.config.harnessManagement.updateIntervalHours).toBe(48);
      expect(daemon?.config.playwrightIdleTimeoutMs).toBe(900_000);
      expect(internals.appliedFleetKeys.size).toBe(8);
    });

    // Shrink the managed set: keys that drop out revert to boot values while
    // the still-managed keys keep their pushed values.
    server.sendToLatest({
      type: 'update_runner_config',
      fleetDefaults: { worktreeTtlHours: 12, harnessUpdateIntervalHours: 48 },
    });
    await vi.waitFor(() => {
      expect(daemon?.config.worktreeTtlHours).toBe(12); // still managed
      expect(daemon?.config.harnessManagement.updateIntervalHours).toBe(48); // still managed
      expect(daemon?.config.worktreeGcIntervalMs).toBe(0); // reverted to boot
      expect(internals.worktreeGcTimer).toBeNull(); // GC timer re-armed to boot (disabled)
      expect(daemon?.config.heartbeatIntervalMs).toBe(15_000); // reverted to boot
      expect(daemon?.config.gitAuthorName).toBeUndefined(); // reverted to boot
      expect(daemon?.config.gitAuthorEmail).toBeUndefined();
      expect(internals.worktreeManager.getDefaultAuthor()).toEqual({
        name: 'AgentMesh Runner',
        email: 'runner@agentmesh.local',
      });
      expect(daemon?.config.harnessManagement.enabled).toBe(false); // reverted to boot
      expect(daemon?.config.playwrightIdleTimeoutMs).toBe(1_200_000); // reverted to boot
      expect(internals.appliedFleetKeys.size).toBe(2);
    });

    // Empty managed set ("nothing is centrally managed") reverts everything.
    server.sendToLatest({
      type: 'update_runner_config',
      fleetDefaults: {},
    });
    await vi.waitFor(() => {
      expect(daemon?.config.worktreeTtlHours).toBe(72); // boot default
      expect(daemon?.config.harnessManagement.updateIntervalHours).toBe(24); // boot default
      expect(internals.appliedFleetKeys.size).toBe(0);
    });
  });

  it('propagates cancel_turn to executor AbortSignal and emits cancelled result', async () => {
    let sawAbort = false;
    let startedResolve!: () => void;
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve;
    });

    const executor: TurnExecutor = {
      async executeTurn(_req, _onEvent, signal) {
        startedResolve();
        await new Promise<void>((resolve) => {
          if (signal.aborted) {
            sawAbort = true;
            resolve();
            return;
          }
          signal.addEventListener(
            'abort',
            () => {
              sawAbort = true;
              resolve();
            },
            { once: true },
          );
        });
        return { status: 'cancelled', error: 'Stopped by user' };
      },
    };

    const config = loadRunnerConfig({
      SERVER_WS_URL: server.url,
      RUNNER_SHARED_SECRET: 'secret',
      RUNNER_ID: 'runner-cancel',
      WORKSPACES_ROOT: testWorkspaceRoot,
      HEARTBEAT_INTERVAL_MS: '60000',
    });

    daemon = new RunnerDaemon({
      config,
      turnExecutor: executor,
      autoPrepareWorktree: false,
      logger: silentLogger,
      detectCapabilities: async () => [],
      syncCliAuthStateImpl: skipCliAuthSync,
    });
    daemon.start();
    await server.waitForMessage('runner_hello');

    server.sendToLatest(makeDispatchTurn({ requestId: 'req-c1', turnId: 'turn-cancel-1' }));
    await started;

    server.sendToLatest({
      type: 'cancel_turn',
      requestId: 'req-cancel-cmd',
      sessionId: 'sess-1',
      turnId: 'turn-cancel-1',
      reason: 'User clicked stop',
    });

    const cancelEvent = await server.waitForMessage(
      'turn_event',
      (m) => m.event.type === 'turn_cancelled' && m.event.turnId === 'turn-cancel-1',
    );
    expect(cancelEvent.event.type).toBe('turn_cancelled');

    const result = await server.waitForMessage(
      'turn_result',
      (m) => m.turnId === 'turn-cancel-1',
    );
    expect(sawAbort).toBe(true);
    expect(result.status).toBe('cancelled');
    expect(daemon.activeTurnCount).toBe(0);
  });

  it('short-circuits a dispatch_turn whose cancel arrived before dispatch without spawning', async () => {
    let executorCalled = false;
    const executor: TurnExecutor = {
      async executeTurn() {
        executorCalled = true;
        return { status: 'completed', finalText: 'should never run' };
      },
    };

    const config = loadRunnerConfig({
      SERVER_WS_URL: server.url,
      RUNNER_SHARED_SECRET: 'secret',
      RUNNER_ID: 'runner-early-cancel',
      WORKSPACES_ROOT: testWorkspaceRoot,
      HEARTBEAT_INTERVAL_MS: '60000',
    });

    daemon = new RunnerDaemon({
      config,
      turnExecutor: executor,
      autoPrepareWorktree: false,
      logger: silentLogger,
      detectCapabilities: async () => [],
      syncCliAuthStateImpl: skipCliAuthSync,
    });
    daemon.start();
    await server.waitForMessage('runner_hello');

    // cancel_turn arrives BEFORE dispatch_turn (server race)
    server.sendToLatest({
      type: 'cancel_turn',
      requestId: 'req-cancel-early',
      sessionId: 'sess-1',
      turnId: 'turn-early',
      reason: 'User clicked stop',
    });
    // Small gap so the cancel is processed first
    await new Promise((resolve) => setTimeout(resolve, 50));

    server.sendToLatest(makeDispatchTurn({ requestId: 'req-dispatch-early', turnId: 'turn-early' }));

    const result = await server.waitForMessage(
      'turn_result',
      (m) => m.turnId === 'turn-early',
    );
    expect(result.status).toBe('cancelled');
    expect(result.errorCode).toBe('TURN_CANCELLED');
    expect(result.durationMs).toBe(0);
    expect(executorCalled).toBe(false);
    expect(daemon.activeTurnCount).toBe(0);
  });

  it('drops trailing turn events emitted after cancellation before sending them over WS', async () => {
    let abortSignal: AbortSignal | null = null;
    let startedResolve!: () => void;
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve;
    });

    const executor: TurnExecutor = {
      async executeTurn(req: TurnExecutionRequest, onEvent: TurnEventCallback, signal) {
        abortSignal = signal;
        startedResolve();
        // Keep "running" until the server cancels
        await new Promise<void>((resolve) => {
          if (signal.aborted) {
            resolve();
            return;
          }
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        // Trailing stdout-flush events emitted while the process is killed
        onEvent({
          type: 'assistant_delta',
          sessionId: req.sessionId,
          turnId: req.turnId,
          delta: 'trailing after cancel',
          timestamp: new Date().toISOString(),
        });
        onEvent({
          type: 'tool_call',
          sessionId: req.sessionId,
          turnId: req.turnId,
          toolCallId: 'tc-late',
          toolName: 'bash',
          timestamp: new Date().toISOString(),
        });
        return { status: 'cancelled', error: 'Stopped by user' };
      },
    };

    const config = loadRunnerConfig({
      SERVER_WS_URL: server.url,
      RUNNER_SHARED_SECRET: 'secret',
      RUNNER_ID: 'runner-trailing',
      WORKSPACES_ROOT: testWorkspaceRoot,
      HEARTBEAT_INTERVAL_MS: '60000',
    });

    daemon = new RunnerDaemon({
      config,
      turnExecutor: executor,
      autoPrepareWorktree: false,
      logger: silentLogger,
      detectCapabilities: async () => [],
      syncCliAuthStateImpl: skipCliAuthSync,
    });
    daemon.start();
    await server.waitForMessage('runner_hello');

    server.sendToLatest(makeDispatchTurn({ requestId: 'req-trailing', turnId: 'turn-trailing' }));
    await started;
    expect(abortSignal).not.toBeNull();

    server.sendToLatest({
      type: 'cancel_turn',
      requestId: 'req-cancel-trailing',
      sessionId: 'sess-1',
      turnId: 'turn-trailing',
      reason: 'User clicked stop',
    });

    const result = await server.waitForMessage(
      'turn_result',
      (m) => m.turnId === 'turn-trailing',
    );
    expect(result.status).toBe('cancelled');

    // Give the (dropped) trailing events a chance to arrive
    await new Promise((resolve) => setTimeout(resolve, 100));
    const trailingDeltas = server.messages.filter(
      (m) =>
        m.type === 'turn_event' &&
        m.event.type === 'assistant_delta' &&
        'delta' in m.event &&
        (m.event as { delta?: string }).delta === 'trailing after cancel',
    );
    const trailingToolCalls = server.messages.filter(
      (m) =>
        m.type === 'turn_event' &&
        m.event.type === 'tool_call' &&
        m.event.toolCallId === 'tc-late',
    );
    expect(trailingDeltas).toHaveLength(0);
    expect(trailingToolCalls).toHaveLength(0);
    // The terminal turn_cancelled event still goes out
    expect(
      server.messages.some(
        (m) => m.type === 'turn_event' && m.event.type === 'turn_cancelled',
      ),
    ).toBe(true);
  });

  it('reconnects automatically with backoff after server disconnects socket', async () => {
    const config = loadRunnerConfig({
      SERVER_WS_URL: server.url,
      RUNNER_SHARED_SECRET: 'secret',
      RUNNER_ID: 'runner-reconnect',
      WORKSPACES_ROOT: testWorkspaceRoot,
      HEARTBEAT_INTERVAL_MS: '60000',
    });

    daemon = new RunnerDaemon({
      config,
      autoPrepareWorktree: false,
      logger: silentLogger,
      detectCapabilities: async () => [],
      wsReconnectOptions: {
        initialReconnectDelayMs: 40,
        maxReconnectDelayMs: 120,
        reconnectFactor: 2,
        reconnectJitterRatio: 0,
      },
      syncCliAuthStateImpl: skipCliAuthSync,
    });
    daemon.start();

    await server.waitForMessage('runner_hello');
    expect(server.connections.length).toBe(1);

    // Forcibly close the first connection from the server side
    server.connections[0]!.close(1012, 'Server restarting');

    // Wait for second hello on reconnect
    await server.waitForMessage('runner_hello', () => server.connections.length >= 2);
    expect(server.connections.length).toBeGreaterThanOrEqual(2);
    expect(daemon.wsClient.reconnectAttempts).toBeGreaterThanOrEqual(1);
  });

  it('handles pluggable ship actions and scoped worktree terminal sessions', async () => {
    const sessionDir = path.join(testWorkspaceRoot, 'sessions', 'sess-term');
    await fs.mkdir(sessionDir, { recursive: true });

    const config = loadRunnerConfig({
      SERVER_WS_URL: server.url,
      RUNNER_SHARED_SECRET: 'secret',
      RUNNER_ID: 'runner-ops',
      WORKSPACES_ROOT: testWorkspaceRoot,
      HEARTBEAT_INTERVAL_MS: '60000',
    });

    daemon = new RunnerDaemon({
      config,
      autoPrepareWorktree: false,
      logger: silentLogger,
      detectCapabilities: async () => [],
      shipActionHandler: async (req) => ({
        exitCode: 0,
        stdout: `shipped:${req.action}:${req.branchName}`,
        stderr: '',
      }),
      syncCliAuthStateImpl: skipCliAuthSync,
    });
    daemon.start();
    await server.waitForMessage('runner_hello');

    // Pluggable ship action
    server.sendToLatest({
      type: 'request_ship_action',
      requestId: 'ship-req-1',
      shipRunId: 'ship-run-1',
      sessionId: 'sess-term',
      worktreePath: sessionDir,
      branchName: 'mesh/term',
      baseBranch: 'main',
      action: 'create_pr',
      policy: {
        mode: 'pr_only',
        defaultBaseBranch: 'main',
        requireCiPass: true,
        autoFixCi: true,
        maxCiFixAttempts: 3,
        squashMerge: true,
        deleteBranchOnMerge: true,
        releaseBump: 'patch',
        tagPrefix: 'v',
        createGithubRelease: false,
      },
    });

    const cmdRes = await server.waitForMessage(
      'command_result',
      (m) => m.requestId === 'ship-req-1',
    );
    expect(cmdRes.exitCode).toBe(0);
    expect(cmdRes.command).toBe('ship:create_pr');
    expect(cmdRes.stdout).toBe('shipped:create_pr:mesh/term');

    // Scoped worktree terminal session
    server.sendToLatest({
      type: 'terminal_open',
      requestId: 'term-open-1',
      terminalId: 'term-1',
      sessionId: 'sess-term',
      cwd: sessionDir,
      cols: 100,
      rows: 30,
      shell: '/bin/sh',
    });

    // Give shell a brief moment to spawn, then send input
    await new Promise((r) => setTimeout(r, 100));
    server.sendToLatest({
      type: 'terminal_input',
      terminalId: 'term-1',
      data: 'echo HELLO_FROM_WORKTREE_TERM\n',
    });

    const termOut = await server.waitForMessage(
      'terminal_output',
      (m) => m.terminalId === 'term-1' && m.data.includes('HELLO_FROM_WORKTREE_TERM'),
    );
    expect(termOut.sessionId).toBe('sess-term');

    server.sendToLatest({
      type: 'terminal_close',
      terminalId: 'term-1',
    });

    const termExit = await server.waitForMessage(
      'terminal_exit',
      (m) => m.terminalId === 'term-1',
    );
    expect(termExit.terminalId).toBe('term-1');
  });

  it('handles request_diff error reporting and request_worktree_cleanup RPCs', async () => {
    const staleDir = path.join(testWorkspaceRoot, 'sessions', 'sess-stale-rpc');
    await fs.mkdir(staleDir, { recursive: true });
    const oldTime = new Date(Date.now() - 10 * 3_600_000);
    await fs.utimes(staleDir, oldTime, oldTime);

    const config = loadRunnerConfig({
      SERVER_WS_URL: server.url,
      RUNNER_SHARED_SECRET: 'secret',
      RUNNER_ID: 'runner-rpc-gc',
      WORKSPACES_ROOT: testWorkspaceRoot,
      WORKTREE_TTL_HOURS: '24',
      HEARTBEAT_INTERVAL_MS: '60000',
    });

    daemon = new RunnerDaemon({
      config,
      autoPrepareWorktree: false,
      logger: silentLogger,
      detectCapabilities: async () => [],
      syncCliAuthStateImpl: skipCliAuthSync,
    });
    daemon.start();
    await server.waitForMessage('runner_hello');

    server.sendToLatest({
      type: 'request_diff',
      requestId: 'diff-req-1',
      sessionId: 'sess-missing',
      worktreePath: path.join(testWorkspaceRoot, 'sessions', 'does-not-exist'),
      baseBranch: 'main',
      includeUntracked: true,
    });

    const diffRes = await server.waitForMessage(
      'diff_result',
      (m) => m.requestId === 'diff-req-1',
    );
    expect(diffRes.error).toBeTruthy();
    expect(diffRes.files).toEqual([]);

    server.sendToLatest({
      type: 'request_worktree_cleanup',
      requestId: 'gc-req-1',
      repoLocalPath: testWorkspaceRoot,
      olderThanHours: 1,
      pruneAllMerged: false,
    });

    const gcRes = await server.waitForMessage(
      'worktree_gc_result',
      (m) => m.requestId === 'gc-req-1',
    );
    expect(gcRes.removedPaths).toContain(staleDir);
    expect(gcRes.errors).toEqual([]);
  });

  it('handles cli_auth_status_request, discover_models_request, and interactive cliLoginHarness terminal_open with auth sync', async () => {
    const config = loadRunnerConfig({
      SERVER_WS_URL: server.url,
      RUNNER_SHARED_SECRET: 'secret',
      RUNNER_ID: 'runner-discovery-rpc',
      WORKSPACES_ROOT: testWorkspaceRoot,
      STATE_ROOT: path.join(testWorkspaceRoot, '.state'),
      HEARTBEAT_INTERVAL_MS: '60000',
    });

    const eventsOrder: string[] = [];

    daemon = new RunnerDaemon({
      config,
      autoPrepareWorktree: false,
      logger: silentLogger,
      detectCapabilities: async () => [],
      checkCliAuthStatusImpl: async (opts) => [
        {
          harness: opts.harnesses?.[0] ?? 'claude',
          available: true,
          authenticated: true,
          authMethod: 'oauth',
          detail: 'Authenticated in test',
          cliProfile: opts.cliProfile ?? null,
        },
      ],
      discoverCliModelsImpl: async (opts) => ({
        models: [
          {
            id: `${opts.harness}-model-1`,
            displayName: 'Test Model',
            description: 'From mock discovery',
            source: 'cli',
          },
        ],
        requiresAuth: false,
        detail: 'Mock discovered 1 model',
      }),
      buildCliLoginLaunchSpecImpl: async (opts) => ({
        command: process.execPath,
        args: ['-e', `console.log("LOGIN_OK:" + ${JSON.stringify(opts.harness)})`],
        env: { ...process.env },
        cleanup: async () => {
          eventsOrder.push('cleanup');
        },
      }),
      syncCliAuthStateImpl: async (stateRoot) => {
        eventsOrder.push(`sync:${stateRoot}`);
      },
      probeProviderQuotasImpl: async (opts) =>
        opts.targets.map((target) => ({
          providerId: target.providerId,
          source: target.harness,
          supported: true,
          plan: 'Pro',
          windows: [
            {
              id: '5h',
              label: '5h',
              remainingPct: 80,
              unit: 'percent' as const,
              unlimited: false,
            },
          ],
          checkedAt: '2026-12-03T12:00:00.000Z',
        })),
    });
    daemon.start();
    await server.waitForMessage('runner_hello');

    // 1. cli_auth_status_request
    server.sendToLatest({
      type: 'cli_auth_status_request',
      requestId: 'auth-req-1',
      harnesses: ['claude'],
      cliProfile: 'work',
    });
    const authRes = await server.waitForMessage(
      'cli_auth_status_result',
      (m) => m.requestId === 'auth-req-1',
    );
    expect(authRes.statuses).toEqual([
      {
        harness: 'claude',
        available: true,
        authenticated: true,
        authMethod: 'oauth',
        detail: 'Authenticated in test',
        cliProfile: 'work',
      },
    ]);

    // 2. discover_models_request
    server.sendToLatest({
      type: 'discover_models_request',
      requestId: 'models-req-1',
      harness: 'codex',
    });
    const modelsRes = await server.waitForMessage(
      'discover_models_result',
      (m) => m.requestId === 'models-req-1',
    );
    expect(modelsRes.harness).toBe('codex');
    expect(modelsRes.requiresAuth).toBe(false);
    expect(modelsRes.models[0]?.id).toBe('codex-model-1');

    // 2b. provider_quota_request
    server.sendToLatest({
      type: 'provider_quota_request',
      requestId: 'quota-req-1',
      targets: [{ providerId: 'agy-1', harness: 'agy', modelId: 'gemini-3-pro' }],
    });
    const quotaRes = await server.waitForMessage(
      'provider_quota_result',
      (m) => m.requestId === 'quota-req-1',
    );
    expect(quotaRes.snapshots).toHaveLength(1);
    expect(quotaRes.snapshots[0]).toMatchObject({
      providerId: 'agy-1',
      source: 'agy',
      supported: true,
      plan: 'Pro',
    });

    // 3. terminal_open with cliLoginHarness and omitted cwd
    server.sendToLatest({
      type: 'terminal_open',
      requestId: 'login-term-1',
      terminalId: 'term-login-1',
      sessionId: 'cli-login-session',
      cols: 100,
      rows: 30,
      cliLoginHarness: 'codex',
    });

    const loginOut = await server.waitForMessage(
      'terminal_output',
      (m) => m.terminalId === 'term-login-1' && m.data.includes('LOGIN_OK:codex'),
    );
    expect(loginOut.sessionId).toBe('cli-login-session');

    const loginExit = await server.waitForMessage(
      'terminal_exit',
      (m) => m.terminalId === 'term-login-1',
    );
    expect(loginExit.exitCode).toBe(0);
    // Cleanup & syncCliAuthState must have run BEFORE terminal_exit was emitted
    expect(eventsOrder).toEqual(['cleanup', `sync:${config.stateRoot}`]);
  });

  it('handles list_skills_request RPC using runner skill discovery', async () => {
    const config = loadRunnerConfig({
      SERVER_WS_URL: server.url,
      RUNNER_SHARED_SECRET: 'secret',
      RUNNER_ID: 'runner-skills-rpc',
      WORKSPACES_ROOT: testWorkspaceRoot,
      STATE_ROOT: path.join(testWorkspaceRoot, '.state'),
      HEARTBEAT_INTERVAL_MS: '60000',
    });

    daemon = new RunnerDaemon({
      config,
      autoPrepareWorktree: false,
      logger: silentLogger,
      detectCapabilities: async () => [],
      discoverRunnerSkillsImpl: async () => [
        {
          id: 'agy:swarm',
          name: 'swarm',
          description: 'Run a swarm',
          source: 'agy',
          sourceLabel: 'Antigravity (agy)',
          scope: 'builtin',
          filePath: '/root/.gemini/antigravity-cli/builtin/skills/native_swarm/SKILL.md',
          slashCommand: null,
          content: '# Swarm',
        },
      ],
      syncCliAuthStateImpl: skipCliAuthSync,
    });
    daemon.start();
    await server.waitForMessage('runner_hello');

    server.sendToLatest({
      type: 'list_skills_request',
      requestId: 'skills-req-1',
    });

    const skillsRes = await server.waitForMessage(
      'list_skills_result',
      (m) => m.requestId === 'skills-req-1',
    );
    expect(skillsRes.skills).toHaveLength(1);
    expect(skillsRes.skills[0]?.id).toBe('agy:swarm');
  });

  it('creates an isolated scratch directory when autoPrepareWorktree=true and repo is null', async () => {
    const config = loadRunnerConfig({
      SERVER_WS_URL: server.url,
      RUNNER_SHARED_SECRET: 'secret',
      RUNNER_ID: 'runner-scratch',
      WORKSPACES_ROOT: testWorkspaceRoot,
      HEARTBEAT_INTERVAL_MS: '60000',
    });

    let capturedWorktree = '';
    let capturedBranch = '';
    daemon = new RunnerDaemon({
      config,
      autoPrepareWorktree: true,
      logger: silentLogger,
      detectCapabilities: async () => [],
      turnExecutor: {
        async executeTurn(req) {
          capturedWorktree = req.worktreePath;
          capturedBranch = req.branchName;
          return { status: 'completed', finalText: 'Scratch done' };
        },
      },
      syncCliAuthStateImpl: skipCliAuthSync,
    });
    daemon.start();
    await server.waitForMessage('runner_hello');

    server.sendToLatest({
      type: 'dispatch_turn',
      requestId: 'req-scratch-1',
      sessionId: 'sess-scratch-1',
      turnId: 'turn-scratch-1',
      repoLocalPath: null,
      repoRemoteUrl: null,
      worktreePath: '/scratch/sess-scratch-1',
      branchName: null,
      baseBranch: null,
      harness: 'claude',
      accountId: 'acct-1',
      model: 'claude-sonnet-4-5',
      tier: 'medium',
      phase: 'chat',
      mode: 'interactive',
      prompt: 'Plan project architecture',
      attachmentPaths: [],
      homelabContextEnabled: false,
      homelabNamespaces: [],
    });

    const result = await server.waitForMessage(
      'turn_result',
      (m) => m.turnId === 'turn-scratch-1',
    );
    expect(result.status).toBe('completed');
    expect(result.finalText).toBe('Scratch done');
    expect(capturedBranch).toBe('');
    expect(capturedWorktree).toBe(path.join(testWorkspaceRoot, 'scratch', 'sess-scratch-1'));
    const stat = await fs.stat(capturedWorktree);
    expect(stat.isDirectory()).toBe(true);
  });

  it('passes githubPat to worktreeManager.ensureWorktree and default ship push, and strips PATs before TurnExecutor', async () => {
    const config = loadRunnerConfig({
      SERVER_WS_URL: server.url,
      RUNNER_SHARED_SECRET: 'secret',
      RUNNER_ID: 'runner-pat-isolation',
      WORKSPACES_ROOT: testWorkspaceRoot,
      HEARTBEAT_INTERVAL_MS: '60000',
    });

    const mockWorktreeManager = {
      getSessionWorktreePath: vi.fn((sessionId: string) =>
        path.join(testWorkspaceRoot, 'sessions', sessionId),
      ),
      ensureWorktree: vi.fn(async (opts: { worktreePath?: string; branchName: string; pat?: string }) => ({
        worktreePath: opts.worktreePath ?? path.join(testWorkspaceRoot, 'sessions', 'sess-pat'),
        branchName: opts.branchName,
      })),
      commitAndPush: vi.fn(async (worktreePath: string, branchName: string) => ({
        committed: true,
        pushed: true,
        headCommit: 'abc1234',
        branchName,
        worktreePath,
      })),
      listSessionWorktrees: vi.fn(async () => []),
    } as unknown as GitWorktreeManager & {
      ensureWorktree: ReturnType<typeof vi.fn>;
      commitAndPush: ReturnType<typeof vi.fn>;
    };

    let capturedExecReq: TurnExecutionRequest | null = null;
    daemon = new RunnerDaemon({
      config,
      autoPrepareWorktree: true,
      worktreeManager: mockWorktreeManager,
      logger: silentLogger,
      detectCapabilities: async () => [],
      turnExecutor: {
        async executeTurn(req) {
          capturedExecReq = req;
          return { status: 'completed', finalText: 'PAT isolated' };
        },
      },
      syncCliAuthStateImpl: skipCliAuthSync,
    });
    daemon.start();
    await server.waitForMessage('runner_hello');

    server.sendToLatest(
      makeDispatchTurn({
        requestId: 'req-pat-1',
        sessionId: 'sess-pat',
        turnId: 'turn-pat-1',
        githubPat: 'ghp_worktree_secret_pat',
        env: {
          AGENTMESH_GIT_PAT: 'ghp_env_fallback_pat',
          SAFE_VAR: 'keep-me',
        },
      }),
    );

    const turnRes = await server.waitForMessage(
      'turn_result',
      (m) => m.turnId === 'turn-pat-1',
    );
    expect(turnRes.status).toBe('completed');
    expect(mockWorktreeManager.ensureWorktree).toHaveBeenCalledTimes(1);
    expect(mockWorktreeManager.ensureWorktree.mock.calls[0]?.[0]).toMatchObject({
      pat: 'ghp_worktree_secret_pat',
    });
    expect(capturedExecReq).not.toBeNull();
    expect('githubPat' in (capturedExecReq as object)).toBe(false);
    expect((capturedExecReq as TurnExecutionRequest).githubPat).toBeUndefined();
    expect((capturedExecReq as TurnExecutionRequest).env?.AGENTMESH_GIT_PAT).toBeUndefined();
    expect((capturedExecReq as TurnExecutionRequest).env?.SAFE_VAR).toBe('keep-me');

    // Default shipActionHandler forwards req.githubPat to commitAndPush
    server.sendToLatest({
      type: 'request_ship_action',
      requestId: 'ship-pat-push-1',
      shipRunId: 'ship-run-pat',
      sessionId: 'sess-pat',
      worktreePath: path.join(testWorkspaceRoot, 'sessions', 'sess-pat'),
      branchName: 'mesh/sess-pat',
      baseBranch: 'main',
      action: 'push',
      githubPat: 'ghp_ship_push_pat',
      policy: {
        mode: 'pr_only',
        defaultBaseBranch: 'main',
        requireCiPass: true,
        autoFixCi: true,
        maxCiFixAttempts: 3,
        squashMerge: true,
        deleteBranchOnMerge: true,
        releaseBump: 'patch',
        tagPrefix: 'v',
        createGithubRelease: false,
      },
    });

    const shipRes = await server.waitForMessage(
      'command_result',
      (m) => m.requestId === 'ship-pat-push-1',
    );
    expect(shipRes.exitCode).toBe(0);
    expect(mockWorktreeManager.commitAndPush).toHaveBeenCalledTimes(1);
    expect(mockWorktreeManager.commitAndPush.mock.calls[0]?.[3]).toBe('ghp_ship_push_pat');
  });

  it('maps legacy /worktrees/* paths into WORKSPACES_ROOT and auto-recreates missing worktree on ship action', async () => {
    const config = loadRunnerConfig({
      SERVER_WS_URL: server.url,
      RUNNER_SHARED_SECRET: 'secret',
      RUNNER_ID: 'runner-legacy-worktree',
      WORKSPACES_ROOT: testWorkspaceRoot,
      HEARTBEAT_INTERVAL_MS: '60000',
    });

    const expectedPersistentPath = path.join(testWorkspaceRoot, 'sessions', 'sess-legacy-1');
    const mockWorktreeManager = {
      getSessionWorktreePath: vi.fn((sessionId: string) =>
        path.join(testWorkspaceRoot, 'sessions', sessionId),
      ),
      ensureWorktree: vi.fn(async (opts: { worktreePath?: string; branchName: string; pat?: string }) => ({
        worktreePath: opts.worktreePath ?? expectedPersistentPath,
        branchName: opts.branchName,
      })),
      commitAndPush: vi.fn(async (worktreePath: string, branchName: string) => ({
        committed: false,
        pushed: true,
        headCommit: 'def5678',
        branchName,
        worktreePath,
      })),
      listSessionWorktrees: vi.fn(async () => []),
    } as unknown as GitWorktreeManager & {
      ensureWorktree: ReturnType<typeof vi.fn>;
      commitAndPush: ReturnType<typeof vi.fn>;
    };

    daemon = new RunnerDaemon({
      config,
      autoPrepareWorktree: true,
      worktreeManager: mockWorktreeManager,
      logger: silentLogger,
      detectCapabilities: async () => [],
      syncCliAuthStateImpl: skipCliAuthSync,
    });
    daemon.start();
    await server.waitForMessage('runner_hello');

    server.sendToLatest({
      type: 'request_ship_action',
      requestId: 'ship-legacy-1',
      shipRunId: 'ship-run-legacy',
      sessionId: 'sess-legacy-1',
      worktreePath: '/worktrees/agentmesh/sess-legacy-1',
      repoRemoteUrl: 'https://github.com/ckingdon/agent-mesh.git',
      branchName: 'agentmesh/legacy01',
      baseBranch: 'main',
      action: 'push',
      githubPat: 'ghp_legacy_ship_pat',
      policy: {
        mode: 'pr_only',
        defaultBaseBranch: 'main',
        requireCiPass: true,
        autoFixCi: true,
        maxCiFixAttempts: 3,
        squashMerge: true,
        deleteBranchOnMerge: true,
        releaseBump: 'patch',
        tagPrefix: 'v',
        createGithubRelease: false,
      },
    });

    const shipRes = await server.waitForMessage(
      'command_result',
      (m) => m.requestId === 'ship-legacy-1',
    );
    expect(shipRes.exitCode).toBe(0);
    expect(mockWorktreeManager.ensureWorktree).toHaveBeenCalledTimes(1);
    expect(mockWorktreeManager.ensureWorktree.mock.calls[0]?.[0]).toMatchObject({
      sessionId: 'sess-legacy-1',
      cloneUrl: 'https://github.com/ckingdon/agent-mesh.git',
      branchName: 'agentmesh/legacy01',
      baseBranch: 'main',
      worktreePath: expectedPersistentPath,
      pat: 'ghp_legacy_ship_pat',
    });
    expect(mockWorktreeManager.commitAndPush).toHaveBeenCalledWith(
      expectedPersistentPath,
      'agentmesh/legacy01',
      expect.any(String),
      'ghp_legacy_ship_pat',
    );
  });

  it('handles prepare_branch RPC and flushes CLI auth/conversation state on turn completion and stop()', async () => {
    const config = loadRunnerConfig({
      SERVER_WS_URL: server.url,
      RUNNER_SHARED_SECRET: 'secret',
      RUNNER_ID: 'runner-prepare-branch',
      WORKSPACES_ROOT: testWorkspaceRoot,
      STATE_ROOT: path.join(testWorkspaceRoot, '.state'),
      HEARTBEAT_INTERVAL_MS: '60000',
    });

    const syncSpy = vi.fn(async () => {});
    const mockWorktreeManager = {
      getSessionWorktreePath: vi.fn((sessionId: string) =>
        path.join(testWorkspaceRoot, 'sessions', sessionId),
      ),
      rolloverToFreshBranch: vi.fn(async (opts: { newBranchName: string; worktreePath?: string }) => ({
        sessionId: 'sess-prep-1',
        repoSlug: 'acme__demo',
        mirrorPath: path.join(testWorkspaceRoot, 'mirrors', 'acme__demo.git'),
        worktreePath: opts.worktreePath ?? path.join(testWorkspaceRoot, 'sessions', 'sess-prep-1'),
        branchName: opts.newBranchName,
        baseBranch: 'main',
        headCommit: 'abc1234',
        dirtyWorktree: false,
      })),
      listSessionWorktrees: vi.fn(async () => []),
    } as unknown as GitWorktreeManager & {
      rolloverToFreshBranch: ReturnType<typeof vi.fn>;
    };

    const turnExecutor: TurnExecutor = {
      async executeTurn(_req, _onEvent, _signal) {
        return {
          status: 'completed',
          finalText: 'ok',
        };
      },
    };

    daemon = new RunnerDaemon({
      config,
      autoPrepareWorktree: false,
      worktreeManager: mockWorktreeManager,
      turnExecutor,
      syncCliAuthStateImpl: syncSpy,
      logger: silentLogger,
      detectCapabilities: async () => [],
    });
    daemon.start();
    await server.waitForMessage('runner_hello');

    server.sendToLatest({
      type: 'prepare_branch',
      requestId: 'prep-1',
      sessionId: 'sess-prep-1',
      worktreePath: '/workspaces/sessions/sess-prep-1',
      repoRemoteUrl: 'https://github.com/ckingdon/agent-mesh.git',
      baseBranch: 'main',
      newBranchName: 'agentmesh/sess-prep-patch-1',
      previousBranchName: 'agentmesh/sess-prep',
    });

    const prepRes = await server.waitForMessage(
      'branch_prepared_result',
      (m) => m.requestId === 'prep-1',
    );
    expect(prepRes.dirtyWorktree).toBe(false);
    expect(prepRes.branchName).toBe('agentmesh/sess-prep-patch-1');
    expect(prepRes.headCommit).toBe('abc1234');

    server.sendToLatest({
      type: 'dispatch_turn',
      requestId: 'turn-sync-req-1',
      sessionId: 'sess-prep-1',
      turnId: 'turn-sync-1',
      worktreePath: path.join(testWorkspaceRoot, 'sessions', 'sess-prep-1'),
      harness: 'agy',
      accountId: 'antigravity',
      model: 'gemini-2.5-pro',
      tier: 'high',
      phase: 'chat',
      mode: 'autopilot',
      prompt: 'hi',
      attachmentPaths: [],
      homelabContextEnabled: false,
      homelabNamespaces: [],
    });
    await server.waitForMessage('turn_result', (m) => m.turnId === 'turn-sync-1');
    expect(syncSpy.mock.calls.length).toBeGreaterThanOrEqual(1);

    const callsBeforeStop = syncSpy.mock.calls.length;
    await daemon.stop();
    expect(syncSpy.mock.calls.length).toBeGreaterThan(callsBeforeStop);
  });

  it('handles sync_provider_probes messages and forwards targets to onSyncProviderProbes', async () => {
    const config = loadRunnerConfig({
      SERVER_WS_URL: server.url,
      RUNNER_SHARED_SECRET: 'test-secret-xyz',
      RUNNER_ID: 'runner-probe-sync-1',
      WORKSPACES_ROOT: testWorkspaceRoot,
      HEARTBEAT_INTERVAL_MS: '60000',
    });

    const receivedTargets: unknown[] = [];
    daemon = new RunnerDaemon({
      config,
      autoPrepareWorktree: false,
      logger: silentLogger,
      detectCapabilities: async () => [],
      syncCliAuthStateImpl: async () => {},
      onSyncProviderProbes: (targets) => {
        receivedTargets.push(targets);
      },
    });
    daemon.start();

    await server.waitForMessage('runner_hello');

    server.sendToLatest({
      type: 'sync_provider_probes',
      targets: [
        {
          accountId: 'spence-codex',
          name: 'Spence Qwen',
          harness: 'codex',
          baseUrl: 'http://spence.tail123.ts.net:8080/v1',
        },
      ],
    });

    await new Promise((r) => setTimeout(r, 40));
    expect(receivedTargets).toEqual([
      [
        {
          accountId: 'spence-codex',
          name: 'Spence Qwen',
          harness: 'codex',
          baseUrl: 'http://spence.tail123.ts.net:8080/v1',
        },
      ],
    ]);
  });

  it('reports local role and labels in runner_hello and uses RUNNER_TOKEN as Bearer auth', async () => {
    const config = loadRunnerConfig({
      SERVER_WS_URL: server.url,
      RUNNER_SHARED_SECRET: 'fallback-secret',
      RUNNER_TOKEN: 'local-runner-token-xyz',
      RUNNER_ID: 'win-godot-01',
      RUNNER_ROLE: 'local',
      RUNNER_LABELS: 'godot,windows',
      WORKSPACES_ROOT: testWorkspaceRoot,
      HEARTBEAT_INTERVAL_MS: '60000',
    });

    daemon = new RunnerDaemon({
      config,
      autoPrepareWorktree: false,
      logger: silentLogger,
      detectCapabilities: async () => [],
      syncCliAuthStateImpl: skipCliAuthSync,
    });
    daemon.start();

    const hello = await server.waitForMessage('runner_hello');
    expect(hello.role).toBe('local');
    expect(hello.labels).toEqual(['godot', 'windows']);
    expect(server.authHeaders[0]).toBe('Bearer local-runner-token-xyz');
  });

  it('runs direct-checkout turns serially per repo, allows different repos in parallel, and surfaces DIRECT_CHECKOUT_DIRTY', async () => {
    const config = loadRunnerConfig({
      SERVER_WS_URL: server.url,
      RUNNER_SHARED_SECRET: 'secret',
      RUNNER_ID: 'runner-direct-mutex',
      RUNNER_ROLE: 'local',
      RUNNER_LABELS: 'godot',
      WORKSPACES_ROOT: testWorkspaceRoot,
      MAX_CONCURRENT_TURNS: '4',
      HEARTBEAT_INTERVAL_MS: '60000',
    });

    const timeline: string[] = [];
    let releaseRepoAFirstTurn!: () => void;
    const repoAFirstTurnStarted = new Promise<void>((resolve) => {
      releaseRepoAFirstTurn = resolve;
    });
    let unblockRepoAFirstTurn!: () => void;
    const repoAFirstTurnGate = new Promise<void>((resolve) => {
      unblockRepoAFirstTurn = resolve;
    });

    const mockWorktreeManager = {
      getSessionWorktreePath: vi.fn((sessionId: string) =>
        path.join(testWorkspaceRoot, 'sessions', sessionId),
      ),
      getDirectCheckoutPath: vi.fn((repoSlug: string) =>
        path.join(testWorkspaceRoot, 'direct', repoSlug.replace('/', '__')),
      ),
      ensureDirectCheckout: vi.fn(async (opts: { repoSlug: string; cloneUrl: string; baseBranch: string }) => {
        if (opts.cloneUrl.includes('dirty-repo')) {
          throw new DirectCheckoutDirtyError(
            path.join(testWorkspaceRoot, 'direct', 'org__dirty-repo'),
            'M scene.tscn',
          );
        }
        return {
          repoSlug: opts.repoSlug,
          worktreePath: path.join(testWorkspaceRoot, 'direct', opts.repoSlug),
          branchName: opts.baseBranch,
          baseBranch: opts.baseBranch,
          headCommit: 'head-1',
          created: false,
        };
      }),
      listSessionWorktrees: vi.fn(async () => []),
    } as unknown as GitWorktreeManager;

    const turnExecutor: TurnExecutor = {
      async executeTurn(req: TurnExecutionRequest) {
        timeline.push(`start:${req.turnId}:${req.worktreePath}`);
        if (req.turnId === 'turn-a-1') {
          releaseRepoAFirstTurn();
          await repoAFirstTurnGate;
        }
        timeline.push(`end:${req.turnId}`);
        return {
          status: 'completed',
          finalText: `done ${req.turnId}`,
        };
      },
    };

    daemon = new RunnerDaemon({
      config,
      autoPrepareWorktree: true,
      worktreeManager: mockWorktreeManager,
      turnExecutor,
      logger: silentLogger,
      detectCapabilities: async () => [],
      syncCliAuthStateImpl: skipCliAuthSync,
    });
    daemon.start();
    await server.waitForMessage('runner_hello');

    // 1. Dirty direct checkout fails with DIRECT_CHECKOUT_DIRTY
    server.sendToLatest({
      type: 'dispatch_turn',
      requestId: 'req-dirty',
      sessionId: 'sess-dirty',
      turnId: 'turn-dirty',
      repoRemoteUrl: 'https://github.com/org/dirty-repo.git',
      worktreePath: '/workspaces/sessions/sess-dirty',
      baseBranch: 'main',
      useWorktrees: false,
      harness: 'claude',
      accountId: 'claude-1',
      model: 'claude-sonnet-4-5',
      tier: 'high',
      phase: 'implement',
      mode: 'autopilot',
      prompt: 'Edit scene',
      attachmentPaths: [],
      homelabContextEnabled: false,
      homelabNamespaces: [],
    });
    const dirtyResult = await server.waitForMessage(
      'turn_result',
      (m) => m.turnId === 'turn-dirty',
    );
    expect(dirtyResult.status).toBe('failed');
    expect(dirtyResult.errorCode).toBe('DIRECT_CHECKOUT_DIRTY');

    // 2. Start turn-a-1 on repo-a (holds direct repo-a lock)
    server.sendToLatest({
      type: 'dispatch_turn',
      requestId: 'req-a-1',
      sessionId: 'sess-a-1',
      turnId: 'turn-a-1',
      repoRemoteUrl: 'https://github.com/org/repo-a.git',
      worktreePath: '/workspaces/sessions/sess-a-1',
      baseBranch: 'main',
      useWorktrees: false,
      harness: 'claude',
      accountId: 'claude-1',
      model: 'claude-sonnet-4-5',
      tier: 'high',
      phase: 'implement',
      mode: 'autopilot',
      prompt: 'First turn on repo-a',
      attachmentPaths: [],
      homelabContextEnabled: false,
      homelabNamespaces: [],
    });
    await repoAFirstTurnStarted;

    // 3. Dispatch turn-a-2 on SAME repo-a (must wait for turn-a-1) and turn-b-1 on repo-b (runs in parallel)
    server.sendToLatest({
      type: 'dispatch_turn',
      requestId: 'req-a-2',
      sessionId: 'sess-a-2',
      turnId: 'turn-a-2',
      repoRemoteUrl: 'https://github.com/org/repo-a.git',
      worktreePath: '/workspaces/sessions/sess-a-2',
      baseBranch: 'main',
      useWorktrees: false,
      harness: 'claude',
      accountId: 'claude-1',
      model: 'claude-sonnet-4-5',
      tier: 'high',
      phase: 'implement',
      mode: 'autopilot',
      prompt: 'Second turn on repo-a',
      attachmentPaths: [],
      homelabContextEnabled: false,
      homelabNamespaces: [],
    });
    server.sendToLatest({
      type: 'dispatch_turn',
      requestId: 'req-b-1',
      sessionId: 'sess-b-1',
      turnId: 'turn-b-1',
      repoRemoteUrl: 'https://github.com/org/repo-b.git',
      worktreePath: '/workspaces/sessions/sess-b-1',
      baseBranch: 'main',
      useWorktrees: false,
      harness: 'claude',
      accountId: 'claude-1',
      model: 'claude-sonnet-4-5',
      tier: 'high',
      phase: 'implement',
      mode: 'autopilot',
      prompt: 'Turn on repo-b',
      attachmentPaths: [],
      homelabContextEnabled: false,
      homelabNamespaces: [],
    });

    const b1Res = await server.waitForMessage('turn_result', (m) => m.turnId === 'turn-b-1');
    expect(b1Res.status).toBe('completed');
    // turn-a-2 must NOT have started while turn-a-1 is blocked
    expect(timeline.some((entry) => entry.startsWith('start:turn-a-2'))).toBe(false);

    unblockRepoAFirstTurn();
    const [a1Res, a2Res] = await Promise.all([
      server.waitForMessage('turn_result', (m) => m.turnId === 'turn-a-1'),
      server.waitForMessage('turn_result', (m) => m.turnId === 'turn-a-2'),
    ]);
    expect(a1Res.status).toBe('completed');
    expect(a2Res.status).toBe('completed');

    const endA1Idx = timeline.indexOf('end:turn-a-1');
    const startA2Idx = timeline.findIndex((e) => e.startsWith('start:turn-a-2'));
    expect(endA1Idx).toBeGreaterThanOrEqual(0);
    expect(startA2Idx).toBeGreaterThan(endA1Idx);
  });

  it('serializes concurrent computerUse turns across different repos via the desktop turn lock', async () => {
    const config = loadRunnerConfig({
      SERVER_WS_URL: server.url,
      RUNNER_SHARED_SECRET: 'secret',
      RUNNER_ID: 'runner-desktop-mutex',
      RUNNER_ROLE: 'local',
      RUNNER_LABELS: 'computer-use,windows',
      WORKSPACES_ROOT: testWorkspaceRoot,
      MAX_CONCURRENT_TURNS: '4',
      HEARTBEAT_INTERVAL_MS: '60000',
    });

    const timeline: string[] = [];
    let releaseFirstDesktopTurn!: () => void;
    const firstTurnGate = new Promise<void>((resolve) => {
      releaseFirstDesktopTurn = resolve;
    });
    let markFirstStarted!: () => void;
    const firstTurnStarted = new Promise<void>((resolve) => {
      markFirstStarted = resolve;
    });

    const turnExecutor: TurnExecutor = {
      async executeTurn(req: TurnExecutionRequest) {
        timeline.push(`start:${req.turnId}`);
        if (req.turnId === 'turn-cu-1') {
          markFirstStarted();
          await firstTurnGate;
        }
        timeline.push(`end:${req.turnId}`);
        return { status: 'completed', finalText: `done:${req.turnId}` };
      },
    };

    daemon = new RunnerDaemon({
      config,
      turnExecutor,
      autoPrepareWorktree: false,
      logger: silentLogger,
      detectCapabilities: async () => [],
      syncCliAuthStateImpl: skipCliAuthSync,
    });
    daemon.start();
    await server.waitForMessage('runner_hello');

    server.sendToLatest({
      type: 'dispatch_turn',
      requestId: 'req-cu-1',
      sessionId: 'sess-cu-1',
      turnId: 'turn-cu-1',
      worktreePath: path.join(testWorkspaceRoot, 's1'),
      harness: 'claude',
      accountId: 'claude-1',
      model: 'claude-sonnet-4-5',
      tier: 'high',
      phase: 'implement',
      mode: 'autopilot',
      prompt: 'Desktop task 1',
      attachmentPaths: [],
      homelabContextEnabled: false,
      homelabNamespaces: [],
      computerUse: true,
    });
    await firstTurnStarted;

    // Second computerUse turn on a different repo/session must wait for turn-cu-1
    server.sendToLatest({
      type: 'dispatch_turn',
      requestId: 'req-cu-2',
      sessionId: 'sess-cu-2',
      turnId: 'turn-cu-2',
      worktreePath: path.join(testWorkspaceRoot, 's2'),
      harness: 'claude',
      accountId: 'claude-1',
      model: 'claude-sonnet-4-5',
      tier: 'high',
      phase: 'implement',
      mode: 'autopilot',
      prompt: 'Desktop task 2',
      attachmentPaths: [],
      homelabContextEnabled: false,
      homelabNamespaces: [],
      computerUse: true,
    });

    // Non-computerUse turn runs concurrently without waiting on the desktop lock
    server.sendToLatest({
      type: 'dispatch_turn',
      requestId: 'req-plain',
      sessionId: 'sess-plain',
      turnId: 'turn-plain',
      worktreePath: path.join(testWorkspaceRoot, 'plain'),
      harness: 'claude',
      accountId: 'claude-1',
      model: 'claude-sonnet-4-5',
      tier: 'high',
      phase: 'implement',
      mode: 'autopilot',
      prompt: 'Plain task',
      attachmentPaths: [],
      homelabContextEnabled: false,
      homelabNamespaces: [],
      computerUse: false,
    });

    const plainRes = await server.waitForMessage('turn_result', (m) => m.turnId === 'turn-plain');
    expect(plainRes.status).toBe('completed');
    expect(timeline).not.toContain('start:turn-cu-2');

    releaseFirstDesktopTurn();
    const [cu1, cu2] = await Promise.all([
      server.waitForMessage('turn_result', (m) => m.turnId === 'turn-cu-1'),
      server.waitForMessage('turn_result', (m) => m.turnId === 'turn-cu-2'),
    ]);
    expect(cu1.status).toBe('completed');
    expect(cu2.status).toBe('completed');
    expect(timeline.indexOf('start:turn-cu-2')).toBeGreaterThan(timeline.indexOf('end:turn-cu-1'));
  });

  it('reconciles keep-awake on sync_runner_state, emits desktop_lock_alert on computerUse turns, and drains cleanly on update_runner', async () => {
    const config = loadRunnerConfig({
      SERVER_WS_URL: server.url,
      RUNNER_SHARED_SECRET: 'secret',
      RUNNER_ID: 'runner-update-1',
      RUNNER_ROLE: 'local',
      RUNNER_KEEP_AWAKE: 'always',
      WORKSPACES_ROOT: testWorkspaceRoot,
      HEARTBEAT_INTERVAL_MS: '60000',
    });

    const keepAwakeCalls: boolean[] = [];
    const mockSessionMonitor = {
      isSupported: true,
      setKeepAwake: vi.fn(async (enabled: boolean) => {
        keepAwakeCalls.push(enabled);
      }),
      isDesktopLocked: vi.fn(async () => true),
      dispose: vi.fn(async () => {}),
    } as unknown as import('../desktop/win32-session.js').Win32SessionMonitor;

    let releaseActiveTurn!: () => void;
    const activeTurnGate = new Promise<void>((resolve) => {
      releaseActiveTurn = resolve;
    });
    let markActiveStarted!: () => void;
    const activeStarted = new Promise<void>((resolve) => {
      markActiveStarted = resolve;
    });

    const turnExecutor: TurnExecutor = {
      async executeTurn(req) {
        if (req.turnId === 'turn-inflight') {
          markActiveStarted();
          await activeTurnGate;
        }
        return { status: 'completed', finalText: 'done' };
      },
    };

    const downloadSpy = vi.fn(async ({ onProgress }) => {
      onProgress?.(50);
      onProgress?.(100);
    });
    const spawnHelperSpy = vi.fn(() => ({}) as import('node:child_process').ChildProcess);
    const exitCodes: number[] = [];

    daemon = new RunnerDaemon({
      config,
      turnExecutor,
      autoPrepareWorktree: false,
      logger: silentLogger,
      detectCapabilities: async () => [],
      syncCliAuthStateImpl: skipCliAuthSync,
      sessionMonitor: mockSessionMonitor,
      selfUpdateSupported: true,
      execPath: path.join(testWorkspaceRoot, 'agentmesh-runner-win32-x64.exe'),
      downloadAndVerifyBinaryImpl: downloadSpy as unknown as typeof import('../updater/self-updater.js').downloadAndVerifyBinary,
      spawnDetachedApplyHelperImpl: spawnHelperSpy,
      exitProcessImpl: (code) => exitCodes.push(code),
    });
    daemon.start();

    const hello = await server.waitForMessage('runner_hello');
    expect(hello.selfUpdateSupported).toBe(true);
    expect(hello.desktopLocked).toBe(true);
    expect(hello.arch).toBe(process.arch);

    // Server syncs runner state -> keep-awake enabled for 'always' policy
    server.sendToLatest({ type: 'sync_runner_state' });
    await new Promise((r) => setTimeout(r, 30));
    expect(keepAwakeCalls).toContain(true);

    // Dispatch a computerUse turn while locked -> emits desktop_lock_alert
    server.sendToLatest({
      type: 'dispatch_turn',
      requestId: 'req-inflight',
      sessionId: 'sess-lock',
      turnId: 'turn-inflight',
      worktreePath: path.join(testWorkspaceRoot, 's-lock'),
      harness: 'claude',
      accountId: 'claude-1',
      model: 'claude-sonnet-4-5',
      tier: 'high',
      phase: 'implement',
      mode: 'autopilot',
      prompt: 'Check desktop',
      attachmentPaths: [],
      homelabContextEnabled: false,
      homelabNamespaces: [],
      computerUse: true,
    });
    await activeStarted;
    const lockAlert = await server.waitForMessage('desktop_lock_alert');
    expect(lockAlert.sessionId).toBe('sess-lock');
    expect(lockAlert.turnId).toBe('turn-inflight');

    // Server triggers update_runner while turn-inflight is active -> enters draining and rejects new dispatches
    server.sendToLatest({
      type: 'update_runner',
      requestId: 'upd-req-1',
      targetVersion: '3.6.4',
      downloadUrl: 'https://github.com/ckchessmaster/agent-mesh/releases/download/v3.6.4/agentmesh-runner-win32-x64.exe',
      sha256: 'a'.repeat(64),
      force: false,
    });

    const drainingMsg = await server.waitForMessage(
      'runner_update_status',
      (m) => m.state === 'draining',
    );
    expect(drainingMsg.targetVersion).toBe('3.6.4');
    expect(exitCodes).toEqual([]); // Waiting on turn-inflight

    // New turn dispatched while draining is rejected immediately
    server.sendToLatest({
      type: 'dispatch_turn',
      requestId: 'req-rejected',
      sessionId: 'sess-2',
      turnId: 'turn-rejected',
      worktreePath: path.join(testWorkspaceRoot, 's2'),
      harness: 'claude',
      accountId: 'claude-1',
      model: 'claude-sonnet-4-5',
      tier: 'high',
      phase: 'implement',
      mode: 'autopilot',
      prompt: 'Too late',
      attachmentPaths: [],
      homelabContextEnabled: false,
      homelabNamespaces: [],
    });
    const rejectedRes = await server.waitForMessage(
      'turn_result',
      (m) => m.turnId === 'turn-rejected',
    );
    expect(rejectedRes.status).toBe('failed');
    expect(rejectedRes.errorCode).toBe('RUNNER_DRAINING_FOR_UPDATE');

    // Finish in-flight turn -> helper spawns, restarting emitted, process exits 0
    releaseActiveTurn();
    const restartingMsg = await server.waitForMessage(
      'runner_update_status',
      (m) => m.state === 'restarting',
    );
    expect(restartingMsg.targetVersion).toBe('3.6.4');

    await new Promise((r) => setTimeout(r, 250));
    expect(downloadSpy).toHaveBeenCalledTimes(1);
    expect(spawnHelperSpy).toHaveBeenCalledTimes(1);
    expect(exitCodes).toEqual([0]);
    expect(mockSessionMonitor.dispose).toHaveBeenCalled();
  });

  it('reports stagedBinary in runner_hello and refuses update_runner when running from a staged binary path', async () => {
    const config = loadRunnerConfig({
      SERVER_WS_URL: server.url,
      RUNNER_SHARED_SECRET: 'secret',
      RUNNER_ID: 'runner-staged-1',
      WORKSPACES_ROOT: testWorkspaceRoot,
      STATE_ROOT: path.join(testWorkspaceRoot, '.state'),
      HEARTBEAT_INTERVAL_MS: '60000',
    });

    const stagedExecPath = path.join(testWorkspaceRoot, 'agentmesh-runner-win32-x64.new.exe');
    const downloadSpy = vi.fn(async () => undefined);
    const spawnHelperSpy = vi.fn(() => ({}) as import('node:child_process').ChildProcess);

    daemon = new RunnerDaemon({
      config,
      turnExecutor: { executeTurn: vi.fn(async () => ({ status: 'completed' as const })) },
      autoPrepareWorktree: false,
      logger: silentLogger,
      detectCapabilities: async () => [],
      syncCliAuthStateImpl: skipCliAuthSync,
      selfUpdateSupported: true,
      execPath: stagedExecPath,
      downloadAndVerifyBinaryImpl: downloadSpy as unknown as typeof import('../updater/self-updater.js').downloadAndVerifyBinary,
      spawnDetachedApplyHelperImpl: spawnHelperSpy,
    });
    daemon.start();

    const hello = await server.waitForMessage('runner_hello');
    expect(hello.execPath).toBe(stagedExecPath);
    expect(hello.stagedBinary).toBe(true);

    server.sendToLatest({
      type: 'update_runner',
      requestId: 'upd-staged-1',
      targetVersion: '3.30.0',
      downloadUrl:
        'https://github.com/ckchessmaster/agent-mesh/releases/download/v3.30.0/agentmesh-runner-win32-x64.exe',
      sha256: 'a'.repeat(64),
      force: false,
    });

    const failedMsg = await server.waitForMessage(
      'runner_update_status',
      (m) => m.requestId === 'upd-staged-1' && m.state === 'failed',
    );
    expect(failedMsg.message).toContain(stagedExecPath);
    expect(failedMsg.message).toContain('temporary staged binary');
    expect(downloadSpy).not.toHaveBeenCalled();
    expect(spawnHelperSpy).not.toHaveBeenCalled();
  });

  it('reports Strata status in runner_hello, handles strata_control and strata_config_update RPCs, and leaves Strata detached on stop()', async () => {
    const config = loadRunnerConfig({
      SERVER_WS_URL: server.url,
      RUNNER_SHARED_SECRET: 'secret',
      RUNNER_ID: 'runner-strata-1',
      WORKSPACES_ROOT: testWorkspaceRoot,
      STATE_ROOT: path.join(testWorkspaceRoot, '.state'),
      HEARTBEAT_INTERVAL_MS: '60000',
    });

    const baseStatus = {
      installed: true,
      managed: true,
      gpuEligible: true,
      runtimeVersion: 'v0.5.0',
      dataDir: '/tmp/polystrata-data',
      state: 'stopped' as const,
      preset: null,
      availablePresets: [],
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
      availableModels: ['qwen4-35b-a3b'],
      installedModels: [],
      contextTokens: 262144,
      expectedContextTokens: 262144,
      freeMemoryMb: 32000,
      firewallRuleOk: true,
      autoStartEnabled: false,
      idleStopMinutes: 0,
      warnings: [],
      lastError: null,
      checkedAt: new Date().toISOString(),
    };

    const mockStrataManager = {
      getStatus: vi.fn(async () => ({ ...baseStatus })),
      control: vi.fn(async (action: 'start' | 'stop' | 'restart' | 'status') => ({
        ok: true,
        action,
        status: {
          ...baseStatus,
          state: action === 'stop' ? ('stopped' as const) : ('running' as const),
          bindStatus: action === 'stop' ? ('not_listening' as const) : ('lan' as const),
          bindOk: action !== 'stop',
          healthOk: action !== 'stop',
          modelsOk: action !== 'stop',
          listenAddresses: action === 'stop' ? [] : ['0.0.0.0:8080'],
        },
        error: null,
        durationMs: 120,
      })),
      updateConfig: vi.fn(async (input: { autoStartEnabled?: boolean; idleStopMinutes?: number; preset?: string }) => ({
        ok: true,
        action: 'config_update' as const,
        status: {
          ...baseStatus,
          autoStartEnabled: input.autoStartEnabled ?? baseStatus.autoStartEnabled,
          idleStopMinutes: input.idleStopMinutes ?? baseStatus.idleStopMinutes,
          preset: input.preset ?? baseStatus.preset,
        },
        error: null,
        durationMs: 5,
      })),
      getCatalog: vi.fn(async () => ({
        ok: true,
        families: [{ id: 'qwen36', name: 'Qwen 3.6', contexts: ['32k'], vision: false, models: [] }],
        defaultDataDir: '/tmp/polystrata-data',
        diskFreeByPath: [{ path: '/tmp', freeMb: 100_000 }],
        gpus: [{ vendor: 'nvidia' as const, name: 'RTX 3060 Ti', vramMb: 8192 }],
      })),
      removeModel: vi.fn(async () => ({ ok: true, removedConfigFiles: [], removedDataDirs: [] })),
      cancelJob: vi.fn(async () => ({ ok: true, job: null })),
      installer: { getActiveJob: () => null },
    };

    const actionCompletedSpy = vi.fn();
    daemon = new RunnerDaemon({
      config,
      autoPrepareWorktree: false,
      logger: silentLogger,
      detectCapabilities: async () => [],
      detectGpusImpl: async () => [{ vendor: 'nvidia', name: 'RTX 3060 Ti', vramMb: 8192 }],
      syncCliAuthStateImpl: skipCliAuthSync,
      strataManager: mockStrataManager as never,
      onStrataActionCompleted: actionCompletedSpy,
    });
    daemon.start();

    const hello = await server.waitForMessage('runner_hello');
    expect(hello.strata?.installed).toBe(true);
    expect(hello.strata?.state).toBe('stopped');
    expect(hello.gpuInference).toBe(true);
    expect(hello.gpus?.[0]?.name).toBe('RTX 3060 Ti');

    server.sendToLatest({
      type: 'strata_catalog_request',
      requestId: 'cat-1',
    });
    const catRes = await server.waitForMessage(
      'strata_catalog_result',
      (m) => m.requestId === 'cat-1',
    );
    expect(catRes.ok).toBe(true);
    expect(catRes.families[0]?.id).toBe('qwen36');

    server.sendToLatest({
      type: 'strata_config_update',
      requestId: 'cfg-1',
      autoStartEnabled: true,
      idleStopMinutes: 30,
    });
    const cfgRes = await server.waitForMessage(
      'strata_control_result',
      (m) => m.requestId === 'cfg-1',
    );
    expect(cfgRes.ok).toBe(true);
    expect(cfgRes.action).toBe('config_update');
    expect(cfgRes.strata.autoStartEnabled).toBe(true);
    expect(cfgRes.strata.idleStopMinutes).toBe(30);

    server.sendToLatest({
      type: 'strata_control',
      requestId: 'ctrl-1',
      action: 'start',
      preset: 'qwen4-lan',
      reason: 'manual',
    });
    const startRes = await server.waitForMessage(
      'strata_control_result',
      (m) => m.requestId === 'ctrl-1',
    );
    expect(startRes.ok).toBe(true);
    expect(startRes.strata.state).toBe('running');
    expect(startRes.strata.bindOk).toBe(true);
    expect(actionCompletedSpy).toHaveBeenCalledTimes(1);

    // Stopping the daemon must NOT stop Strata (detached lifecycle)
    await daemon.stop();
    expect(mockStrataManager.control).toHaveBeenCalledTimes(1);
    expect(mockStrataManager.control).toHaveBeenCalledWith('start', {
      preset: 'qwen4-lan',
      reason: 'manual',
    });
  });

  it('runs startup GC, coalesces concurrent GC triggers, and evicts worktrees on low-disk heartbeats', async () => {
    const config = loadRunnerConfig({
      SERVER_WS_URL: server.url,
      RUNNER_SHARED_SECRET: 'test-secret',
      WORKSPACES_ROOT: testWorkspaceRoot,
      HEARTBEAT_INTERVAL_MS: '60',
      WORKTREE_GC_INTERVAL_MS: '0',
      WORKTREE_MIN_FREE_DISK_MB: '4096',
    });

    let resolveSlowGc: (() => void) | null = null;
    let gcCallCount = 0;
    const evictCalls: number[] = [];
    const mockWorktreeManager = {
      listSessionWorktrees: vi.fn(async () => []),
      gcWorktrees: vi.fn(async () => {
        gcCallCount++;
        if (gcCallCount === 2) {
          await new Promise<void>((resolve) => {
            resolveSlowGc = resolve;
          });
        }
        return { removedPaths: [], keptPaths: [], errors: [] };
      }),
      evictWorktreesForDiskSpace: vi.fn(
        async (
          _active: Iterable<string>,
          _getFree: () => Promise<number | undefined>,
          targetMb: number,
        ) => {
          evictCalls.push(targetMb);
          return { removedPaths: [], keptPaths: [], errors: [] };
        },
      ),
    } as unknown as GitWorktreeManager;

    let simulatedFreeMb = 5000;
    daemon = new RunnerDaemon({
      config,
      worktreeManager: mockWorktreeManager,
      autoPrepareWorktree: false,
      logger: silentLogger,
      detectCapabilities: async () => [],
      syncCliAuthStateImpl: skipCliAuthSync,
      getDiskFreeMbImpl: async () => simulatedFreeMb,
    });

    daemon.start();
    await server.waitForMessage('runner_hello');

    // Startup GC ran once and did NOT evict while disk >= 4096 MB
    await vi.waitFor(() => {
      expect(gcCallCount).toBeGreaterThanOrEqual(1);
    });
    expect(evictCalls).toEqual([]);

    // Concurrent calls to runAutoWorktreeGc coalesce into a single gcWorktrees invocation
    const p1 = daemon.runAutoWorktreeGc('periodic');
    const p2 = daemon.runAutoWorktreeGc('low_disk');
    await vi.waitFor(() => {
      expect(resolveSlowGc).not.toBeNull();
    });
    resolveSlowGc!();
    await Promise.all([p1, p2]);
    expect(gcCallCount).toBe(2);

    // Drop free disk below 4096 MB and wait for heartbeat to trigger low-disk eviction
    simulatedFreeMb = 1500;
    await server.waitForMessage(
      'runner_heartbeat',
      (m) => m.diskFreeMb === 1500,
    );
    await vi.waitFor(() => {
      expect(evictCalls).toEqual([4096]);
    });

    await daemon.stop();
  });

  it('honors attempt-scoped cancel_turn.targetRequestId without poisoning failover and gracefully supersedes duplicate turnId', async () => {
    const config = loadRunnerConfig({
      SERVER_WS_URL: server.url,
      RUNNER_SHARED_SECRET: 'secret',
      RUNNER_ID: 'runner-supersede-1',
      WORKSPACES_ROOT: testWorkspaceRoot,
      HEARTBEAT_INTERVAL_MS: '60000',
    });

    let releaseAttempt0!: () => void;
    const attempt0Gate = new Promise<void>((resolve) => {
      releaseAttempt0 = resolve;
    });
    let markAttempt0Started!: () => void;
    const attempt0Started = new Promise<void>((resolve) => {
      markAttempt0Started = resolve;
    });

    const turnExecutor: TurnExecutor = {
      async executeTurn(req, _onEvent, signal) {
        if (req.prompt === 'attempt-0') {
          markAttempt0Started();
          await Promise.race([
            attempt0Gate,
            new Promise<void>((resolve) => {
              signal.addEventListener('abort', () => resolve(), { once: true });
            }),
          ]);
          return { status: 'cancelled', errorCode: 'TURN_CANCELLED' };
        }
        return { status: 'completed', finalText: `ok:${req.prompt}` };
      },
    };

    daemon = new RunnerDaemon({
      config,
      turnExecutor,
      autoPrepareWorktree: false,
      logger: silentLogger,
      detectCapabilities: async () => [],
      syncCliAuthStateImpl: skipCliAuthSync,
    });
    daemon.start();
    await server.waitForMessage('runner_hello');

    // Start attempt 0
    server.sendToLatest({
      type: 'dispatch_turn',
      requestId: 'req-sup-0',
      sessionId: 'sess-sup',
      turnId: 'turn-sup-1',
      worktreePath: path.join(testWorkspaceRoot, 'sup'),
      harness: 'claude',
      accountId: 'acct-1',
      model: 'claude-sonnet-4-5',
      tier: 'high',
      phase: 'implement',
      mode: 'autopilot',
      prompt: 'attempt-0',
      attachmentPaths: [],
      homelabContextEnabled: false,
      homelabNamespaces: [],
    });
    await attempt0Started;

    // Attempt-scoped cancel with mismatched targetRequestId must NOT abort attempt 0
    server.sendToLatest({
      type: 'cancel_turn',
      requestId: 'cancel-mismatch',
      sessionId: 'sess-sup',
      turnId: 'turn-sup-1',
      targetRequestId: 'req-other',
      reason: 'Stale cancel',
    });
    await new Promise((r) => setTimeout(r, 30));

    // Dispatch attempt 1 with the SAME turnId while attempt 0 is still active ->
    // daemon should abort attempt 0, await teardown, and execute attempt 1 (no DUPLICATE_TURN)
    server.sendToLatest({
      type: 'dispatch_turn',
      requestId: 'req-sup-1',
      sessionId: 'sess-sup',
      turnId: 'turn-sup-1',
      worktreePath: path.join(testWorkspaceRoot, 'sup'),
      harness: 'copilot',
      accountId: 'acct-2',
      model: 'gpt-5',
      tier: 'high',
      phase: 'implement',
      mode: 'autopilot',
      prompt: 'attempt-1',
      attachmentPaths: [],
      homelabContextEnabled: false,
      homelabNamespaces: [],
    });

    const res0 = await server.waitForMessage(
      'turn_result',
      (m) => m.requestId === 'req-sup-0',
    );
    expect(res0.status).toBe('cancelled');

    const res1 = await server.waitForMessage(
      'turn_result',
      (m) => m.requestId === 'req-sup-1',
    );
    expect(res1.status).toBe('completed');
    expect(res1.finalText).toBe('ok:attempt-1');

    releaseAttempt0();
    await daemon.stop();
  });

  it('auto-installs missing harnesses on connect, responds to sync_harnesses, and honors sync_runner_state overrides', async () => {
    const config = loadRunnerConfig({
      SERVER_WS_URL: server.url,
      RUNNER_SHARED_SECRET: 'secret',
      RUNNER_ID: 'runner-auto-harness',
      WORKSPACES_ROOT: testWorkspaceRoot,
      HEARTBEAT_INTERVAL_MS: '60000',
      RUNNER_HARNESS_UPDATE_STARTUP_DELAY_MS: '0',
    });

    const installed = new Set<string>();
    const installCalls: Array<{ harness: string; action: string }> = [];
    let releaseCopilotUpdate!: () => void;
    const copilotUpdateGate = new Promise<void>((resolve) => {
      releaseCopilotUpdate = resolve;
    });

    daemon = new RunnerDaemon({
      config,
      autoPrepareWorktree: false,
      autoManageHarnesses: true,
      logger: silentLogger,
      syncCliAuthStateImpl: skipCliAuthSync,
      detectCapabilities: async () => [
        { harness: 'agy', available: true, version: '1.0.0' },
        { harness: 'copilot', available: true, version: '1.5.0' },
        { harness: 'claude', available: installed.has('claude'), ...(installed.has('claude') ? { version: '2.0.0' } : {}) },
        { harness: 'codex', available: true, version: '0.30.0' },
      ],
      installHarnessImpl: async (opts) => {
        installCalls.push({ harness: opts.harness, action: opts.action });
        if (opts.harness === 'copilot' && opts.action === 'update') {
          await copilotUpdateGate;
        }
        installed.add(opts.harness);
        return { ok: true, method: 'npm', exitCode: 0, output: 'ok' };
      },
    });

    daemon.start();
    const hello = await server.waitForMessage('runner_hello');
    expect(hello.harnessSyncStatus?.enabled).toBe(true);

    // Startup sync automatically installs missing `claude` and publishes capabilities + idle state
    await vi.waitFor(() => {
      expect(installCalls).toContainEqual({ harness: 'claude', action: 'install' });
      const statusMsg = server.messages.find(
        (m) =>
          m.type === 'harness_sync_status' &&
          m.status.state === 'idle' &&
          m.capabilities?.some((c) => c.harness === 'claude' && c.available),
      );
      expect(statusMsg).toBeDefined();
    });

    // Server triggers sync_harnesses update_all: daemon must acknowledge immediately
    // with accepted: true while copilot update is still blocked on copilotUpdateGate.
    server.sendToLatest({
      type: 'sync_harnesses',
      requestId: 'sync-req-1',
      mode: 'update_all',
      harnesses: ['copilot'],
      force: true,
    });
    const syncRes = await server.waitForMessage(
      'sync_harnesses_result',
      (m) => m.requestId === 'sync-req-1',
    );
    expect(syncRes.ok).toBe(true);
    expect(syncRes.accepted).toBe(true);
    expect(syncRes.status.state).toBe('running');

    releaseCopilotUpdate();
    await vi.waitFor(() => {
      expect(installCalls).toContainEqual({ harness: 'copilot', action: 'update' });
      const doneMsg = server.messages.find(
        (m) =>
          m.type === 'harness_sync_status' &&
          m.requestId === 'sync-req-1' &&
          m.status.state === 'idle',
      );
      expect(doneMsg).toBeDefined();
    });

    // Server flips agentExecution to false -> disabled
    server.sendToLatest({
      type: 'sync_runner_state',
      agentExecution: false,
      labels: ['gpu-only'],
    });
    await vi.waitFor(() => {
      const disabledMsg = server.messages.find(
        (m) => m.type === 'harness_sync_status' && m.status.state === 'disabled',
      );
      expect(disabledMsg).toBeDefined();
    });

    await daemon.stop();
  });

  it('resolveCompanionVaultKeys resolves UUID, name, and normalized binary, and companion re-login captures fresh $HOME credentials', async () => {
    const { applyAuthVaultBundle, computeAuthBundleHash } = await import(
      '../harnesses/auth-bundle.js'
    );
    const companionUuid = '66666666-7777-4888-8999-aaaaaaaaaaaa';
    const stateDir = await fs.mkdtemp(path.join(testWorkspaceRoot, 'state-'));
    const homeDir = await fs.mkdtemp(path.join(stateDir, 'fake-home-'));
    await fs.mkdir(path.join(homeDir, '.config', 'aip'), { recursive: true });
    await fs.writeFile(
      path.join(homeDir, '.config', 'aip', 'session.json'),
      JSON.stringify({
        access_token: 'fresh_daemon_token',
        refresh_token: 'refresh_daemon',
        expires_at: 4_102_444_800,
      }),
    );

    // Seed an expired bundle under the companion UUID so we verify re-login does not shadow $HOME
    const staleFiles = [
      {
        relativePath: '.config/aip/session.json',
        contentBase64: Buffer.from(
          JSON.stringify({
            access_token: 'stale_daemon_token',
            refresh_token: 'refresh_stale',
            expires_at: 4_102_444_800,
          }),
        ).toString('base64'),
      },
    ];
    await applyAuthVaultBundle(stateDir, {
      scopeType: 'companion',
      scopeKey: companionUuid,
      cliProfile: '',
      contentHash: computeAuthBundleHash(staleFiles),
      version: 1,
      files: staleFiles,
    });

    const config = loadRunnerConfig({
      ...process.env,
      RUNNER_ID: 'runner-companion-vault',
      RUNNER_SHARED_SECRET: 'secret',
      SERVER_WS_URL: server.url,
      WORKSPACES_ROOT: testWorkspaceRoot,
      STATE_ROOT: stateDir,
      RUNNER_AUTH_SYNC: 'true',
      RUNNER_ALLOW_DB_COMPANIONS: 'true',
    });

    let capturedOnExit: ((exitCode: number | null, signal: string | null) => Promise<void>) | undefined;
    daemon = new RunnerDaemon({
      config,
      autoPrepareWorktree: false,
      autoManageHarnesses: false,
      logger: silentLogger,
      terminalManager: {
        open: async (opts) => {
          capturedOnExit = opts.onAfterExit;
        },
        write: () => {},
        resize: () => {},
        close: () => {},
        closeAll: () => {},
      } as unknown as import('../process/terminal-manager.js').TerminalManager,
      buildCompanionLoginLaunchSpecImpl: ({ loginCommand }) => ({
        command: loginCommand[0]!,
        args: loginCommand.slice(1),
        env: { ...process.env, HOME: homeDir },
      }),
      detectCapabilities: async () => [],
      detectGpusImpl: async () => [],
      authVaultMirrorOptions: {},
      syncCliAuthStateImpl: async () => {},
    });

    daemon.start();
    await server.waitForMessage('runner_hello');

    server.sendToLatest({
      type: 'sync_companions',
      companions: [
        {
          id: companionUuid,
          name: 'SpenceAI',
          binary: 'aip',
          installMethod: 'script',
          loginCommand: ['aip', 'login'],
          authCheckCommand: ['aip', 'status'],
          modelsCommand: ['aip', 'models'],
          stateDirs: [],
        },
      ],
    });

    await vi.waitFor(() => {
      expect(daemon!.resolveCompanionVaultKeys('aip')).toEqual([
        companionUuid,
        'SpenceAI',
        'aip',
      ]);
    });

    expect(daemon.resolveCompanionVaultKeys('/root/.local/bin/aip.exe')).toEqual([
      companionUuid,
      'SpenceAI',
      'aip',
    ]);

    server.sendToLatest({
      type: 'terminal_open',
      requestId: 'req-term-aip-login',
      terminalId: 'term-aip-login',
      sessionId: 'sess-aip-login',
      cols: 120,
      rows: 32,
      cliLoginCompanion: true,
      cliLoginCompanionId: companionUuid,
      cliLoginCommand: ['aip', 'login'],
    });

    await vi.waitFor(() => {
      expect(capturedOnExit).toBeDefined();
    });

    await capturedOnExit!(0, null);

    const vaultUpdate = await server.waitForMessage(
      'auth_vault_update',
      (m) => m.reason === 'login' && m.bundles.some((b) => b.scopeKey === companionUuid),
    );
    const bundle = vaultUpdate.bundles.find((b) => b.scopeKey === companionUuid)!;
    const sessionFile = bundle.files.find((f) => f.relativePath === '.config/aip/session.json')!;
    expect(Buffer.from(sessionFile.contentBase64, 'base64').toString('utf8')).toContain(
      'fresh_daemon_token',
    );

    await daemon.stop();
  }, 15_000);

  it('emits auth_vault_update (reason=refresh) when a companion rotates its vault token during auth checks, model discovery, and turns', async () => {
    const {
      applyAuthVaultBundle,
      computeAuthBundleHash,
      getAuthVaultScopeDir,
    } = await import('../harnesses/auth-bundle.js');
    const companionUuid = '77777777-8888-4999-8aaa-bbbbbbbbbbbb';
    const stateDir = await fs.mkdtemp(path.join(testWorkspaceRoot, 'state-refresh-'));
    const vaultDir = getAuthVaultScopeDir(stateDir, 'companion', companionUuid, '');

    const seedFiles = [
      {
        relativePath: '.config/aip/session.json',
        contentBase64: Buffer.from(
          JSON.stringify({
            access_token: 'seed_token_v1',
            refresh_token: 'refresh_seed',
            expires_at: 4_102_444_800,
          }),
        ).toString('base64'),
      },
    ];
    await applyAuthVaultBundle(stateDir, {
      scopeType: 'companion',
      scopeKey: companionUuid,
      cliProfile: '',
      contentHash: computeAuthBundleHash(seedFiles),
      version: 1,
      files: seedFiles,
    });

    // Simulates `aip` rotating its OAuth refresh token in the local vault dir
    // during a probe/turn invocation.
    let rotateVaultToken: (token: string) => Promise<void> = async () => {};
    rotateVaultToken = async (token: string) => {
      await fs.mkdir(path.join(vaultDir, '.config', 'aip'), { recursive: true });
      await fs.writeFile(
        path.join(vaultDir, '.config', 'aip', 'session.json'),
        JSON.stringify({
          access_token: token,
          refresh_token: `refresh_${token}`,
          expires_at: 4_102_444_800,
        }),
      );
    };

    const config = loadRunnerConfig({
      ...process.env,
      RUNNER_ID: 'runner-companion-refresh',
      RUNNER_SHARED_SECRET: 'secret',
      SERVER_WS_URL: server.url,
      WORKSPACES_ROOT: testWorkspaceRoot,
      STATE_ROOT: stateDir,
      RUNNER_AUTH_SYNC: 'true',
      RUNNER_ALLOW_DB_COMPANIONS: 'true',
      HEARTBEAT_INTERVAL_MS: '60000',
    });

    const tokenInBundle = (msg: { bundles: Array<{ scopeKey: string; files: Array<{ contentBase64: string }> }> }, token: string): boolean =>
      msg.bundles.some(
        (b) =>
          b.scopeKey === companionUuid &&
          b.files.some((f) =>
            Buffer.from(f.contentBase64, 'base64').toString('utf8').includes(token),
          ),
      );

    // Set right before dispatching the turn in step 3 below.
    let turnRotation: ((token: string) => Promise<void>) | null = null;
    const turnExecutor: TurnExecutor = {
      async executeTurn() {
        if (turnRotation) await turnRotation('rotated_turn_token');
        return { status: 'completed', finalText: 'ok' };
      },
    };

    daemon = new RunnerDaemon({
      config,
      turnExecutor,
      autoPrepareWorktree: false,
      autoManageHarnesses: false,
      logger: silentLogger,
      detectCapabilities: async () => [],
      detectGpusImpl: async () => [],
      authVaultMirrorOptions: {},
      syncCliAuthStateImpl: skipCliAuthSync,
      checkCompanionsAuthStatusImpl: async () => {
        await rotateVaultToken('rotated_status_token');
        return [
          {
            id: companionUuid,
            configured: true,
            name: 'SpenceAI',
            binary: 'aip',
            available: true,
            authenticated: true,
            detail: 'ok',
          },
        ];
      },
      discoverCliModelsImpl: async () => {
        await rotateVaultToken('rotated_models_token');
        return { models: [], requiresAuth: false };
      },
    });
    daemon.start();
    await server.waitForMessage('runner_hello');

    server.sendToLatest({
      type: 'sync_companions',
      companions: [
        {
          id: companionUuid,
          name: 'SpenceAI',
          binary: 'aip',
          installMethod: 'script',
          authCheckCommand: ['aip', 'status'],
          modelsCommand: ['aip', 'models'],
          stateDirs: [],
        },
      ],
    });
    await vi.waitFor(() => {
      expect(daemon!.resolveCompanionVaultKeys('aip')).toContain(companionUuid);
    });

    const isRefreshWithToken = (token: string) => (msg: Extract<RunnerToServerMessage, { type: 'auth_vault_update' }>) =>
      msg.reason === 'refresh' && tokenInBundle(msg, token);

    // 1. cli_auth_status_request runs the companion auth check, which rotated
    //    the vault token -> daemon must emit a refresh update.
    server.sendToLatest({
      type: 'cli_auth_status_request',
      requestId: 'req-auth-refresh',
      harnesses: [],
    });
    const statusRefresh = await server.waitForMessage(
      'auth_vault_update',
      isRefreshWithToken('rotated_status_token'),
    );
    expect(statusRefresh.runnerId).toBe('runner-companion-refresh');

    // 2. discover_models_request with a companion binary -> refresh emitted too.
    server.sendToLatest({
      type: 'discover_models_request',
      requestId: 'req-models-refresh',
      harness: 'codex',
      companionName: 'aip',
    });
    await server.waitForMessage('discover_models_result', (m) => m.requestId === 'req-models-refresh');
    await server.waitForMessage('auth_vault_update', isRefreshWithToken('rotated_models_token'));

    // 3. Turn completion with a companion-wrapped invocation that rotated the
    //    token mid-turn -> refresh emitted after turn_result.
    turnRotation = async (token: string) => {
      await rotateVaultToken(token);
    };
    server.sendToLatest(makeDispatchTurn({
      requestId: 'req-turn-refresh',
      sessionId: 'sess-refresh',
      turnId: 'turn-refresh',
      harness: 'codex',
      commandPrefix: ['aip'],
    }));
    await server.waitForMessage('turn_result', (m) => m.requestId === 'req-turn-refresh');
    await server.waitForMessage('auth_vault_update', isRefreshWithToken('rotated_turn_token'));

    await daemon.stop();
  }, 15_000);

  it('cleans up interactive npx_skill_install staging workspaces on open error, non-zero exit, and early terminal_close', async () => {
    const config = loadRunnerConfig({
      SERVER_WS_URL: server.url,
      RUNNER_SHARED_SECRET: 'secret',
      RUNNER_ID: 'runner-npx-cleanup',
      WORKSPACES_ROOT: testWorkspaceRoot,
      STATE_ROOT: path.join(testWorkspaceRoot, '.state'),
      HEARTBEAT_INTERVAL_MS: '60000',
    });

    daemon = new RunnerDaemon({
      config,
      autoPrepareWorktree: false,
      autoManageHarnesses: false,
      logger: silentLogger,
      detectCapabilities: async () => [],
      syncCliAuthStateImpl: skipCliAuthSync,
    });
    await daemon.start();
    await server.waitForMessage('runner_hello');

    const registry = (daemon as unknown as {
      npxStagingRegistry: { get: (id: string) => unknown; size: number };
    }).npxStagingRegistry;

    // 1. Open error: mock terminalManager.open to throw
    const openSpy = vi
      .spyOn(daemon.terminalManager, 'open')
      .mockRejectedValueOnce(new Error('spawn failed'));
    server.sendToLatest({
      type: 'terminal_open',
      requestId: 'req-npx-open-err',
      terminalId: 'term-npx-open-err',
      sessionId: 'sess-npx-open-err',
      target: 'npx_skill_install',
      npxArgs: ['--yes', 'demo-skill'],
      npxStagingId: 'stage-open-err',
      cols: 80,
      rows: 24,
    });
    await server.waitForMessage(
      'terminal_exit',
      (m) => m.terminalId === 'term-npx-open-err' && m.exitCode === 1,
    );
    expect(registry.get('stage-open-err')).toBeUndefined();
    expect(registry.size).toBe(0);
    openSpy.mockRestore();

    // 2. Non-zero exit: capture callbacks and invoke onExit(1)
    let capturedOnExit:
      | ((tid: string, sid: string, code: number | null, sig: string | null) => void)
      | undefined;
    const openSpy2 = vi
      .spyOn(daemon.terminalManager, 'open')
      .mockImplementationOnce(async (_opts, cbs) => {
        capturedOnExit = cbs.onExit;
      });
    server.sendToLatest({
      type: 'terminal_open',
      requestId: 'req-npx-nz',
      terminalId: 'term-npx-nz',
      sessionId: 'sess-npx-nz',
      target: 'npx_skill_install',
      npxArgs: ['--yes', 'demo-skill'],
      npxStagingId: 'stage-nz',
      cols: 80,
      rows: 24,
    });
    await vi.waitFor(() => {
      expect(capturedOnExit).toBeDefined();
    });
    expect(registry.get('stage-nz')).toBeDefined();
    capturedOnExit!('term-npx-nz', 'sess-npx-nz', 2, null);
    await vi.waitFor(() => {
      expect(registry.get('stage-nz')).toBeUndefined();
    });
    openSpy2.mockRestore();

    // 3. Early terminal_close: staging workspace cleaned up even if onExit never ran
    const openSpy3 = vi
      .spyOn(daemon.terminalManager, 'open')
      .mockResolvedValueOnce(undefined);
    const closeSpy = vi.spyOn(daemon.terminalManager, 'close').mockResolvedValueOnce(true);
    server.sendToLatest({
      type: 'terminal_open',
      requestId: 'req-npx-early',
      terminalId: 'term-npx-early',
      sessionId: 'sess-npx-early',
      target: 'npx_skill_install',
      npxArgs: ['--yes', 'demo-skill'],
      npxStagingId: 'stage-early',
      cols: 80,
      rows: 24,
    });
    await vi.waitFor(() => {
      expect(registry.get('stage-early')).toBeDefined();
    });
    server.sendToLatest({
      type: 'terminal_close',
      terminalId: 'term-npx-early',
    });
    await vi.waitFor(() => {
      expect(registry.get('stage-early')).toBeUndefined();
    });
    expect(closeSpy).toHaveBeenCalledWith('term-npx-early', undefined);
    openSpy3.mockRestore();
    closeSpy.mockRestore();

    await daemon.stop();
  });

  it('keeps healthy non-authority runners passive when authoritativeKeys=[] and explicitly emits syncErrors={} when cleared', async () => {
    const companionUuid = '77777777-8888-4999-aaaa-bbbbbbbbbbbb';
    const stateDir = await fs.mkdtemp(path.join(testWorkspaceRoot, 'state-auth-'));
    const config = loadRunnerConfig({
      ...process.env,
      RUNNER_ID: 'runner-non-authority',
      RUNNER_SHARED_SECRET: 'secret',
      SERVER_WS_URL: server.url,
      WORKSPACES_ROOT: testWorkspaceRoot,
      STATE_ROOT: stateDir,
      RUNNER_AUTH_SYNC: 'true',
      RUNNER_ALLOW_DB_COMPANIONS: 'true',
    });

    daemon = new RunnerDaemon({
      config,
      autoPrepareWorktree: false,
      autoManageHarnesses: false,
      logger: silentLogger,
      detectCapabilities: async () => [],
      detectGpusImpl: async () => [],
      syncCliAuthStateImpl: skipCliAuthSync,
      authVaultMirrorOptions: {},
    });
    daemon.start();
    await server.waitForMessage('runner_hello');

    server.sendToLatest({
      type: 'sync_companions',
      companions: [
        {
          id: companionUuid,
          name: 'AIP',
          binary: 'aip',
          installMethod: 'script',
          authCheckCommand: ['aip', 'status'],
          stateDirs: [],
        },
      ],
    });
    await vi.waitFor(() => {
      expect(daemon!.resolveCompanionVaultKeys('aip')).toContain(companionUuid);
    });

    // Server elects another runner -> sends authoritativeKeys: []
    server.sendToLatest({
      type: 'auth_vault_sync',
      requestId: 'req-auth-empty',
      upserts: [],
      deletes: [],
      authoritativeKeys: [],
    });
    const emptyAck = await server.waitForMessage(
      'auth_vault_sync_ack',
      (m) => m.requestId === 'req-auth-empty',
    );
    expect(emptyAck.syncErrors).toEqual({});
    expect(daemon.shouldProbeCompanionCommand('aip')).toBe(false);

    // Server fails to apply a bad bundle (unsafe path) -> error recorded
    server.sendToLatest({
      type: 'auth_vault_sync',
      requestId: 'req-auth-err',
      upserts: [
        {
          scopeType: 'companion',
          scopeKey: companionUuid,
          cliProfile: '',
          contentHash: 'hash-bad',
          version: 1,
          files: [],
        },
      ],
      deletes: [],
    });
    await server.waitForMessage('auth_vault_sync_ack', (m) => m.requestId === 'req-auth-err');

    // Now simulate a mirror failure by making an invalid target path via read-only / bad relativePath isn't allowed by schema;
    // inject a failing apply error directly via a non-directory file at scopeDir parent, then recover.
    const blockerPath = path.join(stateDir, 'auth-vault', 'companion', companionUuid, 'default');
    await fs.rm(blockerPath, { recursive: true, force: true });
    await fs.mkdir(path.dirname(blockerPath), { recursive: true });
    await fs.writeFile(blockerPath, 'not-a-dir');

    server.sendToLatest({
      type: 'auth_vault_sync',
      requestId: 'req-auth-fail',
      upserts: [
        {
          scopeType: 'companion',
          scopeKey: companionUuid,
          cliProfile: '',
          contentHash: 'hash-fail',
          version: 2,
          files: [
            {
              relativePath: '.config/aip/session.json',
              contentBase64: Buffer.from(
                JSON.stringify({
                  access_token: 'v2',
                  refresh_token: 'refresh_v2',
                  expires_at: 4_102_444_800,
                }),
              ).toString('base64'),
            },
          ],
        },
      ],
      deletes: [],
    });
    const failAck = await server.waitForMessage(
      'auth_vault_sync_ack',
      (m) => m.requestId === 'req-auth-fail',
    );
    expect(failAck.syncErrors?.[`companion:${companionUuid}:`]).toBeTruthy();

    // Remove blocker, re-sync -> syncErrors MUST explicitly be {} (not omitted)
    await fs.rm(blockerPath, { force: true });
    server.sendToLatest({
      type: 'auth_vault_sync',
      requestId: 'req-auth-recover',
      upserts: [
        {
          scopeType: 'companion',
          scopeKey: companionUuid,
          cliProfile: '',
          contentHash: 'hash-ok',
          version: 3,
          files: [
            {
              relativePath: '.config/aip/session.json',
              contentBase64: Buffer.from(
                JSON.stringify({
                  access_token: 'v3',
                  refresh_token: 'refresh_v3',
                  expires_at: 4_102_444_800,
                }),
              ).toString('base64'),
            },
          ],
        },
      ],
      deletes: [],
      authoritativeKeys: [`companion:${companionUuid}:`],
    });
    const recoverAck = await server.waitForMessage(
      'auth_vault_sync_ack',
      (m) => m.requestId === 'req-auth-recover',
    );
    expect(recoverAck.syncErrors).toEqual({});
    expect(daemon.shouldProbeCompanionCommand('aip')).toBe(true);

    // After a WebSocket disconnect, authoritativeVaultKeys resets so the next
    // reconnect actually waits for a fresh post-hello auth_vault_sync.
    (daemon as unknown as { wsClient: { options?: { onDisconnected?: (c: number, r: string) => void } } }).wsClient.options?.onDisconnected?.(1006, 'lost');
    let resolved = false;
    const waitPromise = daemon.waitForInitialAuthSync(2_000).then(() => {
      resolved = true;
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(resolved).toBe(false);
    server.sendToLatest({
      type: 'auth_vault_sync',
      requestId: 'req-after-reconnect',
      upserts: [],
      deletes: [],
      authoritativeKeys: [],
    });
    await waitPromise;
    expect(resolved).toBe(true);
    expect(daemon.shouldProbeCompanionCommand('aip')).toBe(false);

    await daemon.stop();
  }, 15_000);

  it('quarantines corrupt aip session.json before login and skips post-login capture on non-zero exit', async () => {
    const companionUuid = '99999999-aaaa-4bbb-8ccc-dddddddddddd';
    const stateDir = await fs.mkdtemp(path.join(testWorkspaceRoot, 'state-quarantine-login-'));
    const homeDir = await fs.mkdtemp(path.join(stateDir, 'home-'));
    const corruptPath = path.join(homeDir, '.config', 'aip', 'session.json');
    await fs.mkdir(path.dirname(corruptPath), { recursive: true });
    await fs.writeFile(corruptPath, '{"access":"v3"}');

    const config = loadRunnerConfig({
      ...process.env,
      RUNNER_ID: 'runner-aip-quarantine-login',
      RUNNER_SHARED_SECRET: 'secret',
      SERVER_WS_URL: server.url,
      WORKSPACES_ROOT: testWorkspaceRoot,
      STATE_ROOT: stateDir,
      RUNNER_AUTH_SYNC: 'true',
      RUNNER_ALLOW_DB_COMPANIONS: 'true',
    });

    const syncAuthSpy = vi.fn(async () => {});
    let capturedOnExit:
      | ((exitCode: number | null, signal: string | null) => Promise<void>)
      | undefined;

    daemon = new RunnerDaemon({
      config,
      autoPrepareWorktree: false,
      autoManageHarnesses: false,
      logger: silentLogger,
      terminalManager: {
        open: async (opts) => {
          capturedOnExit = opts.onAfterExit;
        },
        write: () => {},
        resize: () => {},
        close: () => {},
        closeAll: () => {},
      } as unknown as import('../process/terminal-manager.js').TerminalManager,
      buildCompanionLoginLaunchSpecImpl: ({ loginCommand }) => ({
        command: loginCommand[0]!,
        args: loginCommand.slice(1),
        env: { ...process.env, HOME: homeDir },
      }),
      detectCapabilities: async () => [],
      detectGpusImpl: async () => [],
      authVaultMirrorOptions: { platform: 'linux', homeDir },
      syncCliAuthStateImpl: syncAuthSpy,
    });

    daemon.start();
    await server.waitForMessage('runner_hello');

    server.sendToLatest({
      type: 'sync_companions',
      companions: [
        {
          id: companionUuid,
          name: 'SpenceAI',
          binary: 'aip',
          installMethod: 'script',
          loginCommand: ['aip', 'login'],
          authCheckCommand: ['aip', 'status'],
          stateDirs: [],
        },
      ],
    });
    await vi.waitFor(() => {
      expect(daemon!.resolveCompanionVaultKeys('aip')).toContain(companionUuid);
    });

    server.sendToLatest({
      type: 'terminal_open',
      requestId: 'req-term-q',
      terminalId: 'term-q',
      sessionId: 'sess-q',
      cols: 120,
      rows: 32,
      cliLoginCompanion: true,
      cliLoginCompanionId: companionUuid,
      cliLoginCommand: ['aip', 'login'],
    });

    const notice = await server.waitForMessage(
      'terminal_output',
      (m) => m.terminalId === 'term-q' && m.data.includes('Cleared corrupt aip credential storage'),
    );
    expect(notice.data).toContain('Cleared corrupt aip credential storage before login');
    await expect(fs.stat(corruptPath)).rejects.toThrow();

    await vi.waitFor(() => {
      expect(capturedOnExit).toBeDefined();
    });

    // Write valid file, then exit non-zero -> MUST NOT capture or call syncCliAuthStateImpl
    await fs.writeFile(
      corruptPath,
      JSON.stringify({
        access_token: 'should_not_upload',
        refresh_token: 'refresh_no',
        expires_at: 4_102_444_800,
      }),
    );
    await capturedOnExit!(1, null);
    await new Promise((r) => setTimeout(r, 50));
    expect(syncAuthSpy).not.toHaveBeenCalled();
    expect(
      server.messages.filter((m) => m.type === 'auth_vault_update'),
    ).toHaveLength(0);

    await daemon.stop();
  }, 15_000);

  it('skips companion refresh on turns without commandPrefix and on unverified auth checks', async () => {
    const companionUuid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const stateDir = await fs.mkdtemp(path.join(testWorkspaceRoot, 'state-targeted-refresh-'));
    const config = loadRunnerConfig({
      ...process.env,
      RUNNER_ID: 'runner-targeted-refresh',
      RUNNER_SHARED_SECRET: 'secret',
      SERVER_WS_URL: server.url,
      WORKSPACES_ROOT: testWorkspaceRoot,
      STATE_ROOT: stateDir,
      RUNNER_AUTH_SYNC: 'true',
      RUNNER_ALLOW_DB_COMPANIONS: 'true',
      HEARTBEAT_INTERVAL_MS: '60000',
    });

    const turnExecutor: TurnExecutor = {
      async executeTurn() {
        return { status: 'completed', finalText: 'ok' };
      },
    };

    daemon = new RunnerDaemon({
      config,
      turnExecutor,
      autoPrepareWorktree: false,
      autoManageHarnesses: false,
      logger: silentLogger,
      detectCapabilities: async () => [],
      detectGpusImpl: async () => [],
      authVaultMirrorOptions: {},
      syncCliAuthStateImpl: skipCliAuthSync,
      checkCompanionsAuthStatusImpl: async () => [
        {
          id: companionUuid,
          configured: true,
          name: 'SpenceAI',
          binary: 'aip',
          available: true,
          authenticated: null,
          detail: 'unknown',
        },
      ],
    });

    const refreshSpy = vi.spyOn(daemon, 'refreshAppliedCompanionBundles');
    daemon.start();
    await server.waitForMessage('runner_hello');

    server.sendToLatest({
      type: 'sync_companions',
      companions: [
        {
          id: companionUuid,
          name: 'SpenceAI',
          binary: 'aip',
          installMethod: 'script',
          authCheckCommand: ['aip', 'status'],
          stateDirs: [],
        },
      ],
    });
    await vi.waitFor(() => {
      expect(daemon!.resolveCompanionVaultKeys('aip')).toContain(companionUuid);
    });

    // Turn without commandPrefix must NOT trigger refreshAppliedCompanionBundles
    server.sendToLatest(
      makeDispatchTurn({
        requestId: 'req-no-prefix',
        sessionId: 'sess-no-prefix',
        turnId: 'turn-no-prefix',
        harness: 'codex',
      }),
    );
    await server.waitForMessage('turn_result', (m) => m.requestId === 'req-no-prefix');
    expect(refreshSpy).not.toHaveBeenCalled();

    // Auth status returning authenticated: null must NOT trigger refreshAppliedCompanionBundles
    server.sendToLatest({
      type: 'cli_auth_status_request',
      requestId: 'req-status-null',
      harnesses: [],
    });
    await server.waitForMessage(
      'cli_auth_status_result',
      (m) => m.requestId === 'req-status-null',
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(refreshSpy).not.toHaveBeenCalled();

    await daemon.stop();
  }, 15_000);
});
