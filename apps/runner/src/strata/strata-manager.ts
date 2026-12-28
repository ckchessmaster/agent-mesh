import { spawn, type ChildProcess } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  ClearMemoryResult,
  RunnerGpuInfo,
  RunnerStrataBindStatus,
  RunnerStrataState,
  RunnerStrataStatus,
  StrataControlAction,
  StrataExportFileEntry,
  StrataInstallJobStatus,
  StrataInstalledModel,
} from '@agentmesh/shared';
import type { RunnerConfig, StrataAccessMode } from '../config.js';
import { clearRunnerMemory } from '../memory/ram-reclaim.js';
import {
  execInProcessGroup,
  isProcessAlive,
  killProcessTree,
  type ExecInProcessGroupResult,
} from '../process/kill-tree.js';
import { detectHostGpus } from './gpu-detect.js';
import { PolyStrataBootstrap } from './polystrata-bootstrap.js';
import {
  PolyStrataInstaller,
  type InstallModelParams,
  type PullModelParams,
  type RemoveModelParams,
} from './polystrata-installer.js';
import { buildAndWriteOverlayConfig } from './polystrata-overlay.js';
import {
  PolyStrataExportManager,
  collectModelExportFiles,
  expandGgufShardPaths,
  extractCandidatePathsFromConfig,
} from './polystrata-transfer.js';

const PRESET_NAME_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const DEFAULT_STRATA_PORT = 8080;
const FIREWALL_CACHE_TTL_MS = 5 * 60_000;
const POST_LOAD_LOW_FREE_RAM_MB = 4096;
const POST_LOAD_HIGH_COMMIT_PERCENT = 90;
const COMMIT_PROBE_CACHE_TTL_MS = 30_000;
const HTTP_PROBE_TIMEOUT_MS = 2_500;
const MIN_CONTEXT_TOKENS = 1024;
const MAX_CONTEXT_TOKENS = 2_097_152;

export interface StrataPersistedConfig {
  autoStartEnabled: boolean;
  idleStopMinutes: number;
  preset: string | null;
  model: string | null;
  contextTokens: number | null;
  dataDir: string | null;
  switchOnRequest: boolean;
}

export interface PolyStrataPidState {
  pid: number;
  startedAt: string;
  port: number;
  model: string;
  configPath: string;
  overlayPath: string;
}

export interface StrataManagerLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export type StrataExecFn = (
  command: string,
  args: readonly string[],
  options?: { timeoutMs?: number; cwd?: string; env?: NodeJS.ProcessEnv },
) => Promise<ExecInProcessGroupResult>;

export interface StrataManagerOptions {
  config: RunnerConfig;
  /**
   * Fleet instance key. The legacy single-instance manager uses `default`;
   * additional instances on the same machine get their own
   * manager + persisted config file (`strata-control-<instanceId>.json`).
   */
  instanceId?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  bootstrap?: PolyStrataBootstrap;
  installer?: PolyStrataInstaller;
  execImpl?: StrataExecFn;
  spawnDetachedImpl?: (
    command: string,
    args: readonly string[],
    options: { cwd: string; env: NodeJS.ProcessEnv; logPath: string },
  ) => Promise<{ pid: number; child?: ChildProcess }>;
  isProcessAliveImpl?: (pid: number) => boolean;
  killProcessTreeImpl?: typeof killProcessTree;
  detectGpusImpl?: () => Promise<RunnerGpuInfo[]>;
  fetchImpl?: typeof fetch;
  fileExistsImpl?: (filePath: string) => Promise<boolean>;
  readFileImpl?: (filePath: string) => Promise<string>;
  writeFileImpl?: (filePath: string, content: string) => Promise<void>;
  rmFileImpl?: (filePath: string) => Promise<void>;
  readDirImpl?: (dirPath: string) => Promise<string[]>;
  getNetworkInterfacesImpl?: () => ReturnType<typeof os.networkInterfaces>;
  getFreeMemBytesImpl?: () => number;
  getCommitInfoImpl?: () => Promise<{ usedMb: number; limitMb: number } | null>;
  clearMemoryImpl?: (options?: {
    mode?: 'safe' | 'aggressive';
    protectedPids?: readonly number[];
  }) => Promise<ClearMemoryResult>;
  /**
   * Optional provider of fleet-wide protected PIDs (all Strata instances on
   * this machine). Passed into pre-start auto-reclaim so it never trims
   * another running Strata instance.
   */
  protectedPidsProvider?: () => readonly number[] | Promise<readonly number[]>;
  onStatusChange?: (status: RunnerStrataStatus) => void;
  onJobProgress?: (instanceId: string, job: StrataInstallJobStatus) => void;
  logger?: StrataManagerLogger;
  /** Override poll timings in tests. */
  startPollIntervalMs?: number;
  stopPollIntervalMs?: number;
  stopPollTimeoutMs?: number;
  restartSettleMs?: number;
}

export interface StrataControlOutcome {
  ok: boolean;
  action: StrataControlAction | 'config_update';
  status: RunnerStrataStatus;
  error: string | null;
  durationMs: number;
}

const defaultLogger: StrataManagerLogger = {
  info(message, meta) {
    console.log(meta ? `[strata] ${message} ${JSON.stringify(meta)}` : `[strata] ${message}`);
  },
  warn(message, meta) {
    console.warn(meta ? `[strata] ${message} ${JSON.stringify(meta)}` : `[strata] ${message}`);
  },
  error(message, meta) {
    console.error(meta ? `[strata] ${message} ${JSON.stringify(meta)}` : `[strata] ${message}`);
  },
};

async function defaultFileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath, fsSync.constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function defaultReadFile(filePath: string): Promise<string> {
  return fs.readFile(filePath, 'utf8');
}

async function defaultWriteFile(filePath: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, 'utf8');
}

async function defaultRmFile(filePath: string): Promise<void> {
  await fs.rm(filePath, { force: true });
}

async function defaultReadDir(dirPath: string): Promise<string[]> {
  return fs.readdir(dirPath);
}

function defaultExec(
  command: string,
  args: readonly string[],
  options: { timeoutMs?: number; cwd?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<ExecInProcessGroupResult> {
  return execInProcessGroup(command, args, {
    timeoutMs: options.timeoutMs ?? 15_000,
    cwd: options.cwd,
    env: options.env,
    graceMs: 1_500,
  });
}

async function defaultSpawnDetached(
  command: string,
  args: readonly string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; logPath: string },
): Promise<{ pid: number; child?: ChildProcess }> {
  await fs.mkdir(path.dirname(options.logPath), { recursive: true });
  const logHandle = await fs.open(options.logPath, 'a');
  try {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      detached: true,
      stdio: ['ignore', logHandle.fd, logHandle.fd],
      windowsHide: true,
    });
    if (!child.pid) {
      throw new Error(`Failed to spawn ${command}: missing PID`);
    }
    child.unref();
    return { pid: child.pid, child };
  } finally {
    await logHandle.close().catch(() => undefined);
  }
}

export function isValidStrataPresetName(name: string | null | undefined): name is string {
  if (!name) return false;
  return PRESET_NAME_RE.test(name) && !name.includes('..');
}

export function isValidStrataModelName(name: string | null | undefined): name is string {
  if (typeof name !== 'string') return false;
  const trimmed = name.trim();
  if (trimmed.length === 0 || trimmed.length > 256) return false;
  if (trimmed.includes('..') || trimmed.includes('/') || trimmed.includes('\\')) return false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

export function isValidStrataContextTokens(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= MIN_CONTEXT_TOKENS &&
    value <= MAX_CONTEXT_TOKENS
  );
}

export function parseStrataContextValue(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.floor(value);
  }
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim().toLowerCase();
  if (!trimmed) return null;
  const suffixMatch = /^(\d+(?:\.\d+)?)\s*([km])$/.exec(trimmed);
  if (suffixMatch) {
    const num = Number.parseFloat(suffixMatch[1]!);
    const mult = suffixMatch[2] === 'm' ? 1024 * 1024 : 1024;
    const computed = Math.round(num * mult);
    return computed > 0 ? computed : null;
  }
  if (/^\d+$/.test(trimmed)) {
    const parsed = Number.parseInt(trimmed, 10);
    return parsed > 0 ? parsed : null;
  }
  return null;
}

function extractArgTokens(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((v): v is string => typeof v === 'string');
  }
  if (typeof value === 'string') {
    return value.trim().split(/\s+/).filter(Boolean);
  }
  return [];
}

function readFlagValue(tokens: readonly string[], flag: string): string | null {
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token === flag && i + 1 < tokens.length) {
      return tokens[i + 1]!;
    }
    if (token.startsWith(`${flag}=`)) {
      return token.slice(flag.length + 1);
    }
  }
  return null;
}

function parseAccessFromHost(host: string | null): StrataAccessMode | null {
  if (!host) return null;
  const normalized = host.trim().toLowerCase().replace(/^\[/, '').replace(/\]$/, '');
  if (normalized === '127.0.0.1' || normalized === '::1' || normalized === 'localhost') {
    return 'local';
  }
  if (normalized === '0.0.0.0' || normalized === '::' || normalized === '*') {
    return 'lan';
  }
  return 'lan';
}

function parseAccessFromJson(obj: Record<string, unknown>): StrataAccessMode | null {
  const accessVal = typeof obj.access === 'string' ? obj.access.trim().toLowerCase() : null;
  if (accessVal === 'lan' || accessVal === 'local') {
    return accessVal;
  }
  if (typeof obj.host === 'string') {
    return parseAccessFromHost(obj.host);
  }
  for (const key of ['args_written', 'args', 'args_derived', 'user_args'] as const) {
    const tokens = extractArgTokens(obj[key]);
    if (tokens.length === 0) continue;
    const accessFlag = readFlagValue(tokens, '--access')?.toLowerCase();
    if (accessFlag === 'lan' || accessFlag === 'local') {
      return accessFlag;
    }
    const hostFlag = readFlagValue(tokens, '--host');
    const fromHost = parseAccessFromHost(hostFlag);
    if (fromHost) {
      return fromHost;
    }
  }
  return null;
}

function parsePortFromJson(obj: Record<string, unknown>): number | null {
  if (typeof obj.port === 'number' && Number.isInteger(obj.port) && obj.port >= 1 && obj.port <= 65535) {
    return obj.port;
  }
  if (typeof obj.port === 'string' && /^\d+$/.test(obj.port.trim())) {
    const port = Number.parseInt(obj.port.trim(), 10);
    if (port >= 1 && port <= 65535) return port;
  }
  for (const key of ['args_written', 'args', 'args_derived', 'user_args'] as const) {
    const tokens = extractArgTokens(obj[key]);
    const portStr = readFlagValue(tokens, '--port');
    if (portStr && /^\d+$/.test(portStr)) {
      const port = Number.parseInt(portStr, 10);
      if (port >= 1 && port <= 65535) return port;
    }
  }
  return null;
}

function parseContextFromJson(obj: Record<string, unknown>): number | null {
  for (const key of ['args_written', 'args', 'args_derived', 'user_args'] as const) {
    const tokens = extractArgTokens(obj[key]);
    if (tokens.length === 0) continue;
    const maxCtx = readFlagValue(tokens, '--max-context') ?? readFlagValue(tokens, '--ctx-size');
    const parsed = parseStrataContextValue(maxCtx);
    if (parsed !== null) {
      return parsed;
    }
  }
  for (const key of ['max_context', 'maxContext', 'contextTokens', 'context_tokens', 'context'] as const) {
    const parsed = parseStrataContextValue(obj[key]);
    if (parsed !== null) {
      return parsed;
    }
  }
  return null;
}

