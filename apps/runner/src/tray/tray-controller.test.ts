import { describe, expect, it, vi } from 'vitest';
import type { RunnerStrataStatus } from '@agentmesh/shared';
import { WindowsTrayController } from './tray-controller.js';
import type { TrayCommand, TrayEvent, TrayTransport, TrayTransportHandlers } from './types.js';

function createFakeTransport() {
  const sent: TrayCommand[] = [];
  let handlers: TrayTransportHandlers | null = null;
  let disposedCount = 0;

  const transport: TrayTransport = {
    async start(h) {
      handlers = h;
    },
    send(cmd) {
      sent.push(cmd);
    },
    async dispose() {
      disposedCount += 1;
    },
  };

  return {
    transport,
    sent,
    get disposedCount() {
      return disposedCount;
    },
    emit(event: TrayEvent) {
      handlers?.onEvent(event);
    },
  };
}

function makeStrataStatus(overrides: Partial<RunnerStrataStatus> = {}): RunnerStrataStatus {
  return {
    instanceId: 'default',
    displayName: 'PolyStrata',
    installed: true,
    state: 'running',
    port: 8080,
    modelId: 'qwen-4b',
    configuredModel: 'qwen-4b',
    installedModels: ['qwen-4b', 'llama-3b'],
    autoStartEnabled: false,
    idleStopMinutes: 0,
    lastError: null,
    ...overrides,
  } as RunnerStrataStatus;
}

function createDaemonStub(activeTurnCount = 0, statuses: RunnerStrataStatus[] = []) {
  return {
    getStateSnapshot: vi.fn(() => ({
      runnerId: 'win-pc',
      role: 'local' as const,
      version: '3.0.0',
      connected: true,
      draining: false,
      activeTurnCount,
      activeTurnIds: activeTurnCount > 0 ? ['t-1'] : [],
      serverWsUrl: 'wss://agents.example.com/ws/runner',
    })),
    controlStrata: vi.fn(async () => ({
      action: 'start' as const,
      ok: true,
      status: makeStrataStatus({ state: 'running' }),
      durationMs: 10,
    })),
    updateStrataConfig: vi.fn(async () => ({
      action: 'config_update' as const,
      ok: true,
      status: makeStrataStatus({ autoStartEnabled: true }),
      durationMs: 10,
    })),
    clearMemory: vi.fn(async () => ({
      mode: 'safe' as const,
      freedMb: 512,
      warnings: [] as string[],
      strataUnloaded: false,
    })),
    strataFleetManager: {
      getStatuses: vi.fn(async () => statuses),
    },
  };
}

