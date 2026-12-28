import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { RunnerTurnEvent, ServerToRunnerMessage } from '@agentmesh/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import webpush from 'web-push';
import WebSocket from 'ws';
import { buildApp } from '../app.js';
import { InMemoryCliAuthVaultStore } from '../auth-vault/cli-auth-vault-store.js';
import { loadConfig } from '../config.js';
import { InMemoryPushSubscriptionStore, WebPushService } from '../notifications/webpush.js';
import { OpenRouterBalancePoller } from '../routing/quota-health.js';
import { RunnerReleaseResolver } from './release-resolver.js';
import {
  resolveEffectiveRunnerLabels,
  resolveEffectiveRunnerScheduling,
  RunnerHub,
  RunnerUnavailableError,
} from './runner-hub.js';

interface ConnectedTestRunner {
  ws: WebSocket;
  received: ServerToRunnerMessage[];
  close: () => Promise<void>;
}

async function connectTestRunner(
  wsUrl: string,
  options: {
    secret?: string;
    runnerId: string;
    hostname?: string;
    platform?: string;
    arch?: string;
    version?: string;
    role?: 'pooled' | 'local';
    labels?: string[];
    priority?: number;
    dedicated?: boolean;
    capabilities?: Array<{ harness: 'agy' | 'copilot' | 'claude' | 'codex'; available: boolean }>;
    diskFreeMb?: number;
    selfUpdateSupported?: boolean;
    desktopLocked?: boolean;
    agentExecution?: boolean;
    maxConcurrentTurns?: number;
    lastUpdateResult?: {
      status: 'failed' | 'rolled_back';
      targetVersion?: string;
      message: string;
      timestamp: string;
    };
  },
): Promise<ConnectedTestRunner> {
  const ws = new WebSocket(wsUrl, {
    headers: options.secret ? { Authorization: `Bearer ${options.secret}` } : {},
  });
  const received: ServerToRunnerMessage[] = [];

  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', (err) => reject(err));
  });

  ws.on('message', (raw) => {
    const parsed = JSON.parse(raw.toString('utf8')) as ServerToRunnerMessage;
    received.push(parsed);
    if (parsed.type === 'dispatch_turn') {
      ws.send(
        JSON.stringify({
          type: 'turn_result',
          requestId: parsed.requestId,
          sessionId: parsed.sessionId,
          turnId: parsed.turnId,
          status: 'completed',
          finalText: `ok from ${options.runnerId}`,
          durationMs: 10,
        }),
      );
    } else if (parsed.type === 'request_ship_action') {
      ws.send(
        JSON.stringify({
          type: 'command_result',
          requestId: parsed.requestId,
          command: parsed.action,
          exitCode: 0,
          stdout: JSON.stringify({ runnerId: options.runnerId, action: parsed.action }),
          stderr: '',
          durationMs: 5,
        }),
      );
    } else if (parsed.type === 'request_diff') {
      ws.send(
        JSON.stringify({
          type: 'diff_result',
          requestId: parsed.requestId,
          sessionId: parsed.sessionId,
          patch: `diff from ${options.runnerId}`,
          files: [],
        }),
      );
    }
  });

  ws.send(
    JSON.stringify({
      type: 'runner_hello',
      runnerId: options.runnerId,
      hostname: options.hostname ?? options.runnerId,
      platform: options.platform ?? (options.role === 'local' ? 'win32' : 'linux'),
      ...(options.arch ? { arch: options.arch } : {}),
      version: options.version ?? '3.6.3',
      role: options.role ?? 'pooled',
      labels: options.labels ?? [],
      ...(options.priority !== undefined ? { priority: options.priority } : {}),
      ...(options.dedicated !== undefined ? { dedicated: options.dedicated } : {}),
      capabilities: options.capabilities ?? [
        { harness: 'claude', available: true },
        { harness: 'codex', available: true },
      ],
      activeTurnIds: [],
      ...(options.maxConcurrentTurns !== undefined
        ? { maxConcurrentTurns: options.maxConcurrentTurns }
        : {}),
      ...(options.selfUpdateSupported !== undefined
        ? { selfUpdateSupported: options.selfUpdateSupported }
        : {}),
      ...(options.desktopLocked !== undefined ? { desktopLocked: options.desktopLocked } : {}),
      ...(options.agentExecution !== undefined ? { agentExecution: options.agentExecution } : {}),
      ...(options.lastUpdateResult !== undefined
        ? { lastUpdateResult: options.lastUpdateResult }
        : {}),
      timestamp: new Date().toISOString(),
    }),
  );

  if (options.diskFreeMb !== undefined) {
    ws.send(
      JSON.stringify({
        type: 'runner_heartbeat',
        runnerId: options.runnerId,
        activeTurnIds: [],
        diskFreeMb: options.diskFreeMb,
        timestamp: new Date().toISOString(),
      }),
    );
  }

  return {
    ws,
    received,
    async close() {
      if (ws.readyState === WebSocket.CLOSED) return;
      await new Promise<void>((resolve) => {
        ws.once('close', () => resolve());
        ws.close();
      });
    },
  };
}

function makeDispatchInput(overrides: Record<string, unknown> = {}) {
  return {
    sessionId: 'sess-1',
    turnId: `turn-${Math.random().toString(36).slice(2, 8)}`,
    repoLocalPath: '/repos/acme__game',
    repoRemoteUrl: 'https://github.com/acme/game.git',
    worktreePath: '/workspaces/sessions/sess-1',
    branchName: 'agentmesh/sess-1',
    baseBranch: 'main',
    harness: 'claude' as const,
    accountId: 'claude-1',
    model: 'claude-sonnet-4-5',
    tier: 'high' as const,
    phase: 'implement' as const,
    mode: 'autopilot' as const,
    prompt: 'Build scene',
    attachmentPaths: [],
    homelabContextEnabled: false,
    homelabNamespaces: [],
    ...overrides,
  };
}