function parseModelFromJson(obj: Record<string, unknown>): string | null {
  for (const key of ['model_name', 'model_id', 'modelId', 'model'] as const) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  for (const key of ['args_written', 'args', 'args_derived', 'user_args'] as const) {
    const tokens = extractArgTokens(obj[key]);
    const modelFlag = readFlagValue(tokens, '--model') ?? readFlagValue(tokens, '--alias');
    if (modelFlag && modelFlag.trim().length > 0) {
      return modelFlag.trim();
    }
  }
  return null;
}

export function extractPortFromListenAddress(addr: string): number | null {
  const trimmed = addr.trim();
  const lastColon = trimmed.lastIndexOf(':');
  if (lastColon < 0) return null;
  const portStr = trimmed.slice(lastColon + 1);
  if (!/^\d+$/.test(portStr)) return null;
  const port = Number.parseInt(portStr, 10);
  return port >= 1 && port <= 65535 ? port : null;
}

export function extractHostFromListenAddress(addr: string): string {
  const trimmed = addr.trim();
  const lastColon = trimmed.lastIndexOf(':');
  if (lastColon <= 0) return trimmed;
  return trimmed.slice(0, lastColon).replace(/^\[/, '').replace(/\]$/, '').toLowerCase();
}

export function isLoopbackBindHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[/, '').replace(/\]$/, '');
  return (
    normalized === '127.0.0.1' ||
    normalized === '::1' ||
    normalized === 'localhost' ||
    normalized.startsWith('127.')
  );
}

export function parseListeningSockets(
  output: string,
  port: number,
  platform: NodeJS.Platform,
): { listenAddresses: string[]; bindStatus: RunnerStrataBindStatus } {
  const listenAddresses: string[] = [];
  const seen = new Set<string>();

  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const cols = line.split(/\s+/);

    if (platform === 'win32') {
      if (cols.length < 4) continue;
      const proto = cols[0]!.toUpperCase();
      const state = cols[3]!.toUpperCase();
      if (!proto.startsWith('TCP') || state !== 'LISTENING') continue;
      const localAddr = cols[1]!;
      if (extractPortFromListenAddress(localAddr) !== port) continue;
      if (!seen.has(localAddr)) {
        seen.add(localAddr);
        listenAddresses.push(localAddr);
      }
    } else {
      if (!/^LISTEN\b/i.test(cols[0] ?? '') && !cols.includes('LISTEN')) continue;
      const localAddr = cols.find((col) => extractPortFromListenAddress(col) === port);
      if (!localAddr) continue;
      if (!seen.has(localAddr)) {
        seen.add(localAddr);
        listenAddresses.push(localAddr);
      }
    }
  }

  if (listenAddresses.length === 0) {
    return { listenAddresses: [], bindStatus: 'not_listening' };
  }

  const hasNonLoopback = listenAddresses.some((addr) => {
    const host = extractHostFromListenAddress(addr);
    return !isLoopbackBindHost(host);
  });

  return {
    listenAddresses,
    bindStatus: hasNonLoopback ? 'lan' : 'loopback_only',
  };
}

export function parseListeningPids(
  output: string,
  port: number,
  platform: NodeJS.Platform,
): number[] {
  const pids = new Set<number>();
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const cols = line.split(/\s+/);
    if (platform === 'win32') {
      if (cols.length < 5) continue;
      const proto = cols[0]!.toUpperCase();
      const state = cols[3]!.toUpperCase();
      if (!proto.startsWith('TCP') || state !== 'LISTENING') continue;
      if (extractPortFromListenAddress(cols[1]!) !== port) continue;
      const pid = Number(cols[4]);
      if (Number.isInteger(pid) && pid > 0) {
        pids.add(pid);
      }
    } else {
      if (!/^LISTEN\b/i.test(cols[0] ?? '') && !cols.includes('LISTEN')) continue;
      if (!cols.some((col) => extractPortFromListenAddress(col) === port)) continue;
      for (const match of line.matchAll(/pid=(\d+)/g)) {
        const pid = Number(match[1]);
        if (Number.isInteger(pid) && pid > 0) {
          pids.add(pid);
        }
      }
    }
  }
  return [...pids];
}

/**
 * Manages AgentMesh-managed `simplexai-labs/PolyStrata` (`terminal/serve/server.py`,
 * `terminal/strata-*.json`, runner-owned overlay configs, and live HTTP model switching).
 */
export class StrataManager {
  private readonly config: RunnerConfig;
  private readonly platform: NodeJS.Platform;
  private readonly env: NodeJS.ProcessEnv;
  private readonly execImpl: StrataExecFn;
  private readonly spawnDetachedImpl: NonNullable<StrataManagerOptions['spawnDetachedImpl']>;
  private readonly isProcessAliveImpl: (pid: number) => boolean;
  private readonly killProcessTreeImpl: typeof killProcessTree;
  private readonly detectGpusImpl: () => Promise<RunnerGpuInfo[]>;
  private readonly fetchImpl: typeof fetch;
  private readonly fileExistsImpl: (filePath: string) => Promise<boolean>;
  private readonly readFileImpl: (filePath: string) => Promise<string>;
  private readonly writeFileImpl: (filePath: string, content: string) => Promise<void>;
  private readonly rmFileImpl: (filePath: string) => Promise<void>;
  private readonly readDirImpl: (dirPath: string) => Promise<string[]>;
  private readonly getNetworkInterfacesImpl: () => ReturnType<typeof os.networkInterfaces>;
  private readonly getFreeMemBytesImpl: () => number;
  private readonly getCommitInfoImpl: () => Promise<{ usedMb: number; limitMb: number } | null>;
  private readonly clearMemoryImpl: (options?: {
    mode?: 'safe' | 'aggressive';
    protectedPids?: readonly number[];
  }) => Promise<ClearMemoryResult>;
  /**
   * Supplies fleet-wide protected PIDs so auto-reclaim never trims other
   * Strata instances. Late-bindable via `setProtectedPidsProvider()` (the
   * fleet manager is constructed after the primary manager it protects).
   */
  private protectedPidsProvider?: () => readonly number[] | Promise<readonly number[]>;
  private readonly onStatusChange?: (status: RunnerStrataStatus) => void;
  private readonly onJobProgress?: (instanceId: string, job: StrataInstallJobStatus) => void;
  private readonly logger: StrataManagerLogger;
  private readonly startPollIntervalMs: number;
  private readonly stopPollIntervalMs: number;
  private readonly stopPollTimeoutMs: number;
  private readonly restartSettleMs: number;

  readonly bootstrap: PolyStrataBootstrap;
  readonly installer: PolyStrataInstaller;
  private readonly exportManager = new PolyStrataExportManager();
  readonly instanceId: string;

  private persistedConfig: StrataPersistedConfig;
  private configLoaded = false;
  private lastStatus: RunnerStrataStatus | null = null;
  private lastStatusAt = 0;
  private lastLaunchError: string | null = null;
  private transitionalState:
    | 'starting'
    | 'stopping'
    | 'bootstrapping'
    | 'installing_model'
    | 'switching_model'
    | null = null;
  private activeJob: StrataInstallJobStatus | null = null;
  private inFlightOp: { action: StrataControlAction; promise: Promise<StrataControlOutcome> } | null = null;
  private firewallCache = new Map<number, { ok: boolean | null; checkedAt: number }>();
  private commitInfoCache: { value: { usedMb: number; limitMb: number } | null; checkedAt: number } | null = null;

  constructor(options: StrataManagerOptions) {
    this.config = options.config;
    this.instanceId = options.instanceId && options.instanceId.trim() ? options.instanceId.trim() : 'default';
    this.platform = options.platform ?? process.platform;
    this.env = options.env ?? process.env;
    this.execImpl = options.execImpl ?? defaultExec;
    this.spawnDetachedImpl = options.spawnDetachedImpl ?? defaultSpawnDetached;
    this.isProcessAliveImpl = options.isProcessAliveImpl ?? isProcessAlive;
    this.killProcessTreeImpl = options.killProcessTreeImpl ?? killProcessTree;
    this.detectGpusImpl =
      options.detectGpusImpl ?? (() => detectHostGpus({ platform: this.platform }));
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.fileExistsImpl = options.fileExistsImpl ?? defaultFileExists;
    this.readFileImpl = options.readFileImpl ?? defaultReadFile;
    this.writeFileImpl = options.writeFileImpl ?? defaultWriteFile;
    this.rmFileImpl = options.rmFileImpl ?? defaultRmFile;
    this.readDirImpl = options.readDirImpl ?? defaultReadDir;
    this.getNetworkInterfacesImpl = options.getNetworkInterfacesImpl ?? os.networkInterfaces;
    this.getFreeMemBytesImpl = options.getFreeMemBytesImpl ?? os.freemem;
    this.getCommitInfoImpl =
      options.getCommitInfoImpl ?? (() => this.probeWin32CommitInfoCached());
    this.clearMemoryImpl =
      options.clearMemoryImpl ??
      (async (opts) =>
        clearRunnerMemory({
          mode: opts?.mode ?? 'safe',
          // Always protect this instance (plus fleet-wide PIDs from the
          // provider) from working-set trimming.
          protectedPids: [
            ...(await this.getProtectedPids()),
            ...(opts?.protectedPids ?? []),
            ...((await this.protectedPidsProvider?.()) ?? []),
          ],
          platform: this.platform,
          execImpl: this.execImpl,
          getFreeMemBytesImpl: this.getFreeMemBytesImpl,
        }));
    this.protectedPidsProvider = options.protectedPidsProvider;
    this.onStatusChange = options.onStatusChange;
    this.onJobProgress = options.onJobProgress;
    this.logger = options.logger ?? defaultLogger;
    this.startPollIntervalMs = options.startPollIntervalMs ?? 500;
    this.stopPollIntervalMs = options.stopPollIntervalMs ?? 500;
    this.stopPollTimeoutMs = options.stopPollTimeoutMs ?? 15_000;
    this.restartSettleMs = options.restartSettleMs ?? 500;

    this.bootstrap =
      options.bootstrap ??
      new PolyStrataBootstrap({
        polystrataDir: this.config.strata.polystrataDir,
        repoUrl: this.config.strata.polystrataRepo,
        repoRef: this.config.strata.polystrataRef,
        stateRoot: this.config.stateRoot,
        platform: this.platform,
        env: this.env,
        execImpl: this.execImpl,
        fileExistsImpl: this.fileExistsImpl,
        readDirImpl: this.readDirImpl,
        // Without this the default bootstrap (ref "latest") hits the real
        // GitHub Releases API during resolveCheckoutRef()/resolveSetupEnv(),
        // which stalls hermetic tests and offline runners on slow networks.
        fetchImpl: this.fetchImpl,
      });

    this.installer =
      options.installer ??
      new PolyStrataInstaller({
        bootstrap: this.bootstrap,
        polystrataDir: this.config.strata.polystrataDir,
        stateRoot: this.config.stateRoot,
        defaultDataDir: this.config.strata.dataDir,
        platform: this.platform,
        env: this.env,
        execImpl: this.execImpl,
        fileExistsImpl: this.fileExistsImpl,
        readFileImpl: this.readFileImpl,
        readDirImpl: this.readDirImpl,
        detectGpusImpl: this.detectGpusImpl,
      });

    this.persistedConfig = {
      autoStartEnabled: this.config.strata.autoStartDefault,
      idleStopMinutes: this.config.strata.idleStopMinutesDefault,
      preset: null,
      model: null,
      contextTokens: null,
      dataDir: null,
      switchOnRequest: true,
    };
  }

