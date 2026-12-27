import path from 'node:path';
import type {
  RunnerStrataInstanceStatus,
  RunnerStrataStatus,
  StrataControlAction,
  StrataInstallJobStatus,
} from '@agentmesh/shared';
import type { RunnerConfig } from '../config.js';
import type {
  InstallModelParams,
  PullModelParams,
  RemoveModelParams,
} from './polystrata-installer.js';
import {
  StrataManager,
  isValidStrataPresetName,
  type StrataControlOutcome,
  type StrataExecFn,
  type StrataManagerLogger,
} from './strata-manager.js';

export interface StrataFleetInstanceConfig {
  instanceId: string;
  preset?: string;
  port?: number;
  displayName?: string;
}

const INSTANCE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export function isValidStrataInstanceId(name: string | null | undefined): name is string {
  if (!name) return false;
  return INSTANCE_ID_RE.test(name) && !name.includes('..');
}

export interface StrataFleetManagerOptions {
  config: RunnerConfig;
  /** The legacy default-instance manager (reused as the fleet's `default` instance). */
  primaryManager: StrataManager;
  platform?: NodeJS.Platform;
  execImpl?: StrataExecFn;
  readFileImpl?: (filePath: string) => Promise<string>;
  writeFileImpl?: (filePath: string, content: string) => Promise<void>;
  onStatusChange?: (statuses: RunnerStrataInstanceStatus[]) => void;
  onJobProgress?: (instanceId: string, job: StrataInstallJobStatus) => void;
  logger?: StrataManagerLogger;
}

/**
 * Manages the multi-instance Strata fleet on one machine. The primary
 * (legacy) StrataManager remains the `default` instance; extra instances are
 * declared in `<stateRoot>/strata-fleet.json`:
 *
 * ```json
 * { "instances": [
 *   { "instanceId": "qwen-35b", "preset": "qwen4-35b", "port": 8081 }
 * ] }
 * ```
 *
 * Each extra instance gets its own StrataManager with per-instance persisted
 * config (`strata-control-<instanceId>.json`), so auto-start / idle-stop /
 * preset choices are independent per instance.
 */
export class StrataFleetManager {
  private readonly config: RunnerConfig;
  private readonly primaryManager: StrataManager;
  private readonly platform: NodeJS.Platform;
  private readonly execImpl?: StrataExecFn;
  private readonly readFileImpl?: (filePath: string) => Promise<string>;
  private readonly writeFileImpl?: (filePath: string, content: string) => Promise<void>;
  private readonly onStatusChange?: (statuses: RunnerStrataInstanceStatus[]) => void;
  private readonly onJobProgress?: (instanceId: string, job: StrataInstallJobStatus) => void;
  private readonly logger?: StrataManagerLogger;
  private readonly extraManagers = new Map<string, StrataManager>();
  private fleetConfigLoaded = false;
  private fleetInstances: StrataFleetInstanceConfig[] = [];

  constructor(options: StrataFleetManagerOptions) {
    this.config = options.config;
    this.primaryManager = options.primaryManager;
    this.platform = options.platform ?? process.platform;
    this.execImpl = options.execImpl;
    this.readFileImpl = options.readFileImpl;
    this.writeFileImpl = options.writeFileImpl;
    this.onStatusChange = options.onStatusChange;
    this.onJobProgress = options.onJobProgress;
    this.logger = options.logger;
  }

  private get pathApi(): typeof path.posix {
    return this.platform === 'win32' ? path.win32 : path.posix;
  }

  private get fleetConfigPath(): string {
    return this.pathApi.join(this.config.stateRoot, 'strata-fleet.json');
  }