describe('WindowsTrayController', () => {
  it('starts, pushes initial state, and handles dispose idempotently', async () => {
    const fake = createFakeTransport();
    const daemon = createDaemonStub(0, [makeStrataStatus()]);
    const ctrl = new WindowsTrayController({
      daemon: daemon as never,
      transport: fake.transport,
      logFilePath: 'C:\\AgentMesh\\runner.log',
      runnerDir: 'C:\\AgentMesh',
      autostart: {
        supported: true,
        getStatus: async () => ({ installed: true }),
        install: async () => {},
        uninstall: async () => {},
      },
      onQuit: vi.fn(),
      onRestart: vi.fn(),
      stateDebounceMs: 0,
      strataPollIntervalMs: 0,
    });

    await ctrl.start();
    const updateCmds = fake.sent.filter((c) => c.op === 'update_state');
    expect(updateCmds.length).toBeGreaterThanOrEqual(1);
    expect(updateCmds[0]?.op === 'update_state' && updateCmds[0].state.autostartInstalled).toBe(true);

    await ctrl.dispose();
    await ctrl.dispose();
    expect(fake.disposedCount).toBe(1);
  });

  it('handles quit_runner with active turn confirmation (cancel and accept)', async () => {
    const fake = createFakeTransport();
    const daemon = createDaemonStub(2, [makeStrataStatus()]);
    const onQuit = vi.fn();
    const ctrl = new WindowsTrayController({
      daemon: daemon as never,
      transport: fake.transport,
      logFilePath: 'C:\\AgentMesh\\runner.log',
      runnerDir: 'C:\\AgentMesh',
      autostart: {
        supported: true,
        getStatus: async () => ({ installed: false }),
        install: async () => {},
        uninstall: async () => {},
      },
      onQuit,
      onRestart: vi.fn(),
      stateDebounceMs: 0,
      strataPollIntervalMs: 0,
    });

    await ctrl.start();

    fake.emit({ event: 'action', action: { type: 'quit_runner' } });
    const confirm1 = fake.sent.find((c) => c.op === 'confirm');
    expect(confirm1).toBeTruthy();
    if (confirm1?.op === 'confirm') {
      fake.emit({ event: 'confirm_result', id: confirm1.id, confirmed: false });
    }
    await new Promise((r) => setTimeout(r, 10));
    expect(onQuit).not.toHaveBeenCalled();

    fake.emit({ event: 'action', action: { type: 'quit_runner' } });
    const confirms = fake.sent.filter((c) => c.op === 'confirm');
    const confirm2 = confirms[1];
    if (confirm2?.op === 'confirm') {
      fake.emit({ event: 'confirm_result', id: confirm2.id, confirmed: true });
    }
    await new Promise((r) => setTimeout(r, 10));
    expect(onQuit).toHaveBeenCalledTimes(1);
    expect(daemon.controlStrata).not.toHaveBeenCalled();

    await ctrl.dispose();
  });

  it('stops running Strata on quit_runner_and_stop_strata', async () => {
    const fake = createFakeTransport();
    const daemon = createDaemonStub(0, [makeStrataStatus({ instanceId: 'default', state: 'running' })]);
    const onQuit = vi.fn();
    const ctrl = new WindowsTrayController({
      daemon: daemon as never,
      transport: fake.transport,
      logFilePath: 'C:\\AgentMesh\\runner.log',
      runnerDir: 'C:\\AgentMesh',
      autostart: {
        supported: false,
        getStatus: async () => ({ installed: false }),
        install: async () => {},
        uninstall: async () => {},
      },
      onQuit,
      onRestart: vi.fn(),
      stateDebounceMs: 0,
      strataPollIntervalMs: 0,
    });

    await ctrl.start();
    fake.emit({ event: 'action', action: { type: 'quit_runner_and_stop_strata' } });
    await new Promise((r) => setTimeout(r, 20));
    expect(daemon.controlStrata).toHaveBeenCalledWith('default', 'stop', { reason: 'manual' });
    expect(onQuit).toHaveBeenCalledTimes(1);

    await ctrl.dispose();
  });

  it('runs clear_ram and emits balloon notification', async () => {
    const fake = createFakeTransport();
    const daemon = createDaemonStub(0, []);
    const ctrl = new WindowsTrayController({
      daemon: daemon as never,
      transport: fake.transport,
      logFilePath: 'C:\\AgentMesh\\runner.log',
      runnerDir: 'C:\\AgentMesh',
      autostart: {
        supported: false,
        getStatus: async () => ({ installed: false }),
        install: async () => {},
        uninstall: async () => {},
      },
      onQuit: vi.fn(),
      onRestart: vi.fn(),
      stateDebounceMs: 0,
      strataPollIntervalMs: 0,
    });

    await ctrl.start();
    fake.emit({ event: 'action', action: { type: 'clear_ram' } });
    await new Promise((r) => setTimeout(r, 20));
    expect(daemon.clearMemory).toHaveBeenCalledWith('safe');
    const balloon = fake.sent.find((c) => c.op === 'show_balloon');
    expect(balloon?.op === 'show_balloon' && balloon.message).toContain('512 MB');

    await ctrl.dispose();
  });

  it('handles strata_switch_model and strata_toggle_autostart', async () => {
    const fake = createFakeTransport();
    const daemon = createDaemonStub(0, [makeStrataStatus()]);
    const ctrl = new WindowsTrayController({
      daemon: daemon as never,
      transport: fake.transport,
      logFilePath: 'C:\\AgentMesh\\runner.log',
      runnerDir: 'C:\\AgentMesh',
      autostart: {
        supported: false,
        getStatus: async () => ({ installed: false }),
        install: async () => {},
        uninstall: async () => {},
      },
      onQuit: vi.fn(),
      onRestart: vi.fn(),
      stateDebounceMs: 0,
      strataPollIntervalMs: 0,
    });

    await ctrl.start();
    fake.emit({
      event: 'action',
      action: { type: 'strata_switch_model', instanceId: 'default', model: 'llama-3b' },
    });
    fake.emit({
      event: 'action',
      action: { type: 'strata_toggle_autostart', instanceId: 'default', enabled: true },
    });
    await new Promise((r) => setTimeout(r, 20));

    expect(daemon.controlStrata).toHaveBeenCalledWith('default', 'switch_model', {
      model: 'llama-3b',
      reason: 'manual',
    });
    expect(daemon.updateStrataConfig).toHaveBeenCalledWith('default', {
      autoStartEnabled: true,
    });

    await ctrl.dispose();
  });
});