  private get pathApi(): typeof path.posix {
    return this.platform === 'win32' ? path.win32 : path.posix;
  }

  private get polystrataDir(): string {
    return this.config.strata.polystrataDir;
  }

  private get terminalDir(): string {
    return this.pathApi.join(this.polystrataDir, 'terminal');
  }

  private get controlConfigPath(): string {
    const fileName =
      this.instanceId === 'default'
        ? 'strata-control.json'
        : `strata-control-${this.instanceId}.json`;
    return this.pathApi.join(this.config.stateRoot, fileName);
  }

  private get pidStatePath(): string {
    return this.pathApi.join(this.config.stateRoot, `polystrata-server-${this.instanceId}.json`);
  }

  private get overlayConfigPath(): string {
    return this.pathApi.join(this.terminalDir, `polystrata-overlay-${this.instanceId}.json`);
  }

  private get legacyOverlayConfigPath(): string {
    return this.pathApi.join(this.config.stateRoot, `polystrata-overlay-${this.instanceId}.json`);
  }

  private isPathOutsideDir(filePath: string, dirPath: string): boolean {
    const resolvedFileDir = this.pathApi.dirname(this.pathApi.resolve(filePath));
    const resolvedDir = this.pathApi.resolve(dirPath);
    if (this.platform === 'win32') {
      return resolvedFileDir.toLowerCase() !== resolvedDir.toLowerCase();
    }
    return resolvedFileDir !== resolvedDir;
  }

  private async findMissingModelFiles(obj: Record<string, unknown>): Promise<string[]> {
    const candidates = extractCandidatePathsFromConfig(obj);
    const weightPaths = new Set<string>();
    const weightExtRe = /\.(gguf|safetensors|bin|ggml)$/i;

    for (const candidate of candidates) {
      if (!this.pathApi.isAbsolute(candidate)) continue;
      if (!weightExtRe.test(candidate)) continue;
      const expanded = expandGgufShardPaths(this.pathApi.resolve(candidate), this.pathApi);
      for (const p of expanded) {
        weightPaths.add(p);
      }
    }

    const missing: string[] = [];
    const seenMissing = new Set<string>();
    for (const filePath of weightPaths) {
      const exists = await this.fileExistsImpl(filePath);
      if (!exists) {
        const name = this.pathApi.basename(filePath);
        const key = this.platform === 'win32' ? name.toLowerCase() : name;
        if (!seenMissing.has(key)) {
          seenMissing.add(key);
          missing.push(name);
        }
      }
    }
    return missing;
  }

  get logFilePath(): string {
    return this.serverLogPath;
  }

  private get serverLogPath(): string {
    return this.pathApi.join(this.config.stateRoot, `polystrata-server-${this.instanceId}.log`);
  }

  private async getServerLogSize(): Promise<number> {
    try {
      const stat = await fs.stat(this.serverLogPath);
      return stat.size;
    } catch {
      return 0;
    }
  }

  private async readServerLogTail(options?: {
    maxLines?: number;
    maxBytes?: number;
    startOffset?: number;
  }): Promise<{ content: string; truncated: boolean }> {
    const maxLines = options?.maxLines ?? 40;
    const maxBytes = options?.maxBytes ?? 16_384;
    const startOffset = options?.startOffset ?? 0;
    let raw = '';
    let truncated = false;
    try {
      const stat = await fs.stat(this.serverLogPath);
      if (stat.size === 0) {
        return { content: '', truncated: false };
      }
      const effectiveStart = startOffset > 0 && startOffset < stat.size ? startOffset : 0;
      const available = stat.size - effectiveStart;
      const readStart = available > maxBytes ? stat.size - maxBytes : effectiveStart;
      truncated = readStart > effectiveStart;
      const length = stat.size - readStart;
      const handle = await fs.open(this.serverLogPath, 'r');
      try {
        const buf = Buffer.alloc(length);
        await handle.read(buf, 0, length, readStart);
        raw = buf.toString('utf8');
      } finally {
        await handle.close().catch(() => undefined);
      }
    } catch {
      try {
        raw = await this.readFileImpl(this.serverLogPath);
      } catch {
        return { content: '', truncated: false };
      }
    }
    const lines = raw.split(/\r?\n/);
    if (lines.length > maxLines) {
      truncated = true;
      return {
        content: lines.slice(-maxLines).join('\n').trim(),
        truncated,
      };
    }
    return { content: raw.trim(), truncated };
  }

  async readServerLogs(maxLines = 200): Promise<{
    logPath: string;
    content: string;
    truncated: boolean;
  }> {
    const clampedLines = Math.max(1, Math.min(1000, Math.floor(maxLines)));
    const { content, truncated } = await this.readServerLogTail({
      maxLines: clampedLines,
      maxBytes: 64 * 1024,
    });
    return {
      logPath: this.serverLogPath,
      content,
      truncated,
    };
  }

  private getEffectiveDataDir(): string {
    return this.persistedConfig.dataDir ?? this.config.strata.dataDir;
  }

  private async ensurePersistedConfigLoaded(): Promise<void> {
    if (this.configLoaded) return;
    this.configLoaded = true;
    try {
      const raw = await this.readFileImpl(this.controlConfigPath);
      const parsed = JSON.parse(raw) as Partial<StrataPersistedConfig>;
      if (typeof parsed.autoStartEnabled === 'boolean') {
        this.persistedConfig.autoStartEnabled = parsed.autoStartEnabled;
      }
      if (
        typeof parsed.idleStopMinutes === 'number' &&
        Number.isInteger(parsed.idleStopMinutes) &&
        parsed.idleStopMinutes >= 0 &&
        parsed.idleStopMinutes <= 1440
      ) {
        this.persistedConfig.idleStopMinutes = parsed.idleStopMinutes;
      }
      if (parsed.model === null) {
        this.persistedConfig.model = null;
      } else if (isValidStrataModelName(parsed.model)) {
        this.persistedConfig.model = parsed.model.trim();
      } else if (typeof parsed.preset === 'string' && isValidStrataModelName(parsed.preset)) {
        this.persistedConfig.model = parsed.preset.trim();
      }
      if (parsed.contextTokens === null) {
        this.persistedConfig.contextTokens = null;
      } else if (isValidStrataContextTokens(parsed.contextTokens)) {
        this.persistedConfig.contextTokens = parsed.contextTokens;
      }
      if (parsed.dataDir === null) {
        this.persistedConfig.dataDir = null;
      } else if (typeof parsed.dataDir === 'string' && parsed.dataDir.trim()) {
        this.persistedConfig.dataDir = parsed.dataDir.trim();
      }
      if (typeof parsed.switchOnRequest === 'boolean') {
        this.persistedConfig.switchOnRequest = parsed.switchOnRequest;
      }
    } catch {
      // Missing or malformed file -> keep config defaults
    }
  }

  private async savePersistedConfig(): Promise<void> {
    await this.writeFileImpl(
      this.controlConfigPath,
      `${JSON.stringify(this.persistedConfig, null, 2)}\n`,
    );
  }