  async loadFleetInstances(): Promise<StrataFleetInstanceConfig[]> {
    if (this.fleetConfigLoaded) return this.fleetInstances;
    this.fleetConfigLoaded = true;
    try {
      const read =
        this.readFileImpl ??
        (async (filePath: string) => {
          const fs = await import('node:fs/promises');
          return fs.readFile(filePath, 'utf8');
        });
      const raw = await read(this.fleetConfigPath);
      const parsed = JSON.parse(raw) as { instances?: unknown };
      const list = Array.isArray(parsed.instances) ? parsed.instances : [];
      const seen = new Set<string>(['default']);
      const valid: StrataFleetInstanceConfig[] = [];
      for (const entry of list) {
        if (!entry || typeof entry !== 'object') continue;
        const candidate = entry as Record<string, unknown>;
        const instanceId =
          typeof candidate.instanceId === 'string' ? candidate.instanceId.trim() : '';
        if (!isValidStrataInstanceId(instanceId) || seen.has(instanceId)) continue;
        seen.add(instanceId);
        const preset =
          typeof candidate.preset === 'string' && isValidStrataPresetName(candidate.preset)
            ? candidate.preset
            : undefined;
        const port =
          typeof candidate.port === 'number' &&
          Number.isInteger(candidate.port) &&
          candidate.port >= 1 &&
          candidate.port <= 65535
            ? candidate.port
            : undefined;
        const displayName =
          typeof candidate.displayName === 'string' && candidate.displayName.trim()
            ? candidate.displayName.trim()
            : undefined;
        valid.push({ instanceId, ...(preset ? { preset } : {}), ...(port ? { port } : {}), ...(displayName ? { displayName } : {}) });
      }
      this.fleetInstances = valid;
    } catch {
      this.fleetInstances = [];
    }
    return this.fleetInstances;
  }

  /** All instance managers (primary first). */
  async listManagers(): Promise<StrataManager[]> {
    const extras = await this.loadFleetInstances();
    for (const instance of extras) {
      if (!this.extraManagers.has(instance.instanceId)) {
        this.extraManagers.set(
          instance.instanceId,
          new StrataManager({
            config: {
              ...this.config,
              strata: {
                ...this.config.strata,
                ...(instance.port !== undefined ? { port: instance.port } : {}),
              },
            },
            instanceId: instance.instanceId,
            // Pre-start auto-reclaim must never trim another running Strata
            // instance, so extra managers protect the whole fleet.
            protectedPidsProvider: () => this.getProtectedPids(),
            ...(this.execImpl ? { execImpl: this.execImpl } : {}),
            ...(this.onJobProgress ? { onJobProgress: this.onJobProgress } : {}),
            ...(this.logger ? { logger: this.logger } : {}),
          }),
        );
      }
    }
    // Drop managers for instances removed from the fleet config.
    const validIds = new Set(extras.map((entry) => entry.instanceId));
    for (const instanceId of Array.from(this.extraManagers.keys())) {
      if (!validIds.has(instanceId)) {
        this.extraManagers.delete(instanceId);
      }
    }
    return [this.primaryManager, ...Array.from(this.extraManagers.values())];
  }

  /**
   * Union of protected PIDs across every fleet instance (persisted server.py
   * PIDs + active listening-port PIDs). Used to keep RAM reclaim from
   * trimming or killing any running Strata instance.
   */
  async getProtectedPids(): Promise<number[]> {
    const managers = await this.listManagers().catch(() => []);
    const pids = new Set<number>();
    for (const manager of managers) {
      const instancePids = await manager.getProtectedPids().catch(() => []);
      for (const pid of instancePids) pids.add(pid);
    }
    return Array.from(pids);
  }

  getManager(instanceId: string | undefined): StrataManager {
    if (!instanceId || instanceId === 'default') {
      return this.primaryManager;
    }
    return this.extraManagers.get(instanceId) ?? this.primaryManager;
  }

  /**
   * Enriches a bare RunnerStrataStatus (from probeStatus/control/updateConfig)
   * with the fleet instance identity (instanceId + displayName) so consumers
   * like the tray controller can key entries correctly instead of defaulting
   * every status to 'default'.
   */
  private async enrichStatus(
    instanceId: string | undefined,
    status: RunnerStrataStatus,
  ): Promise<RunnerStrataInstanceStatus> {
    const resolvedId = instanceId || 'default';
    // Ensure fleet config is loaded so we can resolve displayName for
    // non-default instances. loadFleetInstances() is idempotent.
    await this.loadFleetInstances();
    const instanceConfig =
      resolvedId === 'default'
        ? undefined
        : this.fleetInstances.find((entry) => entry.instanceId === resolvedId);
    return {
      ...status,
      instanceId: resolvedId,
      ...(instanceConfig?.displayName ? { displayName: instanceConfig.displayName } : {}),
    };
  }

