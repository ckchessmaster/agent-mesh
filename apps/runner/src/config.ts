import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_LOCAL_RUNNER_PRIORITY,
  DEFAULT_POOLED_RUNNER_PRIORITY,
  RunnerLabelSchema,
  RunnerRoleSchema,
  RunnerWorkloadModeSchema,
  type HarnessType,
  type RunnerRole,
  type RunnerWorkloadMode,
} from '@agentmesh/shared';
import { z } from 'zod';
import { DEFAULT_WINDOWS_AUTOSTART_TASK_NAME } from './autostart/windows-autostart.js';
import { isStandaloneRunnerBinary } from './updater/self-updater.js';

const optionalNonEmptyString = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z.string().trim().min(1).optional(),
);

const wsUrlSchema = z
  .string()
  .url()
  .refine(
    (url) => url.startsWith('ws://') || url.startsWith('wss://'),
    'SERVER_WS_URL must use ws:// or wss:// protocol',
  );

export const SAFE_COMMAND_TOKEN_RE = /^[a-zA-Z0-9._/:=@+-]+$/;

export function parseCommandTokens(raw: string | undefined): string[] | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  return tokens.length > 0 ? tokens : undefined;
}

export function isValidCommandToken(token: string): boolean {
  if (!token || token.length > 128) return false;
  if (!SAFE_COMMAND_TOKEN_RE.test(token)) return false;
  if (token.split('/').includes('..') || token.split('\\').includes('..')) return false;
  return true;
}

const optionalBooleanTrueDefault = z.preprocess((value) => {
  if (value === undefined || value === null || value === '') return true;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'false' || normalized === '0' || normalized === 'no') return false;
    if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true;
  }
  return value;
}, z.boolean().default(true));

const optionalBooleanFalseDefault = z.preprocess((value) => {
  if (value === undefined || value === null || value === '') return false;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true;
    if (normalized === 'false' || normalized === '0' || normalized === 'no') return false;
  }
  return value;
}, z.boolean().default(false));

const optionalBooleanUnsetDefault = z.preprocess((value) => {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true;
    if (normalized === 'false' || normalized === '0' || normalized === 'no') return false;
  }
  return value;
}, z.boolean().optional());

export const RunnerKeepAwakePolicySchema = z.enum([
  'computer_use',
  'always',
  'off',
]);
export type RunnerKeepAwakePolicy = z.infer<typeof RunnerKeepAwakePolicySchema>;

export const StrataAccessModeSchema = z.enum(['lan', 'local']);
export type StrataAccessMode = z.infer<typeof StrataAccessModeSchema>;

// Private-by-default: Strata binds loopback only and is reached through the
// runner's WebSocket inference proxy. Set RUNNER_STRATA_ACCESS=lan to opt
// back into legacy LAN exposure.
const optionalStrataAccessSchema = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  StrataAccessModeSchema.default('local'),
);

const optionalPositiveInt = z.preprocess(
  (value) => (value === undefined || value === null || value === '' ? undefined : value),
  z.coerce.number().int().positive().optional(),
);

const optionalPortInt = z.preprocess(
  (value) => (value === undefined || value === null || value === '' ? undefined : value),
  z.coerce.number().int().min(1).max(65535).optional(),
);

const optionalWorkloadModeSchema = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  RunnerWorkloadModeSchema.default('auto'),
);

