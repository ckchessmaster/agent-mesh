import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  RunnerStrataBindStatus,
  RunnerStrataState,
  RunnerStrataStatus,
  StrataControlAction,
} from '@agentmesh/shared';
import type { RunnerConfig, StrataAccessMode } from '../config.js';
import { execInProcessGroup, type ExecInProcessGroupResult } from '../process/kill-tree.js';

const PRESET_NAME_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const DEFAULT_STRATA_PORT = 8080;
const FIREWALL_CACHE_TTL_MS = 5 * 60_000;
const HTTP_PROBE_TIMEOUT_MS = 2_500;
const MIN_CONTEXT_TOKENS = 1024;
const MAX_CONTEXT_TOKENS = 2_097_152;

export interface StrataPersistedConfig {
  autoStartEnabled: boolean;
  idleStopMinutes: number;
  preset: string | null;
  model: string | null;
  contextTokens: number | null;
}

export interface StrataManagerLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export type StrataExecFn = (
  command: string,
  args: readonly string[],
  options?: { timeoutMs?: number; cwd?: string },
) => Promise<ExecInProcessGroupResult>;

export interface StrataManagerOptions {
  config: RunnerConfig;
  /**
   * Fleet instance key. The legacy single-instance manager uses `default`;
   * additional Strata presets/ports on the same machine get their own
   * manager + persisted config file (`strata-control-<instanceId>.json`).
   */
  instanceId?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  execImpl?: StrataExecFn;
  fetchImpl?: typeof fetch;
  fileExistsImpl?: (filePath: string) => Promise<boolean>;
  readFileImpl?: (filePath: string) => Promise<string>;
  writeFileImpl?: (filePath: string, content: string) => Promise<void>;
  readDirImpl?: (dirPath: string) => Promise<string[]>;
  getNetworkInterfacesImpl?: () => ReturnType<typeof os.networkInterfaces>;
  getFreeMemBytesImpl?: () => number;
  onStatusChange?: (status: RunnerStrataStatus) => void;
  logger?: StrataManagerLogger;
  /** Override poll timings in tests. */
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

interface ParsedPresetConfig {
  configuredAccess: StrataAccessMode | null;
  port: number | null;
  modelId: string | null;
  contextTokens: number | null;
  expectedContextTokens: number | null;
  warnings: string[];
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

async function defaultReadDir(dirPath: string): Promise<string[]> {
  return fs.readdir(dirPath);
}

function defaultExec(
  command: string,
  args: readonly string[],
  options: { timeoutMs?: number; cwd?: string } = {},
): Promise<ExecInProcessGroupResult> {
  return execInProcessGroup(command, args, {
    timeoutMs: options.timeoutMs ?? 15_000,
    cwd: options.cwd,
    graceMs: 1_500,
  });
}

export function isValidStrataPresetName(name: string | null | undefined): name is string {
  if (!name) return false;
  return PRESET_NAME_RE.test(name) && !name.includes('..');
}

export function isValidStrataModelName(name: string | null | undefined): name is string {
  if (typeof name !== 'string') return false;
  const trimmed = name.trim();
  if (trimmed.length === 0 || trimmed.length > 256) return false;
  // Reject ASCII control characters (newlines, NUL, etc.)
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
  for (const key of ['model_id', 'modelId', 'model'] as const) {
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
      // TCP    0.0.0.0:8080           0.0.0.0:0              LISTENING       12345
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
      // ss -tln: LISTEN 0 128 0.0.0.0:8080 0.0.0.0:*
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

function summarizeCommandFailure(res: ExecInProcessGroupResult, fallback: string): string {
  const combined = `${res.stderr}\n${res.stdout}`.trim();
  const lastLines = combined
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(-3)
    .join(' | ');
  if (lastLines) return lastLines.slice(0, 300);
  if (res.timedOut) return `${fallback} (timed out)`;
  return `${fallback} (exit code ${res.exitCode})`;
}

export class StrataManager {
  private readonly config: RunnerConfig;
  private readonly platform: NodeJS.Platform;
  private readonly env: NodeJS.ProcessEnv;
  private readonly execImpl: StrataExecFn;
  private readonly fetchImpl: typeof fetch;
  private readonly fileExistsImpl: (filePath: string) => Promise<boolean>;
  private readonly readFileImpl: (filePath: string) => Promise<string>;
  private readonly writeFileImpl: (filePath: string, content: string) => Promise<void>;
  private readonly readDirImpl: (dirPath: string) => Promise<string[]>;
  private readonly getNetworkInterfacesImpl: () => ReturnType<typeof os.networkInterfaces>;
  private readonly getFreeMemBytesImpl: () => number;
  private readonly onStatusChange?: (status: RunnerStrataStatus) => void;
  private readonly logger: StrataManagerLogger;
  private readonly stopPollIntervalMs: number;
  private readonly stopPollTimeoutMs: number;
  private readonly restartSettleMs: number;

  private persistedConfig: StrataPersistedConfig;
  private configLoaded = false;
  private lastStatus: RunnerStrataStatus | null = null;
  private lastStatusAt = 0;
  private transitionalState: 'starting' | 'stopping' | null = null;
  private inFlightOp: { action: StrataControlAction; promise: Promise<StrataControlOutcome> } | null = null;
  private apiKeyCache = new Map<string, string>();
  private firewallCache = new Map<number, { ok: boolean | null; checkedAt: number }>();

  readonly instanceId: string;

  constructor(options: StrataManagerOptions) {
    this.config = options.config;
    this.instanceId = options.instanceId && options.instanceId.trim() ? options.instanceId.trim() : 'default';
    this.platform = options.platform ?? process.platform;
    this.env = options.env ?? process.env;
    this.execImpl = options.execImpl ?? defaultExec;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.fileExistsImpl = options.fileExistsImpl ?? defaultFileExists;
    this.readFileImpl = options.readFileImpl ?? defaultReadFile;
    this.writeFileImpl = options.writeFileImpl ?? defaultWriteFile;
    this.readDirImpl = options.readDirImpl ?? defaultReadDir;
    this.getNetworkInterfacesImpl = options.getNetworkInterfacesImpl ?? os.networkInterfaces;
    this.getFreeMemBytesImpl = options.getFreeMemBytesImpl ?? os.freemem;
    this.onStatusChange = options.onStatusChange;
    this.logger = options.logger ?? defaultLogger;
    this.stopPollIntervalMs = options.stopPollIntervalMs ?? 500;
    this.stopPollTimeoutMs = options.stopPollTimeoutMs ?? 10_000;
    this.restartSettleMs = options.restartSettleMs ?? 500;

    this.persistedConfig = {
      autoStartEnabled: this.config.strata.autoStartDefault,
      idleStopMinutes: this.config.strata.idleStopMinutesDefault,
      preset: this.config.strata.preset ?? null,
      model: null,
      contextTokens: null,
    };
  }

  private get pathApi(): typeof path.posix {
    return this.platform === 'win32' ? path.win32 : path.posix;
  }

  private get controlConfigPath(): string {
    const fileName =
      this.instanceId === 'default'
        ? 'strata-control.json'
        : `strata-control-${this.instanceId}.json`;
    return this.pathApi.join(this.config.stateRoot, fileName);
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
      if (parsed.preset === null || isValidStrataPresetName(parsed.preset)) {
        this.persistedConfig.preset = parsed.preset;
      }
      if (parsed.model === null) {
        this.persistedConfig.model = null;
      } else if (isValidStrataModelName(parsed.model)) {
        this.persistedConfig.model = parsed.model.trim();
      }
      if (parsed.contextTokens === null) {
        this.persistedConfig.contextTokens = null;
      } else if (isValidStrataContextTokens(parsed.contextTokens)) {
        this.persistedConfig.contextTokens = parsed.contextTokens;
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

  private async resolveStrataBinary(): Promise<string | null> {
    if (this.config.strata.binaryPath) {
      return (await this.fileExistsImpl(this.config.strata.binaryPath))
        ? this.config.strata.binaryPath
        : null;
    }

    const candidates: string[] = [];
    const pathEnv = this.env.PATH ?? '';
    const delimiter = this.platform === 'win32' ? ';' : ':';
    const dirs = pathEnv.split(delimiter).filter(Boolean);
    const names =
      this.platform === 'win32'
        ? ['strata.cmd', 'strata.exe', 'strata.bat', 'strata']
        : ['strata'];

    for (const dir of dirs) {
      for (const name of names) {
        candidates.push(this.pathApi.join(dir, name));
      }
    }

    if (this.platform === 'win32') {
      const localAppData =
        this.env.LOCALAPPDATA ??
        (this.env.USERPROFILE ? this.pathApi.join(this.env.USERPROFILE, 'AppData', 'Local') : undefined);
      if (localAppData) {
        candidates.push(
          this.pathApi.join(localAppData, 'Strata', 'terminal', 'current', 'bin', 'strata.cmd'),
          this.pathApi.join(localAppData, 'Strata', 'terminal', 'current', 'strata.cmd'),
          this.pathApi.join(localAppData, 'Strata', 'terminal', 'current', 'bin', 'strata.exe'),
          this.pathApi.join(localAppData, 'Strata', 'terminal', 'current', 'strata.exe'),
        );
      }
    }

    for (const candidate of candidates) {
      if (await this.fileExistsImpl(candidate)) {
        return candidate;
      }
    }

    return null;
  }

  private async resolveStrataHome(binaryPath: string | null): Promise<string | null> {
    if (this.config.strata.homeDir) {
      return this.config.strata.homeDir;
    }

    const candidates: string[] = [];
    if (binaryPath) {
      const binDir = this.pathApi.dirname(binaryPath);
      candidates.push(
        this.pathApi.resolve(binDir, '..'),
        this.pathApi.resolve(binDir, '..', '..'),
        this.pathApi.resolve(binDir, '..', '..', '..'),
      );
    }

    const localAppData = this.env.LOCALAPPDATA;
    const appData = this.env.APPDATA;
    const homeDir = this.env.USERPROFILE ?? this.env.HOME;

    if (localAppData) {
      candidates.push(
        this.pathApi.join(localAppData, 'Strata'),
        this.pathApi.join(localAppData, 'Strata', 'terminal'),
      );
    }
    if (appData) {
      candidates.push(this.pathApi.join(appData, 'Strata'));
    }
    if (homeDir) {
      candidates.push(this.pathApi.join(homeDir, '.strata'));
    }

    for (const root of candidates) {
      if (await this.fileExistsImpl(this.pathApi.join(root, 'launch'))) {
        return root;
      }
    }

    return candidates[0] ?? null;
  }

  private async discoverPresets(strataHome: string | null): Promise<string[]> {
    if (!strataHome) return [];
    const launchDir = this.pathApi.join(strataHome, 'launch');
    let entries: string[];
    try {
      entries = await this.readDirImpl(launchDir);
    } catch {
      return [];
    }

    const presets = new Set<string>();
    for (const entry of entries) {
      let name: string | null = null;
      if (entry.endsWith('.choices.json')) {
        name = entry.slice(0, -'.choices.json'.length);
      } else if (entry.endsWith('.json')) {
        name = entry.slice(0, -'.json'.length);
      }
      if (name && isValidStrataPresetName(name)) {
        presets.add(name);
      }
    }
    return Array.from(presets).sort((a, b) => a.localeCompare(b));
  }

  private async discoverModels(
    strataHome: string | null,
    presetModelId: string | null,
  ): Promise<string[]> {
    const models = new Set<string>();
    if (presetModelId && isValidStrataModelName(presetModelId)) {
      models.add(presetModelId.trim());
    }
    if (strataHome) {
      const installDir = this.pathApi.join(strataHome, 'install');
      try {
        const entries = await this.readDirImpl(installDir);
        for (const entry of entries) {
          if (!entry.endsWith('.json')) continue;
          const obj = await this.readJsonObject(this.pathApi.join(installDir, entry));
          if (!obj) continue;
          const parsedModel = parseModelFromJson(obj);
          if (parsedModel && isValidStrataModelName(parsedModel)) {
            models.add(parsedModel.trim());
          }
        }
      } catch {
        // install dir optional
      }
    }
    return Array.from(models).sort((a, b) => a.localeCompare(b));
  }

  private selectActivePreset(availablePresets: readonly string[]): string | null {
    const preferred = this.persistedConfig.preset ?? this.config.strata.preset ?? null;
    if (preferred && isValidStrataPresetName(preferred)) {
      if (availablePresets.length === 0 || availablePresets.includes(preferred)) {
        return preferred;
      }
    }
    if (availablePresets.includes('qwen4-lan') && this.config.strata.expectedAccess === 'lan') {
      return 'qwen4-lan';
    }
    if (this.config.strata.expectedAccess === 'lan') {
      const lanPreset = availablePresets.find((p) => p.toLowerCase().includes('lan'));
      if (lanPreset) return lanPreset;
    }
    return availablePresets[0] ?? preferred;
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

  private async inspectPresetFiles(
    strataHome: string | null,
    preset: string | null,
  ): Promise<ParsedPresetConfig> {
    const warnings: string[] = [];
    if (!strataHome || !preset || !isValidStrataPresetName(preset)) {
      return {
        configuredAccess: null,
        port: null,
        modelId: null,
        contextTokens: null,
        expectedContextTokens: this.config.strata.expectedContextTokens ?? null,
        warnings,
      };
    }

    const launchDir = this.pathApi.join(strataHome, 'launch');
    const choicesObj = await this.readJsonObject(this.pathApi.join(launchDir, `${preset}.choices.json`));
    const launchObj = await this.readJsonObject(this.pathApi.join(launchDir, `${preset}.json`));

    const choicesContext = choicesObj ? parseContextFromJson(choicesObj) : null;
    const launchContext = launchObj ? parseContextFromJson(launchObj) : null;
    const choicesAccess = choicesObj ? parseAccessFromJson(choicesObj) : null;
    const launchAccess = launchObj ? parseAccessFromJson(launchObj) : null;
    const choicesPort = choicesObj ? parsePortFromJson(choicesObj) : null;
    const launchPort = launchObj ? parsePortFromJson(launchObj) : null;
    const choicesModel = choicesObj ? parseModelFromJson(choicesObj) : null;
    const launchModel = launchObj ? parseModelFromJson(launchObj) : null;

    let installContext: number | null = null;
    let installModel: string | null = null;
    const installDir = this.pathApi.join(strataHome, 'install');
    try {
      const installFiles = (await this.readDirImpl(installDir))
        .filter((f) => f.endsWith('.json'))
        .sort((a, b) => a.localeCompare(b));
      const hintModel = (launchModel ?? choicesModel)?.toLowerCase() ?? null;
      const matchingFiles = hintModel
        ? installFiles.filter((f) => f.toLowerCase().includes(hintModel))
        : installFiles;
      const targetFiles = matchingFiles.length > 0 ? matchingFiles : installFiles;
      if (targetFiles.length === 1 || matchingFiles.length > 0) {
        const installObj = await this.readJsonObject(this.pathApi.join(installDir, targetFiles[0]!));
        if (installObj) {
          installContext = parseContextFromJson(installObj);
          installModel = parseModelFromJson(installObj);
        }
      }
    } catch {
      // install dir optional
    }

    const configuredAccess = launchAccess ?? choicesAccess ?? null;
    const port = launchPort ?? choicesPort ?? null;
    const modelId = launchModel ?? installModel ?? choicesModel ?? null;
    const expectedContextTokens =
      this.config.strata.expectedContextTokens ?? choicesContext ?? null;
    const contextTokens = installContext ?? launchContext ?? choicesContext ?? null;

    if (
      expectedContextTokens !== null &&
      contextTokens !== null &&
      contextTokens < expectedContextTokens
    ) {
      warnings.push(
        `Strata run-config context (${contextTokens}) is lower than expected (${expectedContextTokens}); auto-tuner may have downgraded context.`,
      );
    }

    return {
      configuredAccess,
      port,
      modelId,
      contextTokens,
      expectedContextTokens,
      warnings,
    };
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

  private async runStrataCli(
    binaryPath: string,
    args: readonly string[],
    timeoutMs: number,
  ): Promise<ExecInProcessGroupResult> {
    if (this.platform === 'win32' && /\.(cmd|bat)$/i.test(binaryPath)) {
      return this.execImpl('cmd.exe', ['/d', '/s', '/c', binaryPath, ...args], { timeoutMs });
    }
    return this.execImpl(binaryPath, args, { timeoutMs });
  }

  /**
   * Resolves the local Strata API key for the active preset via
   * `strata launch --show-key --preset <preset>` (used by the loopback
   * inference proxy; never leaves the machine).
   */
  async getApiKey(): Promise<string | null> {
    await this.ensurePersistedConfigLoaded();
    const binaryPath = await this.resolveStrataBinary();
    if (!binaryPath) return null;
    let preset = this.persistedConfig.preset;
    if (!preset || !isValidStrataPresetName(preset)) {
      const strataHome = await this.resolveStrataHome(binaryPath);
      const availablePresets = await this.discoverPresets(strataHome);
      preset = this.selectActivePreset(availablePresets);
    }
    return this.fetchStrataApiKey(binaryPath, preset);
  }

  /** Resolves the local endpoint (loopback port) this instance serves. */
  async getLocalEndpoint(): Promise<{ port: number } | null> {
    await this.ensurePersistedConfigLoaded();
    const binaryPath = await this.resolveStrataBinary();
    if (!binaryPath) {
      const port = this.config.strata.port;
      return port ? { port } : null;
    }
    const strataHome = await this.resolveStrataHome(binaryPath);
    const availablePresets = await this.discoverPresets(strataHome);
    const preset = this.selectActivePreset(availablePresets);
    const presetInfo = await this.inspectPresetFiles(strataHome, preset);
    const port = this.config.strata.port ?? presetInfo.port ?? DEFAULT_STRATA_PORT;
    return { port };
  }

  private async fetchStrataApiKey(
    binaryPath: string | null,
    preset: string | null,
  ): Promise<string | null> {
    if (!binaryPath || !preset || !isValidStrataPresetName(preset)) {
      return null;
    }
    const cached = this.apiKeyCache.get(preset);
    if (cached) {
      return cached;
    }
    try {
      const res = await this.runStrataCli(
        binaryPath,
        ['launch', '--show-key', '--preset', preset],
        10_000,
      );
      if (res.exitCode !== 0 || res.timedOut) {
        return null;
      }
      const line = res.stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => l.length > 0);
      if (!line) {
        return null;
      }
      // Handle either raw key or "KEY=..." / "API Key: ..."
      const token = line.includes(':') ? line.split(':').slice(1).join(':').trim() : line;
      if (token) {
        this.apiKeyCache.set(preset, token);
        return token;
      }
    } catch {
      // Optional key lookup
    }
    return null;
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

  private async probeHttpHealth(
    url: string,
  ): Promise<{ ok: boolean; status: number | null; maxContext: number | null }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort('Timeout'), HTTP_PROBE_TIMEOUT_MS);
    try {
      const response = await this.fetchImpl(url, {
        method: 'GET',
        signal: controller.signal,
      });
      let maxContext: number | null = null;
      if (response.ok) {
        try {
          const payload = (await response.json()) as Record<string, unknown>;
          maxContext = parseStrataContextValue(payload.max_context ?? payload.maxContext);
        } catch {
          // Non-JSON or empty health body is still valid
        }
      }
      return { ok: response.ok, status: response.status, maxContext };
    } catch {
      return { ok: false, status: null, maxContext: null };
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
      prev.preset !== status.preset ||
      prev.configuredModel !== status.configuredModel ||
      prev.configuredContextTokens !== status.configuredContextTokens ||
      prev.autoStartEnabled !== status.autoStartEnabled ||
      prev.idleStopMinutes !== status.idleStopMinutes ||
      prev.lastError !== status.lastError;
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

    const binaryPath = await this.resolveStrataBinary();
    const expectedAccess = this.config.strata.expectedAccess;
    const freeMemoryMb = Math.max(0, Math.floor(this.getFreeMemBytesImpl() / (1024 * 1024)));
    const lanAddresses = this.collectLanAddresses();
    const checkedAt = new Date().toISOString();

    if (!binaryPath) {
      const port = this.config.strata.port ?? DEFAULT_STRATA_PORT;
      const configuredModel = this.persistedConfig.model;
      const configuredContextTokens = this.persistedConfig.contextTokens;
      const status: RunnerStrataStatus = {
        installed: false,
        state: 'stopped',
        preset: this.persistedConfig.preset,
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
        configuredModel,
        contextTokens: configuredContextTokens,
        expectedContextTokens:
          configuredContextTokens ?? this.config.strata.expectedContextTokens ?? null,
        configuredContextTokens,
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

    const strataHome = await this.resolveStrataHome(binaryPath);
    const availablePresets = await this.discoverPresets(strataHome);
    const preset = this.selectActivePreset(availablePresets);
    const presetInfo = await this.inspectPresetFiles(strataHome, preset);
    const availableModels = await this.discoverModels(strataHome, presetInfo.modelId);
    const port = this.config.strata.port ?? presetInfo.port ?? DEFAULT_STRATA_PORT;

    const endpoints =
      expectedAccess === 'lan'
        ? lanAddresses.map((addr) => `http://${addr}:${port}`)
        : [`http://127.0.0.1:${port}`];

    const warnings = [...presetInfo.warnings];
    if (this.config.strata.minFreeRamMb > 0 && freeMemoryMb < this.config.strata.minFreeRamMb) {
      warnings.push(
        `Low free RAM (${freeMemoryMb} MiB < ${this.config.strata.minFreeRamMb} MiB recommended); Strata may fall back to slower SSD expert reads.`,
      );
    }

    const [{ listenAddresses, bindStatus }, firewallRuleOk] = await Promise.all([
      this.probeListeningSockets(port),
      this.checkWindowsFirewall(port, options.forceFirewall),
    ]);

    if (expectedAccess === 'lan' && firewallRuleOk === false) {
      warnings.push(
        `No enabled inbound Windows Firewall Allow rule detected for TCP port ${port}.`,
      );
    }

    // Determine primary LAN IP for HTTP probe (prefer non-alias IPv4 if present)
    const primaryLanHost =
      lanAddresses.find((a) => /^\d+\.\d+\.\d+\.\d+$/.test(a)) ?? lanAddresses[0] ?? null;

    const loopbackHealth =
      bindStatus === 'not_listening'
        ? { ok: false, status: null, maxContext: null }
        : await this.probeHttpHealth(`http://127.0.0.1:${port}/health`);

    const lanHealth =
      expectedAccess === 'lan' && primaryLanHost && bindStatus !== 'not_listening'
        ? await this.probeHttpHealth(`http://${primaryLanHost}:${port}/health`)
        : { ok: false, status: null, maxContext: null };

    const modelsHost =
      expectedAccess === 'lan' && primaryLanHost ? primaryLanHost : '127.0.0.1';
    const shouldProbeModels =
      bindStatus !== 'not_listening' || loopbackHealth.ok || lanHealth.ok;

    let modelsOk = false;
    let liveModelId: string | null = null;
    if (shouldProbeModels) {
      let modelsProbe = await this.probeHttpModels(`http://${modelsHost}:${port}/v1/models`, null);
      if (!modelsProbe.ok && (modelsProbe.status === 401 || modelsProbe.status === 403)) {
        const key = await this.fetchStrataApiKey(binaryPath, preset);
        if (key) {
          modelsProbe = await this.probeHttpModels(`http://${modelsHost}:${port}/v1/models`, key);
        }
      }
      modelsOk = modelsProbe.ok;
      liveModelId = modelsProbe.modelId;
    }

    const healthOk = expectedAccess === 'lan' ? lanHealth.ok : loopbackHealth.ok;

    let bindOk = false;
    let state: RunnerStrataState = 'stopped';
    let lastError: string | null = null;

    const hasRunningSocket = bindStatus !== 'not_listening' || loopbackHealth.ok || lanHealth.ok;

    if (expectedAccess === 'lan') {
      if (bindStatus === 'loopback_only') {
        bindOk = false;
        state = 'misconfigured';
        lastError = `Strata is bound to loopback only (${listenAddresses.join(', ')}) on port ${port}; expected LAN access.`;
        warnings.push(lastError);
      } else if (loopbackHealth.ok && primaryLanHost && !lanHealth.ok) {
        bindOk = false;
        state = 'misconfigured';
        lastError = `Strata responded on 127.0.0.1:${port}/health but failed on LAN ${primaryLanHost}:${port}/health (check bind host or Windows Firewall).`;
        warnings.push(lastError);
      } else if (!hasRunningSocket) {
        if (presetInfo.configuredAccess === 'local') {
          bindOk = false;
          state = 'misconfigured';
          lastError = `Preset "${preset ?? 'default'}" is configured for local-only access; expected LAN access.`;
          warnings.push(lastError);
        } else {
          bindOk = false;
          state = 'stopped';
        }
      } else if (lanHealth.ok || (bindStatus === 'lan' && modelsOk)) {
        bindOk = true;
        state = 'running';
      } else if (presetInfo.configuredAccess === 'local') {
        bindOk = false;
        state = 'misconfigured';
        lastError = `Preset "${preset ?? 'default'}" is configured for local-only access; expected LAN access.`;
        warnings.push(lastError);
      } else {
        bindOk = bindStatus === 'lan';
        state = 'error';
        lastError = `Strata is listening on port ${port} (${listenAddresses.join(', ') || bindStatus}) but /health probe failed.`;
      }
    } else {
      // expectedAccess === 'local'
      if (!hasRunningSocket) {
        bindOk = false;
        state = 'stopped';
      } else if (loopbackHealth.ok || modelsOk) {
        bindOk = true;
        state = 'running';
      } else {
        bindOk = bindStatus === 'loopback_only' || bindStatus === 'lan';
        state = 'error';
        lastError = `Strata is listening on port ${port} but loopback /health probe failed.`;
      }
    }

    if (this.transitionalState && state !== 'running' && state !== 'misconfigured') {
      state = this.transitionalState;
    }

    const configuredModel = this.persistedConfig.model;
    const configuredContextTokens = this.persistedConfig.contextTokens;

    const liveContextTokens =
      (expectedAccess === 'lan' ? lanHealth.maxContext : loopbackHealth.maxContext) ??
      loopbackHealth.maxContext ??
      lanHealth.maxContext;
    const contextTokens = liveContextTokens ?? presetInfo.contextTokens ?? configuredContextTokens;
    const expectedContextTokens =
      configuredContextTokens ?? presetInfo.expectedContextTokens ?? liveContextTokens;

    const status: RunnerStrataStatus = {
      installed: true,
      state,
      preset,
      availablePresets,
      expectedAccess,
      configuredAccess: presetInfo.configuredAccess,
      port,
      lanAddresses,
      endpoints,
      bindStatus,
      bindOk,
      listenAddresses,
      healthOk,
      modelsOk,
      modelId: liveModelId ?? configuredModel ?? presetInfo.modelId,
      availableModels,
      configuredModel,
      contextTokens,
      expectedContextTokens,
      configuredContextTokens,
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
  }): Promise<StrataControlOutcome> {
    const startedAt = Date.now();
    await this.ensurePersistedConfigLoaded();

    if (input.preset !== undefined && !isValidStrataPresetName(input.preset)) {
      const status = await this.probeStatus();
      return {
        ok: false,
        action: 'config_update',
        status,
        error: `Invalid Strata preset name "${input.preset}"`,
        durationMs: Date.now() - startedAt,
      };
    }

    if (input.model !== undefined && input.model !== null && !isValidStrataModelName(input.model)) {
      const status = await this.probeStatus();
      return {
        ok: false,
        action: 'config_update',
        status,
        error: `Invalid Strata model name "${input.model}"`,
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
        error: `Invalid Strata contextTokens "${String(input.contextTokens)}" (must be an integer between ${MIN_CONTEXT_TOKENS} and ${MAX_CONTEXT_TOKENS})`,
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
    if (input.preset !== undefined) {
      this.persistedConfig.preset = input.preset;
    }
    if (input.model === null) {
      this.persistedConfig.model = null;
    } else if (input.model !== undefined) {
      this.persistedConfig.model = input.model.trim();
    }
    if (input.contextTokens === null) {
      this.persistedConfig.contextTokens = null;
    } else if (input.contextTokens !== undefined) {
      this.persistedConfig.contextTokens = input.contextTokens;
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

  async control(
    action: StrataControlAction,
    options: { preset?: string; reason?: 'manual' | 'auto_start' | 'idle_timeout' } = {},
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

    // Coalesce concurrent identical start/stop operations onto the in-flight promise.
    if (this.inFlightOp) {
      if (this.inFlightOp.action === action) {
        return this.inFlightOp.promise;
      }
      const status = await this.probeStatus();
      return {
        ok: false,
        action,
        status,
        error: `Strata "${this.inFlightOp.action}" operation is already in progress`,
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
    options: { preset?: string; reason?: 'manual' | 'auto_start' | 'idle_timeout' },
  ): Promise<StrataControlOutcome> {
    const startedAt = Date.now();
    await this.ensurePersistedConfigLoaded();

    if (options.preset !== undefined && !isValidStrataPresetName(options.preset)) {
      const status = await this.probeStatus();
      return {
        ok: false,
        action,
        status,
        error: `Invalid Strata preset name "${options.preset}"`,
        durationMs: Date.now() - startedAt,
      };
    }

    const binaryPath = await this.resolveStrataBinary();
    if (!binaryPath) {
      const status = await this.probeStatus();
      return {
        ok: false,
        action,
        status,
        error: 'Strata Terminal binary is not installed on this runner',
        durationMs: Date.now() - startedAt,
      };
    }

    const initialStatus = await this.probeStatus();
    const targetPreset = options.preset ?? initialStatus.preset;
    if (!targetPreset || !isValidStrataPresetName(targetPreset)) {
      return {
        ok: false,
        action,
        status: initialStatus,
        error: 'No valid Strata preset found on this runner',
        durationMs: Date.now() - startedAt,
      };
    }

    if (options.preset && options.preset !== this.persistedConfig.preset) {
      this.persistedConfig.preset = options.preset;
      await this.savePersistedConfig().catch(() => undefined);
    }

    if (action === 'start') {
      return this.performStart(binaryPath, targetPreset, startedAt);
    }
    if (action === 'stop' || action === 'unload') {
      const outcome = await this.performStop(binaryPath, targetPreset, startedAt);
      return action === 'unload' ? { ...outcome, action: 'unload' } : outcome;
    }

    // restart: stop -> settle -> start
    const stopOutcome = await this.performStop(binaryPath, targetPreset, startedAt, 'restart');
    if (!stopOutcome.ok) {
      return {
        ...stopOutcome,
        action: 'restart',
      };
    }
    if (this.restartSettleMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.restartSettleMs));
    }
    const startOutcome = await this.performStart(binaryPath, targetPreset, startedAt, 'restart');
    return {
      ...startOutcome,
      action: 'restart',
    };
  }

  private async performStart(
    binaryPath: string,
    preset: string,
    startedAt: number,
    reportedAction: 'start' | 'restart' = 'start',
  ): Promise<StrataControlOutcome> {
    const preStatus = await this.probeStatus();
    if (preStatus.state === 'misconfigured' && preStatus.configuredAccess === 'local' && preStatus.expectedAccess === 'lan') {
      return {
        ok: false,
        action: reportedAction,
        status: preStatus,
        error: preStatus.lastError ?? `Preset "${preset}" is configured for local-only access; expected LAN access.`,
        durationMs: Date.now() - startedAt,
      };
    }

    if (preStatus.state === 'running' && preStatus.bindOk) {
      return {
        ok: true,
        action: reportedAction,
        status: preStatus,
        error: null,
        durationMs: Date.now() - startedAt,
      };
    }

    this.transitionalState = 'starting';
    this.emitStatusIfChanged({
      ...preStatus,
      state: 'starting',
      lastError: null,
      checkedAt: new Date().toISOString(),
    });

    let cliError: string | null = null;
    try {
      const launchArgs = ['launch', '--preset', preset, '--no-tui', '--yes'];
      if (this.persistedConfig.model) {
        launchArgs.push('--model', this.persistedConfig.model);
      }
      if (this.persistedConfig.contextTokens !== null) {
        launchArgs.push('--max-context', String(this.persistedConfig.contextTokens));
      }
      this.logger.info('Starting Strata', { preset, binaryPath, launchArgs });
      const res = await this.runStrataCli(
        binaryPath,
        launchArgs,
        this.config.strata.startTimeoutMs,
      );
      if (res.exitCode !== 0 || res.timedOut) {
        const failure = summarizeCommandFailure(res, `Strata start failed for preset "${preset}"`);
        const combined = `${res.stderr}\n${res.stdout}`.toLowerCase();
        if (
          (this.persistedConfig.model || this.persistedConfig.contextTokens !== null) &&
          (combined.includes('unknown') || combined.includes('unrecognized') || combined.includes('unexpected argument')) &&
          (combined.includes('--model') || combined.includes('--max-context'))
        ) {
          cliError = `Strata CLI rejected --model/--max-context override: ${failure}`;
        } else {
          cliError = failure;
        }
      }
    } catch (err) {
      cliError = err instanceof Error ? err.message : String(err);
    } finally {
      this.transitionalState = null;
    }

    const finalStatus = await this.probeStatus({ forceFirewall: true });
    if (finalStatus.state === 'misconfigured' || !finalStatus.bindOk) {
      return {
        ok: false,
        action: reportedAction,
        status: finalStatus,
        error: finalStatus.lastError ?? cliError ?? 'Strata started with invalid network binding',
        durationMs: Date.now() - startedAt,
      };
    }

    if (finalStatus.state === 'running' && finalStatus.bindOk) {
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
      error: cliError ?? finalStatus.lastError ?? `Strata did not become ready (state: ${finalStatus.state})`,
      durationMs: Date.now() - startedAt,
    };
  }

  private async performStop(
    binaryPath: string,
    preset: string,
    startedAt: number,
    reportedAction: 'stop' | 'restart' = 'stop',
  ): Promise<StrataControlOutcome> {
    const preStatus = await this.probeStatus();
    if (preStatus.state === 'stopped') {
      return {
        ok: true,
        action: reportedAction,
        status: preStatus,
        error: null,
        durationMs: Date.now() - startedAt,
      };
    }

    this.transitionalState = 'stopping';
    this.emitStatusIfChanged({
      ...preStatus,
      state: 'stopping',
      lastError: null,
      checkedAt: new Date().toISOString(),
    });

    let cliError: string | null = null;
    try {
      this.logger.info('Stopping Strata', { preset, binaryPath });
      const res = await this.runStrataCli(
        binaryPath,
        ['launch', '--stop', '--preset', preset],
        30_000,
      );
      if (res.exitCode !== 0 || res.timedOut) {
        cliError = summarizeCommandFailure(res, `Strata stop failed for preset "${preset}"`);
      }

      const deadline = Date.now() + this.stopPollTimeoutMs;
      while (Date.now() < deadline) {
        const sockets = await this.probeListeningSockets(preStatus.port);
        if (sockets.bindStatus === 'not_listening') {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, this.stopPollIntervalMs));
      }
    } catch (err) {
      cliError = err instanceof Error ? err.message : String(err);
    } finally {
      this.transitionalState = null;
    }

    const finalStatus = await this.probeStatus();
    if (finalStatus.state === 'stopped' || (finalStatus.bindStatus === 'not_listening' && !finalStatus.healthOk)) {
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
      error: cliError ?? finalStatus.lastError ?? 'Strata did not stop cleanly',
      durationMs: Date.now() - startedAt,
    };
  }
}
