import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { CompanionProbeSpec, HarnessType, RunnerCapability } from '@agentmesh/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HarnessManager } from './harness-manager.js';

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function makeTempStateRoot(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-mgr-'));
  tempDirs.push(dir);
  return dir;
}

describe('HarnessManager', () => {
  it('installs only missing harnesses during ensure_missing and publishes refreshed capabilities', async () => {
    const stateRoot = await makeTempStateRoot();
    let caps: RunnerCapability[] = [
      { harness: 'claude', available: true, version: '2.0.0', binaryPath: '/usr/local/bin/claude' },
      { harness: 'codex', available: false },
      { harness: 'copilot', available: true, version: '1.1.0', binaryPath: '/usr/local/bin/copilot' },
      { harness: 'agy', available: false },
    ];
    const installed: HarnessType[] = [];
    const statusSnapshots: string[] = [];

    const manager = new HarnessManager({
      stateRoot,
      enabled: true,
      updateIntervalHours: 24,
      startupDelayMs: 0,
      syncTimeoutMs: 60_000,
      agentExecution: true,
      labels: ['linux'],
      allowDbCompanions: false,
      platform: 'linux',
      homeDir: stateRoot,
      getActiveTurnCount: () => 0,
      getCapabilities: () => caps,
      refreshCapabilities: async () => caps,
      getSyncedCompanions: () => [],
      isCompanionPermitted: () => true,
      onStatusChange: (status) => {
        statusSnapshots.push(`${status.state}:${status.currentTarget ?? ''}`);
      },
      syncCliAuthStateImpl: async () => undefined,
      installHarnessImpl: async (opts) => {
        installed.push(opts.harness);
        caps = caps.map((c) =>
          c.harness === opts.harness
            ? { harness: opts.harness, available: true, version: '9.9.9', binaryPath: `/bin/${opts.harness}` }
            : c,
        );
        return { ok: true, method: 'npm', exitCode: 0, output: 'ok' };
      },
    });

    const outcome = await manager.syncNow({ mode: 'ensure_missing', force: false });
    expect(outcome.ok).toBe(true);
    expect(outcome.deferred).toBe(false);
    expect(installed).toEqual(['agy', 'codex']);
    expect(statusSnapshots.some((s) => s === 'running:codex')).toBe(true);
    expect(statusSnapshots.at(-1)).toBe('idle:');
    expect(outcome.status.items.find((i) => i.id === 'codex')?.version).toBe('9.9.9');
  });

  it('defers when turns are active, resumes on notifyIdle, and preempts mid-batch when a turn starts', async () => {
    const stateRoot = await makeTempStateRoot();
    let activeTurns = 1;
    let caps: RunnerCapability[] = [
      { harness: 'claude', available: false },
      { harness: 'codex', available: false },
      { harness: 'copilot', available: true, version: '1.0.0' },
      { harness: 'agy', available: true, version: '1.0.0' },
    ];
    const installed: HarnessType[] = [];

    const manager = new HarnessManager({
      stateRoot,
      enabled: true,
      updateIntervalHours: 24,
      startupDelayMs: 0,
      syncTimeoutMs: 60_000,
      agentExecution: true,
      labels: [],
      allowDbCompanions: false,
      platform: 'linux',
      homeDir: stateRoot,
      getActiveTurnCount: () => activeTurns,
      getCapabilities: () => caps,
      refreshCapabilities: async () => caps,
      getSyncedCompanions: () => [],
      isCompanionPermitted: () => true,
      syncCliAuthStateImpl: async () => undefined,
      installHarnessImpl: async (opts) => {
        installed.push(opts.harness);
        caps = caps.map((c) =>
          c.harness === opts.harness ? { harness: opts.harness, available: true } : c,
        );
        // Simulate a new turn arriving right after claude installs
        if (opts.harness === 'claude') {
          activeTurns = 1;
        }
        return { ok: true, method: 'native', exitCode: 0, output: 'ok' };
      },
    });

    // Deferred while turn active
    const deferredOutcome = await manager.syncNow({ mode: 'ensure_missing', force: false });
    expect(deferredOutcome.deferred).toBe(true);
    expect(deferredOutcome.status.state).toBe('deferred');
    expect(installed).toEqual([]);

    // Turn finishes -> resumes automatically, installs claude, then preempts before codex!
    activeTurns = 0;
    manager.notifyIdle();
    await vi.waitFor(() => {
      expect(installed).toEqual(['claude']);
      expect(manager.getStatus().state).toBe('deferred');
    });

    // Second turn finishes -> finishes codex
    activeTurns = 0;
    manager.notifyIdle();
    await vi.waitFor(() => {
      expect(installed).toEqual(['claude', 'codex']);
      expect(manager.getStatus().state).toBe('idle');
    });
  });

  it('skips GPU-only runners and auto-syncs when token override flips agentExecution to true', async () => {
    const stateRoot = await makeTempStateRoot();
    let caps: RunnerCapability[] = [{ harness: 'claude', available: false }];
    const installed: HarnessType[] = [];

    const manager = new HarnessManager({
      stateRoot,
      enabled: true,
      updateIntervalHours: 24,
      startupDelayMs: 0,
      syncTimeoutMs: 60_000,
      agentExecution: false,
      labels: ['gpu'],
      allowDbCompanions: false,
      platform: 'linux',
      homeDir: stateRoot,
      getActiveTurnCount: () => 0,
      getCapabilities: () => caps,
      refreshCapabilities: async () => caps,
      getSyncedCompanions: () => [],
      isCompanionPermitted: () => true,
      syncCliAuthStateImpl: async () => undefined,
      installHarnessImpl: async (opts) => {
        installed.push(opts.harness);
        caps = [{ harness: opts.harness, available: true }];
        return { ok: true, method: 'native', exitCode: 0, output: 'ok' };
      },
    });

    const gpuOutcome = await manager.syncNow({ mode: 'ensure_missing' });
    expect(gpuOutcome.accepted).toBe(false);
    expect(gpuOutcome.status.state).toBe('disabled');
    expect(gpuOutcome.status.reason).toBe('gpu_only');
    expect(installed).toEqual([]);

    manager.setRunnerState({ agentExecution: true });
    await vi.waitFor(() => {
      expect(installed).toContain('claude');
      expect(manager.getStatus().enabled).toBe(true);
    });
  });

  it('filters companions by requiredRunnerLabels and applies exponential backoff on unreachable failures', async () => {
    const stateRoot = await makeTempStateRoot();
    let nowMs = Date.parse('2026-12-16T00:00:00.000Z');
    const companions: CompanionProbeSpec[] = [
      {
        id: 'comp-aip',
        name: 'aip',
        binary: 'aip',
        installCommand: 'curl -fsSL https://aip.internal/install.sh | bash',
        requiredRunnerLabels: ['Tailscale'],
        stateDirs: ['.aip'],
      },
      {
        id: 'comp-corp',
        name: 'corp-cli',
        binary: 'corpcli',
        installCommand: 'curl -fsSL https://corp.internal/install.sh | bash',
        requiredRunnerLabels: ['corp-vpn'],
        stateDirs: [],
      },
    ];

    let aipCalls = 0;
    const manager = new HarnessManager({
      stateRoot,
      enabled: true,
      updateIntervalHours: 24,
      startupDelayMs: 0,
      syncTimeoutMs: 60_000,
      agentExecution: true,
      labels: ['tailscale'], // matches 'Tailscale' case-insensitively, missing 'corp-vpn'
      allowDbCompanions: true,
      platform: 'linux',
      homeDir: stateRoot,
      now: () => nowMs,
      getActiveTurnCount: () => 0,
      getCapabilities: () => [
        { harness: 'claude', available: true },
        { harness: 'codex', available: true },
        { harness: 'copilot', available: true },
        { harness: 'agy', available: true },
      ],
      refreshCapabilities: async () => [
        { harness: 'claude', available: true },
        { harness: 'codex', available: true },
        { harness: 'copilot', available: true },
        { harness: 'agy', available: true },
      ],
      getSyncedCompanions: () => companions,
      isCompanionPermitted: () => true,
      isCompanionBinaryAvailableImpl: async () => false,
      installCompanionImpl: async (opts) => {
        if (opts.name === 'aip') {
          aipCalls += 1;
          return {
            ok: false,
            unreachable: true,
            exitCode: 6,
            output: '',
            error: 'DNS lookup failed (exit 6)',
          };
        }
        return { ok: true, exitCode: 0, output: 'ok' };
      },
    });

    const first = await manager.syncNow({ mode: 'ensure_missing', force: false });
    expect(first.ok).toBe(true); // unreachable is soft, not a hard failure
    expect(aipCalls).toBe(1);

    const aipItem = first.status.items.find((i) => i.id === 'comp-aip');
    const corpItem = first.status.items.find((i) => i.id === 'comp-corp');
    expect(aipItem?.state).toBe('unreachable');
    expect(aipItem?.nextRetryAt).toBe('2026-12-16T01:00:00.000Z'); // +1h
    expect(corpItem?.state).toBe('skipped');

    // Within 1h backoff window -> skipped quietly without calling installer
    nowMs += 30 * 60 * 1000;
    await manager.syncNow({ mode: 'ensure_missing', force: false });
    expect(aipCalls).toBe(1);

    // Past 1h window -> retries and increases backoff to 4h
    nowMs += 31 * 60 * 1000;
    const second = await manager.syncNow({ mode: 'ensure_missing', force: false });
    expect(aipCalls).toBe(2);
    expect(second.status.items.find((i) => i.id === 'comp-aip')?.nextRetryAt).toBe(
      new Date(nowMs + 4 * 3600_000).toISOString(),
    );

    // Reconnect reset or force: true bypasses backoff
    manager.resetReachabilityBackoff();
    await manager.syncNow({ mode: 'ensure_missing', force: false });
    expect(aipCalls).toBe(3);

    // Persisted state round-trip
    const allAvailable: RunnerCapability[] = [
      { harness: 'agy', available: true },
      { harness: 'copilot', available: true },
      { harness: 'claude', available: true },
      { harness: 'codex', available: true },
    ];
    const reloaded = new HarnessManager({
      stateRoot,
      enabled: true,
      updateIntervalHours: 24,
      startupDelayMs: 0,
      syncTimeoutMs: 60_000,
      agentExecution: true,
      labels: ['tailscale'],
      allowDbCompanions: true,
      platform: 'linux',
      homeDir: stateRoot,
      now: () => nowMs,
      getActiveTurnCount: () => 0,
      getCapabilities: () => allAvailable,
      refreshCapabilities: async () => allAvailable,
      getSyncedCompanions: () => companions,
      isCompanionPermitted: () => true,
      isCompanionBinaryAvailableImpl: async () => false,
      installHarnessImpl: async () => ({ ok: true, method: 'npm', exitCode: 0, output: 'ok' }),
      installCompanionImpl: async () => ({ ok: true, exitCode: 0, output: 'ok' }),
    });
    const res = await reloaded.syncNow({ mode: 'ensure_missing', force: false });
    // Still inside 12h backoff window persisted on disk!
    expect(res.status.items.find((i) => i.id === 'comp-aip')?.state).toBe('unreachable');
  });

  it('runs 24h periodic updates when update_all interval has elapsed', async () => {
    const stateRoot = await makeTempStateRoot();
    let nowMs = Date.parse('2026-12-16T00:00:00.000Z');
    const updated: string[] = [];

    const manager = new HarnessManager({
      stateRoot,
      enabled: true,
      updateIntervalHours: 24,
      startupDelayMs: 0,
      syncTimeoutMs: 60_000,
      agentExecution: true,
      labels: [],
      allowDbCompanions: false,
      platform: 'linux',
      homeDir: stateRoot,
      now: () => nowMs,
      getActiveTurnCount: () => 0,
      getCapabilities: () => [
        { harness: 'claude', available: true },
        { harness: 'codex', available: true },
        { harness: 'copilot', available: true },
        { harness: 'agy', available: true },
      ],
      refreshCapabilities: async () => [
        { harness: 'claude', available: true },
        { harness: 'codex', available: true },
        { harness: 'copilot', available: true },
        { harness: 'agy', available: true },
      ],
      getSyncedCompanions: () => [],
      isCompanionPermitted: () => true,
      syncCliAuthStateImpl: async () => undefined,
      installHarnessImpl: async (opts) => {
        updated.push(`${opts.harness}:${opts.action}`);
        return { ok: true, method: 'npm', exitCode: 0, output: 'ok' };
      },
    });

    // First update_all runs because nothing was ever updated
    await manager.syncNow({ mode: 'update_all', force: false });
    expect(updated).toEqual(['agy:update', 'copilot:update', 'claude:update', 'codex:update']);

    // Immediate non-forced update_all skips recently updated items
    updated.length = 0;
    await manager.syncNow({ mode: 'update_all', force: false });
    expect(updated).toEqual([]);

    // After 24h+, updates run again
    nowMs += 25 * 3600_000;
    await manager.syncNow({ mode: 'update_all', force: false });
    expect(updated).toEqual(['agy:update', 'copilot:update', 'claude:update', 'codex:update']);
  });

  it('acknowledges startSync immediately while installations run in background', async () => {
    const stateRoot = await makeTempStateRoot();
    let releaseInstall!: () => void;
    const installGate = new Promise<void>((resolve) => {
      releaseInstall = resolve;
    });
    const caps: RunnerCapability[] = [
      { harness: 'agy', available: false },
      { harness: 'copilot', available: true },
      { harness: 'claude', available: true },
      { harness: 'codex', available: true },
    ];
    const states: string[] = [];

    const manager = new HarnessManager({
      stateRoot,
      enabled: true,
      updateIntervalHours: 24,
      startupDelayMs: 0,
      syncTimeoutMs: 60_000,
      agentExecution: true,
      labels: [],
      allowDbCompanions: false,
      platform: 'linux',
      homeDir: stateRoot,
      getActiveTurnCount: () => 0,
      getCapabilities: () => caps,
      refreshCapabilities: async () => caps,
      getSyncedCompanions: () => [],
      isCompanionPermitted: () => true,
      syncCliAuthStateImpl: async () => undefined,
      onStatusChange: (status) => {
        states.push(status.state);
      },
      installHarnessImpl: async () => {
        await installGate;
        return { ok: true, method: 'native', exitCode: 0, output: 'ok' };
      },
    });

    const outcome = await manager.startSync({ mode: 'ensure_missing', force: false });
    expect(outcome.ok).toBe(true);
    expect(outcome.accepted).toBe(true);
    expect(outcome.deferred).toBe(false);
    expect(outcome.status.state).toBe('running');

    releaseInstall();
    await vi.waitFor(() => {
      expect(manager.getStatus().state).toBe('idle');
    });
    expect(states).toContain('running');
    expect(states.at(-1)).toBe('idle');
  });

  it('does not let ensure_missing lastCheckedAt suppress periodic update_all for pre-installed CLIs and awaits resetReachabilityBackoff before disk load', async () => {
    const stateRoot = await makeTempStateRoot();
    let nowMs = Date.parse('2026-12-16T00:00:00.000Z');
    const preInstalledCaps: RunnerCapability[] = [
      { harness: 'agy', available: true },
      { harness: 'copilot', available: true },
      { harness: 'claude', available: true },
      { harness: 'codex', available: true },
    ];
    const companions: CompanionProbeSpec[] = [
      {
        id: 'comp-aip',
        name: 'aip',
        binary: 'aip',
        installCommand: 'curl -fsSL https://aip.internal/install.sh | bash',
        stateDirs: [],
      },
    ];
    const updatedHarnesses: string[] = [];
    let aipCalls = 0;

    // Seed persisted unreachable backoff on disk
    const initial = new HarnessManager({
      stateRoot,
      enabled: true,
      updateIntervalHours: 24,
      startupDelayMs: 0,
      syncTimeoutMs: 60_000,
      agentExecution: true,
      labels: [],
      allowDbCompanions: true,
      platform: 'linux',
      homeDir: stateRoot,
      now: () => nowMs,
      getActiveTurnCount: () => 0,
      getCapabilities: () => preInstalledCaps,
      refreshCapabilities: async () => preInstalledCaps,
      getSyncedCompanions: () => companions,
      isCompanionPermitted: () => true,
      isCompanionBinaryAvailableImpl: async () => false,
      installCompanionImpl: async () => {
        aipCalls += 1;
        return { ok: false, unreachable: true, exitCode: 6, output: '', error: 'DNS failed' };
      },
    });
    await initial.syncNow({ mode: 'ensure_missing', force: false });
    expect(aipCalls).toBe(1);

    // Simulate reconnect on a fresh manager: ensure_missing runs first, then periodic check runs
    nowMs += 10 * 60 * 1000;
    const reconnected = new HarnessManager({
      stateRoot,
      enabled: true,
      updateIntervalHours: 24,
      startupDelayMs: 0,
      syncTimeoutMs: 60_000,
      agentExecution: true,
      labels: [],
      allowDbCompanions: true,
      platform: 'linux',
      homeDir: stateRoot,
      now: () => nowMs,
      getActiveTurnCount: () => 0,
      getCapabilities: () => preInstalledCaps,
      refreshCapabilities: async () => preInstalledCaps,
      getSyncedCompanions: () => companions,
      isCompanionPermitted: () => true,
      isCompanionBinaryAvailableImpl: async () => false,
      syncCliAuthStateImpl: async () => undefined,
      installHarnessImpl: async (opts) => {
        updatedHarnesses.push(opts.harness);
        return { ok: true, method: 'npm', exitCode: 0, output: 'ok' };
      },
      installCompanionImpl: async () => {
        aipCalls += 1;
        return { ok: true, exitCode: 0, output: 'ok' };
      },
    });

    // Call resetReachabilityBackoff BEFORE ensureStateLoaded has loaded disk state
    const resetPromise = reconnected.resetReachabilityBackoff();
    await reconnected.syncNow({ mode: 'ensure_missing', force: false });
    await resetPromise;
    // Persisted backoff was cleared so aip retried immediately!
    expect(aipCalls).toBe(2);

    // Even though ensure_missing just checked all 4 pre-installed CLIs, none have lastUpdatedAt yet,
    // so update_all (non-forced) still updates them rather than resetting the 24h clock.
    await reconnected.syncNow({ mode: 'update_all', force: false });
    expect(updatedHarnesses).toEqual(['agy', 'copilot', 'claude', 'codex']);
  });

  it('isolates thrown installer errors (e.g. invalid version pin) without leaving runState stuck in running', async () => {
    const stateRoot = await makeTempStateRoot();
    const caps: RunnerCapability[] = [
      { harness: 'agy', available: false },
      { harness: 'copilot', available: true },
      { harness: 'claude', available: false },
      { harness: 'codex', available: true },
    ];
    const warnings: string[] = [];

    const manager = new HarnessManager({
      stateRoot,
      enabled: true,
      updateIntervalHours: 24,
      startupDelayMs: 0,
      syncTimeoutMs: 60_000,
      versionPins: { claude: '^2.0.0' },
      agentExecution: true,
      labels: [],
      allowDbCompanions: false,
      platform: 'linux',
      homeDir: stateRoot,
      getActiveTurnCount: () => 0,
      getCapabilities: () => caps,
      refreshCapabilities: async () => caps,
      getSyncedCompanions: () => [],
      isCompanionPermitted: () => true,
      syncCliAuthStateImpl: async () => undefined,
      logger: { warn: (msg) => warnings.push(msg) },
      installHarnessImpl: async (opts) => {
        if (opts.versionPin && !/^[a-zA-Z0-9._+-]+$/.test(opts.versionPin)) {
          throw new Error(`Invalid harness version pin "${opts.versionPin}"`);
        }
        return { ok: true, method: 'native', exitCode: 0, output: 'ok' };
      },
    });

    const outcome = await manager.syncNow({ mode: 'ensure_missing', force: false });
    expect(outcome.ok).toBe(false);
    expect(outcome.status.state).toBe('idle');
    expect(outcome.status.currentTarget).toBeNull();
    expect(outcome.status.items.find((i) => i.id === 'agy')?.state).toBe('up_to_date');
    expect(outcome.status.items.find((i) => i.id === 'claude')?.state).toBe('failed');
    expect(outcome.status.items.find((i) => i.id === 'claude')?.detail).toContain(
      'Invalid harness version pin',
    );
    expect(warnings).toEqual([]);
  });

  it('preserves companions across mid-batch harness deferral, merges deferred sync_companions without clobbering update_all, and runs follow-up sync_companions after activeRun', async () => {
    const stateRoot = await makeTempStateRoot();
    let activeTurns = 0;
    let releaseFirstHarness!: () => void;
    const firstHarnessGate = new Promise<void>((resolve) => {
      releaseFirstHarness = resolve;
    });
    const caps: RunnerCapability[] = [
      { harness: 'agy', available: false },
      { harness: 'copilot', available: true },
      { harness: 'claude', available: false },
      { harness: 'codex', available: true },
    ];
    const companions: CompanionProbeSpec[] = [
      {
        id: 'comp-1',
        name: 'aip',
        binary: 'aip',
        installCommand: 'curl -fsSL https://aip.internal/install.sh | bash',
        requiredRunnerLabels: [],
        stateDirs: [],
      },
    ];
    const events: string[] = [];
    let companionInstalled = false;

    const manager = new HarnessManager({
      stateRoot,
      enabled: true,
      updateIntervalHours: 24,
      startupDelayMs: 0,
      syncTimeoutMs: 60_000,
      agentExecution: true,
      labels: [],
      allowDbCompanions: true,
      platform: 'linux',
      homeDir: stateRoot,
      getActiveTurnCount: () => activeTurns,
      getCapabilities: () => caps,
      refreshCapabilities: async () => caps,
      getSyncedCompanions: () => companions,
      isCompanionPermitted: () => true,
      isCompanionBinaryAvailableImpl: async () => companionInstalled,
      syncCliAuthStateImpl: async () => undefined,
      installHarnessImpl: async (opts) => {
        events.push(`harness:${opts.harness}:${opts.action}`);
        if (opts.harness === 'agy') {
          await firstHarnessGate;
          activeTurns = 1; // preempt right before claude
        }
        const entry = caps.find((c) => c.harness === opts.harness);
        if (entry) entry.available = true;
        return { ok: true, method: 'native', exitCode: 0, output: 'ok' };
      },
      installCompanionImpl: async (opts) => {
        events.push(`companion:${opts.name}`);
        companionInstalled = true;
        return { ok: true, exitCode: 0, output: 'ok' };
      },
    });

    // 1. Start full ensure_missing batch -> agy runs, then turn arrives so claude + companions defer mid-batch
    const runPromise = manager.syncNow({ mode: 'ensure_missing', force: false });
    await vi.waitFor(() => expect(events).toContain('harness:agy:install'));
    // While agy is in flight, queue an incoming sync_companions (must NOT be dropped)
    await manager.startSync({
      mode: 'ensure_missing',
      companionIds: ['comp-1'],
      force: false,
    });
    releaseFirstHarness();
    const firstOutcome = await runPromise;
    expect(firstOutcome.deferred).toBe(true);

    // Also queue update_all, then queue a targeted sync_companions while active -> mode must stay update_all & harnesses preserved
    await manager.startSync({ mode: 'update_all', force: false });
    await manager.startSync({
      mode: 'ensure_missing',
      companionIds: ['comp-1'],
      force: false,
    });

    // Turn finishes -> resumes with claude update AND copilot/codex update AND companion install (companions were NOT dropped!)
    activeTurns = 0;
    manager.notifyIdle();
    await vi.waitFor(() => {
      expect(manager.getStatus().state).toBe('idle');
    });
    expect(events).toContain('harness:claude:install');
    expect(events).toContain('harness:copilot:update');
    expect(events).toContain('harness:codex:update');
    expect(events).toContain('companion:aip');
  });

  it('does not loop periodic update_all for platform-inapplicable companions (e.g. Windows-only on Linux)', async () => {
    const stateRoot = await makeTempStateRoot();
    let nowMs = Date.parse('2026-12-16T00:00:00.000Z');
    const preInstalledCaps: RunnerCapability[] = [
      { harness: 'agy', available: true },
      { harness: 'copilot', available: true },
      { harness: 'claude', available: true },
      { harness: 'codex', available: true },
    ];
    const winOnlyCompanions: CompanionProbeSpec[] = [
      {
        id: 'comp-win',
        name: 'wintool',
        binary: 'wintool',
        installCommand: null,
        installCommandWindows: 'irm https://example.com/install.ps1 | iex',
        requiredRunnerLabels: [],
        stateDirs: [],
      },
    ];
    const harnessUpdateCalls: string[] = [];
    const companionInstallCalls: string[] = [];

    const manager = new HarnessManager({
      stateRoot,
      enabled: true,
      updateIntervalHours: 24,
      startupDelayMs: 0,
      syncTimeoutMs: 60_000,
      agentExecution: true,
      labels: [],
      allowDbCompanions: true,
      platform: 'linux',
      homeDir: stateRoot,
      now: () => nowMs,
      getActiveTurnCount: () => 0,
      getCapabilities: () => preInstalledCaps,
      refreshCapabilities: async () => preInstalledCaps,
      getSyncedCompanions: () => winOnlyCompanions,
      isCompanionPermitted: () => true,
      isCompanionBinaryAvailableImpl: async () => false,
      syncCliAuthStateImpl: async () => undefined,
      installHarnessImpl: async (opts) => {
        harnessUpdateCalls.push(`${opts.harness}:${opts.action}`);
        return { ok: true, method: 'npm', exitCode: 0, output: 'ok' };
      },
      installCompanionImpl: async (opts) => {
        companionInstallCalls.push(opts.name);
        return { ok: false, skipped: true, exitCode: 0, output: '' };
      },
    });

    // Initial update_all updates the 4 harnesses and marks comp-win skipped without invoking installCompanionImpl
    await manager.syncNow({ mode: 'update_all', force: false });
    expect(harnessUpdateCalls).toHaveLength(4);
    expect(companionInstallCalls).toEqual([]);
    expect(manager.getStatus().items.find((i) => i.id === 'comp-win')?.state).toBe('skipped');

    // Calling private periodic check 30m later must NOT trigger another update_all just because comp-win has null lastUpdatedAt
    harnessUpdateCalls.length = 0;
    nowMs += 30 * 60 * 1000;
    await (manager as unknown as { maybeRunPeriodicSync: () => Promise<void> }).maybeRunPeriodicSync();
    expect(harnessUpdateCalls).toEqual([]);
    expect(companionInstallCalls).toEqual([]);
  });
});
