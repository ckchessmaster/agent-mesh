import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  formatAuthVaultBundleKey,
  HarnessTypeSchema,
  validateNpxSkillArgs,
  type AuthVaultBundlePayload,
  type CompanionProbeSpec,
  type HarnessType,
  type ProviderHealthProbeTarget,
  type RunnerCapability,
  type RunnerFleetDefaults,
  type RunnerGpuInfo,
  type RunnerRole,
  type RunnerStrataStatus,
  type RunnerToServerMessage,
  type RunnerTurnEvent,
  type ServerClearMemoryMessage,
  type ServerSecurityScanRequestMessage,
  type ServerToRunnerMessage,
  type StrataInstallJobStatus,
  type TurnUsageSummary,
} from '@agentmesh/shared';
import type { RunnerConfig } from './config.js';
import { clearRunnerMemory } from './memory/ram-reclaim.js';
import { testMcpServerConnection } from './mcp/test-mcp-server.js';
import { listRepoFiles, readRepoFile } from './git/repo-reader.js';
import {
  Win32SessionMonitor,
  computeShouldKeepAwake,
} from './desktop/win32-session.js';
import { PlaywrightSessionManager } from './desktop/playwright-session-manager.js';
import {
  DirectCheckoutDirtyError,
  WorktreeBranchLockedError,
  GitWorktreeManager,
  deriveRepoSlug,
  sanitizeRepoSlug,
} from './git/worktree-manager.js';
import {
  applyAuthVaultBundle,
  extractCompanionAuthBundle,
  extractHarnessAuthBundle,
  quarantineCorruptAipSessionFiles,
  readAuthVaultHashes,
  readAuthVaultVersions,
  rehashAppliedVaultBundle,
  removeAuthVaultBundle,
  type ApplyAuthVaultBundleOptions,
} from './harnesses/auth-bundle.js';
import {
  HarnessTurnExecutor,
  HarnessManager,
  buildCliLoginLaunchSpec,
  buildCompanionLoginLaunchSpec,
  checkCliAuthStatus,
  checkCompanionsAuthStatus,
  discoverCliModels,
  installCompanion,
  isCompanionBinaryAvailable,
  memoryApiBaseUrlFromServerUrl,
  probeProviderQuotas,
  restoreExtraStateDirs,
  discoverRunnerSkills,
  syncCliAuthState,
  tightenAipCredentialDirs,
  type InstallHarnessOptions,
  type InstallHarnessResult,
} from './harnesses/index.js';
import { execInProcessGroup } from './process/kill-tree.js';
import {
  expandWindowsEnvVars,
  findExecutableInPath,
  isBinaryInAllowSet,
  stripWindowsExecutableExtension,
} from './process/path-resolver.js';
import {
  detectVisualCaptureAvailable,
  runVisualCapture,
} from './benchmark/visual-capture.js';
import { TerminalManager } from './process/terminal-manager.js';
import {
  buildNpxSkillEnv,
  createNpxStagingWorkspace,
  harvestSkillsFromStaging,
  NpxStagingRegistry,
  resolveNpxSpawnCommand,
  runNpxSkillInstall,
  syncSkillAssetsToStateRoot,
} from './skills/index.js';
import {
  detectHostGpus,
  StrataFleetManager,
  StrataLogTailer,
  StrataManager,
  StrataProxyHandler,
  StrataTelemetryCollector,
  type StrataControlOutcome,
} from './strata/index.js';
import {
  buildStagedBinaryPath,
  clearLastUpdateResult,
  downloadAndVerifyBinary,
  isStagedUpdateBinaryPath,
  isStandaloneRunnerBinary,
  readLastUpdateResult,
  spawnDetachedApplyHelper,
  waitForHelperSpawn,
} from './updater/self-updater.js';
import {
  ensureTrivyInstalled,
  probeTrivy,
  type TrivyProbeResult,
} from './security/trivy-installer.js';
import { runTrivySecurityScan } from './security/trivy-scanner.js';
import { RunnerWsClient, type RunnerWsClientLogger } from './ws/runner-client.js';

export type ServerDispatchTurnMessage = Extract<
  ServerToRunnerMessage,
  { type: 'dispatch_turn' }
>;
export type ServerCancelTurnMessage = Extract<
  ServerToRunnerMessage,
  { type: 'cancel_turn' }
>;
export type ServerRequestDiffMessage = Extract<
  ServerToRunnerMessage,
  { type: 'request_diff' }
>;
export type ServerRequestWorktreeCleanupMessage = Extract<
  ServerToRunnerMessage,
  { type: 'request_worktree_cleanup' }
>;
export type ServerRequestShipActionMessage = Extract<
  ServerToRunnerMessage,
  { type: 'request_ship_action' }
>;
export type ServerTerminalOpenMessage = Extract<
  ServerToRunnerMessage,
  { type: 'terminal_open' }
>;
export type ServerTerminalInputMessage = Extract<
  ServerToRunnerMessage,
  { type: 'terminal_input' }
>;
export type ServerTerminalCloseMessage = Extract<
  ServerToRunnerMessage,
  { type: 'terminal_close' }
>;
export type ServerCliAuthStatusRequestMessage = Extract<
  ServerToRunnerMessage,
  { type: 'cli_auth_status_request' }
>;
export type ServerDiscoverModelsRequestMessage = Extract<
  ServerToRunnerMessage,
  { type: 'discover_models_request' }
>;
export type ServerProviderQuotaRequestMessage = Extract<
  ServerToRunnerMessage,
  { type: 'provider_quota_request' }
>;
export type ServerListSkillsRequestMessage = Extract<
  ServerToRunnerMessage,
  { type: 'list_skills_request' }
>;
export type ServerTestMcpServerRequestMessage = Extract<
  ServerToRunnerMessage,
  { type: 'test_mcp_server_request' }
>;
export type ServerNpxSkillInstallRequestMessage = Extract<
  ServerToRunnerMessage,
  { type: 'npx_skill_install_request' }
>;
export type ServerNpxSkillHarvestRequestMessage = Extract<
  ServerToRunnerMessage,
  { type: 'npx_skill_harvest_request' }
>;
export type ServerSkillsSyncAssetsMessage = Extract<
  ServerToRunnerMessage,
  { type: 'skills_sync_assets' }
>;
export type ServerPrepareBranchMessage = Extract<
  ServerToRunnerMessage,
  { type: 'prepare_branch' }
>;
export type ServerSyncCompanionsMessage = Extract<
  ServerToRunnerMessage,
  { type: 'sync_companions' }
>;
export type ServerSyncProviderProbesMessage = Extract<
  ServerToRunnerMessage,
  { type: 'sync_provider_probes' }
>;
export type ServerInstallCompanionMessage = Extract<
  ServerToRunnerMessage,
  { type: 'install_companion' }
>;
export type ServerUpdateRunnerMessage = Extract<
  ServerToRunnerMessage,
  { type: 'update_runner' }
>;
export type ServerSyncRunnerStateMessage = Extract<
  ServerToRunnerMessage,
  { type: 'sync_runner_state' }
>;
export type ServerSyncHarnessesMessage = Extract<
  ServerToRunnerMessage,
  { type: 'sync_harnesses' }
>;
export type ServerStrataControlMessage = Extract<
  ServerToRunnerMessage,
  { type: 'strata_control' }
>;
export type ServerStrataConfigUpdateMessage = Extract<
  ServerToRunnerMessage,
  { type: 'strata_config_update' }
>;
export type ServerStrataCatalogRequestMessage = Extract<
  ServerToRunnerMessage,
  { type: 'strata_catalog_request' }
>;
export type ServerStrataLogsRequestMessage = Extract<
  ServerToRunnerMessage,
  { type: 'strata_logs_request' }
>;
export type ServerStrataInstallModelMessage = Extract<
  ServerToRunnerMessage,
  { type: 'strata_install_model' }
>;
export type ServerStrataRemoveModelMessage = Extract<
  ServerToRunnerMessage,
  { type: 'strata_remove_model' }
>;
export type ServerStrataCancelJobMessage = Extract<
  ServerToRunnerMessage,
  { type: 'strata_cancel_job' }
>;
export type ServerStrataPrepareModelExportMessage = Extract<
  ServerToRunnerMessage,
  { type: 'strata_prepare_model_export' }
>;
export type ServerStrataCloseModelExportMessage = Extract<
  ServerToRunnerMessage,
  { type: 'strata_close_model_export' }
>;
export type ServerStrataPullModelMessage = Extract<
  ServerToRunnerMessage,
  { type: 'strata_pull_model' }
>;

export interface TurnExecutionRequest extends ServerDispatchTurnMessage {
  /** Resolved worktree directory guaranteed to exist on disk when autoPrepareWorktree is enabled. */
  worktreePath: string;
  /** Active git branch checked out in the worktree. */
  branchName: string;
  /** Runner identifier executing this turn. */
  runnerId: string;
}

export interface TurnExecutionResult {
  status: 'completed' | 'failed' | 'cancelled';
  finalText?: string;
  externalSessionId?: string | null;
  usage?: TurnUsageSummary;
  error?: string | null;
  errorCode?: string | null;
  httpStatus?: number | null;
}

export type TurnEventCallback = (event: RunnerTurnEvent) => void;

/**
 * Pluggable turn execution contract consumed by `RunnerDaemon` and implemented by `v3-cli-harnesses`.
 */
export interface TurnExecutor {
  executeTurn(
    req: TurnExecutionRequest,
    onEvent: TurnEventCallback,
    signal: AbortSignal,
  ): Promise<TurnExecutionResult>;
}

export interface ShipActionOutcome {
  exitCode: number;
  stdout: string;
  stderr: string;
  error?: string | null;
}

export type ShipActionHandler = (
  req: ServerRequestShipActionMessage,
  worktreeManager: GitWorktreeManager,
  signal: AbortSignal,
) => Promise<ShipActionOutcome>;

export type CapabilityDetector = () => Promise<RunnerCapability[]>;

export interface RunnerDaemonOptions {
  config: RunnerConfig;
  turnExecutor?: TurnExecutor;
  worktreeManager?: GitWorktreeManager;
  terminalManager?: TerminalManager;
  shipActionHandler?: ShipActionHandler;
  detectCapabilities?: CapabilityDetector;
  checkCliAuthStatusImpl?: typeof checkCliAuthStatus;
  checkCompanionsAuthStatusImpl?: typeof checkCompanionsAuthStatus;
  installCompanionImpl?: typeof installCompanion;
  isCompanionBinaryAvailableImpl?: typeof isCompanionBinaryAvailable;
  restoreExtraStateDirsImpl?: typeof restoreExtraStateDirs;
  discoverCliModelsImpl?: typeof discoverCliModels;
  probeProviderQuotasImpl?: typeof probeProviderQuotas;
  buildCliLoginLaunchSpecImpl?: typeof buildCliLoginLaunchSpec;
  buildCompanionLoginLaunchSpecImpl?: typeof buildCompanionLoginLaunchSpec;
  syncCliAuthStateImpl?: typeof syncCliAuthState;
  /** Override native mirror options passed to `applyAuthVaultBundle` (defaults to host env). */
  authVaultMirrorOptions?: ApplyAuthVaultBundleOptions;
  discoverRunnerSkillsImpl?: typeof discoverRunnerSkills;
  /** Automatically ensure bare mirror + session worktree before running a turn (default true). */
  autoPrepareWorktree?: boolean;
  /** Restrict terminal cwds to `config.workspacesRoot` (default true). */
  enforceTerminalWorkspaceRoot?: boolean;
  /** Override WS client reconnect timings (useful in tests). */
  wsReconnectOptions?: {
    initialReconnectDelayMs?: number;
    maxReconnectDelayMs?: number;
    reconnectFactor?: number;
    reconnectJitterRatio?: number;
  };
  runnerVersion?: string;
  sessionMonitor?: Win32SessionMonitor;
  selfUpdateSupported?: boolean;
  execPath?: string;
  downloadAndVerifyBinaryImpl?: typeof downloadAndVerifyBinary;
  spawnDetachedApplyHelperImpl?: typeof spawnDetachedApplyHelper;
  waitForHelperSpawnImpl?: typeof waitForHelperSpawn;
  onReleaseInstanceLock?: () => void;
  exitProcessImpl?: (code: number) => void;
  onConnected?: () => void;
  onDisconnected?: (code: number, reason: string) => void;
  onStateChange?: () => void;
  onSyncProviderProbes?: (
    targets: ProviderHealthProbeTarget[],
    options?: { forceProbe?: boolean },
  ) => void;
  strataManager?: StrataManager;
  strataFleetManager?: StrataFleetManager;
  detectGpusImpl?: () => Promise<RunnerGpuInfo[]>;
  getDiskFreeMbImpl?: (targetPath: string) => Promise<number | undefined>;
  onStrataActionCompleted?: (outcome: StrataControlOutcome) => void;
  onStrataStatusChange?: (status: RunnerStrataStatus) => void;
  harnessManager?: HarnessManager;
  installHarnessImpl?: (opts: InstallHarnessOptions) => Promise<InstallHarnessResult>;
  autoManageHarnesses?: boolean;
  /**
   * Shared persistent Playwright browser pool. When omitted, the daemon builds
   * one from `config` (stateRoot / headless / idle timeout).
   */
  playwrightSessionManager?: PlaywrightSessionManager;
  logger?: RunnerWsClientLogger;
}

export interface RunnerDaemonStatus {
  runnerId: string;
  role: RunnerRole;
  labels: string[];
  connected: boolean;
  maxConcurrentTurns: number;
  activeTurnIds: string[];
  activeTerminals: number;
  activeWorktrees: number;
  diskFreeMb?: number;
}

interface ActiveTurnRecord {
  turnId: string;
  sessionId: string;
  requestId: string;
  controller: AbortController;
  startedAt: number;
  supersededOrTimedOut: boolean;
  donePromise: Promise<void>;
  resolveDone: () => void;
}

const HARNESS_BINARIES: Record<HarnessType, string> = {
  agy: 'agy',
  copilot: 'copilot',
  claude: 'claude',
  codex: 'codex',
};

declare const __AGENTMESH_RUNNER_VERSION__: string | undefined;

const DEFAULT_RUNNER_VERSION = '3.0.0';

function resolveDefaultRunnerVersion(): string {
  const envVer = process.env.RUNNER_VERSION?.trim();
  if (envVer) return envVer;
  if (typeof __AGENTMESH_RUNNER_VERSION__ === 'string' && __AGENTMESH_RUNNER_VERSION__.trim()) {
    return __AGENTMESH_RUNNER_VERSION__.trim();
  }
  return DEFAULT_RUNNER_VERSION;
}

/** Capability refresh cadence: CLIs installed after runner startup are picked up within this window. */
const RUNNER_CAPABILITY_TTL_MS = 60_000;

export { expandWindowsEnvVars, findExecutableInPath };

/**
 * Probes PATH for installed CLI binaries (`agy`, `copilot`, `claude`, `codex`)
 * and captures their version string when available.
 */
