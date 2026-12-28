import { describe, expect, it, vi } from 'vitest';
import type { RunnerStrataStatus } from '@agentmesh/shared';
import { WindowsTrayController } from './tray-controller.js';
import type { TrayCommand, TrayEvent, TrayTransport, TrayTransportHandlers } from './types.js';

interface FakeTransportOptions {
  /** Which start() call (1-based) should reject (simulated spawn failure). */
  failStartOnAttempt?: number;
}

function createFakeTransport(options: FakeTransportOptions = {}) {
  const sent: TrayCommand[] = [];
  let handlers: TrayTransportHandlers | null = null;
  let disposedCount = 0;
  let startCount = 0;

  const transport: TrayTransport = {
    async start(h) {
      startCount += 1;
      if (options.failStartOnAttempt === startCount) {
        throw new Error('simulated spawn failure');
      }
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
    get startCount() {
      return startCount;
    },
    emit(event: TrayEvent) {
      handlers?.onEvent(event);
    },
    /** Simulate the worker process exiting (fires handlers.onExit). */
    exit(code: number | null = 0) {
      handlers?.onExit?.(code);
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

  it('keys Strata entries by instanceId so secondary fleet instances do not clobber default', async () => {
    // Regression (PR #281 review): control outcomes for a non-default fleet
    // instance used to arrive as a bare RunnerStrataStatus, so the tray
    // defaulted the id to 'default' and overwrote the default instance's
    // entry (losing its displayName).
    const fake = createFakeTransport();
    const defaultStatus = makeStrataStatus({ instanceId: 'default', displayName: 'PolyStrata' });
    const secondaryStatus = makeStrataStatus({
      instanceId: 'qwen-35b',
      displayName: 'Qwen 35B Lab',
      port: 8081,
    });
    const daemon = createDaemonStub(0, [defaultStatus, secondaryStatus]);
    daemon.controlStrata.mockImplementation(async (instanceId?: string) => ({
      action: 'switch_model' as const,
      ok: true,
      status: instanceId === 'qwen-35b' ? secondaryStatus : defaultStatus,
      durationMs: 1,
    }));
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
      action: { type: 'strata_switch_model', instanceId: 'qwen-35b', model: 'llama-3b' },
    });
    await new Promise((r) => setTimeout(r, 20));

    expect(daemon.controlStrata).toHaveBeenCalledWith('qwen-35b', 'switch_model', {
      model: 'llama-3b',
      reason: 'manual',
    });

    const updates = fake.sent.filter((c) => c.op === 'update_state');
    const last = updates[updates.length - 1];
    expect(last?.op === 'update_state').toBe(true);
    if (last?.op !== 'update_state') return;
    const instances = last.state.strataInstances;
    expect(instances).toHaveLength(2);
    const secondary = instances.find((inst) => inst.instanceId === 'qwen-35b');
    const primary = instances.find((inst) => inst.instanceId === 'default');
    expect(secondary?.displayName).toBe('Qwen 35B Lab');
    expect(secondary?.port).toBe(8081);
    expect(primary?.displayName).toBe('PolyStrata');
    expect(primary?.port).toBe(8080);

    await ctrl.dispose();
  });

  it('logs [tray] lifecycle events (ready, first state, diag, action)', async () => {
    const fake = createFakeTransport();
    const daemon = createDaemonStub(0, [makeStrataStatus()]);
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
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
      logger,
      stateDebounceMs: 0,
      strataPollIntervalMs: 0,
    });

    await ctrl.start();
    // start() already pushed the initial state; 'ready' pushes again but the
    // first-state log must fire exactly once.
    fake.emit({ event: 'ready' });
    fake.emit({ event: 'diag', message: 'menu opening (items=5)' });
    fake.emit({ event: 'action', action: { type: 'open_logs' } });
    await new Promise((r) => setTimeout(r, 10));

    expect(logger.info).toHaveBeenCalledWith('[tray] Worker ready');
    expect(logger.info).toHaveBeenCalledWith('[tray] menu opening (items=5)');
    expect(logger.info).toHaveBeenCalledWith('[tray] Action received: open_logs');
    const firstStateLogs = logger.info.mock.calls.filter((args) =>
      String(args[0]).startsWith('[tray] First state pushed'),
    );
    expect(firstStateLogs).toHaveLength(1);
    expect(firstStateLogs[0]?.[0]).toContain('iconState=');
    expect(firstStateLogs[0]?.[0]).toContain('connected=true');

    await ctrl.dispose();
  });

  it('warns when open_web_ui arrives without a derivable webUiUrl', async () => {
    const fake = createFakeTransport();
    const daemon = createDaemonStub(0, []);
    daemon.getStateSnapshot.mockReturnValue({
      runnerId: 'win-pc',
      role: 'local' as const,
      version: '3.0.0',
      connected: true,
      draining: false,
      activeTurnCount: 0,
      activeTurnIds: [],
      serverWsUrl: '',
    });
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const openTarget = vi.fn();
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
      openTarget,
      logger,
      stateDebounceMs: 0,
      strataPollIntervalMs: 0,
    });

    await ctrl.start();
    fake.emit({ event: 'action', action: { type: 'open_web_ui' } });
    await new Promise((r) => setTimeout(r, 10));

    expect(logger.info).toHaveBeenCalledWith('[tray] Action received: open_web_ui');
    expect(openTarget).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      '[tray] open_web_ui requested but no webUiUrl is available',
    );

    await ctrl.dispose();
  });

  describe('worker restart supervision', () => {
    type ControllerOptions = ConstructorParameters<typeof WindowsTrayController>[0];

    function createController(
      fake: ReturnType<typeof createFakeTransport>,
      overrides: Partial<ControllerOptions> = {},
    ) {
      return new WindowsTrayController({
        daemon: createDaemonStub(0, []) as never,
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
        ...overrides,
      });
    }

    function restartLogs(logger: { info: ReturnType<typeof vi.fn> }): string[] {
      return logger.info.mock.calls
        .map((args) => String(args[0]))
        .filter((msg) => msg.includes('Restarting tray worker'));
    }

    it('restarts the worker after an unexpected exit and re-pushes state', async () => {
      const fake = createFakeTransport();
      const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const ctrl = createController(fake, {
        logger,
        restartBackoffMs: [5],
        workerHealthyResetMs: 10_000,
      });

      await ctrl.start();
      expect(fake.startCount).toBe(1);
      const updatesBefore = fake.sent.filter((c) => c.op === 'update_state').length;

      fake.exit(0);
      expect(logger.warn).toHaveBeenCalledWith(
        '[tray] Tray worker exited unexpectedly (code=0)',
      );
      expect(restartLogs(logger)).toHaveLength(1);
      expect(restartLogs(logger)[0]).toContain('attempt 1/1');

      await new Promise((r) => setTimeout(r, 40));
      expect(fake.startCount).toBe(2);
      const updatesAfter = fake.sent.filter((c) => c.op === 'update_state').length;
      expect(updatesAfter).toBeGreaterThan(updatesBefore);

      await ctrl.dispose();
    });

    it('stops restarting after the backoff budget is exhausted', async () => {
      const fake = createFakeTransport();
      const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const ctrl = createController(fake, {
        logger,
        restartBackoffMs: [5, 5],
        workerHealthyResetMs: 10_000,
      });

      await ctrl.start();
      fake.exit(0); // attempt 1/2
      await new Promise((r) => setTimeout(r, 30));
      fake.exit(0); // attempt 2/2
      await new Promise((r) => setTimeout(r, 30));
      fake.exit(0); // budget exhausted
      await new Promise((r) => setTimeout(r, 30));

      expect(fake.startCount).toBe(3);
      expect(restartLogs(logger)).toHaveLength(2);
      expect(logger.warn).toHaveBeenCalledWith(
        '[tray] Tray worker restart limit reached (2 attempts); continuing headless',
      );

      await ctrl.dispose();
    });

    it('resets the restart budget after the worker stays healthy', async () => {
      const fake = createFakeTransport();
      const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const ctrl = createController(fake, {
        logger,
        restartBackoffMs: [5, 5],
        workerHealthyResetMs: 10,
      });

      await ctrl.start();
      fake.exit(0); // attempt 1/2
      await new Promise((r) => setTimeout(r, 60)); // restart fires; healthy timer resets budget
      fake.exit(0); // must be attempt 1/2 again, not 2/2
      await new Promise((r) => setTimeout(r, 60));

      const logs = restartLogs(logger);
      expect(logs).toHaveLength(2);
      expect(logs[0]).toContain('attempt 1/2');
      expect(logs[1]).toContain('attempt 1/2');

      await ctrl.dispose();
    });

    it('retries when the restart spawn itself fails', async () => {
      // Start #1 succeeds; the restart's start #2 fails; the retry (#3) succeeds.
      const fake = createFakeTransport({ failStartOnAttempt: 2 });
      const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const ctrl = createController(fake, {
        logger,
        restartBackoffMs: [5, 5],
        workerHealthyResetMs: 10_000,
      });

      await ctrl.start(); // start #1 succeeds
      fake.exit(0); // schedules restart attempt 1/2
      await new Promise((r) => setTimeout(r, 40)); // restart fires; start #2 throws

      expect(logger.warn).toHaveBeenCalledWith(
        '[tray] Tray worker restart failed: simulated spawn failure',
      );
      // The failed restart reschedules and the next attempt succeeds.
      await new Promise((r) => setTimeout(r, 40));
      expect(fake.startCount).toBe(3);

      await ctrl.dispose();
    });

    it('cancels a pending restart when disposed during the backoff delay', async () => {
      const fake = createFakeTransport();
      const ctrl = createController(fake, {
        restartBackoffMs: [50],
        workerHealthyResetMs: 10_000,
      });

      await ctrl.start();
      fake.exit(0); // schedules restart in 50ms
      await ctrl.dispose();
      await new Promise((r) => setTimeout(r, 80));
      expect(fake.startCount).toBe(1);

      // A late worker exit after dispose must not schedule a restart either.
      fake.exit(0);
      await new Promise((r) => setTimeout(r, 80));
      expect(fake.startCount).toBe(1);
    });
  });
});
