import { spawn } from 'node:child_process';
import fs from 'node:fs';
import type { RunnerStrataStatus } from '@agentmesh/shared';
import type { RunnerDaemon } from '../runner-daemon.js';
import type { RunnerWsClientLogger } from '../ws/runner-client.js';
import {
  buildTrayStateSnapshot,
  isStrataInstanceRunning,
  shouldConfirmBeforeExit,
  type TrayStrataInput,
} from './tray-model.js';
import type {
  TrayAction,
  TrayEvent,
  TrayTransport,
  TrayTransportHandlers,
} from './types.js';

export interface AutostartAdapter {
  supported: boolean;
  getStatus(): Promise<{ installed: boolean }>;
  install(): Promise<void>;
  uninstall(): Promise<void>;
}

export interface WindowsTrayControllerOptions {
  daemon: Pick<
    RunnerDaemon,
    'getStateSnapshot' | 'controlStrata' | 'updateStrataConfig' | 'clearMemory' | 'strataFleetManager'
  >;
  transport: TrayTransport;
  logFilePath: string;
  runnerDir: string;
  autostart: AutostartAdapter;
  onQuit: () => void;
  onRestart: () => void;
  openTarget?: (target: string) => void;
  fileExists?: (filePath: string) => boolean;
  logger?: RunnerWsClientLogger;
  stateDebounceMs?: number;
  strataPollIntervalMs?: number;
  /**
   * Backoff delays (ms) for restarting the tray worker after an unexpected
   * exit. The array length caps the number of restart attempts; after the
   * last delay the runner continues headless. Defaults to 3 attempts.
   */
  restartBackoffMs?: readonly number[];
  /**
   * How long the tray worker must stay alive for it to count as healthy,
   * which resets the restart attempt budget. Defaults to 60s.
   */
  workerHealthyResetMs?: number;
}

const DEFAULT_RESTART_BACKOFF_MS: readonly number[] = [1_000, 5_000, 15_000];
const DEFAULT_WORKER_HEALTHY_RESET_MS = 60_000;