export async function detectRunnerCapabilities(): Promise<RunnerCapability[]> {
  return Promise.all(
    HarnessTypeSchema.options.map(async (harness): Promise<RunnerCapability> => {
      const binaryName = HARNESS_BINARIES[harness];
      const binaryPath = await findExecutableInPath(binaryName);
      if (!binaryPath) {
        return {
          harness,
          available: false,
          binaryPath: null,
          version: null,
        };
      }

      try {
        const res = await execInProcessGroup(binaryPath, ['--version'], {
          timeoutMs: 2_500,
          graceMs: 500,
        });
        const firstLine = (res.stdout || res.stderr)
          .split(/\r?\n/)
          .map((l) => l.trim())
          .find((l) => l.length > 0);
        return {
          harness,
          available: true,
          binaryPath,
          version: firstLine ?? null,
        };
      } catch (err) {
        return {
          harness,
          available: true,
          binaryPath,
          version: null,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }),
  );
}

/**
 * Default placeholder TurnExecutor used when no CLI harness executor has been injected yet.
 */
export class UnconfiguredTurnExecutor implements TurnExecutor {
  async executeTurn(req: TurnExecutionRequest): Promise<TurnExecutionResult> {
    return {
      status: 'failed',
      error: `No TurnExecutor registered for harness "${req.harness}"`,
      errorCode: 'TURN_EXECUTOR_UNCONFIGURED',
    };
  }
}

async function defaultShipActionHandler(
  req: ServerRequestShipActionMessage,
  worktreeManager: GitWorktreeManager,
): Promise<ShipActionOutcome> {
  if (req.action === 'push') {
    const commitMsg = req.prTitle?.trim() || `AgentMesh ship push (${req.branchName})`;
    const res = await worktreeManager.commitAndPush(
      req.worktreePath,
      req.branchName,
      commitMsg,
      req.githubPat,
    );
    return {
      exitCode: 0,
      stdout: JSON.stringify(res),
      stderr: '',
    };
  }

  return {
    exitCode: 1,
    stdout: '',
    stderr: `Ship action "${req.action}" requires a registered shipActionHandler`,
    error: `Unsupported ship action "${req.action}"`,
  };
}

async function getDiskFreeMb(targetPath: string): Promise<number | undefined> {
  const candidates = [targetPath, path.dirname(targetPath), process.cwd()];
  for (const candidate of candidates) {
    try {
      const stats = await fs.statfs(candidate);
      const freeBytes = Number(stats.bavail) * Number(stats.bsize);
      if (Number.isFinite(freeBytes) && freeBytes >= 0) {
        return Math.floor(freeBytes / (1024 * 1024));
      }
    } catch {
      // Try next fallback directory
    }
  }
  return undefined;
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

/** Directory-name sanitization matching the repo-less scratch dir layout. */
function sanitizeScratchSessionId(sessionId: string): string {
  return sessionId.replace(/[^a-zA-Z0-9._-]+/g, '_');
}

/**
 * Main warm pooled runner daemon coordinating WebSocket RPCs, concurrency limits,
 * active-turn cancellation, git worktrees, and scoped terminal sessions.
 */
export class RunnerDaemon {
  readonly config: RunnerConfig;
  readonly worktreeManager: GitWorktreeManager;
  readonly terminalManager: TerminalManager;
  readonly wsClient: RunnerWsClient;

  private readonly turnExecutor: TurnExecutor;
  private readonly shipActionHandler: ShipActionHandler;
  private readonly detectCapabilities: CapabilityDetector;
  private readonly checkCliAuthStatusImpl: typeof checkCliAuthStatus;
  private readonly checkCompanionsAuthStatusImpl: typeof checkCompanionsAuthStatus;
  private readonly installCompanionImpl: typeof installCompanion;
  private readonly isCompanionBinaryAvailableImpl: typeof isCompanionBinaryAvailable;
  private readonly restoreExtraStateDirsImpl: typeof restoreExtraStateDirs;
  private readonly discoverCliModelsImpl: typeof discoverCliModels;
  private readonly probeProviderQuotasImpl: typeof probeProviderQuotas;
  private readonly buildCliLoginLaunchSpecImpl: typeof buildCliLoginLaunchSpec;
  private readonly buildCompanionLoginLaunchSpecImpl: typeof buildCompanionLoginLaunchSpec;
  private readonly syncCliAuthStateImpl: typeof syncCliAuthState;
  private readonly discoverRunnerSkillsImpl: typeof discoverRunnerSkills;
  private readonly npxStagingRegistry = new NpxStagingRegistry();
  private readonly terminalNpxStagingIds = new Map<string, string>();
  private cachedNpxAvailable: boolean | undefined;
  private npxAvailableCheckedAt = 0;
  private cachedTrivyProbe: TrivyProbeResult | undefined;
  private trivyCheckedAt = 0;
  private trivyEnsurePromise: Promise<TrivyProbeResult> | null = null;
  private readonly autoPrepareWorktree: boolean;
  private readonly runnerVersion: string;
  private readonly sessionMonitor: Win32SessionMonitor;
  private readonly selfUpdateSupported: boolean;
  private readonly execPath: string;
  private readonly downloadAndVerifyBinaryImpl: typeof downloadAndVerifyBinary;
  private readonly spawnDetachedApplyHelperImpl: typeof spawnDetachedApplyHelper;
  private readonly waitForHelperSpawnImpl: typeof waitForHelperSpawn;
  private readonly onReleaseInstanceLock?: () => void;
  private readonly exitProcessImpl: (code: number) => void;
  private readonly onSyncProviderProbes?: (
    targets: ProviderHealthProbeTarget[],
    options?: { forceProbe?: boolean },
  ) => void;
  /** Runner-managed persistent Playwright browser pool (per-session Chromium). */
  readonly playwrightSessionManager: PlaywrightSessionManager;
  readonly strataManager: StrataManager;
  readonly strataFleetManager: StrataFleetManager;
  readonly strataProxyHandler: StrataProxyHandler;
  readonly strataTelemetryCollector: StrataTelemetryCollector;
  readonly strataLogTailer: StrataLogTailer;
  private readonly detectGpusImpl: () => Promise<RunnerGpuInfo[]>;
  private readonly getDiskFreeMbImpl: (targetPath: string) => Promise<number | undefined>;
  private readonly logger?: RunnerWsClientLogger;
  private readonly onStateChange?: () => void;
  private readonly onStrataActionCompleted?: (outcome: StrataControlOutcome) => void;
  private readonly onStrataStatusChange?: (status: RunnerStrataStatus) => void;
  private readonly activeTurns = new Map<string, ActiveTurnRecord>();
  private readonly activeTurnPromises = new Set<Promise<void>>();
  private readonly activeComputerUseTurnIds = new Set<string>();
  /**
   * Bounded TTL memory of turn ids the server cancelled, so a `cancel_turn`
   * that arrives before its `dispatch_turn` still short-circuits the turn
   * instead of spawning a CLI process for an already-cancelled turn.
   */
  private readonly recentlyCancelledTurns = new Map<string, number>();
  private readonly recentlyCancelledRequestIds = new Map<string, number>();
  private readonly activeShipControllers = new Map<string, AbortController>();
  private readonly installingCompanions = new Set<string>();
  private readonly executionLocks = new Map<string, Promise<void>>();
  /** Per-companion guard so concurrent probes cannot race the same rehash/emit. */
  private readonly companionRefreshInFlight = new Set<string>();
  /** Per-bundle lock serializing `handleAuthVaultSync` with `refreshAppliedCompanionBundles`. */
  private readonly authScopeLocks = new Map<string, Promise<void>>();
  /** Companion bundle keys for which this runner is the elected periodic refresh authority. */
  private authoritativeVaultKeys: Set<string> | null = null;
  /** Per-bundle last apply/mirror error surfaced in `runner_hello` and `auth_vault_sync_ack`. */
  private readonly lastAuthSyncErrors = new Map<string, string>();
  /** Resolvers notified when the initial post-connect `auth_vault_sync` finishes. */
  private initialAuthSyncWaiters: Array<() => void> = [];
  private readonly authVaultMirrorOptions?: ApplyAuthVaultBundleOptions;
  private syncedCompanions: CompanionProbeSpec[] = [];
  private cachedCapabilities: RunnerCapability[] | null = null;
  private capabilitiesCachedAt = 0;
  private effectiveAgentExecution: boolean;
  private effectiveLabels: string[];
  readonly harnessManager: HarnessManager;
  private drainingForUpdate = false;
  private updateInProgress = false;
  private worktreeGcTimer: ReturnType<typeof setInterval> | null = null;
  private gcInFlight: Promise<void> | null = null;
  /** Fleet-default keys applied from server pushes (revert bookkeeping). */
  private readonly appliedFleetKeys = new Set<keyof RunnerFleetDefaults>();
  /**
   * Constructor-effective fleet-tunable values (revert target). Unlike the
   * wire payload (`RunnerFleetDefaults`, all fields optional), the snapshot
   * always carries a concrete value for every non-git-author key.
   */
  private readonly bootFleetDefaults: Required<
    Omit<RunnerFleetDefaults, 'gitAuthorName' | 'gitAuthorEmail'>
  > &
    Pick<RunnerFleetDefaults, 'gitAuthorName' | 'gitAuthorEmail'>;

  constructor(options: RunnerDaemonOptions) {
    this.config = options.config;
    this.worktreeManager =
      options.worktreeManager ??
      new GitWorktreeManager({
        workspacesRoot: this.config.workspacesRoot,
        ...(this.config.gitAuthorName
          ? { defaultAuthorName: this.config.gitAuthorName }
          : {}),
        ...(this.config.gitAuthorEmail
          ? { defaultAuthorEmail: this.config.gitAuthorEmail }
          : {}),
      });
    this.terminalManager =
      options.terminalManager ??
      new TerminalManager({
        allowedRoot:
          options.enforceTerminalWorkspaceRoot === false
            ? undefined
            : this.config.workspacesRoot,
      });
    this.playwrightSessionManager =
      options.playwrightSessionManager ??
      new PlaywrightSessionManager({
        stateRoot: this.config.stateRoot,
        headless: this.config.playwrightHeadless,
        playwrightMcpCommand: this.config.playwrightMcpCommand,
        idleTimeoutMs: this.config.playwrightIdleTimeoutMs,
        logger: options.logger,
      });
    // Snapshot constructor-effective fleet-tunable values before any server
    // push mutates them; fleet-default reconciliation reverts to these when a
    // key leaves the centrally managed set.
    this.bootFleetDefaults = {
      worktreeTtlHours: this.config.worktreeTtlHours,
      worktreeGcIntervalMs: this.config.worktreeGcIntervalMs,
      heartbeatIntervalMs: this.config.heartbeatIntervalMs,
      ...(this.config.gitAuthorName !== undefined
        ? { gitAuthorName: this.config.gitAuthorName }
        : {}),
      ...(this.config.gitAuthorEmail !== undefined
        ? { gitAuthorEmail: this.config.gitAuthorEmail }
        : {}),
      autoManageHarnesses: this.config.harnessManagement?.enabled ?? true,
      harnessUpdateIntervalHours:
        this.config.harnessManagement?.updateIntervalHours ?? 24,
      // Effective boot value regardless of whether config carried it (the
      // session manager falls back to its own default otherwise).
      playwrightIdleTimeoutMs: this.playwrightSessionManager.idleTimeout,
    };
    this.turnExecutor =
      options.turnExecutor ??
      new HarnessTurnExecutor({
        stateRoot: this.config.stateRoot,
        allowedWrapperBinaries: this.config.allowedWrapperBinaries,
        getAllowedWrapperBinaries: () => this.getEffectiveAllowedWrapperBinaries(),
        getBinaryOverride: (harness) => this.getHarnessBinaryPath(harness) ?? undefined,
        resolveCompanionVaultKeys: (binary) => this.resolveCompanionVaultKeys(binary),
        playwrightSessionManager: this.playwrightSessionManager,
      });
    this.shipActionHandler = options.shipActionHandler ?? defaultShipActionHandler;
    this.detectCapabilities = options.detectCapabilities ?? detectRunnerCapabilities;
    this.checkCliAuthStatusImpl = options.checkCliAuthStatusImpl ?? checkCliAuthStatus;
    this.checkCompanionsAuthStatusImpl =
      options.checkCompanionsAuthStatusImpl ?? checkCompanionsAuthStatus;
    this.installCompanionImpl = options.installCompanionImpl ?? installCompanion;
    this.isCompanionBinaryAvailableImpl =
      options.isCompanionBinaryAvailableImpl ?? isCompanionBinaryAvailable;
    this.restoreExtraStateDirsImpl =
      options.restoreExtraStateDirsImpl ?? restoreExtraStateDirs;
    this.discoverCliModelsImpl = options.discoverCliModelsImpl ?? discoverCliModels;
    this.probeProviderQuotasImpl = options.probeProviderQuotasImpl ?? probeProviderQuotas;
    this.buildCliLoginLaunchSpecImpl =
      options.buildCliLoginLaunchSpecImpl ?? buildCliLoginLaunchSpec;
    this.buildCompanionLoginLaunchSpecImpl =
      options.buildCompanionLoginLaunchSpecImpl ?? buildCompanionLoginLaunchSpec;
    this.syncCliAuthStateImpl = options.syncCliAuthStateImpl ?? syncCliAuthState;
    this.authVaultMirrorOptions = options.authVaultMirrorOptions;
    this.discoverRunnerSkillsImpl =
      options.discoverRunnerSkillsImpl ?? discoverRunnerSkills;
    this.autoPrepareWorktree = options.autoPrepareWorktree ?? true;
    this.runnerVersion = options.runnerVersion ?? resolveDefaultRunnerVersion();
    this.sessionMonitor = options.sessionMonitor ?? new Win32SessionMonitor();
    this.selfUpdateSupported = options.selfUpdateSupported ?? isStandaloneRunnerBinary();
    this.execPath = options.execPath ?? process.execPath;
    this.downloadAndVerifyBinaryImpl =
      options.downloadAndVerifyBinaryImpl ?? downloadAndVerifyBinary;
    this.spawnDetachedApplyHelperImpl =
      options.spawnDetachedApplyHelperImpl ?? spawnDetachedApplyHelper;
    this.waitForHelperSpawnImpl =
      options.waitForHelperSpawnImpl ?? waitForHelperSpawn;
    this.onReleaseInstanceLock = options.onReleaseInstanceLock;
    this.exitProcessImpl = options.exitProcessImpl ?? ((code: number) => process.exit(code));
    this.effectiveAgentExecution = this.config.agentExecution;
    this.effectiveLabels = [...this.config.labels];
    this.onSyncProviderProbes = options.onSyncProviderProbes;
    this.onStateChange = options.onStateChange;
    this.onStrataActionCompleted = options.onStrataActionCompleted;
    this.onStrataStatusChange = options.onStrataStatusChange;
    this.detectGpusImpl = options.detectGpusImpl ?? (() => detectHostGpus());
    this.getDiskFreeMbImpl = options.getDiskFreeMbImpl ?? getDiskFreeMb;
    this.logger = options.logger;
    const emitJobProgress = (instanceId: string, job: StrataInstallJobStatus) => {
      this.wsClient.send({
        type: 'strata_job_progress',
        runnerId: this.config.runnerId,
        instanceId,
        job,
        timestamp: new Date().toISOString(),
      });
    };
    this.strataManager =
      options.strataManager ??
      new StrataManager({
        config: this.config,
        detectGpusImpl: this.detectGpusImpl,
        onJobProgress: emitJobProgress,
        logger: options.logger,
      });
    this.strataFleetManager =
      options.strataFleetManager ??
      new StrataFleetManager({
        config: this.config,
        primaryManager: this.strataManager,
        onJobProgress: emitJobProgress,
        logger: options.logger,
      });
    // Pre-start auto-reclaim must never trim another running Strata instance.
    this.strataManager.setProtectedPidsProvider?.(() =>
      this.strataFleetManager.getProtectedPids(),
    );
    this.strataProxyHandler = new StrataProxyHandler({
      fleet: this.strataFleetManager,
      runnerId: this.config.runnerId,
      send: (message) => this.wsClient.send(message as never),
      logger: options.logger,
    });
    this.strataTelemetryCollector = new StrataTelemetryCollector({
      runnerId: this.config.runnerId,
      send: (message) => this.wsClient.send(message as never),
      resolveEndpoint: async (instanceId) =>
        this.strataFleetManager.resolveLocalEndpoint(instanceId).catch(() => null),
      execImpl: (command, args, opts) =>
        execInProcessGroup(command, args, { timeoutMs: opts?.timeoutMs ?? 3_000, graceMs: 1_000 }),
      logger: options.logger,
    });
    this.strataLogTailer = new StrataLogTailer({
      runnerId: this.config.runnerId,
      getTargets: () => this.strataFleetManager.getLogTargets(),
      send: (message) => this.wsClient.send(message as never),
    });

    const autoManageEnabled =
      options.autoManageHarnesses ??
      ((this.config.harnessManagement?.enabled ?? true) && !process.env.VITEST);

    this.harnessManager =
      options.harnessManager ??
      new HarnessManager({
        stateRoot: this.config.stateRoot,
        enabled: autoManageEnabled,
        updateIntervalHours: this.config.harnessManagement?.updateIntervalHours ?? 24,
        startupDelayMs: this.config.harnessManagement?.startupDelayMs ?? 5_000,
        syncTimeoutMs: this.config.harnessManagement?.syncTimeoutMs ?? 300_000,
        versionPins: this.config.harnessManagement?.versionPins ?? {},
        agentExecution: this.effectiveAgentExecution,
        labels: this.effectiveLabels,
        allowDbCompanions: this.config.allowDbCompanions,
        getActiveTurnCount: () => this.activeTurns.size,
        getCapabilities: () => this.cachedCapabilities,
        refreshCapabilities: (force) => this.refreshCapabilities(force),
        getSyncedCompanions: () => this.syncedCompanions,
        isCompanionPermitted: (binary) => this.isBinaryPermittedForCompanion(binary),
        installHarnessImpl: options.installHarnessImpl,
        installCompanionImpl: this.installCompanionImpl,
        isCompanionBinaryAvailableImpl: this.isCompanionBinaryAvailableImpl,
        syncCliAuthStateImpl: this.syncCliAuthStateImpl,
        acquireCompanionLock: (companionId) => {
          if (this.installingCompanions.has(companionId)) return false;
          this.installingCompanions.add(companionId);
          return true;
        },
        releaseCompanionLock: (companionId) => {
          this.installingCompanions.delete(companionId);
        },
        onStatusChange: (status, capabilities, requestId) => {
          if (!this.wsClient.isConnected) return;
          this.wsClient.send({
            type: 'harness_sync_status',
            runnerId: this.config.runnerId,
            ...(requestId ? { requestId } : {}),
            status,
            ...(capabilities ? { capabilities } : {}),
            timestamp: new Date().toISOString(),
          });
        },
        logger: options.logger,
      });

    this.wsClient = new RunnerWsClient({
      serverWsUrl: this.config.serverWsUrl,
      sharedSecret: this.config.runnerToken ?? this.config.runnerSharedSecret,
      runnerId: this.config.runnerId,
      heartbeatIntervalMs: this.config.heartbeatIntervalMs,
      buildHello: () => this.buildHelloMessage(),
      buildHeartbeat: () => this.buildHeartbeatMessage(),
      onMessage: (message) => this.handleServerMessage(message),
      onConnected: () => {
        void this.harnessManager.resetReachabilityBackoff().catch(() => undefined);
        this.harnessManager.scheduleStartupSync();
        this.strataLogTailer.start();
        options.onConnected?.();
      },
      onDisconnected: (code, reason) => {
        // Clear cached authority keys so the next reconnect waits for a fresh
        // post-hello `auth_vault_sync` instead of probing immediately with stale state.
        this.authoritativeVaultKeys = null;
        this.strataLogTailer.stop();
        options.onDisconnected?.(code, reason);
      },
      logger: options.logger,
      ...options.wsReconnectOptions,
    });
  }

  get activeTurnCount(): number {
    return this.activeTurns.size;
  }

  getActiveTurnIds(): string[] {
    return Array.from(this.activeTurns.keys());
  }

  /**
   * Computes the effective allowlist of wrapper/companion binaries:
   * - If `ALLOWED_WRAPPER_BINARIES` is explicitly configured in env/Helm, it acts as a hard cap.
   * - Otherwise, combines static config binaries (e.g. legacy Helm companion) with synced DB companions
   *   when `allowDbCompanions` is enabled.
   */
  getEffectiveAllowedWrapperBinaries(): string[] {
    const base = new Set<string>(
      this.config.allowedWrapperBinaries.filter((b) => b.trim().length > 0 && b.trim() !== '*'),
    );
    if (!this.config.allowDbCompanions) {
      return Array.from(base);
    }
    if (this.config.hasExplicitWrapperAllowlist) {
      return Array.from(base);
    }
    for (const c of this.syncedCompanions) {
      const bin = c.binary.trim();
      if (bin && bin !== '*') {
        base.add(bin);
      }
      const loginBin = c.loginCommand?.[0]?.trim();
      if (loginBin && loginBin !== '*') {
        base.add(loginBin);
      }
      const checkBin = c.authCheckCommand?.[0]?.trim();
      if (checkBin && checkBin !== '*') {
        base.add(checkBin);
      }
      const modelsBin = c.modelsCommand?.[0]?.trim();
      if (modelsBin && modelsBin !== '*') {
        base.add(modelsBin);
      }
      const healthBin = c.healthCheckCommand?.[0]?.trim();
      if (healthBin && healthBin !== '*') {
        base.add(healthBin);
      }
    }
    return Array.from(base);
  }

  private getExtraStateDirs(additional?: readonly string[]): string[] {
    const dirs = new Set<string>();
    for (const c of this.syncedCompanions) {
      for (const dir of c.stateDirs ?? []) {
        if (dir.trim()) dirs.add(dir.trim());
      }
    }
    for (const dir of additional ?? []) {
      if (dir.trim()) dirs.add(dir.trim());
    }
    return Array.from(dirs);
  }

  private getEffectiveCompanionStateDirs(
    stateDirs?: readonly string[],
    binary?: string,
  ): string[] {
    const dirs = new Set<string>();
    for (const dir of stateDirs ?? []) {
      const trimmed = dir.trim();
      if (trimmed) dirs.add(trimmed);
    }
    const normalizedBinary = binary
      ? stripWindowsExecutableExtension(path.basename(binary.trim())).toLowerCase()
      : '';
    if (normalizedBinary === 'aip') {
      dirs.add('.aip');
    }
    return Array.from(dirs);
  }

  resolveCompanionVaultKeys(binaryOrName: string): string[] {
    const raw = binaryOrName.trim();
    if (!raw) return [];
    const baseName = stripWindowsExecutableExtension(path.basename(raw));
    const normalized = baseName.toLowerCase();
    const rawLower = raw.toLowerCase();

    const matchedIds: string[] = [];
    const matchedNames: string[] = [];
    const matchedBinaries: string[] = [];

    for (const c of this.syncedCompanions) {
      const candidates = [
        c.id,
        c.binary,
        c.name,
        c.loginCommand?.[0],
        c.authCheckCommand?.[0],
        c.modelsCommand?.[0],
        c.healthCheckCommand?.[0],
      ];
      const matches = candidates.some((cand) => {
        const trimmed = cand?.trim();
        if (!trimmed) return false;
        if (trimmed.toLowerCase() === rawLower) return true;
        const candNorm = stripWindowsExecutableExtension(path.basename(trimmed)).toLowerCase();
        return candNorm === normalized;
      });
      if (!matches) continue;
      if (c.id?.trim()) matchedIds.push(c.id.trim());
      if (c.name?.trim()) matchedNames.push(c.name.trim());
      if (c.binary?.trim()) {
        matchedBinaries.push(stripWindowsExecutableExtension(path.basename(c.binary.trim())));
      }
    }

    const keys = new Set<string>([
      ...matchedIds,
      ...matchedNames,
      ...matchedBinaries,
      baseName,
    ]);
    return Array.from(keys).filter(Boolean);
  }

  private getAuthVaultMirrorOptions(): ApplyAuthVaultBundleOptions {
    if (this.authVaultMirrorOptions) {
      return this.authVaultMirrorOptions;
    }
    return {
      platform: process.platform,
      appDataDir: process.env.APPDATA,
      xdgConfigHome: process.env.XDG_CONFIG_HOME,
      homeDir: os.homedir(),
    };
  }

  private async withAuthScopeLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.authScopeLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.authScopeLocks.set(key, next);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.authScopeLocks.get(key) === next) {
        this.authScopeLocks.delete(key);
      }
    }
  }

  /**
   * Returns whether this runner should run proactive periodic command health
   * probes (e.g. `aip status`) for `binaryOrName`. When the server has elected
   * refresh authorities (`authoritativeVaultKeys !== null`), only the elected
   * authority probes proactively so peers don't race rotating refresh tokens.
   */
  shouldProbeCompanionCommand(binaryOrName: string): boolean {
    if (!this.config.authSyncEnabled) return true;
    if (this.authoritativeVaultKeys === null) return true;
    const keys = this.resolveCompanionVaultKeys(binaryOrName);
    const matchingCompanions = this.syncedCompanions.filter((c) => {
      const cands = [c.id, c.name, c.binary].map((v) => v?.trim().toLowerCase());
      return keys.some((k) => cands.includes(k.trim().toLowerCase()));
    });
    if (matchingCompanions.length === 0) return true;
    return matchingCompanions.some((c) =>
      this.authoritativeVaultKeys!.has(formatAuthVaultBundleKey('companion', c.id, '')),
    );
  }

  /**
   * Waits briefly for the initial post-connect `auth_vault_sync` so waking
   * runners don't run a proactive probe with a stale token before sync arrives.
   */
  async waitForInitialAuthSync(timeoutMs = 5_000): Promise<void> {
    if (!this.config.authSyncEnabled || this.authoritativeVaultKeys !== null) {
      return;
    }
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        this.initialAuthSyncWaiters = this.initialAuthSyncWaiters.filter((w) => w !== done);
        resolve();
      }, timeoutMs);
      timer.unref?.();
      this.initialAuthSyncWaiters.push(done);
    });
  }

  private resolveInitialAuthSyncWaiters(): void {
    if (this.initialAuthSyncWaiters.length === 0) return;
    const waiters = this.initialAuthSyncWaiters.splice(0);
    for (const waiter of waiters) {
      waiter();
    }
  }

  /**
   * Re-hashes applied companion vault bundles (e.g. `aip`) after any invocation
   * that may rotate OAuth credentials in-place (`aip status` probes, `aip
   * models`, quota probes, turns wrapped via a companion). When a bundle's
   * content hash changed, emits `auth_vault_update` (`reason: 'refresh'`) with
   * `baseVersion` so the control plane enforces optimistic CAS before fanning out.
   */
  async refreshAppliedCompanionBundles(companionKeys?: readonly string[]): Promise<void> {
    if (!this.config.authSyncEnabled) return;
    const wanted = (companionKeys ?? [])
      .map((k) => k.trim().toLowerCase())
      .filter(Boolean);
    const companions =
      wanted.length > 0
        ? this.syncedCompanions.filter((c) => {
            const candidates = [c.id, c.name, c.binary].map((v) => v?.trim().toLowerCase());
            return candidates.some((v) => v && wanted.includes(v));
          })
        : this.syncedCompanions;

    for (const companion of companions) {
      const scopeKey = companion.id?.trim();
      if (!scopeKey) continue;
      const bundleKey = formatAuthVaultBundleKey('companion', scopeKey, '');
      if (this.companionRefreshInFlight.has(scopeKey)) continue;
      this.companionRefreshInFlight.add(scopeKey);
      try {
        await this.withAuthScopeLock(bundleKey, async () => {
          const stateDirs = this.getEffectiveCompanionStateDirs(
            companion.stateDirs,
            companion.binary,
          );
          const refreshed = await rehashAppliedVaultBundle(
            this.config.stateRoot,
            'companion',
            scopeKey,
            '',
            stateDirs,
            {
              ...this.getAuthVaultMirrorOptions(),
              companionBinary: companion.binary,
            },
          ).catch(() => null);
          if (!refreshed) return;
          this.logger?.info?.(
            `[runner] Companion auth bundle refreshed (${scopeKey}, binary=${companion.binary || 'unknown'}, baseVersion=${refreshed.baseVersion ?? 'none'}); emitting auth_vault_update reason=refresh`,
          );
          this.wsClient.send({
            type: 'auth_vault_update',
            runnerId: this.config.runnerId,
            reason: 'refresh',
            bundles: [refreshed],
            nonPortable: [],
            timestamp: new Date().toISOString(),
          });
        });
      } finally {
        this.companionRefreshInFlight.delete(scopeKey);
      }
    }
  }

  private isBinaryPermittedForCompanion(binary: string): boolean {
    if (!this.config.allowDbCompanions) return false;
    if (!this.config.hasExplicitWrapperAllowlist) return true;
    const allowed = new Set(this.config.allowedWrapperBinaries);
    return isBinaryInAllowSet(binary, allowed);
  }

  async getStatus(): Promise<RunnerDaemonStatus> {
    const [worktrees, diskFreeMb] = await Promise.all([
      this.worktreeManager.listSessionWorktrees(),
      this.getDiskFreeMbImpl(this.config.workspacesRoot),
    ]);
    return {
      runnerId: this.config.runnerId,
      role: this.config.role,
      labels: this.config.labels,
      connected: this.wsClient.isConnected,
      maxConcurrentTurns: this.config.maxConcurrentTurns,
      activeTurnIds: this.getActiveTurnIds(),
      activeTerminals: this.terminalManager.activeCount,
      activeWorktrees: worktrees.length,
      diskFreeMb,
    };
  }

  private async reconcileKeepAwake(): Promise<void> {
    const enabled = computeShouldKeepAwake({
      policy: this.config.keepAwakePolicy,
      computerUseActive: this.activeComputerUseTurnIds.size > 0,
    });
    await this.sessionMonitor.setKeepAwake(enabled).catch(() => {});
  }

  start(): void {
    this.wsClient.start();
    this.harnessManager.start();
    void this.reconcileKeepAwake();
    void this.runAutoWorktreeGc('startup');
    if (this.config.worktreeGcIntervalMs > 0 && !this.worktreeGcTimer) {
      this.worktreeGcTimer = setInterval(() => {
        void this.runAutoWorktreeGc('periodic');
      }, this.config.worktreeGcIntervalMs);
      this.worktreeGcTimer.unref?.();
    }
  }

  async stop(opts?: { fastForUpdate?: boolean }): Promise<void> {
    const fast = opts?.fastForUpdate === true;
    if (this.worktreeGcTimer) {
      clearInterval(this.worktreeGcTimer);
      this.worktreeGcTimer = null;
    }

    const doStop = async () => {
      if (!fast && this.gcInFlight) {
        await this.gcInFlight.catch(() => undefined);
      }
      await this.harnessManager.stop(fast ? { skipActiveRunWait: true } : undefined);
      for (const record of this.activeTurns.values()) {
        record.controller.abort('Runner shutting down');
      }
      for (const controller of this.activeShipControllers.values()) {
        controller.abort('Runner shutting down');
      }
      if (this.activeTurnPromises.size > 0) {
        await Promise.allSettled(Array.from(this.activeTurnPromises));
      }
      await this.terminalManager.closeAll();
      await this.playwrightSessionManager.disposeAll().catch(() => undefined);
      await this.npxStagingRegistry.disposeAll().catch(() => undefined);
      this.strataTelemetryCollector.unsubscribeAll();
      this.strataLogTailer.stop();
      await this.sessionMonitor.dispose().catch(() => undefined);
      const syncAuth = this.syncCliAuthStateImpl(
        this.config.stateRoot,
        undefined,
        this.getExtraStateDirs(),
      ).catch(() => undefined);
      if (fast) {
        await Promise.race([
          syncAuth,
          new Promise<void>((resolve) => setTimeout(resolve, 2_000)),
        ]);
      } else {
        await syncAuth;
      }
      await this.wsClient.stop();
    };

    if (fast) {
      await Promise.race([
        doStop(),
        new Promise<void>((resolve) => setTimeout(resolve, 10_000)),
      ]);
      return;
    }
    await doStop();
  }

  /**
   * Re-probes CLI harness capabilities, updating the shared cache used by
   * hello/heartbeat messages and `getHarnessBinaryPath`. Keeps the previous
   * snapshot when probing fails entirely.
   */
  private async refreshCapabilities(force: boolean): Promise<RunnerCapability[] | null> {
    if (
      !force &&
      this.cachedCapabilities &&
      Date.now() - this.capabilitiesCachedAt < RUNNER_CAPABILITY_TTL_MS
    ) {
      return this.cachedCapabilities;
    }
    try {
      this.cachedCapabilities = await this.detectCapabilities();
      this.capabilitiesCachedAt = Date.now();
    } catch {
      // Keep the previous snapshot on transient probe failures.
    }
    return this.cachedCapabilities;
  }

  /**
   * Absolute path of a harness CLI discovered at startup or by a later
   * capability refresh, so turn execution can spawn CLIs that are not on the
   * runner's original startup `PATH`. Returns `null` when unknown.
   */
  getHarnessBinaryPath(harness: HarnessType): string | null {
    const cap = this.cachedCapabilities?.find((c) => c.harness === harness && c.available);
    return cap?.binaryPath ?? null;
  }

  private getHarnessBinaryOverrides(): Partial<Record<HarnessType, string>> {
    const overrides: Partial<Record<HarnessType, string>> = {};
    for (const cap of this.cachedCapabilities ?? []) {
      if (cap.available && cap.binaryPath) {
        overrides[cap.harness] = cap.binaryPath;
      }
    }
    return overrides;
  }

  private async reportStartupStage(
    stage: 'probing_clis' | 'starting_daemon',
    detail: string,
    progressPct: number,
  ): Promise<void> {
    if (process.env.NODE_ENV === 'test' || process.env.VITEST) {
      return;
    }
    const baseUrl = memoryApiBaseUrlFromServerUrl(this.config.serverWsUrl);
    if (!baseUrl || typeof globalThis.fetch !== 'function') {
      return;
    }
    const token = this.config.runnerToken ?? this.config.runnerSharedSecret;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2_000);
    timer.unref?.();
    try {
      await globalThis.fetch(`${baseUrl}/api/runners/startup-status`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          runnerId: this.config.runnerId,
          stage,
          detail,
          progressPct,
          hostname: os.hostname() || 'localhost',
          version: this.runnerVersion,
        }),
        signal: controller.signal,
      });
    } catch {
      // Best-effort startup telemetry only
    } finally {
      clearTimeout(timer);
    }
  }

  private async refreshNpxAvailable(force = false): Promise<boolean> {
    if (
      !force &&
      this.cachedNpxAvailable !== undefined &&
      Date.now() - this.npxAvailableCheckedAt < RUNNER_CAPABILITY_TTL_MS
    ) {
      return this.cachedNpxAvailable;
    }
    try {
      const npxPath = await findExecutableInPath('npx', { baseEnv: process.env });
      this.cachedNpxAvailable = Boolean(npxPath);
      this.npxAvailableCheckedAt = Date.now();
    } catch {
      this.cachedNpxAvailable = this.cachedNpxAvailable ?? false;
    }
    return this.cachedNpxAvailable;
  }

  private scheduleTrivyAutoInstall(): void {
    if (this.trivyEnsurePromise) return;
    if (this.config.role !== 'local' || !this.config.harnessManagement.enabled) {
      return;
    }

    this.trivyEnsurePromise = (async () => {
      try {
        const result = await ensureTrivyInstalled({
          stateRoot: this.config.stateRoot,
          version: this.config.trivyVersion,
          autoInstall: true,
          baseEnv: process.env,
          logger: this.logger,
        });
        this.cachedTrivyProbe = result;
        this.trivyCheckedAt = Date.now();
        return result;
      } catch {
        const fallback = this.cachedTrivyProbe ?? {
          available: false,
          version: null,
          binaryPath: null,
        };
        this.cachedTrivyProbe = fallback;
        this.trivyCheckedAt = Date.now();
        return fallback;
      } finally {
        this.trivyEnsurePromise = null;
      }
    })();
  }

  private async refreshTrivyCapability(
    force = false,
    options?: { allowAutoInstall?: boolean; waitForInstall?: boolean },
  ): Promise<TrivyProbeResult> {
    if (options?.waitForInstall && this.trivyEnsurePromise) {
      return this.trivyEnsurePromise;
    }

    if (
      !force &&
      this.cachedTrivyProbe !== undefined &&
      Date.now() - this.trivyCheckedAt < RUNNER_CAPABILITY_TTL_MS
    ) {
      return this.cachedTrivyProbe;
    }

    try {
      const result = await probeTrivy({
        stateRoot: this.config.stateRoot,
        baseEnv: process.env,
      });
      this.cachedTrivyProbe = result;
      this.trivyCheckedAt = Date.now();

      if (!result.available && (options?.allowAutoInstall ?? false)) {
        this.scheduleTrivyAutoInstall();
        if (options?.waitForInstall && this.trivyEnsurePromise) {
          return this.trivyEnsurePromise;
        }
      }
      return result;
    } catch {
      const fallback = this.cachedTrivyProbe ?? {
        available: false,
        version: null,
        binaryPath: null,
      };
      this.cachedTrivyProbe = fallback;
      this.trivyCheckedAt = Date.now();
      return fallback;
    }
  }

  private async buildHelloMessage(): Promise<
    Extract<RunnerToServerMessage, { type: 'runner_hello' }>
  > {
    if (!this.cachedCapabilities) {
      void this.reportStartupStage('probing_clis', 'Probing installed CLI harnesses…', 95);
    }
    // Refresh on every (re)connect so CLIs installed after startup are seen
    // without a runner restart; bounded by per-probe timeouts.
    await this.refreshCapabilities(true);
    const [desktopLocked, strataInstances, gpus] = await Promise.all([
      this.sessionMonitor.isSupported
        ? this.sessionMonitor.isDesktopLocked().catch(() => undefined)
        : Promise.resolve(undefined),
      this.strataFleetManager.getStatuses({ maxAgeMs: 0 }).catch(() => []),
      this.detectGpusImpl().catch(() => []),
    ]);
    const gpuInference = this.config.gpuInference ?? gpus.length > 0;
    const strata = strataInstances.find((entry) => entry.instanceId === 'default') ?? null;
    const [authBundleHashes, authBundleVersions] = this.config.authSyncEnabled
      ? await Promise.all([
          readAuthVaultHashes(this.config.stateRoot).catch(() => ({})),
          readAuthVaultVersions(this.config.stateRoot).catch(() => ({})),
        ])
      : [{}, {}];
    const authSyncErrors = this.config.authSyncEnabled
      ? Object.fromEntries(this.lastAuthSyncErrors.entries())
      : undefined;
    const [npxAvailable, trivyProbe, lastUpdateResult] = await Promise.all([
      this.refreshNpxAvailable(true),
      this.refreshTrivyCapability(true, { allowAutoInstall: true }),
      this.selfUpdateSupported
        ? readLastUpdateResult(path.dirname(this.execPath)).catch(() => null)
        : Promise.resolve(null),
    ]);
    const totalMemoryMb = Math.max(0, Math.floor(os.totalmem() / (1024 * 1024)));
    return {
      type: 'runner_hello',
      agentExecution: this.config.agentExecution,
      gpuInference,
      gpus,
      ...(strataInstances.length > 0 ? { strataInstances } : {}),
      runnerId: this.config.runnerId,
      hostname: os.hostname() || 'localhost',
      platform: process.platform,
      arch: process.arch,
      version: this.runnerVersion,
      role: this.config.role,
      labels: this.config.labels,
      priority: this.config.priority,
      dedicated: this.config.dedicated,
      capabilities: this.cachedCapabilities ?? [],
      activeTurnIds: this.getActiveTurnIds(),
      selfUpdateSupported: this.selfUpdateSupported,
      execPath: this.execPath,
      stagedBinary: isStagedUpdateBinaryPath(this.execPath),
      ...(desktopLocked !== undefined ? { desktopLocked } : {}),
      ...(strata !== null ? { strata } : {}),
      visualCaptureAvailable: detectVisualCaptureAvailable(),
      npxAvailable,
      trivyAvailable: trivyProbe.available,
      trivyVersion: trivyProbe.version,
      authSyncEnabled: this.config.authSyncEnabled,
      authBundleHashes,
      authBundleVersions,
      ...(authSyncErrors ? { authSyncErrors } : {}),
      totalMemoryMb,
      maxConcurrentTurns: this.config.maxConcurrentTurns,
      harnessSyncStatus: this.harnessManager.getStatus(),
      ...(lastUpdateResult ? { lastUpdateResult } : {}),
      timestamp: new Date().toISOString(),
    };
  }

  runAutoWorktreeGc(reason: 'startup' | 'periodic' | 'low_disk'): Promise<void> {
    if (this.gcInFlight) {
      return this.gcInFlight;
    }
    const run = (async () => {
      try {
        const getActiveSessionIds = () =>
          Array.from(this.activeTurns.values()).map((t) => t.sessionId);

        const ttlResult = await this.worktreeManager.gcWorktrees(
          getActiveSessionIds(),
          this.config.worktreeTtlHours,
        );
        if (ttlResult.removedPaths.length > 0) {
          this.logger?.info?.(
            `[runner-gc:${reason}] Removed ${ttlResult.removedPaths.length} expired worktree(s)`,
          );
        }

        if (this.config.worktreeMinFreeDiskMb > 0) {
          const freeMb = await this.getDiskFreeMbImpl(this.config.workspacesRoot);
          if (freeMb !== undefined && freeMb < this.config.worktreeMinFreeDiskMb) {
            const evictResult = await this.worktreeManager.evictWorktreesForDiskSpace(
              getActiveSessionIds(),
              () => this.getDiskFreeMbImpl(this.config.workspacesRoot),
              this.config.worktreeMinFreeDiskMb,
            );
            if (evictResult.removedPaths.length > 0) {
              this.logger?.info?.(
                `[runner-gc:${reason}] Evicted ${evictResult.removedPaths.length} worktree(s) for disk space (free=${freeMb}MB < min=${this.config.worktreeMinFreeDiskMb}MB)`,
              );
            }
          }
        }
      } catch (err) {
        this.logger?.warn?.(
          `[runner-gc:${reason}] Auto worktree GC failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      } finally {
        this.gcInFlight = null;
      }
    })();
    this.gcInFlight = run;
    return run;
  }

  /**
   * Re-arms the periodic worktree GC timer after a fleet-pushed interval
   * change. Clears any existing timer and recreates it whenever the current
   * interval is > 0 — including when the timer was previously null (runner
   * booted with `WORKTREE_GC_INTERVAL_MS=0`, or GC was disabled live by
   * pushing `0`), so periodic GC can be re-enabled without a restart.
   */
  private rearmWorktreeGcTimer(): void {
    if (this.worktreeGcTimer) {
      clearInterval(this.worktreeGcTimer);
      this.worktreeGcTimer = null;
    }
    if (this.config.worktreeGcIntervalMs > 0) {
      this.worktreeGcTimer = setInterval(
        () => void this.runAutoWorktreeGc('periodic'),
        this.config.worktreeGcIntervalMs,
      );
      this.worktreeGcTimer.unref?.();
    }
  }

  /**
   * Applies fleet-wide default settings pushed from the server's system
   * settings store (`update_runner_config.fleetDefaults`). The payload is the
   * FULL centrally managed set, not a delta: every present field is applied
   * (overriding this runner's boot-time value), and any key applied from an
   * earlier push but absent from this payload is no longer centrally managed
   * — it reverts to its boot value via {@link restoreFleetBootValue}. That
   * reconciliation is what makes server-side setting resets propagate to
   * connected runners without a restart. Each subsystem picks changes up at
   * its natural granularity (next GC run, next commit, re-armed timer, etc.).
   */
  private applyFleetDefaults(defaults: RunnerFleetDefaults): void {
    const applied: string[] = [];
    const presented = new Set<keyof RunnerFleetDefaults>();

    if (typeof defaults.worktreeTtlHours === 'number') {
      presented.add('worktreeTtlHours');
      this.config.worktreeTtlHours = defaults.worktreeTtlHours;
      applied.push('worktreeTtlHours');
    }
    if (typeof defaults.worktreeGcIntervalMs === 'number') {
      presented.add('worktreeGcIntervalMs');
      if (defaults.worktreeGcIntervalMs !== this.config.worktreeGcIntervalMs) {
        this.config.worktreeGcIntervalMs = defaults.worktreeGcIntervalMs;
        this.rearmWorktreeGcTimer();
        applied.push('worktreeGcIntervalMs');
      }
    }
    if (typeof defaults.heartbeatIntervalMs === 'number') {
      presented.add('heartbeatIntervalMs');
      if (defaults.heartbeatIntervalMs !== this.config.heartbeatIntervalMs) {
        this.config.heartbeatIntervalMs = defaults.heartbeatIntervalMs;
        this.wsClient.updateHeartbeatInterval(defaults.heartbeatIntervalMs);
        applied.push('heartbeatIntervalMs');
      }
    }
    let authorTouched = false;
    if (typeof defaults.gitAuthorName === 'string') {
      presented.add('gitAuthorName');
      this.config.gitAuthorName = defaults.gitAuthorName;
      authorTouched = true;
      applied.push('gitAuthorName');
    }
    if (typeof defaults.gitAuthorEmail === 'string') {
      presented.add('gitAuthorEmail');
      this.config.gitAuthorEmail = defaults.gitAuthorEmail;
      authorTouched = true;
      applied.push('gitAuthorEmail');
    }
    if (authorTouched) {
      this.worktreeManager.setDefaultAuthor(
        this.config.gitAuthorName,
        this.config.gitAuthorEmail,
      );
    }
    const harnessUpdates: { enabled?: boolean; updateIntervalHours?: number } = {};
    if (typeof defaults.autoManageHarnesses === 'boolean') {
      presented.add('autoManageHarnesses');
      if (this.config.harnessManagement) {
        this.config.harnessManagement.enabled = defaults.autoManageHarnesses;
      }
      harnessUpdates.enabled = defaults.autoManageHarnesses;
      applied.push('autoManageHarnesses');
    }
    if (typeof defaults.harnessUpdateIntervalHours === 'number') {
      presented.add('harnessUpdateIntervalHours');
      if (this.config.harnessManagement) {
        this.config.harnessManagement.updateIntervalHours =
          defaults.harnessUpdateIntervalHours;
      }
      harnessUpdates.updateIntervalHours = defaults.harnessUpdateIntervalHours;
      applied.push('harnessUpdateIntervalHours');
    }
    if (Object.keys(harnessUpdates).length > 0) {
      this.harnessManager.updateRuntimeSettings(harnessUpdates);
    }
    if (typeof defaults.playwrightIdleTimeoutMs === 'number') {
      presented.add('playwrightIdleTimeoutMs');
      this.config.playwrightIdleTimeoutMs = defaults.playwrightIdleTimeoutMs;
      this.playwrightSessionManager.updateIdleTimeout(defaults.playwrightIdleTimeoutMs);
      applied.push('playwrightIdleTimeoutMs');
    }

    // Reconcile: keys applied from earlier pushes but absent from this full
    // managed-set payload are no longer centrally managed — revert them.
    const reverted: string[] = [];
    for (const key of Array.from(this.appliedFleetKeys)) {
      if (!presented.has(key)) {
        this.restoreFleetBootValue(key);
        this.appliedFleetKeys.delete(key);
        reverted.push(key);
      }
    }
    for (const key of presented) {
      this.appliedFleetKeys.add(key);
    }

    if (applied.length > 0 || reverted.length > 0) {
      this.logger?.info?.(
        `[runner] Applied fleet default settings: ${applied.join(', ') || '(none)'}` +
          (reverted.length > 0
            ? `; reverted to boot values: ${reverted.join(', ')}`
            : ''),
      );
    }
  }

  /**
   * Restores one fleet-tunable to its constructor-effective (boot) value.
   * Used by {@link applyFleetDefaults} reconciliation when a key leaves the
   * centrally managed set (e.g. its DB override was reset server-side).
   */
  private restoreFleetBootValue(key: keyof RunnerFleetDefaults): void {
    const boot = this.bootFleetDefaults;
    switch (key) {
      case 'worktreeTtlHours':
        this.config.worktreeTtlHours = boot.worktreeTtlHours;
        break;
      case 'worktreeGcIntervalMs':
        this.config.worktreeGcIntervalMs = boot.worktreeGcIntervalMs;
        this.rearmWorktreeGcTimer();
        break;
      case 'heartbeatIntervalMs':
        this.config.heartbeatIntervalMs = boot.heartbeatIntervalMs;
        this.wsClient.updateHeartbeatInterval(boot.heartbeatIntervalMs);
        break;
      case 'gitAuthorName':
        this.config.gitAuthorName = boot.gitAuthorName;
        this.worktreeManager.resetDefaultAuthor('name');
        break;
      case 'gitAuthorEmail':
        this.config.gitAuthorEmail = boot.gitAuthorEmail;
        this.worktreeManager.resetDefaultAuthor('email');
        break;
      case 'autoManageHarnesses':
        if (this.config.harnessManagement) {
          this.config.harnessManagement.enabled = boot.autoManageHarnesses;
        }
        this.harnessManager.updateRuntimeSettings({ enabled: boot.autoManageHarnesses });
        break;
      case 'harnessUpdateIntervalHours':
        if (this.config.harnessManagement) {
          this.config.harnessManagement.updateIntervalHours =
            boot.harnessUpdateIntervalHours;
        }
        this.harnessManager.updateRuntimeSettings({
          updateIntervalHours: boot.harnessUpdateIntervalHours,
        });
        break;
      case 'playwrightIdleTimeoutMs':
        this.config.playwrightIdleTimeoutMs = boot.playwrightIdleTimeoutMs;
        this.playwrightSessionManager.updateIdleTimeout(boot.playwrightIdleTimeoutMs);
        break;
    }
  }

  private async buildHeartbeatMessage(): Promise<
    Extract<RunnerToServerMessage, { type: 'runner_heartbeat' }>
  > {
    const load1m = os.loadavg()[0] ?? 0;
    const freeMemoryMb = Math.floor(os.freemem() / (1024 * 1024));
    const totalMemoryMb = Math.max(0, Math.floor(os.totalmem() / (1024 * 1024)));
    const [diskFreeMb, desktopLocked, strataInstances, gpus] = await Promise.all([
      this.getDiskFreeMbImpl(this.config.workspacesRoot),
      this.sessionMonitor.isSupported
        ? this.sessionMonitor.isDesktopLocked().catch(() => undefined)
        : Promise.resolve(undefined),
      this.strataFleetManager.getStatuses({ maxAgeMs: 10_000 }).catch(() => []),
      this.detectGpusImpl().catch(() => []),
    ]);
    if (
      diskFreeMb !== undefined &&
      this.config.worktreeMinFreeDiskMb > 0 &&
      diskFreeMb < this.config.worktreeMinFreeDiskMb
    ) {
      void this.runAutoWorktreeGc('low_disk');
    }
    const gpuInference = this.config.gpuInference ?? gpus.length > 0;
    const strata = strataInstances.find((entry) => entry.instanceId === 'default') ?? null;

    // Re-probe CLI capabilities on a TTL so runners pick up CLIs installed
    // after startup and keep the server's routing view fresh. Only attach the
    // snapshot to the heartbeat when it was actually refreshed.
    let refreshedCapabilities: RunnerCapability[] | undefined;
    if (
      !this.cachedCapabilities ||
      Date.now() - this.capabilitiesCachedAt >= RUNNER_CAPABILITY_TTL_MS
    ) {
      refreshedCapabilities = (await this.refreshCapabilities(true)) ?? undefined;
    }

    const [npxAvailable, trivyProbe] = await Promise.all([
      this.refreshNpxAvailable(false),
      this.refreshTrivyCapability(false),
    ]);
    return {
      type: 'runner_heartbeat',
      runnerId: this.config.runnerId,
      activeTurnIds: this.getActiveTurnIds(),
      ...(refreshedCapabilities ? { capabilities: refreshedCapabilities } : {}),
      cpuLoad: Math.max(0, Number(load1m.toFixed(2))),
      freeMemoryMb: Math.max(0, freeMemoryMb),
      totalMemoryMb,
      ...(diskFreeMb !== undefined ? { diskFreeMb } : {}),
      ...(desktopLocked !== undefined ? { desktopLocked } : {}),
      gpuInference,
      gpus,
      ...(strata !== null ? { strata } : {}),
      ...(strataInstances.length > 0 ? { strataInstances } : {}),
      visualCaptureAvailable: detectVisualCaptureAvailable(),
      npxAvailable,
      trivyAvailable: trivyProbe.available,
      trivyVersion: trivyProbe.version,
      harnessSyncStatus: this.harnessManager.getStatus(),
      timestamp: new Date().toISOString(),
    };
  }

  private async handleServerMessage(message: ServerToRunnerMessage): Promise<void> {
    switch (message.type) {
      case 'dispatch_turn': {
        const turnPromise = this.handleDispatchTurn(message);
        this.activeTurnPromises.add(turnPromise);
        void turnPromise.finally(() => {
          this.activeTurnPromises.delete(turnPromise);
        });
        break;
      }
      case 'cancel_turn':
        this.handleCancelTurn(message);
        break;
      case 'request_diff':
        await this.handleRequestDiff(message);
        break;
      case 'request_worktree_cleanup':
        await this.handleRequestWorktreeCleanup(message);
        break;
      case 'request_ship_action':
        void this.handleRequestShipAction(message);
        break;
      case 'terminal_open':
        await this.handleTerminalOpen(message);
        break;
      case 'terminal_input':
        this.handleTerminalInput(message);
        break;
      case 'terminal_close':
        await this.handleTerminalClose(message);
        break;
      case 'cli_auth_status_request':
        void this.handleCliAuthStatusRequest(message);
        break;
      case 'discover_models_request':
        void this.handleDiscoverModelsRequest(message);
        break;
      case 'provider_quota_request':
        void this.handleProviderQuotaRequest(message);
        break;
      case 'list_skills_request':
        void this.handleListSkillsRequest(message);
        break;
      case 'test_mcp_server_request':
        void this.handleTestMcpServerRequest(message);
        break;
      case 'repo_list_files_request':
        void this.handleRepoListFilesRequest(message);
        break;
      case 'repo_read_file_request':
        void this.handleRepoReadFileRequest(message);
        break;
      case 'npx_skill_install_request':
        void this.handleNpxSkillInstallRequest(message);
        break;
      case 'npx_skill_harvest_request':
        void this.handleNpxSkillHarvestRequest(message);
        break;
      case 'skills_sync_assets':
        void this.handleSkillsSyncAssets(message);
        break;
      case 'prepare_branch':
        void this.handlePrepareBranch(message);
        break;
      case 'sync_companions':
        void this.handleSyncCompanions(message);
        break;
      case 'sync_provider_probes':
        this.onSyncProviderProbes?.(message.targets, { forceProbe: message.forceProbe });
        break;
      case 'install_companion':
        void this.handleInstallCompanion(message);
        break;
      case 'sync_runner_state':
        if (message.agentExecution !== undefined) {
          this.effectiveAgentExecution = message.agentExecution;
        }
        if (message.labels !== undefined) {
          this.effectiveLabels = [...message.labels];
        }
        this.harnessManager.setRunnerState({
          agentExecution: message.agentExecution,
          labels: message.labels,
        });
        void this.reconcileKeepAwake();
        break;
      case 'sync_harnesses':
        void this.handleSyncHarnesses(message);
        break;
      case 'update_runner_config':
        if (message.maxConcurrentTurns !== undefined) {
          this.config.maxConcurrentTurns = message.maxConcurrentTurns;
          this.logger?.info?.(
            `[runner] Updated maxConcurrentTurns to ${message.maxConcurrentTurns}`,
          );
        }
        if (message.fleetDefaults) {
          this.applyFleetDefaults(message.fleetDefaults);
        }
        break;
      case 'update_runner':
        void this.handleUpdateRunner(message);
        break;
      case 'clear_update_result':
        void clearLastUpdateResult(path.dirname(this.execPath));
        break;
      case 'strata_control':
        void this.handleStrataControl(message);
        break;
      case 'strata_config_update':
        void this.handleStrataConfigUpdate(message);
        break;
      case 'strata_catalog_request':
        void this.handleStrataCatalogRequest(message);
        break;
      case 'strata_logs_request':
        void this.handleStrataLogsRequest(message);
        break;
      case 'strata_install_model':
        void this.handleStrataInstallModel(message);
        break;
      case 'strata_remove_model':
        void this.handleStrataRemoveModel(message);
        break;
      case 'strata_cancel_job':
        void this.handleStrataCancelJob(message);
        break;
      case 'strata_prepare_model_export':
        void this.handleStrataPrepareModelExport(message);
        break;
      case 'strata_close_model_export':
        void this.strataFleetManager.closeModelExport(message.instanceId, message.exportId).catch(() => undefined);
        break;
      case 'strata_pull_model':
        void this.handleStrataPullModel(message);
        break;
      case 'strata_http_request':
        void this.strataProxyHandler.handleRequest(message);
        break;
      case 'strata_http_abort':
        this.strataProxyHandler.handleAbort(message.requestId);
        break;
      case 'strata_telemetry_subscribe':
        if (message.enabled) {
          this.strataTelemetryCollector.subscribe(message.instanceId, message.intervalMs);
        } else {
          this.strataTelemetryCollector.unsubscribe(message.instanceId);
        }
        break;
      case 'benchmark_verify':
        void this.handleBenchmarkVerify(message);
        break;
      case 'benchmark_capture':
        void this.handleBenchmarkCapture(message);
        break;
      case 'auth_vault_sync':
        void this.handleAuthVaultSync(message);
        break;
      case 'auth_vault_capture_request':
        void this.handleAuthVaultCaptureRequest(message);
        break;
      case 'clear_memory':
        void this.handleClearMemory(message);
        break;
      case 'close_browser_session':
        await this.playwrightSessionManager.closeSession(message.sessionId).catch((err) => {
          this.logger?.warn?.(
            `[runner] Failed to close persistent browser session=${message.sessionId}: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
        break;
      case 'security_scan_request':
        void this.handleSecurityScanRequest(message);
        break;
    }
  }

  private async handleSecurityScanRequest(
    message: ServerSecurityScanRequestMessage,
  ): Promise<void> {
    const trivyProbe = await this.refreshTrivyCapability(false, {
      allowAutoInstall: true,
      waitForInstall: true,
    });
    const result = await runTrivySecurityScan(message, {
      runnerId: this.config.runnerId,
      stateRoot: this.config.stateRoot,
      trivyPath: trivyProbe.binaryPath ?? undefined,
      logger: this.logger,
    });
    this.wsClient.send(result);
  }

  get version(): string {
    return this.runnerVersion;
  }

  get isConnected(): boolean {
    return this.wsClient.isConnected;
  }

  get isDraining(): boolean {
    return this.drainingForUpdate;
  }

  getStateSnapshot(): {
    runnerId: string;
    role: RunnerRole;
    version: string;
    connected: boolean;
    draining: boolean;
    activeTurnCount: number;
    activeTurnIds: string[];
    serverWsUrl: string;
  } {
    const activeTurnIds = Array.from(this.activeTurns.keys());
    return {
      runnerId: this.config.runnerId,
      role: this.config.role,
      version: this.runnerVersion,
      connected: this.wsClient.isConnected,
      draining: this.drainingForUpdate,
      activeTurnCount: activeTurnIds.length,
      activeTurnIds,
      serverWsUrl: this.config.serverWsUrl,
    };
  }

  async clearMemory(
    mode: 'safe' | 'aggressive' = 'safe',
    options: { unloadStrata?: boolean } = {},
  ) {
    // Clear RAM never unloads or stops Strata (no onUnloadStrata is passed).
    // Protect the runner itself, every Strata fleet instance, and live
    // terminal shells from working-set trimming / app-closing.
    const protectedPids = [
      ...((await this.strataFleetManager.getProtectedPids?.().catch(() => [])) ?? []),
      ...this.terminalManager.getChildPids(),
    ];
    const protectedSelfPids = process.ppid > 1 ? [process.ppid] : [];
    const result = await clearRunnerMemory({
      mode,
      // Legacy wire field: honored only when a caller explicitly requests it,
      // but Clear RAM itself never stops Strata.
      unloadStrata: options.unloadStrata,
      protectedPids,
      protectedSelfPids,
    });
    if (result.strataUnloaded) {
      await this.strataFleetManager.getStatuses({ maxAgeMs: 0 }).catch(() => []);
    }
    return result;
  }

  private async handleClearMemory(message: ServerClearMemoryMessage): Promise<void> {
    const result = await this.clearMemory(message.mode, {
      unloadStrata: message.unloadStrata,
    });
    this.wsClient.send({
      type: 'clear_memory_result',
      requestId: message.requestId,
      runnerId: this.config.runnerId,
      result,
    });
  }

  async controlStrata(
    instanceId: string | undefined,
    action: ServerStrataControlMessage['action'],
    options: {
      preset?: ServerStrataControlMessage['preset'];
      model?: string;
      reason?: ServerStrataControlMessage['reason'];
      force?: boolean;
    } = {},
  ): Promise<StrataControlOutcome> {
    const outcome = await this.strataFleetManager.control(instanceId, action, {
      preset: options.preset,
      model: options.model,
      reason: options.reason,
      force: options.force,
    });
    this.sendStrataStatus(outcome.status);
    this.onStrataStatusChange?.(outcome.status);
    if (
      action === 'start' ||
      action === 'stop' ||
      action === 'restart' ||
      action === 'unload' ||
      action === 'bootstrap' ||
      action === 'update' ||
      action === 'switch_model'
    ) {
      this.onStrataActionCompleted?.(outcome);
    }
    this.onStateChange?.();
    return outcome;
  }

  async updateStrataConfig(
    instanceId: string | undefined,
    input: {
      autoStartEnabled?: boolean;
      idleStopMinutes?: number;
      preset?: ServerStrataConfigUpdateMessage['preset'];
      model?: string | null;
      contextTokens?: number | null;
      dataDir?: string | null;
      switchOnRequest?: boolean;
    },
  ): Promise<StrataControlOutcome> {
    const outcome = await this.strataFleetManager.updateConfig(instanceId, input);
    this.sendStrataStatus(outcome.status);
    this.onStrataStatusChange?.(outcome.status);
    this.onStateChange?.();
    return outcome;
  }

  sendStrataStatus(strata: RunnerStrataStatus): void {
    this.wsClient.send({
      type: 'strata_status',
      runnerId: this.config.runnerId,
      strata,
      timestamp: new Date().toISOString(),
    });
  }

  /**
   * Resolves virtual workspace paths reported by the control plane (e.g.
   * `/scratch/<sessionId>` for repo-less sessions or
   * `/workspaces/sessions/<sessionId>` for repo sessions) to the real
   * directory on this runner's disk under `config.workspacesRoot`.
   *
   * Paths that already exist on disk are returned as-is. Mapped paths that do
   * not exist fall back to the requested path so callers surface the usual
   * ENOENT/"not found" error instead of a misleading success.
   */
  private async resolveBenchmarkWorkspacePath(
    requestedPath?: string | null,
    sessionId?: string | null,
  ): Promise<string | undefined> {
    const trimmed = requestedPath?.trim();
    if (!trimmed) {
      if (!sessionId) return undefined;
      const scratchDir = path.join(
        this.config.workspacesRoot,
        'scratch',
        sanitizeScratchSessionId(sessionId),
      );
      return (await pathExists(scratchDir)) ? scratchDir : undefined;
    }

    if (await pathExists(trimmed)) {
      return trimmed;
    }

    const scratchMatch = /^\/scratch\/([^/]+)$/.exec(trimmed);
    if (scratchMatch) {
      const scratchDir = path.join(this.config.workspacesRoot, 'scratch', scratchMatch[1]!);
      return (await pathExists(scratchDir)) ? scratchDir : trimmed;
    }

    const sessionsMatch = /^\/workspaces\/sessions\/([^/]+)$/.exec(trimmed);
    if (sessionsMatch) {
      try {
        const mapped = this.worktreeManager.getSessionWorktreePath(sessionsMatch[1]!);
        if (await pathExists(mapped)) return mapped;
      } catch {
        // Invalid session-id segment; fall through to the requested path
      }
      return trimmed;
    }

    return trimmed;
  }

  private async handleBenchmarkVerify(
    message: Extract<ServerToRunnerMessage, { type: 'benchmark_verify' }>,
  ): Promise<void> {
    const startedAt = Date.now();
    const shell = process.platform === 'win32' ? 'cmd.exe' : '/bin/sh';
    const args = process.platform === 'win32' ? ['/c', message.command] : ['-c', message.command];
    try {
      const cwd = await this.resolveBenchmarkWorkspacePath(
        message.worktreePath,
        message.sessionId,
      );
      const res = await execInProcessGroup(shell, args, {
        cwd,
        timeoutMs: message.timeoutMs ?? 120_000,
        maxOutputBytes: 64 * 1024,
      });
      this.wsClient.send({
        type: 'benchmark_verify_result',
        requestId: message.requestId,
        exitCode: res.exitCode,
        stdout: res.stdout,
        stderr: res.stderr,
        durationMs: Date.now() - startedAt,
        timedOut: res.timedOut,
      });
    } catch (err) {
      this.wsClient.send({
        type: 'benchmark_verify_result',
        requestId: message.requestId,
        exitCode: -1,
        stdout: '',
        stderr: '',
        durationMs: Date.now() - startedAt,
        timedOut: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async handleBenchmarkCapture(
    message: Extract<ServerToRunnerMessage, { type: 'benchmark_capture' }>,
  ): Promise<void> {
    const startedAt = Date.now();
    try {
      const result = await runVisualCapture({
        htmlContent: message.htmlContent,
        worktreePath: await this.resolveBenchmarkWorkspacePath(message.worktreePath),
        artifactFilePath: message.artifactFilePath,
        probe: message.probe,
        timeoutMs: message.timeoutMs ?? 30_000,
      });
      this.wsClient.send({
        type: 'benchmark_capture_result',
        requestId: message.requestId,
        ok: result.ok,
        ...(result.extractedHtml !== undefined ? { extractedHtml: result.extractedHtml } : {}),
        ...(result.extractedFilePath !== undefined
          ? { extractedFilePath: result.extractedFilePath }
          : {}),
        screenshots: result.screenshots,
        consoleLogs: result.consoleLogs,
        runtimeErrorCount: result.runtimeErrorCount,
        nonEmptyRender: result.nonEmptyRender,
        animationDeltaPct: result.animationDeltaPct,
        durationMs: result.durationMs,
        ...(result.error !== undefined ? { error: result.error } : {}),
      });
    } catch (err) {
      this.wsClient.send({
        type: 'benchmark_capture_result',
        requestId: message.requestId,
        ok: false,
        screenshots: [],
        consoleLogs: [],
        runtimeErrorCount: 0,
        nonEmptyRender: null,
        animationDeltaPct: null,
        durationMs: Math.max(1, Date.now() - startedAt),
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async handleStrataControl(message: ServerStrataControlMessage): Promise<void> {
    const outcome = await this.controlStrata(message.instanceId, message.action, {
      preset: message.preset,
      model: message.model,
      reason: message.reason,
      force: message.force,
    });
    this.wsClient.send({
      type: 'strata_control_result',
      requestId: message.requestId,
      runnerId: this.config.runnerId,
      action: outcome.action,
      ok: outcome.ok,
      strata: outcome.status,
      ...(outcome.error ? { error: outcome.error } : {}),
      durationMs: outcome.durationMs,
    });
  }

  private async handleStrataConfigUpdate(message: ServerStrataConfigUpdateMessage): Promise<void> {
    const outcome = await this.updateStrataConfig(message.instanceId, {
      autoStartEnabled: message.autoStartEnabled,
      idleStopMinutes: message.idleStopMinutes,
      preset: message.preset,
      // Preserve null (explicit clear) vs undefined (field omitted). The
      // fleet manager and StrataManager.updateConfig treat null as "clear
      // this setting" and undefined as "leave unchanged".
      model: message.model,
      contextTokens: message.contextTokens,
      dataDir: message.dataDir,
      switchOnRequest: message.switchOnRequest,
    });
    this.wsClient.send({
      type: 'strata_control_result',
      requestId: message.requestId,
      runnerId: this.config.runnerId,
      action: 'config_update',
      ok: outcome.ok,
      strata: outcome.status,
      ...(outcome.error ? { error: outcome.error } : {}),
      durationMs: outcome.durationMs,
    });
  }

  private async handleStrataCatalogRequest(
    message: ServerStrataCatalogRequestMessage,
  ): Promise<void> {
    try {
      const catalog = await this.strataFleetManager.getCatalog(message.instanceId);
      this.wsClient.send({
        type: 'strata_catalog_result',
        requestId: message.requestId,
        ok: catalog.ok,
        families: catalog.families,
        defaultDataDir: catalog.defaultDataDir,
        diskFreeByPath: catalog.diskFreeByPath,
        gpus: catalog.gpus,
        ...(catalog.error ? { error: catalog.error } : {}),
      });
    } catch (err) {
      this.wsClient.send({
        type: 'strata_catalog_result',
        requestId: message.requestId,
        ok: false,
        families: [],
        diskFreeByPath: [],
        gpus: [],
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async handleStrataLogsRequest(
    message: ServerStrataLogsRequestMessage,
  ): Promise<void> {
    const instanceId = message.instanceId ?? 'default';
    try {
      const result = await this.strataFleetManager.getServerLogs(instanceId, message.maxLines);
      this.wsClient.send({
        type: 'strata_logs_result',
        requestId: message.requestId,
        ok: true,
        instanceId,
        logPath: result.logPath,
        content: result.content,
        truncated: result.truncated,
      });
    } catch (err) {
      this.wsClient.send({
        type: 'strata_logs_result',
        requestId: message.requestId,
        ok: false,
        instanceId,
        content: '',
        truncated: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async handleStrataInstallModel(
    message: ServerStrataInstallModelMessage,
  ): Promise<void> {
    const instanceId = message.instanceId ?? 'default';
    const installPromise = this.strataFleetManager.installModel(instanceId, {
      family: message.family,
      model: message.model,
      ...(message.contextTokens !== undefined ? { contextTokens: message.contextTokens } : {}),
      ...(message.vision !== undefined ? { vision: message.vision } : {}),
      ...(message.kv !== undefined ? { kv: message.kv } : {}),
      ...(message.dataDir !== undefined ? { dataDir: message.dataDir } : {}),
      ...(message.gpu !== undefined ? { gpu: message.gpu } : {}),
      ...(message.gpus !== undefined ? { gpus: message.gpus } : {}),
    });

    // Wait briefly so synchronous validation/spawn failures return immediately,
    // while long model downloads return an active job and stream progress via WS.
    let settledEarly:
      | { ok: true; job: StrataInstallJobStatus }
      | { ok: false; error: string }
      | null = null;

    await Promise.race([
      installPromise.then(
        (job) => {
          settledEarly =
            job.state === 'failed'
              ? { ok: false, error: job.error ?? 'Model installation failed' }
              : { ok: true, job };
        },
        (err) => {
          settledEarly = { ok: false, error: err instanceof Error ? err.message : String(err) };
        },
      ),
      new Promise<void>((resolve) => setTimeout(resolve, 100)),
    ]);

    if (settledEarly) {
      const outcome = settledEarly as { ok: true; job: StrataInstallJobStatus } | { ok: false; error: string };
      const status = await this.strataFleetManager
        .getManager(instanceId)
        .getStatus({ maxAgeMs: 0 })
        .catch(() => null);
      this.wsClient.send({
        type: 'strata_job_action_result',
        requestId: message.requestId,
        runnerId: this.config.runnerId,
        instanceId,
        ok: outcome.ok,
        ...(outcome.ok ? { job: outcome.job } : { error: outcome.error }),
        ...(status ? { strata: status } : {}),
      });
      if (status) this.sendStrataStatus(status);
      return;
    }

    const activeJob = this.strataFleetManager.getManager(instanceId).installer.getActiveJob();
    this.wsClient.send({
      type: 'strata_job_action_result',
      requestId: message.requestId,
      runnerId: this.config.runnerId,
      instanceId,
      ok: true,
      ...(activeJob ? { job: activeJob } : {}),
    });

    void installPromise
      .then(async () => {
        const status = await this.strataFleetManager
          .getManager(instanceId)
          .getStatus({ maxAgeMs: 0 })
          .catch(() => null);
        if (status) this.sendStrataStatus(status);
      })
      .catch(() => undefined);
  }

  private async handleStrataRemoveModel(
    message: ServerStrataRemoveModelMessage,
  ): Promise<void> {
    const instanceId = message.instanceId ?? 'default';
    try {
      const res = await this.strataFleetManager.removeModel(instanceId, {
        model: message.model,
        deleteFiles: message.deleteFiles,
      });
      const status = await this.strataFleetManager
        .getManager(instanceId)
        .getStatus({ maxAgeMs: 0 })
        .catch(() => null);
      this.wsClient.send({
        type: 'strata_job_action_result',
        requestId: message.requestId,
        runnerId: this.config.runnerId,
        instanceId,
        ok: res.ok,
        ...(status ? { strata: status } : {}),
        ...(res.error ? { error: res.error } : {}),
      });
      if (status) this.sendStrataStatus(status);
    } catch (err) {
      this.wsClient.send({
        type: 'strata_job_action_result',
        requestId: message.requestId,
        runnerId: this.config.runnerId,
        instanceId,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async handleStrataCancelJob(
    message: ServerStrataCancelJobMessage,
  ): Promise<void> {
    const instanceId = message.instanceId ?? 'default';
    try {
      const res = await this.strataFleetManager.cancelJob(instanceId, message.jobId);
      const status = await this.strataFleetManager
        .getManager(instanceId)
        .getStatus({ maxAgeMs: 0 })
        .catch(() => null);
      this.wsClient.send({
        type: 'strata_job_action_result',
        requestId: message.requestId,
        runnerId: this.config.runnerId,
        instanceId,
        ok: res.ok,
        ...(res.job ? { job: res.job } : {}),
        ...(status ? { strata: status } : {}),
        ...(res.error ? { error: res.error } : {}),
      });
      if (status) this.sendStrataStatus(status);
    } catch (err) {
      this.wsClient.send({
        type: 'strata_job_action_result',
        requestId: message.requestId,
        runnerId: this.config.runnerId,
        instanceId,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async handleStrataPrepareModelExport(
    message: ServerStrataPrepareModelExportMessage,
  ): Promise<void> {
    const instanceId = message.instanceId ?? 'default';
    try {
      const prepared = await this.strataFleetManager.prepareModelExport(instanceId, message.model);
      this.wsClient.send({
        type: 'strata_model_export_prepared',
        requestId: message.requestId,
        runnerId: this.config.runnerId,
        instanceId,
        ok: true,
        exportId: prepared.exportId,
        port: prepared.port,
        token: prepared.token,
        lanAddresses: prepared.lanAddresses,
        sourceDataDir: prepared.sourceDataDir,
        totalBytes: prepared.totalBytes,
        files: prepared.files,
      });
    } catch (err) {
      this.wsClient.send({
        type: 'strata_model_export_prepared',
        requestId: message.requestId,
        runnerId: this.config.runnerId,
        instanceId,
        ok: false,
        lanAddresses: [],
        totalBytes: 0,
        files: [],
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async handleStrataPullModel(
    message: ServerStrataPullModelMessage,
  ): Promise<void> {
    const instanceId = message.instanceId ?? 'default';
    const pullPromise = this.strataFleetManager.pullModel(instanceId, {
      model: message.model,
      sourceRunnerId: message.sourceRunnerId,
      sourceHostname: message.sourceHostname,
      sourceUrls: message.sourceUrls,
      token: message.token,
      sourceDataDir: message.sourceDataDir,
      ...(message.targetDataDir !== undefined ? { targetDataDir: message.targetDataDir } : {}),
      totalBytes: message.totalBytes,
      files: message.files,
    });

    let settledEarly:
      | { ok: true; job: StrataInstallJobStatus }
      | { ok: false; error: string }
      | null = null;

    await Promise.race([
      pullPromise.then(
        (job) => {
          settledEarly =
            job.state === 'failed'
              ? { ok: false, error: job.error ?? 'Model transfer failed' }
              : { ok: true, job };
        },
        (err) => {
          settledEarly = { ok: false, error: err instanceof Error ? err.message : String(err) };
        },
      ),
      new Promise<void>((resolve) => setTimeout(resolve, 100)),
    ]);

    if (settledEarly) {
      const outcome = settledEarly as { ok: true; job: StrataInstallJobStatus } | { ok: false; error: string };
      const status = await this.strataFleetManager
        .getManager(instanceId)
        .getStatus({ maxAgeMs: 0 })
        .catch(() => null);
      this.wsClient.send({
        type: 'strata_job_action_result',
        requestId: message.requestId,
        runnerId: this.config.runnerId,
        instanceId,
        ok: outcome.ok,
        ...(outcome.ok ? { job: outcome.job } : { error: outcome.error }),
        ...(status ? { strata: status } : {}),
      });
      if (status) this.sendStrataStatus(status);
      return;
    }

    const activeJob = this.strataFleetManager.getManager(instanceId).installer.getActiveJob();
    this.wsClient.send({
      type: 'strata_job_action_result',
      requestId: message.requestId,
      runnerId: this.config.runnerId,
      instanceId,
      ok: true,
      ...(activeJob ? { job: activeJob } : {}),
    });

    void pullPromise
      .then(async () => {
        const status = await this.strataFleetManager
          .getManager(instanceId)
          .getStatus({ maxAgeMs: 0 })
          .catch(() => null);
        if (status) this.sendStrataStatus(status);
      })
      .catch(() => undefined);
  }

  private async handleUpdateRunner(message: ServerUpdateRunnerMessage): Promise<void> {
    const emitStatus = (
      state: Extract<RunnerToServerMessage, { type: 'runner_update_status' }>['state'],
      extra: { message?: string; progressPct?: number } = {},
    ) => {
      this.wsClient.send({
        type: 'runner_update_status',
        runnerId: this.config.runnerId,
        requestId: message.requestId,
        state,
        targetVersion: message.targetVersion,
        ...(extra.message !== undefined ? { message: extra.message } : {}),
        ...(extra.progressPct !== undefined ? { progressPct: extra.progressPct } : {}),
        timestamp: new Date().toISOString(),
      });
    };

    if (!this.selfUpdateSupported) {
      emitStatus('failed', {
        message: 'Runner is not running as a standalone executable',
      });
      return;
    }

    if (this.updateInProgress) {
      emitStatus('failed', {
        message: 'An update is already in progress on this runner',
      });
      return;
    }

    if (isStagedUpdateBinaryPath(this.execPath)) {
      emitStatus('failed', {
        message: `Cannot self-update while running from temporary staged binary "${this.execPath}". Repoint the runner/scheduled task to the canonical executable path and retry.`,
      });
      return;
    }

    this.updateInProgress = true;
    this.drainingForUpdate = true;
    const execDir = path.dirname(this.execPath);
    this.onStateChange?.();
    const stagedPath = buildStagedBinaryPath(this.execPath);
    const logFile = this.config.logFile ?? path.join(execDir, 'runner.log');

    try {
      await clearLastUpdateResult(execDir);
      emitStatus('downloading', { progressPct: 0 });
      let verifyingEmitted = false;
      await this.downloadAndVerifyBinaryImpl({
        url: message.downloadUrl,
        expectedSha256: message.sha256,
        stagedPath,
        allowedHosts: this.config.updateAllowedHosts,
        onProgress: (progressPct) => {
          emitStatus('downloading', { progressPct });
        },
        onVerifying: () => {
          verifyingEmitted = true;
          emitStatus('verifying', { progressPct: 100 });
        },
      });

      if (!verifyingEmitted) {
        emitStatus('verifying', { progressPct: 100 });
      }
      emitStatus('draining');

      if (message.force) {
        for (const record of this.activeTurns.values()) {
          record.controller.abort('Runner restarting for forced update');
        }
      }

      while (this.activeTurnPromises.size > 0) {
        await Promise.allSettled(Array.from(this.activeTurnPromises));
      }

      emitStatus('applying');
      const helperChild = this.spawnDetachedApplyHelperImpl({
        stagedPath,
        targetPath: this.execPath,
        backupPath: `${this.execPath}.bak`,
        parentPid: process.pid,
        background: process.argv.includes('--background'),
        logFile,
        targetVersion: message.targetVersion,
        taskName: this.config.autoStartTaskName,
      });
      await this.waitForHelperSpawnImpl(helperChild);

      emitStatus('restarting');
      await new Promise((resolve) => setTimeout(resolve, 150));
      await this.stop({ fastForUpdate: true });
      this.onReleaseInstanceLock?.();
      this.exitProcessImpl(0);
    } catch (err) {
      await fs.unlink(stagedPath).catch(() => {});
      this.updateInProgress = false;
      this.drainingForUpdate = false;
      this.onStateChange?.();
      emitStatus('failed', {
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async withExecutionLock<T>(
    lockKey: string,
    cancelContext: string,
    signal: AbortSignal,
    fn: () => Promise<T>,
  ): Promise<T> {
    const previous = this.executionLocks.get(lockKey) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous.then(() => current);
    this.executionLocks.set(lockKey, chained);

    await new Promise<void>((resolve, reject) => {
      if (signal.aborted) {
        reject(
          new Error(
            typeof signal.reason === 'string'
              ? signal.reason
              : `Turn cancelled while waiting for ${cancelContext}`,
          ),
        );
        return;
      }
      const onAbort = () => {
        reject(
          new Error(
            typeof signal.reason === 'string'
              ? signal.reason
              : `Turn cancelled while waiting for ${cancelContext}`,
          ),
        );
      };
      signal.addEventListener('abort', onAbort, { once: true });
      void previous.then(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      });
    }).catch((err) => {
      release();
      if (this.executionLocks.get(lockKey) === chained) {
        this.executionLocks.delete(lockKey);
      }
      throw err;
    });

    try {
      return await fn();
    } finally {
      release();
      if (this.executionLocks.get(lockKey) === chained) {
        this.executionLocks.delete(lockKey);
      }
    }
  }

  private withDirectRepoTurnLock<T>(
    repoSlug: string,
    signal: AbortSignal,
    fn: () => Promise<T>,
  ): Promise<T> {
    return this.withExecutionLock(`repo:${sanitizeRepoSlug(repoSlug)}`, 'repo lock', signal, fn);
  }

  private withDesktopTurnLock<T>(signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
    return this.withExecutionLock('desktop:global', 'desktop lock', signal, fn);
  }

  private async handleDispatchTurn(message: ServerDispatchTurnMessage): Promise<void> {
    if (!this.config.agentExecution) {
      // Strata-only inference hosts never execute agent turns; the control
      // plane should not select them, but reject defensively.
      this.wsClient.send({
        type: 'turn_result',
        requestId: message.requestId,
        sessionId: message.sessionId,
        turnId: message.turnId,
        status: 'failed',
        error: `Runner "${this.config.runnerId}" is a Strata-only inference host (agent execution disabled)`,
        errorCode: 'AGENT_EXECUTION_DISABLED',
        durationMs: 0,
      });
      return;
    }

    if (this.recentlyCancelledTurns.has(message.turnId)) {
      // The server cancelled this turn before (or while) it was dispatched:
      // resolve immediately without preparing worktrees or spawning a CLI.
      this.recentlyCancelledTurns.delete(message.turnId);
      this.wsClient.send({
        type: 'turn_result',
        requestId: message.requestId,
        sessionId: message.sessionId,
        turnId: message.turnId,
        status: 'cancelled',
        errorCode: 'TURN_CANCELLED',
        durationMs: 0,
      });
      return;
    }

    if (this.recentlyCancelledRequestIds.has(message.requestId)) {
      this.recentlyCancelledRequestIds.delete(message.requestId);
      this.wsClient.send({
        type: 'turn_result',
        requestId: message.requestId,
        sessionId: message.sessionId,
        turnId: message.turnId,
        status: 'cancelled',
        errorCode: 'TURN_CANCELLED',
        durationMs: 0,
      });
      return;
    }

    if (this.drainingForUpdate) {
      this.wsClient.send({
        type: 'turn_result',
        requestId: message.requestId,
        sessionId: message.sessionId,
        turnId: message.turnId,
        status: 'failed',
        error: `Runner "${this.config.runnerId}" is draining for an update and cannot accept new turns`,
        errorCode: 'RUNNER_DRAINING_FOR_UPDATE',
        durationMs: 0,
      });
      return;
    }

    const existingActive = this.activeTurns.get(message.turnId);
    if (existingActive) {
      if (existingActive.requestId === message.requestId) {
        this.wsClient.send({
          type: 'turn_result',
          requestId: message.requestId,
          sessionId: message.sessionId,
          turnId: message.turnId,
          status: 'failed',
          error: `Turn "${message.turnId}" is already executing on runner "${this.config.runnerId}"`,
          errorCode: 'DUPLICATE_TURN',
          durationMs: 0,
        });
        return;
      }

      // A newer dispatch attempt arrived for the same turnId (e.g. failover
      // after server-side timeout). Abort the prior attempt if still running
      // and wait up to a bounded grace window for its teardown to finish.
      existingActive.supersededOrTimedOut = true;
      if (!existingActive.controller.signal.aborted) {
        existingActive.controller.abort('Superseded by new dispatch attempt');
      }
      await Promise.race([
        existingActive.donePromise,
        new Promise<void>((resolve) => setTimeout(resolve, RunnerDaemon.SUPERSEDE_GRACE_MS)),
      ]);

      if (this.activeTurns.has(message.turnId)) {
        this.wsClient.send({
          type: 'turn_result',
          requestId: message.requestId,
          sessionId: message.sessionId,
          turnId: message.turnId,
          status: 'failed',
          error: `Turn "${message.turnId}" is already executing on runner "${this.config.runnerId}"`,
          errorCode: 'DUPLICATE_TURN',
          durationMs: 0,
        });
        return;
      }

      if (
        this.recentlyCancelledTurns.has(message.turnId) ||
        this.recentlyCancelledRequestIds.has(message.requestId)
      ) {
        this.recentlyCancelledTurns.delete(message.turnId);
        this.recentlyCancelledRequestIds.delete(message.requestId);
        this.wsClient.send({
          type: 'turn_result',
          requestId: message.requestId,
          sessionId: message.sessionId,
          turnId: message.turnId,
          status: 'cancelled',
          errorCode: 'TURN_CANCELLED',
          durationMs: 0,
        });
        return;
      }
    }

    if (this.activeTurns.size >= this.config.maxConcurrentTurns) {
      this.wsClient.send({
        type: 'turn_result',
        requestId: message.requestId,
        sessionId: message.sessionId,
        turnId: message.turnId,
        status: 'failed',
        error: `Runner "${this.config.runnerId}" at concurrency capacity (${this.config.maxConcurrentTurns})`,
        errorCode: 'RUNNER_AT_CAPACITY',
        durationMs: 0,
      });
      return;
    }

    const controller = new AbortController();
    const startedAt = Date.now();
    let resolveDone!: () => void;
    const donePromise = new Promise<void>((res) => {
      resolveDone = res;
    });
    const record: ActiveTurnRecord = {
      turnId: message.turnId,
      sessionId: message.sessionId,
      requestId: message.requestId,
      controller,
      startedAt,
      supersededOrTimedOut: false,
      donePromise,
      resolveDone,
    };
    this.activeTurns.set(message.turnId, record);
    this.onStateChange?.();

    if (message.computerUse === true) {
      this.activeComputerUseTurnIds.add(message.turnId);
      void this.reconcileKeepAwake();
      if (this.sessionMonitor.isSupported) {
        const locked = await this.sessionMonitor.isDesktopLocked().catch(() => false);
        if (locked) {
          this.wsClient.send({
            type: 'desktop_lock_alert',
            runnerId: this.config.runnerId,
            sessionId: message.sessionId,
            turnId: message.turnId,
            detail: 'Windows desktop session is locked',
            timestamp: new Date().toISOString(),
          });
        }
      }
    }

    const timeoutHandle =
      message.timeoutMs && message.timeoutMs > 0
        ? setTimeout(() => {
            controller.abort(`Turn timed out after ${message.timeoutMs}ms`);
          }, message.timeoutMs)
        : null;

    let emittedCancelledEvent = false;
    const onEvent: TurnEventCallback = (event) => {
      if (event.type === 'turn_cancelled') {
        emittedCancelledEvent = true;
      } else if (controller.signal.aborted) {
        // Drop trailing events emitted while the CLI subprocess is being
        // killed so nothing re-enters the stream after cancellation.
        return;
      }
      this.wsClient.send({
        type: 'turn_event',
        runnerId: this.config.runnerId,
        event,
      });
    };

    try {
      const cloneSource = message.repoRemoteUrl || message.repoLocalPath;
      const useDirectCheckout = message.useWorktrees === false && Boolean(cloneSource);
      const runTurnInsideLock = async () => {
        let resolvedWorktreePath = message.worktreePath;
        let resolvedBranchName = message.branchName ?? '';

        if (useDirectCheckout && cloneSource) {
          const repoSlug = deriveRepoSlug(cloneSource);
          const pat = message.githubPat ?? message.env?.AGENTMESH_GIT_PAT;
          if (this.autoPrepareWorktree) {
            const direct = await this.worktreeManager.ensureDirectCheckout({
              repoSlug,
              cloneUrl: cloneSource,
              baseBranch: message.baseBranch ?? 'main',
              pat,
            });
            resolvedWorktreePath = direct.worktreePath;
            resolvedBranchName = direct.branchName;
          } else {
            resolvedWorktreePath = this.worktreeManager.getDirectCheckoutPath(repoSlug);
            resolvedBranchName = message.baseBranch ?? resolvedBranchName;
          }
        } else if (this.autoPrepareWorktree) {
          if (cloneSource) {
            const repoSlug = deriveRepoSlug(cloneSource);
            const pat = message.githubPat ?? message.env?.AGENTMESH_GIT_PAT;
            const targetWorktreePath = await this.resolveExistingOrPersistentWorktreePath(
              message.sessionId,
              message.worktreePath,
            );
            const activeSessionIds = new Set<string>();
            for (const active of this.activeTurns.values()) {
              if (active.sessionId && active.sessionId !== message.sessionId) {
                activeSessionIds.add(active.sessionId);
              }
            }
            const wt = await this.worktreeManager.ensureWorktree({
              sessionId: message.sessionId,
              repoSlug,
              cloneUrl: cloneSource,
              baseBranch: message.baseBranch ?? 'main',
              branchName: message.branchName ?? `agentmesh/${message.sessionId.slice(0, 8)}`,
              worktreePath: targetWorktreePath,
              pat,
              ...(message.detachedHead !== undefined ? { detached: message.detachedHead } : {}),
              ...(message.startRef !== undefined ? { startRef: message.startRef } : {}),
              ...(message.forceDetachBranch !== undefined
                ? { forceDetachBranch: message.forceDetachBranch }
                : {}),
              activeSessionIds,
            });
            resolvedWorktreePath = wt.worktreePath;
            resolvedBranchName = wt.branchName;
          } else {
            // Repo-less session: prepare isolated scratch directory under workspacesRoot/scratch/<sessionId>
            const scratchDir = path.join(
              this.config.workspacesRoot,
              'scratch',
              sanitizeScratchSessionId(message.sessionId),
            );
            await fs.mkdir(scratchDir, { recursive: true });
            resolvedWorktreePath = scratchDir;
            resolvedBranchName = '';
          }
        }

        if (controller.signal.aborted) {
          throw new Error(
            typeof controller.signal.reason === 'string'
              ? controller.signal.reason
              : 'Turn cancelled before execution',
          );
        }

        const { githubPat: _omitPat, env: rawEnv, ...turnMessage } = message;
        let sanitizedEnv: Record<string, string> | undefined;
        if (rawEnv) {
          const { AGENTMESH_GIT_PAT: _omitEnvPat, ...restEnv } = rawEnv;
          sanitizedEnv = restEnv;
        }

        const execReq: TurnExecutionRequest = {
          ...turnMessage,
          ...(sanitizedEnv !== undefined ? { env: sanitizedEnv } : {}),
          worktreePath: resolvedWorktreePath,
          branchName: resolvedBranchName,
          runnerId: this.config.runnerId,
        };

        return this.turnExecutor.executeTurn(execReq, onEvent, controller.signal);
      };

      const runWithRepoLock = () =>
        useDirectCheckout && cloneSource
          ? this.withDirectRepoTurnLock(
              deriveRepoSlug(cloneSource),
              controller.signal,
              runTurnInsideLock,
            )
          : runTurnInsideLock();

      const outcome =
        message.computerUse === true
          ? await this.withDesktopTurnLock(controller.signal, runWithRepoLock)
          : await runWithRepoLock();
      const durationMs = Math.max(0, Date.now() - startedAt);
      const finalStatus = controller.signal.aborted ? 'cancelled' : outcome.status;

      // Flush CLI auth/conversation state to persistent STATE_ROOT immediately after turn execution
      await this.syncCliAuthStateImpl(
        this.config.stateRoot,
        undefined,
        this.getExtraStateDirs(),
      ).catch(() => undefined);

      // Detect OAuth token refreshes in active vault dir and write back to control plane
      if (this.config.authSyncEnabled) {
        const refreshed = await rehashAppliedVaultBundle(
          this.config.stateRoot,
          'harness',
          message.harness,
          message.cliProfile,
        ).catch(() => null);
        if (refreshed) {
          this.logger?.info?.(
            `[runner] Harness auth bundle refreshed (${message.harness}); emitting auth_vault_update reason=refresh`,
          );
          this.wsClient.send({
            type: 'auth_vault_update',
            runnerId: this.config.runnerId,
            reason: 'refresh',
            bundles: [refreshed],
            nonPortable: [],
            timestamp: new Date().toISOString(),
          });
        }
        // Companion (e.g. `aip`) invocations wrapped via commandPrefix rotate
        // their OAuth tokens in the vault's local .config dir too — sync those
        // back to the control plane so peer runners don't reuse a stale token.
        // Skip refresh on auth/offline/refusal failures so revoked state is
        // never fanned out to healthy peers.
        const isAuthOrTransportFailure =
          outcome.errorCode === 'auth_failed' ||
          outcome.errorCode === 'companion_offline' ||
          Boolean(
            outcome.error &&
              /\b(identity\s+request\s+(?:refused|unavailable)|credential\s+(?:revoked|invalid|expired|rejected|refused|unsafe|corrupt\s+storage)|refresh\s+token\s+(?:revoked|invalid|expired|rejected|refused))\b/i.test(
                outcome.error,
              ),
          );
        const turnCompanionBin = message.commandPrefix?.[0]?.trim();
        if (
          finalStatus === 'completed' &&
          turnCompanionBin &&
          !isAuthOrTransportFailure
        ) {
          const companionKeys = this.resolveCompanionVaultKeys(turnCompanionBin);
          if (companionKeys.length > 0) {
            await this.refreshAppliedCompanionBundles(companionKeys).catch(() => undefined);
          }
        }
      }

      if (finalStatus === 'cancelled' && !emittedCancelledEvent && !record.supersededOrTimedOut) {
        onEvent({
          type: 'turn_cancelled',
          sessionId: message.sessionId,
          turnId: message.turnId,
          reason:
            typeof controller.signal.reason === 'string'
              ? controller.signal.reason
              : outcome.error ?? 'Cancelled',
          timestamp: new Date().toISOString(),
        });
      }

      this.wsClient.send({
        type: 'turn_result',
        requestId: message.requestId,
        sessionId: message.sessionId,
        turnId: message.turnId,
        status: finalStatus,
        ...(outcome.finalText !== undefined ? { finalText: outcome.finalText } : {}),
        ...(outcome.externalSessionId !== undefined
          ? { externalSessionId: outcome.externalSessionId }
          : {}),
        ...(outcome.usage ? { usage: outcome.usage } : {}),
        ...(outcome.error !== undefined ? { error: outcome.error } : {}),
        ...(outcome.errorCode !== undefined ? { errorCode: outcome.errorCode } : {}),
        ...(outcome.httpStatus !== undefined ? { httpStatus: outcome.httpStatus } : {}),
        durationMs,
      });
    } catch (err) {
      const durationMs = Math.max(0, Date.now() - startedAt);
      const wasAborted = controller.signal.aborted;
      const errMessage = err instanceof Error ? err.message : String(err);

      await this.syncCliAuthStateImpl(
        this.config.stateRoot,
        undefined,
        this.getExtraStateDirs(),
      ).catch(() => undefined);

      if (wasAborted && !emittedCancelledEvent && !record.supersededOrTimedOut) {
        onEvent({
          type: 'turn_cancelled',
          sessionId: message.sessionId,
          turnId: message.turnId,
          reason:
            typeof controller.signal.reason === 'string'
              ? controller.signal.reason
              : errMessage,
          timestamp: new Date().toISOString(),
        });
      }

      this.wsClient.send({
        type: 'turn_result',
        requestId: message.requestId,
        sessionId: message.sessionId,
        turnId: message.turnId,
        status: wasAborted ? 'cancelled' : 'failed',
        error: wasAborted
          ? typeof controller.signal.reason === 'string'
            ? controller.signal.reason
            : errMessage
          : errMessage,
        errorCode: wasAborted
          ? 'TURN_CANCELLED'
          : err instanceof DirectCheckoutDirtyError || err instanceof WorktreeBranchLockedError
            ? err.code
            : 'TURN_EXECUTION_ERROR',
        durationMs,
      });
    } finally {
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
      }
      if (this.activeTurns.get(message.turnId) === record) {
        this.activeTurns.delete(message.turnId);
        this.onStateChange?.();
      }
      if (this.activeComputerUseTurnIds.delete(message.turnId)) {
        void this.reconcileKeepAwake();
      }
      record.resolveDone();
      if (this.activeTurns.size === 0) {
        this.harnessManager.notifyIdle();
      }
    }
  }

  private resolvePersistentWorktreePath(
    sessionId: string,
    requestedPath?: string | null,
  ): string {
    const trimmed = requestedPath?.trim();
    if (!trimmed) {
      return this.worktreeManager.getSessionWorktreePath(sessionId);
    }
    if (trimmed.startsWith('/worktrees/') || trimmed.startsWith('/workspaces/sessions/')) {
      return this.worktreeManager.getSessionWorktreePath(sessionId);
    }
    return path.resolve(trimmed);
  }

  private async resolveExistingOrPersistentWorktreePath(
    sessionId: string,
    requestedPath?: string | null,
  ): Promise<string> {
    const persistentPath = this.resolvePersistentWorktreePath(sessionId, requestedPath);
    try {
      await fs.access(persistentPath);
      return persistentPath;
    } catch {
      // Not yet present under workspacesRoot
    }

    const trimmed = requestedPath?.trim();
    if (trimmed) {
      const resolvedRaw = path.resolve(trimmed);
      if (resolvedRaw !== persistentPath) {
        try {
          await fs.access(resolvedRaw);
          return resolvedRaw;
        } catch {
          // Legacy ephemeral path also missing (e.g. after pod restart)
        }
      }
    }

    return persistentPath;
  }

  private async resolveWorktreeForOperation(options: {
    sessionId: string;
    requestedPath?: string | null;
    repoRemoteUrl?: string | null;
    baseBranch: string;
    branchName?: string | null;
    pat?: string;
    useWorktrees?: boolean;
  }): Promise<string> {
    if (options.useWorktrees === false && options.repoRemoteUrl) {
      const repoSlug = deriveRepoSlug(options.repoRemoteUrl);
      const directPath = this.worktreeManager.getDirectCheckoutPath(repoSlug);
      try {
        await fs.access(directPath);
        return directPath;
      } catch {
        if (this.autoPrepareWorktree) {
          const direct = await this.worktreeManager.ensureDirectCheckout({
            repoSlug,
            cloneUrl: options.repoRemoteUrl,
            baseBranch: options.baseBranch,
            pat: options.pat,
          });
          return direct.worktreePath;
        }
      }
      return directPath;
    }

    const targetPath = await this.resolveExistingOrPersistentWorktreePath(
      options.sessionId,
      options.requestedPath,
    );

    try {
      await fs.access(targetPath);
      return targetPath;
    } catch {
      // Worktree directory does not exist on disk yet (e.g. after runner pod restart)
    }

    if (this.autoPrepareWorktree && options.repoRemoteUrl) {
      const wt = await this.worktreeManager.ensureWorktree({
        sessionId: options.sessionId,
        repoSlug: deriveRepoSlug(options.repoRemoteUrl),
        cloneUrl: options.repoRemoteUrl,
        baseBranch: options.baseBranch,
        branchName:
          options.branchName?.trim() || `agentmesh/${options.sessionId.slice(0, 8)}`,
        worktreePath: targetPath,
        pat: options.pat,
      });
      return wt.worktreePath;
    }

    return targetPath;
  }

  private handleCancelTurn(message: ServerCancelTurnMessage): void {
    if (message.targetRequestId) {
      // Attempt-scoped cancel (e.g. server timeout): only abort if the active
      // dispatch matches targetRequestId, and never poison future failover
      // attempts that reuse the same turnId.
      this.rememberCancelledEntry(this.recentlyCancelledRequestIds, message.targetRequestId);
      const active = this.activeTurns.get(message.turnId);
      if (!active || active.requestId !== message.targetRequestId) {
        return;
      }
      active.supersededOrTimedOut = true;
      active.controller.abort(message.reason ?? 'Cancelled by server');
      return;
    }

    // Remember the cancellation even when the turn has not been dispatched
    // (or not yet registered) so `handleDispatchTurn` can short-circuit it.
    this.rememberCancelledEntry(this.recentlyCancelledTurns, message.turnId);
    const active = this.activeTurns.get(message.turnId);
    if (!active) {
      return;
    }
    active.controller.abort(message.reason ?? 'Cancelled by server');
  }

  private static readonly CANCELLED_TURN_TTL_MS = 60_000;
  private static readonly MAX_RECENTLY_CANCELLED_TURNS = 200;
  private static readonly SUPERSEDE_GRACE_MS = 10_000;

  private rememberCancelledEntry(map: Map<string, number>, key: string): void {
    const now = Date.now();
    for (const [id, ts] of map.entries()) {
      if (now - ts > RunnerDaemon.CANCELLED_TURN_TTL_MS) {
        map.delete(id);
      }
    }
    if (!map.has(key) && map.size >= RunnerDaemon.MAX_RECENTLY_CANCELLED_TURNS) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) {
        map.delete(oldest);
      }
    }
    map.set(key, now);
  }

  private async handleRequestDiff(message: ServerRequestDiffMessage): Promise<void> {
    try {
      const worktreePath = await this.resolveWorktreeForOperation({
        sessionId: message.sessionId,
        requestedPath: message.worktreePath,
        repoRemoteUrl: message.repoRemoteUrl,
        baseBranch: message.baseBranch,
        branchName: message.branchName,
        pat: message.githubPat,
        useWorktrees: message.useWorktrees,
      });
      const diff = await this.worktreeManager.getWorktreeDiff(
        worktreePath,
        message.baseBranch,
        {
          includeUntracked: message.includeUntracked,
          maxBytes: message.maxBytes,
        },
      );
      this.wsClient.send({
        type: 'diff_result',
        requestId: message.requestId,
        sessionId: message.sessionId,
        branchName: diff.branch,
        baseBranch: message.baseBranch,
        files: diff.filesChanged,
        patch: diff.unifiedDiff,
        truncated: diff.truncated,
      });
    } catch (err) {
      this.wsClient.send({
        type: 'diff_result',
        requestId: message.requestId,
        sessionId: message.sessionId,
        baseBranch: message.baseBranch,
        files: [],
        patch: '',
        truncated: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async handleRequestWorktreeCleanup(
    message: ServerRequestWorktreeCleanupMessage,
  ): Promise<void> {
    if (message.worktreePaths && message.worktreePaths.length > 0) {
      const removedPaths: string[] = [];
      const keptPaths: string[] = [];
      const errors: Array<{ path: string; error: string }> = [];

      const activePaths = new Set(
        Array.from(this.activeTurns.values()).map((t) =>
          this.worktreeManager.getSessionWorktreePath(t.sessionId),
        ),
      );

      for (const targetPath of message.worktreePaths) {
        const resolved = path.resolve(targetPath);
        if (activePaths.has(resolved)) {
          keptPaths.push(resolved);
          continue;
        }
        try {
          const removed = await this.worktreeManager.removeWorktreeByPath(resolved);
          if (removed) {
            removedPaths.push(resolved);
          } else {
            keptPaths.push(resolved);
          }
        } catch (err) {
          errors.push({
            path: resolved,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      this.wsClient.send({
        type: 'worktree_gc_result',
        requestId: message.requestId,
        removedPaths,
        keptPaths,
        errors,
      });
      return;
    }

    const activeSessionIds = Array.from(this.activeTurns.values()).map((t) => t.sessionId);
    const ttlHours = message.olderThanHours ?? this.config.worktreeTtlHours;
    const gcResult = await this.worktreeManager.gcWorktrees(activeSessionIds, ttlHours);
    this.wsClient.send({
      type: 'worktree_gc_result',
      requestId: message.requestId,
      removedPaths: gcResult.removedPaths,
      keptPaths: gcResult.keptPaths,
      errors: gcResult.errors,
    });
  }

  private async handleRequestShipAction(
    message: ServerRequestShipActionMessage,
  ): Promise<void> {
    const startedAt = Date.now();
    const controller = new AbortController();
    this.activeShipControllers.set(message.requestId, controller);

    try {
      const resolvedWorktreePath = await this.resolveWorktreeForOperation({
        sessionId: message.sessionId,
        requestedPath: message.worktreePath,
        repoRemoteUrl: message.repoRemoteUrl,
        baseBranch: message.baseBranch,
        branchName: message.branchName,
        pat: message.githubPat,
        useWorktrees: message.useWorktrees,
      });
      const outcome = await this.shipActionHandler(
        {
          ...message,
          worktreePath: resolvedWorktreePath,
        },
        this.worktreeManager,
        controller.signal,
      );
      this.wsClient.send({
        type: 'command_result',
        requestId: message.requestId,
        sessionId: message.sessionId,
        command: `ship:${message.action}`,
        exitCode: outcome.exitCode,
        stdout: outcome.stdout,
        stderr: outcome.stderr,
        durationMs: Math.max(0, Date.now() - startedAt),
        ...(outcome.error !== undefined ? { error: outcome.error } : {}),
      });
    } catch (err) {
      this.wsClient.send({
        type: 'command_result',
        requestId: message.requestId,
        sessionId: message.sessionId,
        command: `ship:${message.action}`,
        exitCode: 1,
        stdout: '',
        stderr: err instanceof Error ? err.message : String(err),
        durationMs: Math.max(0, Date.now() - startedAt),
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.activeShipControllers.delete(message.requestId);
    }
  }

  private async handlePrepareBranch(message: ServerPrepareBranchMessage): Promise<void> {
    try {
      const cloneSource = message.repoRemoteUrl || message.repoLocalPath;
      if (!cloneSource) {
        throw new Error('prepare_branch requires repoRemoteUrl or repoLocalPath');
      }

      if (message.useWorktrees === false) {
        try {
          const direct = await this.worktreeManager.ensureDirectCheckout({
            repoSlug: deriveRepoSlug(cloneSource),
            cloneUrl: cloneSource,
            baseBranch: message.baseBranch,
            pat: message.githubPat,
          });
          this.wsClient.send({
            type: 'branch_prepared_result',
            requestId: message.requestId,
            sessionId: message.sessionId,
            branchName: direct.branchName,
            worktreePath: direct.worktreePath,
            headCommit: direct.headCommit,
            dirtyWorktree: false,
          });
        } catch (err) {
          if (err instanceof DirectCheckoutDirtyError) {
            this.wsClient.send({
              type: 'branch_prepared_result',
              requestId: message.requestId,
              sessionId: message.sessionId,
              branchName: message.baseBranch,
              worktreePath: err.checkoutPath,
              dirtyWorktree: true,
            });
            return;
          }
          throw err;
        }
        return;
      }

      const targetWorktreePath = await this.resolveExistingOrPersistentWorktreePath(
        message.sessionId,
        message.worktreePath,
      );

      const result = await this.worktreeManager.rolloverToFreshBranch({
        sessionId: message.sessionId,
        repoSlug: deriveRepoSlug(cloneSource),
        cloneUrl: cloneSource,
        baseBranch: message.baseBranch,
        newBranchName: message.newBranchName,
        previousBranchName: message.previousBranchName,
        worktreePath: targetWorktreePath,
        pat: message.githubPat,
      });

      this.wsClient.send({
        type: 'branch_prepared_result',
        requestId: message.requestId,
        sessionId: message.sessionId,
        branchName: result.branchName,
        worktreePath: result.worktreePath,
        headCommit: result.headCommit,
        dirtyWorktree: result.dirtyWorktree,
      });
    } catch (err) {
      this.wsClient.send({
        type: 'branch_prepared_result',
        requestId: message.requestId,
        sessionId: message.sessionId,
        branchName: message.newBranchName,
        worktreePath: message.worktreePath,
        dirtyWorktree: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async handleSyncHarnesses(
    message: ServerSyncHarnessesMessage,
  ): Promise<void> {
    try {
      const outcome = await this.harnessManager.startSync({
        mode: message.mode,
        harnesses: message.harnesses,
        companionIds: message.companionIds,
        force: message.force,
        requestId: message.requestId,
      });
      this.wsClient.send({
        type: 'sync_harnesses_result',
        requestId: message.requestId,
        runnerId: this.config.runnerId,
        ok: outcome.ok,
        accepted: outcome.accepted,
        deferred: outcome.deferred,
        status: outcome.status,
        ...(outcome.capabilities ? { capabilities: outcome.capabilities } : {}),
        ...(outcome.error ? { error: outcome.error } : {}),
      });
    } catch (err) {
      this.wsClient.send({
        type: 'sync_harnesses_result',
        requestId: message.requestId,
        runnerId: this.config.runnerId,
        ok: false,
        accepted: false,
        deferred: false,
        status: this.harnessManager.getStatus(),
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async handleSyncCompanions(
    message: ServerSyncCompanionsMessage,
  ): Promise<void> {
    this.syncedCompanions = message.companions;
    if (!this.config.allowDbCompanions) {
      return;
    }

    const extraDirs = this.getExtraStateDirs();
    if (extraDirs.length > 0) {
      await this.restoreExtraStateDirsImpl(this.config.stateRoot, extraDirs).catch(() => undefined);
    }

    const companionIds = message.companions.map((c) => c.id);
    if (companionIds.length > 0) {
      this.harnessManager.resetCompanionSkippedStates(companionIds);
      void this.harnessManager
        .startSync({
          mode: 'ensure_missing',
          companionIds,
          force: false,
        })
        .catch(() => undefined);
    }
  }

  private async handleInstallCompanion(
    message: ServerInstallCompanionMessage,
  ): Promise<void> {
    if (!this.config.allowDbCompanions) {
      this.wsClient.send({
        type: 'install_companion_result',
        requestId: message.requestId,
        runnerId: this.config.runnerId,
        companionId: message.companionId,
        ok: false,
        exitCode: 1,
        output: '',
        error: 'DB companion installation is disabled on this runner (ALLOW_DB_COMPANIONS=false)',
      });
      return;
    }

    if (!this.isBinaryPermittedForCompanion(message.binary)) {
      this.wsClient.send({
        type: 'install_companion_result',
        requestId: message.requestId,
        runnerId: this.config.runnerId,
        companionId: message.companionId,
        ok: false,
        exitCode: 1,
        output: '',
        error: `Companion binary "${message.binary}" is not permitted by runner ALLOWED_WRAPPER_BINARIES`,
      });
      return;
    }

    const requiredLabels = (message.requiredRunnerLabels ?? []).map((l) => l.trim()).filter(Boolean);
    if (requiredLabels.length > 0) {
      const labelSet = new Set(this.effectiveLabels.map((l) => l.trim().toLowerCase()).filter(Boolean));
      const missing = requiredLabels.filter((req) => !labelSet.has(req.toLowerCase()));
      if (missing.length > 0) {
        this.wsClient.send({
          type: 'install_companion_result',
          requestId: message.requestId,
          runnerId: this.config.runnerId,
          companionId: message.companionId,
          ok: false,
          skipped: true,
          exitCode: 0,
          output: '',
          error: `Skipped: runner missing required labels (${missing.join(', ')})`,
        });
        return;
      }
    }

    if (this.installingCompanions.has(message.companionId)) {
      this.wsClient.send({
        type: 'install_companion_result',
        requestId: message.requestId,
        runnerId: this.config.runnerId,
        companionId: message.companionId,
        ok: false,
        exitCode: 1,
        output: '',
        error: `Companion "${message.name}" is already being installed`,
      });
      return;
    }

    this.installingCompanions.add(message.companionId);
    try {
      const wasAvailable = await this.isCompanionBinaryAvailableImpl(
        message.binary,
        process.env,
      ).catch(() => false);
      const res = await this.installCompanionImpl({
        name: message.name,
        binary: message.binary,
        installCommand: message.installCommand,
        installCommandWindows: message.installCommandWindows,
        stateRoot: this.config.stateRoot,
        stateDirs: message.stateDirs,
        baseEnv: process.env,
      });
      if (res.ok) {
        await this.refreshCapabilities(true).catch(() => undefined);
      }
      await this.harnessManager
        .recordManualCompanionOutcome(
          { id: message.companionId, name: message.name },
          res,
          wasAvailable,
        )
        .catch(() => undefined);
      this.wsClient.send({
        type: 'install_companion_result',
        requestId: message.requestId,
        runnerId: this.config.runnerId,
        companionId: message.companionId,
        ok: res.ok,
        ...(res.skipped !== undefined ? { skipped: res.skipped } : {}),
        ...(res.unreachable !== undefined ? { unreachable: res.unreachable } : {}),
        exitCode: res.exitCode,
        output: res.output,
        ...(res.error ? { error: res.error } : {}),
      });
    } catch (err) {
      this.wsClient.send({
        type: 'install_companion_result',
        requestId: message.requestId,
        runnerId: this.config.runnerId,
        companionId: message.companionId,
        ok: false,
        exitCode: 1,
        output: '',
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.installingCompanions.delete(message.companionId);
    }
  }

  private async handleCliAuthStatusRequest(
    message: ServerCliAuthStatusRequestMessage,
  ): Promise<void> {
    try {
      const dbCompanions = message.companions ?? this.syncedCompanions;
      if (message.companions) {
        this.syncedCompanions = message.companions;
      }

      const binaryOverrides = this.getHarnessBinaryOverrides();
      const [statuses, companions] = await Promise.all([
        this.checkCliAuthStatusImpl({
          harnesses: message.harnesses,
          cliProfile: message.cliProfile,
          stateRoot: this.config.stateRoot,
          binaryOverrides,
        }),
        this.checkCompanionsAuthStatusImpl({
          dbCompanions: this.config.allowDbCompanions ? dbCompanions : [],
          stateRoot: this.config.authSyncEnabled ? this.config.stateRoot : undefined,
          baseEnv: process.env,
        }),
      ]);

      const primaryCompanion = companions[0];
      this.wsClient.send({
        type: 'cli_auth_status_result',
        requestId: message.requestId,
        statuses,
        ...(primaryCompanion ? { companion: primaryCompanion } : {}),
        companions,
      });

      // The companion auth checks above run `<companion> status` with
      // XDG_CONFIG_HOME pointed at the local vault dir; aip may have rotated
      // its refresh token there. Push any rotation back to the control plane,
      // skipping companions that failed auth or are unavailable so revoked
      // state is never fanned out to peers.
      const healthyCompanionKeys = companions
        .filter((c) => c.available && c.authenticated === true)
        .flatMap((c) => [c.id, c.name, c.binary].filter((v): v is string => Boolean(v?.trim())));
      if (healthyCompanionKeys.length > 0) {
        await this.refreshAppliedCompanionBundles(healthyCompanionKeys).catch(() => undefined);
      }
    } catch (err) {
      this.wsClient.send({
        type: 'cli_auth_status_result',
        requestId: message.requestId,
        statuses: [],
        companions: [],
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async handleDiscoverModelsRequest(
    message: ServerDiscoverModelsRequestMessage,
  ): Promise<void> {
    try {
      const modelsCmdBin =
        message.modelsCommand?.[0]?.trim() || message.companionName?.trim();
      const companionVaultKeys = modelsCmdBin
        ? this.resolveCompanionVaultKeys(modelsCmdBin)
        : undefined;
      const result = await this.discoverCliModelsImpl({
        harness: message.harness,
        cliProfile: message.cliProfile,
        baseUrl: message.baseUrl,
        apiKey: message.apiKey,
        modelsCommand: message.modelsCommand,
        companionName: message.companionName,
        companionLinked: message.companionLinked,
        companionVaultKeys,
        allowedWrapperBinaries: this.getEffectiveAllowedWrapperBinaries(),
        stateRoot: this.config.stateRoot,
        binaryOverrides: this.getHarnessBinaryOverrides(),
      });
      this.wsClient.send({
        type: 'discover_models_result',
        requestId: message.requestId,
        harness: message.harness,
        models: result.models,
        requiresAuth: result.requiresAuth,
        ...(result.detail !== undefined ? { detail: result.detail } : {}),
      });

      // `<companion> models` runs against the local vault .config dir; sync any
      // in-place token rotation back to the control plane, skipping auth failures.
      if (
        companionVaultKeys &&
        companionVaultKeys.length > 0 &&
        !result.requiresAuth
      ) {
        await this.refreshAppliedCompanionBundles(companionVaultKeys).catch(() => undefined);
      }
    } catch (err) {
      this.wsClient.send({
        type: 'discover_models_result',
        requestId: message.requestId,
        harness: message.harness,
        models: [],
        requiresAuth: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async handleProviderQuotaRequest(
    message: ServerProviderQuotaRequestMessage,
  ): Promise<void> {
    try {
      const snapshots = await this.probeProviderQuotasImpl({
        targets: message.targets,
        stateRoot: this.config.stateRoot,
        allowedWrapperBinaries: this.getEffectiveAllowedWrapperBinaries(),
        resolveCompanionVaultKeys: (binary) => this.resolveCompanionVaultKeys(binary),
      });
      this.wsClient.send({
        type: 'provider_quota_result',
        requestId: message.requestId,
        snapshots,
      });

      // Companion-backed quota probes read the local vault .config dir; sync
      // any in-place token rotation back to the control plane, skipping any
      // snapshots that reported auth or availability errors.
      const quotaErrorRe =
        /\b(401|403|unauthorized|not\s+logged\s+in|login\s+required|identity\s+request\s+(?:refused|unavailable)|credential\s+(?:revoked|invalid|expired|rejected|refused|unsafe|corrupt\s+storage)|refresh\s+token\s+(?:revoked|invalid|expired|rejected|refused))\b/i;
      const targetByProviderId = new Map(
        message.targets.map((target) => [target.providerId, target]),
      );
      const healthyQuotaCompanionKeys = new Set<string>();
      for (const snapshot of snapshots) {
        if (!snapshot.providerId) continue;
        if (snapshot.error && quotaErrorRe.test(snapshot.error)) {
          continue;
        }
        const target = targetByProviderId.get(snapshot.providerId);
        const bin =
          target?.quotaCommand?.[0]?.trim() || target?.commandPrefix?.[0]?.trim();
        if (!bin) continue;
        for (const key of this.resolveCompanionVaultKeys(bin)) {
          healthyQuotaCompanionKeys.add(key);
        }
      }
      if (healthyQuotaCompanionKeys.size > 0) {
        await this.refreshAppliedCompanionBundles(
          Array.from(healthyQuotaCompanionKeys),
        ).catch(() => undefined);
      }
    } catch (err) {
      this.wsClient.send({
        type: 'provider_quota_result',
        requestId: message.requestId,
        snapshots: [],
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async handleListSkillsRequest(
    message: ServerListSkillsRequestMessage,
  ): Promise<void> {
    try {
      const skills = await this.discoverRunnerSkillsImpl({
        stateRoot: this.config.stateRoot,
      });
      this.wsClient.send({
        type: 'list_skills_result',
        requestId: message.requestId,
        skills,
      });
    } catch (err) {
      this.wsClient.send({
        type: 'list_skills_result',
        requestId: message.requestId,
        skills: [],
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async handleRepoListFilesRequest(
    message: Extract<ServerToRunnerMessage, { type: 'repo_list_files_request' }>,
  ): Promise<void> {
    const result = await listRepoFiles(this.worktreeManager, {
      repoSlug: message.repoSlug,
      cloneUrl: message.cloneUrl,
      defaultBranch: message.defaultBranch,
      githubPat: message.githubPat,
      path: message.path,
      ref: message.ref,
      maxDepth: message.maxDepth,
      maxEntries: message.maxEntries,
    });
    this.wsClient.send({
      type: 'repo_list_files_result',
      requestId: message.requestId,
      ...result,
    });
  }

  private async handleRepoReadFileRequest(
    message: Extract<ServerToRunnerMessage, { type: 'repo_read_file_request' }>,
  ): Promise<void> {
    const result = await readRepoFile(this.worktreeManager, {
      repoSlug: message.repoSlug,
      cloneUrl: message.cloneUrl,
      defaultBranch: message.defaultBranch,
      githubPat: message.githubPat,
      path: message.path,
      ref: message.ref,
      startLine: message.startLine,
      endLine: message.endLine,
      maxBytes: message.maxBytes,
    });
    this.wsClient.send({
      type: 'repo_read_file_result',
      requestId: message.requestId,
      ...result,
    });
  }

  private async handleTestMcpServerRequest(
    message: ServerTestMcpServerRequestMessage,
  ): Promise<void> {
    // The probe runs against the real resolved spec (decrypted env/headers
    // included); secret values are never logged or echoed back.
    const result = await testMcpServerConnection({
      spec: message.spec,
      timeoutMs: message.timeoutMs,
    });
    this.wsClient.send({
      type: 'test_mcp_server_result',
      requestId: message.requestId,
      ok: result.ok,
      latencyMs: result.latencyMs,
      toolCount: result.toolCount,
      tools: result.tools,
      error: result.error ?? null,
    });
  }

  private async handleNpxSkillInstallRequest(
    message: ServerNpxSkillInstallRequestMessage,
  ): Promise<void> {
    try {
      const result = await runNpxSkillInstall({
        args: message.args,
        stateRoot: this.config.stateRoot,
        baseEnv: process.env,
        timeoutMs: message.timeoutMs,
      });
      this.wsClient.send({
        type: 'npx_skill_install_result',
        requestId: message.requestId,
        ok: result.ok,
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
        skills: result.skills,
        error: result.error ?? null,
      });
    } catch (err) {
      this.wsClient.send({
        type: 'npx_skill_install_result',
        requestId: message.requestId,
        ok: false,
        exitCode: 1,
        stdout: '',
        stderr: '',
        skills: [],
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async handleNpxSkillHarvestRequest(
    message: ServerNpxSkillHarvestRequestMessage,
  ): Promise<void> {
    const workspace = this.npxStagingRegistry.get(message.stagingId);
    if (!workspace) {
      this.wsClient.send({
        type: 'npx_skill_install_result',
        requestId: message.requestId,
        ok: false,
        exitCode: 1,
        stdout: '',
        stderr: '',
        skills: [],
        stagingId: message.stagingId,
        error: `Staging workspace "${message.stagingId}" not found or expired.`,
      });
      return;
    }

    try {
      const skills = await harvestSkillsFromStaging(workspace.stagingDir);
      this.wsClient.send({
        type: 'npx_skill_install_result',
        requestId: message.requestId,
        ok: true,
        exitCode: 0,
        stdout: '',
        stderr: '',
        skills,
        stagingId: message.stagingId,
        error: null,
      });
    } catch (err) {
      this.wsClient.send({
        type: 'npx_skill_install_result',
        requestId: message.requestId,
        ok: false,
        exitCode: 1,
        stdout: '',
        stderr: '',
        skills: [],
        stagingId: message.stagingId,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      if (message.cleanup !== false) {
        await this.npxStagingRegistry.delete(message.stagingId);
      }
    }
  }

  private async handleSkillsSyncAssets(message: ServerSkillsSyncAssetsMessage): Promise<void> {
    try {
      await syncSkillAssetsToStateRoot(
        this.config.stateRoot,
        message.packages,
        message.removeSlugs ?? [],
      );
    } catch (err) {
      this.logger?.warn?.(
        `[runner] Failed to sync skill assets: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private async handleTerminalOpen(message: ServerTerminalOpenMessage): Promise<void> {
    try {
      const rawCwd = message.cwd?.trim();
      const cwd = rawCwd
        ? await this.resolveExistingOrPersistentWorktreePath(message.sessionId, rawCwd)
        : this.config.workspacesRoot;
      if (!rawCwd) {
        await fs.mkdir(cwd, { recursive: true });
      }

      const callbacks = {
        onOutput: (terminalId: string, sessionId: string, data: string) => {
          this.wsClient.send({
            type: 'terminal_output',
            terminalId,
            sessionId,
            data,
          });
        },
        onExit: (
          terminalId: string,
          sessionId: string,
          exitCode: number | null,
          signal: string | null,
        ) => {
          this.wsClient.send({
            type: 'terminal_exit',
            terminalId,
            sessionId,
            exitCode,
            signal,
          });
        },
      };

      if (message.target === 'npx_skill_install') {
        const npxArgs = message.npxArgs;
        if (!npxArgs || npxArgs.length === 0) {
          throw new Error('npxArgs are required for npx_skill_install terminal sessions');
        }
        validateNpxSkillArgs(npxArgs);
        const npxBinary = await findExecutableInPath('npx', { baseEnv: process.env });
        if (!npxBinary) {
          throw new Error('npx is not installed or not available on PATH on this runner.');
        }
        const workspace = await createNpxStagingWorkspace({
          stagingId: message.npxStagingId,
          stateRoot: this.config.stateRoot,
        });
        this.npxStagingRegistry.set(workspace);
        this.terminalNpxStagingIds.set(message.terminalId, workspace.stagingId);
        const npxCallbacks = {
          onOutput: callbacks.onOutput,
          onExit: (
            terminalId: string,
            sessionId: string,
            exitCode: number | null,
            signal: string | null,
          ) => {
            const trackedStagingId = this.terminalNpxStagingIds.get(terminalId);
            if (trackedStagingId) {
              this.terminalNpxStagingIds.delete(terminalId);
              if (exitCode !== 0) {
                void this.npxStagingRegistry.delete(trackedStagingId);
              }
            }
            callbacks.onExit(terminalId, sessionId, exitCode, signal);
          },
        };
        try {
          const env = buildNpxSkillEnv({
            homeDir: workspace.homeDir,
            npmCacheDir: workspace.npmCacheDir,
            baseEnv: process.env,
            interactive: true,
          });
          const spawnSpec = resolveNpxSpawnCommand(npxBinary, npxArgs, env);
          await this.terminalManager.open(
            {
              terminalId: message.terminalId,
              sessionId: message.sessionId,
              cwd: workspace.workspaceDir,
              bypassAllowedRoot: true,
              cols: message.cols,
              rows: message.rows,
              command: spawnSpec.command,
              args: spawnSpec.args,
              env,
              pty: message.pty ?? true,
            },
            npxCallbacks,
          );
        } catch (err) {
          this.terminalNpxStagingIds.delete(message.terminalId);
          await this.npxStagingRegistry.delete(workspace.stagingId);
          throw err;
        }
      } else if (message.cliLoginHarness) {
        const launchSpec = await this.buildCliLoginLaunchSpecImpl({
          harness: message.cliLoginHarness,
          cliProfile: message.cliProfile,
          reauthenticate: message.reauthenticate,
          stateRoot: this.config.stateRoot,
          baseEnv: process.env,
          binaryOverrides: this.getHarnessBinaryOverrides(),
        });
        await this.terminalManager.open(
          {
            terminalId: message.terminalId,
            sessionId: message.sessionId,
            cwd: launchSpec.cwd ?? cwd,
            bypassAllowedRoot: Boolean(launchSpec.cwd),
            cols: message.cols,
            rows: message.rows,
            command: launchSpec.command,
            args: launchSpec.args,
            env: launchSpec.env,
            pty: message.pty ?? true,
            onAfterExit: async (exitCode, signal) => {
              try {
                await launchSpec.cleanup?.();
              } finally {
                if (exitCode === 0 && !signal) {
                  await this.syncCliAuthStateImpl(this.config.stateRoot);
                  if (this.config.authSyncEnabled && message.cliLoginHarness) {
                    await this.captureAndEmitLoginBundle(
                      'harness',
                      message.cliLoginHarness,
                      message.cliProfile,
                      launchSpec.env,
                    );
                  }
                } else {
                  this.logger?.info?.(
                    `[runner] Skipping post-login auth capture (exitCode=${exitCode}, signal=${signal ?? 'none'})`,
                  );
                }
              }
            },
          },
          callbacks,
        );
      } else if (message.cliLoginCompanion) {
        if (!this.config.allowDbCompanions) {
          throw new Error(
            'DB companion login is disabled on this runner (ALLOW_DB_COMPANIONS=false)',
          );
        }
        const loginCommand = message.cliLoginCommand;
        if (!loginCommand || loginCommand.length === 0) {
          throw new Error('Companion login command is required');
        }
        const loginBin = loginCommand[0];
        if (!loginBin || !this.isBinaryPermittedForCompanion(loginBin)) {
          throw new Error(
            `Companion login binary "${loginBin ?? ''}" is not permitted by runner ALLOWED_WRAPPER_BINARIES`,
          );
        }
        await tightenAipCredentialDirs(process.env);
        const resolvedLoginBin =
          (await findExecutableInPath(loginBin, { baseEnv: process.env })) ?? loginBin;
        const launchSpec = this.buildCompanionLoginLaunchSpecImpl({
          loginCommand,
          resolvedBinary: resolvedLoginBin,
          baseEnv: process.env,
        });
        await tightenAipCredentialDirs(launchSpec.env);
        const matchedCompanion =
          (message.cliLoginCompanionId
            ? this.syncedCompanions.find((c) => c.id === message.cliLoginCompanionId)
            : undefined) ??
          this.syncedCompanions.find((c) => c.binary === loginBin || c.name === loginBin);
        const companionBinary = matchedCompanion?.binary ?? loginBin;
        const normalizedCompanionBin = stripWindowsExecutableExtension(
          path.basename(companionBinary.trim()),
        ).toLowerCase();
        if (normalizedCompanionBin === 'aip') {
          const mirrorOpts = this.getAuthVaultMirrorOptions();
          const quarantineEnvOpts =
            this.authVaultMirrorOptions !== undefined
              ? mirrorOpts
              : {
                  platform: mirrorOpts.platform ?? process.platform,
                  appDataDir: launchSpec.env.APPDATA ?? mirrorOpts.appDataDir,
                  xdgConfigHome: launchSpec.env.XDG_CONFIG_HOME ?? mirrorOpts.xdgConfigHome,
                  homeDir: launchSpec.env.HOME ?? mirrorOpts.homeDir,
                };
          const quarantined = await quarantineCorruptAipSessionFiles({
            stateRoot: this.config.stateRoot,
            companionKeys: this.resolveCompanionVaultKeys(companionBinary),
            ...quarantineEnvOpts,
          }).catch(() => ({ quarantinedPaths: [], reasons: [] }));
          if (quarantined.quarantinedPaths.length > 0) {
            this.logger?.warn?.(
              `[runner] Quarantined ${quarantined.quarantinedPaths.length} corrupt aip session file(s) before login: ${quarantined.reasons.join('; ')}`,
            );
            callbacks.onOutput(
              message.terminalId,
              message.sessionId,
              `[agentmesh] Cleared corrupt aip credential storage before login (${quarantined.reasons[0]}).\r\n`,
            );
          }
        }
        const loginCompanionStateDirs = this.getEffectiveCompanionStateDirs(
          message.companionStateDirs ?? matchedCompanion?.stateDirs,
          companionBinary,
        );
        const extraStateDirs = this.getExtraStateDirs(loginCompanionStateDirs);
        await this.terminalManager.open(
          {
            terminalId: message.terminalId,
            sessionId: message.sessionId,
            cwd,
            cols: message.cols,
            rows: message.rows,
            command: launchSpec.command,
            args: launchSpec.args,
            env: launchSpec.env,
            pty: message.pty ?? true,
            onAfterExit: async (exitCode, signal) => {
              try {
                await launchSpec.cleanup?.();
              } finally {
                if (exitCode === 0 && !signal) {
                  await this.syncCliAuthStateImpl(
                    this.config.stateRoot,
                    undefined,
                    extraStateDirs,
                  );
                  if (
                    this.config.authSyncEnabled &&
                    message.cliLoginCompanionId &&
                    loginCompanionStateDirs.length > 0
                  ) {
                    await this.captureAndEmitLoginBundle(
                      'companion',
                      message.cliLoginCompanionId,
                      '',
                      launchSpec.env,
                      loginCompanionStateDirs,
                      companionBinary,
                    );
                  }
                } else {
                  this.logger?.info?.(
                    `[runner] Skipping post-login companion auth capture (exitCode=${exitCode}, signal=${signal ?? 'none'})`,
                  );
                }
              }
            },
          },
          callbacks,
        );
      } else {
        await this.terminalManager.open(
          {
            terminalId: message.terminalId,
            sessionId: message.sessionId,
            cwd,
            cols: message.cols,
            rows: message.rows,
            shell: message.shell,
            pty: message.pty,
          },
          callbacks,
        );
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      this.wsClient.send({
        type: 'terminal_output',
        terminalId: message.terminalId,
        sessionId: message.sessionId,
        data: `[failed to open terminal: ${detail}]\r\n`,
      });
      this.wsClient.send({
        type: 'terminal_exit',
        terminalId: message.terminalId,
        sessionId: message.sessionId,
        exitCode: 1,
        signal: null,
      });
    }
  }

  private handleTerminalInput(message: ServerTerminalInputMessage): void {
    if (message.cols && message.rows) {
      this.terminalManager.resize(message.terminalId, message.cols, message.rows);
    }
    if (message.data.length > 0) {
      this.terminalManager.write(message.terminalId, message.data);
    }
  }

  private async handleTerminalClose(message: ServerTerminalCloseMessage): Promise<void> {
    const stagingId = this.terminalNpxStagingIds.get(message.terminalId);
    this.terminalNpxStagingIds.delete(message.terminalId);
    await this.terminalManager.close(
      message.terminalId,
      message.signal as NodeJS.Signals | undefined,
    );
    if (stagingId) {
      await this.npxStagingRegistry.delete(stagingId);
    }
  }

  private async handleAuthVaultSync(
    message: Extract<ServerToRunnerMessage, { type: 'auth_vault_sync' }>,
  ): Promise<void> {
    const results: Array<{
      key: string;
      status: 'applied' | 'deleted' | 'skipped' | 'error';
      error?: string | null;
    }> = [];

    if (!this.config.authSyncEnabled) {
      for (const bundle of message.upserts) {
        results.push({
          key: formatAuthVaultBundleKey(bundle.scopeType, bundle.scopeKey, bundle.cliProfile),
          status: 'skipped',
          error: 'AGENTMESH_AUTH_SYNC=false on this runner',
        });
      }
      for (const del of message.deletes) {
        results.push({
          key: formatAuthVaultBundleKey(del.scopeType, del.scopeKey, del.cliProfile),
          status: 'skipped',
          error: 'AGENTMESH_AUTH_SYNC=false on this runner',
        });
      }
      this.wsClient.send({
        type: 'auth_vault_sync_ack',
        runnerId: this.config.runnerId,
        ...(message.requestId ? { requestId: message.requestId } : {}),
        appliedHashes: {},
        results,
        timestamp: new Date().toISOString(),
      });
      return;
    }

    if (message.authoritativeKeys !== undefined) {
      this.authoritativeVaultKeys = new Set(message.authoritativeKeys);
      this.resolveInitialAuthSyncWaiters();
    }

    for (const bundle of message.upserts) {
      const key = formatAuthVaultBundleKey(bundle.scopeType, bundle.scopeKey, bundle.cliProfile);
      try {
        await this.withAuthScopeLock(key, async () => {
          await applyAuthVaultBundle(
            this.config.stateRoot,
            bundle,
            this.getAuthVaultMirrorOptions(),
          );
        });
        this.lastAuthSyncErrors.delete(key);
        results.push({ key, status: 'applied' });
      } catch (err) {
        const errorText = err instanceof Error ? err.message : String(err);
        this.lastAuthSyncErrors.set(key, errorText);
        results.push({
          key,
          status: 'error',
          error: errorText,
        });
      }
    }

    for (const del of message.deletes) {
      const key = formatAuthVaultBundleKey(del.scopeType, del.scopeKey, del.cliProfile);
      try {
        await this.withAuthScopeLock(key, async () => {
          await removeAuthVaultBundle(
            this.config.stateRoot,
            del.scopeType,
            del.scopeKey,
            del.cliProfile,
            this.getAuthVaultMirrorOptions(),
          );
        });
        this.lastAuthSyncErrors.delete(key);
        results.push({ key, status: 'deleted' });
      } catch (err) {
        const errorText = err instanceof Error ? err.message : String(err);
        this.lastAuthSyncErrors.set(key, errorText);
        results.push({
          key,
          status: 'error',
          error: errorText,
        });
      }
    }

    const [appliedHashes, appliedVersions] = await Promise.all([
      readAuthVaultHashes(this.config.stateRoot).catch(() => ({})),
      readAuthVaultVersions(this.config.stateRoot).catch(() => ({})),
    ]);
    const syncErrors = Object.fromEntries(this.lastAuthSyncErrors.entries());
    this.wsClient.send({
      type: 'auth_vault_sync_ack',
      runnerId: this.config.runnerId,
      ...(message.requestId ? { requestId: message.requestId } : {}),
      appliedHashes,
      appliedVersions,
      syncErrors,
      results,
      timestamp: new Date().toISOString(),
    });
  }

  private async handleAuthVaultCaptureRequest(
    message: Extract<ServerToRunnerMessage, { type: 'auth_vault_capture_request' }>,
  ): Promise<void> {
    if (!this.config.authSyncEnabled) {
      this.wsClient.send({
        type: 'auth_vault_update',
        runnerId: this.config.runnerId,
        requestId: message.requestId,
        reason: 'capture',
        bundles: [],
        nonPortable: [],
        timestamp: new Date().toISOString(),
      });
      return;
    }

    const bundles: AuthVaultBundlePayload[] = [];
    const nonPortable: Array<{
      scopeType: 'harness' | 'companion';
      scopeKey: string;
      cliProfile: string;
      detail: string;
    }> = [];

    const targets =
      message.targets && message.targets.length > 0
        ? message.targets
        : await this.buildDefaultCaptureTargets();

    for (const target of targets) {
      try {
        if (target.scopeType === 'harness') {
          const parsedHarness = HarnessTypeSchema.safeParse(target.scopeKey);
          if (!parsedHarness.success) continue;
          const res = await extractHarnessAuthBundle({
            harness: parsedHarness.data,
            cliProfile: target.cliProfile,
            stateRoot: this.config.stateRoot,
          });
          if (res.ok) {
            await applyAuthVaultBundle(
              this.config.stateRoot,
              res.bundle,
              this.getAuthVaultMirrorOptions(),
            ).catch(() => undefined);
            bundles.push(res.bundle);
          } else if (!res.portable) {
            nonPortable.push({
              scopeType: 'harness',
              scopeKey: parsedHarness.data,
              cliProfile: target.cliProfile ?? '',
              detail: res.detail,
            });
          }
        } else {
          const companion = this.syncedCompanions.find(
            (c) => c.id === target.scopeKey || c.name === target.scopeKey,
          );
          const stateDirs = this.getEffectiveCompanionStateDirs(
            target.stateDirs ?? companion?.stateDirs,
            companion?.binary,
          );
          if (stateDirs.length === 0) continue;
          const mirrorOpts = this.getAuthVaultMirrorOptions();
          const res = await extractCompanionAuthBundle({
            scopeKey: target.scopeKey,
            stateDirs,
            stateRoot: this.config.stateRoot,
            binary: companion?.binary,
            sourcePreference: target.forceSource ?? 'native',
            xdgConfigHome: mirrorOpts.xdgConfigHome,
            homeDir: mirrorOpts.homeDir,
            platform: mirrorOpts.platform ?? process.platform,
            appDataDir: mirrorOpts.appDataDir,
          });
          if (res.ok) {
            await applyAuthVaultBundle(
              this.config.stateRoot,
              res.bundle,
              this.getAuthVaultMirrorOptions(),
            ).catch(() => undefined);
            bundles.push(res.bundle);
          }
        }
      } catch {
        // ignore individual target extraction failures during bulk capture
      }
    }

    this.wsClient.send({
      type: 'auth_vault_update',
      runnerId: this.config.runnerId,
      requestId: message.requestId,
      reason: 'capture',
      bundles,
      nonPortable,
      timestamp: new Date().toISOString(),
    });
  }

  private async buildDefaultCaptureTargets(): Promise<
    Array<{
      scopeType: 'harness' | 'companion';
      scopeKey: string;
      cliProfile: string;
      stateDirs?: string[];
      forceSource?: 'native' | 'vault';
    }>
  > {
    const targets: Array<{
      scopeType: 'harness' | 'companion';
      scopeKey: string;
      cliProfile: string;
      stateDirs?: string[];
      forceSource?: 'native' | 'vault';
    }> = [];

    for (const harness of HarnessTypeSchema.options) {
      targets.push({
        scopeType: 'harness',
        scopeKey: harness,
        cliProfile: '',
      });
      const harnessProfilesDir = path.join(this.config.stateRoot, harness);
      try {
        const entries = await fs.readdir(harnessProfilesDir, { withFileTypes: true });
        for (const entry of entries) {
          if (!entry.isDirectory()) continue;
          if (entry.name.startsWith('.')) continue;
          targets.push({
            scopeType: 'harness',
            scopeKey: harness,
            cliProfile: entry.name,
          });
        }
      } catch {
        // no profile directory for this harness
      }
    }

    for (const companion of this.syncedCompanions) {
      const stateDirs = this.getEffectiveCompanionStateDirs(
        companion.stateDirs,
        companion.binary,
      );
      if (stateDirs.length > 0) {
        targets.push({
          scopeType: 'companion',
          scopeKey: companion.id,
          cliProfile: '',
          stateDirs,
        });
      }
    }

    return targets;
  }

  private async captureAndEmitLoginBundle(
    scopeType: 'harness' | 'companion',
    scopeKey: string,
    cliProfile: string | null | undefined,
    loginEnv: NodeJS.ProcessEnv,
    companionStateDirs?: readonly string[],
    companionBinary?: string,
  ): Promise<void> {
    try {
      const mirrorOpts = this.getAuthVaultMirrorOptions();
      const loginHome = loginEnv.HOME || os.homedir();
      const loginXdg =
        loginEnv.XDG_CONFIG_HOME &&
        (loginEnv.HOME === process.env.HOME ||
          path.resolve(loginEnv.XDG_CONFIG_HOME).startsWith(path.resolve(loginHome)))
          ? loginEnv.XDG_CONFIG_HOME
          : undefined;
      const res =
        scopeType === 'harness'
          ? await extractHarnessAuthBundle({
              harness: scopeKey as HarnessType,
              cliProfile,
              stateRoot: this.config.stateRoot,
              baseEnv: loginEnv,
            })
          : await extractCompanionAuthBundle({
              scopeKey,
              stateDirs: companionStateDirs ?? [],
              stateRoot: this.config.stateRoot,
              binary: companionBinary,
              sourceDir: loginHome,
              sourcePreference: 'native',
              xdgConfigHome: loginXdg ?? mirrorOpts.xdgConfigHome,
              platform: mirrorOpts.platform ?? process.platform,
              appDataDir:
                this.authVaultMirrorOptions !== undefined
                  ? mirrorOpts.appDataDir
                  : (loginEnv.APPDATA ?? mirrorOpts.appDataDir),
            });

      if (res.ok) {
        await applyAuthVaultBundle(
          this.config.stateRoot,
          res.bundle,
          this.getAuthVaultMirrorOptions(),
        ).catch(() => undefined);
        this.wsClient.send({
          type: 'auth_vault_update',
          runnerId: this.config.runnerId,
          reason: 'login',
          bundles: [res.bundle],
          nonPortable: [],
          timestamp: new Date().toISOString(),
        });
      } else if (!res.portable) {
        this.wsClient.send({
          type: 'auth_vault_update',
          runnerId: this.config.runnerId,
          reason: 'login',
          bundles: [],
          nonPortable: [
            {
              scopeType,
              scopeKey,
              cliProfile: cliProfile?.trim() ?? '',
              detail: res.detail,
            },
          ],
          timestamp: new Date().toISOString(),
        });
      }
    } catch {
      // non-fatal login capture error
    }
  }
}