export const RunnerEnvSchema = z.object({
  SERVER_WS_URL: wsUrlSchema.optional(),
  RUNNER_SERVER_URL: wsUrlSchema.optional(),
  RUNNER_SHARED_SECRET: z.string().min(1).default('dev-runner-secret'),
  RUNNER_TOKEN: optionalNonEmptyString,
  RUNNER_ID: z.string().min(1).optional(),
  RUNNER_ROLE: RunnerRoleSchema.default('pooled'),
  RUNNER_LABELS: optionalNonEmptyString,
  RUNNER_PRIORITY: z.coerce.number().int().min(0).max(1000).optional(),
  RUNNER_DEDICATED: optionalBooleanFalseDefault,
  RUNNER_WORKLOAD_MODE: optionalWorkloadModeSchema,
  RUNNER_AGENT_EXECUTION: optionalBooleanUnsetDefault,
  RUNNER_GPU_INFERENCE: optionalBooleanUnsetDefault,
  WORKSPACES_ROOT: optionalNonEmptyString,
  RUNNER_WORKSPACES_ROOT: optionalNonEmptyString,
  STATE_ROOT: z.string().min(1).optional(),
  MAX_CONCURRENT_TURNS: z.coerce.number().int().min(1).max(64).default(8),
  WORKTREE_TTL_HOURS: z.coerce.number().nonnegative().default(72),
  WORKTREE_GC_INTERVAL_MS: z.preprocess(
    (value) => (value === undefined || value === null || value === '' ? undefined : value),
    z.coerce.number().int().nonnegative().default(900_000),
  ),
  WORKTREE_MIN_FREE_DISK_MB: z.preprocess(
    (value) => (value === undefined || value === null || value === '' ? undefined : value),
    z.coerce.number().int().nonnegative().default(4096),
  ),
  HEARTBEAT_INTERVAL_MS: z.coerce.number().int().positive().default(15_000),
  GIT_AUTHOR_NAME: optionalNonEmptyString,
  GIT_AUTHOR_EMAIL: optionalNonEmptyString,
  ALLOWED_WRAPPER_BINARIES: optionalNonEmptyString,
  ALLOW_DB_COMPANIONS: optionalBooleanTrueDefault,
  AGENTMESH_AUTH_SYNC: optionalBooleanTrueDefault,
  RUNNER_PLAYWRIGHT_HEADLESS: optionalBooleanFalseDefault,
  RUNNER_PLAYWRIGHT_MCP_COMMAND: optionalNonEmptyString,
  RUNNER_PLAYWRIGHT_IDLE_TIMEOUT_MS: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    z.coerce.number().int().positive().optional(),
  ),
  RUNNER_DESKTOP_ALLOW_VISION_FALLBACK: optionalBooleanTrueDefault,
  RUNNER_KEEP_AWAKE: z.preprocess(
    (value) => {
      if (typeof value === 'string') {
        const trimmed = value.trim();
        if (trimmed === '') return undefined;
        // Map legacy accepting_work policy to always so existing configs continue to boot.
        if (trimmed === 'accepting_work') return 'always';
        return trimmed;
      }
      return value;
    },
    RunnerKeepAwakePolicySchema.optional(),
  ),
  RUNNER_UPDATE_ALLOWED_HOSTS: optionalNonEmptyString,
  RUNNER_AUTO_START: optionalBooleanUnsetDefault,
  RUNNER_AUTO_START_TASK_NAME: optionalNonEmptyString,
  RUNNER_TRAY: optionalBooleanUnsetDefault,
  RUNNER_LOG_FILE: optionalNonEmptyString,
  RUNNER_POLYSTRATA_DIR: optionalNonEmptyString,
  RUNNER_POLYSTRATA_REPO: optionalNonEmptyString,
  RUNNER_POLYSTRATA_REF: optionalNonEmptyString,
  RUNNER_STRATA_DATA_DIR: optionalNonEmptyString,
  RUNNER_STRATA_ACCESS: optionalStrataAccessSchema,
  RUNNER_STRATA_PORT: optionalPortInt,
  RUNNER_STRATA_AUTO_START: optionalBooleanFalseDefault,
  RUNNER_STRATA_IDLE_STOP_MINUTES: z.preprocess(
    (value) => (value === undefined || value === null || value === '' ? 0 : value),
    z.coerce.number().int().min(0).max(1440).default(0),
  ),
  RUNNER_STRATA_START_TIMEOUT_MS: z.preprocess(
    (value) => (value === undefined || value === null || value === '' ? 180_000 : value),
    z.coerce.number().int().min(15_000).max(600_000).default(180_000),
  ),
  RUNNER_STRATA_MIN_FREE_RAM_MB: z.preprocess(
    (value) => (value === undefined || value === null || value === '' ? 12_288 : value),
    z.coerce.number().int().nonnegative().default(12_288),
  ),
  RUNNER_STRATA_EXPECTED_CONTEXT: optionalPositiveInt,
  RUNNER_STRATA_PUBLIC_HOSTS: optionalNonEmptyString,
  RUNNER_AUTO_MANAGE_HARNESSES: optionalBooleanTrueDefault,
  RUNNER_HARNESS_UPDATE_INTERVAL_HOURS: z.preprocess(
    (value) => (value === undefined || value === null || value === '' ? 24 : value),
    z.coerce.number().nonnegative().max(720).default(24),
  ),
  RUNNER_HARNESS_UPDATE_STARTUP_DELAY_MS: z.preprocess(
    (value) => (value === undefined || value === null || value === '' ? 5_000 : value),
    z.coerce.number().int().nonnegative().max(3_600_000).default(5_000),
  ),
  RUNNER_HARNESS_SYNC_TIMEOUT_MS: z.preprocess(
    (value) => (value === undefined || value === null || value === '' ? 300_000 : value),
    z.coerce.number().int().positive().max(1_800_000).default(300_000),
  ),
  RUNNER_CLAUDE_VERSION: optionalNonEmptyString,
  RUNNER_CODEX_VERSION: optionalNonEmptyString,
  RUNNER_COPILOT_VERSION: optionalNonEmptyString,
  RUNNER_AGY_VERSION: optionalNonEmptyString,
  RUNNER_TRIVY_VERSION: optionalNonEmptyString,
});