export function defaultShellOpen(target: string): void {
  if (process.platform === 'win32') {
    const child = spawn('explorer.exe', [target], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
    return;
  }
  const child = spawn('xdg-open', [target], {
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
}

export class WindowsTrayController {
  private readonly daemon: WindowsTrayControllerOptions['daemon'];
  private readonly transport: TrayTransport;
  private readonly logFilePath: string;
  private readonly runnerDir: string;
  private readonly autostart: AutostartAdapter;
  private readonly onQuit: () => void;
  private readonly onRestart: () => void;
  private readonly openTarget: (target: string) => void;
  private readonly fileExists: (filePath: string) => boolean;
  private readonly logger?: RunnerWsClientLogger;
  private readonly stateDebounceMs: number;
  private readonly strataPollIntervalMs: number;
  private readonly restartBackoffMs: readonly number[];
  private readonly workerHealthyResetMs: number;

  private strataStatuses: TrayStrataInput[] = [];
  private autostartInstalled = false;
  private clearingRam = false;
  private pendingActionLabel: string | null = null;
  private pushTimer: ReturnType<typeof setTimeout> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private healthyTimer: ReturnType<typeof setTimeout> | null = null;
  private restartAttempts = 0;
  private transportHandlers: TrayTransportHandlers | null = null;
  private pendingConfirms = new Map<string, (confirmed: boolean) => void>();
  private confirmCounter = 0;
  private firstStatePushed = false;
  private disposed = false;
  private started = false;

  constructor(options: WindowsTrayControllerOptions) {
    this.daemon = options.daemon;
    this.transport = options.transport;
    this.logFilePath = options.logFilePath;
    this.runnerDir = options.runnerDir;
    this.autostart = options.autostart;
    this.onQuit = options.onQuit;
    this.onRestart = options.onRestart;
    this.openTarget = options.openTarget ?? defaultShellOpen;
    this.fileExists = options.fileExists ?? ((filePath) => fs.existsSync(filePath));
    this.logger = options.logger;
    this.stateDebounceMs = options.stateDebounceMs ?? 150;
    this.strataPollIntervalMs = options.strataPollIntervalMs ?? 15_000;
    this.restartBackoffMs = options.restartBackoffMs ?? DEFAULT_RESTART_BACKOFF_MS;
    this.workerHealthyResetMs = options.workerHealthyResetMs ?? DEFAULT_WORKER_HEALTHY_RESET_MS;
  }

  async start(): Promise<void> {
    if (this.started || this.disposed) return;
    this.started = true;

    await this.startTransport();

    await Promise.all([
      this.refreshAutostartStatus().catch(() => undefined),
      this.refreshStrataStatuses(10_000).catch(() => undefined),
    ]);
    this.pushStateNow();

    if (this.strataPollIntervalMs > 0) {
      this.pollTimer = setInterval(() => {
        void this.refreshStrataStatuses(10_000);
      }, this.strataPollIntervalMs);
      this.pollTimer.unref?.();
    }
  }

  private getTransportHandlers(): TrayTransportHandlers {
    if (!this.transportHandlers) {
      this.transportHandlers = {
        onEvent: (event) => this.handleEvent(event),
        onError: (err) => {
          this.logger?.warn?.(`[tray] ${err.message}`);
        },
        onExit: (code) => this.handleWorkerExit(code),
      };
    }
    return this.transportHandlers;
  }

  private async startTransport(): Promise<void> {
    await this.transport.start(this.getTransportHandlers());
    this.armHealthyTimer();
  }

  private armHealthyTimer(): void {
    this.clearHealthyTimer();
    this.healthyTimer = setTimeout(() => {
      this.healthyTimer = null;
      // The worker survived long enough to count as healthy: reset the
      // restart budget so a future crash gets the full backoff sequence.
      this.restartAttempts = 0;
    }, this.workerHealthyResetMs);
    this.healthyTimer.unref?.();
  }

  private clearHealthyTimer(): void {
    if (this.healthyTimer) {
      clearTimeout(this.healthyTimer);
      this.healthyTimer = null;
    }
  }

  private handleWorkerExit(code: number | null): void {
    this.clearHealthyTimer();
    if (!this.disposed) {
      this.logger?.warn?.(`[tray] Tray worker exited unexpectedly (code=${code ?? 'null'})`);
    }
    this.resolveAllConfirms(false);
    if (!this.disposed) {
      this.scheduleRestart();
    }
  }

  private scheduleRestart(): void {
    if (this.disposed || this.restartTimer) return;
    if (this.restartAttempts >= this.restartBackoffMs.length) {
      this.logger?.warn?.(
        `[tray] Tray worker restart limit reached (${this.restartBackoffMs.length} attempts); continuing headless`,
      );
      return;
    }
    const delayMs = this.restartBackoffMs[this.restartAttempts] ?? 0;
    this.restartAttempts += 1;
    this.logger?.info?.(
      `[tray] Restarting tray worker in ${delayMs}ms (attempt ${this.restartAttempts}/${this.restartBackoffMs.length})`,
    );
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      void this.restartTransport();
    }, delayMs);
    this.restartTimer.unref?.();
  }

  private async restartTransport(): Promise<void> {
    if (this.disposed || !this.started) return;
    try {
      await this.startTransport();
      this.pushStateNow();
    } catch (err) {
      this.logger?.warn?.(
        `[tray] Tray worker restart failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      this.scheduleRestart();
    }
  }

  notifyStateChanged(): void {
    if (this.disposed || !this.started) return;
    if (this.pushTimer) return;
    this.pushTimer = setTimeout(() => {
      this.pushTimer = null;
      this.pushStateNow();
    }, this.stateDebounceMs);
  }

  updateStrataStatus(status: TrayStrataInput): void {
    if (this.disposed) return;
    const id = status.instanceId ?? 'default';
    const idx = this.strataStatuses.findIndex((s) => (s.instanceId ?? 'default') === id);
    if (idx >= 0) {
      this.strataStatuses = [
        ...this.strataStatuses.slice(0, idx),
        status,
        ...this.strataStatuses.slice(idx + 1),
      ];
    } else {
      this.strataStatuses = [...this.strataStatuses, status];
    }
    this.notifyStateChanged();
  }

  private pushStateNow(): void {
    if (this.disposed || !this.started) return;
    const snap = this.daemon.getStateSnapshot();
    const state = buildTrayStateSnapshot({
      runnerId: snap.runnerId,
      version: snap.version,
      connected: snap.connected,
      draining: snap.draining,
      activeTurnCount: snap.activeTurnCount,
      serverWsUrl: snap.serverWsUrl,
      logFilePath: this.logFilePath,
      runnerDir: this.runnerDir,
      autostartInstalled: this.autostartInstalled,
      autostartSupported: this.autostart.supported,
      strataStatuses: this.strataStatuses,
      clearingRam: this.clearingRam,
      pendingActionLabel: this.pendingActionLabel,
    });
    this.transport.send({ op: 'update_state', state });
    if (!this.firstStatePushed) {
      this.firstStatePushed = true;
      this.logger?.info?.(
        `[tray] First state pushed (iconState=${state.iconState}, connected=${state.connected}, strata=${state.strataInstances.length})`,
      );
    }
  }

  private showBalloon(
    title: string,
    message: string,
    level: 'info' | 'warning' | 'error' = 'info',
  ): void {
    if (this.disposed) return;
    this.transport.send({ op: 'show_balloon', title, message, level });
  }

  private confirm(title: string, message: string): Promise<boolean> {
    if (this.disposed) return Promise.resolve(false);
    const id = `confirm-${++this.confirmCounter}`;
    return new Promise<boolean>((resolve) => {
      this.pendingConfirms.set(id, resolve);
      this.transport.send({ op: 'confirm', id, title, message });
    });
  }

  private resolveAllConfirms(value: boolean): void {
    for (const resolve of this.pendingConfirms.values()) {
      resolve(value);
    }
    this.pendingConfirms.clear();
  }

  private async refreshAutostartStatus(): Promise<void> {
    if (!this.autostart.supported) {
      this.autostartInstalled = false;
      return;
    }
    try {
      const status = await this.autostart.getStatus();
      this.autostartInstalled = Boolean(status.installed);
    } catch (err) {
      this.logger?.warn?.(
        `[tray] Failed to query autostart status: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private async refreshStrataStatuses(maxAgeMs: number): Promise<void> {
    if (this.disposed) return;
    try {
      const statuses = await this.daemon.strataFleetManager.getStatuses({ maxAgeMs });
      this.strataStatuses = statuses;
      this.notifyStateChanged();
    } catch (err) {
      this.logger?.warn?.(
        `[tray] Failed to refresh Strata status: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private handleEvent(event: TrayEvent): void {
    if (this.disposed) return;
    switch (event.event) {
      case 'ready':
        this.logger?.info?.('[tray] Worker ready');
        this.pushStateNow();
        break;
      case 'confirm_result': {
        const resolve = this.pendingConfirms.get(event.id);
        if (resolve) {
          this.pendingConfirms.delete(event.id);
          resolve(event.confirmed);
        }
        break;
      }
      case 'diag':
        this.logger?.info?.(`[tray] ${event.message}`);
        break;
      case 'action':
        this.logger?.info?.(`[tray] Action received: ${event.action.type}`);
        void this.handleAction(event.action);
        break;
      case 'error':
        this.logger?.warn?.(`[tray] Worker error: ${event.message}`);
        break;
    }
  }

  private async handleAction(action: TrayAction): Promise<void> {
    try {
      switch (action.type) {
        case 'open_web_ui': {
          const snap = this.daemon.getStateSnapshot();
          const state = buildTrayStateSnapshot({
            runnerId: snap.runnerId,
            version: snap.version,
            connected: snap.connected,
            draining: snap.draining,
            activeTurnCount: snap.activeTurnCount,
            serverWsUrl: snap.serverWsUrl,
            logFilePath: this.logFilePath,
            runnerDir: this.runnerDir,
            autostartInstalled: this.autostartInstalled,
            autostartSupported: this.autostart.supported,
            strataStatuses: this.strataStatuses,
            clearingRam: this.clearingRam,
            pendingActionLabel: this.pendingActionLabel,
          });
          if (state.webUiUrl) {
            this.openTarget(state.webUiUrl);
          } else {
            this.logger?.warn?.('[tray] open_web_ui requested but no webUiUrl is available');
          }
          break;
        }
        case 'open_logs': {
          if (!this.fileExists(this.logFilePath)) {
            this.showBalloon(
              'AgentMesh Logs',
              `Log file not found yet: ${this.logFilePath}`,
              'warning',
            );
            return;
          }
          this.openTarget(this.logFilePath);
          break;
        }
        case 'open_folder': {
          this.openTarget(this.runnerDir);
          break;
        }
        case 'toggle_autostart': {
          if (!this.autostart.supported) return;
          const nextInstall = !this.autostartInstalled;
          this.pendingActionLabel = nextInstall
            ? 'Enabling autostart...'
            : 'Disabling autostart...';
          this.pushStateNow();
          try {
            if (nextInstall) {
              await this.autostart.install();
            } else {
              await this.autostart.uninstall();
            }
            await this.refreshAutostartStatus();
            this.showBalloon(
              'AgentMesh Runner',
              this.autostartInstalled
                ? 'Start at login enabled.'
                : 'Start at login disabled.',
              'info',
            );
          } catch (err) {
            this.showBalloon(
              'Autostart Error',
              err instanceof Error ? err.message : String(err),
              'error',
            );
          } finally {
            this.pendingActionLabel = null;
            this.pushStateNow();
          }
          break;
        }
        case 'clear_ram': {
          if (this.clearingRam) return;
          this.clearingRam = true;
          this.pushStateNow();
          try {
            const result = await this.daemon.clearMemory('safe');
            const reclaimedMb =
              typeof result.freedMb === 'number' ? result.freedMb : 0;
            const warningText =
              result.error ?? (result.warnings.length > 0 ? result.warnings.join('; ') : '');
            const warning = warningText ? ` (${warningText})` : '';
            this.showBalloon(
              'Clear RAM',
              `Reclaimed ${reclaimedMb} MB safely.${warning}`,
              warningText ? 'warning' : 'info',
            );
          } catch (err) {
            this.showBalloon(
              'Clear RAM Error',
              err instanceof Error ? err.message : String(err),
              'error',
            );
          } finally {
            this.clearingRam = false;
            this.pushStateNow();
          }
          break;
        }
        case 'refresh_strata': {
          await this.refreshStrataStatuses(0);
          break;
        }
        case 'strata_control': {
          this.pendingActionLabel = `Strata ${action.action}...`;
          this.pushStateNow();
          try {
            const outcome = await this.daemon.controlStrata(action.instanceId, action.action, {
              reason: 'manual',
            });
            this.updateStrataStatus(outcome.status);
            if (!outcome.ok) {
              this.showBalloon(
                'Strata Error',
                outcome.error ?? `Failed to ${action.action} Strata.`,
                'error',
              );
            }
          } catch (err) {
            this.showBalloon(
              'Strata Error',
              err instanceof Error ? err.message : String(err),
              'error',
            );
          } finally {
            this.pendingActionLabel = null;
            this.pushStateNow();
          }
          break;
        }
        case 'strata_switch_model': {
          this.pendingActionLabel = `Switching model...`;
          this.pushStateNow();
          try {
            const outcome = await this.daemon.controlStrata(action.instanceId, 'switch_model', {
              model: action.model,
              reason: 'manual',
            });
            this.updateStrataStatus(outcome.status);
            if (!outcome.ok) {
              this.showBalloon(
                'Strata Switch Model Error',
                outcome.error ?? `Failed to switch model to ${action.model}.`,
                'error',
              );
            }
          } catch (err) {
            this.showBalloon(
              'Strata Switch Model Error',
              err instanceof Error ? err.message : String(err),
              'error',
            );
          } finally {
            this.pendingActionLabel = null;
            this.pushStateNow();
          }
          break;
        }
        case 'strata_toggle_autostart': {
          try {
            const outcome = await this.daemon.updateStrataConfig(action.instanceId, {
              autoStartEnabled: action.enabled,
            });
            this.updateStrataStatus(outcome.status);
            if (!outcome.ok) {
              this.showBalloon(
                'Strata Config Error',
                outcome.error ?? 'Failed to update Strata auto-start setting.',
                'error',
              );
            }
          } catch (err) {
            this.showBalloon(
              'Strata Config Error',
              err instanceof Error ? err.message : String(err),
              'error',
            );
          } finally {
            this.pushStateNow();
          }
          break;
        }
        case 'restart_runner': {
          const snap = this.daemon.getStateSnapshot();
          const prompt = shouldConfirmBeforeExit(snap.activeTurnCount, 'restart');
          if (prompt && !(await this.confirm(prompt.title, prompt.message))) {
            return;
          }
          this.onRestart();
          break;
        }
        case 'quit_runner': {
          const snap = this.daemon.getStateSnapshot();
          const prompt = shouldConfirmBeforeExit(snap.activeTurnCount, 'quit');
          if (prompt && !(await this.confirm(prompt.title, prompt.message))) {
            return;
          }
          this.onQuit();
          break;
        }
        case 'quit_runner_and_stop_strata': {
          const snap = this.daemon.getStateSnapshot();
          const prompt = shouldConfirmBeforeExit(
            snap.activeTurnCount,
            'quit_and_stop_strata',
          );
          if (prompt && !(await this.confirm(prompt.title, prompt.message))) {
            return;
          }
          const running = this.strataStatuses.filter((inst) =>
            isStrataInstanceRunning(inst.state),
          );
          if (running.length > 0) {
            this.pendingActionLabel = 'Stopping Strata...';
            this.pushStateNow();
            this.showBalloon(
              'AgentMesh Runner',
              `Stopping ${running.length} Strata instance${running.length === 1 ? '' : 's'}...`,
              'info',
            );
            for (const inst of running) {
              try {
                await this.daemon.controlStrata(inst.instanceId ?? 'default', 'stop', {
                  reason: 'manual',
                });
              } catch (err) {
                this.logger?.warn?.(
                  `[tray] Failed to stop Strata instance "${inst.instanceId ?? 'default'}": ${err instanceof Error ? err.message : String(err)}`,
                );
              }
            }
          }
          this.onQuit();
          break;
        }
      }
    } catch (err) {
      this.logger?.warn?.(
        `[tray] Unhandled action error: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    if (this.pushTimer) {
      clearTimeout(this.pushTimer);
      this.pushTimer = null;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    // Cancel any pending restart so shutdown never spawns a late worker.
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    this.clearHealthyTimer();
    this.resolveAllConfirms(false);
    try {
      await this.transport.dispose(1_500);
    } catch {
      // Never throw during shutdown
    }
  }
}
