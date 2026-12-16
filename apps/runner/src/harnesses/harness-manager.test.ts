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
});