describe('RunnerHub label routing, accepting-work toggle, disk guard, and pairing tokens', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  async function startHubApp(envOverrides: Record<string, string> = {}) {
    const config = loadConfig({
      NODE_ENV: 'test',
      STATIC_API_KEY: 'web-admin-key',
      RUNNER_SHARED_SECRET: 'legacy-shared-secret',
      MASTER_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
      ...envOverrides,
    });
    const app = await buildApp({
      config,
      openRouterPoller: new OpenRouterBalancePoller({ fetchFn: async () => new Response('{}') }),
      startShipPoller: false,
      logger: false,
    });
    await app.listen({ host: '127.0.0.1', port: 0 });
    const addr = app.server.address() as AddressInfo;
    const wsUrl = `ws://127.0.0.1:${addr.port}/ws/runner`;
    cleanups.push(() => app.close());
    return { app, wsUrl, headers: { authorization: 'Bearer web-admin-key' } };
  }

  it('routes local and pooled runners immediately by all requiredLabels without acceptingWork gating', async () => {
    const { app, wsUrl, headers } = await startHubApp();

    const pooled = await connectTestRunner(wsUrl, {
      secret: 'legacy-shared-secret',
      runnerId: 'homelab-pooled-1',
      role: 'pooled',
      labels: ['linux', 'k8s'],
      diskFreeMb: 25_000,
    });
    const localWin = await connectTestRunner(wsUrl, {
      secret: 'legacy-shared-secret',
      runnerId: 'win-godot-1',
      hostname: 'WIN-GAMEDEV',
      role: 'local',
      labels: ['godot', 'windows'],
      diskFreeMb: 50_000,
    });
    cleanups.push(() => pooled.close(), () => localWin.close());

    await new Promise((r) => setTimeout(r, 40));

    const listRes = await app.inject({ method: 'GET', url: '/api/runners', headers });
    expect(listRes.statusCode).toBe(200);
    const runners = listRes.json().runners as Array<{
      runnerId: string;
      role: string;
      labels: string[];
    }>;
    expect(runners.find((r) => r.runnerId === 'homelab-pooled-1')).toMatchObject({
      role: 'pooled',
      labels: ['linux', 'k8s'],
    });
    expect(runners.find((r) => r.runnerId === 'win-godot-1')).toMatchObject({
      role: 'local',
      labels: ['godot', 'windows'],
    });

    // Missing label must hard-error with missing_labels (no silent fallback to pooled)
    await expect(
      app.ctx.runnerHub.dispatchTurn(
        makeDispatchInput({ requiredLabels: ['godot', 'unreal'] }),
      ),
    ).rejects.toMatchObject({
      name: 'RunnerUnavailableError',
      reason: 'missing_labels',
      message: expect.stringContaining('No online runner with labels [godot, unreal]'),
    });

    // Local runner matches labels -> dispatch succeeds immediately on win-godot-1
    const okResult = await app.ctx.runnerHub.dispatchTurn(
      makeDispatchInput({ requiredLabels: ['godot', 'windows'], useWorktrees: false }),
    );
    expect(okResult.finalText).toBe('ok from win-godot-1');
    expect(pooled.received.filter((m) => m.type === 'dispatch_turn')).toHaveLength(0);
    expect(localWin.received.filter((m) => m.type === 'dispatch_turn')).toHaveLength(1);
  });

  it('enforces disk guard: 2048 MB default for worktrees and 512 MB for direct checkouts', async () => {
    const { app, wsUrl } = await startHubApp({ RUNNER_MIN_FREE_DISK_MB: '2048' });

    const lowDiskRunner = await connectTestRunner(wsUrl, {
      secret: 'legacy-shared-secret',
      runnerId: 'low-disk-runner',
      role: 'pooled',
      labels: ['godot'],
      diskFreeMb: 800,
    });
    cleanups.push(() => lowDiskRunner.close());

    await new Promise((r) => setTimeout(r, 40));

    // Worktree checkout needs >= 2048 MB -> rejected
    await expect(
      app.ctx.runnerHub.dispatchTurn(
        makeDispatchInput({ requiredLabels: ['godot'], useWorktrees: true }),
      ),
    ).rejects.toMatchObject({
      name: 'RunnerUnavailableError',
      reason: 'insufficient_disk',
    });

    // Direct checkout only needs >= 512 MB -> 800 MB succeeds
    const directRes = await app.ctx.runnerHub.dispatchTurn(
      makeDispatchInput({ requiredLabels: ['godot'], useWorktrees: false }),
    );
    expect(directRes.finalText).toBe('ok from low-disk-runner');
  });

  it('accepts RUNNER_TOKENS alongside RUNNER_SHARED_SECRET and reports token identity in /api/runners', async () => {
    const { app, wsUrl, headers } = await startHubApp({
      RUNNER_TOKENS: 'win-desktop:token-alpha,bare-token-beta',
    });

    const namedRunner = await connectTestRunner(wsUrl, {
      secret: 'token-alpha',
      runnerId: 'runner-named',
      role: 'local',
      labels: ['godot'],
    });
    const sharedRunner = await connectTestRunner(wsUrl, {
      secret: 'legacy-shared-secret',
      runnerId: 'runner-shared',
      role: 'pooled',
    });
    cleanups.push(() => namedRunner.close(), () => sharedRunner.close());

    // Invalid token must be rejected (4401)
    const badWs = new WebSocket(wsUrl, {
      headers: { Authorization: 'Bearer wrong-token' },
    });
    const closeCode = await new Promise<number>((resolve) => {
      badWs.once('close', (code) => resolve(code));
    });
    expect(closeCode).toBe(4401);

    await new Promise((r) => setTimeout(r, 40));
    const res = await app.inject({ method: 'GET', url: '/api/runners', headers });
    const runners = res.json().runners as Array<{
      runnerId: string;
      authTokenId?: string | null;
    }>;
    expect(runners.find((r) => r.runnerId === 'runner-named')?.authTokenId).toBe('win-desktop');
    expect(runners.find((r) => r.runnerId === 'runner-shared')?.authTokenId).toBeNull();
    // Raw token must never leak in API response
    expect(JSON.stringify(runners)).not.toContain('token-alpha');
  });

  it('supports UI-managed DB runner tokens: create, list without leaking, authenticate WS, track usage, and revoke immediately', async () => {
    const { app, wsUrl, headers } = await startHubApp();

    // Auth required on /api/runner-tokens
    const unauthRes = await app.inject({ method: 'GET', url: '/api/runner-tokens' });
    expect(unauthRes.statusCode).toBe(401);

    // Create token for Windows machine
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/runner-tokens',
      headers,
      payload: { name: 'win-godot-pc' },
    });
    expect(createRes.statusCode).toBe(201);
    const created = createRes.json() as {
      runnerToken: {
        id: string;
        name: string;
        tokenPrefix: string;
        lastUsedAt: string | null;
        lastRunnerId: string | null;
      };
      token: string;
    };
    expect(created.token.startsWith('amr_')).toBe(true);
    expect(created.runnerToken.name).toBe('win-godot-pc');
    expect(created.runnerToken.lastUsedAt).toBeNull();

    // Duplicate name returns 409
    const dupRes = await app.inject({
      method: 'POST',
      url: '/api/runner-tokens',
      headers,
      payload: { name: 'win-godot-pc' },
    });
    expect(dupRes.statusCode).toBe(409);

    // List tokens never leaks plaintext token or hash
    const listBefore = await app.inject({
      method: 'GET',
      url: '/api/runner-tokens',
      headers,
    });
    expect(listBefore.statusCode).toBe(200);
    expect(JSON.stringify(listBefore.json())).not.toContain(created.token);

    // Connect runner using the UI-created token
    const localRunner = await connectTestRunner(wsUrl, {
      secret: created.token,
      runnerId: 'win-godot-1',
      role: 'local',
      labels: ['godot', 'windows'],
    });
    cleanups.push(() => localRunner.close());

    await new Promise((r) => setTimeout(r, 40));

    const runnersRes = await app.inject({ method: 'GET', url: '/api/runners', headers });
    expect(runnersRes.json().runners).toHaveLength(1);
    expect(runnersRes.json().runners[0]).toMatchObject({
      runnerId: 'win-godot-1',
      authTokenId: 'win-godot-pc',
    });

    const listAfterConnect = await app.inject({
      method: 'GET',
      url: '/api/runner-tokens',
      headers,
    });
    const usedToken = listAfterConnect.json().runnerTokens[0] as {
      lastUsedAt: string | null;
      lastRunnerId: string | null;
    };
    expect(usedToken.lastRunnerId).toBe('win-godot-1');
    expect(usedToken.lastUsedAt).toBeTruthy();

    // Revoke token -> immediately disconnects live runner and blocks reconnect
    const closedPromise = new Promise<number>((resolve) => {
      localRunner.ws.once('close', (code) => resolve(code));
    });
    const delRes = await app.inject({
      method: 'DELETE',
      url: `/api/runner-tokens/${created.runnerToken.id}`,
      headers,
    });
    expect(delRes.statusCode).toBe(204);
    expect(await closedPromise).toBe(4401);
    expect(app.ctx.runnerHub.listRunners()).toHaveLength(0);

    // Reconnecting with revoked token fails with 4401
    const retryWs = new WebSocket(wsUrl, {
      headers: { Authorization: `Bearer ${created.token}` },
    });
    const retryCloseCode = await new Promise<number>((resolve) => {
      retryWs.once('close', (code) => resolve(code));
    });
    expect(retryCloseCode).toBe(4401);
  });

  it('resolves and live-updates server-editable runner token label overrides', async () => {
    expect(resolveEffectiveRunnerLabels(['godot', 'windows'], null)).toEqual({
      labels: ['godot', 'windows'],
      labelSource: 'runner',
    });
    expect(
      resolveEffectiveRunnerLabels(['godot', 'windows'], ['computer-use', 'windows']),
    ).toEqual({
      labels: ['computer-use', 'windows'],
      labelSource: 'token',
    });
    expect(resolveEffectiveRunnerLabels(['godot'], [])).toEqual({
      labels: [],
      labelSource: 'token',
    });

    const { app, wsUrl, headers } = await startHubApp();

    // Create token with an initial server-side label override
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/runner-tokens',
      headers,
      payload: { name: 'win-cu-pc', labels: ['computer-use', 'windows'] },
    });
    expect(createRes.statusCode).toBe(201);
    const created = createRes.json() as {
      runnerToken: { id: string; labels: string[] | null };
      token: string;
    };
    expect(created.runnerToken.labels).toEqual(['computer-use', 'windows']);

    // Runner connects reporting only ['godot'] in its .env -> token override wins
    const cuRunner = await connectTestRunner(wsUrl, {
      secret: created.token,
      runnerId: 'win-cu-1',
      role: 'local',
      labels: ['godot'],
    });
    cleanups.push(() => cuRunner.close());
    await new Promise((r) => setTimeout(r, 40));

    const initialList = await app.inject({ method: 'GET', url: '/api/runners', headers });
    expect(initialList.json().runners[0]).toMatchObject({
      runnerId: 'win-cu-1',
      labels: ['computer-use', 'windows'],
      reportedLabels: ['godot'],
      labelSource: 'token',
    });

    // Computer use dispatch routes immediately to win-cu-1
    const cuResult = await app.ctx.runnerHub.dispatchTurn(
      makeDispatchInput({ requiredLabels: ['computer-use'], computerUse: true }),
    );
    expect(cuResult.finalText).toBe('ok from win-cu-1');
    expect(cuRunner.received.find((m) => m.type === 'dispatch_turn')).toMatchObject({
      computerUse: true,
    });

    // Clear override via PATCH -> reverts immediately to runner's reported labels ['godot']
    const patchNullRes = await app.inject({
      method: 'PATCH',
      url: `/api/runner-tokens/${created.runnerToken.id}`,
      headers,
      payload: { labels: null },
    });
    expect(patchNullRes.statusCode).toBe(200);
    expect(patchNullRes.json().runnerToken.labels).toBeNull();

    const afterNullList = await app.inject({ method: 'GET', url: '/api/runners', headers });
    expect(afterNullList.json().runners[0]).toMatchObject({
      labels: ['godot'],
      labelSource: 'runner',
    });

    // Update override again -> immediately re-enables ['computer-use'] without runner restart
    const patchSetRes = await app.inject({
      method: 'PATCH',
      url: `/api/runner-tokens/${created.runnerToken.id}`,
      headers,
      payload: { labels: ['computer-use'] },
    });
    expect(patchSetRes.statusCode).toBe(200);
    expect(app.ctx.runnerHub.listRunners()[0]).toMatchObject({
      labels: ['computer-use'],
      labelSource: 'token',
    });

    // Unknown token -> 404, invalid label -> error
    const missingPatch = await app.inject({
      method: 'PATCH',
      url: '/api/runner-tokens/rtok_missing',
      headers,
      payload: { labels: ['computer-use'] },
    });
    expect(missingPatch.statusCode).toBe(404);

    const invalidPatch = await app.inject({
      method: 'PATCH',
      url: `/api/runner-tokens/${created.runnerToken.id}`,
      headers,
      payload: { labels: ['invalid label with spaces'] },
    });
    expect(invalidPatch.statusCode).toBeGreaterThanOrEqual(400);
  });

  it('supports remote runner updates, sync_runner_state, rollback detection, and desktop lock push alerts', async () => {
    const sha = 'f'.repeat(64);
    const releaseResolver = new RunnerReleaseResolver({
      repo: 'ckchessmaster/agent-mesh',
      fetchImpl: async (input) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.endsWith('.sha256')) {
          return new Response(`${sha}  agentmesh-runner-win32-x64.exe`, { status: 200 });
        }
        return new Response(
          JSON.stringify({
            tag_name: 'v3.6.4',
            published_at: '2026-04-10T12:00:00Z',
            assets: [
              {
                name: 'agentmesh-runner-win32-x64.exe',
                browser_download_url:
                  'https://github.com/ckchessmaster/agent-mesh/releases/download/v3.6.4/agentmesh-runner-win32-x64.exe',
              },
              {
                name: 'agentmesh-runner-win32-x64.exe.sha256',
                browser_download_url:
                  'https://github.com/ckchessmaster/agent-mesh/releases/download/v3.6.4/agentmesh-runner-win32-x64.exe.sha256',
              },
            ],
          }),
          { status: 200 },
        );
      },
    });

    const pushStore = new InMemoryPushSubscriptionStore();
    await pushStore.upsert({
      endpoint: 'https://push.example.com/sub-1',
      p256dh: 'key',
      auth: 'auth',
    });
    const sendFn = vi.fn(async () => ({ statusCode: 201, body: '', headers: {} }));
    const vapid = webpush.generateVAPIDKeys();
    const webPushService = new WebPushService({
      vapidPublicKey: vapid.publicKey,
      vapidPrivateKey: vapid.privateKey,
      store: pushStore,
      sendFn: sendFn as unknown as typeof webpush.sendNotification,
    });

    const config = loadConfig({
      NODE_ENV: 'test',
      STATIC_API_KEY: 'web-admin-key',
      RUNNER_SHARED_SECRET: 'legacy-shared-secret',
      MASTER_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
    });
    const app = await buildApp({
      config,
      runnerReleaseResolver: releaseResolver,
      webPushService,
      openRouterPoller: new OpenRouterBalancePoller({ fetchFn: async () => new Response('{}') }),
      startShipPoller: false,
      logger: false,
    });
    await app.listen({ host: '127.0.0.1', port: 0 });
    const addr = app.server.address() as AddressInfo;
    const wsUrl = `ws://127.0.0.1:${addr.port}/ws/runner`;
    const headers = { authorization: 'Bearer web-admin-key' };
    cleanups.push(() => app.close());

    // GET /api/runners/latest-release resolves release info
    const releaseRes = await app.inject({
      method: 'GET',
      url: '/api/runners/latest-release',
      headers,
    });
    expect(releaseRes.statusCode).toBe(200);
    expect(releaseRes.json().release.version).toBe('3.6.4');

    // Non-standalone runner cannot be updated
    const pooled = await connectTestRunner(wsUrl, {
      secret: 'legacy-shared-secret',
      runnerId: 'pooled-1',
      role: 'pooled',
      selfUpdateSupported: false,
    });
    cleanups.push(() => pooled.close());
    await new Promise((r) => setTimeout(r, 30));

    const unsupportedRes = await app.inject({
      method: 'POST',
      url: '/api/runners/pooled-1/update',
      headers,
      payload: {},
    });
    expect(unsupportedRes.statusCode).toBe(400);
    expect(unsupportedRes.json().error).toBe('update_not_supported');

    // Standalone Windows runner connects & enables accepting work
    const localWin = await connectTestRunner(wsUrl, {
      secret: 'legacy-shared-secret',
      runnerId: 'win-standalone',
      hostname: 'WIN-PC',
      role: 'local',
      platform: 'win32',
      arch: 'x64',
      version: '3.6.3',
      labels: ['computer-use'],
      selfUpdateSupported: true,
      desktopLocked: false,
    });
    await new Promise((r) => setTimeout(r, 30));

    // Desktop lock alert triggers Web Push (and is rate-limited)
    localWin.ws.send(
      JSON.stringify({
        type: 'desktop_lock_alert',
        runnerId: 'win-standalone',
        sessionId: 'sess_lock',
        turnId: 'turn_lock',
        timestamp: new Date().toISOString(),
      }),
    );
    localWin.ws.send(
      JSON.stringify({
        type: 'desktop_lock_alert',
        runnerId: 'win-standalone',
        sessionId: 'sess_lock',
        turnId: 'turn_lock_2',
        timestamp: new Date().toISOString(),
      }),
    );
    await new Promise((r) => setTimeout(r, 40));
    expect(sendFn).toHaveBeenCalledTimes(1);
    expect(
      app.ctx.runnerHub.listRunners().find((r) => r.runnerId === 'win-standalone')?.desktopLocked,
    ).toBe(true);

    // Trigger remote update -> marks runner draining internally and emits update_runner
    const updateRes = await app.inject({
      method: 'POST',
      url: '/api/runners/win-standalone/update',
      headers,
      payload: {},
    });
    expect(updateRes.statusCode).toBe(200);
    expect(updateRes.json().targetVersion).toBe('3.6.4');
    expect(updateRes.json().runner.updateStatus.state).toBe('downloading');

    await new Promise((r) => setTimeout(r, 30));
    const updateMsg = localWin.received.find((m) => m.type === 'update_runner');
    expect(updateMsg).toMatchObject({
      type: 'update_runner',
      targetVersion: '3.6.4',
      sha256: sha,
    });

    // Duplicate update while in progress returns 409
    const dupRes = await app.inject({
      method: 'POST',
      url: '/api/runners/win-standalone/update',
      headers,
      payload: {},
    });
    expect(dupRes.statusCode).toBe(409);

    // Status progression from runner
    localWin.ws.send(
      JSON.stringify({
        type: 'runner_update_status',
        runnerId: 'win-standalone',
        state: 'draining',
        targetVersion: '3.6.4',
        timestamp: new Date().toISOString(),
      }),
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(app.ctx.runnerHub.listRunners().find((r) => r.runnerId === 'win-standalone')?.updateStatus?.state).toBe(
      'draining',
    );

    // Simulate disconnect and reconnect on new version -> clears updateStatus and draining state
    await localWin.close();
    const updatedWin = await connectTestRunner(wsUrl, {
      secret: 'legacy-shared-secret',
      runnerId: 'win-standalone',
      hostname: 'WIN-PC',
      role: 'local',
      platform: 'win32',
      arch: 'x64',
      version: '3.6.4',
      labels: ['computer-use'],
      selfUpdateSupported: true,
      desktopLocked: false,
    });
    cleanups.push(() => updatedWin.close());
    await new Promise((r) => setTimeout(r, 40));

    const reconnected = app.ctx.runnerHub
      .listRunners()
      .find((r) => r.runnerId === 'win-standalone');
    expect(reconnected?.version).toBe('3.6.4');
    expect(reconnected?.updateStatus).toBeNull();
  });

  it('surfaces lastUpdateResult on reconnect even when the pending-update entry has expired', async () => {
    const sha = 'f'.repeat(64);
    const releaseResolver = new RunnerReleaseResolver({
      repo: 'ckchessmaster/agent-mesh',
      fetchImpl: async (input) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.endsWith('.sha256')) {
          return new Response(`${sha}  agentmesh-runner-win32-x64.exe`, { status: 200 });
        }
        return new Response(
          JSON.stringify({
            tag_name: 'v3.6.4',
            published_at: '2026-04-10T12:00:00Z',
            assets: [
              {
                name: 'agentmesh-runner-win32-x64.exe',
                browser_download_url:
                  'https://github.com/ckchessmaster/agent-mesh/releases/download/v3.6.4/agentmesh-runner-win32-x64.exe',
              },
              {
                name: 'agentmesh-runner-win32-x64.exe.sha256',
                browser_download_url:
                  'https://github.com/ckchessmaster/agent-mesh/releases/download/v3.6.4/agentmesh-runner-win32-x64.exe.sha256',
              },
            ],
          }),
          { status: 200 },
        );
      },
    });

    const config = loadConfig({
      NODE_ENV: 'test',
      STATIC_API_KEY: 'web-admin-key',
      RUNNER_SHARED_SECRET: 'legacy-shared-secret',
      MASTER_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
    });
    const app = await buildApp({
      config,
      runnerReleaseResolver: releaseResolver,
      openRouterPoller: new OpenRouterBalancePoller({ fetchFn: async () => new Response('{}') }),
      startShipPoller: false,
      logger: false,
    });
    await app.listen({ host: '127.0.0.1', port: 0 });
    const addr = app.server.address() as AddressInfo;
    const wsUrl = `ws://127.0.0.1:${addr.port}/ws/runner`;
    const headers = { authorization: 'Bearer web-admin-key' };
    cleanups.push(() => app.close());

    const runner = await connectTestRunner(wsUrl, {
      secret: 'legacy-shared-secret',
      runnerId: 'expired-win',
      hostname: 'WIN-PC',
      role: 'local',
      platform: 'win32',
      arch: 'x64',
      version: '3.6.3',
      selfUpdateSupported: true,
    });
    await new Promise((r) => setTimeout(r, 30));

    const updateRes = await app.inject({
      method: 'POST',
      url: '/api/runners/expired-win/update',
      headers,
      payload: {},
    });
    expect(updateRes.statusCode).toBe(200);

    // Disconnect, then advance the clock past the pending-update TTL (5 min default).
    await runner.close();
    const realNow = Date.now();
    vi.setSystemTime(new Date(realNow + 6 * 60 * 1000));

    // Reconnect on the old version with a persisted rollback report. The expired
    // pending-update entry must not swallow it.
    const reconnected = await connectTestRunner(wsUrl, {
      secret: 'legacy-shared-secret',
      runnerId: 'expired-win',
      hostname: 'WIN-PC',
      role: 'local',
      platform: 'win32',
      arch: 'x64',
      version: '3.6.3',
      selfUpdateSupported: true,
      lastUpdateResult: {
        status: 'rolled_back',
        targetVersion: '3.6.4',
        message: 'New runner exited early',
        timestamp: '2026-04-10T12:05:00Z',
      },
    });
    cleanups.push(() => reconnected.close());
    await new Promise((r) => setTimeout(r, 40));

    const listed = app.ctx.runnerHub.listRunners().find((r) => r.runnerId === 'expired-win');
    expect(listed?.updateStatus).toMatchObject({
      state: 'failed',
      targetVersion: '3.6.4',
      message: 'Rolled back: New runner exited early',
    });

    vi.setSystemTime(realNow);
  });

  it('resolves effective runner scheduling: role defaults, reported values, and token overrides win', () => {
    expect(resolveEffectiveRunnerScheduling('pooled', {}, {})).toEqual({
      priority: 100,
      dedicated: false,
      agentExecution: true,
      gpuInference: false,
      prioritySource: 'runner',
      dedicatedSource: 'runner',
      agentExecutionSource: 'runner',
      gpuInferenceSource: 'runner',
    });
    expect(resolveEffectiveRunnerScheduling('local', {}, {})).toEqual({
      priority: 10,
      dedicated: false,
      agentExecution: true,
      gpuInference: false,
      prioritySource: 'runner',
      dedicatedSource: 'runner',
      agentExecutionSource: 'runner',
      gpuInferenceSource: 'runner',
    });
    expect(
      resolveEffectiveRunnerScheduling('pooled', { priority: 500, dedicated: true }, {}),
    ).toEqual({
      priority: 500,
      dedicated: true,
      agentExecution: true,
      gpuInference: false,
      prioritySource: 'runner',
      dedicatedSource: 'runner',
      agentExecutionSource: 'runner',
      gpuInferenceSource: 'runner',
    });
    expect(
      resolveEffectiveRunnerScheduling('pooled', { priority: 500 }, { priority: 900, dedicated: null }),
    ).toEqual({
      priority: 900,
      dedicated: false,
      agentExecution: true,
      gpuInference: false,
      prioritySource: 'token',
      dedicatedSource: 'runner',
      agentExecutionSource: 'runner',
      gpuInferenceSource: 'runner',
    });
    expect(
      resolveEffectiveRunnerScheduling('local', { dedicated: true }, { dedicated: false, gpuInference: true }),
    ).toEqual({
      priority: 10,
      dedicated: false,
      agentExecution: true,
      gpuInference: true,
      prioritySource: 'runner',
      dedicatedSource: 'token',
      agentExecutionSource: 'runner',
      gpuInferenceSource: 'token',
    });
    expect(
      resolveEffectiveRunnerScheduling(
        'local',
        { gpus: [{ vendor: 'nvidia', name: 'RTX 3060 Ti', vramMb: 8192 }] },
        {},
      ).gpuInference,
    ).toBe(true);
    // Out-of-range reported values clamp; null token overrides fall back to reported.
    expect(resolveEffectiveRunnerScheduling('pooled', { priority: 5000 }, {}).priority).toBe(1000);
    expect(resolveEffectiveRunnerScheduling('pooled', {}, { priority: -5 }).priority).toBe(0);
    expect(
      resolveEffectiveRunnerScheduling('pooled', { priority: 400 }, { priority: null }).priority,
    ).toBe(400);
  });

  it('prefers higher-priority runners, skips dedicated runners for untagged dispatches, and errors when all online runners are dedicated', async () => {
    const { app, wsUrl, headers } = await startHubApp();

    const lowPrio = await connectTestRunner(wsUrl, {
      secret: 'legacy-shared-secret',
      runnerId: 'pooled-low',
      role: 'pooled',
      priority: 10,
    });
    const highPrio = await connectTestRunner(wsUrl, {
      secret: 'legacy-shared-secret',
      runnerId: 'pooled-high',
      role: 'pooled',
      priority: 900,
    });
    const dedicated = await connectTestRunner(wsUrl, {
      secret: 'legacy-shared-secret',
      runnerId: 'chris-desktop',
      role: 'local',
      labels: ['godot', 'windows'],
      priority: 1000,
      dedicated: true,
    });
    cleanups.push(() => lowPrio.close(), () => highPrio.close(), () => dedicated.close());
    await new Promise((r) => setTimeout(r, 40));

    const listRes = await app.inject({ method: 'GET', url: '/api/runners', headers });
    expect(listRes.statusCode).toBe(200);
    const listed = listRes.json().runners as Array<{
      runnerId: string;
      priority: number;
      dedicated: boolean;
      prioritySource?: string;
      dedicatedSource?: string;
    }>;
    expect(listed.find((r) => r.runnerId === 'pooled-low')).toMatchObject({
      priority: 10,
      dedicated: false,
    });
    expect(listed.find((r) => r.runnerId === 'pooled-high')).toMatchObject({
      priority: 900,
      dedicated: false,
    });
    expect(listed.find((r) => r.runnerId === 'chris-desktop')).toMatchObject({
      priority: 1000,
      dedicated: true,
      prioritySource: 'runner',
      dedicatedSource: 'runner',
    });

    // The dedicated runner has the highest priority but must never win an untagged dispatch.
    const untagged = await app.ctx.runnerHub.dispatchTurn(makeDispatchInput({ useWorktrees: false }));
    expect(untagged.finalText).toBe('ok from pooled-high');
    expect(dedicated.received.filter((m) => m.type === 'dispatch_turn')).toHaveLength(0);
    expect(lowPrio.received.filter((m) => m.type === 'dispatch_turn')).toHaveLength(0);

    // A dispatch requiring the dedicated runner's labels routes to it.
    const tagged = await app.ctx.runnerHub.dispatchTurn(
      makeDispatchInput({ requiredLabels: ['godot', 'windows'], useWorktrees: false }),
    );
    expect(tagged.finalText).toBe('ok from chris-desktop');
  });

  it('surfaces a clear error when every online runner is dedicated and the dispatch has no labels', async () => {
    const { app, wsUrl } = await startHubApp();

    const dedicated = await connectTestRunner(wsUrl, {
      secret: 'legacy-shared-secret',
      runnerId: 'only-dedicated',
      role: 'local',
      labels: ['godot'],
      dedicated: true,
    });
    cleanups.push(() => dedicated.close());
    await new Promise((r) => setTimeout(r, 40));

    await expect(app.ctx.runnerHub.dispatchTurn(makeDispatchInput({ useWorktrees: false }))).rejects.toMatchObject(
      {
        name: 'RunnerUnavailableError',
        reason: 'missing_labels',
        message: expect.stringContaining('dedicated (label-only)'),
      },
    );

    // With the matching label the dedicated runner becomes eligible again.
    const tagged = await app.ctx.runnerHub.dispatchTurn(
      makeDispatchInput({ requiredLabels: ['godot'], useWorktrees: false }),
    );
    expect(tagged.finalText).toBe('ok from only-dedicated');
  });

  it('remembers the last runner per session for benchmark capture affinity', async () => {
    const { app, wsUrl } = await startHubApp();

    const first = await connectTestRunner(wsUrl, {
      secret: 'legacy-shared-secret',
      runnerId: 'affinity-runner-1',
      labels: ['bench-affinity'],
      diskFreeMb: 50_000,
    });
    const second = await connectTestRunner(wsUrl, {
      secret: 'legacy-shared-secret',
      runnerId: 'affinity-runner-2',
      labels: ['godot', 'windows'],
      diskFreeMb: 50_000,
    });
    cleanups.push(() => first.close(), () => second.close());
    await new Promise((r) => setTimeout(r, 40));

    expect(app.ctx.runnerHub.getLastRunnerForSession?.('sess-affinity-1')).toBeUndefined();

    await app.ctx.runnerHub.dispatchTurn(
      makeDispatchInput({
        sessionId: 'sess-affinity-1',
        requiredLabels: ['bench-affinity'],
        useWorktrees: false,
      }),
    );
    expect(app.ctx.runnerHub.getLastRunnerForSession?.('sess-affinity-1')).toBe(
      'affinity-runner-1',
    );

    // A later turn for the same session updates the affinity to the runner
    // that executed it most recently.
    await app.ctx.runnerHub.dispatchTurn(
      makeDispatchInput({
        sessionId: 'sess-affinity-1',
        requiredLabels: ['godot', 'windows'],
        useWorktrees: false,
      }),
    );
    expect(app.ctx.runnerHub.getLastRunnerForSession?.('sess-affinity-1')).toBe(
      'affinity-runner-2',
    );
  });

  it('pins requestDiff and requestShipAction to the session runner and fails push if that runner is offline', async () => {
    const { app, wsUrl } = await startHubApp();

    const turnRunner = await connectTestRunner(wsUrl, {
      secret: 'legacy-shared-secret',
      runnerId: 'win-turn-runner',
      priority: 10,
      diskFreeMb: 50_000,
    });
    const higherPriorityRunner = await connectTestRunner(wsUrl, {
      secret: 'legacy-shared-secret',
      runnerId: 'linux-high-prio',
      priority: 500,
      diskFreeMb: 50_000,
    });
    cleanups.push(() => turnRunner.close(), () => higherPriorityRunner.close());
    await new Promise((r) => setTimeout(r, 40));

    // Force the turn onto win-turn-runner using a label only it has, or disconnect high-prio first
    await higherPriorityRunner.close();
    await new Promise((r) => setTimeout(r, 20));

    await app.ctx.runnerHub.dispatchTurn(
      makeDispatchInput({
        sessionId: 'sess-ship-pin',
        useWorktrees: false,
      }),
    );
    expect(app.ctx.runnerHub.getLastRunnerForSession?.('sess-ship-pin')).toBe('win-turn-runner');

    // Reconnect the higher-priority runner
    const highPrioAgain = await connectTestRunner(wsUrl, {
      secret: 'legacy-shared-secret',
      runnerId: 'linux-high-prio',
      priority: 500,
      diskFreeMb: 50_000,
    });
    cleanups.push(() => highPrioAgain.close());
    await new Promise((r) => setTimeout(r, 40));

    // Diff and Ship push must still go to win-turn-runner, NOT linux-high-prio
    const diffRes = await app.ctx.runnerHub.requestDiff({
      sessionId: 'sess-ship-pin',
      worktreePath: '/workspaces/sessions/sess-ship-pin',
      baseBranch: 'main',
    });
    expect(diffRes.patch).toBe('diff from win-turn-runner');

    const pushRes = await app.ctx.runnerHub.requestShipAction({
      shipRunId: 'ship-1',
      sessionId: 'sess-ship-pin',
      worktreePath: '/workspaces/sessions/sess-ship-pin',
      repoRemoteUrl: 'https://github.com/acme/game.git',
      branchName: 'agentmesh/sess-ship-pin',
      baseBranch: 'main',
      action: 'push',
    });
    expect(JSON.parse(pushRes.stdout)).toMatchObject({ runnerId: 'win-turn-runner', action: 'push' });

    // If win-turn-runner disconnects, push must fail clearly rather than pushing an empty branch from linux-high-prio
    await turnRunner.close();
    await new Promise((r) => setTimeout(r, 40));

    await expect(
      app.ctx.runnerHub.requestShipAction({
        shipRunId: 'ship-2',
        sessionId: 'sess-ship-pin',
        worktreePath: '/workspaces/sessions/sess-ship-pin',
        repoRemoteUrl: 'https://github.com/acme/game.git',
        branchName: 'agentmesh/sess-ship-pin',
        baseBranch: 'main',
        action: 'push',
      }),
    ).rejects.toMatchObject({
      name: 'RunnerUnavailableError',
      message: expect.stringContaining('win-turn-runner'),
    });
  });

  it('applies token priority/dedicated overrides live and reverts to runner-reported values when cleared', async () => {
    const { app, wsUrl, headers } = await startHubApp();

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/runner-tokens',
      headers,
      payload: { name: 'desktop-sched', priority: 950, dedicated: true },
    });
    expect(createRes.statusCode).toBe(201);
    const created = createRes.json() as {
      runnerToken: { id: string; priority: number | null; dedicated: boolean | null };
      token: string;
    };
    expect(created.runnerToken.priority).toBe(950);
    expect(created.runnerToken.dedicated).toBe(true);

    // Runner reports a low priority in its .env; the token override must win.
    const runner = await connectTestRunner(wsUrl, {
      secret: created.token,
      runnerId: 'win-desktop-1',
      role: 'local',
      labels: ['windows'],
      priority: 20,
    });
    cleanups.push(() => runner.close());
    await new Promise((r) => setTimeout(r, 40));

    const listRes = await app.inject({ method: 'GET', url: '/api/runners', headers });
    expect(listRes.json().runners[0]).toMatchObject({
      runnerId: 'win-desktop-1',
      priority: 950,
      dedicated: true,
      reportedPriority: 20,
      prioritySource: 'token',
      dedicatedSource: 'token',
    });

    // While the dedicated override is active, untagged dispatches cannot use this runner.
    await expect(
      app.ctx.runnerHub.dispatchTurn(makeDispatchInput({ useWorktrees: false })),
    ).rejects.toMatchObject({
      name: 'RunnerUnavailableError',
      reason: 'missing_labels',
    });

    // Clear only the priority override -> falls back to the runner-reported 20; dedicated stays overridden.
    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/api/runner-tokens/${created.runnerToken.id}`,
      headers,
      payload: { priority: null },
    });
    expect(patchRes.statusCode).toBe(200);
    expect(patchRes.json().runnerToken.priority).toBeNull();
    expect(patchRes.json().runnerToken.dedicated).toBe(true);

    const afterPatch = app.ctx.runnerHub.listRunners().find((r) => r.runnerId === 'win-desktop-1');
    expect(afterPatch).toMatchObject({
      priority: 20,
      prioritySource: 'runner',
      dedicated: true,
      dedicatedSource: 'token',
    });

    // Clearing dedicated too -> runner .env values fully in control again.
    const patchDedicatedRes = await app.inject({
      method: 'PATCH',
      url: `/api/runner-tokens/${created.runnerToken.id}`,
      headers,
      payload: { dedicated: null },
    });
    expect(patchDedicatedRes.statusCode).toBe(200);
    const afterBoth = app.ctx.runnerHub.listRunners().find((r) => r.runnerId === 'win-desktop-1');
    expect(afterBoth).toMatchObject({
      priority: 20,
      prioritySource: 'runner',
      dedicated: false,
      dedicatedSource: 'runner',
    });
  });

  it('handles Strata control/config REST & WS RPCs, resets provider cooldown + broadcasts forceProbe, and enforces idle auto-stop', async () => {
    const { app, wsUrl, headers } = await startHubApp();

    // Seed a custom provider pointing at CHRIS-DESKTOP's Strata LAN endpoint in cooldown
    const provider = await app.ctx.providerStore.create({
      id: 'strata-qwen4',
      name: 'Strata Qwen4',
      kind: 'custom',
      harnessType: 'codex',
      modelId: 'qwen4-35b-a3b',
      baseUrl: 'http://192.168.20.159:8080/v1',
      scheduleJson: [],
      quotaConfigJson: {},
      enabled: true,
    });
    await app.ctx.providerStore.updateHealth(provider.id, {
      healthState: 'cooldown',
      cooldownUntil: new Date(Date.now() + 60_000).toISOString(),
      lastError: 'ECONNREFUSED',
    });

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
      autoStartEnabled: false,
      idleStopMinutes: 0,
      warnings: [],
      lastError: null,
      checkedAt: new Date().toISOString(),
    };

    const pooled = await connectTestRunner(wsUrl, {
      secret: 'legacy-shared-secret',
      runnerId: 'pooled-k8s-1',
      role: 'pooled',
    });
    cleanups.push(() => pooled.close());

    const local = await connectTestRunner(wsUrl, {
      secret: 'legacy-shared-secret',
      runnerId: 'chris-desktop',
      hostname: 'CHRIS-DESKTOP',
      role: 'local',
      platform: 'win32',
    });
    cleanups.push(() => local.close());

    let currentStrata = { ...baseStrata };
    local.ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8')) as ServerToRunnerMessage;
      if (msg.type === 'strata_control') {
        if (msg.action === 'start') {
          currentStrata = {
            ...currentStrata,
            state: 'running',
            bindStatus: 'lan',
            bindOk: true,
            healthOk: true,
            modelsOk: true,
            listenAddresses: ['0.0.0.0:8080'],
          };
        } else if (msg.action === 'stop') {
          currentStrata = {
            ...currentStrata,
            state: 'stopped',
            bindStatus: 'not_listening',
            bindOk: false,
            healthOk: false,
            modelsOk: false,
            listenAddresses: [],
          };
        } else if (msg.action === 'unload') {
          currentStrata = {
            ...currentStrata,
            state: 'unloaded',
            bindStatus: 'lan',
            bindOk: true,
            healthOk: false,
            modelsOk: false,
          };
        }
        local.ws.send(
          JSON.stringify({
            type: 'strata_control_result',
            requestId: msg.requestId,
            runnerId: 'chris-desktop',
            action: msg.action,
            ok: true,
            strata: currentStrata,
            durationMs: 25,
          }),
        );
      } else if (msg.type === 'strata_config_update') {
        currentStrata = {
          ...currentStrata,
          autoStartEnabled: msg.autoStartEnabled ?? currentStrata.autoStartEnabled,
          idleStopMinutes: msg.idleStopMinutes ?? currentStrata.idleStopMinutes,
          preset: msg.preset ?? currentStrata.preset,
          configuredModel:
            msg.model === undefined ? currentStrata.configuredModel : msg.model,
          configuredContextTokens:
            msg.contextTokens === undefined
              ? currentStrata.configuredContextTokens
              : msg.contextTokens,
        };
        local.ws.send(
          JSON.stringify({
            type: 'strata_control_result',
            requestId: msg.requestId,
            runnerId: 'chris-desktop',
            action: 'config_update',
            ok: true,
            strata: currentStrata,
            durationMs: 5,
          }),
        );
      }
    });

    // Push initial strata_status
    local.ws.send(
      JSON.stringify({
        type: 'strata_status',
        runnerId: 'chris-desktop',
        strata: currentStrata,
        timestamp: new Date().toISOString(),
      }),
    );
    await new Promise((r) => setTimeout(r, 40));

    expect(
      app.ctx.runnerHub.findStrataRunnerForBaseUrl('http://192.168.20.159:8080/v1')?.runnerId,
    ).toBe('chris-desktop');

    // listStrataInstances() only includes runners with Strata installed
    const listedInstances = app.ctx.runnerHub.listStrataInstances();
    expect(listedInstances.map((i) => i.runnerId)).toEqual(['chris-desktop']);

    // Update Strata config via REST (including model & contextTokens overrides)
    const cfgRes = await app.inject({
      method: 'PUT',
      url: '/api/runners/chris-desktop/strata/config',
      headers,
      payload: {
        autoStartEnabled: true,
        idleStopMinutes: 15,
        model: 'qwen4-35b-a3b-gsq-rco-iq2_s',
        contextTokens: 131072,
      },
    });
    expect(cfgRes.statusCode).toBe(200);
    expect(cfgRes.json().strata).toMatchObject({
      autoStartEnabled: true,
      idleStopMinutes: 15,
      configuredModel: 'qwen4-35b-a3b-gsq-rco-iq2_s',
      configuredContextTokens: 131072,
    });

    // Clear previously received probe syncs on pooled runner
    pooled.received.length = 0;

    // Start Strata via REST -> clears provider cooldown and broadcasts forceProbe: true to all runners
    const startRes = await app.inject({
      method: 'POST',
      url: '/api/runners/chris-desktop/strata/control',
      headers,
      payload: { action: 'start' },
    });
    expect(startRes.statusCode).toBe(200);
    expect(startRes.json()).toMatchObject({
      ok: true,
      strata: { state: 'running', bindOk: true },
    });

    await new Promise((r) => setTimeout(r, 50));
    const refreshedProvider = await app.ctx.providerStore.getById(provider.id);
    expect(refreshedProvider?.healthState).toBe('healthy');
    expect(refreshedProvider?.cooldownUntil).toBeNull();
    expect(
      pooled.received.some(
        (m) => m.type === 'sync_provider_probes' && m.forceProbe === true,
      ),
    ).toBe(true);

    // Idle auto-stop must NOT stop Strata while an active turn is marked
    app.ctx.runnerHub.markStrataActivity('chris-desktop', 1);
    const activeCheck = await app.ctx.runnerHub.checkIdleStrataStops(Date.now() + 20 * 60_000);
    expect(activeCheck).toEqual([]);
    expect(app.ctx.runnerHub.listRunners().find((r) => r.runnerId === 'chris-desktop')?.strata?.state).toBe('running');

    // Once active turn finishes and idleStopMinutes elapses, idle auto-unload frees VRAM without stopping server.py
    app.ctx.runnerHub.markStrataActivity('chris-desktop', -1);
    const idleCheck = await app.ctx.runnerHub.checkIdleStrataStops(Date.now() + 16 * 60_000);
    expect(idleCheck).toEqual(['chris-desktop']);
    expect(app.ctx.runnerHub.listRunners().find((r) => r.runnerId === 'chris-desktop')?.strata?.state).toBe('unloaded');
  });
});

describe('RunnerHub cancellation hygiene (suppress trailing events, normalize results)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  async function startHubApp() {
    const config = loadConfig({
      NODE_ENV: 'test',
      STATIC_API_KEY: 'web-admin-key',
      RUNNER_SHARED_SECRET: 'legacy-shared-secret',
      MASTER_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
    });
    const app = await buildApp({
      config,
      openRouterPoller: new OpenRouterBalancePoller({ fetchFn: async () => new Response('{}') }),
      startShipPoller: false,
      logger: false,
    });
    await app.listen({ host: '127.0.0.1', port: 0 });
    const addr = app.server.address() as AddressInfo;
    const wsUrl = `ws://127.0.0.1:${addr.port}/ws/runner`;
    cleanups.push(() => app.close());
    return { app, wsUrl };
  }

  /** Connects a runner that never auto-answers dispatch_turn. */
  async function connectRawRunner(
    wsUrl: string,
    runnerId: string,
    opts?: {
      activeTurnIds?: string[];
      role?: 'pooled' | 'local';
      platform?: string;
      authSyncEnabled?: boolean;
      authBundleHashes?: Record<string, string>;
      authSyncErrors?: Record<string, string>;
    },
  ) {
    const ws = new WebSocket(wsUrl, {
      headers: { Authorization: 'Bearer legacy-shared-secret' },
    });
    const received: ServerToRunnerMessage[] = [];
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', (err) => reject(err));
    });
    ws.on('message', (raw) => {
      received.push(JSON.parse(raw.toString('utf8')) as ServerToRunnerMessage);
    });
    ws.send(
      JSON.stringify({
        type: 'runner_hello',
        runnerId,
        hostname: runnerId,
        platform: opts?.platform ?? 'linux',
        version: '3.6.3',
        role: opts?.role ?? 'pooled',
        labels: [],
        ...(opts?.authSyncEnabled !== undefined ? { authSyncEnabled: opts.authSyncEnabled } : {}),
        ...(opts?.authBundleHashes !== undefined ? { authBundleHashes: opts.authBundleHashes } : {}),
        ...(opts?.authSyncErrors !== undefined ? { authSyncErrors: opts.authSyncErrors } : {}),
        capabilities: [
          { harness: 'claude', available: true },
          { harness: 'codex', available: true },
        ],
        activeTurnIds: opts?.activeTurnIds ?? [],
        timestamp: new Date().toISOString(),
      }),
    );
    cleanups.push(async () => {
      if (ws.readyState === WebSocket.CLOSED) return;
      await new Promise<void>((resolve) => {
        ws.once('close', () => resolve());
        ws.close();
      });
    });
    return {
      ws,
      received,
      send(msg: Record<string, unknown>) {
        ws.send(JSON.stringify(msg));
      },
      terminate() {
        ws.terminate();
      },
    };
  }

  async function waitForRunnerRegistered(app: Awaited<ReturnType<typeof buildApp>>, runnerId: string) {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      if (app.ctx.runnerHub.listRunners().some((r) => r.runnerId === runnerId)) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`Runner ${runnerId} never registered`);
  }

  async function waitForReceived(
    runner: { received: ServerToRunnerMessage[] },
    predicate: (msg: ServerToRunnerMessage) => boolean,
  ) {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      if (runner.received.some(predicate)) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('Timed out waiting for runner message');
  }

  it('short-circuits dispatchTurn for a turn cancelled before dispatch', async () => {
    const { app, wsUrl } = await startHubApp();
    const runner = await connectRawRunner(wsUrl, 'runner-pre-cancel');
    await waitForRunnerRegistered(app, 'runner-pre-cancel');

    const cancelOk = await app.ctx.runnerHub.cancelTurn({
      sessionId: 'sess-1',
      turnId: 'turn-pre-cancel',
      reason: 'User stopped',
    });
    // No dispatch was in flight, but the open runner still receives the frame
    // and the hub remembers the cancelled turn id.
    expect(cancelOk).toBe(true);

    const result = await app.ctx.runnerHub.dispatchTurn(
      makeDispatchInput({ turnId: 'turn-pre-cancel' }),
    );
    expect(result.status).toBe('cancelled');
    expect(result.errorCode).toBe('cancelled');
    expect(result.requestId).toBe('cancelled-before-dispatch');
    expect(result.durationMs).toBe(0);
    expect(runner.received.filter((m) => m.type === 'dispatch_turn')).toHaveLength(0);
  });

  it('suppresses trailing turn events and normalizes late failed results to cancelled', async () => {
    const { app, wsUrl } = await startHubApp();
    const runner = await connectRawRunner(wsUrl, 'runner-cancel-1');
    await waitForRunnerRegistered(app, 'runner-cancel-1');

    const seenEvents: RunnerTurnEvent[] = [];
    const dispatchPromise = app.ctx.runnerHub.dispatchTurn(
      makeDispatchInput({ turnId: 'turn-cancel-1' }),
      { onEvent: (event) => void seenEvents.push(event) },
    );
    await waitForReceived(runner, (m) => m.type === 'dispatch_turn');
    const dispatchMsg = runner.received.find((m) => m.type === 'dispatch_turn') as Extract<
      ServerToRunnerMessage,
      { type: 'dispatch_turn' }
    >;

    const cancelOk = await app.ctx.runnerHub.cancelTurn({
      sessionId: 'sess-1',
      turnId: 'turn-cancel-1',
      reason: 'User stopped',
    });
    expect(cancelOk).toBe(true);
    await waitForReceived(runner, (m) => m.type === 'cancel_turn');

    // Trailing delta flushed while the CLI subprocess is killed
    runner.send({
      type: 'turn_event',
      runnerId: 'runner-cancel-1',
      event: {
        type: 'assistant_delta',
        sessionId: 'sess-1',
        turnId: 'turn-cancel-1',
        delta: 'trailing text',
        timestamp: new Date().toISOString(),
      },
    });

    // Late `failed` result (runner kill raced the disconnect detection)
    runner.send({
      type: 'turn_result',
      requestId: dispatchMsg.requestId,
      sessionId: 'sess-1',
      turnId: 'turn-cancel-1',
      status: 'failed',
      error: 'stream disconnected',
      errorCode: 'service_unavailable',
      httpStatus: 503,
      durationMs: 10,
    });

    const result = await dispatchPromise;
    expect(result.status).toBe('cancelled');
    expect(seenEvents).toHaveLength(0);
  });

  it('resolves a cancelled turn as cancelled when the runner disconnects mid-teardown', async () => {
    const { app, wsUrl } = await startHubApp();
    const runner = await connectRawRunner(wsUrl, 'runner-cancel-2');
    await waitForRunnerRegistered(app, 'runner-cancel-2');

    const dispatchPromise = app.ctx.runnerHub.dispatchTurn(
      makeDispatchInput({ turnId: 'turn-cancel-2' }),
    );
    await waitForReceived(runner, (m) => m.type === 'dispatch_turn');

    await app.ctx.runnerHub.cancelTurn({
      sessionId: 'sess-1',
      turnId: 'turn-cancel-2',
      reason: 'User stopped',
    });

    // The runner dies while tearing the cancelled turn down
    runner.terminate();

    const result = await dispatchPromise;
    expect(result.status).toBe('cancelled');
    expect(result.errorCode).toBe('cancelled');
    expect(result.turnId).toBe('turn-cancel-2');
  });

  it('still rejects non-cancelled pending turns when a runner disconnects', async () => {
    const { app, wsUrl } = await startHubApp();
    const runner = await connectRawRunner(wsUrl, 'runner-cancel-3');
    await waitForRunnerRegistered(app, 'runner-cancel-3');

    const dispatchPromise = app.ctx.runnerHub.dispatchTurn(
      makeDispatchInput({ turnId: 'turn-cancel-3' }),
    );
    await waitForReceived(runner, (m) => m.type === 'dispatch_turn');

    runner.terminate();

    await expect(dispatchPromise).rejects.toMatchObject({
      name: 'RunnerUnavailableError',
    });
  });

  it('drops late turn_cancelled turn_event frames for already-cancelled turns when no listener is registered', async () => {
    const { app, wsUrl } = await startHubApp();
    const runner = await connectRawRunner(wsUrl, 'runner-cancel-4');
    await waitForRunnerRegistered(app, 'runner-cancel-4');

    const busEvents: Array<{ type: string; turnId: string }> = [];
    const unsub = app.ctx.sessionEventBus.subscribe('sess-1', (env) => {
      busEvents.push(env.event as { type: string; turnId: string });
    });

    const dispatchPromise = app.ctx.runnerHub.dispatchTurn(
      makeDispatchInput({ turnId: 'turn-cancel-4' }),
    );
    await waitForReceived(runner, (m) => m.type === 'dispatch_turn');
    const dispatchMsg = runner.received.find((m) => m.type === 'dispatch_turn') as Extract<
      ServerToRunnerMessage,
      { type: 'dispatch_turn' }
    >;

    await app.ctx.runnerHub.cancelTurn({
      sessionId: 'sess-1',
      turnId: 'turn-cancel-4',
      reason: 'Interrupted to send message now',
    });
    await waitForReceived(runner, (m) => m.type === 'cancel_turn');

    // Runner emits a late turn_cancelled event while no turnEventListener is registered
    runner.send({
      type: 'turn_event',
      runnerId: 'runner-cancel-4',
      event: {
        type: 'turn_cancelled',
        sessionId: 'sess-1',
        turnId: 'turn-cancel-4',
        reason: 'Runner killed process',
        timestamp: new Date().toISOString(),
      },
    });

    runner.send({
      type: 'turn_result',
      requestId: dispatchMsg.requestId,
      sessionId: 'sess-1',
      turnId: 'turn-cancel-4',
      status: 'cancelled',
      errorCode: 'cancelled',
      durationMs: 5,
    });

    const result = await dispatchPromise;
    unsub();
    expect(result.status).toBe('cancelled');
    expect(busEvents.filter((e) => e.type === 'turn_cancelled')).toHaveLength(0);
  });

  it('syncs missing/stale auth vault bundles on runner_hello and fans out auth_vault_update to peer runners', async () => {
    const vaultStore = new InMemoryCliAuthVaultStore();
    await vaultStore.upsertBundle({
      scopeType: 'harness',
      scopeKey: 'claude',
      cliProfile: '',
      contentHash: 'hash-claude-v1',
      files: [{ relativePath: '.credentials.json', contentBase64: 'e30=' }],
    });

    const { app, wsUrl } = await startHubApp();
    app.ctx.runnerHub.setCliAuthVaultStore(vaultStore);

    const k8sRunner = await connectRawRunner(wsUrl, 'k8s-runner-1');
    await waitForRunnerRegistered(app, 'k8s-runner-1');
    await waitForReceived(
      k8sRunner,
      (m) => m.type === 'auth_vault_sync' && m.upserts.length === 1,
    );

    const winRunner = await connectRawRunner(wsUrl, 'win-runner-1');
    await waitForRunnerRegistered(app, 'win-runner-1');
    await waitForReceived(
      winRunner,
      (m) => m.type === 'auth_vault_sync' && m.upserts.length === 1,
    );

    // k8s-runner uploads a new codex bundle; win-runner should receive it, k8s-runner should not
    const prevK8sSyncCount = k8sRunner.received.filter((m) => m.type === 'auth_vault_sync').length;
    k8sRunner.send({
      type: 'auth_vault_update',
      runnerId: 'k8s-runner-1',
      reason: 'login',
      bundles: [
        {
          scopeType: 'harness',
          scopeKey: 'codex',
          cliProfile: '',
          contentHash: 'hash-codex-v1',
          version: 1,
          files: [{ relativePath: 'auth.json', contentBase64: 'e30=' }],
        },
      ],
      nonPortable: [],
      timestamp: new Date().toISOString(),
    });

    await waitForReceived(
      winRunner,
      (m) =>
        m.type === 'auth_vault_sync' &&
        m.upserts.some((u) => u.scopeKey === 'codex' && u.contentHash === 'hash-codex-v1'),
    );
    expect(k8sRunner.received.filter((m) => m.type === 'auth_vault_sync').length).toBe(
      prevK8sSyncCount,
    );
  });

  it('fans out companion auth_vault_update (reason=refresh) to peer runners', async () => {
    const vaultStore = new InMemoryCliAuthVaultStore();

    const { app, wsUrl } = await startHubApp();
    app.ctx.runnerHub.setCliAuthVaultStore(vaultStore);

    const k8sRunner = await connectRawRunner(wsUrl, 'k8s-refresh-1');
    await waitForRunnerRegistered(app, 'k8s-refresh-1');

    const winRunner = await connectRawRunner(wsUrl, 'win-refresh-1');
    await waitForRunnerRegistered(app, 'win-refresh-1');

    const companionUuid = '99999999-1111-4222-8333-444444444444';
    const prevWinSyncCount = winRunner.received.filter((m) => m.type === 'auth_vault_sync').length;
    k8sRunner.send({
      type: 'auth_vault_update',
      runnerId: 'k8s-refresh-1',
      reason: 'refresh',
      bundles: [
        {
          scopeType: 'companion',
          scopeKey: companionUuid,
          cliProfile: '',
          contentHash: 'hash-aip-refreshed',
          version: 2,
          files: [
            {
              relativePath: '.config/aip/session.json',
              contentBase64: Buffer.from(
                JSON.stringify({
                  access_token: 'rotated',
                  refresh_token: 'refresh_rotated',
                  expires_at: 4_102_444_800,
                }),
              ).toString('base64'),
            },
          ],
        },
      ],
      nonPortable: [],
      timestamp: new Date().toISOString(),
    });

    await waitForReceived(
      winRunner,
      (m) =>
        m.type === 'auth_vault_sync' &&
        m.upserts.some((u) => u.scopeType === 'companion' && u.scopeKey === companionUuid),
    );
    // Source runner is not re-synced with its own bundle upsert (it may receive authoritativeKeys assignment)
    expect(
      k8sRunner.received.filter((m) => m.type === 'auth_vault_sync' && m.upserts.length > 0).length,
    ).toBe(0);
    expect(prevWinSyncCount).toBeGreaterThanOrEqual(0);

    // A second update with the same content hash is not re-fanned out
    k8sRunner.send({
      type: 'auth_vault_update',
      runnerId: 'k8s-refresh-1',
      reason: 'refresh',
      bundles: [
        {
          scopeType: 'companion',
          scopeKey: companionUuid,
          cliProfile: '',
          contentHash: 'hash-aip-refreshed',
          version: 2,
          files: [
            {
              relativePath: '.config/aip/session.json',
              contentBase64: Buffer.from(
                JSON.stringify({
                  access_token: 'rotated',
                  refresh_token: 'refresh_rotated',
                  expires_at: 4_102_444_800,
                }),
              ).toString('base64'),
            },
          ],
        },
      ],
      nonPortable: [],
      timestamp: new Date().toISOString(),
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(
      winRunner.received.filter((m) => m.type === 'auth_vault_sync' && m.upserts.length > 0).length,
    ).toBe(prevWinSyncCount + 1);

    // A stale refresh (baseVersion=1 when server is already at v2) is rejected and pushed back authoritative v2
    const winPrevBeforeStale = winRunner.received.filter(
      (m) => m.type === 'auth_vault_sync' && m.upserts.length > 0,
    ).length;
    k8sRunner.send({
      type: 'auth_vault_update',
      runnerId: 'k8s-refresh-1',
      reason: 'refresh',
      bundles: [
        {
          scopeType: 'companion',
          scopeKey: companionUuid,
          cliProfile: '',
          contentHash: 'hash-aip-stale',
          version: 2,
          baseVersion: 99,
          files: [
            {
              relativePath: '.config/aip/session.json',
              contentBase64: Buffer.from(
                JSON.stringify({
                  access_token: 'stale',
                  refresh_token: 'refresh_stale',
                  expires_at: 4_102_444_800,
                }),
              ).toString('base64'),
            },
          ],
        },
      ],
      nonPortable: [],
      timestamp: new Date().toISOString(),
    });
    await waitForReceived(
      k8sRunner,
      (m) =>
        m.type === 'auth_vault_sync' &&
        m.upserts.some((u) => u.contentHash === 'hash-aip-refreshed'),
    );
    expect(
      winRunner.received.filter((m) => m.type === 'auth_vault_sync' && m.upserts.length > 0).length,
    ).toBe(winPrevBeforeStale);
  });

  it('sends authoritativeKeys=[] on hello when companion hashes match and clears authSyncErrors on empty/omitted ack', async () => {
    const vaultStore = new InMemoryCliAuthVaultStore();
    const companionId = 'comp-aip-1';
    const vaultKey = `companion:${companionId}:`;
    await vaultStore.upsertBundle({
      scopeType: 'companion',
      scopeKey: companionId,
      cliProfile: '',
      contentHash: 'hash-aip-v1',
      files: [
        {
          relativePath: '.config/aip/session.json',
          contentBase64: Buffer.from(
            JSON.stringify({
              access_token: 'valid-v1',
              refresh_token: 'refresh_v1',
              expires_at: 4_102_444_800,
            }),
          ).toString('base64'),
        },
      ],
    });

    const { app, wsUrl } = await startHubApp();
    app.ctx.runnerHub.setCliAuthVaultStore(vaultStore);

    // Authority runner (pooled linux)
    const authRunner = await connectRawRunner(wsUrl, 'aaa-pooled-linux', {
      role: 'pooled',
      platform: 'linux',
      authSyncEnabled: true,
      authBundleHashes: { [vaultKey]: 'hash-aip-v1' },
    });
    await waitForRunnerRegistered(app, 'aaa-pooled-linux');
    await waitForReceived(
      authRunner,
      (m) =>
        m.type === 'auth_vault_sync' &&
        Array.isArray(m.authoritativeKeys) &&
        m.authoritativeKeys.includes(vaultKey),
    );

    // Non-authority runner whose hashes ALREADY match and starts with a stale syncError
    const peerRunner = await connectRawRunner(wsUrl, 'zzz-local-win', {
      role: 'local',
      platform: 'win32',
      authSyncEnabled: true,
      authBundleHashes: { [vaultKey]: 'hash-aip-v1' },
      authSyncErrors: { [vaultKey]: 'EACCES: old mirror error' },
    });
    await waitForRunnerRegistered(app, 'zzz-local-win');
    await waitForReceived(
      peerRunner,
      (m) =>
        m.type === 'auth_vault_sync' &&
        m.upserts.length === 0 &&
        Array.isArray(m.authoritativeKeys) &&
        m.authoritativeKeys.length === 0,
    );
    expect(
      app.ctx.runnerHub.listRunners().find((r) => r.runnerId === 'zzz-local-win')?.authSyncErrors,
    ).toEqual({ [vaultKey]: 'EACCES: old mirror error' });

    // Ack omitting syncErrors (or sending {}) must wipe stale authSyncErrors on the server
    peerRunner.send({
      type: 'auth_vault_sync_ack',
      runnerId: 'zzz-local-win',
      appliedHashes: { [vaultKey]: 'hash-aip-v1' },
      results: [],
      timestamp: new Date().toISOString(),
    });
    await vi.waitFor(() => {
      const info = app.ctx.runnerHub.listRunners().find((r) => r.runnerId === 'zzz-local-win');
      expect(info?.authSyncErrors).toEqual({});
    });

    // An unchanged `reason: 'refresh'` update must NOT clear an active authSyncError
    peerRunner.send({
      type: 'auth_vault_sync_ack',
      runnerId: 'zzz-local-win',
      appliedHashes: { [vaultKey]: 'hash-aip-v1' },
      syncErrors: { [vaultKey]: 'Failed to tighten NTFS ACLs' },
      results: [],
      timestamp: new Date().toISOString(),
    });
    await vi.waitFor(() => {
      const info = app.ctx.runnerHub.listRunners().find((r) => r.runnerId === 'zzz-local-win');
      expect(info?.authSyncErrors?.[vaultKey]).toContain('NTFS ACLs');
    });
    peerRunner.send({
      type: 'auth_vault_update',
      runnerId: 'zzz-local-win',
      reason: 'refresh',
      bundles: [
        {
          scopeType: 'companion',
          scopeKey: companionId,
          cliProfile: '',
          contentHash: 'hash-aip-v1',
          version: 1,
          files: [
            {
              relativePath: '.config/aip/session.json',
              contentBase64: Buffer.from(
                JSON.stringify({
                  access_token: 'valid-v1',
                  refresh_token: 'refresh_v1',
                  expires_at: 4_102_444_800,
                }),
              ).toString('base64'),
            },
          ],
        },
      ],
      nonPortable: [],
      timestamp: new Date().toISOString(),
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(
      app.ctx.runnerHub.listRunners().find((r) => r.runnerId === 'zzz-local-win')?.authSyncErrors?.[
        vaultKey
      ],
    ).toContain('NTFS ACLs');
  });

  it('rejects corrupt auth_vault_update refreshes without fanning out and re-pushes valid DB copy', async () => {
    const vaultStore = new InMemoryCliAuthVaultStore();
    const companionId = 'comp-aip-validate';
    const validPayload = JSON.stringify({
      access_token: 'healthy_token',
      refresh_token: 'healthy_refresh',
      expires_at: 4_102_444_800,
    });
    await vaultStore.upsertBundle({
      scopeType: 'companion',
      scopeKey: companionId,
      cliProfile: '',
      contentHash: 'hash-healthy',
      files: [
        {
          relativePath: '.config/aip/session.json',
          contentBase64: Buffer.from(validPayload).toString('base64'),
        },
      ],
    });

    const { app, wsUrl } = await startHubApp();
    app.ctx.runnerHub.setCliAuthVaultStore(vaultStore);
    const badRunner = await connectRawRunner(wsUrl, 'runner-bad-refresh', {
      authSyncEnabled: true,
      authBundleHashes: { [`companion:${companionId}:`]: 'hash-healthy' },
    });
    const peerRunner = await connectRawRunner(wsUrl, 'runner-healthy-peer', {
      authSyncEnabled: true,
      authBundleHashes: { [`companion:${companionId}:`]: 'hash-healthy' },
    });
    await waitForRunnerRegistered(app, 'runner-bad-refresh');
    await waitForRunnerRegistered(app, 'runner-healthy-peer');

    const peerUpsertCountBefore = peerRunner.received.filter(
      (m) => m.type === 'auth_vault_sync' && m.upserts.length > 0,
    ).length;

    badRunner.send({
      type: 'auth_vault_update',
      runnerId: 'runner-bad-refresh',
      reason: 'refresh',
      bundles: [
        {
          scopeType: 'companion',
          scopeKey: companionId,
          cliProfile: '',
          contentHash: 'hash-corrupt',
          version: 2,
          files: [
            {
              relativePath: '.config/aip/session.json',
              contentBase64: Buffer.from('{"access":"v3"}').toString('base64'),
            },
          ],
        },
      ],
      nonPortable: [],
      timestamp: new Date().toISOString(),
    });

    // Sending runner gets healed back with healthy DB copy
    await waitForReceived(
      badRunner,
      (m) =>
        m.type === 'auth_vault_sync' &&
        m.upserts.some((u) => u.contentHash === 'hash-healthy'),
    );

    // Peer runner never receives the corrupt bundle
    expect(
      peerRunner.received.filter((m) => m.type === 'auth_vault_sync' && m.upserts.length > 0)
        .length,
    ).toBe(peerUpsertCountBefore);

    // DB still holds healthy bundle
    const stored = await vaultStore.getDecryptedBundle('companion', companionId, '');
    expect(stored?.contentHash).toBe('hash-healthy');
  });

  it('auto-purges pre-existing corrupt vault bundles on startup purge and hello sync', async () => {
    const companionId = 'comp-aip-legacy-corrupt';
    const vaultKey = `companion:${companionId}:`;
    let deletedIds: string[] = [];
    const corruptBundle = {
      scopeType: 'companion' as const,
      scopeKey: companionId,
      cliProfile: '',
      contentHash: 'hash-legacy-corrupt',
      version: 1,
      files: [
        {
          relativePath: '.config/aip/session.json',
          contentBase64: Buffer.from('{"access":"v3"}').toString('base64'),
        },
      ],
    };
    let present = true;
    const fakeStore: import('../auth-vault/cli-auth-vault-store.js').CliAuthVaultStore = {
      listMetadata: async () =>
        present
          ? [
              {
                id: 'legacy-corrupt-id',
                scopeType: 'companion',
                scopeKey: companionId,
                cliProfile: '',
                contentHash: 'hash-legacy-corrupt',
                version: 1,
                sourceRunnerId: null,
                sourcePlatform: null,
                accountHint: null,
                fileCount: 1,
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
              },
            ]
          : [],
      getMetadataById: async () => null,
      getMetadataByScope: async () =>
        present
          ? {
              id: 'legacy-corrupt-id',
              scopeType: 'companion',
              scopeKey: companionId,
              cliProfile: '',
              contentHash: 'hash-legacy-corrupt',
              version: 1,
              sourceRunnerId: null,
              sourcePlatform: null,
              accountHint: null,
              fileCount: 1,
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            }
          : null,
      getDecryptedBundle: async () => (present ? corruptBundle : null),
      listDecryptedBundles: async () => (present ? [corruptBundle] : []),
      upsertBundle: async () => {
        throw new Error('unexpected upsert');
      },
      deleteBundle: async (id) => {
        deletedIds.push(id);
        present = false;
        return null;
      },
    };

    const { app, wsUrl } = await startHubApp();
    app.ctx.runnerHub.setCliAuthVaultStore(fakeStore);
    const runner = await connectRawRunner(wsUrl, 'runner-purge-target', {
      authSyncEnabled: true,
      authBundleHashes: { [vaultKey]: 'hash-legacy-corrupt' },
    });
    await waitForRunnerRegistered(app, 'runner-purge-target');

    // On hello, pre-sync guard deletes the corrupt row and sends it in `deletes` (not `upserts`)
    await waitForReceived(
      runner,
      (m) =>
        m.type === 'auth_vault_sync' &&
        m.upserts.length === 0 &&
        m.deletes.some((d) => d.scopeType === 'companion' && d.scopeKey === companionId),
    );
    expect(deletedIds).toEqual(['legacy-corrupt-id']);

    // Also verify explicit purgeInvalidAuthVaultBundles() broadcasts delete
    present = true;
    deletedIds = [];
    const purgeResult = await app.ctx.runnerHub.purgeInvalidAuthVaultBundles();
    expect(purgeResult.purgedKeys).toEqual([vaultKey]);
    expect(deletedIds).toEqual(['legacy-corrupt-id']);
  });

  it('forwards POST /api/runners/:runnerId/clear-memory to runner and updates freeMemoryMb', async () => {
    const { app, wsUrl } = await startHubApp();
    const runner = await connectRawRunner(wsUrl, 'runner-mem-1');
    await waitForRunnerRegistered(app, 'runner-mem-1');

    // Unknown runner returns 404
    const missingRes = await app.inject({
      method: 'POST',
      url: '/api/runners/nonexistent/clear-memory',
      headers: { Authorization: 'Bearer web-admin-key' },
      payload: { mode: 'safe' },
    });
    expect(missingRes.statusCode).toBe(404);

    const reqPromise = app.inject({
      method: 'POST',
      url: '/api/runners/runner-mem-1/clear-memory',
      headers: { Authorization: 'Bearer web-admin-key' },
      payload: { mode: 'aggressive', unloadStrata: true },
    });

    await waitForReceived(runner, (m) => m.type === 'clear_memory');
    const clearMsg = runner.received.find((m) => m.type === 'clear_memory') as Extract<
      ServerToRunnerMessage,
      { type: 'clear_memory' }
    >;
    expect(clearMsg.mode).toBe('aggressive');
    expect(clearMsg.unloadStrata).toBe(true);

    runner.send({
      type: 'clear_memory_result',
      requestId: clearMsg.requestId,
      runnerId: 'runner-mem-1',
      result: {
        ok: true,
        mode: 'aggressive',
        beforeFreeMb: 4096,
        afterFreeMb: 20480,
        freedMb: 16384,
        totalMemoryMb: 65536,
        actions: ['Unloaded running Strata instance(s)', 'Trimmed working sets for 20 process(es)'],
        closedProcesses: ['chrome', 'wsl'],
        strataUnloaded: true,
        warnings: [],
        error: null,
        durationMs: 120,
      },
    });

    const res = await reqPromise;
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      ok: boolean;
      result: { freedMb: number; afterFreeMb: number };
      runner: { freeMemoryMb?: number; totalMemoryMb?: number };
    };
    expect(body.ok).toBe(true);
    expect(body.result.freedMb).toBe(16384);
    expect(body.runner.freeMemoryMb).toBe(20480);
    expect(body.runner.totalMemoryMb).toBe(65536);
  });

  it('uses activity-aware inactivity timeout, sends attempt-scoped cancel_turn without poisoning failover, and cancels orphaned turns on runner_hello', async () => {
    const { app, wsUrl } = await startHubApp();
    const runner = await connectRawRunner(wsUrl, 'runner-timeout-1');
    await waitForRunnerRegistered(app, 'runner-timeout-1');

    // 1. Inactivity timer resets on turn_event, then times out after inactivity window
    const attempt0Promise = app.ctx.runnerHub.dispatchTurn(
      {
        sessionId: 'sess-timeout',
        turnId: 'turn-timeout-1',
        worktreePath: '/wt/sess-timeout',
        harness: 'claude',
        accountId: 'acct-1',
        model: 'claude-sonnet-4-5',
        tier: 'high',
        phase: 'implement',
        mode: 'autopilot',
        prompt: 'Long running turn',
        attachmentPaths: [],
        homelabContextEnabled: false,
        homelabNamespaces: [],
      },
      {
        inactivityTimeoutMs: 120,
        timeoutMs: 500,
      },
    );

    await waitForReceived(runner, (m) => m.type === 'dispatch_turn');
    const dispatch0 = runner.received.find((m) => m.type === 'dispatch_turn') as Extract<
      ServerToRunnerMessage,
      { type: 'dispatch_turn' }
    >;
    expect(dispatch0.timeoutMs).toBe(500);

    // Send a turn_event at 70ms to reset the 120ms inactivity timer
    await new Promise((r) => setTimeout(r, 70));
    runner.send({
      type: 'turn_event',
      runnerId: 'runner-timeout-1',
      event: {
        type: 'assistant_delta',
        sessionId: 'sess-timeout',
        turnId: 'turn-timeout-1',
        delta: 'still working...',
        timestamp: new Date().toISOString(),
      },
    });

    // Should still be pending at 130ms (since reset at 70ms -> expires ~190ms)
    let settledEarly = false;
    void attempt0Promise.then(
      () => {
        settledEarly = true;
      },
      () => {
        settledEarly = true;
      },
    );
    await new Promise((r) => setTimeout(r, 60));
    expect(settledEarly).toBe(false);

    // Wait for inactivity timeout to fire
    await expect(attempt0Promise).rejects.toThrow(/timed out/i);

    // Server must have sent cancel_turn with targetRequestId = dispatch0.requestId
    await waitForReceived(runner, (m) => m.type === 'cancel_turn');
    const cancel0 = runner.received.find((m) => m.type === 'cancel_turn') as Extract<
      ServerToRunnerMessage,
      { type: 'cancel_turn' }
    >;
    expect(cancel0.turnId).toBe('turn-timeout-1');
    expect(cancel0.targetRequestId).toBe(dispatch0.requestId);

    // 2. Failover attempt 1 reuses the same turnId and must NOT be poisoned
    runner.received.length = 0;
    const attempt1Promise = app.ctx.runnerHub.dispatchTurn({
      sessionId: 'sess-timeout',
      turnId: 'turn-timeout-1',
      worktreePath: '/wt/sess-timeout',
      harness: 'codex',
      accountId: 'acct-2',
      model: 'gpt-5',
      tier: 'high',
      phase: 'implement',
      mode: 'autopilot',
      prompt: 'Long running turn',
      attachmentPaths: [],
      homelabContextEnabled: false,
      homelabNamespaces: [],
    });

    await waitForReceived(runner, (m) => m.type === 'dispatch_turn');
    const dispatch1 = runner.received.find((m) => m.type === 'dispatch_turn') as Extract<
      ServerToRunnerMessage,
      { type: 'dispatch_turn' }
    >;
    expect(dispatch1.requestId).not.toBe(dispatch0.requestId);

    // Late turn_result from timed-out attempt 0 must be dropped
    runner.send({
      type: 'turn_result',
      requestId: dispatch0.requestId,
      sessionId: 'sess-timeout',
      turnId: 'turn-timeout-1',
      status: 'cancelled',
      durationMs: 200,
    });

    // Attempt 1 completes normally
    runner.send({
      type: 'turn_result',
      requestId: dispatch1.requestId,
      sessionId: 'sess-timeout',
      turnId: 'turn-timeout-1',
      status: 'completed',
      finalText: 'Failover succeeded',
      durationMs: 20,
    });
    const res1 = await attempt1Promise;
    expect(res1.status).toBe('completed');
    expect(res1.finalText).toBe('Failover succeeded');

    // 3. Reconnecting with an orphaned activeTurnId cancels it on runner_hello
    const orphanRunner = await connectRawRunner(wsUrl, 'runner-orphan-1', {
      activeTurnIds: ['orphan-turn-99'],
    });
    await waitForReceived(
      orphanRunner,
      (m) => m.type === 'cancel_turn' && m.turnId === 'orphan-turn-99',
    );
  });
});

describe('RunnerHub stale socket guards and WebSocket ping/pong liveness', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  function createMockSocket(options: { readyState?: number; autoPong?: boolean } = {}) {
    const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
    const sent: ServerToRunnerMessage[] = [];
    const socket = {
      readyState: options.readyState ?? 1,
      sent,
      pingCount: 0,
      terminated: false,
      closedWith: null as { code?: number; reason?: string } | null,
      on(event: string, fn: (...args: unknown[]) => void) {
        const list = listeners.get(event) ?? [];
        list.push(fn);
        listeners.set(event, list);
        return socket;
      },
      emit(event: string, ...args: unknown[]) {
        for (const fn of listeners.get(event) ?? []) {
          fn(...args);
        }
      },
      send(data: string) {
        sent.push(JSON.parse(data) as ServerToRunnerMessage);
      },
      ping() {
        socket.pingCount += 1;
        if (options.autoPong) {
          socket.emit('pong');
        }
      },
      terminate() {
        socket.terminated = true;
        socket.readyState = 3;
      },
      close(code?: number, reason?: string) {
        socket.closedWith = { code, reason };
        socket.readyState = 3;
      },
    };
    return socket;
  }

  function sendHello(
    socket: ReturnType<typeof createMockSocket>,
    runnerId: string,
    overrides: Record<string, unknown> = {},
  ) {
    socket.emit(
      'message',
      JSON.stringify({
        type: 'runner_hello',
        runnerId,
        hostname: `${runnerId}-host`,
        platform: 'win32',
        arch: 'x64',
        version: '3.6.3',
        role: 'local',
        labels: [],
        capabilities: [{ harness: 'claude', available: true }],
        activeTurnIds: [],
        selfUpdateSupported: true,
        timestamp: new Date().toISOString(),
        ...overrides,
      }),
    );
  }

  it('returns 503 runner_disconnected when a runner drops mid-release-resolution in triggerRunnerUpdate', async () => {
    let resolveFetch!: () => void;
    const fetchGate = new Promise<void>((r) => {
      resolveFetch = r;
    });
    const resolver = {
      resolveAssetForTarget: vi.fn(async () => {
        await fetchGate;
        return {
          release: { version: '3.6.4', tagName: 'v3.6.4', publishedAt: new Date().toISOString(), htmlUrl: 'https://example.com', assets: [] },
          asset: { name: 'runner.exe', downloadUrl: 'https://example.com/runner.exe', sha256: 'a'.repeat(64), size: 100, target: 'win32-x64' },
        };
      }),
    } as unknown as RunnerReleaseResolver;

    const hub = new RunnerHub({
      releaseResolver: resolver,
      pingIntervalMs: 0,
      idleStopCheckIntervalMs: 0,
    });
    cleanups.push(() => hub.closeAll());

    const sock = createMockSocket();
    hub.attachSocket(sock as unknown as WebSocket);
    sendHello(sock, 'win-drop');

    const updatePromise = hub.triggerRunnerUpdate('win-drop');
    await vi.waitFor(() => expect(resolver.resolveAssetForTarget).toHaveBeenCalledTimes(1));

    // Runner disconnects while release fetch is in flight
    sock.readyState = 3;
    sock.emit('close');
    resolveFetch();

    const result = await updatePromise;
    expect(result).toMatchObject({
      ok: false,
      statusCode: 503,
      error: 'runner_disconnected',
    });
    expect(hub.listRunners()).toHaveLength(0);
  });

  it('re-fetches the active socket and succeeds when a runner reconnects mid-release-resolution', async () => {
    let resolveFetch!: () => void;
    const fetchGate = new Promise<void>((r) => {
      resolveFetch = r;
    });
    const resolver = {
      resolveAssetForTarget: vi.fn(async () => {
        await fetchGate;
        return {
          release: { version: '3.6.4', tagName: 'v3.6.4', publishedAt: new Date().toISOString(), htmlUrl: 'https://example.com', assets: [] },
          asset: { name: 'runner.exe', downloadUrl: 'https://example.com/runner.exe', sha256: 'b'.repeat(64), size: 100, target: 'win32-x64' },
        };
      }),
    } as unknown as RunnerReleaseResolver;

    const hub = new RunnerHub({
      releaseResolver: resolver,
      pingIntervalMs: 0,
      idleStopCheckIntervalMs: 0,
    });
    cleanups.push(() => hub.closeAll());

    const oldSock = createMockSocket();
    hub.attachSocket(oldSock as unknown as WebSocket);
    sendHello(oldSock, 'win-reconn');

    const updatePromise = hub.triggerRunnerUpdate('win-reconn');
    await vi.waitFor(() => expect(resolver.resolveAssetForTarget).toHaveBeenCalledTimes(1));

    // Runner reconnects on a new socket before release fetch completes
    oldSock.readyState = 3;
    const newSock = createMockSocket();
    hub.attachSocket(newSock as unknown as WebSocket);
    sendHello(newSock, 'win-reconn');

    resolveFetch();
    const result = await updatePromise;
    expect(result.ok).toBe(true);
    expect(oldSock.sent.some((m) => m.type === 'update_runner')).toBe(false);
    expect(newSock.sent.some((m) => m.type === 'update_runner')).toBe(true);
  });

  it('preserves execPath/stagedBinary, rejects triggerRunnerUpdate for staged binaries, and logs update status/rollback events', async () => {
    const logger = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    };
    const resolver = {
      resolveAssetForTarget: vi.fn(async () => ({
        release: {
          version: '3.30.0',
          tagName: 'v3.30.0',
          publishedAt: new Date().toISOString(),
          htmlUrl: 'https://example.com',
          assets: [],
        },
        asset: {
          name: 'runner.exe',
          downloadUrl: 'https://example.com/runner.exe',
          sha256: 'c'.repeat(64),
          size: 100,
          target: 'win32-x64',
        },
      })),
    } as unknown as RunnerReleaseResolver;

    const hub = new RunnerHub({
      logger,
      releaseResolver: resolver,
      pingIntervalMs: 0,
      idleStopCheckIntervalMs: 0,
    });
    cleanups.push(() => hub.closeAll());

    const stagedPath = 'C:\\AgentMesh\\runner\\agentmesh-runner-win32-x64.new.exe';
    const stagedSock = createMockSocket();
    hub.attachSocket(stagedSock as unknown as WebSocket);
    sendHello(stagedSock, 'win-staged', {
      version: '3.29.5',
      execPath: stagedPath,
      stagedBinary: true,
    });

    const stagedInfo = hub.listRunners().find((r) => r.runnerId === 'win-staged');
    expect(stagedInfo?.execPath).toBe(stagedPath);
    expect(stagedInfo?.stagedBinary).toBe(true);

    const rejected = await hub.triggerRunnerUpdate('win-staged');
    expect(rejected).toMatchObject({
      ok: false,
      statusCode: 400,
      error: 'staged_binary_exec_path',
    });
    if (!rejected.ok) {
      expect(rejected.message).toContain(stagedPath);
    }
    expect(resolver.resolveAssetForTarget).not.toHaveBeenCalled();

    // Normal runner logs runner_update_status transitions and previous-version rollback warning
    const okSock = createMockSocket();
    hub.attachSocket(okSock as unknown as WebSocket);
    sendHello(okSock, 'win-normal', { version: '3.29.5', stagedBinary: false });

    const triggered = await hub.triggerRunnerUpdate('win-normal');
    expect(triggered.ok).toBe(true);

    okSock.emit(
      'message',
      JSON.stringify({
        type: 'runner_update_status',
        runnerId: 'win-normal',
        requestId: 'req-1',
        state: 'downloading',
        targetVersion: '3.30.0',
        progressPct: 40,
        timestamp: new Date().toISOString(),
      }),
    );
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'runner_update_status',
        runnerId: 'win-normal',
        state: 'downloading',
        targetVersion: '3.30.0',
        progressPct: 40,
      }),
      expect.any(String),
    );

    okSock.emit(
      'message',
      JSON.stringify({
        type: 'runner_update_status',
        runnerId: 'win-normal',
        requestId: 'req-1',
        state: 'failed',
        targetVersion: '3.30.0',
        message: 'exit code 2',
        timestamp: new Date().toISOString(),
      }),
    );
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'runner_update_status',
        runnerId: 'win-normal',
        state: 'failed',
        targetVersion: '3.30.0',
        message: 'exit code 2',
      }),
      expect.any(String),
    );

    // Trigger again and reconnect on previous version -> logs rollback warning
    const reTriggered = await hub.triggerRunnerUpdate('win-normal');
    expect(reTriggered.ok).toBe(true);
    const reconnSock = createMockSocket();
    hub.attachSocket(reconnSock as unknown as WebSocket);
    sendHello(reconnSock, 'win-normal', { version: '3.29.5', stagedBinary: false });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'runner_update_reconnected_previous_version',
        runnerId: 'win-normal',
        currentVersion: '3.29.5',
        targetVersion: '3.30.0',
      }),
      expect.stringContaining('previous version'),
    );
  });

  it('filters non-open sockets in listRunners and attachSocket', () => {
    const hub = new RunnerHub({ pingIntervalMs: 0, idleStopCheckIntervalMs: 0 });
    cleanups.push(() => hub.closeAll());

    // Closed socket passed to attachSocket is ignored
    const closedSock = createMockSocket({ readyState: 3 });
    hub.attachSocket(closedSock as unknown as WebSocket);
    sendHello(closedSock, 'never-attached');
    expect(hub.listRunners()).toHaveLength(0);

    // Open socket that later transitions out of WS_OPEN without firing close yet
    const staleSock = createMockSocket({ readyState: 1 });
    hub.attachSocket(staleSock as unknown as WebSocket);
    sendHello(staleSock, 'stale-runner');
    expect(hub.listRunners().map((r) => r.runnerId)).toEqual(['stale-runner']);

    staleSock.readyState = 3;
    expect(hub.listRunners()).toHaveLength(0);
  });

  it('keeps pong-responsive runners alive and evicts unresponsive runners after maxMissedPongs', async () => {
    const hub = new RunnerHub({
      pingIntervalMs: 25,
      maxMissedPongs: 2,
      idleStopCheckIntervalMs: 0,
    });
    cleanups.push(() => hub.closeAll());

    const healthySock = createMockSocket({ autoPong: true });
    const deadSock = createMockSocket({ autoPong: false });

    hub.attachSocket(healthySock as unknown as WebSocket);
    hub.attachSocket(deadSock as unknown as WebSocket);
    sendHello(healthySock, 'healthy-runner');
    sendHello(deadSock, 'dead-runner');

    expect(hub.listRunners().map((r) => r.runnerId).sort()).toEqual([
      'dead-runner',
      'healthy-runner',
    ]);

    // Wait enough ticks for 2 missed pongs + eviction sweep (3 * 25ms + buffer)
    await vi.waitFor(
      () => {
        expect(hub.listRunners().map((r) => r.runnerId)).toEqual(['healthy-runner']);
      },
      { timeout: 1000 },
    );

    expect(deadSock.pingCount).toBe(2);
    expect(deadSock.terminated).toBe(true);
    expect(healthySock.pingCount).toBeGreaterThanOrEqual(2);
    expect(healthySock.terminated).toBe(false);
  });
});