  private async readJsonObject(filePath: string): Promise<Record<string, unknown> | null> {
    try {
      const raw = await this.readFileImpl(filePath);
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }

  private async readPidState(): Promise<PolyStrataPidState | null> {
    const obj = await this.readJsonObject(this.pidStatePath);
    if (!obj) return null;
    const pid = typeof obj.pid === 'number' && Number.isInteger(obj.pid) ? obj.pid : null;
    const port = typeof obj.port === 'number' && Number.isInteger(obj.port) ? obj.port : null;
    if (!pid || pid <= 0 || !port) return null;
    if (!this.isProcessAliveImpl(pid)) {
      await this.rmFileImpl(this.pidStatePath).catch(() => undefined);
      return null;
    }
    return {
      pid,
      startedAt: typeof obj.startedAt === 'string' ? obj.startedAt : new Date().toISOString(),
      port,
      model: typeof obj.model === 'string' ? obj.model : '',
      configPath: typeof obj.configPath === 'string' ? obj.configPath : '',
      overlayPath: typeof obj.overlayPath === 'string' ? obj.overlayPath : '',
    };
  }

  private async writePidState(state: PolyStrataPidState): Promise<void> {
    await this.writeFileImpl(this.pidStatePath, `${JSON.stringify(state, null, 2)}\n`);
  }

  /**
   * Late-binds the fleet-wide protected-PID provider (the primary manager is
   * constructed before the fleet manager that owns it).
   */
  setProtectedPidsProvider(provider: () => readonly number[] | Promise<readonly number[]>): void {
    this.protectedPidsProvider = provider;
  }

  /**
   * PIDs that must never be trimmed or terminated by RAM reclaim: the
   * persisted server.py PID (when alive) plus any processes currently
   * listening on this instance's port (covers respawned servers whose PID
   * state is stale, e.g. llama-server workers re-binding the port).
   */
  async getProtectedPids(): Promise<number[]> {
    const pids = new Set<number>();
    const pidState = await this.readPidState().catch(() => null);
    if (pidState) {
      pids.add(pidState.pid);
      const listening = await this.findListeningPids(pidState.port).catch(() => []);
      for (const pid of listening) pids.add(pid);
    } else {
      // No live PID state, but a server may still hold the configured/default port.
      const port =
        this.config.strata.port ??
        this.lastStatus?.port ??
        (this.instanceId === 'default' ? DEFAULT_STRATA_PORT : undefined);
      if (port) {
        const listening = await this.findListeningPids(port).catch(() => []);
        for (const pid of listening) pids.add(pid);
      }
    }
    return Array.from(pids);
  }

  private async discoverInstalledConfigs(): Promise<
    Array<{
      modelKey: string;
      modelId: string;
      configName: string;
      configPath: string;
      obj: Record<string, unknown>;
      family: string | null;
      size: string | null;
      contextTokens: number | null;
      port: number | null;
      configuredAccess: StrataAccessMode | null;
      vision: boolean;
      apiKey: string | null;
    }>
  > {
    let entries: string[];
    try {
      entries = await this.readDirImpl(this.terminalDir);
    } catch {
      return [];
    }

    const configs = [];
    for (const entry of entries.sort((a, b) => a.localeCompare(b))) {
      if (
        !entry.startsWith('strata-') ||
        !entry.endsWith('.json') ||
        entry.endsWith('.shared-settings.json') ||
        entry.endsWith('.bak')
      ) {
        continue;
      }
      const modelKey = entry.slice('strata-'.length, -'.json'.length);
      if (!isValidStrataModelName(modelKey)) continue;
      const configPath = this.pathApi.join(this.terminalDir, entry);
      const obj = await this.readJsonObject(configPath);
      if (!obj) continue;

      const modelId = parseModelFromJson(obj) ?? modelKey;
      const rawKey = typeof obj.api_key === 'string' ? obj.api_key.trim() : '';
      const apiKey = rawKey && rawKey.toLowerCase() !== 'none' ? rawKey : null;

      configs.push({
        modelKey,
        modelId,
        configName: entry,
        configPath,
        obj,
        family: typeof obj.family === 'string' ? obj.family : null,
        size: typeof obj.size === 'string' ? obj.size : typeof obj.quant === 'string' ? obj.quant : null,
        contextTokens: parseContextFromJson(obj),
        port: parsePortFromJson(obj),
        configuredAccess: parseAccessFromJson(obj),
        vision: Boolean(obj.vision || obj.mmproj),
        apiKey,
      });
    }
    return configs;
  }

  private selectActiveConfig<T extends { modelKey: string; modelId: string }>(
    configs: readonly T[],
  ): T | null {
    if (configs.length === 0) return null;
    const preferred = this.persistedConfig.model;
    if (preferred) {
      const exact = configs.find(
        (c) => c.modelKey === preferred || c.modelId === preferred,
      );
      if (exact) return exact;
    }
    return configs[0] ?? null;
  }

  private async isGpuEligible(): Promise<boolean> {
    if (this.config.gpuInference !== undefined) {
      return this.config.gpuInference;
    }
    const gpus = await this.detectGpusImpl().catch(() => []);
    return gpus.length > 0;
  }

  private collectLanAddresses(): string[] {
    const result: string[] = [];
    const seen = new Set<string>();
    const ifaces = this.getNetworkInterfacesImpl();
    for (const entries of Object.values(ifaces)) {
      if (!entries) continue;
      for (const entry of entries) {
        const family = String(entry.family);
        if ((family === 'IPv4' || family === '4') && !entry.internal && entry.address) {
          if (!seen.has(entry.address)) {
            seen.add(entry.address);
            result.push(entry.address);
          }
        }
      }
    }
    for (const alias of this.config.strata.publicHosts) {
      if (!seen.has(alias)) {
        seen.add(alias);
        result.push(alias);
      }
    }
    return result;
  }

  /**
   * Resolves the local PolyStrata API key from the active `strata-<model>.json`
   * config (used by the loopback inference proxy; never leaves the machine).
   */
  async getApiKey(): Promise<string | null> {
    await this.ensurePersistedConfigLoaded();
    const configs = await this.discoverInstalledConfigs();
    const active = this.selectActiveConfig(configs);
    return active?.apiKey ?? null;
  }

  /** Resolves the local endpoint (loopback port) this instance serves. */
  async getLocalEndpoint(): Promise<{ port: number } | null> {
    await this.ensurePersistedConfigLoaded();
    if (!(await this.bootstrap.isBootstrapped())) {
      const port = this.config.strata.port;
      return port ? { port } : null;
    }
    const configs = await this.discoverInstalledConfigs();
    const active = this.selectActiveConfig(configs);
    const pidState = await this.readPidState();
    const port = this.config.strata.port ?? pidState?.port ?? active?.port ?? DEFAULT_STRATA_PORT;
    return { port };
  }

  private async probeListeningSockets(
    port: number,
  ): Promise<{ listenAddresses: string[]; bindStatus: RunnerStrataBindStatus }> {
    try {
      if (this.platform === 'win32') {
        const res = await this.execImpl('netstat', ['-ano', '-p', 'TCP'], { timeoutMs: 5_000 });
        if (res.exitCode === 0 && !res.timedOut) {
          return parseListeningSockets(res.stdout, port, 'win32');
        }
      } else {
        const ssRes = await this.execImpl('ss', ['-tln'], { timeoutMs: 5_000 });
        if (ssRes.exitCode === 0 && !ssRes.timedOut) {
          return parseListeningSockets(ssRes.stdout, port, this.platform);
        }
        const netstatRes = await this.execImpl('netstat', ['-tln'], { timeoutMs: 5_000 });
        if (netstatRes.exitCode === 0 && !netstatRes.timedOut) {
          return parseListeningSockets(netstatRes.stdout, port, this.platform);
        }
      }
    } catch {
      // Fallback to unknown
    }
    return { listenAddresses: [], bindStatus: 'unknown' };
  }

  private async findListeningPids(port: number): Promise<number[]> {
    try {
      if (this.platform === 'win32') {
        const res = await this.execImpl('netstat', ['-ano', '-p', 'TCP'], { timeoutMs: 5_000 });
        if (res.exitCode === 0 && !res.timedOut) {
          return parseListeningPids(res.stdout, port, 'win32');
        }
      } else {
        const ssRes = await this.execImpl('ss', ['-tlnp'], { timeoutMs: 5_000 });
        if (ssRes.exitCode === 0 && !ssRes.timedOut) {
          return parseListeningPids(ssRes.stdout, port, this.platform);
        }
      }
    } catch {
      // Ignore probe errors
    }
    return [];
  }

  private async probeHttpHealth(
    url: string,
  ): Promise<{ ok: boolean; status: number | null; maxContext: number | null; unloaded: boolean }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort('Timeout'), HTTP_PROBE_TIMEOUT_MS);
    try {
      const response = await this.fetchImpl(url, {
        method: 'GET',
        signal: controller.signal,
      });
      let maxContext: number | null = null;
      let unloaded = false;
      try {
        const payload = (await response.json()) as Record<string, unknown>;
        maxContext = parseStrataContextValue(payload.max_context ?? payload.maxContext);
        if (payload.loaded === false || payload.state === 'unloaded' || payload.status === 'unloaded') {
          unloaded = true;
        }
      } catch {
        // Non-JSON or empty body
      }
      return { ok: response.ok && !unloaded, status: response.status, maxContext, unloaded };
    } catch {
      return { ok: false, status: null, maxContext: null, unloaded: false };
    } finally {
      clearTimeout(timer);
    }
  }

  private async probeHttpStatus(
    port: number,
    apiKey: string | null,
  ): Promise<{ reachable: boolean; unloaded: boolean; modelId: string | null }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort('Timeout'), HTTP_PROBE_TIMEOUT_MS);
    try {
      const headers: Record<string, string> = { Accept: 'application/json' };
      if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
      const res = await this.fetchImpl(`http://127.0.0.1:${port}/status`, {
        method: 'GET',
        headers,
        signal: controller.signal,
      });
      if (!res.ok) {
        return { reachable: res.status > 0 && res.status < 500, unloaded: false, modelId: null };
      }
      const payload = (await res.json()) as Record<string, unknown>;
      const engine =
        payload.engine && typeof payload.engine === 'object'
          ? (payload.engine as Record<string, unknown>)
          : null;
      const unloaded =
        payload.loaded === false ||
        payload.running === false ||
        payload.state === 'unloaded' ||
        payload.status === 'unloaded' ||
        engine?.state === 'unloaded';
      const modelId =
        typeof engine?.model === 'string' && engine.model.trim()
          ? engine.model.trim()
          : typeof payload.model === 'string' && payload.model.trim()
            ? payload.model.trim()
            : null;
      return { reachable: true, unloaded, modelId };
    } catch {
      return { reachable: false, unloaded: false, modelId: null };
    } finally {
      clearTimeout(timer);
    }
  }

  private async probeHttpModels(
    url: string,
    apiKey: string | null,
  ): Promise<{ ok: boolean; status: number | null; modelId: string | null }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort('Timeout'), HTTP_PROBE_TIMEOUT_MS);
    try {
      const headers: Record<string, string> = { Accept: 'application/json' };
      if (apiKey) {
        headers.Authorization = `Bearer ${apiKey}`;
      }
      const response = await this.fetchImpl(url, {
        method: 'GET',
        headers,
        signal: controller.signal,
      });
      let modelId: string | null = null;
      if (response.ok) {
        try {
          const payload = (await response.json()) as {
            data?: Array<{ id?: unknown }>;
            models?: Array<{ id?: unknown }>;
          };
          const first = payload.data?.[0]?.id ?? payload.models?.[0]?.id;
          if (typeof first === 'string' && first.trim().length > 0) {
            modelId = first.trim();
          }
        } catch {
          // Ignore non-JSON body
        }
      }
      return { ok: response.ok, status: response.status, modelId };
    } catch {
      return { ok: false, status: null, modelId: null };
    } finally {
      clearTimeout(timer);
    }
  }

  private async probePolyStrataApiModels(
    port: number,
    apiKey: string | null,
  ): Promise<{
    reachable: boolean;
    activeModel: string | null;
    items: Array<{ id: string; config?: string; ready?: boolean; active?: boolean; missingFiles?: string[] }>;
  } | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort('Timeout'), HTTP_PROBE_TIMEOUT_MS);
    try {
      const headers: Record<string, string> = { Accept: 'application/json' };
      if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
      const res = await this.fetchImpl(`http://127.0.0.1:${port}/api/models`, {
        method: 'GET',
        headers,
        signal: controller.signal,
      });
      if (!res.ok) return null;
      const payload = (await res.json()) as {
        current?: unknown;
        active?: unknown;
        model?: unknown;
        models?: Array<Record<string, unknown>>;
      };
      const activeModel =
        typeof payload.current === 'string' && payload.current.trim()
          ? payload.current.trim()
          : typeof payload.active === 'string' && payload.active.trim()
            ? payload.active.trim()
            : typeof payload.model === 'string' && payload.model.trim()
              ? payload.model.trim()
              : null;
      const items: Array<{ id: string; config?: string; ready?: boolean; active?: boolean; missingFiles?: string[] }> = [];
      for (const entry of payload.models ?? []) {
        if (!entry || typeof entry !== 'object') continue;
        const id =
          typeof entry.id === 'string'
            ? entry.id
            : typeof entry.name === 'string'
              ? entry.name
              : '';
        if (!id) continue;
        const config =
          typeof entry.config === 'string' && entry.config.trim()
            ? this.pathApi.basename(entry.config.trim())
            : undefined;
        const isCurrent =
          typeof entry.current === 'boolean'
            ? entry.current
            : typeof entry.active === 'boolean'
              ? entry.active
              : undefined;
        items.push({
          id,
          ...(config ? { config } : {}),
          ...(typeof entry.ready === 'boolean' ? { ready: entry.ready } : {}),
          ...(isCurrent !== undefined ? { active: isCurrent } : {}),
          ...(Array.isArray(entry.missing_files)
            ? { missingFiles: entry.missing_files.filter((v): v is string => typeof v === 'string') }
            : {}),
        });
      }
      return { reachable: true, activeModel, items };
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  private async checkWindowsFirewall(port: number, force = false): Promise<boolean | null> {
    if (this.platform !== 'win32' || this.config.strata.expectedAccess !== 'lan') {
      return null;
    }
    const cached = this.firewallCache.get(port);
    if (!force && cached && Date.now() - cached.checkedAt < FIREWALL_CACHE_TTL_MS) {
      return cached.ok;
    }
    try {
      const psScript = [
        '$ErrorActionPreference = "Stop"',
        `$port = "${port}"`,
        '$rules = Get-NetFirewallRule -Direction Inbound -Enabled True -Action Allow -ErrorAction SilentlyContinue',
        '$matched = $false',
        'foreach ($r in $rules) {',
        '  $pf = $r | Get-NetFirewallPortFilter -ErrorAction SilentlyContinue',
        '  if ($pf -and $pf.Protocol -eq "TCP" -and ($pf.LocalPort -eq "Any" -or $pf.LocalPort -contains $port)) {',
        '    $matched = $true; break',
        '  }',
        '}',
        'if ($matched) { Write-Output "ALLOW" } else { Write-Output "NONE" }',
      ].join('; ');
      const res = await this.execImpl(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', psScript],
        { timeoutMs: 5_000 },
      );
      if (res.exitCode === 0 && !res.timedOut) {
        const out = res.stdout.trim().toUpperCase();
        const ok = out.includes('ALLOW') ? true : out.includes('NONE') ? false : null;
        this.firewallCache.set(port, { ok, checkedAt: Date.now() });
        return ok;
      }
    } catch {
      // PowerShell unavailable or blocked
    }
    this.firewallCache.set(port, { ok: null, checkedAt: Date.now() });
    return null;
  }

  private emitStatusIfChanged(status: RunnerStrataStatus): void {
    const prev = this.lastStatus;
    this.lastStatus = status;
    this.lastStatusAt = Date.now();
    const changed =
      !prev ||
      prev.installed !== status.installed ||
      prev.state !== status.state ||
      prev.bindOk !== status.bindOk ||
      prev.bindStatus !== status.bindStatus ||
      prev.modelId !== status.modelId ||
      prev.configuredModel !== status.configuredModel ||
      prev.configuredContextTokens !== status.configuredContextTokens ||
      prev.autoStartEnabled !== status.autoStartEnabled ||
      prev.idleStopMinutes !== status.idleStopMinutes ||
      prev.lastError !== status.lastError ||
      prev.installedModels.length !== status.installedModels.length;
    if (changed) {
      this.onStatusChange?.(status);
    }
  }

  async getStatus(options: { maxAgeMs?: number; forceFirewall?: boolean } = {}): Promise<RunnerStrataStatus> {
    const maxAgeMs = options.maxAgeMs ?? 0;
    if (this.lastStatus && maxAgeMs > 0 && Date.now() - this.lastStatusAt < maxAgeMs) {
      return this.lastStatus;
    }
    return this.probeStatus({ forceFirewall: options.forceFirewall });
  }

  async probeStatus(options: { forceFirewall?: boolean } = {}): Promise<RunnerStrataStatus> {
    await this.ensurePersistedConfigLoaded();

    const [bootstrapped, gpuEligible] = await Promise.all([
      this.bootstrap.isBootstrapped(),
      this.isGpuEligible(),
    ]);
    const expectedAccess = this.config.strata.expectedAccess;
    const freeMemoryMb = Math.max(0, Math.floor(this.getFreeMemBytesImpl() / (1024 * 1024)));
    const lanAddresses = this.collectLanAddresses();
    const checkedAt = new Date().toISOString();
    const dataDir = this.getEffectiveDataDir();

    if (!bootstrapped) {
      const port = this.config.strata.port ?? DEFAULT_STRATA_PORT;
      const configuredModel = this.persistedConfig.model;
      const configuredContextTokens = this.persistedConfig.contextTokens;
      const state: RunnerStrataState =
        this.transitionalState === 'bootstrapping' ? 'bootstrapping' : 'uninstalled';
      const status: RunnerStrataStatus = {
        installed: false,
        managed: true,
        gpuEligible,
        runtimeVersion: null,
        dataDir,
        state,
        preset: null,
        availablePresets: [],
        expectedAccess,
        configuredAccess: null,
        port,
        lanAddresses,
        endpoints: [],
        bindStatus: 'not_listening',
        bindOk: false,
        listenAddresses: [],
        healthOk: false,
        modelsOk: false,
        modelId: configuredModel,
        availableModels: [],
        installedModels: [],
        configuredModel,
        contextTokens: configuredContextTokens,
        expectedContextTokens:
          configuredContextTokens ?? this.config.strata.expectedContextTokens ?? null,
        configuredContextTokens,
        switchOnRequest: this.persistedConfig.switchOnRequest,
        activeJob: this.activeJob ?? this.installer.getActiveJob(),
        freeMemoryMb,
        firewallRuleOk: null,
        autoStartEnabled: this.persistedConfig.autoStartEnabled,
        idleStopMinutes: this.persistedConfig.idleStopMinutes,
        warnings: [],
        lastError: null,
        checkedAt,
      };
      this.emitStatusIfChanged(status);
      return status;
    }

    const [runtimeVersion, configs, pidState] = await Promise.all([
      this.bootstrap.getRuntimeVersion(),
      this.discoverInstalledConfigs(),
      this.readPidState(),
    ]);

    const activeConfig = this.selectActiveConfig(configs);
    const port =
      this.config.strata.port ?? pidState?.port ?? activeConfig?.port ?? DEFAULT_STRATA_PORT;
    const endpoints =
      expectedAccess === 'lan'
        ? lanAddresses.map((addr) => `http://${addr}:${port}`)
        : [`http://127.0.0.1:${port}`];

    const warnings: string[] = [];

    const [{ listenAddresses, bindStatus }, firewallRuleOk] = await Promise.all([
      this.probeListeningSockets(port),
      this.checkWindowsFirewall(port, options.forceFirewall),
    ]);

    if (expectedAccess === 'lan' && firewallRuleOk === false) {
      warnings.push(
        `No enabled inbound Windows Firewall Allow rule detected for TCP port ${port}.`,
      );
    }

    const primaryLanHost =
      lanAddresses.find((a) => /^\d+\.\d+\.\d+\.\d+$/.test(a)) ?? lanAddresses[0] ?? null;
    const shouldProbeHttp =
      bindStatus !== 'not_listening' || pidState !== null;

    const loopbackHealth = shouldProbeHttp
      ? await this.probeHttpHealth(`http://127.0.0.1:${port}/health`)
      : { ok: false, status: null, maxContext: null, unloaded: false };

    const lanHealth =
      expectedAccess === 'lan' && primaryLanHost && shouldProbeHttp
        ? await this.probeHttpHealth(`http://${primaryLanHost}:${port}/health`)
        : { ok: false, status: null, maxContext: null, unloaded: false };

    const activeApiKey = activeConfig?.apiKey ?? null;
    const modelsHost =
      expectedAccess === 'lan' && primaryLanHost ? primaryLanHost : '127.0.0.1';

    let modelsOk = false;
    let liveModelId: string | null = null;
    let statusProbe: { reachable: boolean; unloaded: boolean; modelId: string | null } = {
      reachable: false,
      unloaded: false,
      modelId: null,
    };
    let apiModelsProbe: Awaited<ReturnType<StrataManager['probePolyStrataApiModels']>> = null;

    if (shouldProbeHttp) {
      const [modelsRes, statusRes, polyModelsRes] = await Promise.all([
        this.probeHttpModels(`http://${modelsHost}:${port}/v1/models`, activeApiKey),
        this.probeHttpStatus(port, activeApiKey),
        this.probePolyStrataApiModels(port, activeApiKey),
      ]);
      modelsOk = modelsRes.ok;
      liveModelId = modelsRes.modelId ?? polyModelsRes?.activeModel ?? statusRes.modelId;
      statusProbe = statusRes;
      apiModelsProbe = polyModelsRes;
    }

    const healthOk = expectedAccess === 'lan' ? lanHealth.ok : loopbackHealth.ok;
    const hasRunningSocket =
      bindStatus !== 'not_listening' ||
      loopbackHealth.status !== null ||
      lanHealth.status !== null ||
      statusProbe.reachable ||
      Boolean(apiModelsProbe?.reachable);

    let bindOk = false;
    let state: RunnerStrataState = 'stopped';
    let lastError: string | null = null;

    const isServerUnloaded =
      !healthOk &&
      !modelsOk &&
      (loopbackHealth.unloaded ||
        statusProbe.unloaded ||
        (Boolean(apiModelsProbe?.reachable) && !apiModelsProbe?.activeModel) ||
        (pidState !== null && hasRunningSocket));

    if (expectedAccess === 'lan') {
      if (bindStatus === 'loopback_only') {
        bindOk = false;
        state = 'misconfigured';
        lastError = `PolyStrata is bound to loopback only (${listenAddresses.join(', ')}) on port ${port}; expected LAN access.`;
        warnings.push(lastError);
      } else if (loopbackHealth.ok && primaryLanHost && !lanHealth.ok) {
        bindOk = false;
        state = 'misconfigured';
        lastError = `PolyStrata responded on 127.0.0.1:${port}/health but failed on LAN ${primaryLanHost}:${port}/health (check bind host or Windows Firewall).`;
        warnings.push(lastError);
      } else if (!hasRunningSocket) {
        bindOk = false;
        state = 'stopped';
      } else if (isServerUnloaded) {
        bindOk = bindStatus === 'lan' || bindStatus === 'unknown';
        state = 'unloaded';
      } else if (lanHealth.ok || (bindStatus === 'lan' && modelsOk)) {
        bindOk = true;
        state = 'running';
      } else {
        bindOk = bindStatus === 'lan';
        state = 'error';
        lastError = `PolyStrata is listening on port ${port} (${listenAddresses.join(', ') || bindStatus}) but /health probe failed.`;
      }
    } else {
      if (!hasRunningSocket) {
        bindOk = false;
        state = 'stopped';
      } else if (isServerUnloaded) {
        bindOk = true;
        state = 'unloaded';
      } else if (loopbackHealth.ok || modelsOk) {
        bindOk = true;
        state = 'running';
      } else {
        bindOk = bindStatus === 'loopback_only' || bindStatus === 'lan';
        state = 'error';
        lastError = `PolyStrata is listening on port ${port} but loopback /health probe failed.`;
      }
    }

    if (
      this.transitionalState &&
      (this.transitionalState !== 'starting' || state !== 'running') &&
      state !== 'misconfigured'
    ) {
      state = this.transitionalState;
    }

    if ((state === 'running' && bindOk) || state === 'unloaded') {
      this.lastLaunchError = null;
    } else if (!lastError && this.lastLaunchError && (state === 'stopped' || state === 'error')) {
      lastError = this.lastLaunchError;
    }

    const configuredModel = this.persistedConfig.model;
    const configuredContextTokens = this.persistedConfig.contextTokens;
    const liveContextTokens =
      (expectedAccess === 'lan' ? lanHealth.maxContext : loopbackHealth.maxContext) ??
      loopbackHealth.maxContext ??
      lanHealth.maxContext;
    const effectiveModelId = liveModelId ?? configuredModel ?? activeConfig?.modelId ?? null;
    const contextTokens = liveContextTokens ?? configuredContextTokens ?? activeConfig?.contextTokens ?? null;
    const expectedContextTokens =
      configuredContextTokens ?? this.config.strata.expectedContextTokens ?? activeConfig?.contextTokens ?? liveContextTokens;

    if (state === 'stopped' || state === 'unloaded') {
      if (this.config.strata.minFreeRamMb > 0 && freeMemoryMb < this.config.strata.minFreeRamMb) {
        warnings.push(
          `Low free RAM (${freeMemoryMb} MiB < ${this.config.strata.minFreeRamMb} MiB recommended before loading model); PolyStrata may fall back to slower SSD expert reads.`,
        );
      }
    } else if (state === 'running') {
      const modelLabel = effectiveModelId ?? 'model';
      if (freeMemoryMb < POST_LOAD_LOW_FREE_RAM_MB) {
        warnings.push(
          `Low available RAM (${freeMemoryMb} MiB free while ${modelLabel} is loaded; < ${POST_LOAD_LOW_FREE_RAM_MB} MiB headroom). Consider closing background apps or lowering context length.`,
        );
      }
      const commitInfo = await this.getCommitInfoImpl().catch(() => null);
      if (commitInfo && commitInfo.limitMb > 0) {
        const commitPct = (commitInfo.usedMb / commitInfo.limitMb) * 100;
        if (commitPct >= POST_LOAD_HIGH_COMMIT_PERCENT) {
          const usedGb = (commitInfo.usedMb / 1024).toFixed(1);
          const limitGb = (commitInfo.limitMb / 1024).toFixed(1);
          warnings.push(
            `High commit memory usage (${usedGb} / ${limitGb} GB, ${Math.round(commitPct)}%) while ${modelLabel} is loaded; allocations such as pinned buffers may fail or fall back to pageable memory.`,
          );
        }
      }
    }

    const installedModels: StrataInstalledModel[] = await Promise.all(
      configs.map(async (cfg) => {
        const apiMatch = apiModelsProbe?.items.find(
          (item) =>
            item.id === cfg.modelKey ||
            item.id === cfg.modelId ||
            (item.config !== undefined && item.config === cfg.configName),
        );
        const localMissingFiles = await this.findMissingModelFiles(cfg.obj);
        const missingFiles = Array.from(
          new Set([...(apiMatch?.missingFiles ?? []), ...localMissingFiles]),
        );
        const isActive =
          state === 'running' &&
          (apiMatch?.active === true ||
            cfg.modelKey === effectiveModelId ||
            cfg.modelId === effectiveModelId);
        return {
          id: cfg.modelKey,
          configName: cfg.configName,
          family: cfg.family,
          size: cfg.size,
          contextTokens: cfg.contextTokens,
          vision: cfg.vision,
          ready: (apiMatch?.ready ?? true) && missingFiles.length === 0,
          active: isActive,
          missingFiles,
        };
      }),
    );

    const availableModels = Array.from(
      new Set([
        ...configs.map((c) => c.modelKey),
        ...(liveModelId ? [liveModelId] : []),
      ]),
    );

    const status: RunnerStrataStatus = {
      installed: true,
      managed: true,
      gpuEligible,
      runtimeVersion,
      dataDir,
      state,
      preset: activeConfig?.modelKey ?? null,
      availablePresets: configs.map((c) => c.modelKey),
      expectedAccess,
      configuredAccess: activeConfig?.configuredAccess ?? expectedAccess,
      port,
      lanAddresses,
      endpoints,
      bindStatus,
      bindOk,
      listenAddresses,
      healthOk,
      modelsOk,
      modelId: effectiveModelId,
      availableModels,
      installedModels,
      configuredModel,
      contextTokens,
      expectedContextTokens,
      configuredContextTokens,
      switchOnRequest: this.persistedConfig.switchOnRequest,
      activeJob: this.activeJob ?? this.installer.getActiveJob(),
      freeMemoryMb,
      firewallRuleOk,
      autoStartEnabled: this.persistedConfig.autoStartEnabled,
      idleStopMinutes: this.persistedConfig.idleStopMinutes,
      warnings,
      lastError,
      checkedAt,
    };

    this.emitStatusIfChanged(status);
    return status;
  }

  async updateConfig(input: {
    autoStartEnabled?: boolean;
    idleStopMinutes?: number;
    preset?: string;
    model?: string | null;
    contextTokens?: number | null;
    dataDir?: string | null;
    switchOnRequest?: boolean;
  }): Promise<StrataControlOutcome> {
    const startedAt = Date.now();
    await this.ensurePersistedConfigLoaded();

    const candidateModel = input.model !== undefined ? input.model : input.preset;
    if (
      candidateModel !== undefined &&
      candidateModel !== null &&
      !isValidStrataModelName(candidateModel)
    ) {
      const status = await this.probeStatus();
      return {
        ok: false,
        action: 'config_update',
        status,
        error: `Invalid PolyStrata model name "${candidateModel}"`,
        durationMs: Date.now() - startedAt,
      };
    }

    if (
      input.contextTokens !== undefined &&
      input.contextTokens !== null &&
      !isValidStrataContextTokens(input.contextTokens)
    ) {
      const status = await this.probeStatus();
      return {
        ok: false,
        action: 'config_update',
        status,
        error: `Invalid contextTokens "${String(input.contextTokens)}" (must be an integer between ${MIN_CONTEXT_TOKENS} and ${MAX_CONTEXT_TOKENS})`,
        durationMs: Date.now() - startedAt,
      };
    }

    if (
      input.dataDir !== undefined &&
      input.dataDir !== null &&
      (input.dataDir.trim().length === 0 || input.dataDir.includes('\0'))
    ) {
      const status = await this.probeStatus();
      return {
        ok: false,
        action: 'config_update',
        status,
        error: 'Invalid dataDir path',
        durationMs: Date.now() - startedAt,
      };
    }

    if (typeof input.autoStartEnabled === 'boolean') {
      this.persistedConfig.autoStartEnabled = input.autoStartEnabled;
    }
    if (
      typeof input.idleStopMinutes === 'number' &&
      Number.isInteger(input.idleStopMinutes) &&
      input.idleStopMinutes >= 0 &&
      input.idleStopMinutes <= 1440
    ) {
      this.persistedConfig.idleStopMinutes = input.idleStopMinutes;
    }
    if (candidateModel === null) {
      this.persistedConfig.model = null;
    } else if (candidateModel !== undefined) {
      this.persistedConfig.model = candidateModel.trim();
    }
    if (input.contextTokens === null) {
      this.persistedConfig.contextTokens = null;
    } else if (input.contextTokens !== undefined) {
      this.persistedConfig.contextTokens = input.contextTokens;
    }
    if (input.dataDir === null) {
      this.persistedConfig.dataDir = null;
    } else if (input.dataDir !== undefined) {
      this.persistedConfig.dataDir = input.dataDir.trim();
    }
    if (typeof input.switchOnRequest === 'boolean') {
      this.persistedConfig.switchOnRequest = input.switchOnRequest;
    }

    await this.savePersistedConfig();
    const status = await this.probeStatus();
    return {
      ok: true,
      action: 'config_update',
      status,
      error: null,
      durationMs: Date.now() - startedAt,
    };
  }

  async getCatalog() {
    await this.ensurePersistedConfigLoaded();
    return this.installer.getCatalog({ dataDir: this.getEffectiveDataDir() });
  }

  async installModel(params: InstallModelParams): Promise<StrataInstallJobStatus> {
    await this.ensurePersistedConfigLoaded();
    const dataDir = params.dataDir?.trim() || this.getEffectiveDataDir();
    if (params.dataDir?.trim() && params.dataDir.trim() !== this.persistedConfig.dataDir) {
      this.persistedConfig.dataDir = params.dataDir.trim();
      await this.savePersistedConfig().catch(() => undefined);
    }

    this.transitionalState = 'installing_model';
    try {
      const result = await this.installer.installModel(
        {
          ...params,
          dataDir,
          port: params.port ?? this.config.strata.port ?? DEFAULT_STRATA_PORT,
          host:
            params.host ??
            (this.config.strata.expectedAccess === 'lan' ? '0.0.0.0' : '127.0.0.1'),
        },
        (job) => {
          this.activeJob = job;
          this.onJobProgress?.(this.instanceId, job);
        },
      );
      this.activeJob = result;
      if (result.state === 'completed' && !this.persistedConfig.model) {
        this.persistedConfig.model = params.model;
        await this.savePersistedConfig().catch(() => undefined);
      }
      return result;
    } finally {
      this.transitionalState = null;
      await this.probeStatus().catch(() => undefined);
    }
  }

  async removeModel(params: RemoveModelParams) {
    await this.ensurePersistedConfigLoaded();
    const res = await this.installer.removeModel({
      ...params,
      dataDir: params.dataDir ?? this.getEffectiveDataDir(),
    });
    if (res.ok && this.persistedConfig.model === params.model) {
      this.persistedConfig.model = null;
      await this.savePersistedConfig().catch(() => undefined);
    }
    await this.probeStatus().catch(() => undefined);
    return res;
  }

  async cancelJob(jobId?: string) {
    const res = await this.installer.cancelActiveJob(jobId);
    if (res.job) {
      this.activeJob = res.job;
      this.onJobProgress?.(this.instanceId, res.job);
    }
    await this.probeStatus().catch(() => undefined);
    return res;
  }

  async prepareModelExport(model: string): Promise<{
    exportId: string;
    port: number;
    token: string;
    lanAddresses: string[];
    sourceDataDir: string;
    totalBytes: number;
    files: StrataExportFileEntry[];
  }> {
    await this.ensurePersistedConfigLoaded();
    const dataDir = this.getEffectiveDataDir();
    const manifest = await collectModelExportFiles({
      terminalDir: this.terminalDir,
      dataDir,
      model,
      platform: this.platform,
    });
    const session = await this.exportManager.createExportSession(manifest);
    return {
      exportId: session.exportId,
      port: session.port,
      token: session.token,
      lanAddresses: this.collectLanAddresses(),
      sourceDataDir: manifest.sourceDataDir,
      totalBytes: manifest.totalBytes,
      files: manifest.files.map((f) => f.entry),
    };
  }

  async closeModelExport(exportId: string): Promise<boolean> {
    return this.exportManager.closeExportSession(exportId);
  }

  async pullModel(params: PullModelParams): Promise<StrataInstallJobStatus> {
    await this.ensurePersistedConfigLoaded();
    const targetDataDir = params.targetDataDir?.trim() || this.getEffectiveDataDir();
    if (params.targetDataDir?.trim() && params.targetDataDir.trim() !== this.persistedConfig.dataDir) {
      this.persistedConfig.dataDir = params.targetDataDir.trim();
      await this.savePersistedConfig().catch(() => undefined);
    }

    this.transitionalState = 'installing_model';
    try {
      const result = await this.installer.pullModel(
        {
          ...params,
          targetDataDir,
        },
        (job) => {
          this.activeJob = job;
          this.onJobProgress?.(this.instanceId, job);
        },
      );
      this.activeJob = result;
      if (result.state === 'completed' && !this.persistedConfig.model) {
        this.persistedConfig.model = params.model;
        await this.savePersistedConfig().catch(() => undefined);
      }
      return result;
    } finally {
      this.transitionalState = null;
      await this.probeStatus().catch(() => undefined);
    }
  }

  async control(
    action: StrataControlAction,
    options: {
      preset?: string;
      model?: string;
      reason?: 'manual' | 'auto_start' | 'idle_timeout';
      force?: boolean;
    } = {},
  ): Promise<StrataControlOutcome> {
    if (action === 'status') {
      const startedAt = Date.now();
      const status = await this.probeStatus({ forceFirewall: true });
      return {
        ok: true,
        action: 'status',
        status,
        error: status.lastError,
        durationMs: Date.now() - startedAt,
      };
    }

    if (this.inFlightOp) {
      if (this.inFlightOp.action === action) {
        return this.inFlightOp.promise;
      }
      const status = await this.probeStatus();
      return {
        ok: false,
        action,
        status,
        error: `PolyStrata "${this.inFlightOp.action}" operation is already in progress`,
        durationMs: 0,
      };
    }

    const promise = this.executeControl(action, options);
    this.inFlightOp = { action, promise };
    try {
      return await promise;
    } finally {
      if (this.inFlightOp?.promise === promise) {
        this.inFlightOp = null;
      }
    }
  }

  private async executeControl(
    action: Exclude<StrataControlAction, 'status'>,
    options: {
      preset?: string;
      model?: string;
      reason?: 'manual' | 'auto_start' | 'idle_timeout';
      force?: boolean;
    },
  ): Promise<StrataControlOutcome> {
    const startedAt = Date.now();
    await this.ensurePersistedConfigLoaded();

    if (action === 'bootstrap') {
      return this.performBootstrapOrUpdate('bootstrap', startedAt);
    }
    if (action === 'update') {
      return this.performBootstrapOrUpdate('update', startedAt);
    }

    if (!(await this.bootstrap.isBootstrapped())) {
      const status = await this.probeStatus();
      return {
        ok: false,
        action,
        status,
        error: 'PolyStrata is not installed on this runner yet. Run Bootstrap first.',
        durationMs: Date.now() - startedAt,
      };
    }

    const requestedModel = options.model ?? options.preset;
    if (requestedModel !== undefined && !isValidStrataModelName(requestedModel)) {
      const status = await this.probeStatus();
      return {
        ok: false,
        action,
        status,
        error: `Invalid PolyStrata model name "${requestedModel}"`,
        durationMs: Date.now() - startedAt,
      };
    }

    if (action === 'switch_model') {
      return this.performSwitchModel(requestedModel, startedAt);
    }

    if (requestedModel && requestedModel !== this.persistedConfig.model) {
      this.persistedConfig.model = requestedModel;
      await this.savePersistedConfig().catch(() => undefined);
    }

    if (action === 'start') {
      return this.performStart(startedAt, 'start');
    }
    if (action === 'unload') {
      return this.performUnload(startedAt);
    }
    if (action === 'stop') {
      return this.performStop(startedAt, 'stop', options.force === true);
    }

    // restart: stop -> settle -> start
    const stopOutcome = await this.performStop(startedAt, 'restart', options.force === true);
    if (!stopOutcome.ok) {
      return { ...stopOutcome, action: 'restart' };
    }
    if (this.restartSettleMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.restartSettleMs));
    }
    const startOutcome = await this.performStart(startedAt, 'restart');
    return { ...startOutcome, action: 'restart' };
  }

  private async performBootstrapOrUpdate(
    action: 'bootstrap' | 'update',
    startedAt: number,
  ): Promise<StrataControlOutcome> {
    this.transitionalState = 'bootstrapping';
    try {
      const emit = (job: StrataInstallJobStatus) => {
        this.activeJob = job;
        this.onJobProgress?.(this.instanceId, job);
      };
      if (action === 'bootstrap') {
        await this.bootstrap.bootstrap(emit);
      } else {
        await this.bootstrap.update(emit);
      }
      this.transitionalState = null;
      const finalStatus = await this.probeStatus({ forceFirewall: true });
      return {
        ok: true,
        action,
        status: finalStatus,
        error: null,
        durationMs: Date.now() - startedAt,
      };
    } catch (err) {
      this.transitionalState = null;
      const msg = err instanceof Error ? err.message : String(err);
      const finalStatus = await this.probeStatus();
      return {
        ok: false,
        action,
        status: finalStatus,
        error: msg,
        durationMs: Date.now() - startedAt,
      };
    }
  }

  private async maybeAutoReclaimMemory(preStatus: RunnerStrataStatus): Promise<void> {
    if (
      this.config.strata.minFreeRamMb <= 0 ||
      preStatus.freeMemoryMb === null ||
      preStatus.freeMemoryMb >= this.config.strata.minFreeRamMb
    ) {
      return;
    }
    this.logger.info('Auto-reclaiming RAM before starting PolyStrata', {
      instanceId: this.instanceId,
      freeMemoryMb: preStatus.freeMemoryMb,
      minFreeRamMb: this.config.strata.minFreeRamMb,
    });
    const res = await this.clearMemoryImpl({ mode: 'safe' }).catch((err) => {
      this.logger.warn('Pre-start RAM auto-reclaim failed', {
        instanceId: this.instanceId,
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    });
    if (res) {
      this.logger.info('Pre-start RAM auto-reclaim completed', {
        instanceId: this.instanceId,
        beforeFreeMb: res.beforeFreeMb,
        afterFreeMb: res.afterFreeMb,
        freedMb: res.freedMb,
      });
    }
  }

  private async performStart(
    startedAt: number,
    reportedAction: 'start' | 'restart' = 'start',
  ): Promise<StrataControlOutcome> {
    const preStatus = await this.probeStatus();
    if (preStatus.state === 'running' && preStatus.bindOk) {
      return {
        ok: true,
        action: reportedAction,
        status: preStatus,
        error: null,
        durationMs: Date.now() - startedAt,
      };
    }

    const configs = await this.discoverInstalledConfigs();
    const activeConfig = this.selectActiveConfig(configs);
    if (!activeConfig) {
      return {
        ok: false,
        action: reportedAction,
        status: preStatus,
        error: 'No PolyStrata model is installed yet. Install a model first.',
        durationMs: Date.now() - startedAt,
      };
    }

    const missingFiles = await this.findMissingModelFiles(activeConfig.obj);
    if (missingFiles.length > 0) {
      const missingMsg = `Missing model file(s) for "${activeConfig.modelKey}": ${missingFiles.join(', ')}. Re-pull from a peer runner or reinstall the model.`;
      this.lastLaunchError = missingMsg;
      const errStatus = await this.probeStatus();
      return {
        ok: false,
        action: reportedAction,
        status: errStatus.lastError ? errStatus : { ...errStatus, lastError: missingMsg },
        error: missingMsg,
        durationMs: Date.now() - startedAt,
      };
    }

    // Reclaim cached RAM automatically when free memory is below minFreeRamMb
    await this.maybeAutoReclaimMemory(preStatus);

    // If server.py is already alive in unloaded state, load the model via HTTP instead of respawning
    if (preStatus.state === 'unloaded') {
      const loadOutcome = await this.performSwitchModel(activeConfig.modelKey, startedAt);
      return { ...loadOutcome, action: reportedAction };
    }

    const venvPython = await this.bootstrap.resolveVenvPython();
    if (!venvPython) {
      return {
        ok: false,
        action: reportedAction,
        status: preStatus,
        error: 'PolyStrata virtual environment Python binary was not found',
        durationMs: Date.now() - startedAt,
      };
    }

    const port = this.config.strata.port ?? activeConfig.port ?? DEFAULT_STRATA_PORT;
    const host = this.config.strata.expectedAccess === 'lan' ? '0.0.0.0' : '127.0.0.1';

    this.lastLaunchError = null;
    this.transitionalState = 'starting';
    this.emitStatusIfChanged({
      ...preStatus,
      state: 'starting',
      lastError: null,
      checkedAt: new Date().toISOString(),
    });

    let startError: string | null = null;
    try {
      await this.rmFileImpl(this.legacyOverlayConfigPath).catch(() => undefined);
      const { overlayPath } = await buildAndWriteOverlayConfig({
        baseConfigPath: activeConfig.configPath,
        overlayPath: this.overlayConfigPath,
        model: activeConfig.modelKey,
        expectedAccess: this.config.strata.expectedAccess,
        port,
        configuredContextTokens: this.persistedConfig.contextTokens,
        switchOnRequest: this.persistedConfig.switchOnRequest,
        platform: this.platform,
        readFileImpl: this.readFileImpl,
        writeFileImpl: this.writeFileImpl,
      });

      const serverArgs = [
        this.bootstrap.serverPyPath,
        '--engine',
        'strata',
        '--config',
        overlayPath,
        '--port',
        String(port),
        '--host',
        host,
      ];

      this.logger.info('Starting PolyStrata server.py', {
        instanceId: this.instanceId,
        model: activeConfig.modelKey,
        port,
        host,
        overlayPath,
      });

      const logStartOffset = await this.getServerLogSize();
      const { pid } = await this.spawnDetachedImpl(venvPython, serverArgs, {
        cwd: this.terminalDir,
        env: this.bootstrap.pythonEnv,
        logPath: this.serverLogPath,
      });

      await this.writePidState({
        pid,
        startedAt: new Date().toISOString(),
        port,
        model: activeConfig.modelKey,
        configPath: activeConfig.configPath,
        overlayPath,
      });

      const deadline = Date.now() + this.config.strata.startTimeoutMs;
      while (Date.now() < deadline) {
        if (!this.isProcessAliveImpl(pid)) {
          await this.rmFileImpl(this.pidStatePath).catch(() => undefined);
          const logTail = await this.readServerLogTail({
            startOffset: logStartOffset,
            maxLines: 25,
            maxBytes: 8_192,
          });
          startError = logTail.content
            ? `PolyStrata server.py (PID ${pid}) exited prematurely:\n${logTail.content}`
            : `PolyStrata server.py (PID ${pid}) exited prematurely; check ${this.serverLogPath}`;
          break;
        }
        const status = await this.probeStatus({ forceFirewall: true });
        if (status.state === 'running' && status.bindOk) {
          this.transitionalState = null;
          this.lastLaunchError = null;
          return {
            ok: true,
            action: reportedAction,
            status,
            error: null,
            durationMs: Date.now() - startedAt,
          };
        }
        if (status.state === 'misconfigured') {
          startError = status.lastError ?? 'PolyStrata started with invalid network binding';
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, this.startPollIntervalMs));
      }
      if (!startError) {
        startError = `PolyStrata did not become ready within ${this.config.strata.startTimeoutMs}ms`;
      }
    } catch (err) {
      startError = err instanceof Error ? err.message : String(err);
    } finally {
      this.transitionalState = null;
    }

    if (startError) {
      this.lastLaunchError = startError;
    }
    const finalStatus = await this.probeStatus({ forceFirewall: true });
    if (finalStatus.state === 'running' && finalStatus.bindOk) {
      this.lastLaunchError = null;
      return {
        ok: true,
        action: reportedAction,
        status: finalStatus,
        error: null,
        durationMs: Date.now() - startedAt,
      };
    }
    const resolvedError =
      startError ?? finalStatus.lastError ?? `PolyStrata failed to start (state: ${finalStatus.state})`;
    this.lastLaunchError = resolvedError;
    return {
      ok: false,
      action: reportedAction,
      status: finalStatus.lastError ? finalStatus : { ...finalStatus, lastError: resolvedError },
      error: resolvedError,
      durationMs: Date.now() - startedAt,
    };
  }

  private async callUnloadEndpoint(port: number, apiKey: string | null): Promise<{ ok: boolean; status: number | null; error?: string }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort('Timeout'), 15_000);
    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
      const res = await this.fetchImpl(`http://127.0.0.1:${port}/unload`, {
        method: 'POST',
        headers,
        body: '{}',
        signal: controller.signal,
      });
      if (res.status === 409) {
        return {
          ok: false,
          status: 409,
          error: 'PolyStrata is busy with an active inference request; cannot unload right now.',
        };
      }
      if (!res.ok) {
        return {
          ok: false,
          status: res.status,
          error: `POST /unload failed with HTTP ${res.status}`,
        };
      }
      return { ok: true, status: res.status };
    } catch (err) {
      return {
        ok: false,
        status: null,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  private async performUnload(startedAt: number): Promise<StrataControlOutcome> {
    const preStatus = await this.probeStatus();
    if (preStatus.state === 'stopped' || preStatus.state === 'unloaded') {
      return {
        ok: true,
        action: 'unload',
        status: preStatus,
        error: null,
        durationMs: Date.now() - startedAt,
      };
    }

    const apiKey = await this.getApiKey();
    const unloadRes = await this.callUnloadEndpoint(preStatus.port, apiKey);
    const finalStatus = await this.probeStatus();
    if (!unloadRes.ok) {
      return {
        ok: false,
        action: 'unload',
        status: finalStatus,
        error: unloadRes.error ?? 'Failed to unload PolyStrata model',
        durationMs: Date.now() - startedAt,
      };
    }
    return {
      ok: true,
      action: 'unload',
      status: finalStatus,
      error: null,
      durationMs: Date.now() - startedAt,
    };
  }

  private async performStop(
    startedAt: number,
    reportedAction: 'stop' | 'restart' = 'stop',
    force = false,
  ): Promise<StrataControlOutcome> {
    const preStatus = await this.probeStatus();
    const pidState = await this.readPidState();

    if (preStatus.state === 'stopped' && !pidState) {
      return {
        ok: true,
        action: reportedAction,
        status: preStatus,
        error: null,
        durationMs: Date.now() - startedAt,
      };
    }

    this.lastLaunchError = null;
    this.transitionalState = 'stopping';
    this.emitStatusIfChanged({
      ...preStatus,
      state: 'stopping',
      lastError: null,
      checkedAt: new Date().toISOString(),
    });

    let stopError: string | null = null;
    try {
      if (preStatus.state === 'running') {
        const apiKey = await this.getApiKey();
        const unloadRes = await this.callUnloadEndpoint(preStatus.port, apiKey);
        if (!unloadRes.ok && unloadRes.status === 409) {
          if (force) {
            this.logger.warn(
              'Force-stopping PolyStrata despite active inference request (HTTP 409 on /unload)',
              { instanceId: this.instanceId, port: preStatus.port },
            );
          } else {
            stopError = unloadRes.error ?? 'PolyStrata is busy; cannot stop while request is active';
          }
        }
      }

      if (!stopError && pidState) {
        this.logger.info('Stopping PolyStrata server.py', {
          instanceId: this.instanceId,
          pid: pidState.pid,
          port: pidState.port,
          force,
        });
        await this.killProcessTreeImpl(pidState.pid, {
          graceMs: force ? 1_000 : Math.min(this.stopPollTimeoutMs, 10_000),
          pollIntervalMs: Math.min(this.stopPollIntervalMs, 250),
        }).catch(() => undefined);

        const deadline = Date.now() + this.stopPollTimeoutMs;
        while (Date.now() < deadline) {
          if (!this.isProcessAliveImpl(pidState.pid)) {
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, this.stopPollIntervalMs));
        }
        await this.rmFileImpl(this.pidStatePath).catch(() => undefined);
      } else if (!stopError && !pidState && preStatus.bindStatus !== 'not_listening') {
        if (force || preStatus.state === 'error' || preStatus.state === 'misconfigured') {
          const listeningPids = await this.findListeningPids(preStatus.port);
          for (const orphanPid of listeningPids) {
            if (orphanPid === process.pid) continue;
            this.logger.info('Terminating orphaned PolyStrata listener on unhealthy port', {
              instanceId: this.instanceId,
              pid: orphanPid,
              port: preStatus.port,
            });
            await this.killProcessTreeImpl(orphanPid, {
              graceMs: Math.min(this.stopPollTimeoutMs, 10_000),
              pollIntervalMs: Math.min(this.stopPollIntervalMs, 250),
            }).catch(() => undefined);
          }
          if (listeningPids.length === 0) {
            const apiKey = await this.getApiKey();
            await this.callUnloadEndpoint(preStatus.port, apiKey);
          }
        } else {
          const apiKey = await this.getApiKey();
          await this.callUnloadEndpoint(preStatus.port, apiKey);
          this.transitionalState = null;
          const externalStatus = await this.probeStatus();
          const warning = `Port ${preStatus.port} is held by an external PolyStrata process not tracked by AgentMesh; model was unloaded but the external server process is still listening.`;
          return {
            ok: true,
            action: reportedAction,
            status: {
              ...externalStatus,
              warnings: [...externalStatus.warnings, warning],
            },
            error: null,
            durationMs: Date.now() - startedAt,
          };
        }
      }
    } catch (err) {
      stopError = err instanceof Error ? err.message : String(err);
    } finally {
      this.transitionalState = null;
    }

    const finalStatus = await this.probeStatus();
    if (
      !stopError &&
      (finalStatus.state === 'stopped' ||
        (finalStatus.bindStatus === 'not_listening' && !finalStatus.healthOk))
    ) {
      return {
        ok: true,
        action: reportedAction,
        status: finalStatus,
        error: null,
        durationMs: Date.now() - startedAt,
      };
    }

    return {
      ok: false,
      action: reportedAction,
      status: finalStatus,
      error: stopError ?? finalStatus.lastError ?? 'PolyStrata did not stop cleanly',
      durationMs: Date.now() - startedAt,
    };
  }

  private async performSwitchModel(
    targetModel: string | undefined,
    startedAt: number,
  ): Promise<StrataControlOutcome> {
    const preStatus = await this.probeStatus();
    if (!targetModel) {
      return {
        ok: false,
        action: 'switch_model',
        status: preStatus,
        error: 'Target model is required for switch_model',
        durationMs: Date.now() - startedAt,
      };
    }

    const configs = await this.discoverInstalledConfigs();
    const matched = configs.find(
      (c) => c.modelKey === targetModel || c.modelId === targetModel,
    );
    if (!matched) {
      return {
        ok: false,
        action: 'switch_model',
        status: preStatus,
        error: `Model "${targetModel}" is not installed on this runner`,
        durationMs: Date.now() - startedAt,
      };
    }

    const missingFiles = await this.findMissingModelFiles(matched.obj);
    if (missingFiles.length > 0) {
      const missingMsg = `Missing model file(s) for "${matched.modelKey}": ${missingFiles.join(', ')}. Re-pull from a peer runner or reinstall the model.`;
      this.lastLaunchError = missingMsg;
      const errStatus = await this.probeStatus();
      return {
        ok: false,
        action: 'switch_model',
        status: errStatus.lastError ? errStatus : { ...errStatus, lastError: missingMsg },
        error: missingMsg,
        durationMs: Date.now() - startedAt,
      };
    }

    this.persistedConfig.model = matched.modelKey;
    await this.savePersistedConfig().catch(() => undefined);

    if (preStatus.state === 'stopped') {
      const startOutcome = await this.performStart(startedAt, 'start');
      return { ...startOutcome, action: 'switch_model' };
    }
    if (preStatus.state === 'error' || preStatus.state === 'misconfigured') {
      await this.performStop(startedAt, 'stop');
      const startOutcome = await this.performStart(startedAt, 'start');
      return { ...startOutcome, action: 'switch_model' };
    }

    const pidState = await this.readPidState();
    if (
      pidState !== null &&
      pidState.overlayPath.trim().length > 0 &&
      this.isPathOutsideDir(pidState.overlayPath, this.terminalDir)
    ) {
      this.logger.info('Restarting PolyStrata to migrate legacy overlay path into terminalDir', {
        instanceId: this.instanceId,
        oldOverlayPath: pidState.overlayPath,
        newOverlayPath: this.overlayConfigPath,
      });
      await this.performStop(startedAt, 'stop');
      const startOutcome = await this.performStart(startedAt, 'start');
      return { ...startOutcome, action: 'switch_model' };
    }

    this.transitionalState = 'switching_model';
    this.emitStatusIfChanged({
      ...preStatus,
      state: 'switching_model',
      lastError: null,
      checkedAt: new Date().toISOString(),
    });

    await this.maybeAutoReclaimMemory(preStatus);

    let switchError: string | null = null;
    let needsRestartFallback = false;
    try {
      const controller = new AbortController();
      const timer = setTimeout(
        () => controller.abort('Timeout'),
        this.config.strata.startTimeoutMs,
      );
      try {
        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        };
        const apiKey = matched.apiKey ?? (await this.getApiKey());
        if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
        const res = await this.fetchImpl(`http://127.0.0.1:${preStatus.port}/api/models/load`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ model: matched.configName }),
          signal: controller.signal,
        });
        if (res.status === 404) {
          needsRestartFallback = true;
        } else if (!res.ok) {
          const text = await res.text().catch(() => '');
          switchError = text.trim() || `POST /api/models/load failed with HTTP ${res.status}`;
        }
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      switchError = err instanceof Error ? err.message : String(err);
    } finally {
      this.transitionalState = null;
    }

    if (needsRestartFallback) {
      this.logger.warn('POST /api/models/load returned 404 for installed model; falling back to restart', {
        instanceId: this.instanceId,
        model: matched.modelKey,
        configName: matched.configName,
      });
      await this.performStop(startedAt, 'stop');
      const startOutcome = await this.performStart(startedAt, 'start');
      return { ...startOutcome, action: 'switch_model' };
    }

    if (switchError) {
      this.lastLaunchError = switchError;
    }
    const finalStatus = await this.probeStatus({ forceFirewall: true });
    if (!switchError && finalStatus.state === 'running' && finalStatus.bindOk) {
      this.lastLaunchError = null;
      return {
        ok: true,
        action: 'switch_model',
        status: finalStatus,
        error: null,
        durationMs: Date.now() - startedAt,
      };
    }
    const resolvedError = switchError ?? finalStatus.lastError ?? 'Failed to switch PolyStrata model';
    this.lastLaunchError = resolvedError;
    return {
      ok: false,
      action: 'switch_model',
      status: finalStatus.lastError ? finalStatus : { ...finalStatus, lastError: resolvedError },
      error: resolvedError,
      durationMs: Date.now() - startedAt,
    };
  }

  private async probeWin32CommitInfoCached(): Promise<{ usedMb: number; limitMb: number } | null> {
    if (this.platform !== 'win32') return null;
    const nowMs = Date.now();
    if (this.commitInfoCache && nowMs - this.commitInfoCache.checkedAt < COMMIT_PROBE_CACHE_TTL_MS) {
      return this.commitInfoCache.value;
    }
    let value: { usedMb: number; limitMb: number } | null = null;
    try {
      const res = await this.execImpl(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-Command',
          '$m = Get-CimInstance Win32_PerfFormattedData_PerfOS_Memory -ErrorAction Stop | Select-Object -First 1 CommittedBytes, CommitLimit; if ($m) { @{ usedMb = [math]::Floor([double]$m.CommittedBytes / 1MB); limitMb = [math]::Floor([double]$m.CommitLimit / 1MB) } | ConvertTo-Json -Compress }',
        ],
        { timeoutMs: 10_000 },
      );
      if (res.exitCode === 0 && res.stdout.trim()) {
        const parsed = JSON.parse(res.stdout.trim()) as { usedMb?: unknown; limitMb?: unknown };
        if (
          typeof parsed.usedMb === 'number' &&
          Number.isFinite(parsed.usedMb) &&
          typeof parsed.limitMb === 'number' &&
          Number.isFinite(parsed.limitMb) &&
          parsed.limitMb > 0
        ) {
          value = { usedMb: Math.floor(parsed.usedMb), limitMb: Math.floor(parsed.limitMb) };
        }
      }
    } catch {
      value = null;
    }
    this.commitInfoCache = { value, checkedAt: nowMs };
    return value;
  }
}