  getLogTargets(): Array<{ instanceId: string; logPath: string }> {
    const managers = [this.primaryManager, ...Array.from(this.extraManagers.values())];
    return managers.map((manager) => ({
      instanceId: manager.instanceId,
      logPath: manager.logFilePath,
    }));
  }

  async getStatuses(options: { maxAgeMs?: number } = {}): Promise<RunnerStrataInstanceStatus[]> {
    const managers = await this.listManagers();
    const statuses: RunnerStrataInstanceStatus[] = [];
    for (const manager of managers) {
      try {
        const status = await manager.getStatus({ maxAgeMs: options.maxAgeMs ?? 0 });
        const instanceId = manager.instanceId ?? 'default';
        const instanceConfig =
          instanceId === 'default'
            ? undefined
            : this.fleetInstances.find((entry) => entry.instanceId === instanceId);
        statuses.push({
          ...status,
          instanceId,
          ...(instanceConfig?.displayName ? { displayName: instanceConfig.displayName } : {}),
        });
      } catch (err) {
        this.logger?.warn?.(
          `Strata fleet status probe failed for instance "${manager.instanceId ?? 'default'}"`,
          { error: err instanceof Error ? err.message : String(err) },
        );
      }
    }
    this.onStatusChange?.(statuses);
    return statuses;
  }

  async control(
    instanceId: string | undefined,
    action: StrataControlAction,
    options: {
      preset?: string;
      model?: string;
      reason?: 'manual' | 'auto_start' | 'idle_timeout';
      force?: boolean;
    } = {},
  ): Promise<StrataControlOutcome> {
    const manager = this.getManager(instanceId);
    const outcome = await manager.control(action, options);
    return {
      ...outcome,
      status: await this.enrichStatus(instanceId, outcome.status),
    };
  }

  async updateConfig(
    instanceId: string | undefined,
    input: {
      autoStartEnabled?: boolean;
      idleStopMinutes?: number;
      preset?: string;
      model?: string | null;
      contextTokens?: number | null;
      dataDir?: string | null;
      switchOnRequest?: boolean;
    },
  ): Promise<StrataControlOutcome> {
    const manager = this.getManager(instanceId);
    const outcome = await manager.updateConfig(input);
    return {
      ...outcome,
      status: await this.enrichStatus(instanceId, outcome.status),
    };
  }

  async getCatalog(instanceId: string | undefined) {
    const manager = this.getManager(instanceId);
    return manager.getCatalog();
  }

  async getServerLogs(instanceId: string | undefined, maxLines?: number) {
    const manager = this.getManager(instanceId);
    return manager.readServerLogs(maxLines);
  }

  async installModel(instanceId: string | undefined, params: InstallModelParams) {
    const manager = this.getManager(instanceId);
    return manager.installModel(params);
  }

  async removeModel(instanceId: string | undefined, params: RemoveModelParams) {
    const manager = this.getManager(instanceId);
    return manager.removeModel(params);
  }

  async cancelJob(instanceId: string | undefined, jobId?: string) {
    const manager = this.getManager(instanceId);
    return manager.cancelJob(jobId);
  }

  async prepareModelExport(instanceId: string | undefined, model: string) {
    const manager = this.getManager(instanceId);
    return manager.prepareModelExport(model);
  }

  async closeModelExport(instanceId: string | undefined, exportId: string) {
    const manager = this.getManager(instanceId);
    return manager.closeModelExport(exportId);
  }

  async pullModel(instanceId: string | undefined, params: PullModelParams) {
    const manager = this.getManager(instanceId);
    return manager.pullModel(params);
  }

  /** Resolves the loopback endpoint + local API key for a tunneled request. */
  async resolveLocalEndpoint(
    instanceId: string | undefined,
  ): Promise<{ port: number; apiKey: string | null } | null> {
    const manager = this.getManager(instanceId);
    const endpoint = await manager.getLocalEndpoint();
    if (!endpoint) return null;
    const apiKey = await manager.getApiKey().catch(() => null);
    return { port: endpoint.port, apiKey };
  }
}