describe('RunnerHub heartbeat capability refresh and missing_harness diagnostics', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  async function startHubApp() {
    const config = loadConfig({
      NODE_ENV: 'test',
      STATIC_API_KEY: 'web-admin-key',
      RUNNER_SHARED_SECRET: 'legacy-shared-secret',
      MASTER_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
    });
    const app = await buildApp({
      config,
      openRouterPoller: new OpenRouterBalancePoller({ fetchFn: async () => new Response('{}') }),
      startShipPoller: false,
      logger: false,
    });
    await app.listen({ host: '127.0.0.1', port: 0 });
    const addr = app.server.address() as AddressInfo;
    const wsUrl = `ws://127.0.0.1:${addr.port}/ws/runner`;
    cleanups.push(() => app.close());
    return { app, wsUrl };
  }

  it('applies refreshed heartbeat capabilities and exposes them via getAvailableHarnesses', async () => {
    const { app, wsUrl } = await startHubApp();
    const runner = await connectTestRunner(wsUrl, {
      secret: 'legacy-shared-secret',
      runnerId: 'win-cli-1',
      role: 'pooled',
      labels: ['windows'],
      capabilities: [],
    });
    cleanups.push(() => runner.close());
    await new Promise((r) => setTimeout(r, 60));

    // Empty capabilities (older runner) means unknown, not "none": null keeps routing unconstrained.
    expect(app.ctx.runnerHub.getAvailableHarnesses?.(['windows'])).toBeNull();

    runner.ws.send(
      JSON.stringify({
        type: 'runner_heartbeat',
        runnerId: 'win-cli-1',
        activeTurnIds: [],
        capabilities: [
          { harness: 'claude', available: true, version: '2.0.0', binaryPath: 'C:\\tools\\claude.cmd' },
          { harness: 'codex', available: false },
        ],
        timestamp: new Date().toISOString(),
      }),
    );
    await new Promise((r) => setTimeout(r, 80));

    expect(app.ctx.runnerHub.getAvailableHarnesses?.(['windows'])).toEqual(new Set(['claude']));
    // No matching runner for the labels -> null (unconstrained).
    expect(app.ctx.runnerHub.getAvailableHarnesses?.(['linux'])).toBeNull();
  });

  it('reports labels and matching runner harnesses in missing_harness errors', async () => {
    const { app, wsUrl } = await startHubApp();
    const runner = await connectTestRunner(wsUrl, {
      secret: 'legacy-shared-secret',
      runnerId: 'win-claude-only',
      role: 'local',
      labels: ['windows', 'computer-use'],
      capabilities: [{ harness: 'claude', available: true }],
    });
    cleanups.push(() => runner.close());
    await new Promise((r) => setTimeout(r, 60));

    await expect(
      app.ctx.runnerHub.dispatchTurn(
        makeDispatchInput({ harness: 'codex', requiredLabels: ['windows', 'computer-use'] }),
      ),
    ).rejects.toMatchObject({
      name: 'RunnerUnavailableError',
      reason: 'missing_harness',
      message: expect.stringContaining(
        'No online runner supports harness "codex" with labels [windows, computer-use]',
      ),
    });
    await expect(
      app.ctx.runnerHub.dispatchTurn(
        makeDispatchInput({ harness: 'codex', requiredLabels: ['windows', 'computer-use'] }),
      ),
    ).rejects.toMatchObject({
      message: expect.stringContaining('available harnesses on matching runner(s): [claude]'),
    });
  });

  it('aggregates provider_health_report across active runners without letting paused or missing-companion runners clobber healthy providers', async () => {
    const { app, wsUrl } = await startHubApp();
    const provider = await app.ctx.providerStore.create({
      id: 'spence-ai-test',
      name: 'Spence AI',
      harnessType: 'claude',
      kind: 'cli',
      modelId: 'qwen4-35b-a3b',
      enabled: true,
    });

    const pooled = await connectTestRunner(wsUrl, {
      secret: 'legacy-shared-secret',
      runnerId: 'homelab-runner-1',
      role: 'pooled',
      capabilities: [{ harness: 'claude', available: true }],
    });
    const winLocal = await connectTestRunner(wsUrl, {
      secret: 'legacy-shared-secret',
      runnerId: 'Chris Desktop',
      role: 'local',
      capabilities: [{ harness: 'claude', available: true }],
    });
    cleanups.push(() => pooled.close(), () => winLocal.close());
    await new Promise((r) => setTimeout(r, 60));

    // Pooled runner reports Spence AI healthy
    pooled.ws.send(
      JSON.stringify({
        type: 'provider_health_report',
        runnerId: 'homelab-runner-1',
        reports: [
          {
            accountId: provider.id,
            harness: 'claude',
            healthState: 'healthy',
            httpStatus: 200,
            detail: 'Companion health check OK (aip status)',
            checkedAt: new Date().toISOString(),
          },
        ],
      }),
    );
    await new Promise((r) => setTimeout(r, 40));
    expect((await app.ctx.providerStore.getById(provider.id))?.healthState).toBe('healthy');

    // While the pooled runner still reports healthy, the local runner's cooldown must not override it.
    winLocal.ws.send(
      JSON.stringify({
        type: 'provider_health_report',
        runnerId: 'Chris Desktop',
        reports: [
          {
            accountId: provider.id,
            harness: 'claude',
            healthState: 'cooldown',
            cooldownSeconds: 45,
            detail: 'Executable not found: aip',
            checkedAt: new Date().toISOString(),
          },
        ],
      }),
    );
    await new Promise((r) => setTimeout(r, 40));
    expect((await app.ctx.providerStore.getById(provider.id))?.healthState).toBe('healthy');

    // Even when the local runner reports cooldown, pooled runner still reports healthy -> stays healthy!
    winLocal.ws.send(
      JSON.stringify({
        type: 'provider_health_report',
        runnerId: 'Chris Desktop',
        reports: [
          {
            accountId: provider.id,
            harness: 'claude',
            healthState: 'cooldown',
            cooldownSeconds: 45,
            detail: 'Executable not found: aip',
            checkedAt: new Date().toISOString(),
          },
        ],
      }),
    );
    await new Promise((r) => setTimeout(r, 40));
    expect((await app.ctx.providerStore.getById(provider.id))?.healthState).toBe('healthy');

    // Once the healthy pooled runner disconnects, the remaining active runner's cooldown takes effect
    await pooled.close();
    await new Promise((r) => setTimeout(r, 60));
    expect((await app.ctx.providerStore.getById(provider.id))?.healthState).toBe('cooldown');
  });

  it('tracks booting runners via POST /api/runners/startup-status, exposes them in GET /api/runners, and clears on runner_hello', async () => {
    const { app, wsUrl } = await startHubApp();

    // Unauthenticated post is rejected
    const unauth = await app.inject({
      method: 'POST',
      url: '/api/runners/startup-status',
      payload: { runnerId: 'homelab-runner-1', stage: 'initializing' },
    });
    expect(unauth.statusCode).toBe(401);

    // Authenticated startup status update succeeds and shows up in GET /api/runners
    const postRes = await app.inject({
      method: 'POST',
      url: '/api/runners/startup-status',
      headers: { authorization: 'Bearer legacy-shared-secret' },
      payload: {
        runnerId: 'homelab-runner-1',
        stage: 'restoring_state',
        detail: 'Restoring CLI auth and config files',
        progressPct: 45,
        hostname: 'agent-mesh-runner-abc',
        version: '3.18.4',
      },
    });
    expect(postRes.statusCode).toBe(200);

    const listDuringBoot = await app.inject({
      method: 'GET',
      url: '/api/runners',
      headers: { authorization: 'Bearer web-admin-key' },
    });
    expect(listDuringBoot.statusCode).toBe(200);
    expect(listDuringBoot.json().runners).toHaveLength(0);
    expect(listDuringBoot.json().bootingRunners).toHaveLength(1);
    expect(listDuringBoot.json().bootingRunners[0]).toMatchObject({
      runnerId: 'homelab-runner-1',
      stage: 'restoring_state',
      progressPct: 45,
      version: '3.18.4',
    });

    // Connecting via runner_hello removes the booting entry
    const runner = await connectTestRunner(wsUrl, {
      secret: 'legacy-shared-secret',
      runnerId: 'homelab-runner-1',
      role: 'pooled',
      capabilities: [{ harness: 'copilot', available: true }],
    });
    cleanups.push(() => runner.close());
    await new Promise((r) => setTimeout(r, 60));

    const listAfterConnect = await app.inject({
      method: 'GET',
      url: '/api/runners',
      headers: { authorization: 'Bearer web-admin-key' },
    });
    expect(listAfterConnect.json().runners).toHaveLength(1);
    expect(listAfterConnect.json().bootingRunners).toHaveLength(0);
  });

  it('forwards optional runnerId on cli-auth-status, discover-models, and /ws/cli-login', async () => {
    const { app, wsUrl } = await startHubApp();
    const linux = await connectTestRunner(wsUrl, {
      secret: 'legacy-shared-secret',
      runnerId: 'homelab-runner-1',
      role: 'pooled',
      priority: 100,
      capabilities: [{ harness: 'copilot', available: true }],
    });
    const windows = await connectTestRunner(wsUrl, {
      secret: 'legacy-shared-secret',
      runnerId: 'Chris Desktop',
      role: 'local',
      priority: 10,
      capabilities: [{ harness: 'copilot', available: true }],
    });
    cleanups.push(() => linux.close(), () => windows.close());
    await new Promise((r) => setTimeout(r, 60));

    windows.ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8')) as ServerToRunnerMessage;
      if (msg.type === 'cli_auth_status_request') {
        windows.ws.send(
          JSON.stringify({
            type: 'cli_auth_status_result',
            requestId: msg.requestId,
            statuses: [
              {
                harness: 'copilot',
                available: true,
                authenticated: true,
                authMethod: 'keyring',
                detail: 'Signed in as win-user (OS keyring)',
              },
            ],
            companions: [],
          }),
        );
      } else if (msg.type === 'discover_models_request') {
        windows.ws.send(
          JSON.stringify({
            type: 'discover_models_result',
            requestId: msg.requestId,
            harness: msg.harness,
            models: [{ id: 'gpt-6.2-sol', displayName: null, description: null, source: 'cli' }],
            requiresAuth: false,
          }),
        );
      }
    });

    const authRes = await app.inject({
      method: 'GET',
      url: '/api/providers/cli-auth-status?runnerId=Chris%20Desktop',
      headers: { authorization: 'Bearer web-admin-key' },
    });
    expect(authRes.statusCode).toBe(200);
    expect(authRes.json().runnerId).toBe('Chris Desktop');
    expect(authRes.json().statuses[0]?.authMethod).toBe('keyring');

    const discoverRes = await app.inject({
      method: 'POST',
      url: '/api/providers/discover-models',
      headers: { authorization: 'Bearer web-admin-key' },
      payload: { harnessType: 'copilot', runnerId: 'Chris Desktop' },
    });
    expect(discoverRes.statusCode).toBe(200);
    expect(discoverRes.json().models.map((m: { id: string }) => m.id)).toEqual(['gpt-6.2-sol']);

    const addr = app.server.address() as AddressInfo;
    const loginWs = new WebSocket(
      `ws://127.0.0.1:${addr.port}/ws/cli-login?token=web-admin-key&harness=copilot&runnerId=Chris%20Desktop`,
    );
    await new Promise<void>((resolve, reject) => {
      loginWs.once('open', () => resolve());
      loginWs.once('error', reject);
    });
    await vi.waitFor(() => {
      expect(windows.received.some((m) => m.type === 'terminal_open')).toBe(true);
    });
    expect(linux.received.some((m) => m.type === 'terminal_open')).toBe(false);
    loginWs.close();
  });

  it('tracks harness_sync_status capability updates, handles sync_harnesses routes, and propagates agentExecution/labels via sync_runner_state', async () => {
    const { app, wsUrl } = await startHubApp();
    const tokenRes = await app.inject({
      method: 'POST',
      url: '/api/runner-tokens',
      headers: { authorization: 'Bearer web-admin-key' },
      payload: {
        name: 'sync-test-token',
        labels: ['tailscale'],
        agentExecution: true,
      },
    });
    expect(tokenRes.statusCode).toBe(201);
    const createdToken = tokenRes.json().runnerToken;
    const rawToken = tokenRes.json().token as string;

    const agentRunner = await connectTestRunner(wsUrl, {
      secret: rawToken,
      runnerId: 'agent-runner-1',
      role: 'pooled',
      capabilities: [{ harness: 'claude', available: true }],
    });
    const gpuOnlyRunner = await connectTestRunner(wsUrl, {
      secret: 'legacy-shared-secret',
      runnerId: 'gpu-runner-1',
      role: 'local',
      agentExecution: false,
      capabilities: [],
    });
    cleanups.push(() => agentRunner.close(), () => gpuOnlyRunner.close());

    await vi.waitFor(() => {
      const helloState = agentRunner.received.find((m) => m.type === 'sync_runner_state');
      expect(helloState).toMatchObject({
        type: 'sync_runner_state',
        agentExecution: true,
        labels: ['tailscale'],
      });
    });

    // Live harness_sync_status updates runner capabilities immediately
    agentRunner.ws.send(
      JSON.stringify({
        type: 'harness_sync_status',
        runnerId: 'agent-runner-1',
        status: {
          state: 'running',
          enabled: true,
          currentTarget: 'codex',
          items: [
            { kind: 'harness', id: 'codex', name: 'codex', state: 'installing' },
          ],
        },
        capabilities: [
          { harness: 'claude', available: true },
          { harness: 'codex', available: true, version: '0.20.0' },
        ],
        timestamp: new Date().toISOString(),
      }),
    );

    await vi.waitFor(async () => {
      const listRes = await app.inject({
        method: 'GET',
        url: '/api/runners',
        headers: { authorization: 'Bearer web-admin-key' },
      });
      const r = listRes.json().runners.find((x: { runnerId: string }) => x.runnerId === 'agent-runner-1');
      expect(r?.harnessSyncStatus?.currentTarget).toBe('codex');
      expect(r?.capabilities.some((c: { harness: string; available: boolean }) => c.harness === 'codex' && c.available)).toBe(true);
    });

    // Wire sync_harnesses responder on agentRunner
    agentRunner.ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8')) as ServerToRunnerMessage;
      if (msg.type === 'sync_harnesses') {
        agentRunner.ws.send(
          JSON.stringify({
            type: 'sync_harnesses_result',
            requestId: msg.requestId,
            runnerId: 'agent-runner-1',
            ok: true,
            accepted: true,
            deferred: false,
            status: {
              state: 'idle',
              enabled: true,
              items: [
                { kind: 'harness', id: 'codex', name: 'codex', state: 'up_to_date', version: '0.20.0' },
              ],
            },
            capabilities: [
              { harness: 'claude', available: true },
              { harness: 'codex', available: true, version: '0.20.0' },
            ],
          }),
        );
      }
    });

    // Offline 404
    const missingSync = await app.inject({
      method: 'POST',
      url: '/api/runners/offline-runner/harnesses/sync',
      headers: { authorization: 'Bearer web-admin-key' },
      payload: { mode: 'update_all' },
    });
    expect(missingSync.statusCode).toBe(404);

    // Single-runner sync
    const singleSync = await app.inject({
      method: 'POST',
      url: '/api/runners/agent-runner-1/harnesses/sync',
      headers: { authorization: 'Bearer web-admin-key' },
      payload: { mode: 'update_all', force: true },
    });
    expect(singleSync.statusCode).toBe(200);
    expect(singleSync.json()).toMatchObject({
      ok: true,
      accepted: true,
      deferred: false,
      status: { state: 'idle' },
    });

    // Fleet sync skips gpu-only runner
    const fleetSync = await app.inject({
      method: 'POST',
      url: '/api/runners/harnesses/sync-all',
      headers: { authorization: 'Bearer web-admin-key' },
      payload: { mode: 'update_all' },
    });
    expect(fleetSync.statusCode).toBe(200);
    expect(fleetSync.json().results).toHaveLength(1);
    expect(fleetSync.json().results[0].runnerId).toBe('agent-runner-1');
    expect(gpuOnlyRunner.received.some((m) => m.type === 'sync_harnesses')).toBe(false);

    // Token override update pushes updated agentExecution & labels via sync_runner_state
    const patchTok = await app.inject({
      method: 'PATCH',
      url: `/api/runner-tokens/${createdToken.id}`,
      headers: { authorization: 'Bearer web-admin-key' },
      payload: {
        agentExecution: false,
        labels: ['gpu-host'],
      },
    });
    expect(patchTok.statusCode).toBe(200);

    await vi.waitFor(() => {
      const states = agentRunner.received.filter((m) => m.type === 'sync_runner_state');
      const last = states.at(-1);
      expect(last).toMatchObject({
        type: 'sync_runner_state',
        agentExecution: false,
        labels: ['gpu-host'],
      });
    });
  });

  it('spills over to lower-priority eligible runners when pinned/preferred runner is full, and queues FIFO when all are full', async () => {
    const { app, wsUrl } = await startHubApp();

    const primary = await connectTestRunner(wsUrl, {
      secret: 'legacy-shared-secret',
      runnerId: 'homelab-runner-1',
      role: 'pooled',
      priority: 200,
      maxConcurrentTurns: 1,
      capabilities: [{ harness: 'claude', available: true }],
    });
    const spillover = await connectTestRunner(wsUrl, {
      secret: 'legacy-shared-secret',
      runnerId: 'windows-pc-1',
      role: 'pooled',
      priority: 100,
      maxConcurrentTurns: 1,
      capabilities: [{ harness: 'claude', available: true }],
    });
    cleanups.push(() => primary.close(), () => spillover.close());

    await vi.waitFor(() => {
      expect(app.ctx.runnerHub.listRunners()).toHaveLength(2);
    });

    // Slot 1 goes to highest-priority primary
    const lease1 = await app.ctx.runnerHub.acquireRunnerSlot({
      sessionId: 'sess-spill',
      turnId: 'turn-1',
      harness: 'claude',
    });
    expect(lease1.runnerId).toBe('homelab-runner-1');

    // Slot 2 for the SAME pinned session spills over to windows-pc-1 because primary is full
    const lease2 = await app.ctx.runnerHub.acquireRunnerSlot({
      sessionId: 'sess-spill',
      turnId: 'turn-2',
      harness: 'claude',
    });
    expect(lease2.runnerId).toBe('windows-pc-1');

    // Slot 3 and Slot 4 queue FIFO when all eligible runners are at capacity
    const queuedNotices: Array<{ position: number; activeTurns: number; maxConcurrentTurns: number }> = [];
    const order: string[] = [];
    const wait3 = app.ctx.runnerHub
      .acquireRunnerSlot({
        sessionId: 'sess-3',
        turnId: 'turn-3',
        harness: 'claude',
        onQueued: (info) => {
          queuedNotices.push(info);
        },
      })
      .then((lease) => {
        order.push('turn-3');
        return lease;
      });
    const wait4 = app.ctx.runnerHub
      .acquireRunnerSlot({
        sessionId: 'sess-4',
        turnId: 'turn-4',
        harness: 'claude',
      })
      .then((lease) => {
        order.push('turn-4');
        return lease;
      });

    expect(queuedNotices).toEqual([
      { position: 1, activeTurns: 2, maxConcurrentTurns: 2 },
    ]);
    const listWhileQueued = app.ctx.runnerHub.listRunners();
    expect(listWhileQueued.find((r) => r.runnerId === 'homelab-runner-1')?.queuedTurns).toBe(2);

    // Release lease1 -> turn-3 wakes first (FIFO)
    lease1.release();
    const lease3 = await wait3;
    expect(lease3.runnerId).toBe('homelab-runner-1');
    expect(order).toEqual(['turn-3']);

    // Release lease2 -> turn-4 wakes second
    lease2.release();
    const lease4 = await wait4;
    expect(lease4.runnerId).toBe('windows-pc-1');
    expect(order).toEqual(['turn-3', 'turn-4']);

    lease3.release();
    lease4.release();

    // Missing harness fails fast without queueing
    await expect(
      app.ctx.runnerHub.acquireRunnerSlot({
        sessionId: 'sess-missing',
        turnId: 'turn-missing',
        harness: 'codex',
      }),
    ).rejects.toThrow();
  });

  it('persists PUT /api/runners/:runnerId/concurrency, pushes update_runner_config, and pumps queued waiters', async () => {
    const { app, wsUrl } = await startHubApp();

    let runner1 = await connectTestRunner(wsUrl, {
      secret: 'legacy-shared-secret',
      runnerId: 'homelab-runner-1',
      role: 'pooled',
      maxConcurrentTurns: 1,
      capabilities: [{ harness: 'claude', available: true }],
    });
    cleanups.push(() => runner1.close());

    await vi.waitFor(() => {
      expect(app.ctx.runnerHub.listRunners()).toHaveLength(1);
    });

    const lease1 = await app.ctx.runnerHub.acquireRunnerSlot({
      sessionId: 'sess-1',
      turnId: 'turn-1',
      harness: 'claude',
    });

    let waiterResolved = false;
    const wait2 = app.ctx.runnerHub
      .acquireRunnerSlot({
        sessionId: 'sess-2',
        turnId: 'turn-2',
        harness: 'claude',
      })
      .then((lease) => {
        waiterResolved = true;
        return lease;
      });

    expect(waiterResolved).toBe(false);

    // Raise concurrency from 1 to 2 via REST API -> pushes update_runner_config & wakes turn-2
    const updateRes = await app.inject({
      method: 'PUT',
      url: '/api/runners/homelab-runner-1/concurrency',
      headers: { authorization: 'Bearer web-admin-key' },
      payload: { maxConcurrentTurns: 2 },
    });
    expect(updateRes.statusCode).toBe(200);
    expect(updateRes.json().runner.maxConcurrentTurns).toBe(2);
    expect(updateRes.json().runner.reportedMaxConcurrentTurns).toBe(1);
    expect(updateRes.json().runner.maxConcurrentTurnsSource).toBe('server');

    const lease2 = await wait2;
    expect(waiterResolved).toBe(true);
    expect(lease2.runnerId).toBe('homelab-runner-1');

    await vi.waitFor(() => {
      expect(runner1.received).toContainEqual({
        type: 'update_runner_config',
        maxConcurrentTurns: 2,
      });
    });

    lease1.release();
    lease2.release();

    // Reconnecting runner receives persisted override automatically
    await runner1.close();
    runner1 = await connectTestRunner(wsUrl, {
      secret: 'legacy-shared-secret',
      runnerId: 'homelab-runner-1',
      role: 'pooled',
      maxConcurrentTurns: 1,
      capabilities: [{ harness: 'claude', available: true }],
    });

    await vi.waitFor(() => {
      expect(runner1.received).toContainEqual({
        type: 'update_runner_config',
        maxConcurrentTurns: 2,
      });
      const r = app.ctx.runnerHub.listRunners().find((x) => x.runnerId === 'homelab-runner-1');
      expect(r?.maxConcurrentTurns).toBe(2);
      expect(r?.maxConcurrentTurnsSource).toBe('server');
    });

    // Resetting to null restores reported default (1) and pushes update_runner_config
    const resetRes = await app.inject({
      method: 'PUT',
      url: '/api/runners/homelab-runner-1/concurrency',
      headers: { authorization: 'Bearer web-admin-key' },
      payload: { maxConcurrentTurns: null },
    });
    expect(resetRes.statusCode).toBe(200);
    expect(resetRes.json().runner.maxConcurrentTurns).toBe(1);
    expect(resetRes.json().runner.maxConcurrentTurnsSource).toBe('runner');
  });

  it('broadcasts the full managed fleet set (including empty clears) on update and reconnect', async () => {
    const { app, wsUrl } = await startHubApp();

    let runner = await connectTestRunner(wsUrl, {
      secret: 'legacy-shared-secret',
      runnerId: 'fleet-runner-1',
      role: 'pooled',
      capabilities: [{ harness: 'claude', available: true }],
    });
    cleanups.push(() => runner.close());

    await vi.waitFor(() => {
      expect(app.ctx.runnerHub.listRunners()).toHaveLength(1);
    });

    // Connect re-syncs the (empty) managed set so runners can reconcile any
    // previously applied keys back to boot values.
    await vi.waitFor(() => {
      expect(runner.received).toContainEqual({
        type: 'update_runner_config',
        fleetDefaults: {},
      });
    });

    app.ctx.runnerHub.updateFleetDefaults({
      worktreeTtlHours: 12,
      heartbeatIntervalMs: 30_000,
    });
    await vi.waitFor(() => {
      expect(runner.received).toContainEqual({
        type: 'update_runner_config',
        fleetDefaults: { worktreeTtlHours: 12, heartbeatIntervalMs: 30_000 },
      });
    });

    // Shrinking the set broadcasts the reduced full set; runners reconcile
    // keys that dropped out back to their boot values.
    app.ctx.runnerHub.updateFleetDefaults({ worktreeTtlHours: 12 });
    await vi.waitFor(() => {
      expect(runner.received).toContainEqual({
        type: 'update_runner_config',
        fleetDefaults: { worktreeTtlHours: 12 },
      });
    });

    // Resetting to the empty set still broadcasts (previously skipped when
    // the managed map became empty, leaving runners stuck on stale overrides).
    app.ctx.runnerHub.updateFleetDefaults({});
    expect(app.ctx.runnerHub.getFleetDefaults()).toEqual({});
    await vi.waitFor(() => {
      expect(runner.received).toContainEqual({
        type: 'update_runner_config',
        fleetDefaults: {},
      });
    });

    // Reconnecting runners receive the current (empty) managed set.
    await runner.close();
    runner = await connectTestRunner(wsUrl, {
      secret: 'legacy-shared-secret',
      runnerId: 'fleet-runner-1',
      role: 'pooled',
      capabilities: [{ harness: 'claude', available: true }],
    });
    cleanups.push(() => runner.close());
    await vi.waitFor(() => {
      expect(runner.received).toContainEqual({
        type: 'update_runner_config',
        fleetDefaults: {},
      });
    });
  });

  it('rejects runner ID hijacking by a different credential with 4409', async () => {
    const app = await buildApp({
      config: loadConfig(
        {
          NODE_ENV: 'test',
          MASTER_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
          STATIC_API_KEY: 'web-admin-key',
          RUNNER_TOKENS: 'tok-a:secret-alpha,tok-b:secret-beta',
        },
        { warn: () => {} },
      ),
    });
    cleanups.push(() => app.close());

    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address() as AddressInfo;
    const wsUrl = `ws://127.0.0.1:${address.port}/ws/runner`;

    const runnerA = await connectTestRunner(wsUrl, {
      secret: 'secret-alpha',
      runnerId: 'shared-id',
      role: 'pooled',
      capabilities: [{ harness: 'claude', available: true }],
    });
    cleanups.push(() => runnerA.close());

    await vi.waitFor(() => {
      expect(app.ctx.runnerHub.listRunners()).toHaveLength(1);
    });

    const hijackClose = await new Promise<{ code: number; reason: string }>((resolve, reject) => {
      const ws = new WebSocket(wsUrl, { headers: { 'x-runner-secret': 'secret-beta' } });
      ws.once('open', () => {
        ws.send(
          JSON.stringify({
            type: 'runner_hello',
            runnerId: 'shared-id',
            hostname: 'evil-host',
            platform: 'linux',
            version: '3.0.0',
            role: 'pooled',
            labels: [],
            capabilities: [{ harness: 'claude', available: true }],
            activeTurnIds: [],
            timestamp: new Date().toISOString(),
          }),
        );
      });
      ws.once('close', (code, reason) => resolve({ code, reason: reason.toString() }));
      ws.once('error', reject);
    });

    expect(hijackClose.code).toBe(4409);
    const active = app.ctx.runnerHub.listRunners();
    expect(active).toHaveLength(1);
    expect(active[0]?.authTokenId).toBe('tok-a');
  });

  it('rejects ?secret= query param when allowQuerySecret is false and fails closed when DB tokens exist', async () => {
    const key = randomBytes(32).toString('hex');
    const app = await buildApp({
      config: loadConfig(
        {
          NODE_ENV: 'production',
          MASTER_ENCRYPTION_KEY: key,
          STATIC_API_KEY: 'prod-admin',
          RUNNER_SHARED_SECRET: 'prod-runner-secret',
        },
        { warn: () => {} },
      ),
      logger: false,
    });
    cleanups.push(() => app.close());

    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address() as AddressInfo;

    const queryAttempt = await new Promise<number>((resolve) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${address.port}/ws/runner?secret=prod-runner-secret`,
      );
      ws.once('close', (code) => resolve(code));
    });
    expect(queryAttempt).toBe(4401);

    // Startup status also rejects ?secret= in production.
    const statusRes = await app.inject({
      method: 'POST',
      url: '/api/runners/startup-status?secret=prod-runner-secret',
      payload: { runnerId: 'r1', stage: 'initializing' },
    });
    expect(statusRes.statusCode).toBe(401);

    // Fail-closed when env secrets are empty but DB runner tokens exist.
    const hubApp = await buildApp({
      config: loadConfig(
        {
          NODE_ENV: 'test',
          MASTER_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
          STATIC_API_KEY: 'web-admin-key',
        },
        { warn: () => {} },
      ),
    });
    cleanups.push(() => hubApp.close());
    await hubApp.ctx.runnerTokenStore.create('db-runner');
    await hubApp.listen({ host: '127.0.0.1', port: 0 });
    const hubAddr = hubApp.server.address() as AddressInfo;
    const unauthWs = await new Promise<number>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${hubAddr.port}/ws/runner`);
      ws.once('close', (code) => resolve(code));
    });
    expect(unauthWs).toBe(4401);
  });

  it('skips auth vault hello sync for Strata-only runners (agentExecution: false)', async () => {
    const app = await buildApp({
      config: loadConfig(
        {
          NODE_ENV: 'test',
          MASTER_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
          STATIC_API_KEY: 'web-admin-key',
          RUNNER_SHARED_SECRET: 'vault-secret',
        },
        { warn: () => {} },
      ),
    });
    cleanups.push(() => app.close());
    const listSpy = vi.spyOn(app.ctx.cliAuthVaultStore, 'listMetadata');

    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address() as AddressInfo;
    const wsUrl = `ws://127.0.0.1:${address.port}/ws/runner`;

    const runner = await connectTestRunner(wsUrl, {
      secret: 'vault-secret',
      runnerId: 'gpu-only-1',
      role: 'pooled',
      agentExecution: false,
      capabilities: [],
    });
    cleanups.push(() => runner.close());

    await vi.waitFor(() => {
      expect(app.ctx.runnerHub.listRunners()).toHaveLength(1);
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(listSpy).not.toHaveBeenCalled();
  });
});