export type RunnerEnv = z.infer<typeof RunnerEnvSchema>;

export const DEFAULT_POLYSTRATA_REPO = 'https://github.com/simplexai-labs/PolyStrata.git';
export const DEFAULT_POLYSTRATA_REF = 'latest';

export interface RunnerConfig {
  serverWsUrl: string;
  runnerSharedSecret: string;
  runnerToken?: string;
  runnerId: string;
  role: RunnerRole;
  labels: string[];
  /** Scheduling priority (higher = preferred first); defaults pooled=100, local=10. */
  priority: number;
  /** When true, this runner only accepts dispatches whose requiredLabels match. */
  dedicated: boolean;
  /** Configured runner workload mode ('auto' | 'gpu' | 'projects' | 'both'). */
  workloadMode: RunnerWorkloadMode;
  /** When false the runner is a Strata-only inference host and never executes agent turns. */
  agentExecution: boolean;
  /** Explicit GPU inference override (undefined = auto-detect from host GPUs). */
  gpuInference?: boolean;
  workspacesRoot: string;
  stateRoot: string;
  maxConcurrentTurns: number;
  worktreeTtlHours: number;
  worktreeGcIntervalMs: number;
  worktreeMinFreeDiskMb: number;
  heartbeatIntervalMs: number;
  /** Default git author name for worktree commits (fleet default overridable at runtime). */
  gitAuthorName?: string;
  /** Default git author email for worktree commits (fleet default overridable at runtime). */
  gitAuthorEmail?: string;
  allowedWrapperBinaries: string[];
  allowDbCompanions: boolean;
  authSyncEnabled: boolean;
  hasExplicitWrapperAllowlist: boolean;
  playwrightHeadless?: boolean;
  playwrightMcpCommand?: string;
  /** Idle teardown timeout for the persistent per-session Playwright browser (default 30m). */
  playwrightIdleTimeoutMs?: number;
  allowVisionFallback?: boolean;
  keepAwakePolicy: RunnerKeepAwakePolicy;
  updateAllowedHosts?: string[];
  autoStart: boolean;
  autoStartTaskName: string;
  trayEnabled: boolean;
  logFile?: string;
  strata: {
    polystrataDir: string;
    polystrataRepo: string;
    polystrataRef: string;
    dataDir: string;
    expectedAccess: StrataAccessMode;
    port?: number;
    autoStartDefault: boolean;
    idleStopMinutesDefault: number;
    startTimeoutMs: number;
    minFreeRamMb: number;
    expectedContextTokens?: number;
    publicHosts: string[];
  };
  harnessManagement: {
    enabled: boolean;
    updateIntervalHours: number;
    startupDelayMs: number;
    syncTimeoutMs: number;
    versionPins: Partial<Record<HarnessType, string>>;
  };
  trivyVersion?: string;
}