describe('RunnerHub explicit runner targeting (role:pooled and runner:<id> hard pins)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  async function startTargetingHub() {
    const config = loadConfig({
      NODE_ENV: 'test',
      STATIC_API_KEY: 'web-admin-key',
      RUNNER_SHARED_SECRET: 'legacy-shared-secret',
      MASTER_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
    });
    const app = await buildApp({
      config,
      openRouterPoller: new OpenRouterBalancePoller({ fetchFn: async () => new Response('{}') }),
      startShipPoller: false,
      logger: false,
    });
    await app.listen({ host: '127.0.0.1', port: 0 });
    const addr = app.server.address() as AddressInfo;
    cleanups.push(() => app.close());
    return { app, wsUrl: `ws://127.0.0.1:${addr.port}/ws/runner` };
  }

  it('hard-pins dispatchTurn to runner:<id>, bypassing the dedicated gate and never falling back', async () => {
    const { app, wsUrl } = await startTargetingHub();

    const pooledHigh = await connectTestRunner(wsUrl, {
      secret: 'legacy-shared-secret',
      runnerId: 'pooled-high',
      role: 'pooled',
      priority: 900,
      diskFreeMb: 50_000,
    });
    const desktop = await connectTestRunner(wsUrl, {
      secret: 'legacy-shared-secret',
      runnerId: 'chris-desktop',
      role: 'local',
      labels: ['godot', 'windows'],
      priority: 10,
      dedicated: true,
      diskFreeMb: 50_000,
    });
    cleanups.push(() => pooledHigh.close(), () => desktop.close());
    await vi.waitFor(() => {
      expect(app.ctx.runnerHub.listRunners()).toHaveLength(2);
    });

    // Auto routing skips the dedicated desktop even though it is connected.
    const auto = await app.ctx.runnerHub.dispatchTurn(makeDispatchInput({ useWorktrees: false }));
    expect(auto.finalText).toBe('ok from pooled-high');

    // An explicit pin overrides the dedicated (label-only) gate and hard-pins.
    const pinned = await app.ctx.runnerHub.dispatchTurn(
      makeDispatchInput({ useWorktrees: false }),
      { preferredRunner: 'runner:chris-desktop' },
    );
    expect(pinned.finalText).toBe('ok from chris-desktop');
    // pooled-high still only has the Auto turn; it never received pinned work.
    expect(pooledHigh.received.filter((m) => m.type === 'dispatch_turn')).toHaveLength(1);

    // An offline pin fails fast with target_unavailable naming the runner —
    // no silent fallback to the healthy pooled runner.
    await expect(
      app.ctx.runnerHub.dispatchTurn(
        makeDispatchInput({ useWorktrees: false }),
        { preferredRunner: 'runner:ghost-desktop' },
      ),
    ).rejects.toMatchObject({
      name: 'RunnerUnavailableError',
      reason: 'target_unavailable',
      message: 'Targeted runner "ghost-desktop" is offline',
    });
    expect(pooledHigh.received.filter((m) => m.type === 'dispatch_turn')).toHaveLength(1);
  });

  it('reports exact target_unavailable diagnostics for Strata-only, label, harness, and disk mismatches', async () => {
    const { app, wsUrl } = await startTargetingHub();

    const strataOnly = await connectTestRunner(wsUrl, {
      secret: 'legacy-shared-secret',
      runnerId: 'strata-box',
      agentExecution: false,
      diskFreeMb: 50_000,
    });
    const noLabels = await connectTestRunner(wsUrl, {
      secret: 'legacy-shared-secret',
      runnerId: 'plain-box',
      labels: ['linux'],
      diskFreeMb: 50_000,
    });
    const codexOnly = await connectTestRunner(wsUrl, {
      secret: 'legacy-shared-secret',
      runnerId: 'codex-box',
      capabilities: [{ harness: 'codex', available: true }],
      diskFreeMb: 50_000,
    });
    const lowDisk = await connectTestRunner(wsUrl, {
      secret: 'legacy-shared-secret',
      runnerId: 'low-disk-box',
      diskFreeMb: 100,
    });
    cleanups.push(
      () => strataOnly.close(),
      () => noLabels.close(),
      () => codexOnly.close(),
      () => lowDisk.close(),
    );
    await vi.waitFor(() => {
      expect(app.ctx.runnerHub.listRunners()).toHaveLength(4);
    });

    const expectTargetError = (
      preferredRunner: string,
      input: Record<string, unknown>,
      message: string,
    ) =>
      expect(
        app.ctx.runnerHub.dispatchTurn(makeDispatchInput(input), { preferredRunner }),
      ).rejects.toMatchObject({
        name: 'RunnerUnavailableError',
        reason: 'target_unavailable',
        message,
      });

    await expectTargetError(
      'runner:strata-box',
      { useWorktrees: false },
      'Targeted runner "strata-box" is Strata-only (agent execution disabled)',
    );
    await expectTargetError(
      'runner:plain-box',
      { useWorktrees: false, requiredLabels: ['godot', 'windows'] },
      'Targeted runner "plain-box" is missing required labels [godot, windows]',
    );
    await expectTargetError(
      'runner:codex-box',
      { useWorktrees: false },
      'Targeted runner "codex-box" does not support harness "claude" — available: [codex]',
    );
    await expectTargetError(
      'runner:low-disk-box',
      {},
      'Targeted runner "low-disk-box" has insufficient free disk space (needs 2048 MB)',
    );
  });

  it('queues on the targeted runner when it is at capacity and releases to the waiter', async () => {
    const { app, wsUrl } = await startTargetingHub();

    const busy = await connectTestRunner(wsUrl, {
      secret: 'legacy-shared-secret',
      runnerId: 'busy-box',
      maxConcurrentTurns: 1,
      diskFreeMb: 50_000,
    });
    const idleOther = await connectTestRunner(wsUrl, {
      secret: 'legacy-shared-secret',
      runnerId: 'idle-other',
      priority: 900,
      diskFreeMb: 50_000,
    });
    cleanups.push(() => busy.close(), () => idleOther.close());
    await vi.waitFor(() => {
      expect(app.ctx.runnerHub.listRunners()).toHaveLength(2);
    });

    const lease1 = await app.ctx.runnerHub.acquireRunnerSlot({
      sessionId: 'sess-cap-1',
      turnId: 'turn-cap-1',
      preferredRunner: 'runner:busy-box',
    });
    expect(lease1.runnerId).toBe('busy-box');

    // busy-box is saturated: the target queues instead of spilling to idle-other.
    const queuedNotices: number[] = [];
    const wait2 = app.ctx.runnerHub
      .acquireRunnerSlot({
        sessionId: 'sess-cap-2',
        turnId: 'turn-cap-2',
        preferredRunner: 'runner:busy-box',
        onQueued: (info) => queuedNotices.push(info.position),
      })
      .then((lease) => lease.runnerId);

    await vi.waitFor(() => {
      expect(queuedNotices).toEqual([1]);
    });
    expect(app.ctx.runnerHub.listRunners().find((r) => r.runnerId === 'idle-other')).toMatchObject({
      queuedTurns: 0,
    });

    lease1.release();
    await expect(wait2).resolves.toBe('busy-box');
  });

  it('fails fast with a pool-scoped target_unavailable when no pooled runner is online', async () => {
    const { app, wsUrl } = await startTargetingHub();

    const localOnly = await connectTestRunner(wsUrl, {
      secret: 'legacy-shared-secret',
      runnerId: 'local-box',
      role: 'local',
      priority: 900,
      diskFreeMb: 50_000,
    });
    cleanups.push(() => localOnly.close());
    await vi.waitFor(() => {
      expect(app.ctx.runnerHub.listRunners()).toHaveLength(1);
    });

    // role:pooled never falls back to a healthy local runner.
    await expect(
      app.ctx.runnerHub.dispatchTurn(makeDispatchInput({ useWorktrees: false }), {
        preferredRunner: 'role:pooled',
      }),
    ).rejects.toMatchObject({
      name: 'RunnerUnavailableError',
      reason: 'target_unavailable',
      message: 'No online pooled runner available',
    });
    expect(localOnly.received.filter((m) => m.type === 'dispatch_turn')).toHaveLength(0);
  });

  it('routes role:pooled to pooled runners only and reuses the pooled soft pin', async () => {
    const { app, wsUrl } = await startTargetingHub();

    const pooledA = await connectTestRunner(wsUrl, {
      secret: 'legacy-shared-secret',
      runnerId: 'pooled-a',
      role: 'pooled',
      priority: 100,
      diskFreeMb: 50_000,
    });
    const pooledB = await connectTestRunner(wsUrl, {
      secret: 'legacy-shared-secret',
      runnerId: 'pooled-b',
      role: 'pooled',
      priority: 50,
      diskFreeMb: 50_000,
    });
    const localBox = await connectTestRunner(wsUrl, {
      secret: 'legacy-shared-secret',
      runnerId: 'local-preferred',
      role: 'local',
      priority: 1000,
      diskFreeMb: 50_000,
    });
    cleanups.push(() => pooledA.close(), () => pooledB.close(), () => localBox.close());
    await vi.waitFor(() => {
      expect(app.ctx.runnerHub.listRunners()).toHaveLength(3);
    });

    // The local runner has the highest priority but role:pooled excludes it.
    const first = await app.ctx.runnerHub.dispatchTurn(
      makeDispatchInput({ sessionId: 'sess-role-pin', useWorktrees: false }),
      { preferredRunner: 'role:pooled' },
    );
    expect(first.finalText).toBe('ok from pooled-a');
    expect(localBox.received.filter((m) => m.type === 'dispatch_turn')).toHaveLength(0);

    // The soft pin now points at pooled-a, which still satisfies role:pooled,
    // so the next turn reuses it for worktree locality even though pooled-b exists.
    const second = await app.ctx.runnerHub.dispatchTurn(
      makeDispatchInput({ sessionId: 'sess-role-pin', useWorktrees: false }),
      { preferredRunner: 'role:pooled' },
    );
    expect(second.finalText).toBe('ok from pooled-a');
  });

  it('scopes getAvailableHarnesses and hasOnlineRunner to the preferred target', async () => {
    const { app, wsUrl } = await startTargetingHub();

    const claudePooled = await connectTestRunner(wsUrl, {
      secret: 'legacy-shared-secret',
      runnerId: 'claude-pooled',
      role: 'pooled',
      capabilities: [{ harness: 'claude', available: true }],
      diskFreeMb: 50_000,
    });
    const codexLocal = await connectTestRunner(wsUrl, {
      secret: 'legacy-shared-secret',
      runnerId: 'codex-local',
      role: 'local',
      priority: 900,
      capabilities: [{ harness: 'codex', available: true }],
      diskFreeMb: 50_000,
    });
    cleanups.push(() => claudePooled.close(), () => codexLocal.close());
    await vi.waitFor(() => {
      expect(app.ctx.runnerHub.listRunners()).toHaveLength(2);
    });

    const hub = app.ctx.runnerHub;
    expect(hub.getAvailableHarnesses?.([], 'role:pooled')).toEqual(new Set(['claude']));
    expect(hub.getAvailableHarnesses?.([], 'runner:codex-local')).toEqual(new Set(['codex']));
    expect(hub.getAvailableHarnesses?.([], 'runner:nope')).toBeNull();
    // Unscoped behavior is unchanged: both harnesses are available fleet-wide.
    expect(hub.getAvailableHarnesses?.()).toEqual(new Set(['claude', 'codex']));
    expect(hub.hasOnlineRunner(undefined, [], 'role:pooled')).toBe(true);
    expect(hub.hasOnlineRunner('gemini', [], 'role:pooled')).toBe(false);
  });

  it('honors preferredRunner on diff/ship/prepareBranch RPCs and strips it from wire frames', async () => {
    const { app, wsUrl } = await startTargetingHub();

    const winBox = await connectTestRunner(wsUrl, {
      secret: 'legacy-shared-secret',
      runnerId: 'win-box',
      role: 'local',
      priority: 10,
      diskFreeMb: 50_000,
    });
    const linuxHigh = await connectTestRunner(wsUrl, {
      secret: 'legacy-shared-secret',
      runnerId: 'linux-high',
      role: 'pooled',
      priority: 900,
      diskFreeMb: 50_000,
    });
    // Answer prepare_branch so the RPC resolves instead of timing out.
    winBox.ws.on('message', (raw) => {
      const parsed = JSON.parse(raw.toString('utf8')) as { type: string; requestId: string };
      if (parsed.type === 'prepare_branch') {
        winBox.ws.send(
          JSON.stringify({
            type: 'branch_prepared_result',
            requestId: parsed.requestId,
            sessionId: 'sess-rpc-target',
            branchName: 'agentmesh/sess-rpc-target-fix',
            worktreePath: '/workspaces/sessions/sess-rpc-target',
          }),
        );
      }
    });
    cleanups.push(() => winBox.close(), () => linuxHigh.close());
    await vi.waitFor(() => {
      expect(app.ctx.runnerHub.listRunners()).toHaveLength(2);
    });

    const hub = app.ctx.runnerHub;
    const diffRes = await hub.requestDiff({
      sessionId: 'sess-rpc-target',
      worktreePath: '/workspaces/sessions/sess-rpc-target',
      baseBranch: 'main',
      preferredRunner: 'runner:win-box',
    });
    expect(diffRes.patch).toBe('diff from win-box');

    const pushRes = await hub.requestShipAction({
      shipRunId: 'ship-target-1',
      sessionId: 'sess-rpc-target',
      worktreePath: '/workspaces/sessions/sess-rpc-target',
      repoRemoteUrl: 'https://github.com/acme/game.git',
      branchName: 'agentmesh/sess-rpc-target',
      baseBranch: 'main',
      action: 'push',
      preferredRunner: 'runner:win-box',
    });
    expect(JSON.parse(pushRes.stdout)).toMatchObject({ runnerId: 'win-box', action: 'push' });

    const branchRes = await hub.prepareBranch(
      {
        sessionId: 'sess-rpc-target',
        worktreePath: '/workspaces/sessions/sess-rpc-target',
        repoRemoteUrl: 'https://github.com/acme/game.git',
        baseBranch: 'agentmesh/sess-rpc-target',
        newBranchName: 'agentmesh/sess-rpc-target-fix',
        useWorktrees: true,
        preferredRunner: 'runner:win-box',
      },
      5_000,
    );
    expect(branchRes.branchName).toBe('agentmesh/sess-rpc-target-fix');

    // preferredRunner is a control-plane-only hint: it never reaches the wire.
    for (const frame of [...winBox.received, ...linuxHigh.received]) {
      expect(frame).not.toHaveProperty('preferredRunner');
    }
    expect(winBox.received.filter((m) => m.type === 'request_diff')).toHaveLength(1);
    expect(winBox.received.filter((m) => m.type === 'request_ship_action')).toHaveLength(1);
    expect(winBox.received.filter((m) => m.type === 'prepare_branch')).toHaveLength(1);
    expect(linuxHigh.received.filter((m) => m.type === 'request_diff')).toHaveLength(0);

    // An offline target on diff fails fast naming the runner.
    await expect(
      hub.requestDiff({
        sessionId: 'sess-rpc-target',
        worktreePath: '/workspaces/sessions/sess-rpc-target',
        baseBranch: 'main',
        preferredRunner: 'runner:ghost-box',
      }),
    ).rejects.toMatchObject({
      name: 'RunnerUnavailableError',
      reason: 'target_unavailable',
      message: 'Targeted runner "ghost-box" is offline',
    });
  });

  it('clearSessionRunner drops the stale soft pin and a violating pre-selected runnerId is rejected', async () => {
    const { app, wsUrl } = await startTargetingHub();

    const winBox = await connectTestRunner(wsUrl, {
      secret: 'legacy-shared-secret',
      runnerId: 'win-box-pin',
      role: 'local',
      priority: 10,
      diskFreeMb: 50_000,
    });
    cleanups.push(() => winBox.close());
    await vi.waitFor(() => {
      expect(app.ctx.runnerHub.listRunners()).toHaveLength(1);
    });

    await app.ctx.runnerHub.dispatchTurn(
      makeDispatchInput({ sessionId: 'sess-clear-pin', useWorktrees: false }),
    );
    expect(app.ctx.runnerHub.getLastRunnerForSession?.('sess-clear-pin')).toBe('win-box-pin');

    app.ctx.runnerHub.clearSessionRunner?.('sess-clear-pin');
    // After clearing, a pooled-only target must not be shadowed by the old pin.
    const pooled = await connectTestRunner(wsUrl, {
      secret: 'legacy-shared-secret',
      runnerId: 'pooled-clear',
      role: 'pooled',
      priority: 900,
      diskFreeMb: 50_000,
    });
    cleanups.push(() => pooled.close());
    await vi.waitFor(() => {
      expect(app.ctx.runnerHub.listRunners()).toHaveLength(2);
    });

    const diffRes = await app.ctx.runnerHub.requestDiff({
      sessionId: 'sess-clear-pin',
      worktreePath: '/workspaces/sessions/sess-clear-pin',
      baseBranch: 'main',
      preferredRunner: 'role:pooled',
    });
    expect(diffRes.patch).toBe('diff from pooled-clear');

    // A pre-selected runnerId that violates the target is rejected in favor of the target.
    const result = await app.ctx.runnerHub.dispatchTurn(
      makeDispatchInput({ sessionId: 'sess-clear-pin', useWorktrees: false }),
      { runnerId: 'win-box-pin', preferredRunner: 'runner:pooled-clear' },
    );
    expect(result.finalText).toBe('ok from pooled-clear');
  });
});