export function parseRunnerLabels(raw: string | undefined): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const labels: string[] = [];
  for (const entry of raw.split(',')) {
    const token = entry.trim();
    if (!token) continue;
    if (!isValidCommandToken(token)) {
      throw new Error(`Invalid RUNNER_LABELS entry "${token}"`);
    }
    const validated = RunnerLabelSchema.parse(token);
    if (!seen.has(validated)) {
      seen.add(validated);
      labels.push(validated);
    }
  }
  return labels;
}

/**
 * Loads KEY=VALUE pairs from the first readable `.env` file in `candidatePaths`
 * into `targetEnv` without overriding variables already present in the environment.
 */
export function loadEnvFileIfPresent(
  candidatePaths: readonly string[],
  targetEnv: NodeJS.ProcessEnv = process.env,
): string | null {
  for (const candidate of candidatePaths) {
    let raw: string;
    try {
      raw = fs.readFileSync(candidate, 'utf8');
    } catch {
      continue;
    }

    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const withoutExport = trimmed.startsWith('export ') ? trimmed.slice(7).trim() : trimmed;
      const eqIdx = withoutExport.indexOf('=');
      if (eqIdx <= 0) continue;
      const key = withoutExport.slice(0, eqIdx).trim();
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
      if (targetEnv[key] !== undefined && targetEnv[key] !== '') continue;

      let value = withoutExport.slice(eqIdx + 1).trim();
      if (
        (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
        (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
      ) {
        value = value.slice(1, -1);
      } else {
        const hashIdx = value.indexOf(' #');
        if (hashIdx >= 0) {
          value = value.slice(0, hashIdx).trim();
        }
      }
      targetEnv[key] = value;
    }

    return candidate;
  }
  return null;
}

export interface LoadRunnerConfigOptions {
  platform?: NodeJS.Platform;
  isStandalone?: boolean;
}

const warnedLegacyStrataEnvVars = new Set<string>();

function warnDeprecatedStrataEnvVars(env: NodeJS.ProcessEnv): void {
  for (const key of ['RUNNER_STRATA_BINARY', 'RUNNER_STRATA_HOME', 'RUNNER_STRATA_PRESET'] as const) {
    const val = env[key];
    if (typeof val === 'string' && val.trim() !== '' && !warnedLegacyStrataEnvVars.has(key)) {
      warnedLegacyStrataEnvVars.add(key);
      console.warn(
        `[runner] ${key} is deprecated and ignored by AgentMesh-managed PolyStrata. Remove it from your runner .env.`,
      );
    }
  }
}

export function loadRunnerConfig(
  env: NodeJS.ProcessEnv = process.env,
  options: LoadRunnerConfigOptions = {},
): RunnerConfig {
  warnDeprecatedStrataEnvVars(env);
  const parsed = RunnerEnvSchema.parse(env);
  const platform = options.platform ?? process.platform;
  const pathImpl = platform === 'win32' ? path.win32 : path.posix;
  const isStandalone = options.isStandalone ?? isStandaloneRunnerBinary();
  const serverWsUrl =
    parsed.SERVER_WS_URL ?? parsed.RUNNER_SERVER_URL ?? 'ws://127.0.0.1:3001/ws/runner';
  const workspacesRoot =
    parsed.WORKSPACES_ROOT ?? parsed.RUNNER_WORKSPACES_ROOT ?? '/workspaces';
  const stateRoot =
    parsed.STATE_ROOT ??
    (workspacesRoot === '/workspaces'
      ? '/workspaces/.state'
      : pathImpl.join(workspacesRoot, '.state'));
  const runnerId = parsed.RUNNER_ID ?? (os.hostname() || 'runner-local');
  const labels = parseRunnerLabels(parsed.RUNNER_LABELS);

  const workloadMode = parsed.RUNNER_WORKLOAD_MODE;
  const agentExecution =
    parsed.RUNNER_AGENT_EXECUTION !== undefined
      ? parsed.RUNNER_AGENT_EXECUTION
      : workloadMode !== 'gpu';
  const gpuInference =
    parsed.RUNNER_GPU_INFERENCE !== undefined
      ? parsed.RUNNER_GPU_INFERENCE
      : workloadMode === 'gpu' || workloadMode === 'both'
        ? true
        : workloadMode === 'projects'
          ? false
          : undefined;

  const hasExplicitWrapperAllowlist = Boolean(parsed.ALLOWED_WRAPPER_BINARIES);
  const allowSet = new Set<string>();
  if (parsed.ALLOWED_WRAPPER_BINARIES) {
    for (const entry of parsed.ALLOWED_WRAPPER_BINARIES.split(',')) {
      const token = entry.trim();
      if (token && token !== '*' && isValidCommandToken(token)) {
        allowSet.add(token);
      }
    }
  }

  const keepAwakePolicy: RunnerKeepAwakePolicy =
    parsed.RUNNER_KEEP_AWAKE ??
    (platform === 'win32' && parsed.RUNNER_ROLE === 'local' ? 'always' : 'off');
  const autoStart =
    parsed.RUNNER_AUTO_START ??
    (platform === 'win32' && isStandalone && parsed.RUNNER_ROLE === 'local');
  const autoStartTaskName =
    parsed.RUNNER_AUTO_START_TASK_NAME ?? DEFAULT_WINDOWS_AUTOSTART_TASK_NAME;
  const trayEnabled =
    parsed.RUNNER_TRAY ??
    (platform === 'win32' && isStandalone && parsed.RUNNER_ROLE === 'local');
  const updateAllowedHosts = parsed.RUNNER_UPDATE_ALLOWED_HOSTS
    ? parsed.RUNNER_UPDATE_ALLOWED_HOSTS.split(',')
        .map((h) => h.trim())
        .filter(Boolean)
    : undefined;
  const strataPublicHosts = parsed.RUNNER_STRATA_PUBLIC_HOSTS
    ? parsed.RUNNER_STRATA_PUBLIC_HOSTS.split(',')
        .map((h) => h.trim())
        .filter(Boolean)
    : [];

  return {
    serverWsUrl,
    runnerSharedSecret: parsed.RUNNER_SHARED_SECRET,
    ...(parsed.RUNNER_TOKEN ? { runnerToken: parsed.RUNNER_TOKEN } : {}),
    runnerId,
    role: parsed.RUNNER_ROLE,
    labels,
    priority:
      parsed.RUNNER_PRIORITY ??
      (parsed.RUNNER_ROLE === 'local'
        ? DEFAULT_LOCAL_RUNNER_PRIORITY
        : DEFAULT_POOLED_RUNNER_PRIORITY),
    dedicated: parsed.RUNNER_DEDICATED,
    workloadMode,
    agentExecution,
    ...(gpuInference !== undefined ? { gpuInference } : {}),
    workspacesRoot,
    stateRoot,
    maxConcurrentTurns: parsed.MAX_CONCURRENT_TURNS,
    worktreeTtlHours: parsed.WORKTREE_TTL_HOURS,
    worktreeGcIntervalMs: parsed.WORKTREE_GC_INTERVAL_MS,
    worktreeMinFreeDiskMb: parsed.WORKTREE_MIN_FREE_DISK_MB,
    heartbeatIntervalMs: parsed.HEARTBEAT_INTERVAL_MS,
    ...(parsed.GIT_AUTHOR_NAME ? { gitAuthorName: parsed.GIT_AUTHOR_NAME } : {}),
    ...(parsed.GIT_AUTHOR_EMAIL ? { gitAuthorEmail: parsed.GIT_AUTHOR_EMAIL } : {}),
    allowedWrapperBinaries: Array.from(allowSet),
    allowDbCompanions: parsed.ALLOW_DB_COMPANIONS,
    authSyncEnabled: parsed.AGENTMESH_AUTH_SYNC,
    hasExplicitWrapperAllowlist,
    playwrightHeadless: parsed.RUNNER_PLAYWRIGHT_HEADLESS,
    ...(parsed.RUNNER_PLAYWRIGHT_MCP_COMMAND
      ? { playwrightMcpCommand: parsed.RUNNER_PLAYWRIGHT_MCP_COMMAND }
      : {}),
    ...(parsed.RUNNER_PLAYWRIGHT_IDLE_TIMEOUT_MS !== undefined
      ? { playwrightIdleTimeoutMs: parsed.RUNNER_PLAYWRIGHT_IDLE_TIMEOUT_MS }
      : {}),
    allowVisionFallback: parsed.RUNNER_DESKTOP_ALLOW_VISION_FALLBACK,
    keepAwakePolicy,
    ...(updateAllowedHosts && updateAllowedHosts.length > 0 ? { updateAllowedHosts } : {}),
    autoStart,
    autoStartTaskName,
    trayEnabled,
    ...(parsed.RUNNER_LOG_FILE ? { logFile: parsed.RUNNER_LOG_FILE } : {}),
    strata: {
      polystrataDir: parsed.RUNNER_POLYSTRATA_DIR ?? pathImpl.join(stateRoot, 'polystrata'),
      polystrataRepo: parsed.RUNNER_POLYSTRATA_REPO ?? DEFAULT_POLYSTRATA_REPO,
      polystrataRef: parsed.RUNNER_POLYSTRATA_REF ?? DEFAULT_POLYSTRATA_REF,
      dataDir: parsed.RUNNER_STRATA_DATA_DIR ?? pathImpl.join(stateRoot, 'polystrata-data'),
      expectedAccess: parsed.RUNNER_STRATA_ACCESS,
      ...(parsed.RUNNER_STRATA_PORT !== undefined ? { port: parsed.RUNNER_STRATA_PORT } : {}),
      autoStartDefault: parsed.RUNNER_STRATA_AUTO_START,
      idleStopMinutesDefault: parsed.RUNNER_STRATA_IDLE_STOP_MINUTES,
      startTimeoutMs: parsed.RUNNER_STRATA_START_TIMEOUT_MS,
      minFreeRamMb: parsed.RUNNER_STRATA_MIN_FREE_RAM_MB,
      ...(parsed.RUNNER_STRATA_EXPECTED_CONTEXT !== undefined
        ? { expectedContextTokens: parsed.RUNNER_STRATA_EXPECTED_CONTEXT }
        : {}),
      publicHosts: strataPublicHosts,
    },
    harnessManagement: {
      enabled: parsed.RUNNER_AUTO_MANAGE_HARNESSES,
      updateIntervalHours: parsed.RUNNER_HARNESS_UPDATE_INTERVAL_HOURS,
      startupDelayMs: parsed.RUNNER_HARNESS_UPDATE_STARTUP_DELAY_MS,
      syncTimeoutMs: parsed.RUNNER_HARNESS_SYNC_TIMEOUT_MS,
      versionPins: {
        ...(parsed.RUNNER_CLAUDE_VERSION ? { claude: parsed.RUNNER_CLAUDE_VERSION } : {}),
        ...(parsed.RUNNER_CODEX_VERSION ? { codex: parsed.RUNNER_CODEX_VERSION } : {}),
        ...(parsed.RUNNER_COPILOT_VERSION ? { copilot: parsed.RUNNER_COPILOT_VERSION } : {}),
        ...(parsed.RUNNER_AGY_VERSION ? { agy: parsed.RUNNER_AGY_VERSION } : {}),
      },
    },
    ...(parsed.RUNNER_TRIVY_VERSION ? { trivyVersion: parsed.RUNNER_TRIVY_VERSION } : {}),
  };
}

/**
 * Resolves whether the Windows system tray icon should start for this invocation.
 * `--no-tray` always disables; `--tray` forces enable on Windows even in dev mode.
 */
export function resolveTrayEnabled(
  config: Pick<RunnerConfig, 'trayEnabled'>,
  argv: readonly string[] = process.argv,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== 'win32') return false;
  if (argv.includes('--no-tray')) return false;
  if (argv.includes('--tray')) return true;
  return config.trayEnabled;
}
