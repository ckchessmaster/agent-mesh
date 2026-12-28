import { randomUUID } from 'node:crypto';
import type {
  AuthVaultBundlePayload,
  AuthVaultBundleScopeRef,
  AuthVaultCaptureTarget,
  CliHarnessAuthStatus,
  ClearMemoryMode,
  ClearMemoryResult,
  CompanionAuthStatus,
  CompanionProbeSpec,
  DiscoveredModel,
  FleetHarnessSyncRunnerResult,
  HarnessSyncMode,
  HarnessType,
  InstallCompanionRunnerResult,
  ProviderHealthProbeTarget,
  ProviderHealthReportItem,
  ProviderQuotaProbeTarget,
  ProviderQuotaSnapshot,
  RunnerCapability,
  RunnerGpuInfo,
  RunnerHarnessSyncStatus,
  ParsedRunnerTarget,
  RunnerInfo,
  RunnerRole,
  RunnerSecurityScanResultMessage,
  RunnerStartupStatus,
  RunnerStrataInstanceStatus,
  RunnerStrataStatus,
  RunnerToServerMessage,
  RunnerFleetDefaults,
  StrataInstallJobStatus,
  StrataRequestRecord,
  StrataTelemetrySample,
  RunnerTurnEvent,
  ServerToRunnerMessage,
  SkillAssetSyncPackage,
  SkillInfo,
  StrataControlAction,
  StrataControlReason,
  TurnMcpServerSpec,
} from '@agentmesh/shared';
import {
  ClearMemoryInputSchema,
  compareSemver,
  DEFAULT_LOCAL_RUNNER_PRIORITY,
  DEFAULT_POOLED_RUNNER_PRIORITY,
  formatAuthVaultBundleKey,
  matchProviderToStrataRunner,
  parseRunnerTarget,
  RunnerStartupStatusInputSchema,
  RunnerToServerMessageSchema,
  SetRunnerConcurrencyInputSchema,
  StrataControlInputSchema,
  TriggerHarnessSyncInputSchema,
  TriggerRunnerUpdateInputSchema,
  UpdateRunnerStrataConfigInputSchema,
  validateAuthVaultBundleFiles,
  type RunnerUpdateStatus,
} from '@agentmesh/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { RawData, WebSocket } from 'ws';
import {
  InvalidAuthVaultBundleError,
  type CliAuthVaultStore,
} from '../auth-vault/cli-auth-vault-store.js';
import type { WebPushService } from '../notifications/webpush.js';
import type { QuotaHealthTracker } from '../routing/quota-health.js';
import { verifyRunnerAuth, type RunnerTokenConfig } from '../security/auth.js';
import { RateLimiter } from '../security/rate-limiter.js';
import type { SessionEventBus } from '../sessions/event-bus.js';
import { RunnerReleaseError, type RunnerReleaseResolver } from './release-resolver.js';
import type { RunnerTokenStore } from './runner-token-store.js';
import type { RunnerSettingsStore } from './runner-settings-store.js';

export const DEFAULT_RUNNER_MAX_CONCURRENT_TURNS = 8;

export type RunnerTurnResultMessage = Extract<RunnerToServerMessage, { type: 'turn_result' }>;
export type RunnerDiffResultMessage = Extract<RunnerToServerMessage, { type: 'diff_result' }>;
export type RunnerCommandResultMessage = Extract<RunnerToServerMessage, { type: 'command_result' }>;
export type RunnerWorktreeGcResultMessage = Extract<
  RunnerToServerMessage,
  { type: 'worktree_gc_result' }
>;
export type RunnerBenchmarkVerifyResultMessage = Extract<
  RunnerToServerMessage,
  { type: 'benchmark_verify_result' }
>;
export type RunnerBenchmarkCaptureResultMessage = Extract<
  RunnerToServerMessage,
  { type: 'benchmark_capture_result' }
>;
export type RunnerAuthVaultUpdateMessage = Extract<
  RunnerToServerMessage,
  { type: 'auth_vault_update' }
>;
export type RunnerAuthVaultSyncAckMessage = Extract<
  RunnerToServerMessage,
  { type: 'auth_vault_sync_ack' }
>;
export type RunnerClearMemoryResultMessage = Extract<
  RunnerToServerMessage,
  { type: 'clear_memory_result' }
>;
export type RunnerSyncHarnessesResultMessage = Extract<
  RunnerToServerMessage,
  { type: 'sync_harnesses_result' }
>;
export type RunnerTerminalOutputMessage = Extract<
  RunnerToServerMessage,
  { type: 'terminal_output' }
>;
export type RunnerTerminalExitMessage = Extract<RunnerToServerMessage, { type: 'terminal_exit' }>;
export type RunnerCliAuthStatusResultMessage = Extract<
  RunnerToServerMessage,
  { type: 'cli_auth_status_result' }
>;
export type RunnerInstallCompanionResultMessage = Extract<
  RunnerToServerMessage,
  { type: 'install_companion_result' }
>;
export type RunnerDiscoverModelsResultMessage = Extract<
  RunnerToServerMessage,
  { type: 'discover_models_result' }
>;
export type RunnerProviderQuotaResultMessage = Extract<
  RunnerToServerMessage,
  { type: 'provider_quota_result' }
>;
export type RunnerListSkillsResultMessage = Extract<
  RunnerToServerMessage,
  { type: 'list_skills_result' }
>;
export type RunnerTestMcpServerResultMessage = Extract<
  RunnerToServerMessage,
  { type: 'test_mcp_server_result' }
>;

export type RunnerRepoListFilesResultMessage = Extract<
  RunnerToServerMessage,
  { type: 'repo_list_files_result' }
>;

export type RunnerRepoReadFileResultMessage = Extract<
  RunnerToServerMessage,
  { type: 'repo_read_file_result' }
>;
export type RunnerNpxSkillInstallResultMessage = Extract<
  RunnerToServerMessage,
  { type: 'npx_skill_install_result' }
>;
export type RunnerBranchPreparedResultMessage = Extract<
  RunnerToServerMessage,
  { type: 'branch_prepared_result' }
>;
export type RunnerStrataControlResultMessage = Extract<
  RunnerToServerMessage,
  { type: 'strata_control_result' }
>;
export type RunnerStrataCatalogResultMessage = Extract<
  RunnerToServerMessage,
  { type: 'strata_catalog_result' }
>;
export type RunnerStrataLogsResultMessage = Extract<
  RunnerToServerMessage,
  { type: 'strata_logs_result' }
>;
export type RunnerStrataJobActionResultMessage = Extract<
  RunnerToServerMessage,
  { type: 'strata_job_action_result' }
>;
export type RunnerStrataModelExportPreparedMessage = Extract<
  RunnerToServerMessage,
  { type: 'strata_model_export_prepared' }
>;

export interface StrataControlRpcResult {
  ok: boolean;
  runner: RunnerConnectionInfo;
  strata: RunnerStrataStatus;
  error?: string | null;
  durationMs: number;
}

export type ServerDispatchTurnInput = Omit<
  Extract<ServerToRunnerMessage, { type: 'dispatch_turn' }>,
  'type' | 'requestId'
>;
/**
 * `preferredRunner` is a control-plane-only routing hint. It is stripped before
 * the frame is sent so the runner never sees (or needs to understand) it.
 */
export type ServerRequestDiffInput = Omit<
  Extract<ServerToRunnerMessage, { type: 'request_diff' }>,
  'type' | 'requestId'
> & {
  preferredRunner?: string | null;
};
export type ServerRequestShipActionInput = Omit<
  Extract<ServerToRunnerMessage, { type: 'request_ship_action' }>,
  'type' | 'requestId'
> & {
  preferredRunner?: string | null;
};
export type ServerRequestWorktreeCleanupInput = Omit<
  Extract<ServerToRunnerMessage, { type: 'request_worktree_cleanup' }>,
  'type' | 'requestId'
>;
export type ServerPrepareBranchInput = Omit<
  Extract<ServerToRunnerMessage, { type: 'prepare_branch' }>,
  'type' | 'requestId'
> & {
  preferredRunner?: string | null;
};
export type ServerTerminalOpenInput = Omit<
  Extract<ServerToRunnerMessage, { type: 'terminal_open' }>,
  'type' | 'requestId' | 'cols' | 'rows'
> & {
  cols?: number;
  rows?: number;
  runnerId?: string;
};

export type RunnerConnectionInfo = RunnerInfo;

export interface SelectRunnerOptions {
  harness?: HarnessType;
  requiredLabels?: readonly string[];
  minFreeDiskMb?: number;
  /**
   * Explicit runner target (`null`/absent = Auto, `'role:pooled'`, or
   * `'runner:<runnerId>'`). An explicit target is a hard pin: selection is
   * restricted to matching runners and never falls back to another device.
   */
  preferredRunner?: string | null;
}

export type TerminalStreamEvent =
  | { type: 'output'; terminalId: string; sessionId: string; data: string }
  | {
      type: 'exit';
      terminalId: string;
      sessionId: string;
      exitCode?: number | null;
      signal?: string | null;
    };

export type TerminalEventListener = (event: TerminalStreamEvent) => void;

export interface DispatchTurnOptions {
  timeoutMs?: number;
  inactivityTimeoutMs?: number;
  onEvent?: (event: RunnerTurnEvent) => void | Promise<void>;
  /** Optional runnerId pre-selected by `acquireRunnerSlot`. */
  runnerId?: string;
  /**
   * Explicit runner target for this turn. Carried on the options bag rather than
   * the wire payload so it can never be spread into the `dispatch_turn` frame.
   */
  preferredRunner?: string | null;
}

export interface RunnerSlotLease {
  runnerId: string;
  release: () => void;
}

export interface AcquireRunnerSlotOptions {
  sessionId?: string;
  turnId: string;
  harness?: HarnessType;
  requiredLabels?: readonly string[];
  minFreeDiskMb?: number;
  /** Explicit runner target; see {@link SelectRunnerOptions.preferredRunner}. */
  preferredRunner?: string | null;
  abortSignal?: AbortSignal;
  onQueued?: (info: {
    position: number;
    activeTurns: number;
    maxConcurrentTurns: number;
  }) => void | Promise<void>;
}

export interface RunnerDispatcher {
  listRunners(): RunnerConnectionInfo[];
  hasOnlineRunner(
    harness?: HarnessType,
    requiredLabels?: readonly string[],
    preferredRunner?: string | null,
  ): boolean;
  /**
   * Union of CLI harnesses available across online runners matching
   * `requiredLabels` (and `preferredRunner`, when set). Returns `null` when no
   * runner matches or when matching runners report no capabilities (older runner
   * binaries), meaning "unknown" rather than "none" so routing stays
   * unconstrained.
   */
  getAvailableHarnesses?(
    requiredLabels?: readonly string[],
    preferredRunner?: string | null,
  ): ReadonlySet<HarnessType> | null;
  /**
   * Drops the in-memory worktree pin for a session. Called when the session's
   * runner target changes so subsequent diff/ship/branch RPCs are not stuck on
   * the runner that held the previous target's worktree.
   */
  clearSessionRunner?(sessionId: string): void;
  acquireRunnerSlot?(options: AcquireRunnerSlotOptions): Promise<RunnerSlotLease>;
  dispatchTurn(
    input: ServerDispatchTurnInput,
    options?: DispatchTurnOptions,
  ): Promise<RunnerTurnResultMessage>;
  /**
   * Runner that most recently executed a dispatched turn for this session
   * (in-memory; resets on server restart). Used to pin benchmark artifact
   * capture/verify RPCs at the runner that owns the session's workspace.
   */
  getLastRunnerForSession?(sessionId: string): string | undefined;
  /**
   * Fire-and-forget teardown of the session's persistent Playwright browser on
   * the runner that most recently executed one of its turns.
   */
  sendCloseBrowserSession?(sessionId: string): {
    sent: boolean;
    runnerId?: string;
    reason?: string;
  };
  cancelTurn(params: { sessionId: string; turnId: string; reason?: string }): Promise<boolean>;
  requestDiff(input: ServerRequestDiffInput, timeoutMs?: number): Promise<RunnerDiffResultMessage>;
  requestShipAction(
    input: ServerRequestShipActionInput,
    timeoutMs?: number,
  ): Promise<RunnerCommandResultMessage>;
  requestWorktreeCleanup(
    input: ServerRequestWorktreeCleanupInput,
    timeoutMs?: number,
  ): Promise<RunnerWorktreeGcResultMessage>;
  requestBenchmarkVerify?(
    input: {
      runnerId?: string;
      sessionId: string;
      worktreePath: string;
      command: string;
      timeoutMs?: number;
    },
    timeoutMs?: number,
  ): Promise<RunnerBenchmarkVerifyResultMessage>;
  requestBenchmarkCapture?(
    input: {
      runnerId?: string;
      htmlContent?: string;
      worktreePath?: string;
      artifactFilePath?: string;
      probe?: import('@agentmesh/shared').BenchmarkCaptureConfig;
      timeoutMs?: number;
    },
    timeoutMs?: number,
  ): Promise<RunnerBenchmarkCaptureResultMessage>;
  strataHttpRequest?(params: {
    runnerId: string;
    instanceId: string;
    method: string;
    path: string;
    headers?: Record<string, string>;
    bodyBase64?: string;
    timeoutMs?: number;
    onHead: (status: number, headers: Record<string, string>) => void;
    onChunk: (chunk: Buffer) => void;
    onEnd: (result: {
      durationMs: number;
      record?: import('@agentmesh/shared').StrataRequestRecord | null;
      error?: string | null;
    }) => void;
  }): { abort: (reason?: string) => void };
  requestCliAuthStatus?(params?: {
    harnesses?: HarnessType[];
    cliProfile?: string;
    companions?: CompanionProbeSpec[];
    runnerId?: string;
    timeoutMs?: number;
  }): Promise<{
    runnerId?: string | null;
    statuses: CliHarnessAuthStatus[];
    companion?: CompanionAuthStatus | null;
    companions?: CompanionAuthStatus[];
    error?: string | null;
  }>;
  syncCompanions?(companions: CompanionProbeSpec[], runnerId?: string): void;
  syncProviderProbes?(
    targets: ProviderHealthProbeTarget[],
    runnerId?: string,
    options?: { forceProbe?: boolean },
  ): void;
  controlStrata?(params: {
    runnerId: string;
    action: StrataControlAction;
    preset?: string;
    model?: string;
    instanceId?: string;
    reason?: StrataControlReason;
    force?: boolean;
    timeoutMs?: number;
  }): Promise<StrataControlRpcResult>;
  updateStrataConfig?(params: {
    runnerId: string;
    autoStartEnabled?: boolean;
    idleStopMinutes?: number;
    preset?: string;
    model?: string | null;
    contextTokens?: number | null;
    dataDir?: string | null;
    switchOnRequest?: boolean;
    instanceId?: string;
    timeoutMs?: number;
  }): Promise<StrataControlRpcResult>;
  findStrataRunnerForBaseUrl?(baseUrl: string | null | undefined): RunnerConnectionInfo | null;
  findStrataRunnerForInstance?(
    runnerId: string,
    instanceId: string,
  ): RunnerConnectionInfo | null;
  markStrataActivity?(runnerId: string, deltaActiveTurns?: 1 | -1 | 0, instanceId?: string): void;
  installCompanion?(params: {
    companionId: string;
    name: string;
    binary: string;
    installCommand?: string | null;
    installCommandWindows?: string | null;
    requiredRunnerLabels?: string[];
    stateDirs?: string[];
    runnerId?: string;
    timeoutMs?: number;
  }): Promise<{
    companionId: string;
    ok: boolean;
    skipped?: boolean;
    unreachable?: boolean;
    exitCode: number;
    output: string;
    error?: string | null;
  }>;
  installCompanionAcrossRunners?(params: {
    companionId: string;
    name: string;
    binary: string;
    installCommand?: string | null;
    installCommandWindows?: string | null;
    requiredRunnerLabels?: string[];
    stateDirs?: string[];
    timeoutMs?: number;
  }): Promise<{
    companionId: string;
    ok: boolean;
    exitCode: number;
    output: string;
    error?: string | null;
    results: InstallCompanionRunnerResult[];
  }>;
  triggerHarnessSync?(params: {
    runnerId: string;
    mode?: HarnessSyncMode;
    harnesses?: HarnessType[];
    companionIds?: string[];
    force?: boolean;
    timeoutMs?: number;
  }): Promise<
    | {
        ok: true;
        payload: {
          ok: boolean;
          accepted: boolean;
          deferred: boolean;
          runner: RunnerConnectionInfo;
          status: RunnerHarnessSyncStatus | null;
          error: string | null;
        };
      }
    | { ok: false; statusCode: number; error: string; message: string }
  >;
  triggerFleetHarnessSync?(params?: {
    mode?: HarnessSyncMode;
    harnesses?: HarnessType[];
    companionIds?: string[];
    force?: boolean;
    timeoutMs?: number;
  }): Promise<{
    ok: boolean;
    results: FleetHarnessSyncRunnerResult[];
  }>;
  discoverModels?(params: {
    harness: HarnessType;
    cliProfile?: string;
    baseUrl?: string | null;
    apiKey?: string;
    modelsCommand?: string[];
    companionName?: string;
    companionLinked?: boolean;
    runnerId?: string;
    timeoutMs?: number;
  }): Promise<{
    harness: HarnessType;
    models: DiscoveredModel[];
    requiresAuth: boolean;
    detail?: string | null;
    error?: string | null;
  }>;
  requestProviderQuotas?(params: {
    targets: ProviderQuotaProbeTarget[];
    runnerId?: string;
    timeoutMs?: number;
  }): Promise<{ snapshots: ProviderQuotaSnapshot[]; error?: string | null }>;
  listSkills?(params?: {
    runnerId?: string;
    timeoutMs?: number;
  }): Promise<{
    skills: SkillInfo[];
    error?: string | null;
  }>;
  testMcpServer?(
    params: {
      runnerId?: string;
      spec: TurnMcpServerSpec;
      timeoutMs?: number;
    },
    timeoutMs?: number,
  ): Promise<RunnerTestMcpServerResultMessage>;
  listRepoFiles?(
    params: {
      runnerId?: string;
      repoSlug: string;
      cloneUrl: string;
      defaultBranch: string;
      githubPat?: string | null;
      path?: string;
      ref?: string;
      maxDepth?: number;
      maxEntries?: number;
    },
    timeoutMs?: number,
  ): Promise<RunnerRepoListFilesResultMessage>;
  readRepoFile?(
    params: {
      runnerId?: string;
      repoSlug: string;
      cloneUrl: string;
      defaultBranch: string;
      githubPat?: string | null;
      path: string;
      ref?: string;
      startLine?: number;
      endLine?: number;
      maxBytes?: number;
    },
    timeoutMs?: number,
  ): Promise<RunnerRepoReadFileResultMessage>;
  hasPooledNpxRunner?(): boolean;
  installNpxSkill?(params: {
    args: string[];
    runnerId?: string;
    timeoutMs?: number;
  }): Promise<RunnerNpxSkillInstallResultMessage>;
  harvestNpxSkills?(params: {
    runnerId: string;
    stagingId: string;
    cleanup?: boolean;
    timeoutMs?: number;
  }): Promise<RunnerNpxSkillInstallResultMessage>;
  syncSkillAssets?(params: {
    packages: SkillAssetSyncPackage[];
    removeSlugs?: string[];
    runnerId?: string;
  }): number;
  prepareBranch?(
    input: ServerPrepareBranchInput,
    timeoutMs?: number,
  ): Promise<RunnerBranchPreparedResultMessage>;
}

export type RunnerUnavailableReason =
  | 'no_runner'
  | 'missing_labels'
  | 'insufficient_disk'
  | 'missing_harness'
  | 'disconnected'
  /**
   * An explicit runner target (`role:pooled` or `runner:<id>`) could not be
   * satisfied. Callers treat this as unrecoverable: never fail over to another
   * device, because the user asked for this one specifically.
   */
  | 'target_unavailable';

export class RunnerUnavailableError extends Error {
  readonly code = 'companion_offline';
  readonly httpStatus = 503;
  readonly reason?: RunnerUnavailableReason;

  constructor(message = 'No online runner available', reason?: RunnerUnavailableReason) {
    super(message);
    this.name = 'RunnerUnavailableError';
    this.reason = reason;
  }
}

export class RunnerRpcTimeoutError extends Error {
  readonly code = 'service_unavailable';
  readonly httpStatus = 504;

  constructor(message: string) {
    super(message);
    this.name = 'RunnerRpcTimeoutError';
  }
}

interface ConnectedRunner {
  info: RunnerConnectionInfo;
  socket: WebSocket;
  activeTurns: Set<string>;
  reservedTurns: Set<string>;
  missedPongs: number;
  authTokenDbId?: string | null;
  reportedLabels: string[];
  tokenLabelsOverride: string[] | null;
  reportedMaxConcurrentTurns?: number;
  reportedPriority?: number;
  reportedDedicated?: boolean;
  reportedAgentExecution?: boolean;
  reportedGpuInference?: boolean;
  reportedGpus: RunnerGpuInfo[];
  tokenPriorityOverride: number | null;
  tokenDedicatedOverride: boolean | null;
  tokenAgentExecutionOverride: boolean | null;
  tokenGpuInferenceOverride: boolean | null;
}

function normalizeLabelList(labels: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const label of labels) {
    const trimmed = label.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

/**
 * Resolves effective runner labels by preferring a server-side token override
 * (when non-null) over the runner's `.env` / hello baseline labels.
 */
export function resolveEffectiveRunnerLabels(
  reportedLabels: readonly string[],
  tokenLabelsOverride: readonly string[] | null | undefined,
): { labels: string[]; labelSource: 'runner' | 'token' } {
  if (tokenLabelsOverride !== null && tokenLabelsOverride !== undefined) {
    return {
      labels: normalizeLabelList(tokenLabelsOverride),
      labelSource: 'token',
    };
  }
  return {
    labels: normalizeLabelList(reportedLabels),
    labelSource: 'runner',
  };
}

function defaultPriorityForRole(role: RunnerRole): number {
  return role === 'local' ? DEFAULT_LOCAL_RUNNER_PRIORITY : DEFAULT_POOLED_RUNNER_PRIORITY;
}

function normalizePriorityOverride(priority: number | null | undefined): number | null {
  if (priority === null || priority === undefined) return null;
  if (!Number.isFinite(priority)) return null;
  return Math.max(0, Math.min(1000, Math.trunc(priority)));
}

function normalizeDedicatedOverride(dedicated: boolean | null | undefined): boolean | null {
  if (dedicated === null || dedicated === undefined) return null;
  return Boolean(dedicated);
}

/**
 * Resolves effective runner scheduling settings by preferring server-side token
 * overrides (when non-null) over runner-reported values, then role defaults.
 */
export function resolveEffectiveRunnerScheduling(
  role: RunnerRole,
  reported: {
    priority?: number | null;
    dedicated?: boolean | null;
    agentExecution?: boolean | null;
    gpuInference?: boolean | null;
    gpus?: readonly RunnerGpuInfo[];
  },
  tokenOverride: {
    priority?: number | null;
    dedicated?: boolean | null;
    agentExecution?: boolean | null;
    gpuInference?: boolean | null;
  },
): {
  priority: number;
  dedicated: boolean;
  agentExecution: boolean;
  gpuInference: boolean;
  prioritySource: 'runner' | 'token';
  dedicatedSource: 'runner' | 'token';
  agentExecutionSource: 'runner' | 'token';
  gpuInferenceSource: 'runner' | 'token';
} {
  const tokenPriority = normalizePriorityOverride(tokenOverride.priority);
  const tokenDedicated = normalizeDedicatedOverride(tokenOverride.dedicated);
  const tokenAgentExecution = normalizeDedicatedOverride(tokenOverride.agentExecution);
  const tokenGpuInference = normalizeDedicatedOverride(tokenOverride.gpuInference);

  const priority =
    tokenPriority ??
    normalizePriorityOverride(reported.priority) ??
    defaultPriorityForRole(role);
  const dedicated = tokenDedicated ?? reported.dedicated === true;
  // Strata-only inference hosts opt out explicitly; anything else can execute agent turns.
  const agentExecution = tokenAgentExecution ?? reported.agentExecution !== false;
  const gpuInference =
    tokenGpuInference ??
    (reported.gpuInference !== undefined && reported.gpuInference !== null
      ? Boolean(reported.gpuInference)
      : (reported.gpus?.length ?? 0) > 0);

  return {
    priority,
    dedicated,
    agentExecution,
    gpuInference,
    prioritySource: tokenPriority !== null ? 'token' : 'runner',
    dedicatedSource: tokenDedicated !== null ? 'token' : 'runner',
    agentExecutionSource: tokenAgentExecution !== null ? 'token' : 'runner',
    gpuInferenceSource: tokenGpuInference !== null ? 'token' : 'runner',
  };
}

/**
 * Normalizes the multi-instance Strata fleet snapshot reported by a runner:
 * prefers `strataInstances`, falling back to the legacy single `strata`
 * status as the `default` instance.
 */
export function normalizeRunnerStrataInstances(
  instances: readonly RunnerStrataInstanceStatus[] | null | undefined,
  legacy: RunnerStrataStatus | null | undefined,
): RunnerStrataInstanceStatus[] {
  if (instances && instances.length > 0) {
    return instances.map((instance) => ({ ...instance }));
  }
  if (legacy && (legacy.installed || legacy.gpuEligible)) {
    return [{ ...legacy, instanceId: 'default' }];
  }
  return [];
}

interface PendingRpc<T> {
  runnerId: string;
  resolve: (value: T) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
  inactivityTimer?: NodeJS.Timeout;
  resetInactivityTimer?: () => void;
  turnId?: string;
  sessionId?: string;
}

export interface ServerStructuredLogger {
  info(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
  error(obj: Record<string, unknown>, msg: string): void;
}

export interface RunnerHubOptions {
  runnerSharedSecret?: string;
  runnerTokens?: RunnerTokenConfig[];
  /** When true, rejects runner connections when no env/DB credentials match (production fail-closed). */
  requireRunnerAuth?: boolean;
  /** When false, disables `?secret=` query param auth (recommended in production). */
  allowQuerySecret?: boolean;
  /** Max failed runner auth attempts per IP per minute (default 15). */
  authFailRateLimitMax?: number;
  runnerTokenStore?: RunnerTokenStore;
  runnerSettingsStore?: RunnerSettingsStore;
  cliAuthVaultStore?: CliAuthVaultStore;
  minFreeDiskMb?: number;
  directMinFreeDiskMb?: number;
  eventBus?: SessionEventBus;
  quotaHealth?: QuotaHealthTracker;
  releaseResolver?: RunnerReleaseResolver;
  webPushService?: WebPushService;
  desktopLockAlertCooldownMs?: number;
  pendingUpdateTtlMs?: number;
  onProviderHealthReports?: (
    runnerId: string,
    reports: ProviderHealthReportItem[],
  ) => Promise<void> | void;
  onRunnerConnected?: (runnerId: string) => Promise<void> | void;
  onCompanionAuthUpdated?: (companionId: string) => Promise<void> | void;
  onActiveSessionsHeartbeat?: (sessionIds: string[]) => Promise<void> | void;
  onStrataStateChange?: (
    runnerId: string,
    prev: RunnerStrataStatus | null,
    next: RunnerStrataStatus,
  ) => Promise<void> | void;
  onStrataTelemetrySample?: (
    runnerId: string,
    instanceId: string,
    sample: StrataTelemetrySample,
  ) => void;
  onStrataRequestRecord?: (
    runnerId: string,
    instanceId: string,
    record: StrataRequestRecord,
  ) => void;
  onStrataJobProgress?: (
    runnerId: string,
    instanceId: string,
    job: StrataInstallJobStatus,
  ) => void;
  idleStopCheckIntervalMs?: number;
  pingIntervalMs?: number;
  maxMissedPongs?: number;
  defaultTurnTimeoutMs?: number;
  turnInactivityTimeoutMs?: number;
  turnMaxWallClockMs?: number;
  defaultRpcTimeoutMs?: number;
  /**
   * Fleet-wide default settings (system settings store) pushed to runners via
   * `update_runner_config` on connect and whenever they change. This is the
   * FULL centrally managed set (only db/env-sourced keys): runners reconcile
   * applied keys against it and revert anything absent back to their boot
   * values, so an empty set is a meaningful "nothing is managed" broadcast.
   */
  fleetDefaults?: RunnerFleetDefaults;
  logger?: ServerStructuredLogger;
}

const WS_OPEN = 1;

/** Max sessions remembered in {@link RunnerHub.sessionRunnerMap} (oldest evicted first). */
const SESSION_RUNNER_MAP_MAX = 2_000;

function extractRunnerSecret(
  request: FastifyRequest,
  allowQuerySecret = true,
): string | undefined {
  const headerSecret = request.headers['x-runner-secret'];
  if (typeof headerSecret === 'string' && headerSecret.trim().length > 0) {
    return headerSecret.trim();
  }

  const authHeader = request.headers.authorization;
  if (typeof authHeader === 'string') {
    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    if (match?.[1]?.trim()) {
      return match[1].trim();
    }
  }

  if (allowQuerySecret) {
    const query = request.query as Record<string, unknown> | undefined;
    const querySecret = query?.['secret'];
    if (typeof querySecret === 'string' && querySecret.trim().length > 0) {
      return querySecret.trim();
    }
  }

  return undefined;
}

function runnerMatchesLabelsCaseInsensitive(
  runnerLabels: readonly string[],
  requiredLabels: readonly string[],
): boolean {
  if (requiredLabels.length === 0) return true;
  const labelSet = new Set(runnerLabels.map((l) => l.trim().toLowerCase()).filter(Boolean));
  return requiredLabels.every((req) => labelSet.has(req.trim().toLowerCase()));
}

const BOOTING_RUNNER_TTL_MS = 5 * 60 * 1000;

function providerHealthTargetKey(report: ProviderHealthReportItem): string {
  if (report.accountId) {
    return `account:${report.accountId}`;
  }
  if (report.baseUrl) {
    return `url:${report.baseUrl.trim().replace(/\/+$/, '').toLowerCase()}:${report.harness}`;
  }
  return `harness:${report.harness}`;
}

export class RunnerHub implements RunnerDispatcher {
  private readonly runners = new Map<string, ConnectedRunner>();
  private readonly pendingTurnResults = new Map<string, PendingRpc<RunnerTurnResultMessage>>();
  private readonly pendingDiffResults = new Map<string, PendingRpc<RunnerDiffResultMessage>>();
  private readonly pendingCommandResults = new Map<string, PendingRpc<RunnerCommandResultMessage>>();
  private readonly pendingWorktreeGcResults = new Map<
    string,
    PendingRpc<RunnerWorktreeGcResultMessage>
  >();
  private readonly pendingBenchmarkVerifyResults = new Map<
    string,
    PendingRpc<RunnerBenchmarkVerifyResultMessage>
  >();
  private readonly pendingBenchmarkCaptureResults = new Map<
    string,
    PendingRpc<RunnerBenchmarkCaptureResultMessage>
  >();
  private readonly pendingSecurityScans = new Map<
    string,
    PendingRpc<RunnerSecurityScanResultMessage>
  >();
  private readonly pendingAuthVaultCaptures = new Map<
    string,
    PendingRpc<RunnerAuthVaultUpdateMessage>
  >();
  private readonly pendingAuthVaultSyncs = new Map<
    string,
    PendingRpc<RunnerAuthVaultSyncAckMessage>
  >();
  private readonly pendingCliAuthStatus = new Map<
    string,
    PendingRpc<RunnerCliAuthStatusResultMessage>
  >();
  private readonly pendingDiscoverModels = new Map<
    string,
    PendingRpc<RunnerDiscoverModelsResultMessage>
  >();
  private readonly pendingProviderQuotas = new Map<
    string,
    PendingRpc<RunnerProviderQuotaResultMessage>
  >();
  private readonly pendingListSkills = new Map<
    string,
    PendingRpc<RunnerListSkillsResultMessage>
  >();
  private readonly pendingTestMcpServers = new Map<
    string,
    PendingRpc<RunnerTestMcpServerResultMessage>
  >();
  private readonly pendingRepoListFiles = new Map<
    string,
    PendingRpc<RunnerRepoListFilesResultMessage>
  >();
  private readonly pendingRepoReadFiles = new Map<
    string,
    PendingRpc<RunnerRepoReadFileResultMessage>
  >();
  private readonly pendingNpxSkillInstalls = new Map<
    string,
    PendingRpc<RunnerNpxSkillInstallResultMessage>
  >();
  private readonly pendingBranchPrepared = new Map<
    string,
    PendingRpc<RunnerBranchPreparedResultMessage>
  >();
  private readonly pendingInstallCompanion = new Map<
    string,
    PendingRpc<RunnerInstallCompanionResultMessage>
  >();
  private readonly pendingStrataControls = new Map<
    string,
    PendingRpc<RunnerStrataControlResultMessage>
  >();
  private readonly pendingStrataCatalogs = new Map<
    string,
    PendingRpc<RunnerStrataCatalogResultMessage>
  >();
  private readonly pendingStrataLogs = new Map<
    string,
    PendingRpc<RunnerStrataLogsResultMessage>
  >();
  private readonly pendingStrataJobActions = new Map<
    string,
    PendingRpc<RunnerStrataJobActionResultMessage>
  >();
  private readonly pendingStrataModelExports = new Map<
    string,
    PendingRpc<RunnerStrataModelExportPreparedMessage>
  >();
  private readonly pendingClearMemory = new Map<
    string,
    PendingRpc<RunnerClearMemoryResultMessage>
  >();
  private readonly pendingHarnessSync = new Map<
    string,
    PendingRpc<RunnerSyncHarnessesResultMessage>
  >();
  private readonly activePullExports = new Map<
    string,
    { sourceRunnerId: string; sourceInstanceId: string; exportId: string }
  >();
  private readonly strataActivity = new Map<
    string,
    { activeTurns: number; lastActivityAt: number }
  >();
  private readonly strataIdleStopInFlight = new Set<string>();
  /** In-flight Strata HTTP proxy tunnels multiplexed over runner WebSockets. */
  private readonly strataHttpTunnels = new Map<
    string,
    {
      runnerId: string;
      instanceId: string;
      onHead: (status: number, headers: Record<string, string>) => void;
      onChunk: (chunk: Buffer) => void;
      onEnd: (result: { durationMs: number; record?: StrataRequestRecord | null; error?: string | null }) => void;
      timeout?: NodeJS.Timeout;
      settled: boolean;
    }
  >();
  /** Viewer ref-count per `${runnerId}\u0000${instanceId}` driving runner telemetry subscriptions. */
  private readonly strataTelemetryViewers = new Map<string, number>();
  private readonly strataIdleTimer: NodeJS.Timeout | null = null;
  private readonly pingTimer: NodeJS.Timeout | null = null;
  private readonly maxMissedPongs: number;
  private onStrataStateChange?: RunnerHubOptions['onStrataStateChange'];
  private onStrataTelemetrySample?: RunnerHubOptions['onStrataTelemetrySample'];
  private onStrataRequestRecord?: RunnerHubOptions['onStrataRequestRecord'];
  private onStrataJobProgress?: RunnerHubOptions['onStrataJobProgress'];
  private onCompanionAuthUpdated?: RunnerHubOptions['onCompanionAuthUpdated'];
  private onActiveSessionsHeartbeat?: RunnerHubOptions['onActiveSessionsHeartbeat'];
  private readonly lastSessionHeartbeatTouchAt = new Map<string, number>();
  private readonly turnEventListeners = new Map<
    string,
    (event: RunnerTurnEvent) => void | Promise<void>
  >();
  private readonly turnRunnerMap = new Map<string, string>();
  /**
   * Bounded in-memory map of `sessionId` -> runner that most recently executed
   * one of its dispatched turns. Benchmark capture/verify RPCs use it to pin
   * to the runner owning the session's workspace directory. Resets on server
   * restart; oldest entries are evicted past {@link SESSION_RUNNER_MAP_MAX}.
   */
  private readonly sessionRunnerMap = new Map<string, string>();
  /**
   * Turn ids cancelled via `cancelTurn()`. Late `turn_event` / `turn_result` frames
   * are dropped/normalized, and runner disconnects resolve them as `cancelled`.
   */
  private readonly cancelledTurnIds = new Set<string>();
  /**
   * Dispatch attempt `requestId`s that timed out on the server. Late `turn_result`
   * frames for these attempts are dropped without poisoning failover attempts
   * that reuse the same `turnId`.
   */
  private readonly timedOutRequestIds = new Set<string>();
  private readonly terminalRunnerMap = new Map<string, string>();
  private readonly terminalListeners = new Map<string, Set<TerminalEventListener>>();
  /** Runners temporarily draining in-flight turns for a remote self-update. */
  private readonly drainingRunnerIds = new Set<string>();

  private readonly runnerSharedSecret?: string;
  private readonly runnerTokens: RunnerTokenConfig[];
  private readonly requireRunnerAuth: boolean;
  private readonly allowQuerySecret: boolean;
  private readonly authFailLimiter: RateLimiter;
  private readonly runnerTokenStore?: RunnerTokenStore;
  private readonly runnerSettingsStore?: RunnerSettingsStore;
  private readonly runnerConcurrencyOverrides = new Map<string, number>();
  private readonly runnerSlotWaiters: Array<{
    turnId: string;
    sessionId?: string;
    selectOpts: SelectRunnerOptions;
    resolve: (lease: RunnerSlotLease) => void;
    reject: (err: Error) => void;
    cleanup: () => void;
  }> = [];
  private cliAuthVaultStore?: CliAuthVaultStore;
  private minFreeDiskMb: number;
  private readonly directMinFreeDiskMb: number;
  private fleetDefaults: RunnerFleetDefaults = {};
  private readonly eventBus?: SessionEventBus;
  private readonly quotaHealth?: QuotaHealthTracker;
  private readonly releaseResolver?: RunnerReleaseResolver;
  private readonly webPushService?: WebPushService;
  private readonly desktopLockAlertCooldownMs: number;
  private readonly pendingUpdateTtlMs: number;
  private readonly onProviderHealthReports?: RunnerHubOptions['onProviderHealthReports'];
  private onRunnerConnected?: RunnerHubOptions['onRunnerConnected'];
  private defaultTurnTimeoutMs: number;
  private turnInactivityTimeoutMs: number;
  private turnMaxWallClockMs: number;
  private readonly defaultRpcTimeoutMs: number;
  private readonly logger?: ServerStructuredLogger;
  private readonly lastLoggedProviderStates = new Map<string, string>();
  private readonly runnerHealthReports = new Map<string, Map<string, ProviderHealthReportItem>>();
  private healthReportQueue: Promise<void> = Promise.resolve();
  private readonly bootingRunners = new Map<string, RunnerStartupStatus>();
  private readonly pendingUpdateTargets = new Map<
    string,
    { targetVersion: string; startedAt: number }
  >();
  private readonly lastLockAlertAt = new Map<string, number>();

  constructor(options: RunnerHubOptions = {}) {
    this.runnerSharedSecret = options.runnerSharedSecret;
    this.runnerTokens = options.runnerTokens ?? [];
    this.requireRunnerAuth = options.requireRunnerAuth ?? false;
    this.allowQuerySecret = options.allowQuerySecret ?? true;
    this.authFailLimiter = new RateLimiter({
      windowMs: 60_000,
      max: options.authFailRateLimitMax ?? 15,
    });
    this.runnerTokenStore = options.runnerTokenStore;
    this.runnerSettingsStore = options.runnerSettingsStore;
    this.cliAuthVaultStore = options.cliAuthVaultStore;
    this.minFreeDiskMb = options.minFreeDiskMb ?? 2048;
    this.directMinFreeDiskMb = options.directMinFreeDiskMb ?? 512;
    this.eventBus = options.eventBus;
    this.quotaHealth = options.quotaHealth;
    this.releaseResolver = options.releaseResolver;
    this.webPushService = options.webPushService;
    this.desktopLockAlertCooldownMs = options.desktopLockAlertCooldownMs ?? 60_000;
    this.pendingUpdateTtlMs = options.pendingUpdateTtlMs ?? 5 * 60 * 1000;
    this.onProviderHealthReports = options.onProviderHealthReports;
    this.onRunnerConnected = options.onRunnerConnected;
    this.onCompanionAuthUpdated = options.onCompanionAuthUpdated;
    this.onActiveSessionsHeartbeat = options.onActiveSessionsHeartbeat;
    this.onStrataStateChange = options.onStrataStateChange;
    this.onStrataTelemetrySample = options.onStrataTelemetrySample;
    this.onStrataRequestRecord = options.onStrataRequestRecord;
    this.onStrataJobProgress = options.onStrataJobProgress;
    this.turnInactivityTimeoutMs =
      options.turnInactivityTimeoutMs ?? options.defaultTurnTimeoutMs ?? 20 * 60 * 1000;
    this.turnMaxWallClockMs =
      options.turnMaxWallClockMs ?? options.defaultTurnTimeoutMs ?? 2 * 60 * 60 * 1000;
    this.defaultTurnTimeoutMs = this.turnMaxWallClockMs;
    this.defaultRpcTimeoutMs = options.defaultRpcTimeoutMs ?? 30_000;
    this.fleetDefaults = { ...(options.fleetDefaults ?? {}) };
    this.logger = options.logger;

    const idleIntervalMs = options.idleStopCheckIntervalMs ?? 30_000;
    if (idleIntervalMs > 0) {
      this.strataIdleTimer = setInterval(() => {
        void this.checkIdleStrataStops();
      }, idleIntervalMs);
      this.strataIdleTimer.unref?.();
    }

    this.maxMissedPongs = Math.max(1, options.maxMissedPongs ?? 2);
    const pingIntervalMs = options.pingIntervalMs ?? 30_000;
    if (pingIntervalMs > 0) {
      this.pingTimer = setInterval(() => {
        this.pingAndEvictStaleRunners();
      }, pingIntervalMs);
      this.pingTimer.unref?.();
    }
  }

  setOnRunnerConnected(handler: RunnerHubOptions['onRunnerConnected']): void {
    this.onRunnerConnected = handler;
  }

  setOnCompanionAuthUpdated(handler: RunnerHubOptions['onCompanionAuthUpdated']): void {
    this.onCompanionAuthUpdated = handler;
  }

  setOnActiveSessionsHeartbeat(
    handler: RunnerHubOptions['onActiveSessionsHeartbeat'],
  ): void {
    this.onActiveSessionsHeartbeat = handler;
  }

  setOnStrataStateChange(handler: RunnerHubOptions['onStrataStateChange']): void {
    this.onStrataStateChange = handler;
  }

  setCliAuthVaultStore(store: CliAuthVaultStore): void {
    this.cliAuthVaultStore = store;
  }

  /**
   * Registers `/ws/runner` WebSocket endpoint and `GET /api/runners`.
   */
  registerRoutes(app: FastifyInstance): void {
    app.get('/ws/runner', { websocket: true }, (socket, request) => {
      const failCheck = this.authFailLimiter.check(request.ip);
      if (!failCheck.allowed) {
        socket.close(4429, 'Too many failed runner authentication attempts');
        return;
      }

      const providedSecret = extractRunnerSecret(request, this.allowQuerySecret);
      const authResult = verifyRunnerAuth(providedSecret, {
        sharedSecret: this.runnerSharedSecret,
        runnerTokens: this.runnerTokens,
        requireAuth: this.requireRunnerAuth,
      });

      const hasEnvSecrets =
        Boolean(this.runnerSharedSecret) ||
        this.runnerTokens.some((t) => t.token.length > 0);

      if (
        this.runnerTokenStore &&
        (!authResult.authenticated || (!hasEnvSecrets && authResult.authMethod === 'none'))
      ) {
        const pendingFrames: RawData[] = [];
        let closedEarly = false;
        const onPendingMessage = (rawData: RawData) => {
          pendingFrames.push(rawData);
        };
        const onEarlyClose = () => {
          closedEarly = true;
        };
        socket.on('message', onPendingMessage);
        socket.once('close', onEarlyClose);
        socket.once('error', onEarlyClose);

        const verifyAsync = async () => {
          if (providedSecret) {
            const dbToken = await this.runnerTokenStore!.verifyToken(providedSecret);
            if (dbToken) {
              return { dbToken, mustFailClosed: false };
            }
          }
          if (!hasEnvSecrets && !this.requireRunnerAuth) {
            const existing = await this.runnerTokenStore!.list();
            if (existing.length > 0) {
              return { dbToken: null, mustFailClosed: true };
            }
          }
          return { dbToken: null, mustFailClosed: !authResult.authenticated };
        };

        void verifyAsync()
          .then(({ dbToken, mustFailClosed }) => {
            socket.off('message', onPendingMessage);
            socket.off('close', onEarlyClose);
            socket.off('error', onEarlyClose);
            if (closedEarly) {
              return;
            }
            if (dbToken) {
              this.attachSocket(socket, {
                authTokenId: dbToken.name,
                authTokenDbId: dbToken.id,
                tokenLabelsOverride: dbToken.labels ?? null,
                tokenPriorityOverride: dbToken.priority ?? null,
                tokenDedicatedOverride: dbToken.dedicated ?? null,
                tokenAgentExecutionOverride: dbToken.agentExecution ?? null,
                tokenGpuInferenceOverride: dbToken.gpuInference ?? null,
                initialFrames: pendingFrames,
              });
              return;
            }
            if (mustFailClosed) {
              this.authFailLimiter.consume(request.ip);
              socket.close(4401, 'Unauthorized runner secret');
              return;
            }
            this.attachSocket(socket, {
              authTokenId: null,
              initialFrames: pendingFrames,
            });
          })
          .catch(() => {
            socket.off('message', onPendingMessage);
            socket.off('close', onEarlyClose);
            socket.off('error', onEarlyClose);
            if (!closedEarly) {
              socket.close(1011, 'Runner authentication check failed');
            }
          });
        return;
      }

      if (!authResult.authenticated) {
        this.authFailLimiter.consume(request.ip);
        socket.close(4401, 'Unauthorized runner secret');
        return;
      }

      this.attachSocket(socket, { authTokenId: authResult.tokenId });
    });

    app.get('/api/runners', async () => ({
      runners: this.listRunners(),
      bootingRunners: this.listBootingRunners(),
    }));

    app.post('/api/runners/startup-status', async (request, reply) => {
      const failCheck = this.authFailLimiter.check(request.ip);
      if (!failCheck.allowed) {
        reply.header('Retry-After', String(failCheck.resetAfterSec));
        return reply.code(429).send({
          error: 'too_many_requests',
          message: 'Too many failed runner authentication attempts',
        });
      }

      const providedSecret = extractRunnerSecret(request, this.allowQuerySecret);
      let authResult = verifyRunnerAuth(providedSecret, {
        sharedSecret: this.runnerSharedSecret,
        runnerTokens: this.runnerTokens,
        requireAuth: this.requireRunnerAuth,
      });
      const hasEnvSecrets =
        Boolean(this.runnerSharedSecret) ||
        this.runnerTokens.some((t) => t.token.length > 0);
      if (
        this.runnerTokenStore &&
        (!authResult.authenticated || (!hasEnvSecrets && authResult.authMethod === 'none'))
      ) {
        if (providedSecret) {
          const dbToken = await this.runnerTokenStore.verifyToken(providedSecret).catch(() => null);
          if (dbToken) {
            authResult = {
              authenticated: true,
              authMethod: 'runner_token',
              tokenId: dbToken.name,
            };
          }
        }
        if (!authResult.authenticated || (!hasEnvSecrets && authResult.authMethod === 'none')) {
          const hasDbTokens = await this.runnerTokenStore
            .list()
            .then((rows) => rows.length > 0)
            .catch(() => true);
          if (hasDbTokens || this.requireRunnerAuth) {
            authResult = { authenticated: false, authMethod: 'none', tokenId: null };
          }
        }
      }
      if (!authResult.authenticated) {
        this.authFailLimiter.consume(request.ip);
        return reply.code(401).send({
          error: 'unauthorized',
          message: 'Unauthorized runner secret',
        });
      }

      const parsed = RunnerStartupStatusInputSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({
          error: 'validation_error',
          message:
            parsed.error.issues.map((i) => i.message).join('; ') ||
            'Invalid runner startup status payload',
        });
      }

      const status = this.upsertBootingRunner(parsed.data);
      return { ok: true, status };
    });

    app.get('/api/runners/latest-release', async (request) => {
      const checkedAt = new Date().toISOString();
      if (!this.releaseResolver) {
        return {
          release: null,
          checkedAt,
          error: 'Runner release resolver is not configured',
        };
      }
      const query = request.query as Record<string, unknown> | undefined;
      const refresh = query?.['refresh'] === 'true' || query?.['refresh'] === '1';
      try {
        const release = await this.releaseResolver.getLatestRelease({ refresh });
        return { release, checkedAt };
      } catch (err) {
        return {
          release: null,
          checkedAt,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    });

    app.post<{ Params: { runnerId: string } }>(
      '/api/runners/:runnerId/update',
      async (request, reply) => {
        const parsed = TriggerRunnerUpdateInputSchema.parse(request.body ?? {});
        const result = await this.triggerRunnerUpdate(request.params.runnerId, parsed);
        if (!result.ok) {
          return reply.code(result.statusCode).send({
            error: result.error,
            message: result.message,
          });
        }
        return result.payload;
      },
    );

    app.post<{ Params: { runnerId: string } }>(
      '/api/runners/:runnerId/update/dismiss',
      async (request, reply) => {
        const result = this.dismissRunnerUpdateStatus(request.params.runnerId);
        if (!result.ok) {
          return reply.code(result.statusCode).send({
            error: result.error,
            message: result.message,
          });
        }
        return { runner: result.runner };
      },
    );

    app.put<{ Params: { runnerId: string } }>(
      '/api/runners/:runnerId/concurrency',
      async (request, reply) => {
        const parsed = SetRunnerConcurrencyInputSchema.parse(request.body);
        const updated = await this.setRunnerConcurrency(
          request.params.runnerId,
          parsed.maxConcurrentTurns,
        );
        if (!updated) {
          return reply.code(404).send({
            error: 'not_found',
            message: `Runner "${request.params.runnerId}" is not connected`,
          });
        }
        return { runner: updated };
      },
    );

    app.post<{ Params: { runnerId: string } }>(
      '/api/runners/:runnerId/strata/control',
      async (request, reply) => {
        const parsed = StrataControlInputSchema.parse(request.body ?? {});
        const runner = this.runners.get(request.params.runnerId);
        if (!runner) {
          return reply.code(404).send({
            error: 'not_found',
            message: `Runner "${request.params.runnerId}" is not connected`,
          });
        }
        try {
          const result = await this.controlStrata({
            runnerId: request.params.runnerId,
            action: parsed.action,
            preset: parsed.preset,
            model: parsed.model,
            instanceId: parsed.instanceId,
            reason: 'manual',
            ...(parsed.force !== undefined ? { force: parsed.force } : {}),
          });
          return {
            ok: result.ok,
            runner: result.runner,
            strata: result.strata,
            ...(result.error ? { error: result.error } : {}),
          };
        } catch (err) {
          const statusCode =
            typeof (err as { httpStatus?: unknown }).httpStatus === 'number'
              ? (err as { httpStatus: number }).httpStatus
              : 500;
          return reply.code(statusCode).send({
            error: (err as { code?: string }).code ?? 'strata_control_failed',
            message: err instanceof Error ? err.message : String(err),
          });
        }
      },
    );

    app.put<{ Params: { runnerId: string } }>(
      '/api/runners/:runnerId/strata/config',
      async (request, reply) => {
        const parsed = UpdateRunnerStrataConfigInputSchema.parse(request.body ?? {});
        const runner = this.runners.get(request.params.runnerId);
        if (!runner) {
          return reply.code(404).send({
            error: 'not_found',
            message: `Runner "${request.params.runnerId}" is not connected`,
          });
        }
        try {
          const result = await this.updateStrataConfig({
            runnerId: request.params.runnerId,
            autoStartEnabled: parsed.autoStartEnabled,
            idleStopMinutes: parsed.idleStopMinutes,
            preset: parsed.preset,
            model: parsed.model,
            contextTokens: parsed.contextTokens,
            dataDir: parsed.dataDir,
            switchOnRequest: parsed.switchOnRequest,
            instanceId: parsed.instanceId,
          });
          if (!result.ok) {
            return reply.code(400).send({
              error: 'invalid_strata_config',
              message: result.error ?? 'Failed to update Strata configuration',
            });
          }
          return {
            runner: result.runner,
            strata: result.strata,
          };
        } catch (err) {
          const statusCode =
            typeof (err as { httpStatus?: unknown }).httpStatus === 'number'
              ? (err as { httpStatus: number }).httpStatus
              : 500;
          return reply.code(statusCode).send({
            error: (err as { code?: string }).code ?? 'strata_config_failed',
            message: err instanceof Error ? err.message : String(err),
          });
        }
      },
    );

    app.post<{ Params: { runnerId: string } }>(
      '/api/runners/:runnerId/clear-memory',
      async (request, reply) => {
        const parsed = ClearMemoryInputSchema.parse(request.body ?? {});
        const runner = this.runners.get(request.params.runnerId);
        if (!runner) {
          return reply.code(404).send({
            error: 'not_found',
            message: `Runner "${request.params.runnerId}" is not connected`,
          });
        }
        try {
          const outcome = await this.clearRunnerMemory({
            runnerId: request.params.runnerId,
            mode: parsed.mode,
            unloadStrata: parsed.unloadStrata,
          });
          return {
            ok: outcome.result.ok,
            result: outcome.result,
            runner: outcome.runner,
          };
        } catch (err) {
          const statusCode =
            typeof (err as { httpStatus?: unknown }).httpStatus === 'number'
              ? (err as { httpStatus: number }).httpStatus
              : 500;
          return reply.code(statusCode).send({
            error: (err as { code?: string }).code ?? 'clear_memory_failed',
            message: err instanceof Error ? err.message : String(err),
          });
        }
      },
    );

    app.post<{ Params: { runnerId: string } }>(
      '/api/runners/:runnerId/harnesses/sync',
      async (request, reply) => {
        const parsed = TriggerHarnessSyncInputSchema.parse(request.body ?? {});
        const result = await this.triggerHarnessSync({
          runnerId: request.params.runnerId,
          mode: parsed.mode,
          harnesses: parsed.harnesses,
          companionIds: parsed.companionIds,
          force: parsed.force,
        });
        if (!result.ok) {
          return reply.code(result.statusCode).send({
            error: result.error,
            message: result.message,
          });
        }
        return result.payload;
      },
    );

    app.post('/api/runners/harnesses/sync-all', async (request) => {
      const parsed = TriggerHarnessSyncInputSchema.parse(request.body ?? {});
      return this.triggerFleetHarnessSync({
        mode: parsed.mode,
        harnesses: parsed.harnesses,
        companionIds: parsed.companionIds,
        force: parsed.force,
      });
    });
  }

  /**
   * Attaches a newly authenticated runner WebSocket connection.
   */
  attachSocket(
    socket: WebSocket,
    meta: {
      authTokenId?: string | null;
      authTokenDbId?: string | null;
      tokenLabelsOverride?: string[] | null;
      tokenPriorityOverride?: number | null;
      tokenDedicatedOverride?: boolean | null;
      tokenAgentExecutionOverride?: boolean | null;
      tokenGpuInferenceOverride?: boolean | null;
      initialFrames?: RawData[];
    } = {},
  ): void {
    if (socket.readyState !== WS_OPEN) {
      return;
    }

    let boundRunnerId: string | null = null;
    const authTokenId = meta.authTokenId ?? null;
    const authTokenDbId = meta.authTokenDbId ?? null;
    const tokenLabelsOverride = meta.tokenLabelsOverride ?? null;
    const tokenPriorityOverride = normalizePriorityOverride(meta.tokenPriorityOverride);
    const tokenDedicatedOverride = normalizeDedicatedOverride(meta.tokenDedicatedOverride);
    const tokenAgentExecutionOverride = normalizeDedicatedOverride(
      meta.tokenAgentExecutionOverride,
    );
    const tokenGpuInferenceOverride = normalizeDedicatedOverride(meta.tokenGpuInferenceOverride);

    const processFrame = (rawData: RawData) => {
      let json: unknown;
      try {
        const text = typeof rawData === 'string' ? rawData : rawData.toString('utf8');
        json = JSON.parse(text);
      } catch {
        return;
      }

      const parsed = RunnerToServerMessageSchema.safeParse(json);
      if (!parsed.success) {
        return;
      }

      const message = parsed.data;
      if (message.type === 'runner_hello') {
        boundRunnerId = message.runnerId;
      }
      this.handleMessage(
        socket,
        message,
        boundRunnerId,
        authTokenId,
        authTokenDbId,
        tokenLabelsOverride,
        tokenPriorityOverride,
        tokenDedicatedOverride,
        tokenAgentExecutionOverride,
        tokenGpuInferenceOverride,
      );
    };

    socket.on('message', processFrame);

    const cleanup = () => {
      if (boundRunnerId) {
        this.handleRunnerDisconnect(boundRunnerId, socket);
      }
    };

    socket.on('close', cleanup);
    socket.on('error', cleanup);
    socket.on('pong', () => {
      if (!boundRunnerId) return;
      const active = this.runners.get(boundRunnerId);
      if (active && active.socket === socket) {
        active.missedPongs = 0;
      }
    });

    if (meta.initialFrames && meta.initialFrames.length > 0) {
      for (const frame of meta.initialFrames) {
        processFrame(frame);
      }
    }
  }

  /**
   * Immediately disconnects any active runners authenticated with a revoked DB token.
   */
  disconnectByTokenId(tokenDbId: string): number {
    let count = 0;
    for (const [runnerId, runner] of Array.from(this.runners.entries())) {
      if (runner.authTokenDbId !== tokenDbId) continue;
      count += 1;
      try {
        runner.socket.close(4401, 'Runner token revoked');
      } catch {
        // ignore
      }
      this.handleRunnerDisconnect(runnerId, runner.socket);
    }
    return count;
  }

  /**
   * Updates effective labels & scheduling overrides for all connected runners
   * authenticated with `tokenDbId`. Pass `null` for a field to fall back to
   * each runner's `.env` / `runner_hello` value.
   */
  applyTokenOverrides(
    tokenDbId: string,
    overrides: {
      labels?: string[] | null;
      priority?: number | null;
      dedicated?: boolean | null;
      agentExecution?: boolean | null;
      gpuInference?: boolean | null;
    },
  ): RunnerConnectionInfo[] {
    const hasAnyOverrideField =
      overrides.labels !== undefined ||
      overrides.priority !== undefined ||
      overrides.dedicated !== undefined ||
      overrides.agentExecution !== undefined ||
      overrides.gpuInference !== undefined;
    if (!hasAnyOverrideField) return [];

    const normalizedLabels =
      overrides.labels === undefined
        ? undefined
        : overrides.labels === null
          ? null
          : normalizeLabelList(overrides.labels);
    const normalizedPriority =
      overrides.priority === undefined ? undefined : normalizePriorityOverride(overrides.priority);
    const normalizedDedicated =
      overrides.dedicated === undefined
        ? undefined
        : normalizeDedicatedOverride(overrides.dedicated);
    const normalizedAgentExecution =
      overrides.agentExecution === undefined
        ? undefined
        : normalizeDedicatedOverride(overrides.agentExecution);
    const normalizedGpuInference =
      overrides.gpuInference === undefined
        ? undefined
        : normalizeDedicatedOverride(overrides.gpuInference);

    const updated: RunnerConnectionInfo[] = [];
    for (const runner of this.runners.values()) {
      if (runner.authTokenDbId !== tokenDbId) continue;
      if (normalizedLabels !== undefined) {
        runner.tokenLabelsOverride = normalizedLabels;
      }
      if (normalizedPriority !== undefined) {
        runner.tokenPriorityOverride = normalizedPriority;
      }
      if (normalizedDedicated !== undefined) {
        runner.tokenDedicatedOverride = normalizedDedicated;
      }
      if (normalizedAgentExecution !== undefined) {
        runner.tokenAgentExecutionOverride = normalizedAgentExecution;
      }
      if (normalizedGpuInference !== undefined) {
        runner.tokenGpuInferenceOverride = normalizedGpuInference;
      }
      this.refreshRunnerSchedulingInfo(runner);
      this.sendSyncRunnerState(runner);
      updated.push({
        ...runner.info,
        activeTurnIds: Array.from(runner.activeTurns),
      });
    }
    return updated;
  }

  private sendSyncRunnerState(runner: ConnectedRunner): void {
    if (runner.socket.readyState !== WS_OPEN) return;
    try {
      this.sendToRunner(runner, {
        type: 'sync_runner_state',
        agentExecution: runner.info.agentExecution,
        labels: runner.info.labels,
      });
    } catch {
      // ignore send errors on closing socket
    }
  }

  /** Re-resolves and writes effective labels/priority/dedicated onto a connected runner's info. */
  private refreshRunnerSchedulingInfo(runner: ConnectedRunner): void {
    const resolvedLabels = resolveEffectiveRunnerLabels(
      runner.reportedLabels,
      runner.tokenLabelsOverride,
    );
    runner.info.labels = resolvedLabels.labels;
    runner.info.reportedLabels = [...runner.reportedLabels];
    runner.info.labelSource = resolvedLabels.labelSource;

    const scheduling = resolveEffectiveRunnerScheduling(
      runner.info.role,
      {
        priority: runner.reportedPriority,
        dedicated: runner.reportedDedicated,
        agentExecution: runner.reportedAgentExecution,
        gpuInference: runner.reportedGpuInference,
        gpus: runner.reportedGpus,
      },
      {
        priority: runner.tokenPriorityOverride,
        dedicated: runner.tokenDedicatedOverride,
        agentExecution: runner.tokenAgentExecutionOverride,
        gpuInference: runner.tokenGpuInferenceOverride,
      },
    );
    runner.info.priority = scheduling.priority;
    runner.info.dedicated = scheduling.dedicated;
    runner.info.reportedPriority = runner.reportedPriority ?? undefined;
    runner.info.reportedDedicated = runner.reportedDedicated ?? undefined;
    runner.info.prioritySource = scheduling.prioritySource;
    runner.info.dedicatedSource = scheduling.dedicatedSource;
    runner.info.agentExecution = scheduling.agentExecution;
    runner.info.reportedAgentExecution = runner.reportedAgentExecution ?? undefined;
    runner.info.agentExecutionSource = scheduling.agentExecutionSource;
    runner.info.gpuInference = scheduling.gpuInference;
    runner.info.reportedGpuInference = runner.reportedGpuInference ?? undefined;
    runner.info.gpuInferenceSource = scheduling.gpuInferenceSource;
    runner.info.gpus = [...runner.reportedGpus];
  }

  private handleMessage(
    socket: WebSocket,
    message: RunnerToServerMessage,
    boundRunnerId: string | null,
    authTokenId: string | null = null,
    authTokenDbId: string | null = null,
    tokenLabelsOverride: string[] | null = null,
    tokenPriorityOverride: number | null = null,
    tokenDedicatedOverride: boolean | null = null,
    tokenAgentExecutionOverride: boolean | null = null,
    tokenGpuInferenceOverride: boolean | null = null,
  ): void {
    switch (message.type) {
      case 'runner_hello': {
        const nowIso = new Date().toISOString();
        const existing = this.runners.get(message.runnerId);
        if (existing && existing.socket !== socket && existing.socket.readyState === WS_OPEN) {
          const sameCredential =
            (existing.authTokenDbId ?? null) === (authTokenDbId ?? null) &&
            (existing.info.authTokenId ?? null) === (authTokenId ?? null);
          if (!sameCredential) {
            this.logger?.warn(
              {
                event: 'runner_id_hijack_rejected',
                runnerId: message.runnerId,
                existingTokenDbId: existing.authTokenDbId ?? null,
                existingTokenId: existing.info.authTokenId ?? null,
                incomingTokenDbId: authTokenDbId ?? null,
                incomingTokenId: authTokenId ?? null,
              },
              'runner_id_hijack_rejected',
            );
            try {
              socket.close(4409, 'Runner ID already claimed by another credential');
            } catch {
              // ignore
            }
            return;
          }
          try {
            existing.socket.close(1000, 'Replaced by new connection');
          } catch {
            // ignore
          }
        }
        const role: RunnerRole = message.role ?? 'pooled';
        const reportedLabels = normalizeLabelList(message.labels ?? []);
        const effective = resolveEffectiveRunnerLabels(
          reportedLabels,
          tokenLabelsOverride,
        );
        const reportedPriority =
          message.priority !== undefined
            ? (normalizePriorityOverride(message.priority) ?? undefined)
            : undefined;
        const reportedDedicated =
          message.dedicated !== undefined ? Boolean(message.dedicated) : undefined;
        const reportedAgentExecution =
          message.agentExecution !== undefined ? Boolean(message.agentExecution) : undefined;
        const reportedGpuInference =
          message.gpuInference !== undefined ? Boolean(message.gpuInference) : undefined;
        const reportedGpus = message.gpus ?? [];
        const scheduling = resolveEffectiveRunnerScheduling(
          role,
          {
            priority: reportedPriority,
            dedicated: reportedDedicated,
            agentExecution: reportedAgentExecution,
            gpuInference: reportedGpuInference,
            gpus: reportedGpus,
          },
          {
            priority: tokenPriorityOverride,
            dedicated: tokenDedicatedOverride,
            agentExecution: tokenAgentExecutionOverride,
            gpuInference: tokenGpuInferenceOverride,
          },
        );
        const strataInstances = normalizeRunnerStrataInstances(
          message.strataInstances,
          message.strata,
        );

        let updateStatus: RunnerUpdateStatus | null | undefined = undefined;
        let shouldClearUpdateResultOnRunner = false;
        const pendingUpdate = this.pendingUpdateTargets.get(message.runnerId);
        if (pendingUpdate) {
          this.pendingUpdateTargets.delete(message.runnerId);
          this.drainingRunnerIds.delete(message.runnerId);
          if (Date.now() - pendingUpdate.startedAt <= this.pendingUpdateTtlMs) {
            const matchedTarget =
              compareSemver(message.version, pendingUpdate.targetVersion) === 0 ||
              message.version.trim().replace(/^v/i, '') ===
                pendingUpdate.targetVersion.trim().replace(/^v/i, '');
            if (matchedTarget) {
              updateStatus = null;
              shouldClearUpdateResultOnRunner = true;
              this.logger?.info(
                {
                  event: 'runner_update_succeeded',
                  runnerId: message.runnerId,
                  hostname: message.hostname,
                  currentVersion: message.version,
                  targetVersion: pendingUpdate.targetVersion,
                },
                'Runner update succeeded',
              );
            } else if (message.lastUpdateResult) {
              const targetVersion =
                message.lastUpdateResult.targetVersion ?? pendingUpdate.targetVersion;
              const failureMessage =
                message.lastUpdateResult.status === 'rolled_back'
                  ? `Rolled back: ${message.lastUpdateResult.message}`
                  : message.lastUpdateResult.message;
              updateStatus = {
                state: 'failed',
                ...(targetVersion ? { targetVersion } : {}),
                message: failureMessage,
                updatedAt: message.lastUpdateResult.timestamp,
              };
              this.logger?.warn(
                {
                  event: 'runner_update_reconcile_failed',
                  runnerId: message.runnerId,
                  hostname: message.hostname,
                  currentVersion: message.version,
                  targetVersion,
                  status: message.lastUpdateResult.status,
                  message: message.lastUpdateResult.message,
                },
                'Runner reconnected after failed/rolled-back update',
              );
            } else {
              updateStatus = {
                state: 'failed',
                targetVersion: pendingUpdate.targetVersion,
                message: 'Runner reconnected on previous version (update may have rolled back)',
                updatedAt: nowIso,
              };
              this.logger?.warn(
                {
                  event: 'runner_update_reconnected_previous_version',
                  runnerId: message.runnerId,
                  hostname: message.hostname,
                  currentVersion: message.version,
                  targetVersion: pendingUpdate.targetVersion,
                },
                'Runner reconnected on previous version (update may have rolled back)',
              );
            }
          }
        }
        // A stale/expired pending-update entry above must not swallow the
        // runner's persisted failure/rollback report: every non-expired branch
        // assigns `updateStatus`, so this guard only runs when none did.
        if (updateStatus === undefined && message.lastUpdateResult) {
          const targetVer = message.lastUpdateResult.targetVersion;
          const versionSatisfied =
            Boolean(targetVer) &&
            ((compareSemver(message.version, targetVer!) ?? -1) >= 0 ||
              message.version.trim().replace(/^v/i, '') ===
                targetVer!.trim().replace(/^v/i, ''));
          if (versionSatisfied) {
            updateStatus = null;
            shouldClearUpdateResultOnRunner = true;
            this.logger?.info(
              {
                event: 'runner_update_satisfied',
                runnerId: message.runnerId,
                hostname: message.hostname,
                currentVersion: message.version,
                targetVersion: targetVer,
              },
              'Runner update result satisfied by current version',
            );
          } else {
            updateStatus = {
              state: 'failed',
              ...(targetVer ? { targetVersion: targetVer } : {}),
              message:
                message.lastUpdateResult.status === 'rolled_back'
                  ? `Rolled back: ${message.lastUpdateResult.message}`
                  : message.lastUpdateResult.message,
              updatedAt: message.lastUpdateResult.timestamp,
            };
            this.logger?.warn(
              {
                event: 'runner_update_reconcile_failed',
                runnerId: message.runnerId,
                hostname: message.hostname,
                currentVersion: message.version,
                targetVersion: targetVer,
                status: message.lastUpdateResult.status,
                message: message.lastUpdateResult.message,
              },
              'Runner reported persisted update failure/rollback',
            );
          }
        }
        if (shouldClearUpdateResultOnRunner) {
          try {
            socket.send(JSON.stringify({ type: 'clear_update_result' }));
          } catch {
            // Best effort
          }
        }

        const activeTurns = new Set(message.activeTurnIds);
        const reportedMaxConcurrentTurns = message.maxConcurrentTurns;
        const cachedConcurrencyOverride = this.runnerConcurrencyOverrides.get(message.runnerId);
        const effectiveMaxConcurrentTurns =
          cachedConcurrencyOverride ??
          reportedMaxConcurrentTurns ??
          DEFAULT_RUNNER_MAX_CONCURRENT_TURNS;
        const maxConcurrentTurnsSource: 'runner' | 'server' =
          cachedConcurrencyOverride !== undefined ? 'server' : 'runner';

        const connectedRunner: ConnectedRunner = {
          socket,
          activeTurns,
          reservedTurns: new Set(),
          missedPongs: 0,
          authTokenDbId,
          reportedLabels,
          tokenLabelsOverride:
            tokenLabelsOverride === null ? null : normalizeLabelList(tokenLabelsOverride),
          reportedMaxConcurrentTurns,
          reportedPriority,
          reportedDedicated,
          reportedAgentExecution,
          reportedGpuInference,
          reportedGpus,
          tokenPriorityOverride,
          tokenDedicatedOverride,
          tokenAgentExecutionOverride,
          tokenGpuInferenceOverride,
          info: {
            runnerId: message.runnerId,
            hostname: message.hostname,
            platform: message.platform,
            ...(message.arch ? { arch: message.arch } : {}),
            version: message.version,
            role,
            labels: effective.labels,
            reportedLabels,
            labelSource: effective.labelSource,
            priority: scheduling.priority,
            dedicated: scheduling.dedicated,
            reportedPriority,
            reportedDedicated,
            prioritySource: scheduling.prioritySource,
            dedicatedSource: scheduling.dedicatedSource,
            agentExecution: scheduling.agentExecution,
            reportedAgentExecution,
            agentExecutionSource: scheduling.agentExecutionSource,
            gpuInference: scheduling.gpuInference,
            reportedGpuInference,
            gpuInferenceSource: scheduling.gpuInferenceSource,
            gpus: reportedGpus,
            strataInstances,
            authTokenId,
            capabilities: message.capabilities,
            activeTurnIds: Array.from(activeTurns),
            connectedAt: nowIso,
            lastHeartbeatAt: nowIso,
            selfUpdateSupported: message.selfUpdateSupported ?? false,
            ...(message.execPath !== undefined ? { execPath: message.execPath } : {}),
            ...(message.stagedBinary !== undefined ? { stagedBinary: message.stagedBinary } : {}),
            ...(updateStatus !== undefined ? { updateStatus } : {}),
            ...(message.desktopLocked !== undefined
              ? { desktopLocked: message.desktopLocked }
              : {}),
            ...(message.strata !== undefined ? { strata: message.strata } : {}),
            ...(message.visualCaptureAvailable !== undefined
              ? { visualCaptureAvailable: message.visualCaptureAvailable }
              : {}),
            ...(message.npxAvailable !== undefined
              ? { npxAvailable: message.npxAvailable }
              : {}),
            ...(message.trivyAvailable !== undefined
              ? { trivyAvailable: message.trivyAvailable }
              : {}),
            ...(message.trivyVersion !== undefined
              ? { trivyVersion: message.trivyVersion }
              : {}),
            authSyncEnabled: message.authSyncEnabled ?? true,
            authBundleHashes: message.authBundleHashes ?? {},
            authBundleVersions: message.authBundleVersions ?? {},
            authSyncErrors: message.authSyncErrors ?? {},
            ...(message.totalMemoryMb !== undefined ? { totalMemoryMb: message.totalMemoryMb } : {}),
            maxConcurrentTurns: effectiveMaxConcurrentTurns,
            ...(reportedMaxConcurrentTurns !== undefined
              ? { reportedMaxConcurrentTurns }
              : {}),
            maxConcurrentTurnsSource,
            queuedTurns: 0,
            ...(message.harnessSyncStatus !== undefined
              ? { harnessSyncStatus: message.harnessSyncStatus }
              : {}),
          },
        };
        this.runners.set(message.runnerId, connectedRunner);
        this.bootingRunners.delete(message.runnerId);
        if (message.strata) {
          this.handleStrataStatusUpdated(connectedRunner, null, message.strata);
        }

        this.sendSyncRunnerState(connectedRunner);
        if (
          cachedConcurrencyOverride !== undefined &&
          reportedMaxConcurrentTurns !== cachedConcurrencyOverride &&
          socket.readyState === WS_OPEN
        ) {
          this.sendToRunner(connectedRunner, {
            type: 'update_runner_config',
            maxConcurrentTurns: cachedConcurrencyOverride,
          });
        }
        // Re-sync the full centrally managed fleet set on connect. Always sent
        // (even when empty) so a runner that reconnected after a server-side
        // reset reconciles its applied keys back to boot values.
        if (socket.readyState === WS_OPEN) {
          try {
            this.sendToRunner(connectedRunner, {
              type: 'update_runner_config',
              fleetDefaults: this.fleetDefaults,
            });
          } catch {
            // Runner vanished before receiving fleet defaults; re-sent on next hello.
          }
        }
        void this.syncRunnerConcurrencyFromStore(message.runnerId, connectedRunner);
        this.pumpRunnerWaiters();

        // Reconcile any active turns reported in `runner_hello` that the server
        // is no longer awaiting (e.g., after a WebSocket reconnect).
        if (message.activeTurnIds.length > 0) {
          const awaitedTurnIds = new Set<string>();
          for (const pending of this.pendingTurnResults.values()) {
            if (pending.runnerId === message.runnerId && pending.turnId) {
              awaitedTurnIds.add(pending.turnId);
            }
          }
          for (const orphanTurnId of message.activeTurnIds) {
            if (awaitedTurnIds.has(orphanTurnId)) continue;
            this.logger?.warn(
              {
                event: 'runner_orphan_turn_cancelled',
                runnerId: message.runnerId,
                turnId: orphanTurnId,
              },
              'Cancelling orphaned turn reported in runner_hello',
            );
            connectedRunner.activeTurns.delete(orphanTurnId);
            connectedRunner.info.activeTurnIds = Array.from(connectedRunner.activeTurns);
            try {
              this.sendToRunner(connectedRunner, {
                type: 'cancel_turn',
                requestId: randomUUID(),
                sessionId: 'unknown',
                turnId: orphanTurnId,
                reason: 'Orphaned turn after runner reconnect',
              });
            } catch {
              // ignore send errors on closing socket
            }
          }
        }

        if (
          this.cliAuthVaultStore &&
          message.authSyncEnabled !== false &&
          connectedRunner.info.agentExecution !== false
        ) {
          void this.syncRunnerAuthVaultOnHello(
            connectedRunner,
            message.authBundleHashes ?? {},
          ).catch((err) => {
            this.logger?.warn(
              {
                runnerId: message.runnerId,
                error: err instanceof Error ? err.message : String(err),
              },
              'auth_vault_hello_sync_failed',
            );
          });
        }

        if (authTokenDbId && this.runnerTokenStore) {
          void this.runnerTokenStore.recordUsage(authTokenDbId, message.runnerId).catch(() => {
            // ignore usage recording failures
          });
        }
        this.logger?.info(
          {
            event: 'runner_connected',
            runnerId: message.runnerId,
            hostname: message.hostname,
            platform: message.platform,
            arch: message.arch,
            version: message.version,
            role,
            labels: effective.labels,
            reportedLabels,
            labelSource: effective.labelSource,
            priority: scheduling.priority,
            dedicated: scheduling.dedicated,
            prioritySource: scheduling.prioritySource,
            dedicatedSource: scheduling.dedicatedSource,
            selfUpdateSupported: message.selfUpdateSupported ?? false,
            desktopLocked: message.desktopLocked,
            authTokenId,
          },
          'runner_connected',
        );
        if (this.onRunnerConnected) {
          void Promise.resolve(this.onRunnerConnected(message.runnerId)).catch(() => {
            // ignore connect hook errors
          });
        }
        break;
      }

      case 'runner_heartbeat': {
        const runner = this.runners.get(message.runnerId);
        if (!runner) return;
        runner.missedPongs = 0;
        const prevActiveSize = runner.activeTurns.size;
        runner.activeTurns = new Set(message.activeTurnIds);
        runner.info.activeTurnIds = Array.from(runner.activeTurns);
        if (runner.activeTurns.size < prevActiveSize) {
          this.pumpRunnerWaiters();
        }
        runner.info.lastHeartbeatAt = new Date().toISOString();
        if (this.onActiveSessionsHeartbeat && message.activeTurnIds.length > 0) {
          const activeTurnSet = new Set(message.activeTurnIds);
          const nowMs = Date.now();
          const dueSessionIds: string[] = [];
          const seenSessions = new Set<string>();
          for (const pending of this.pendingTurnResults.values()) {
            if (!pending.turnId || !pending.sessionId) continue;
            if (!activeTurnSet.has(pending.turnId)) continue;
            if (seenSessions.has(pending.sessionId)) continue;
            seenSessions.add(pending.sessionId);
            const lastTouch = this.lastSessionHeartbeatTouchAt.get(pending.sessionId) ?? 0;
            if (nowMs - lastTouch >= 60_000) {
              this.lastSessionHeartbeatTouchAt.set(pending.sessionId, nowMs);
              dueSessionIds.push(pending.sessionId);
            }
          }
          if (dueSessionIds.length > 0) {
            void Promise.resolve(this.onActiveSessionsHeartbeat(dueSessionIds)).catch(() => {});
          }
        }
        runner.info.cpuLoad = message.cpuLoad;
        runner.info.freeMemoryMb = message.freeMemoryMb;
        if (message.totalMemoryMb !== undefined) {
          runner.info.totalMemoryMb = message.totalMemoryMb;
        }
        runner.info.diskFreeMb = message.diskFreeMb;
        if (message.capabilities !== undefined) {
          // Refreshed capability snapshot (CLIs installed after startup, etc.)
          runner.info.capabilities = message.capabilities;
        }
        if (message.desktopLocked !== undefined) {
          runner.info.desktopLocked = message.desktopLocked;
        }
        if (message.visualCaptureAvailable !== undefined) {
          runner.info.visualCaptureAvailable = message.visualCaptureAvailable;
        }
        if (message.npxAvailable !== undefined) {
          runner.info.npxAvailable = message.npxAvailable;
        }
        if (message.trivyAvailable !== undefined) {
          runner.info.trivyAvailable = message.trivyAvailable;
        }
        if (message.trivyVersion !== undefined) {
          runner.info.trivyVersion = message.trivyVersion;
        }
        if (message.harnessSyncStatus !== undefined) {
          runner.info.harnessSyncStatus = message.harnessSyncStatus;
        }
        if (message.agentExecution !== undefined || message.gpuInference !== undefined || message.gpus !== undefined) {
          if (message.agentExecution !== undefined) {
            runner.reportedAgentExecution = Boolean(message.agentExecution);
          }
          if (message.gpuInference !== undefined) {
            runner.reportedGpuInference = Boolean(message.gpuInference);
          }
          if (message.gpus !== undefined) {
            runner.reportedGpus = [...message.gpus];
          }
          const resolved = resolveEffectiveRunnerScheduling(
            runner.info.role,
            {
              priority: runner.reportedPriority,
              dedicated: runner.reportedDedicated,
              agentExecution: runner.reportedAgentExecution,
              gpuInference: runner.reportedGpuInference,
              gpus: runner.reportedGpus,
            },
            {
              priority: runner.tokenPriorityOverride,
              dedicated: runner.tokenDedicatedOverride,
              agentExecution: runner.tokenAgentExecutionOverride,
              gpuInference: runner.tokenGpuInferenceOverride,
            },
          );
          runner.info.agentExecution = resolved.agentExecution;
          runner.info.agentExecutionSource = resolved.agentExecutionSource;
          runner.info.gpuInference = resolved.gpuInference;
          runner.info.gpuInferenceSource = resolved.gpuInferenceSource;
          runner.info.gpus = [...runner.reportedGpus];
        }
        if (message.strataInstances !== undefined) {
          runner.info.strataInstances = normalizeRunnerStrataInstances(
            message.strataInstances,
            message.strata ?? runner.info.strata,
          );
        }
        if (message.strata !== undefined) {
          const prevStrata = runner.info.strata ?? null;
          runner.info.strata = message.strata;
          if (message.strata) {
            this.handleStrataStatusUpdated(runner, prevStrata, message.strata);
          }
        }
        break;
      }

      case 'runner_update_status': {
        const runner = this.runners.get(message.runnerId);
        if (!runner) return;
        runner.info.updateStatus = {
          state: message.state,
          ...(message.targetVersion ? { targetVersion: message.targetVersion } : {}),
          ...(message.message ? { message: message.message } : {}),
          ...(message.progressPct !== undefined ? { progressPct: message.progressPct } : {}),
          updatedAt: message.timestamp,
        };
        const logPayload = {
          event: 'runner_update_status',
          runnerId: message.runnerId,
          hostname: runner.info.hostname,
          requestId: message.requestId,
          state: message.state,
          ...(message.targetVersion !== undefined ? { targetVersion: message.targetVersion } : {}),
          ...(message.progressPct !== undefined ? { progressPct: message.progressPct } : {}),
          ...(message.message !== undefined ? { message: message.message } : {}),
        };
        if (message.state === 'failed') {
          this.logger?.warn(logPayload, 'Runner update failed');
        } else {
          this.logger?.info(logPayload, 'Runner update status changed');
        }
        if (message.state === 'failed') {
          const pendingUpdate = this.pendingUpdateTargets.get(message.runnerId);
          if (pendingUpdate) {
            this.pendingUpdateTargets.delete(message.runnerId);
            this.drainingRunnerIds.delete(message.runnerId);
            this.pumpRunnerWaiters();
          }
        }
        break;
      }

      case 'desktop_lock_alert': {
        const runnerId = message.runnerId || boundRunnerId;
        if (!runnerId) return;
        const runner = this.runners.get(runnerId);
        if (!runner) return;
        runner.info.desktopLocked = true;
        this.sendDesktopLockPushAlert(runner, {
          sessionId: message.sessionId,
          turnId: message.turnId,
          detail: message.detail,
        });
        break;
      }

      case 'turn_event': {
        if (
          message.event.type !== 'turn_cancelled' &&
          this.cancelledTurnIds.has(message.event.turnId)
        ) {
          // Drop trailing events from cancelled turns so nothing leaks to the
          // event bus or the dispatch's onEvent listener.
          break;
        }
        for (const pending of this.pendingTurnResults.values()) {
          if (pending.turnId === message.event.turnId) {
            pending.resetInactivityTimer?.();
          }
        }
        const listener = this.turnEventListeners.get(message.event.turnId);
        if (listener) {
          void Promise.resolve(listener(message.event));
        } else if (this.eventBus) {
          if (
            message.event.type === 'turn_cancelled' &&
            this.cancelledTurnIds.has(message.event.turnId)
          ) {
            // The orchestrator already published the authoritative `turn_cancelled`
            // event in `cancelActiveTurn()`; suppress late runner fallthrough.
            break;
          }
          this.eventBus.publish(message.event.sessionId, message.event);
        }
        break;
      }

      case 'turn_result': {
        if (this.timedOutRequestIds.has(message.requestId)) {
          this.timedOutRequestIds.delete(message.requestId);
          break;
        }
        const wasCancelled = this.cancelledTurnIds.has(message.turnId);
        this.cancelledTurnIds.delete(message.turnId);
        // Normalize late `failed` results for cancelled turns so they can
        // never trigger quota-health penalties or failover upstream.
        const normalized: RunnerTurnResultMessage =
          wasCancelled && message.status !== 'cancelled'
            ? {
                ...message,
                status: 'cancelled',
                errorCode: message.errorCode ?? 'cancelled',
              }
            : message;
        const pending = this.pendingTurnResults.get(message.requestId);
        if (pending) {
          clearTimeout(pending.timer);
          if (pending.inactivityTimer) clearTimeout(pending.inactivityTimer);
          this.pendingTurnResults.delete(message.requestId);
          this.turnEventListeners.delete(message.turnId);
          this.turnRunnerMap.delete(message.turnId);
          const runner = this.runners.get(pending.runnerId);
          if (runner) {
            runner.activeTurns.delete(message.turnId);
            runner.reservedTurns.delete(message.turnId);
            runner.info.activeTurnIds = Array.from(runner.activeTurns);
          }
          pending.resolve(normalized);
          this.pumpRunnerWaiters();
        }
        break;
      }

      case 'diff_result': {
        const pending = this.pendingDiffResults.get(message.requestId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingDiffResults.delete(message.requestId);
          pending.resolve(message);
        }
        break;
      }

      case 'command_result': {
        const pending = this.pendingCommandResults.get(message.requestId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingCommandResults.delete(message.requestId);
          pending.resolve(message);
        }
        break;
      }

      case 'worktree_gc_result': {
        const pending = this.pendingWorktreeGcResults.get(message.requestId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingWorktreeGcResults.delete(message.requestId);
          pending.resolve(message);
        }
        break;
      }

      case 'benchmark_verify_result': {
        const pending = this.pendingBenchmarkVerifyResults.get(message.requestId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingBenchmarkVerifyResults.delete(message.requestId);
          pending.resolve(message);
        }
        break;
      }

      case 'benchmark_capture_result': {
        const pending = this.pendingBenchmarkCaptureResults.get(message.requestId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingBenchmarkCaptureResults.delete(message.requestId);
          pending.resolve(message);
        }
        break;
      }

      case 'security_scan_result': {
        const pending = this.pendingSecurityScans.get(message.scanId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingSecurityScans.delete(message.scanId);
          pending.resolve(message);
        }
        break;
      }

      case 'auth_vault_update': {
        void this.handleAuthVaultUpdateMessage(message, boundRunnerId);
        break;
      }

      case 'auth_vault_sync_ack': {
        const runner = this.runners.get(message.runnerId || boundRunnerId || '');
        if (runner) {
          runner.info.authBundleHashes = message.appliedHashes;
          if (message.appliedVersions) {
            runner.info.authBundleVersions = message.appliedVersions;
          }
          // Always overwrite (defaulting to `{}`) so cleared runner errors disappear from the UI.
          runner.info.authSyncErrors = message.syncErrors ?? {};
        }
        if (message.requestId) {
          const pending = this.pendingAuthVaultSyncs.get(message.requestId);
          if (pending) {
            clearTimeout(pending.timer);
            this.pendingAuthVaultSyncs.delete(message.requestId);
            pending.resolve(message);
          }
        }
        break;
      }

      case 'provider_health_report': {
        const runnerId = message.runnerId || boundRunnerId || 'unknown';
        const runner = this.runners.get(runnerId);
        // Ignore health reports from inference-only runners so a
        // local desktop lacking a companion or harness cannot clobber global
        // provider health reported by agent-capable runners.
        if (!runner || runner.info.agentExecution === false) {
          break;
        }
        let perRunner = this.runnerHealthReports.get(runnerId);
        if (!perRunner) {
          perRunner = new Map();
          this.runnerHealthReports.set(runnerId, perRunner);
        }
        const changedTargets = new Map<string, ProviderHealthReportItem>();
        for (const report of message.reports) {
          const key = providerHealthTargetKey(report);
          perRunner.set(key, report);
          changedTargets.set(key, report);
        }
        if (this.quotaHealth && changedTargets.size > 0) {
          this.enqueueHealthAggregation(runnerId, changedTargets);
        }
        if (this.onProviderHealthReports) {
          void Promise.resolve(this.onProviderHealthReports(runnerId, message.reports));
        }
        break;
      }

      case 'terminal_output': {
        this.emitTerminalEvent(message.terminalId, {
          type: 'output',
          terminalId: message.terminalId,
          sessionId: message.sessionId,
          data: message.data,
        });
        break;
      }

      case 'terminal_exit': {
        this.terminalRunnerMap.delete(message.terminalId);
        this.emitTerminalEvent(message.terminalId, {
          type: 'exit',
          terminalId: message.terminalId,
          sessionId: message.sessionId,
          exitCode: message.exitCode,
          signal: message.signal,
        });
        break;
      }

      case 'cli_auth_status_result': {
        const pending = this.pendingCliAuthStatus.get(message.requestId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingCliAuthStatus.delete(message.requestId);
          pending.resolve(message);
        }
        break;
      }

      case 'discover_models_result': {
        const pending = this.pendingDiscoverModels.get(message.requestId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingDiscoverModels.delete(message.requestId);
          pending.resolve(message);
        }
        break;
      }

      case 'provider_quota_result': {
        const pending = this.pendingProviderQuotas.get(message.requestId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingProviderQuotas.delete(message.requestId);
          pending.resolve(message);
        }
        break;
      }

      case 'list_skills_result': {
        const pending = this.pendingListSkills.get(message.requestId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingListSkills.delete(message.requestId);
          pending.resolve(message);
        }
        break;
      }

      case 'test_mcp_server_result': {
        const pending = this.pendingTestMcpServers.get(message.requestId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingTestMcpServers.delete(message.requestId);
          pending.resolve(message);
        }
        break;
      }

      case 'repo_list_files_result': {
        const pending = this.pendingRepoListFiles.get(message.requestId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingRepoListFiles.delete(message.requestId);
          pending.resolve(message);
        }
        break;
      }

      case 'repo_read_file_result': {
        const pending = this.pendingRepoReadFiles.get(message.requestId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingRepoReadFiles.delete(message.requestId);
          pending.resolve(message);
        }
        break;
      }

      case 'npx_skill_install_result': {
        const pending = this.pendingNpxSkillInstalls.get(message.requestId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingNpxSkillInstalls.delete(message.requestId);
          pending.resolve(message);
        }
        break;
      }

      case 'branch_prepared_result': {
        const pending = this.pendingBranchPrepared.get(message.requestId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingBranchPrepared.delete(message.requestId);
          pending.resolve(message);
        }
        break;
      }

      case 'install_companion_result': {
        const pending = this.pendingInstallCompanion.get(message.requestId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingInstallCompanion.delete(message.requestId);
          pending.resolve(message);
        }
        break;
      }

      case 'strata_status': {
        const runner = this.runners.get(message.runnerId);
        if (!runner) return;
        const prevStrata = runner.info.strata ?? null;
        runner.info.strata = message.strata;
        if (message.strataInstances !== undefined) {
          runner.info.strataInstances = normalizeRunnerStrataInstances(
            message.strataInstances,
            message.strata,
          );
        }
        this.handleStrataStatusUpdated(runner, prevStrata, message.strata);
        break;
      }

      case 'strata_control_result': {
        const runner = this.runners.get(message.runnerId);
        if (runner) {
          const prevStrata = runner.info.strata ?? null;
          runner.info.strata = message.strata;
          this.handleStrataStatusUpdated(runner, prevStrata, message.strata);
        }
        const pending = this.pendingStrataControls.get(message.requestId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingStrataControls.delete(message.requestId);
          pending.resolve(message);
        }
        break;
      }

      case 'strata_http_response_head': {
        const tunnel = this.strataHttpTunnels.get(message.requestId);
        if (!tunnel || tunnel.settled) break;
        try {
          tunnel.onHead(message.status, message.headers);
        } catch {
          // isolate listener errors
        }
        break;
      }

      case 'strata_http_response_chunk': {
        const tunnel = this.strataHttpTunnels.get(message.requestId);
        if (!tunnel || tunnel.settled) break;
        try {
          tunnel.onChunk(Buffer.from(message.chunkBase64, 'base64'));
        } catch {
          // isolate listener errors
        }
        break;
      }

      case 'strata_http_response_end': {
        const tunnel = this.strataHttpTunnels.get(message.requestId);
        if (!tunnel || tunnel.settled) break;
        tunnel.settled = true;
        if (tunnel.timeout) clearTimeout(tunnel.timeout);
        this.strataHttpTunnels.delete(message.requestId);
        if (message.record) {
          this.markStrataActivity(tunnel.runnerId, 0, tunnel.instanceId);
          this.onStrataRequestRecord?.(tunnel.runnerId, tunnel.instanceId, message.record);
        }
        try {
          tunnel.onEnd({
            durationMs: message.durationMs,
            ...(message.record !== undefined ? { record: message.record } : {}),
            ...(message.error !== undefined ? { error: message.error } : {}),
          });
        } catch {
          // isolate listener errors
        }
        break;
      }

      case 'strata_telemetry_sample': {
        this.onStrataTelemetrySample?.(message.runnerId, message.instanceId, message.sample);
        break;
      }

      case 'strata_log_lines': {
        for (const line of message.lines) {
          const payload = {
            event: 'strata_server_log',
            runnerId: message.runnerId,
            instanceId: message.instanceId,
            line,
          };
          if (/\b(traceback|exception|fatal)\b/i.test(line)) {
            this.logger?.error(payload, 'strata_server_log');
          } else if (/\b(error|warn|warning|failed|400|500|502|503)\b/i.test(line)) {
            this.logger?.warn(payload, 'strata_server_log');
          } else {
            this.logger?.info(payload, 'strata_server_log');
          }
        }
        break;
      }

      case 'strata_catalog_result': {
        const pending = this.pendingStrataCatalogs.get(message.requestId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingStrataCatalogs.delete(message.requestId);
          pending.resolve(message);
        }
        break;
      }

      case 'strata_logs_result': {
        const pending = this.pendingStrataLogs.get(message.requestId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingStrataLogs.delete(message.requestId);
          pending.resolve(message);
        }
        break;
      }

      case 'strata_job_action_result': {
        const pending = this.pendingStrataJobActions.get(message.requestId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingStrataJobActions.delete(message.requestId);
          pending.resolve(message);
        }
        break;
      }

      case 'strata_model_export_prepared': {
        const pending = this.pendingStrataModelExports.get(message.requestId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingStrataModelExports.delete(message.requestId);
          pending.resolve(message);
        }
        break;
      }

      case 'clear_memory_result': {
        const pending = this.pendingClearMemory.get(message.requestId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingClearMemory.delete(message.requestId);
          const runner = this.runners.get(message.runnerId);
          if (runner) {
            runner.info.freeMemoryMb = message.result.afterFreeMb;
            if (message.result.totalMemoryMb != null) {
              runner.info.totalMemoryMb = message.result.totalMemoryMb;
            }
          }
          pending.resolve(message);
        }
        break;
      }

      case 'strata_job_progress': {
        const runner = this.runners.get(message.runnerId);
        if (runner) {
          if (message.instanceId === 'default' && runner.info.strata) {
            runner.info.strata = { ...runner.info.strata, activeJob: message.job };
          }
          if (runner.info.strataInstances) {
            runner.info.strataInstances = runner.info.strataInstances.map((entry) =>
              entry.instanceId === message.instanceId
                ? { ...entry, activeJob: message.job }
                : entry,
            );
          }
        }
        if (message.job.state !== 'running') {
          const tracked = this.activePullExports.get(message.job.jobId);
          if (tracked) {
            this.activePullExports.delete(message.job.jobId);
            this.closeStrataModelExport({
              runnerId: tracked.sourceRunnerId,
              instanceId: tracked.sourceInstanceId,
              exportId: tracked.exportId,
            });
          }
        }
        this.onStrataJobProgress?.(message.runnerId, message.instanceId, message.job);
        break;
      }

      case 'harness_sync_status': {
        const runner = this.runners.get(message.runnerId);
        if (!runner) return;
        runner.info.harnessSyncStatus = message.status;
        if (message.capabilities !== undefined) {
          runner.info.capabilities = message.capabilities;
        }
        break;
      }

      case 'sync_harnesses_result': {
        const runner = this.runners.get(message.runnerId);
        if (runner) {
          runner.info.harnessSyncStatus = message.status;
          if (message.capabilities !== undefined) {
            runner.info.capabilities = message.capabilities;
          }
        }
        const pending = this.pendingHarnessSync.get(message.requestId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingHarnessSync.delete(message.requestId);
          pending.resolve(message);
        }
        break;
      }
    }
  }

  private handleRunnerDisconnect(runnerId: string, socket: WebSocket): void {
    const existing = this.runners.get(runnerId);
    if (!existing || existing.socket !== socket) return;

    this.runners.delete(runnerId);
    this.pumpRunnerWaiters();
    if (this.cliAuthVaultStore) {
      void this.reconcileAuthVaultAuthorities().catch(() => undefined);
    }
    const removedReports = this.runnerHealthReports.get(runnerId);
    this.runnerHealthReports.delete(runnerId);
    if (this.quotaHealth && removedReports && removedReports.size > 0) {
      this.enqueueHealthAggregation('aggregation', removedReports, { onlyIfRemaining: true });
    }
    const disconnectError = new RunnerUnavailableError(
      `Runner "${runnerId}" disconnected unexpectedly`,
    );

    for (const [reqId, tunnel] of Array.from(this.strataHttpTunnels.entries())) {
      if (tunnel.runnerId !== runnerId || tunnel.settled) continue;
      tunnel.settled = true;
      if (tunnel.timeout) clearTimeout(tunnel.timeout);
      this.strataHttpTunnels.delete(reqId);
      try {
        tunnel.onEnd({ durationMs: 0, error: 'Runner disconnected' });
      } catch {
        // isolate listener errors
      }
    }
    for (const key of Array.from(this.strataTelemetryViewers.keys())) {
      if (key.startsWith(`${runnerId}\u0000`)) {
        this.strataTelemetryViewers.delete(key);
      }
    }

    // A cancelled turn whose runner disconnected mid-teardown resolves as
    // `cancelled` instead of rejecting with a 503 (which would look like a
    // failover-eligible failure upstream).
    for (const [reqId, pending] of Array.from(this.pendingTurnResults.entries())) {
      if (pending.runnerId !== runnerId || !pending.turnId) continue;
      if (!this.cancelledTurnIds.has(pending.turnId)) continue;
      clearTimeout(pending.timer);
      if (pending.inactivityTimer) clearTimeout(pending.inactivityTimer);
      this.pendingTurnResults.delete(reqId);
      this.turnEventListeners.delete(pending.turnId);
      this.turnRunnerMap.delete(pending.turnId);
      this.cancelledTurnIds.delete(pending.turnId);
      pending.resolve({
        type: 'turn_result',
        requestId: reqId,
        sessionId: pending.sessionId ?? 'unknown',
        turnId: pending.turnId,
        status: 'cancelled',
        errorCode: 'cancelled',
        durationMs: 0,
      });
    }

    const rejectMap = <T>(map: Map<string, PendingRpc<T>>) => {
      for (const [reqId, pending] of map.entries()) {
        if (pending.runnerId === runnerId) {
          clearTimeout(pending.timer);
          if (pending.inactivityTimer) clearTimeout(pending.inactivityTimer);
          map.delete(reqId);
          if (pending.turnId) {
            this.turnEventListeners.delete(pending.turnId);
            this.turnRunnerMap.delete(pending.turnId);
          }
          pending.reject(disconnectError);
        }
      }
    };

    rejectMap(this.pendingTurnResults);
    rejectMap(this.pendingDiffResults);
    rejectMap(this.pendingCommandResults);
    rejectMap(this.pendingWorktreeGcResults);
    rejectMap(this.pendingBenchmarkVerifyResults);
    rejectMap(this.pendingBenchmarkCaptureResults);
    rejectMap(this.pendingSecurityScans);
    rejectMap(this.pendingAuthVaultCaptures);
    rejectMap(this.pendingAuthVaultSyncs);
    rejectMap(this.pendingCliAuthStatus);
    rejectMap(this.pendingDiscoverModels);
    rejectMap(this.pendingProviderQuotas);
    rejectMap(this.pendingListSkills);
    rejectMap(this.pendingTestMcpServers);
    rejectMap(this.pendingRepoListFiles);
    rejectMap(this.pendingRepoReadFiles);
    rejectMap(this.pendingNpxSkillInstalls);
    rejectMap(this.pendingBranchPrepared);
    rejectMap(this.pendingInstallCompanion);
    rejectMap(this.pendingStrataControls);
    rejectMap(this.pendingStrataCatalogs);
    rejectMap(this.pendingStrataLogs);
    rejectMap(this.pendingStrataJobActions);
    rejectMap(this.pendingStrataModelExports);
    rejectMap(this.pendingClearMemory);
    rejectMap(this.pendingHarnessSync);

    for (const [terminalId, mappedRunnerId] of this.terminalRunnerMap.entries()) {
      if (mappedRunnerId === runnerId) {
        this.terminalRunnerMap.delete(terminalId);
        this.emitTerminalEvent(terminalId, {
          type: 'exit',
          terminalId,
          sessionId: '',
          exitCode: null,
          signal: 'RUNNER_DISCONNECTED',
        });
      }
    }
  }

  listRunners(): RunnerConnectionInfo[] {
    return Array.from(this.runners.values())
      .filter((r) => r.socket.readyState === WS_OPEN)
      .map((r) => this.buildRunnerInfoSnapshot(r));
  }

  private buildRunnerInfoSnapshot(runner: ConnectedRunner): RunnerConnectionInfo {
    return {
      ...runner.info,
      activeTurnIds: Array.from(runner.activeTurns),
      queuedTurns: this.getRunnerQueuedTurnsCount(runner),
    };
  }

  private upsertBootingRunner(input: {
    runnerId: string;
    stage: RunnerStartupStatus['stage'];
    detail?: string;
    progressPct?: number;
    hostname?: string;
    version?: string;
    startedAt?: string;
  }): RunnerStartupStatus {
    const nowIso = new Date().toISOString();
    const existing = this.bootingRunners.get(input.runnerId);
    const status: RunnerStartupStatus = {
      runnerId: input.runnerId,
      stage: input.stage,
      ...(input.detail !== undefined ? { detail: input.detail } : {}),
      ...(input.progressPct !== undefined ? { progressPct: input.progressPct } : {}),
      ...(input.hostname !== undefined
        ? { hostname: input.hostname }
        : existing?.hostname
          ? { hostname: existing.hostname }
          : {}),
      ...(input.version !== undefined
        ? { version: input.version }
        : existing?.version
          ? { version: existing.version }
          : {}),
      startedAt: input.startedAt ?? existing?.startedAt ?? nowIso,
      updatedAt: nowIso,
    };
    this.bootingRunners.set(input.runnerId, status);
    return status;
  }

  listBootingRunners(): RunnerStartupStatus[] {
    const now = Date.now();
    const result: RunnerStartupStatus[] = [];
    for (const [runnerId, status] of Array.from(this.bootingRunners.entries())) {
      const updatedMs = new Date(status.updatedAt).getTime();
      if (!Number.isFinite(updatedMs) || now - updatedMs > BOOTING_RUNNER_TTL_MS) {
        this.bootingRunners.delete(runnerId);
        continue;
      }
      const connected = this.runners.get(runnerId);
      if (connected && connected.socket.readyState === WS_OPEN) {
        continue;
      }
      result.push(status);
    }
    return result;
  }

  private resolveAggregatedHealthReport(
    targetKey: string,
    fallback?: ProviderHealthReportItem,
  ): { report: ProviderHealthReportItem; sourceRunnerId: string } | null {
    let firstCandidate: { report: ProviderHealthReportItem; sourceRunnerId: string } | null = null;
    for (const [candidateRunnerId, reportsMap] of this.runnerHealthReports.entries()) {
      const candidateRunner = this.runners.get(candidateRunnerId);
      if (
        !candidateRunner ||
        candidateRunner.socket.readyState !== WS_OPEN ||
        candidateRunner.info.agentExecution === false
      ) {
        continue;
      }
      const rep = reportsMap.get(targetKey);
      if (!rep) continue;
      if (rep.healthState === 'healthy') {
        return { report: rep, sourceRunnerId: candidateRunnerId };
      }
      if (!firstCandidate) {
        firstCandidate = { report: rep, sourceRunnerId: candidateRunnerId };
      }
    }
    if (firstCandidate) {
      return firstCandidate;
    }
    if (fallback) {
      return { report: fallback, sourceRunnerId: 'unknown' };
    }
    return null;
  }

  private enqueueHealthAggregation(
    defaultRunnerId: string,
    targets: Map<string, ProviderHealthReportItem>,
    options: { onlyIfRemaining?: boolean } = {},
  ): void {
    const quotaHealth = this.quotaHealth;
    if (!quotaHealth) return;
    const entries = Array.from(targets.entries());
    this.healthReportQueue = this.healthReportQueue
      .then(async () => {
        for (const [targetKey, fallback] of entries) {
          const resolved = this.resolveAggregatedHealthReport(
            targetKey,
            options.onlyIfRemaining ? undefined : fallback,
          );
          if (!resolved) continue;
          const reportRunnerId =
            resolved.sourceRunnerId === 'unknown' ? defaultRunnerId : resolved.sourceRunnerId;
          const updated = await quotaHealth.applyRunnerHealthReport(resolved.report);
          for (const provider of updated) {
            const stateKey = `${provider.healthState}:${provider.lastError ?? ''}`;
            const prevKey = this.lastLoggedProviderStates.get(provider.id);
            if (prevKey !== stateKey) {
              this.lastLoggedProviderStates.set(provider.id, stateKey);
              const payload = {
                event: 'provider_health_transition',
                runnerId: reportRunnerId,
                providerId: provider.id,
                providerName: provider.name,
                harness: provider.harnessType,
                baseUrl: provider.baseUrl,
                healthState: provider.healthState,
                cooldownUntil: provider.cooldownUntil,
                lastError: provider.lastError,
              };
              if (provider.healthState === 'healthy') {
                this.logger?.info(payload, 'provider_health_transition');
              } else {
                this.logger?.warn(payload, 'provider_health_transition');
              }
            }
          }
        }
      })
      .catch(() => {
        // Isolate background aggregation failures
      });
  }

  /**
   * Applies live server-side tuning from the system settings store. Only
   * defined, in-range values are applied; dispatch reads these fields per turn
   * so changes take effect immediately.
   */
  updateRuntimeDefaults(config: {
    minFreeDiskMb?: number;
    turnInactivityTimeoutMs?: number;
    turnMaxWallClockMs?: number;
  }): void {
    if (
      typeof config.minFreeDiskMb === 'number' &&
      Number.isInteger(config.minFreeDiskMb) &&
      config.minFreeDiskMb >= 0 &&
      config.minFreeDiskMb <= 102_400
    ) {
      this.minFreeDiskMb = config.minFreeDiskMb;
    }
    if (
      typeof config.turnInactivityTimeoutMs === 'number' &&
      Number.isInteger(config.turnInactivityTimeoutMs) &&
      config.turnInactivityTimeoutMs >= 60_000 &&
      config.turnInactivityTimeoutMs <= 14_400_000
    ) {
      this.turnInactivityTimeoutMs = config.turnInactivityTimeoutMs;
    }
    if (
      typeof config.turnMaxWallClockMs === 'number' &&
      Number.isInteger(config.turnMaxWallClockMs) &&
      config.turnMaxWallClockMs >= 60_000 &&
      config.turnMaxWallClockMs <= 28_800_000
    ) {
      this.turnMaxWallClockMs = config.turnMaxWallClockMs;
      this.defaultTurnTimeoutMs = this.turnMaxWallClockMs;
    }
  }

  /**
   * Stores the full centrally managed fleet-default set and pushes it to every
   * connected runner via `update_runner_config`. The set is always broadcast
   * (including an empty set): runners reconcile applied keys against it and
   * revert anything no longer centrally managed to their boot values, so
   * server-side setting resets propagate without a runner restart.
   */
  updateFleetDefaults(defaults: RunnerFleetDefaults): void {
    this.fleetDefaults = { ...defaults };
    this.broadcastFleetDefaults();
  }

  /** Current centrally managed fleet-default set (diagnostics + tests). */
  getFleetDefaults(): RunnerFleetDefaults {
    return { ...this.fleetDefaults };
  }

  private broadcastFleetDefaults(): void {
    for (const runner of this.runners.values()) {
      if (runner.socket.readyState !== WS_OPEN) continue;
      try {
        this.sendToRunner(runner, {
          type: 'update_runner_config',
          fleetDefaults: this.fleetDefaults,
        });
      } catch {
        // Runner disappeared mid-broadcast; it will re-sync on reconnect.
      }
    }
  }

  async setRunnerConcurrency(
    runnerId: string,
    maxConcurrentTurns: number | null,
  ): Promise<RunnerConnectionInfo | null> {
    if (maxConcurrentTurns !== null) {
      this.runnerConcurrencyOverrides.set(runnerId, maxConcurrentTurns);
    } else {
      this.runnerConcurrencyOverrides.delete(runnerId);
    }
    await this.runnerSettingsStore?.setMaxConcurrentTurns(runnerId, maxConcurrentTurns);

    const runner = this.runners.get(runnerId);
    if (!runner || runner.socket.readyState !== WS_OPEN) {
      return null;
    }

    const effective =
      maxConcurrentTurns ??
      runner.reportedMaxConcurrentTurns ??
      DEFAULT_RUNNER_MAX_CONCURRENT_TURNS;
    runner.info.maxConcurrentTurns = effective;
    runner.info.maxConcurrentTurnsSource = maxConcurrentTurns !== null ? 'server' : 'runner';

    this.sendToRunner(runner, {
      type: 'update_runner_config',
      maxConcurrentTurns: effective,
    });
    this.pumpRunnerWaiters();
    return this.buildRunnerInfoSnapshot(runner);
  }

  private async syncRunnerConcurrencyFromStore(
    runnerId: string,
    expectedRunner: ConnectedRunner,
  ): Promise<void> {
    if (!this.runnerSettingsStore) return;
    try {
      const settings = await this.runnerSettingsStore.get(runnerId);
      const current = this.runners.get(runnerId);
      if (!current || current !== expectedRunner || current.socket.readyState !== WS_OPEN) {
        return;
      }
      const override = settings?.maxConcurrentTurns ?? null;
      if (override !== null) {
        this.runnerConcurrencyOverrides.set(runnerId, override);
        current.info.maxConcurrentTurns = override;
        current.info.maxConcurrentTurnsSource = 'server';
        if (current.reportedMaxConcurrentTurns !== override) {
          this.sendToRunner(current, {
            type: 'update_runner_config',
            maxConcurrentTurns: override,
          });
        }
        this.pumpRunnerWaiters();
      } else {
        this.runnerConcurrencyOverrides.delete(runnerId);
      }
    } catch (err) {
      this.logger?.warn(
        { runnerId, err: err instanceof Error ? err.message : String(err) },
        'Failed to load runner concurrency settings from store',
      );
    }
  }

  private sendDesktopLockPushAlert(
    runner: ConnectedRunner,
    opts: { sessionId?: string; turnId?: string; detail?: string } = {},
  ): void {
    if (!this.webPushService) return;
    const now = Date.now();
    const last = this.lastLockAlertAt.get(runner.info.runnerId) ?? 0;
    if (now - last < this.desktopLockAlertCooldownMs) {
      return;
    }
    this.lastLockAlertAt.set(runner.info.runnerId, now);

    void this.webPushService
      .sendNotification({
        title: 'Windows Desktop Locked',
        body: `Unlock ${runner.info.hostname} to continue computer-use automation.`,
        tag: `desktop-locked-${runner.info.runnerId}`,
        ...(opts.sessionId ? { sessionId: opts.sessionId, url: `/sessions/${opts.sessionId}` } : {}),
      })
      .catch(() => {
        // Never fail turn dispatch or WS handling if Web Push fails
      });
  }

  async triggerRunnerUpdate(
    runnerId: string,
    opts: { targetVersion?: string; force?: boolean } = {},
  ): Promise<
    | {
        ok: true;
        payload: { runner: RunnerConnectionInfo; requestId: string; targetVersion: string };
      }
    | { ok: false; statusCode: number; error: string; message: string }
  > {
    const initialRunner = this.runners.get(runnerId);
    if (!initialRunner || initialRunner.socket.readyState !== WS_OPEN) {
      return {
        ok: false,
        statusCode: 404,
        error: 'not_found',
        message: `Runner "${runnerId}" is not connected`,
      };
    }

    if (!initialRunner.info.selfUpdateSupported) {
      return {
        ok: false,
        statusCode: 400,
        error: 'update_not_supported',
        message: `Runner "${runnerId}" does not support remote self-update (standalone executable required)`,
      };
    }

    if (initialRunner.info.stagedBinary === true) {
      return {
        ok: false,
        statusCode: 400,
        error: 'staged_binary_exec_path',
        message: `Runner "${runnerId}" is running from temporary staged binary${initialRunner.info.execPath ? ` "${initialRunner.info.execPath}"` : ''}. Repoint the runner/scheduled task to the canonical executable path and retry.`,
      };
    }

    const activeStates = new Set([
      'downloading',
      'verifying',
      'draining',
      'applying',
      'restarting',
    ]);
    if (
      this.pendingUpdateTargets.has(runnerId) ||
      (initialRunner.info.updateStatus && activeStates.has(initialRunner.info.updateStatus.state))
    ) {
      return {
        ok: false,
        statusCode: 409,
        error: 'update_in_progress',
        message: `An update is already in progress for runner "${runnerId}"`,
      };
    }

    if (!this.releaseResolver) {
      return {
        ok: false,
        statusCode: 503,
        error: 'release_resolver_unavailable',
        message: 'Runner release resolver is not configured on this server',
      };
    }

    const target = `${initialRunner.info.platform}-${initialRunner.info.arch ?? 'x64'}`;
    let resolved: Awaited<ReturnType<RunnerReleaseResolver['resolveAssetForTarget']>>;
    try {
      resolved = await this.releaseResolver.resolveAssetForTarget({
        target,
        targetVersion: opts.targetVersion,
        refresh: true,
      });
    } catch (err) {
      if (err instanceof RunnerReleaseError) {
        return {
          ok: false,
          statusCode: err.httpStatus,
          error: err.code,
          message: err.message,
        };
      }
      return {
        ok: false,
        statusCode: 502,
        error: 'release_resolution_failed',
        message: err instanceof Error ? err.message : String(err),
      };
    }

    // Re-fetch after awaiting release resolution in case the runner dropped or reconnected.
    const runner = this.runners.get(runnerId);
    if (!runner || runner.socket.readyState !== WS_OPEN) {
      return {
        ok: false,
        statusCode: 503,
        error: 'runner_disconnected',
        message: `Runner "${runnerId}" disconnected while preparing update; please retry once it reconnects`,
      };
    }

    if (!runner.info.selfUpdateSupported) {
      return {
        ok: false,
        statusCode: 400,
        error: 'update_not_supported',
        message: `Runner "${runnerId}" does not support remote self-update (standalone executable required)`,
      };
    }

    if (runner.info.stagedBinary === true) {
      return {
        ok: false,
        statusCode: 400,
        error: 'staged_binary_exec_path',
        message: `Runner "${runnerId}" is running from temporary staged binary${runner.info.execPath ? ` "${runner.info.execPath}"` : ''}. Repoint the runner/scheduled task to the canonical executable path and retry.`,
      };
    }

    if (
      this.pendingUpdateTargets.has(runnerId) ||
      (runner.info.updateStatus && activeStates.has(runner.info.updateStatus.state))
    ) {
      return {
        ok: false,
        statusCode: 409,
        error: 'update_in_progress',
        message: `An update is already in progress for runner "${runnerId}"`,
      };
    }

    const requestId = randomUUID();
    const nowIso = new Date().toISOString();

    this.drainingRunnerIds.add(runnerId);
    this.pendingUpdateTargets.set(runnerId, {
      targetVersion: resolved.release.version,
      startedAt: Date.now(),
    });
    runner.info.updateStatus = {
      state: 'downloading',
      targetVersion: resolved.release.version,
      updatedAt: nowIso,
    };

    try {
      this.sendToRunner(runner, {
        type: 'update_runner',
        requestId,
        targetVersion: resolved.release.version,
        downloadUrl: resolved.asset.downloadUrl,
        sha256: resolved.asset.sha256,
        ...(opts.force !== undefined ? { force: opts.force } : {}),
      });
    } catch {
      this.pendingUpdateTargets.delete(runnerId);
      this.drainingRunnerIds.delete(runnerId);
      runner.info.updateStatus = null;
      return {
        ok: false,
        statusCode: 503,
        error: 'runner_disconnected',
        message: `Runner "${runnerId}" disconnected while sending update command; please retry once it reconnects`,
      };
    }

    return {
      ok: true,
      payload: {
        runner: {
          ...runner.info,
          activeTurnIds: Array.from(runner.activeTurns),
        },
        requestId,
        targetVersion: resolved.release.version,
      },
    };
  }

  dismissRunnerUpdateStatus(
    runnerId: string,
  ):
    | { ok: true; runner: RunnerInfo }
    | {
        ok: false;
        statusCode: 404 | 409;
        error: 'not_found' | 'update_in_progress';
        message: string;
      } {
    const runner = this.runners.get(runnerId);
    if (!runner) {
      return {
        ok: false,
        statusCode: 404,
        error: 'not_found',
        message: `Runner "${runnerId}" is not connected`,
      };
    }

    const activeStates = new Set([
      'downloading',
      'verifying',
      'draining',
      'applying',
      'restarting',
    ]);
    const isActivelyUpdating = Boolean(
      runner.info.updateStatus && activeStates.has(runner.info.updateStatus.state),
    );
    if (isActivelyUpdating) {
      return {
        ok: false,
        statusCode: 409,
        error: 'update_in_progress',
        message: `Cannot dismiss update status for runner "${runnerId}" while an update is in progress`,
      };
    }

    runner.info.updateStatus = null;
    this.pendingUpdateTargets.delete(runnerId);
    this.drainingRunnerIds.delete(runnerId);

    try {
      this.sendToRunner(runner, { type: 'clear_update_result' });
    } catch {
      // Best effort
    }

    return {
      ok: true,
      runner: {
        ...runner.info,
        activeTurnIds: Array.from(runner.activeTurns),
      },
    };
  }

  hasOnlineRunner(
    harness?: HarnessType,
    requiredLabels?: readonly string[],
    preferredRunner?: string | null,
  ): boolean {
    return (
      this.selectLeastLoadedRunner({
        harness,
        requiredLabels,
        preferredRunner,
      }) !== null
    );
  }

  getAvailableHarnesses(
    requiredLabels?: readonly string[],
    preferredRunner?: string | null,
  ): ReadonlySet<HarnessType> | null {
    const labels = (requiredLabels ?? []).map((l) => l.trim()).filter(Boolean);
    const target = parseRunnerTarget(preferredRunner);
    const matches: ConnectedRunner[] = [];
    for (const runner of this.runners.values()) {
      if (runner.socket.readyState !== WS_OPEN) continue;
      // Strata-only inference hosts never receive agent turns.
      if (runner.info.agentExecution === false) continue;
      if (this.drainingRunnerIds.has(runner.info.runnerId)) continue;
      if (target.kind === 'runner') {
        // An explicit device pin bypasses label-only mode but must match the id.
        if (runner.info.runnerId !== target.runnerId) continue;
      } else {
        if (target.kind === 'role' && runner.info.role !== target.role) continue;
        // Dedicated (label-only) runners are never eligible for untagged dispatches.
        if (runner.info.dedicated && labels.length === 0) continue;
      }
      if (!this.runnerHasLabels(runner, labels)) continue;
      matches.push(runner);
    }
    if (matches.length === 0) return null;
    const harnesses = new Set<HarnessType>();
    for (const runner of matches) {
      for (const cap of runner.info.capabilities) {
        if (cap.available) harnesses.add(cap.harness);
      }
    }
    // Older runners omit capabilities entirely: treat as unknown (null) so
    // routing stays unconstrained instead of filtering out every provider.
    return harnesses.size > 0 ? harnesses : null;
  }

  private normalizeSelectOptions(
    harnessOrOptions?: HarnessType | SelectRunnerOptions,
  ): SelectRunnerOptions {
    if (typeof harnessOrOptions === 'string') {
      return { harness: harnessOrOptions };
    }
    return harnessOrOptions ?? {};
  }

  private runnerHasLabels(runner: ConnectedRunner, requiredLabels: readonly string[]): boolean {
    if (requiredLabels.length === 0) return true;
    const labelSet = new Set(runner.info.labels);
    return requiredLabels.every((label) => labelSet.has(label));
  }

  private runnerHasHarness(runner: ConnectedRunner, harness?: HarnessType): boolean {
    if (!harness || runner.info.capabilities.length === 0) return true;
    const cap = runner.info.capabilities.find((c) => c.harness === harness);
    return Boolean(cap && cap.available);
  }

  private runnerHasDiskSpace(runner: ConnectedRunner, minFreeDiskMb?: number): boolean {
    if (!minFreeDiskMb || minFreeDiskMb <= 0) return true;
    if (runner.info.diskFreeMb === undefined) return true;
    return runner.info.diskFreeMb >= minFreeDiskMb;
  }

  private getEffectiveMaxConcurrentTurns(runner: ConnectedRunner): number {
    return runner.info.maxConcurrentTurns ?? DEFAULT_RUNNER_MAX_CONCURRENT_TURNS;
  }

  private getUsedSlots(runner: ConnectedRunner): number {
    let reservedOnly = 0;
    for (const turnId of runner.reservedTurns) {
      if (!runner.activeTurns.has(turnId)) {
        reservedOnly += 1;
      }
    }
    return runner.activeTurns.size + reservedOnly;
  }

  private hasFreeSlot(runner: ConnectedRunner): boolean {
    return this.getUsedSlots(runner) < this.getEffectiveMaxConcurrentTurns(runner);
  }

  private isRunnerEligibleForOptions(
    runner: ConnectedRunner,
    opts: SelectRunnerOptions,
  ): boolean {
    if (runner.socket.readyState !== WS_OPEN) return false;
    if (runner.info.agentExecution === false) return false;
    if (this.drainingRunnerIds.has(runner.info.runnerId)) return false;
    const target = parseRunnerTarget(opts.preferredRunner);
    const requiredLabels = (opts.requiredLabels ?? []).map((l) => l.trim()).filter(Boolean);
    if (target.kind === 'runner') {
      // An explicit device pin overrides label-only ("dedicated") mode, but the
      // runner must still be the one the user targeted.
      if (runner.info.runnerId !== target.runnerId) return false;
    } else {
      if (target.kind === 'role' && runner.info.role !== target.role) return false;
      if (runner.info.dedicated && requiredLabels.length === 0) return false;
    }
    if (!this.runnerHasLabels(runner, requiredLabels)) return false;
    if (!this.runnerHasHarness(runner, opts.harness)) return false;
    if (!this.runnerHasDiskSpace(runner, opts.minFreeDiskMb)) return false;
    return true;
  }

  private getRunnerQueuedTurnsCount(runner: ConnectedRunner): number {
    if (this.runnerSlotWaiters.length === 0) return 0;
    let count = 0;
    for (const waiter of this.runnerSlotWaiters) {
      if (this.isRunnerEligibleForOptions(runner, waiter.selectOpts)) {
        count += 1;
      }
    }
    return count;
  }

  selectLeastLoadedRunner(
    harnessOrOptions?: HarnessType | SelectRunnerOptions,
    extraOpts?: { requireFreeSlot?: boolean },
  ): ConnectedRunner | null {
    const opts = this.normalizeSelectOptions(harnessOrOptions);
    const candidates: ConnectedRunner[] = [];

    for (const runner of this.runners.values()) {
      if (!this.isRunnerEligibleForOptions(runner, opts)) continue;
      if (extraOpts?.requireFreeSlot && !this.hasFreeSlot(runner)) continue;
      candidates.push(runner);
    }

    if (candidates.length === 0) return null;

    candidates.sort((a, b) => {
      const freeA = this.hasFreeSlot(a) ? 1 : 0;
      const freeB = this.hasFreeSlot(b) ? 1 : 0;
      if (freeA !== freeB) return freeB - freeA;
      const priorityDiff = b.info.priority - a.info.priority;
      if (priorityDiff !== 0) return priorityDiff;
      const turnDiff = this.getUsedSlots(a) - this.getUsedSlots(b);
      if (turnDiff !== 0) return turnDiff;
      const cpuA = a.info.cpuLoad ?? 0;
      const cpuB = b.info.cpuLoad ?? 0;
      return cpuA - cpuB;
    });

    return candidates[0] ?? null;
  }

  /**
   * Diagnostic for an unsatisfiable explicit target. Every branch reports
   * `target_unavailable` so callers fail fast instead of failing over: the user
   * asked for a specific machine, so running the work somewhere else would be
   * wrong even when another runner is healthy.
   */
  private buildTargetUnavailableError(
    target: Extract<ParsedRunnerTarget, { kind: 'role' | 'runner' }>,
    opts: SelectRunnerOptions,
    fallbackMessage: string,
  ): RunnerUnavailableError {
    const requiredLabels = (opts.requiredLabels ?? []).map((l) => l.trim()).filter(Boolean);
    const unavailable = (message: string): RunnerUnavailableError =>
      new RunnerUnavailableError(message, 'target_unavailable');

    if (target.kind === 'runner') {
      const id = target.runnerId;
      const runner = this.runners.get(id);
      if (!runner || runner.socket.readyState !== WS_OPEN) {
        return unavailable(`Targeted runner "${id}" is offline`);
      }
      if (this.drainingRunnerIds.has(id)) {
        return unavailable(`Targeted runner "${id}" is draining and not accepting new turns`);
      }
      if (runner.info.agentExecution === false) {
        return unavailable(
          `Targeted runner "${id}" is Strata-only (agent execution disabled)`,
        );
      }
      const missing = requiredLabels.filter((label) => !runner.info.labels.includes(label));
      if (missing.length > 0) {
        return unavailable(
          `Targeted runner "${id}" is missing required labels [${missing.join(', ')}]`,
        );
      }
      if (opts.harness && !this.runnerHasHarness(runner, opts.harness)) {
        const available = runner.info.capabilities
          .filter((cap) => cap.available)
          .map((cap) => cap.harness);
        return unavailable(
          `Targeted runner "${id}" does not support harness "${opts.harness}" — available: [${available.join(', ')}]`,
        );
      }
      if (!this.runnerHasDiskSpace(runner, opts.minFreeDiskMb)) {
        return unavailable(
          `Targeted runner "${id}" has insufficient free disk space (needs ${opts.minFreeDiskMb} MB)`,
        );
      }
      // Eligible but saturated: the caller queues rather than failing over.
      return unavailable(fallbackMessage);
    }

    const scoped = Array.from(this.runners.values()).filter(
      (runner) =>
        runner.socket.readyState === WS_OPEN &&
        runner.info.role === target.role &&
        !this.drainingRunnerIds.has(runner.info.runnerId),
    );
    if (scoped.length === 0) {
      return unavailable(`No online ${target.role} runner available`);
    }
    const agentCapable = scoped.filter((runner) => runner.info.agentExecution !== false);
    if (agentCapable.length === 0) {
      return unavailable(
        `All ${scoped.length} online ${target.role} runner${scoped.length === 1 ? '' : 's'} ${
          scoped.length === 1 ? 'is' : 'are'
        } Strata-only (agent execution disabled)`,
      );
    }
    const labelMatches = requiredLabels.length
      ? agentCapable.filter((runner) => this.runnerHasLabels(runner, requiredLabels))
      : agentCapable;
    if (labelMatches.length === 0) {
      return unavailable(
        `No online ${target.role} runner with labels [${requiredLabels.join(', ')}]`,
      );
    }
    if (opts.harness) {
      const harnessMatches = labelMatches.filter((runner) =>
        this.runnerHasHarness(runner, opts.harness),
      );
      if (harnessMatches.length === 0) {
        return unavailable(
          `No online ${target.role} runner supports harness "${opts.harness}"`,
        );
      }
    }
    if (opts.minFreeDiskMb && opts.minFreeDiskMb > 0) {
      const diskMatches = labelMatches.filter((runner) =>
        this.runnerHasDiskSpace(runner, opts.minFreeDiskMb),
      );
      if (diskMatches.length === 0) {
        return unavailable(
          `No online ${target.role} runner has at least ${opts.minFreeDiskMb} MB free disk space`,
        );
      }
    }
    return unavailable(fallbackMessage);
  }

  private buildSelectionUnavailableError(
    opts: SelectRunnerOptions,
    fallbackMessage: string,
  ): RunnerUnavailableError {
    const target = parseRunnerTarget(opts.preferredRunner);
    if (target.kind !== 'auto') {
      return this.buildTargetUnavailableError(target, opts, fallbackMessage);
    }
    const requiredLabels = (opts.requiredLabels ?? []).map((l) => l.trim()).filter(Boolean);
    const online = Array.from(this.runners.values()).filter((r) => r.socket.readyState === WS_OPEN);

    if (online.length === 0) {
      if (requiredLabels.length > 0) {
        return new RunnerUnavailableError(
          `No online runner with labels [${requiredLabels.join(', ')}] — runners offline or missing labels`,
          'missing_labels',
        );
      }
      return new RunnerUnavailableError(fallbackMessage, 'no_runner');
    }

    const labelMatches =
      requiredLabels.length > 0
        ? online.filter((r) => this.runnerHasLabels(r, requiredLabels))
        : online;
    const eligibleMatches = labelMatches.filter((r) => r.info.agentExecution !== false);
    if (labelMatches.length > 0 && eligibleMatches.length === 0) {
      return new RunnerUnavailableError(
        `All ${labelMatches.length} matching runner${labelMatches.length === 1 ? '' : 's'} ${
          labelMatches.length === 1 ? 'is' : 'are'
        } Strata-only (agent execution disabled) — enable agent execution on a runner token or set RUNNER_AGENT_EXECUTION=true`,
        'no_runner',
      );
    }
    if (requiredLabels.length > 0 && labelMatches.length === 0) {
      return new RunnerUnavailableError(
        `No online runner with labels [${requiredLabels.join(', ')}] — runners offline or missing labels`,
        'missing_labels',
      );
    }

    if (requiredLabels.length === 0) {
      const nonDedicated = labelMatches.filter((r) => !r.info.dedicated);
      if (labelMatches.length > 0 && nonDedicated.length === 0) {
        return new RunnerUnavailableError(
          `All ${online.length} online runner${online.length === 1 ? '' : 's'} ${
            online.length === 1 ? 'is' : 'are'
          } dedicated (label-only) — add required labels to this session or project, or clear "Dedicated" on the runner token`,
          'missing_labels',
        );
      }
    }

    const harnessMatches = labelMatches.filter((r) => this.runnerHasHarness(r, opts.harness));
    if (opts.harness && harnessMatches.length === 0) {
      const labelSuffix =
        requiredLabels.length > 0 ? ` with labels [${requiredLabels.join(', ')}]` : '';
      const available = new Set<HarnessType>();
      for (const runner of labelMatches) {
        for (const cap of runner.info.capabilities) {
          if (cap.available) available.add(cap.harness);
        }
      }
      const detail =
        available.size > 0
          ? `available harnesses on matching runner(s): [${Array.from(available).join(', ')}]`
          : 'no CLI harnesses detected on matching runner(s)';
      return new RunnerUnavailableError(
        `No online runner supports harness "${opts.harness}"${labelSuffix} — ${detail}`,
        'missing_harness',
      );
    }

    const diskMatches = harnessMatches.filter((r) =>
      this.runnerHasDiskSpace(r, opts.minFreeDiskMb),
    );
    if (opts.minFreeDiskMb && opts.minFreeDiskMb > 0 && diskMatches.length === 0) {
      return new RunnerUnavailableError(
        `No online runner has at least ${opts.minFreeDiskMb} MB free disk space`,
        'insufficient_disk',
      );
    }

    return new RunnerUnavailableError(fallbackMessage, 'no_runner');
  }

  private getRequiredDiskForCheckout(
    hasRepo: boolean,
    useWorktrees?: boolean,
  ): number | undefined {
    if (!hasRepo) return undefined;
    if (useWorktrees === false) {
      return Math.min(this.minFreeDiskMb, this.directMinFreeDiskMb);
    }
    return this.minFreeDiskMb;
  }

  private sendToRunner(runner: ConnectedRunner, payload: ServerToRunnerMessage): void {
    if (runner.socket.readyState !== WS_OPEN) {
      throw new RunnerUnavailableError(
        `Runner "${runner.info.runnerId}" is disconnected (socket is not open)`,
        'disconnected',
      );
    }
    runner.socket.send(JSON.stringify(payload));
  }

  async dispatchTurn(
    input: ServerDispatchTurnInput,
    options: DispatchTurnOptions = {},
  ): Promise<RunnerTurnResultMessage> {
    if (this.cancelledTurnIds.has(input.turnId)) {
      // Turn was cancelled before dispatch: resolve immediately as cancelled
      // without selecting a runner or sending `dispatch_turn`.
      this.cancelledTurnIds.delete(input.turnId);
      return {
        type: 'turn_result',
        requestId: 'cancelled-before-dispatch',
        sessionId: input.sessionId,
        turnId: input.turnId,
        status: 'cancelled',
        errorCode: 'cancelled',
        durationMs: 0,
      };
    }

    const selectOpts: SelectRunnerOptions = {
      harness: input.harness,
      requiredLabels: input.requiredLabels,
      minFreeDiskMb: this.getRequiredDiskForCheckout(
        Boolean(input.repoRemoteUrl || input.repoLocalPath),
        input.useWorktrees,
      ),
      preferredRunner: options.preferredRunner,
    };
    let runner: ConnectedRunner | null = null;
    if (options.runnerId) {
      const preselected = this.runners.get(options.runnerId);
      // `isRunnerEligibleForOptions` enforces the session's target, so a
      // pre-selected runner that no longer matches it is rejected here rather
      // than silently receiving work on the wrong machine.
      if (preselected && this.isRunnerEligibleForOptions(preselected, selectOpts)) {
        runner = preselected;
      }
    }
    if (!runner) {
      runner =
        this.selectSessionPinnedRunner(input.sessionId, selectOpts, {
          requireEligibleForNewTurn: true,
          requireFreeSlot: true,
        }).runner ??
        this.selectSessionPinnedRunner(input.sessionId, selectOpts, {
          requireEligibleForNewTurn: true,
          requireFreeSlot: false,
        }).runner;
    }
    if (!runner) {
      throw this.buildSelectionUnavailableError(
        selectOpts,
        `No online runner supports harness "${input.harness}"`,
      );
    }

    if (input.computerUse && runner.info.desktopLocked) {
      this.sendDesktopLockPushAlert(runner, {
        sessionId: input.sessionId,
        turnId: input.turnId,
      });
    }

    const requestId = randomUUID();
    const wallClockTimeoutMs = options.timeoutMs ?? input.timeoutMs ?? this.turnMaxWallClockMs;
    const inactivityTimeoutMs = Math.min(
      wallClockTimeoutMs,
      options.inactivityTimeoutMs ?? this.turnInactivityTimeoutMs,
    );

    if (options.onEvent) {
      this.turnEventListeners.set(input.turnId, options.onEvent);
    }
    this.turnRunnerMap.set(input.turnId, runner.info.runnerId);
    this.rememberSessionRunner(input.sessionId, runner.info.runnerId);
    runner.reservedTurns.delete(input.turnId);
    runner.activeTurns.add(input.turnId);
    runner.info.activeTurnIds = Array.from(runner.activeTurns);

    return new Promise<RunnerTurnResultMessage>((resolve, reject) => {
      let settled = false;
      const pendingEntry: PendingRpc<RunnerTurnResultMessage> = {
        runnerId: runner.info.runnerId,
        sessionId: input.sessionId,
        resolve,
        reject,
        timer: undefined as unknown as NodeJS.Timeout,
        turnId: input.turnId,
      };

      const handleTimeout = (kind: 'inactivity' | 'wall_clock', effectiveMs: number) => {
        if (settled) return;
        settled = true;
        clearTimeout(pendingEntry.timer);
        if (pendingEntry.inactivityTimer) clearTimeout(pendingEntry.inactivityTimer);
        this.pendingTurnResults.delete(requestId);
        this.turnEventListeners.delete(input.turnId);
        this.turnRunnerMap.delete(input.turnId);
        runner.activeTurns.delete(input.turnId);
        runner.reservedTurns.delete(input.turnId);
        runner.info.activeTurnIds = Array.from(runner.activeTurns);
        this.pumpRunnerWaiters();

        this.timedOutRequestIds.add(requestId);
        this.pruneTimedOutRequestIds();

        const reason =
          kind === 'inactivity'
            ? `Turn inactivity timeout after ${effectiveMs}ms`
            : `Turn wall-clock timeout after ${effectiveMs}ms`;

        if (runner.socket.readyState === WS_OPEN) {
          try {
            this.sendToRunner(runner, {
              type: 'cancel_turn',
              requestId: randomUUID(),
              sessionId: input.sessionId,
              turnId: input.turnId,
              targetRequestId: requestId,
              reason,
            });
          } catch {
            // ignore send errors on closing socket
          }
        }

        reject(new RunnerRpcTimeoutError(`Turn ${input.turnId} timed out after ${effectiveMs}ms (${kind})`));
      };

      const resetInactivityTimer = () => {
        if (settled) return;
        if (pendingEntry.inactivityTimer) {
          clearTimeout(pendingEntry.inactivityTimer);
        }
        pendingEntry.inactivityTimer = setTimeout(() => {
          handleTimeout('inactivity', inactivityTimeoutMs);
        }, inactivityTimeoutMs);
      };

      pendingEntry.timer = setTimeout(() => {
        handleTimeout('wall_clock', wallClockTimeoutMs);
      }, wallClockTimeoutMs);
      pendingEntry.resetInactivityTimer = resetInactivityTimer;
      resetInactivityTimer();

      this.pendingTurnResults.set(requestId, pendingEntry);

      try {
        this.sendToRunner(runner, {
          ...input,
          type: 'dispatch_turn',
          requestId,
          timeoutMs: input.timeoutMs ?? wallClockTimeoutMs,
        });
      } catch (err) {
        settled = true;
        clearTimeout(pendingEntry.timer);
        if (pendingEntry.inactivityTimer) clearTimeout(pendingEntry.inactivityTimer);
        this.pendingTurnResults.delete(requestId);
        this.turnEventListeners.delete(input.turnId);
        this.turnRunnerMap.delete(input.turnId);
        runner.activeTurns.delete(input.turnId);
        runner.reservedTurns.delete(input.turnId);
        runner.info.activeTurnIds = Array.from(runner.activeTurns);
        this.pumpRunnerWaiters();
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private rememberSessionRunner(sessionId: string, runnerId: string): void {
    // Delete-then-set so Map insertion order doubles as recency (oldest first).
    this.sessionRunnerMap.delete(sessionId);
    this.sessionRunnerMap.set(sessionId, runnerId);
    while (this.sessionRunnerMap.size > SESSION_RUNNER_MAP_MAX) {
      const oldest = this.sessionRunnerMap.keys().next();
      if (oldest.done) break;
      this.sessionRunnerMap.delete(oldest.value);
    }
  }

  getLastRunnerForSession(sessionId: string): string | undefined {
    return this.sessionRunnerMap.get(sessionId);
  }

  /**
   * Drops the in-memory worktree pin for a session. Called when the session's
   * runner target changes so the next diff/ship/branch RPC is not forced onto
   * the runner that held the previous target's worktree.
   */
  clearSessionRunner(sessionId: string): void {
    this.sessionRunnerMap.delete(sessionId);
  }

  /**
   * Fire-and-forget `close_browser_session` to the runner that most recently
   * executed a turn for this session, tearing down its persistent Playwright
   * browser. Returns whether the message was handed to an open socket; never
   * throws when the session is unknown or the runner is offline.
   */
  sendCloseBrowserSession(sessionId: string): { sent: boolean; runnerId?: string; reason?: string } {
    const runnerId = this.sessionRunnerMap.get(sessionId);
    if (!runnerId) {
      return { sent: false, reason: 'no_runner_has_executed_a_turn_for_this_session' };
    }
    const runner = this.runners.get(runnerId);
    if (!runner || runner.socket.readyState !== WS_OPEN) {
      return { sent: false, runnerId, reason: 'runner_offline' };
    }
    try {
      this.sendToRunner(runner, { type: 'close_browser_session', sessionId });
      return { sent: true, runnerId };
    } catch (err) {
      return {
        sent: false,
        runnerId,
        reason: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private tryReserveRunnerSlot(
    sessionId: string | undefined,
    turnId: string,
    selectOpts: SelectRunnerOptions,
  ): RunnerSlotLease | null {
    const { runner } = this.selectSessionPinnedRunner(sessionId, selectOpts, {
      requireEligibleForNewTurn: true,
      requireFreeSlot: true,
    });
    if (!runner) return null;

    runner.reservedTurns.add(turnId);
    let released = false;
    const runnerId = runner.info.runnerId;
    return {
      runnerId,
      release: () => {
        if (released) return;
        released = true;
        this.releaseRunnerSlot(runnerId, turnId);
      },
    };
  }

  private releaseRunnerSlot(runnerId: string, turnId: string): void {
    const runner = this.runners.get(runnerId);
    if (runner) {
      runner.reservedTurns.delete(turnId);
    }
    this.pumpRunnerWaiters();
  }

  private getEligibleCapacitySummary(selectOpts: SelectRunnerOptions): {
    activeTurns: number;
    maxConcurrentTurns: number;
  } {
    let activeTurns = 0;
    let maxConcurrentTurns = 0;
    for (const runner of this.runners.values()) {
      if (!this.isRunnerEligibleForOptions(runner, selectOpts)) continue;
      activeTurns += this.getUsedSlots(runner);
      maxConcurrentTurns += this.getEffectiveMaxConcurrentTurns(runner);
    }
    return { activeTurns, maxConcurrentTurns };
  }

  async acquireRunnerSlot(options: AcquireRunnerSlotOptions): Promise<RunnerSlotLease> {
    if (options.abortSignal?.aborted) {
      throw new Error('Aborted while waiting for runner slot');
    }

    const selectOpts: SelectRunnerOptions = {
      harness: options.harness,
      requiredLabels: options.requiredLabels,
      minFreeDiskMb: options.minFreeDiskMb,
      preferredRunner: options.preferredRunner,
    };

    const immediate = this.tryReserveRunnerSlot(options.sessionId, options.turnId, selectOpts);
    if (immediate) {
      return immediate;
    }

    // Fail fast if no eligible runner exists at all (offline, missing labels, etc.).
    if (!this.selectLeastLoadedRunner(selectOpts)) {
      throw this.buildSelectionUnavailableError(
        selectOpts,
        options.harness
          ? `No online runner supports harness "${options.harness}"`
          : 'No online runner available',
      );
    }

    const summary = this.getEligibleCapacitySummary(selectOpts);
    const position = this.runnerSlotWaiters.length + 1;

    const promise = new Promise<RunnerSlotLease>((resolve, reject) => {
      const waiter: (typeof this.runnerSlotWaiters)[number] = {
        turnId: options.turnId,
        sessionId: options.sessionId,
        selectOpts,
        resolve,
        reject,
        cleanup: () => {
          if (options.abortSignal && onAbort) {
            options.abortSignal.removeEventListener('abort', onAbort);
          }
        },
      };

      const onAbort = () => {
        const idx = this.runnerSlotWaiters.indexOf(waiter);
        if (idx !== -1) {
          this.runnerSlotWaiters.splice(idx, 1);
        }
        waiter.cleanup();
        reject(new Error('Aborted while waiting for runner slot'));
      };

      if (options.abortSignal) {
        options.abortSignal.addEventListener('abort', onAbort, { once: true });
      }

      this.runnerSlotWaiters.push(waiter);
    });

    if (options.onQueued) {
      void Promise.resolve(
        options.onQueued({
          position,
          activeTurns: summary.activeTurns,
          maxConcurrentTurns: summary.maxConcurrentTurns,
        }),
      ).catch(() => {
        // Ignore callback errors; queueing continues
      });
    }

    return promise;
  }

  private pumpRunnerWaiters(): void {
    if (this.runnerSlotWaiters.length === 0) return;

    let i = 0;
    while (i < this.runnerSlotWaiters.length) {
      const waiter = this.runnerSlotWaiters[i]!;
      const lease = this.tryReserveRunnerSlot(
        waiter.sessionId,
        waiter.turnId,
        waiter.selectOpts,
      );
      if (lease) {
        this.runnerSlotWaiters.splice(i, 1);
        waiter.cleanup();
        waiter.resolve(lease);
        continue;
      }

      if (!this.selectLeastLoadedRunner(waiter.selectOpts)) {
        this.runnerSlotWaiters.splice(i, 1);
        waiter.cleanup();
        waiter.reject(
          this.buildSelectionUnavailableError(
            waiter.selectOpts,
            waiter.selectOpts.harness
              ? `No online runner supports harness "${waiter.selectOpts.harness}"`
              : 'No online runner available',
          ),
        );
        continue;
      }

      i += 1;
    }
  }

  private selectSessionPinnedRunner(
    sessionId: string | undefined,
    selectOpts: SelectRunnerOptions,
    opts: { requireEligibleForNewTurn?: boolean; requireFreeSlot?: boolean } = {},
  ): { runner: ConnectedRunner | null; pinnedRunnerId: string | null } {
    const target = parseRunnerTarget(selectOpts.preferredRunner);
    const pinnedRunnerId = sessionId ? (this.sessionRunnerMap.get(sessionId) ?? null) : null;
    const requiredLabels = (selectOpts.requiredLabels ?? []).map((l) => l.trim()).filter(Boolean);

    if (target.kind === 'runner') {
      // Hard pin to one device: ignore the session's soft worktree pin entirely
      // and never fall back to a different runner, even when it is idle.
      const pinned = this.runners.get(target.runnerId);
      const usable =
        pinned !== undefined &&
        this.isRunnerEligibleForOptions(pinned, selectOpts) &&
        (!opts.requireFreeSlot || this.hasFreeSlot(pinned));
      return {
        runner: usable ? (pinned as ConnectedRunner) : null,
        pinnedRunnerId: target.runnerId,
      };
    }

    if (target.kind === 'role') {
      // Reuse the soft pin only when it still satisfies the target role; a pin
      // pointing at a different role must not hold work here.
      const pinned = pinnedRunnerId ? this.runners.get(pinnedRunnerId) : undefined;
      const pinMatchesRole = pinned !== undefined && pinned.info.role === target.role;
      const isOnlineAndMatchesLabels =
        pinMatchesRole &&
        pinned !== undefined &&
        pinned.socket.readyState === WS_OPEN &&
        pinned.info.agentExecution !== false &&
        this.runnerHasLabels(pinned, requiredLabels);

      if (isOnlineAndMatchesLabels) {
        if (!opts.requireEligibleForNewTurn) {
          return { runner: pinned, pinnedRunnerId };
        }
        const drainingOk = !this.drainingRunnerIds.has(pinned.info.runnerId);
        const harnessOk = this.runnerHasHarness(pinned, selectOpts.harness);
        const diskOk = this.runnerHasDiskSpace(pinned, selectOpts.minFreeDiskMb);
        const slotOk = !opts.requireFreeSlot || this.hasFreeSlot(pinned);
        if (drainingOk && harnessOk && diskOk && slotOk) {
          return { runner: pinned, pinnedRunnerId };
        }
      }
      // Never fall back outside the targeted role, and don't report the stale
      // pin as worktree-owning: the user explicitly asked for this role.
      const selected = this.selectLeastLoadedRunner(selectOpts, {
        requireFreeSlot: opts.requireFreeSlot,
      });
      return { runner: selected, pinnedRunnerId: selected?.info.runnerId ?? null };
    }

    if (pinnedRunnerId) {
      const pinned = this.runners.get(pinnedRunnerId);
      const isOnlineAndMatchesLabels =
        pinned !== undefined &&
        pinned.socket.readyState === WS_OPEN &&
        pinned.info.agentExecution !== false &&
        this.runnerHasLabels(pinned, requiredLabels);

      if (isOnlineAndMatchesLabels) {
        if (!opts.requireEligibleForNewTurn) {
          return { runner: pinned, pinnedRunnerId };
        }
        const drainingOk = !this.drainingRunnerIds.has(pinned.info.runnerId);
        const dedicatedOk = !pinned.info.dedicated || requiredLabels.length > 0;
        const harnessOk = this.runnerHasHarness(pinned, selectOpts.harness);
        const diskOk = this.runnerHasDiskSpace(pinned, selectOpts.minFreeDiskMb);
        const slotOk = !opts.requireFreeSlot || this.hasFreeSlot(pinned);
        if (drainingOk && dedicatedOk && harnessOk && diskOk && slotOk) {
          return { runner: pinned, pinnedRunnerId };
        }
      }
    }
    return {
      runner: this.selectLeastLoadedRunner(selectOpts, {
        requireFreeSlot: opts.requireFreeSlot,
      }),
      pinnedRunnerId,
    };
  }

  async cancelTurn(params: {
    sessionId: string;
    turnId: string;
    reason?: string;
  }): Promise<boolean> {
    // Remember the cancelled turn so late `turn_event` / `turn_result` frames
    // are suppressed/normalized even if the runner is slow to acknowledge.
    this.cancelledTurnIds.add(params.turnId);
    this.pruneCancelledTurnIds();

    const runnerId = this.turnRunnerMap.get(params.turnId);
    const runner = runnerId
      ? this.runners.get(runnerId)
      : this.selectLeastLoadedRunner();
    if (!runner || runner.socket.readyState !== WS_OPEN) {
      return false;
    }

    this.sendToRunner(runner, {
      type: 'cancel_turn',
      requestId: randomUUID(),
      sessionId: params.sessionId,
      turnId: params.turnId,
      reason: params.reason,
    });
    return true;
  }

  private pruneCancelledTurnIds(maxEntries = 500): void {
    if (this.cancelledTurnIds.size <= maxEntries) return;
    const excess = this.cancelledTurnIds.size - maxEntries;
    let removed = 0;
    for (const turnId of this.cancelledTurnIds) {
      if (removed >= excess) break;
      this.cancelledTurnIds.delete(turnId);
      removed += 1;
    }
  }

  private pruneTimedOutRequestIds(maxEntries = 500): void {
    if (this.timedOutRequestIds.size <= maxEntries) return;
    const excess = this.timedOutRequestIds.size - maxEntries;
    let removed = 0;
    for (const reqId of this.timedOutRequestIds) {
      if (removed >= excess) break;
      this.timedOutRequestIds.delete(reqId);
      removed += 1;
    }
  }

  async requestDiff(
    input: ServerRequestDiffInput,
    timeoutMs: number = this.defaultRpcTimeoutMs,
  ): Promise<RunnerDiffResultMessage> {
    // Control-plane-only routing hint: strip before spreading onto the wire frame.
    const { preferredRunner, ...wirePayload } = input;
    const selectOpts: SelectRunnerOptions = {
      requiredLabels: input.requiredLabels,
      preferredRunner,
    };
    const { runner: selectedRunner, pinnedRunnerId } = this.selectSessionPinnedRunner(
      input.sessionId,
      selectOpts,
    );
    // The soft-pin worktree warning applies to Auto routing only. Explicit
    // targets fall through to buildSelectionUnavailableError, which reports
    // the exact `target_unavailable` reason (the orchestrator treats that as
    // unrecoverable instead of failing over).
    if (
      parseRunnerTarget(preferredRunner).kind === 'auto' &&
      pinnedRunnerId &&
      selectedRunner?.info.runnerId !== pinnedRunnerId
    ) {
      throw new RunnerUnavailableError(
        `Runner "${pinnedRunnerId}" (which holds this session's worktree) is offline`,
      );
    }
    const runner = selectedRunner;
    if (!runner) {
      throw this.buildSelectionUnavailableError(
        selectOpts,
        'No online runner available for diff request',
      );
    }

    const requestId = randomUUID();
    return new Promise<RunnerDiffResultMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingDiffResults.delete(requestId);
        reject(new RunnerRpcTimeoutError(`Diff request timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pendingDiffResults.set(requestId, {
        runnerId: runner.info.runnerId,
        resolve,
        reject,
        timer,
      });

      try {
        this.sendToRunner(runner, {
          ...wirePayload,
          type: 'request_diff',
          requestId,
        });
      } catch (err) {
        clearTimeout(timer);
        this.pendingDiffResults.delete(requestId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async requestShipAction(
    input: ServerRequestShipActionInput,
    timeoutMs: number = 120_000,
  ): Promise<RunnerCommandResultMessage> {
    // Control-plane-only routing hint: strip before spreading onto the wire frame.
    const { preferredRunner, ...wirePayload } = input;
    const selectOpts: SelectRunnerOptions = {
      requiredLabels: input.requiredLabels,
      preferredRunner,
    };
    const { runner: selectedRunner, pinnedRunnerId } = this.selectSessionPinnedRunner(
      input.sessionId,
      selectOpts,
    );
    // Soft-pin worktree warning for Auto routing only; explicit targets get
    // the exact `target_unavailable` diagnostic from buildSelectionUnavailableError.
    if (
      input.action === 'push' &&
      parseRunnerTarget(preferredRunner).kind === 'auto' &&
      pinnedRunnerId &&
      selectedRunner?.info.runnerId !== pinnedRunnerId
    ) {
      throw new RunnerUnavailableError(
        `Runner "${pinnedRunnerId}" (which holds this session's worktree) is offline; reconnect it to commit and push changes`,
      );
    }
    const runner = selectedRunner;
    if (!runner) {
      throw this.buildSelectionUnavailableError(
        selectOpts,
        'No online runner available for ship action',
      );
    }

    const requestId = randomUUID();
    return new Promise<RunnerCommandResultMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingCommandResults.delete(requestId);
        reject(new RunnerRpcTimeoutError(`Ship action "${input.action}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pendingCommandResults.set(requestId, {
        runnerId: runner.info.runnerId,
        resolve,
        reject,
        timer,
      });

      try {
        this.sendToRunner(runner, {
          ...wirePayload,
          type: 'request_ship_action',
          requestId,
        });
      } catch (err) {
        clearTimeout(timer);
        this.pendingCommandResults.delete(requestId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async requestBenchmarkVerify(
    input: {
      runnerId?: string;
      sessionId: string;
      worktreePath: string;
      command: string;
      timeoutMs?: number;
    },
    timeoutMs?: number,
  ): Promise<RunnerBenchmarkVerifyResultMessage> {
    const runner = this.resolveRunner(input.runnerId);
    if (!runner) {
      throw new RunnerUnavailableError('No online runner available for benchmark verification');
    }

    const effectiveTimeout = timeoutMs ?? input.timeoutMs ?? 120_000;
    const requestId = randomUUID();
    return new Promise<RunnerBenchmarkVerifyResultMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingBenchmarkVerifyResults.delete(requestId);
        reject(new RunnerRpcTimeoutError(`Benchmark verification timed out after ${effectiveTimeout}ms`));
      }, effectiveTimeout + 5_000);

      this.pendingBenchmarkVerifyResults.set(requestId, {
        runnerId: runner.info.runnerId,
        resolve,
        reject,
        timer,
      });

      try {
        this.sendToRunner(runner, {
          type: 'benchmark_verify',
          requestId,
          sessionId: input.sessionId,
          worktreePath: input.worktreePath,
          command: input.command,
          timeoutMs: effectiveTimeout,
        });
      } catch (err) {
        clearTimeout(timer);
        this.pendingBenchmarkVerifyResults.delete(requestId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private selectTrivyRunner(requiredLabels?: string[]): ConnectedRunner | null {
    const req = (requiredLabels ?? []).map((l) => l.trim()).filter(Boolean);
    const candidates = Array.from(this.runners.values())
      .filter((r) => {
        if (r.socket.readyState !== WS_OPEN) return false;
        if (r.info.trivyAvailable !== true) return false;
        if (req.length > 0) {
          const labels = new Set(r.info.labels);
          if (!req.every((l) => labels.has(l))) return false;
        }
        return true;
      })
      .sort((a, b) => {
        const prioDiff = (b.info.priority ?? 0) - (a.info.priority ?? 0);
        if (prioDiff !== 0) return prioDiff;
        return a.activeTurns.size - b.activeTurns.size;
      });
    return candidates[0] ?? null;
  }

  hasTrivyRunner(requiredLabels?: string[]): boolean {
    return this.selectTrivyRunner(requiredLabels) !== null;
  }

  async requestSecurityScan(input: {
    scanId: string;
    projectId: string;
    repoId?: string | null;
    cloneUrl: string;
    baseBranch: string;
    githubPat?: string | null;
    requiredLabels?: string[];
    scanners?: Array<'vuln' | 'secret' | 'misconfig'>;
    timeoutMs?: number;
  }): Promise<RunnerSecurityScanResultMessage> {
    const runner = this.selectTrivyRunner(input.requiredLabels);
    if (!runner) {
      throw new RunnerUnavailableError(
        'No online runner with Trivy available. Ensure a Trivy-capable runner is connected.',
        'no_runner',
      );
    }

    const effectiveTimeout = input.timeoutMs ?? 10 * 60 * 1000;
    return new Promise<RunnerSecurityScanResultMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingSecurityScans.delete(input.scanId);
        reject(new RunnerRpcTimeoutError(`Security scan timed out after ${effectiveTimeout}ms`));
      }, effectiveTimeout + 5_000);

      this.pendingSecurityScans.set(input.scanId, {
        runnerId: runner.info.runnerId,
        resolve,
        reject,
        timer,
      });

      try {
        this.sendToRunner(runner, {
          type: 'security_scan_request',
          scanId: input.scanId,
          projectId: input.projectId,
          repoId: input.repoId ?? null,
          cloneUrl: input.cloneUrl,
          baseBranch: input.baseBranch,
          githubPat: input.githubPat ?? null,
          scanners: input.scanners ?? ['vuln', 'secret', 'misconfig'],
        });
      } catch (err) {
        clearTimeout(timer);
        this.pendingSecurityScans.delete(input.scanId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async requestBenchmarkCapture(
    input: {
      runnerId?: string;
      htmlContent?: string;
      worktreePath?: string;
      artifactFilePath?: string;
      probe?: import('@agentmesh/shared').BenchmarkCaptureConfig;
      timeoutMs?: number;
    },
    timeoutMs?: number,
  ): Promise<RunnerBenchmarkCaptureResultMessage> {
    let runner: ConnectedRunner | null = null;
    if (input.runnerId) {
      runner = this.resolveRunner(input.runnerId);
    }
    if (!runner) {
      // No pin (or the pinned runner is offline/gone): prefer any runner with
      // Playwright so rendering survives workspace-runner restarts and shared
      // workspace pools; fall back to the least-loaded runner for worktree-only
      // extraction hops.
      const visualRunners = Array.from(this.runners.values())
        .filter((r) => r.socket.readyState === WS_OPEN && r.info.visualCaptureAvailable)
        .sort((a, b) => a.activeTurns.size - b.activeTurns.size);
      runner = visualRunners[0] ?? (input.worktreePath ? this.selectLeastLoadedRunner() : null);
    }

    if (!runner) {
      throw new RunnerUnavailableError(
        'No online runner with Playwright visual capture available',
      );
    }

    const effectiveTimeout = timeoutMs ?? input.timeoutMs ?? 30_000;
    const requestId = randomUUID();
    return new Promise<RunnerBenchmarkCaptureResultMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingBenchmarkCaptureResults.delete(requestId);
        reject(
          new RunnerRpcTimeoutError(
            `Benchmark visual capture timed out after ${effectiveTimeout}ms`,
          ),
        );
      }, effectiveTimeout + 5_000);

      this.pendingBenchmarkCaptureResults.set(requestId, {
        runnerId: runner.info.runnerId,
        resolve,
        reject,
        timer,
      });

      try {
        this.sendToRunner(runner, {
          type: 'benchmark_capture',
          requestId,
          ...(input.htmlContent !== undefined ? { htmlContent: input.htmlContent } : {}),
          ...(input.worktreePath !== undefined ? { worktreePath: input.worktreePath } : {}),
          ...(input.artifactFilePath !== undefined
            ? { artifactFilePath: input.artifactFilePath }
            : {}),
          ...(input.probe !== undefined ? { probe: input.probe } : {}),
          timeoutMs: effectiveTimeout,
        });
      } catch (err) {
        clearTimeout(timer);
        this.pendingBenchmarkCaptureResults.delete(requestId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async requestWorktreeCleanup(
    input: ServerRequestWorktreeCleanupInput,
    timeoutMs: number = this.defaultRpcTimeoutMs,
  ): Promise<RunnerWorktreeGcResultMessage> {
    const runner = this.selectLeastLoadedRunner();
    if (!runner) {
      throw new RunnerUnavailableError('No online runner available for worktree cleanup');
    }

    const requestId = randomUUID();
    return new Promise<RunnerWorktreeGcResultMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingWorktreeGcResults.delete(requestId);
        reject(new RunnerRpcTimeoutError(`Worktree cleanup timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pendingWorktreeGcResults.set(requestId, {
        runnerId: runner.info.runnerId,
        resolve,
        reject,
        timer,
      });

      try {
        this.sendToRunner(runner, {
          ...input,
          type: 'request_worktree_cleanup',
          requestId,
        });
      } catch (err) {
        clearTimeout(timer);
        this.pendingWorktreeGcResults.delete(requestId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async captureAuthFromRunner(options: {
    runnerId?: string;
    targets?: AuthVaultCaptureTarget[];
    timeoutMs?: number;
  } = {}): Promise<{ runnerId: string; update: RunnerAuthVaultUpdateMessage }> {
    let runner: ConnectedRunner | null = null;
    if (options.runnerId) {
      runner = this.resolveRunner(options.runnerId);
    } else {
      const online = Array.from(this.runners.values()).filter(
        (r) => r.socket.readyState === WS_OPEN && r.info.authSyncEnabled !== false,
      );
      online.sort((a, b) => {
        const aLinux = a.info.platform === 'linux' ? 0 : 1;
        const bLinux = b.info.platform === 'linux' ? 0 : 1;
        if (aLinux !== bLinux) return aLinux - bLinux;
        const aPooled = a.info.role === 'pooled' ? 0 : 1;
        const bPooled = b.info.role === 'pooled' ? 0 : 1;
        return aPooled - bPooled;
      });
      runner = online[0] ?? null;
    }

    if (!runner) {
      throw new RunnerUnavailableError('No online runner available to capture CLI auth');
    }

    const requestId = randomUUID();
    const timeoutMs = options.timeoutMs ?? this.defaultRpcTimeoutMs;
    const update = await new Promise<RunnerAuthVaultUpdateMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingAuthVaultCaptures.delete(requestId);
        reject(new RunnerRpcTimeoutError(`Auth vault capture timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pendingAuthVaultCaptures.set(requestId, {
        runnerId: runner!.info.runnerId,
        resolve,
        reject,
        timer,
      });

      try {
        this.sendToRunner(runner!, {
          type: 'auth_vault_capture_request',
          requestId,
          ...(options.targets ? { targets: options.targets } : {}),
        });
      } catch (err) {
        clearTimeout(timer);
        this.pendingAuthVaultCaptures.delete(requestId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });

    return { runnerId: runner.info.runnerId, update };
  }

  /**
   * Elects a single online runner as the periodic refresh authority for each
   * companion bundle key (prefers pooled + linux, then pooled, then lowest runnerId)
   * so multiple runners don't race rotating OAuth refresh tokens concurrently.
   */
  async computeAuthVaultAuthorities(): Promise<Record<string, string | null>> {
    const out: Record<string, string | null> = {};
    if (!this.cliAuthVaultStore) return out;
    const metas = await this.cliAuthVaultStore.listMetadata();
    const online = Array.from(this.runners.values())
      .filter((r) => r.socket.readyState === WS_OPEN && r.info.authSyncEnabled !== false)
      .sort((a, b) => {
        const aPooled = a.info.role === 'pooled' ? 0 : 1;
        const bPooled = b.info.role === 'pooled' ? 0 : 1;
        if (aPooled !== bPooled) return aPooled - bPooled;
        const aLinux = a.info.platform === 'linux' ? 0 : 1;
        const bLinux = b.info.platform === 'linux' ? 0 : 1;
        if (aLinux !== bLinux) return aLinux - bLinux;
        return a.info.runnerId.localeCompare(b.info.runnerId);
      });
    const elected = online[0]?.info.runnerId ?? null;
    for (const meta of metas) {
      if (meta.scopeType !== 'companion') continue;
      const key = formatAuthVaultBundleKey(meta.scopeType, meta.scopeKey, meta.cliProfile);
      out[key] = elected;
    }
    return out;
  }

  private async reconcileAuthVaultAuthorities(excludeRunnerId?: string): Promise<Record<string, string[]>> {
    const authorityByKey = await this.computeAuthVaultAuthorities();
    const keysByRunner = new Map<string, string[]>();
    for (const [key, runnerId] of Object.entries(authorityByKey)) {
      if (!runnerId) continue;
      const list = keysByRunner.get(runnerId) ?? [];
      list.push(key);
      keysByRunner.set(runnerId, list);
    }

    const result: Record<string, string[]> = {};
    for (const runner of this.runners.values()) {
      if (runner.socket.readyState !== WS_OPEN || runner.info.authSyncEnabled === false) {
        continue;
      }
      const nextKeys = (keysByRunner.get(runner.info.runnerId) ?? []).sort();
      result[runner.info.runnerId] = nextKeys;
      const prevKeys = [...(runner.info.authoritativeKeys ?? [])].sort();
      const changed =
        prevKeys.length !== nextKeys.length ||
        prevKeys.some((val, idx) => val !== nextKeys[idx]);
      runner.info.authoritativeKeys = nextKeys;
      if (changed && runner.info.runnerId !== excludeRunnerId) {
        try {
          this.sendToRunner(runner, {
            type: 'auth_vault_sync',
            upserts: [],
            deletes: [],
            authoritativeKeys: nextKeys,
          });
        } catch {
          // ignore send errors on closing socket
        }
      }
    }
    return result;
  }

  /**
   * Validates all stored Auth Vault bundles against known credential schemas
   * (e.g. `aip` `session.json`), deletes any corrupt/invalid rows from Postgres,
   * and broadcasts deletes to all connected runners so the fleet self-heals.
   */
  async purgeInvalidAuthVaultBundles(): Promise<{ purgedKeys: string[] }> {
    if (!this.cliAuthVaultStore) {
      return { purgedKeys: [] };
    }
    const bundles = await this.cliAuthVaultStore.listDecryptedBundles();
    const { deletes, purgedKeys } = await this.partitionAndPurgeInvalidBundles(bundles);
    for (const ref of deletes) {
      this.broadcastAuthVaultDelete(ref);
    }
    return { purgedKeys };
  }

  private async partitionAndPurgeInvalidBundles(
    bundles: readonly AuthVaultBundlePayload[],
  ): Promise<{
    validBundles: AuthVaultBundlePayload[];
    deletes: AuthVaultBundleScopeRef[];
    purgedKeys: string[];
  }> {
    const validBundles: AuthVaultBundlePayload[] = [];
    const deletes: AuthVaultBundleScopeRef[] = [];
    const purgedKeys: string[] = [];

    for (const bundle of bundles) {
      const validation = validateAuthVaultBundleFiles({
        scopeType: bundle.scopeType,
        scopeKey: bundle.scopeKey,
        files: bundle.files,
      });
      if (validation.valid) {
        validBundles.push(bundle);
        continue;
      }

      const key = formatAuthVaultBundleKey(
        bundle.scopeType,
        bundle.scopeKey,
        bundle.cliProfile,
      );
      if (this.cliAuthVaultStore) {
        const meta = await this.cliAuthVaultStore
          .getMetadataByScope(bundle.scopeType, bundle.scopeKey, bundle.cliProfile)
          .catch(() => null);
        if (meta) {
          await this.cliAuthVaultStore.deleteBundle(meta.id).catch(() => undefined);
        }
      }
      this.logger?.warn(
        {
          scopeType: bundle.scopeType,
          scopeKey: bundle.scopeKey,
          cliProfile: bundle.cliProfile,
          file: validation.file,
          validationReason: validation.reason,
          detail: validation.detail,
        },
        'auth_vault_corrupt_bundle_purged',
      );
      deletes.push({
        scopeType: bundle.scopeType,
        scopeKey: bundle.scopeKey,
        cliProfile: bundle.cliProfile,
      });
      purgedKeys.push(key);
    }

    return { validBundles, deletes, purgedKeys };
  }

  async pushAuthVaultToRunners(runnerId?: string): Promise<{
    runnerIds: string[];
    bundleCount: number;
  }> {
    if (!this.cliAuthVaultStore) {
      return { runnerIds: [], bundleCount: 0 };
    }
    const [rawBundles, authorityByKey] = await Promise.all([
      this.cliAuthVaultStore.listDecryptedBundles(),
      this.computeAuthVaultAuthorities(),
    ]);
    const { validBundles: bundles, deletes } =
      await this.partitionAndPurgeInvalidBundles(rawBundles);
    const targets = runnerId
      ? ([this.resolveRunner(runnerId)].filter(Boolean) as ConnectedRunner[])
      : Array.from(this.runners.values()).filter(
          (r) => r.socket.readyState === WS_OPEN && r.info.authSyncEnabled !== false,
        );

    const syncedIds: string[] = [];
    for (const runner of targets) {
      if (runner.info.authSyncEnabled === false) continue;
      const authKeys = Object.entries(authorityByKey)
        .filter(([, owner]) => owner === runner.info.runnerId)
        .map(([key]) => key)
        .sort();
      runner.info.authoritativeKeys = authKeys;
      try {
        this.sendToRunner(runner, {
          type: 'auth_vault_sync',
          upserts: bundles,
          deletes,
          authoritativeKeys: authKeys,
        });
        syncedIds.push(runner.info.runnerId);
      } catch {
        // ignore send errors on closing socket
      }
    }
    return { runnerIds: syncedIds, bundleCount: bundles.length };
  }

  broadcastAuthVaultDelete(ref: AuthVaultBundleScopeRef): void {
    const key = formatAuthVaultBundleKey(ref.scopeType, ref.scopeKey, ref.cliProfile);
    for (const runner of this.runners.values()) {
      if (runner.socket.readyState !== WS_OPEN || runner.info.authSyncEnabled === false) {
        continue;
      }
      if (runner.info.authBundleHashes && key in runner.info.authBundleHashes) {
        delete runner.info.authBundleHashes[key];
      }
      if (runner.info.authBundleVersions && key in runner.info.authBundleVersions) {
        delete runner.info.authBundleVersions[key];
      }
      if (runner.info.authSyncErrors && key in runner.info.authSyncErrors) {
        delete runner.info.authSyncErrors[key];
      }
      try {
        this.sendToRunner(runner, {
          type: 'auth_vault_sync',
          upserts: [],
          deletes: [ref],
        });
      } catch {
        // ignore send errors on closing socket
      }
    }
    void this.reconcileAuthVaultAuthorities().catch(() => undefined);
  }

  private async syncRunnerAuthVaultOnHello(
    runner: ConnectedRunner,
    runnerHashes: Record<string, string>,
  ): Promise<void> {
    if (!this.cliAuthVaultStore || runner.info.authSyncEnabled === false) return;
    const [rawBundles, keysByRunner] = await Promise.all([
      this.cliAuthVaultStore.listDecryptedBundles(),
      this.reconcileAuthVaultAuthorities(runner.info.runnerId),
    ]);
    const { validBundles: bundles, deletes } =
      await this.partitionAndPurgeInvalidBundles(rawBundles);
    const authKeys = keysByRunner[runner.info.runnerId] ?? [];
    runner.info.authoritativeKeys = authKeys;
    const hasCompanionBundles = bundles.some((bundle) => bundle.scopeType === 'companion');
    const upserts = bundles.filter((bundle) => {
      const key = formatAuthVaultBundleKey(bundle.scopeType, bundle.scopeKey, bundle.cliProfile);
      return runnerHashes[key] !== bundle.contentHash;
    });
    // Always notify connecting runners of `authoritativeKeys` (even `[]`) when
    // companion bundles exist so non-authority peers with matching hashes stay passive.
    if (upserts.length === 0 && deletes.length === 0 && authKeys.length === 0 && !hasCompanionBundles) return;
    this.sendToRunner(runner, {
      type: 'auth_vault_sync',
      upserts,
      deletes,
      authoritativeKeys: authKeys,
    });
  }

  private async handleAuthVaultUpdateMessage(
    message: RunnerAuthVaultUpdateMessage,
    boundRunnerId?: string | null,
  ): Promise<void> {
    const runnerId = message.runnerId || boundRunnerId || 'unknown';
    const runner = this.runners.get(runnerId);
    const forceOverwrite = message.reason === 'login' || message.reason === 'capture';

    const changedPayloads: AuthVaultBundlePayload[] = [];
    const staleRejects: AuthVaultBundleScopeRef[] = [];
    const updatedCompanionIds = new Set<string>();

    if (this.cliAuthVaultStore && message.bundles.length > 0) {
      for (const bundle of message.bundles) {
        try {
          const result = await this.cliAuthVaultStore.upsertBundle({
            scopeType: bundle.scopeType,
            scopeKey: bundle.scopeKey,
            cliProfile: bundle.cliProfile,
            contentHash: bundle.contentHash,
            files: bundle.files,
            sourceRunnerId: runnerId,
            sourcePlatform: runner?.info.platform ?? null,
            accountHint: bundle.accountHint ?? null,
            expectedVersion: bundle.baseVersion ?? null,
            force: forceOverwrite,
          });
          if (result.rejectedReason === 'stale_version') {
            this.logger?.warn(
              {
                runnerId,
                reason: message.reason,
                scopeType: bundle.scopeType,
                scopeKey: bundle.scopeKey,
                baseVersion: bundle.baseVersion ?? null,
                currentVersion: result.metadata.version,
              },
              'auth_vault_stale_refresh_rejected',
            );
            staleRejects.push({
              scopeType: bundle.scopeType,
              scopeKey: bundle.scopeKey,
              cliProfile: bundle.cliProfile,
            });
            continue;
          }
          if (runner) {
            const key = formatAuthVaultBundleKey(
              bundle.scopeType,
              bundle.scopeKey,
              bundle.cliProfile,
            );
            const hasSyncError = Boolean(runner.info.authSyncErrors && key in runner.info.authSyncErrors);
            if (forceOverwrite || result.changed || !hasSyncError) {
              runner.info.authBundleHashes = {
                ...(runner.info.authBundleHashes ?? {}),
                [key]: bundle.contentHash,
              };
              runner.info.authBundleVersions = {
                ...(runner.info.authBundleVersions ?? {}),
                [key]: result.metadata.version,
              };
              if (hasSyncError && (forceOverwrite || result.changed)) {
                delete runner.info.authSyncErrors![key];
              }
            }
          }
          if (result.changed) {
            changedPayloads.push({
              ...bundle,
              version: result.metadata.version,
            });
            if (forceOverwrite && bundle.scopeType === 'companion') {
              updatedCompanionIds.add(bundle.scopeKey);
            }
          }
        } catch (err) {
          if (err instanceof InvalidAuthVaultBundleError) {
            this.logger?.warn(
              {
                runnerId,
                reason: message.reason,
                scopeType: bundle.scopeType,
                scopeKey: bundle.scopeKey,
                file: err.file,
                validationReason: err.reason,
                detail: err.detail,
              },
              'auth_vault_invalid_bundle_rejected',
            );
            if (message.reason === 'refresh') {
              const existingMeta = await this.cliAuthVaultStore
                .getMetadataByScope(bundle.scopeType, bundle.scopeKey, bundle.cliProfile)
                .catch(() => null);
              if (existingMeta) {
                staleRejects.push({
                  scopeType: bundle.scopeType,
                  scopeKey: bundle.scopeKey,
                  cliProfile: bundle.cliProfile,
                });
              }
            }
            continue;
          }
          this.logger?.warn(
            {
              runnerId,
              scopeType: bundle.scopeType,
              scopeKey: bundle.scopeKey,
              error: err instanceof Error ? err.message : String(err),
            },
            'auth_vault_upsert_failed',
          );
        }
      }
    }

    // Push authoritative newer bundles back to a runner whose stale refresh was rejected
    if (staleRejects.length > 0 && runner && this.cliAuthVaultStore && runner.socket.readyState === WS_OPEN) {
      const authoritativeBundles: AuthVaultBundlePayload[] = [];
      for (const ref of staleRejects) {
        const current = await this.cliAuthVaultStore.getDecryptedBundle(
          ref.scopeType,
          ref.scopeKey,
          ref.cliProfile,
        );
        if (current) authoritativeBundles.push(current);
      }
      if (authoritativeBundles.length > 0) {
        try {
          this.sendToRunner(runner, {
            type: 'auth_vault_sync',
            upserts: authoritativeBundles,
            deletes: [],
          });
        } catch {
          // ignore send errors on closing socket
        }
      }
    }

    if (changedPayloads.length > 0) {
      const keysByRunner: Record<string, string[]> = await this.reconcileAuthVaultAuthorities().catch(
        () => ({} as Record<string, string[]>),
      );
      const fanoutPeerIds: string[] = [];
      for (const peer of this.runners.values()) {
        if (
          peer.info.runnerId === runnerId ||
          peer.socket.readyState !== WS_OPEN ||
          peer.info.authSyncEnabled === false
        ) {
          continue;
        }
        try {
          this.sendToRunner(peer, {
            type: 'auth_vault_sync',
            upserts: changedPayloads,
            deletes: [],
            ...(keysByRunner[peer.info.runnerId]
              ? { authoritativeKeys: keysByRunner[peer.info.runnerId] }
              : {}),
          });
          fanoutPeerIds.push(peer.info.runnerId);
        } catch {
          // ignore send errors on closing socket
        }
      }
      this.logger?.info(
        {
          runnerId,
          reason: message.reason,
          changedScopes: changedPayloads.map((bundle) =>
            formatAuthVaultBundleKey(bundle.scopeType, bundle.scopeKey, bundle.cliProfile),
          ),
          fanoutPeerIds,
        },
        'auth_vault_update_persisted_and_fanned_out',
      );
    }

    if (updatedCompanionIds.size > 0 && this.onCompanionAuthUpdated) {
      for (const companionId of updatedCompanionIds) {
        void Promise.resolve(this.onCompanionAuthUpdated(companionId)).catch(() => undefined);
      }
    }

    if (message.requestId) {
      const pending = this.pendingAuthVaultCaptures.get(message.requestId);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingAuthVaultCaptures.delete(message.requestId);
        pending.resolve(message);
      }
    }
  }

  private resolveRunner(runnerId?: string, harness?: HarnessType): ConnectedRunner | null {
    if (runnerId) {
      const specific = this.runners.get(runnerId);
      if (specific && specific.socket.readyState === WS_OPEN) {
        return specific;
      }
      return null;
    }
    return this.selectLeastLoadedRunner({ harness });
  }

  async requestCliAuthStatus(
    params: {
      harnesses?: HarnessType[];
      cliProfile?: string;
      companions?: CompanionProbeSpec[];
      runnerId?: string;
      timeoutMs?: number;
    } = {},
  ): Promise<{
    runnerId: string;
    statuses: CliHarnessAuthStatus[];
    companion?: CompanionAuthStatus | null;
    companions: CompanionAuthStatus[];
    error?: string | null;
  }> {
    const runner = this.resolveRunner(params.runnerId);
    if (!runner) {
      throw new RunnerUnavailableError('No online runner available for CLI auth status');
    }

    const requestId = randomUUID();
    const timeoutMs = params.timeoutMs ?? this.defaultRpcTimeoutMs;

    const result = await new Promise<RunnerCliAuthStatusResultMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingCliAuthStatus.delete(requestId);
        reject(new RunnerRpcTimeoutError(`CLI auth status request timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pendingCliAuthStatus.set(requestId, {
        runnerId: runner.info.runnerId,
        resolve,
        reject,
        timer,
      });

      try {
        this.sendToRunner(runner, {
          type: 'cli_auth_status_request',
          requestId,
          ...(params.harnesses ? { harnesses: params.harnesses } : {}),
          ...(params.cliProfile ? { cliProfile: params.cliProfile } : {}),
          ...(params.companions ? { companions: params.companions } : {}),
        });
      } catch (err) {
        clearTimeout(timer);
        this.pendingCliAuthStatus.delete(requestId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });

    const companions =
      result.companions && result.companions.length > 0
        ? result.companions
        : result.companion
          ? [result.companion]
          : [];

    return {
      runnerId: runner.info.runnerId,
      statuses: result.statuses,
      companion: result.companion ?? companions[0] ?? null,
      companions,
      error: result.error ?? null,
    };
  }

  syncCompanions(companions: CompanionProbeSpec[], runnerId?: string): void {
    const targets = runnerId
      ? (() => {
          const single = this.resolveRunner(runnerId);
          return single ? [single] : [];
        })()
      : Array.from(this.runners.values()).filter((r) => r.socket.readyState === WS_OPEN);

    for (const runner of targets) {
      try {
        this.sendToRunner(runner, {
          type: 'sync_companions',
          companions,
        });
      } catch {
        // ignore send errors to closing sockets
      }
    }
  }

  syncProviderProbes(
    probeTargets: ProviderHealthProbeTarget[],
    runnerId?: string,
    options?: { forceProbe?: boolean },
  ): void {
    const runners = runnerId
      ? (() => {
          const single = this.resolveRunner(runnerId);
          return single ? [single] : [];
        })()
      : Array.from(this.runners.values()).filter((r) => r.socket.readyState === WS_OPEN);

    for (const runner of runners) {
      try {
        this.sendToRunner(runner, {
          type: 'sync_provider_probes',
          targets: probeTargets,
          ...(options?.forceProbe ? { forceProbe: true } : {}),
        });
      } catch {
        // ignore send errors to closing sockets
      }
    }
  }

  private handleStrataStatusUpdated(
    runner: ConnectedRunner,
    prev: RunnerStrataStatus | null,
    next: RunnerStrataStatus,
  ): void {
    const runnerId = runner.info.runnerId;
    const existingActivity = this.strataActivity.get(runnerId);
    if (!existingActivity || (prev?.state !== 'running' && next.state === 'running')) {
      this.strataActivity.set(runnerId, {
        activeTurns: existingActivity?.activeTurns ?? 0,
        lastActivityAt: Date.now(),
      });
    }

    const transitioned =
      !prev ||
      prev.state !== next.state ||
      prev.bindOk !== next.bindOk;
    if (transitioned && this.onStrataStateChange) {
      void Promise.resolve(this.onStrataStateChange(runnerId, prev, next)).catch(() => {
        // isolate strata state change listener errors
      });
    }
  }

  findStrataRunnerForBaseUrl(baseUrl: string | null | undefined): RunnerConnectionInfo | null {
    return matchProviderToStrataRunner(baseUrl, this.listRunners());
  }

  findStrataRunnerForInstance(
    runnerId: string,
    instanceId: string,
  ): RunnerConnectionInfo | null {
    const runner = this.runners.get(runnerId);
    if (!runner) return null;
    const instances = normalizeRunnerStrataInstances(
      runner.info.strataInstances,
      runner.info.strata,
    );
    if (!instances.some((instance) => instance.instanceId === instanceId)) {
      return null;
    }
    return { ...runner.info, activeTurnIds: Array.from(runner.activeTurns) };
  }

  /** Activity bucket key: default instances keep the bare runnerId for backwards compat. */
  private strataActivityKey(runnerId: string, instanceId?: string | null): string {
    return instanceId && instanceId !== 'default' ? `${runnerId}\u0000${instanceId}` : runnerId;
  }

  markStrataActivity(runnerId: string, deltaActiveTurns: 1 | -1 | 0 = 0, instanceId?: string): void {
    const key = this.strataActivityKey(runnerId, instanceId);
    const existing = this.strataActivity.get(key) ?? {
      activeTurns: 0,
      lastActivityAt: Date.now(),
    };
    this.strataActivity.set(key, {
      activeTurns: Math.max(0, existing.activeTurns + deltaActiveTurns),
      lastActivityAt: Date.now(),
    });
  }

  async controlStrata(params: {
    runnerId: string;
    action: StrataControlAction;
    preset?: string;
    model?: string;
    instanceId?: string;
    reason?: StrataControlReason;
    force?: boolean;
    timeoutMs?: number;
  }): Promise<StrataControlRpcResult> {
    const runner = this.runners.get(params.runnerId);
    if (!runner || runner.socket.readyState !== WS_OPEN) {
      throw new RunnerUnavailableError(`Runner "${params.runnerId}" is not connected`);
    }

    const requestId = randomUUID();
    const timeoutMs =
      params.timeoutMs ??
      (params.action === 'bootstrap' || params.action === 'update'
        ? 300_000
        : params.action === 'start' || params.action === 'restart' || params.action === 'switch_model'
          ? 180_000
          : 45_000);

    const result = await new Promise<RunnerStrataControlResultMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingStrataControls.delete(requestId);
        reject(new RunnerRpcTimeoutError(`Strata ${params.action} timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pendingStrataControls.set(requestId, {
        runnerId: runner.info.runnerId,
        resolve,
        reject,
        timer,
      });

      try {
        this.sendToRunner(runner, {
          type: 'strata_control',
          requestId,
          action: params.action,
          ...(params.preset !== undefined ? { preset: params.preset } : {}),
          ...(params.model !== undefined ? { model: params.model } : {}),
          ...(params.instanceId !== undefined ? { instanceId: params.instanceId } : {}),
          ...(params.reason !== undefined ? { reason: params.reason } : {}),
          ...(params.force !== undefined ? { force: params.force } : {}),
        });
      } catch (err) {
        clearTimeout(timer);
        this.pendingStrataControls.delete(requestId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });

    const updatedRunner = this.runners.get(params.runnerId) ?? runner;
    return {
      ok: result.ok,
      runner: {
        ...updatedRunner.info,
        activeTurnIds: Array.from(updatedRunner.activeTurns),
      },
      strata: result.strata,
      error: result.error ?? null,
      durationMs: result.durationMs,
    };
  }

  async updateStrataConfig(params: {
    runnerId: string;
    autoStartEnabled?: boolean;
    idleStopMinutes?: number;
    preset?: string;
    model?: string | null;
    contextTokens?: number | null;
    dataDir?: string | null;
    switchOnRequest?: boolean;
    instanceId?: string;
    timeoutMs?: number;
  }): Promise<StrataControlRpcResult> {
    const runner = this.runners.get(params.runnerId);
    if (!runner || runner.socket.readyState !== WS_OPEN) {
      throw new RunnerUnavailableError(`Runner "${params.runnerId}" is not connected`);
    }

    const requestId = randomUUID();
    const timeoutMs = params.timeoutMs ?? this.defaultRpcTimeoutMs;

    const result = await new Promise<RunnerStrataControlResultMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingStrataControls.delete(requestId);
        reject(new RunnerRpcTimeoutError(`Strata config update timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pendingStrataControls.set(requestId, {
        runnerId: runner.info.runnerId,
        resolve,
        reject,
        timer,
      });

      try {
        this.sendToRunner(runner, {
          type: 'strata_config_update',
          requestId,
          ...(params.autoStartEnabled !== undefined
            ? { autoStartEnabled: params.autoStartEnabled }
            : {}),
          ...(params.idleStopMinutes !== undefined
            ? { idleStopMinutes: params.idleStopMinutes }
            : {}),
          ...(params.preset !== undefined ? { preset: params.preset } : {}),
          ...(params.model !== undefined ? { model: params.model } : {}),
          ...(params.contextTokens !== undefined ? { contextTokens: params.contextTokens } : {}),
          ...(params.dataDir !== undefined ? { dataDir: params.dataDir } : {}),
          ...(params.switchOnRequest !== undefined
            ? { switchOnRequest: params.switchOnRequest }
            : {}),
          ...(params.instanceId !== undefined ? { instanceId: params.instanceId } : {}),
        });
      } catch (err) {
        clearTimeout(timer);
        this.pendingStrataControls.delete(requestId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });

    const updatedRunner = this.runners.get(params.runnerId) ?? runner;
    return {
      ok: result.ok,
      runner: {
        ...updatedRunner.info,
        activeTurnIds: Array.from(updatedRunner.activeTurns),
      },
      strata: result.strata,
      error: result.error ?? null,
      durationMs: result.durationMs,
    };
  }

  async requestStrataCatalog(params: {
    runnerId: string;
    instanceId?: string;
    timeoutMs?: number;
  }): Promise<RunnerStrataCatalogResultMessage> {
    const runner = this.runners.get(params.runnerId);
    if (!runner || runner.socket.readyState !== WS_OPEN) {
      throw new RunnerUnavailableError(`Runner "${params.runnerId}" is not connected`);
    }
    const requestId = randomUUID();
    const timeoutMs = params.timeoutMs ?? 20_000;
    return new Promise<RunnerStrataCatalogResultMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingStrataCatalogs.delete(requestId);
        reject(new RunnerRpcTimeoutError(`Strata catalog request timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pendingStrataCatalogs.set(requestId, {
        runnerId: runner.info.runnerId,
        resolve,
        reject,
        timer,
      });
      try {
        this.sendToRunner(runner, {
          type: 'strata_catalog_request',
          requestId,
          ...(params.instanceId !== undefined ? { instanceId: params.instanceId } : {}),
        });
      } catch (err) {
        clearTimeout(timer);
        this.pendingStrataCatalogs.delete(requestId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async requestStrataLogs(params: {
    runnerId: string;
    instanceId?: string;
    maxLines?: number;
    timeoutMs?: number;
  }): Promise<RunnerStrataLogsResultMessage> {
    const runner = this.runners.get(params.runnerId);
    if (!runner || runner.socket.readyState !== WS_OPEN) {
      throw new RunnerUnavailableError(`Runner "${params.runnerId}" is not connected`);
    }
    const requestId = randomUUID();
    const timeoutMs = params.timeoutMs ?? 15_000;
    return new Promise<RunnerStrataLogsResultMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingStrataLogs.delete(requestId);
        reject(new RunnerRpcTimeoutError(`Strata logs request timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pendingStrataLogs.set(requestId, {
        runnerId: runner.info.runnerId,
        resolve,
        reject,
        timer,
      });
      try {
        this.sendToRunner(runner, {
          type: 'strata_logs_request',
          requestId,
          ...(params.instanceId !== undefined ? { instanceId: params.instanceId } : {}),
          ...(params.maxLines !== undefined ? { maxLines: params.maxLines } : {}),
        });
      } catch (err) {
        clearTimeout(timer);
        this.pendingStrataLogs.delete(requestId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async installStrataModel(params: {
    runnerId: string;
    instanceId?: string;
    family: string;
    model: string;
    contextTokens?: number;
    vision?: 'yes' | 'no' | 'gpu' | 'cpu';
    kv?: string;
    dataDir?: string;
    gpu?: number;
    gpus?: string;
    timeoutMs?: number;
  }): Promise<RunnerStrataJobActionResultMessage> {
    const runner = this.runners.get(params.runnerId);
    if (!runner || runner.socket.readyState !== WS_OPEN) {
      throw new RunnerUnavailableError(`Runner "${params.runnerId}" is not connected`);
    }
    const requestId = randomUUID();
    const timeoutMs = params.timeoutMs ?? 30_000;
    return new Promise<RunnerStrataJobActionResultMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingStrataJobActions.delete(requestId);
        reject(new RunnerRpcTimeoutError(`Strata install request timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pendingStrataJobActions.set(requestId, {
        runnerId: runner.info.runnerId,
        resolve,
        reject,
        timer,
      });
      try {
        this.sendToRunner(runner, {
          type: 'strata_install_model',
          requestId,
          family: params.family,
          model: params.model,
          ...(params.instanceId !== undefined ? { instanceId: params.instanceId } : {}),
          ...(params.contextTokens !== undefined ? { contextTokens: params.contextTokens } : {}),
          ...(params.vision !== undefined ? { vision: params.vision } : {}),
          ...(params.kv !== undefined ? { kv: params.kv } : {}),
          ...(params.dataDir !== undefined ? { dataDir: params.dataDir } : {}),
          ...(params.gpu !== undefined ? { gpu: params.gpu } : {}),
          ...(params.gpus !== undefined ? { gpus: params.gpus } : {}),
        });
      } catch (err) {
        clearTimeout(timer);
        this.pendingStrataJobActions.delete(requestId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async removeStrataModel(params: {
    runnerId: string;
    instanceId?: string;
    model: string;
    deleteFiles?: boolean;
    timeoutMs?: number;
  }): Promise<RunnerStrataJobActionResultMessage> {
    const runner = this.runners.get(params.runnerId);
    if (!runner || runner.socket.readyState !== WS_OPEN) {
      throw new RunnerUnavailableError(`Runner "${params.runnerId}" is not connected`);
    }
    const requestId = randomUUID();
    const timeoutMs = params.timeoutMs ?? 60_000;
    return new Promise<RunnerStrataJobActionResultMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingStrataJobActions.delete(requestId);
        reject(new RunnerRpcTimeoutError(`Strata remove model timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pendingStrataJobActions.set(requestId, {
        runnerId: runner.info.runnerId,
        resolve,
        reject,
        timer,
      });
      try {
        this.sendToRunner(runner, {
          type: 'strata_remove_model',
          requestId,
          model: params.model,
          ...(params.instanceId !== undefined ? { instanceId: params.instanceId } : {}),
          ...(params.deleteFiles !== undefined ? { deleteFiles: params.deleteFiles } : {}),
        });
      } catch (err) {
        clearTimeout(timer);
        this.pendingStrataJobActions.delete(requestId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async cancelStrataJob(params: {
    runnerId: string;
    instanceId?: string;
    jobId?: string;
    timeoutMs?: number;
  }): Promise<RunnerStrataJobActionResultMessage> {
    const runner = this.runners.get(params.runnerId);
    if (!runner || runner.socket.readyState !== WS_OPEN) {
      throw new RunnerUnavailableError(`Runner "${params.runnerId}" is not connected`);
    }
    const requestId = randomUUID();
    const timeoutMs = params.timeoutMs ?? 20_000;
    return new Promise<RunnerStrataJobActionResultMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingStrataJobActions.delete(requestId);
        reject(new RunnerRpcTimeoutError(`Strata cancel job timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pendingStrataJobActions.set(requestId, {
        runnerId: runner.info.runnerId,
        resolve,
        reject,
        timer,
      });
      try {
        this.sendToRunner(runner, {
          type: 'strata_cancel_job',
          requestId,
          ...(params.instanceId !== undefined ? { instanceId: params.instanceId } : {}),
          ...(params.jobId !== undefined ? { jobId: params.jobId } : {}),
        });
      } catch (err) {
        clearTimeout(timer);
        this.pendingStrataJobActions.delete(requestId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async clearRunnerMemory(params: {
    runnerId: string;
    mode?: ClearMemoryMode;
    unloadStrata?: boolean;
    timeoutMs?: number;
  }): Promise<{ result: ClearMemoryResult; runner: RunnerConnectionInfo }> {
    const runner = this.runners.get(params.runnerId);
    if (!runner || runner.socket.readyState !== WS_OPEN) {
      throw new RunnerUnavailableError(`Runner "${params.runnerId}" is not connected`);
    }
    const requestId = randomUUID();
    const timeoutMs = params.timeoutMs ?? 60_000;
    const msg = await new Promise<RunnerClearMemoryResultMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingClearMemory.delete(requestId);
        reject(new RunnerRpcTimeoutError(`Clear memory timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pendingClearMemory.set(requestId, {
        runnerId: runner.info.runnerId,
        resolve,
        reject,
        timer,
      });
      try {
        this.sendToRunner(runner, {
          type: 'clear_memory',
          requestId,
          mode: params.mode ?? 'aggressive',
          // Clear RAM must never unload/stop Strata by default.
          unloadStrata: params.unloadStrata ?? false,
        });
      } catch (err) {
        clearTimeout(timer);
        this.pendingClearMemory.delete(requestId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
    return {
      result: msg.result,
      runner: { ...runner.info, activeTurnIds: Array.from(runner.activeTurns) },
    };
  }

  async prepareStrataModelExport(params: {
    runnerId: string;
    instanceId?: string;
    model: string;
    timeoutMs?: number;
  }): Promise<RunnerStrataModelExportPreparedMessage> {
    const runner = this.runners.get(params.runnerId);
    if (!runner || runner.socket.readyState !== WS_OPEN) {
      throw new RunnerUnavailableError(`Runner "${params.runnerId}" is not connected`);
    }
    const requestId = randomUUID();
    const timeoutMs = params.timeoutMs ?? 30_000;
    return new Promise<RunnerStrataModelExportPreparedMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingStrataModelExports.delete(requestId);
        reject(new RunnerRpcTimeoutError(`Strata prepare model export timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pendingStrataModelExports.set(requestId, {
        runnerId: runner.info.runnerId,
        resolve,
        reject,
        timer,
      });
      try {
        this.sendToRunner(runner, {
          type: 'strata_prepare_model_export',
          requestId,
          model: params.model,
          ...(params.instanceId !== undefined ? { instanceId: params.instanceId } : {}),
        });
      } catch (err) {
        clearTimeout(timer);
        this.pendingStrataModelExports.delete(requestId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  closeStrataModelExport(params: {
    runnerId: string;
    instanceId?: string;
    exportId: string;
  }): void {
    const runner = this.runners.get(params.runnerId);
    if (!runner || runner.socket.readyState !== WS_OPEN) return;
    try {
      this.sendToRunner(runner, {
        type: 'strata_close_model_export',
        exportId: params.exportId,
        ...(params.instanceId !== undefined ? { instanceId: params.instanceId } : {}),
      });
    } catch {
      // best-effort
    }
  }

  async pullStrataModel(params: {
    runnerId: string;
    instanceId?: string;
    sourceRunnerId: string;
    sourceInstanceId?: string;
    model: string;
    targetDataDir?: string;
    timeoutMs?: number;
  }): Promise<RunnerStrataJobActionResultMessage> {
    if (params.runnerId === params.sourceRunnerId) {
      throw new Error('Source and target runners must be different');
    }
    const sourceRunner = this.runners.get(params.sourceRunnerId);
    if (!sourceRunner || sourceRunner.socket.readyState !== WS_OPEN) {
      throw new RunnerUnavailableError(`Source runner "${params.sourceRunnerId}" is not connected`);
    }
    const targetRunner = this.runners.get(params.runnerId);
    if (!targetRunner || targetRunner.socket.readyState !== WS_OPEN) {
      throw new RunnerUnavailableError(`Runner "${params.runnerId}" is not connected`);
    }

    const prepared = await this.prepareStrataModelExport({
      runnerId: params.sourceRunnerId,
      instanceId: params.sourceInstanceId,
      model: params.model,
    });
    if (!prepared.ok || !prepared.exportId || !prepared.port || !prepared.token || !prepared.sourceDataDir) {
      throw new Error(prepared.error ?? `Source runner failed to prepare export for "${params.model}"`);
    }

    const sourceUrls = prepared.lanAddresses
      .filter((addr) => addr.trim().length > 0)
      .map((addr) => `http://${addr.trim()}:${prepared.port}`);
    if (sourceUrls.length === 0) {
      this.closeStrataModelExport({
        runnerId: params.sourceRunnerId,
        instanceId: params.sourceInstanceId,
        exportId: prepared.exportId,
      });
      throw new Error(`Source runner "${params.sourceRunnerId}" has no advertised LAN addresses`);
    }

    const requestId = randomUUID();
    const timeoutMs = params.timeoutMs ?? 30_000;
    try {
      const res = await new Promise<RunnerStrataJobActionResultMessage>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pendingStrataJobActions.delete(requestId);
          reject(new RunnerRpcTimeoutError(`Strata pull model timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        this.pendingStrataJobActions.set(requestId, {
          runnerId: targetRunner.info.runnerId,
          resolve,
          reject,
          timer,
        });
        try {
          this.sendToRunner(targetRunner, {
            type: 'strata_pull_model',
            requestId,
            model: params.model,
            sourceRunnerId: params.sourceRunnerId,
            sourceHostname: sourceRunner.info.hostname || params.sourceRunnerId,
            sourceUrls,
            token: prepared.token!,
            sourceDataDir: prepared.sourceDataDir!,
            totalBytes: prepared.totalBytes,
            files: prepared.files,
            ...(params.instanceId !== undefined ? { instanceId: params.instanceId } : {}),
            ...(params.targetDataDir !== undefined ? { targetDataDir: params.targetDataDir } : {}),
          });
        } catch (err) {
          clearTimeout(timer);
          this.pendingStrataJobActions.delete(requestId);
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });

      if (res.ok && res.job?.state === 'running') {
        this.activePullExports.set(res.job.jobId, {
          sourceRunnerId: params.sourceRunnerId,
          sourceInstanceId: params.sourceInstanceId ?? 'default',
          exportId: prepared.exportId,
        });
      } else {
        this.closeStrataModelExport({
          runnerId: params.sourceRunnerId,
          instanceId: params.sourceInstanceId,
          exportId: prepared.exportId,
        });
      }
      return res;
    } catch (err) {
      this.closeStrataModelExport({
        runnerId: params.sourceRunnerId,
        instanceId: params.sourceInstanceId,
        exportId: prepared.exportId,
      });
      throw err;
    }
  }

  async checkIdleStrataStops(nowMs: number = Date.now()): Promise<string[]> {
    const stoppedRunners: string[] = [];
    for (const [runnerId, runner] of this.runners.entries()) {
      if (runner.socket.readyState !== WS_OPEN) continue;
      const instances = normalizeRunnerStrataInstances(
        runner.info.strataInstances,
        runner.info.strata,
      );
      for (const strata of instances) {
        if (
          !strata.installed ||
          strata.state !== 'running' ||
          strata.idleStopMinutes <= 0
        ) {
          continue;
        }
        const inFlightKey = `${runnerId}\u0000${strata.instanceId}`;
        if (this.strataIdleStopInFlight.has(inFlightKey)) {
          continue;
        }
        const activity = this.strataActivity.get(
          this.strataActivityKey(runnerId, strata.instanceId),
        );
        const activeTurns = activity?.activeTurns ?? 0;
        const lastActivityAt = activity?.lastActivityAt ?? nowMs;
        if (activeTurns > 0) {
          continue;
        }
        if (nowMs - lastActivityAt < strata.idleStopMinutes * 60_000) {
          continue;
        }

        this.strataIdleStopInFlight.add(inFlightKey);
        try {
          this.logger?.info(
            {
              event: 'strata_idle_auto_unload',
              runnerId,
              instanceId: strata.instanceId,
              idleStopMinutes: strata.idleStopMinutes,
            },
            'strata_idle_auto_unload',
          );
          const res = await this.controlStrata({
            runnerId,
            action: 'unload',
            instanceId: strata.instanceId,
            reason: 'idle_timeout',
          });
          if (res.ok) {
            stoppedRunners.push(runnerId);
          }
        } catch {
          // Best-effort idle unload
        } finally {
          this.strataIdleStopInFlight.delete(inFlightKey);
        }
      }
    }
    return stoppedRunners;
  }

  /**
   * Flattened fleet view of installed or GPU-eligible PolyStrata instances reported by connected runners.
   */
  listStrataInstances(): Array<RunnerStrataInstanceStatus & { runnerId: string; hostname: string }> {
    const out: Array<RunnerStrataInstanceStatus & { runnerId: string; hostname: string }> = [];
    for (const runner of this.runners.values()) {
      if (runner.socket.readyState !== WS_OPEN) continue;
      for (const instance of normalizeRunnerStrataInstances(
        runner.info.strataInstances,
        runner.info.strata,
      )) {
        if (!instance.installed && !runner.info.gpuInference && !instance.gpuEligible) continue;
        out.push({ ...instance, runnerId: runner.info.runnerId, hostname: runner.info.hostname });
      }
    }
    return out;
  }

  /**
   * Multiplexes one HTTP request to a loopback-only Strata instance over the
   * runner WebSocket. Response head/chunks/end are delivered via callbacks;
   * call the returned `abort()` to cancel an in-flight tunnel.
   */
  strataHttpRequest(params: {
    runnerId: string;
    instanceId: string;
    method: string;
    path: string;
    headers?: Record<string, string>;
    bodyBase64?: string;
    timeoutMs?: number;
    onHead: (status: number, headers: Record<string, string>) => void;
    onChunk: (chunk: Buffer) => void;
    onEnd: (result: {
      durationMs: number;
      record?: StrataRequestRecord | null;
      error?: string | null;
    }) => void;
  }): { abort: () => void } {
    const runner = this.runners.get(params.runnerId);
    if (!runner || runner.socket.readyState !== WS_OPEN) {
      throw new RunnerUnavailableError(`Runner "${params.runnerId}" is not connected`);
    }

    const requestId = randomUUID();
    const timeoutMs = params.timeoutMs ?? 10 * 60_000;

    type StrataTunnel = {
      runnerId: string;
      instanceId: string;
      onHead: (status: number, headers: Record<string, string>) => void;
      onChunk: (chunk: Buffer) => void;
      onEnd: (result: {
        durationMs: number;
        record?: StrataRequestRecord | null;
        error?: string | null;
      }) => void;
      timeout?: NodeJS.Timeout;
      settled: boolean;
    };
    const tunnel: StrataTunnel = {
      runnerId: params.runnerId,
      instanceId: params.instanceId,
      onHead: params.onHead,
      onChunk: params.onChunk,
      onEnd: params.onEnd,
      settled: false,
    };

    const timer = setTimeout(() => {
      this.abortStrataHttpRequest(requestId, 'Strata proxy request timed out');
    }, timeoutMs);
    tunnel.timeout = timer;
    this.strataHttpTunnels.set(requestId, tunnel);

    try {
      this.sendToRunner(runner, {
        type: 'strata_http_request',
        requestId,
        instanceId: params.instanceId,
        method: params.method,
        path: params.path,
        headers: params.headers ?? {},
        ...(params.bodyBase64 !== undefined ? { bodyBase64: params.bodyBase64 } : {}),
        timeoutMs,
      });
    } catch (err) {
      clearTimeout(timer);
      tunnel.settled = true;
      this.strataHttpTunnels.delete(requestId);
      params.onEnd({
        durationMs: 0,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    return {
      abort: (reason?: string) => {
        this.abortStrataHttpRequest(requestId, reason ?? 'Aborted');
      },
    };
  }

  /** Aborts an in-flight Strata HTTP tunnel (also notifies the runner). */
  abortStrataHttpRequest(requestId: string, error: string = 'Aborted'): void {
    const tunnel = this.strataHttpTunnels.get(requestId);
    if (!tunnel || tunnel.settled) return;
    tunnel.settled = true;
    if (tunnel.timeout) clearTimeout(tunnel.timeout);
    this.strataHttpTunnels.delete(requestId);
    const runner = this.runners.get(tunnel.runnerId);
    if (runner && runner.socket.readyState === WS_OPEN) {
      try {
        this.sendToRunner(runner, { type: 'strata_http_abort', requestId });
      } catch {
        // best-effort
      }
    }
    try {
      tunnel.onEnd({ durationMs: 0, error });
    } catch {
      // isolate listener errors
    }
  }

  /**
   * Ref-counted Strata telemetry subscriptions: high-frequency sampling only
   * runs while at least one UI viewer is subscribed for `(runnerId, instanceId)`.
   */
  setStrataTelemetryViewers(
    runnerId: string,
    instanceId: string,
    viewerCount: number,
    intervalMs?: number,
  ): void {
    const key = this.strataActivityKey(runnerId, instanceId);
    const prev = this.strataTelemetryViewers.get(key) ?? 0;
    const next = Math.max(0, viewerCount);
    if (next === 0 && prev === 0) return;
    this.strataTelemetryViewers.set(key, next);

    const runner = this.runners.get(runnerId);
    if (!runner || runner.socket.readyState !== WS_OPEN) return;
    if ((prev === 0 && next > 0) || (prev > 0 && next === 0)) {
      try {
        this.sendToRunner(runner, {
          type: 'strata_telemetry_subscribe',
          requestId: randomUUID(),
          instanceId,
          enabled: next > 0,
          ...(intervalMs !== undefined ? { intervalMs } : {}),
        });
      } catch {
        // best-effort
      }
    }
  }

  private sendInstallCompanionToRunner(
    runner: ConnectedRunner,
    params: {
      companionId: string;
      name: string;
      binary: string;
      installCommand?: string | null;
      installCommandWindows?: string | null;
      requiredRunnerLabels?: string[];
      stateDirs?: string[];
      timeoutMs?: number;
    },
  ): Promise<RunnerInstallCompanionResultMessage> {
    const requestId = randomUUID();
    const timeoutMs = params.timeoutMs ?? 120_000;

    return new Promise<RunnerInstallCompanionResultMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingInstallCompanion.delete(requestId);
        reject(new RunnerRpcTimeoutError(`Companion install timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pendingInstallCompanion.set(requestId, {
        runnerId: runner.info.runnerId,
        resolve,
        reject,
        timer,
      });

      try {
        this.sendToRunner(runner, {
          type: 'install_companion',
          requestId,
          companionId: params.companionId,
          name: params.name,
          binary: params.binary,
          ...(params.installCommand ? { installCommand: params.installCommand } : {}),
          ...(params.installCommandWindows
            ? { installCommandWindows: params.installCommandWindows }
            : {}),
          requiredRunnerLabels: params.requiredRunnerLabels ?? [],
          stateDirs: params.stateDirs ?? [],
        });
      } catch (err) {
        clearTimeout(timer);
        this.pendingInstallCompanion.delete(requestId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async installCompanion(params: {
    companionId: string;
    name: string;
    binary: string;
    installCommand?: string | null;
    installCommandWindows?: string | null;
    requiredRunnerLabels?: string[];
    stateDirs?: string[];
    runnerId?: string;
    timeoutMs?: number;
  }): Promise<{
    companionId: string;
    ok: boolean;
    skipped?: boolean;
    unreachable?: boolean;
    exitCode: number;
    output: string;
    error?: string | null;
  }> {
    if (!params.installCommand?.trim() && !params.installCommandWindows?.trim()) {
      throw new Error('installCompanion requires installCommand or installCommandWindows');
    }
    const runner = this.resolveRunner(params.runnerId);
    if (!runner) {
      throw new RunnerUnavailableError('No online runner available to install companion');
    }

    const result = await this.sendInstallCompanionToRunner(runner, params);
    return {
      companionId: result.companionId,
      ok: result.ok,
      ...(result.skipped !== undefined ? { skipped: result.skipped } : {}),
      ...(result.unreachable !== undefined ? { unreachable: result.unreachable } : {}),
      exitCode: result.exitCode,
      output: result.output,
      error: result.error ?? null,
    };
  }

  async installCompanionAcrossRunners(params: {
    companionId: string;
    name: string;
    binary: string;
    installCommand?: string | null;
    installCommandWindows?: string | null;
    requiredRunnerLabels?: string[];
    stateDirs?: string[];
    timeoutMs?: number;
  }): Promise<{
    companionId: string;
    ok: boolean;
    exitCode: number;
    output: string;
    error?: string | null;
    results: InstallCompanionRunnerResult[];
  }> {
    if (!params.installCommand?.trim() && !params.installCommandWindows?.trim()) {
      throw new Error('installCompanionAcrossRunners requires installCommand or installCommandWindows');
    }
    const eligibleRunners = Array.from(this.runners.values()).filter(
      (r) => r.socket.readyState === WS_OPEN && r.info.agentExecution !== false,
    );
    if (eligibleRunners.length === 0) {
      throw new RunnerUnavailableError('No online agent-capable runner available to install companion');
    }

    const requiredLabels = (params.requiredRunnerLabels ?? []).map((l) => l.trim()).filter(Boolean);
    const results = await Promise.all(
      eligibleRunners.map(async (runner): Promise<InstallCompanionRunnerResult> => {
        if (
          requiredLabels.length > 0 &&
          !runnerMatchesLabelsCaseInsensitive(runner.info.labels, requiredLabels)
        ) {
          return {
            runnerId: runner.info.runnerId,
            hostname: runner.info.hostname,
            platform: runner.info.platform,
            ok: false,
            skipped: true,
            unreachable: false,
            exitCode: 0,
            output: '',
            error: `Skipped: runner missing required labels (${requiredLabels.join(', ')})`,
          };
        }
        try {
          const res = await this.sendInstallCompanionToRunner(runner, params);
          return {
            runnerId: runner.info.runnerId,
            hostname: runner.info.hostname,
            platform: runner.info.platform,
            ok: res.ok,
            skipped: Boolean(res.skipped),
            unreachable: Boolean(res.unreachable),
            exitCode: res.exitCode,
            output: res.output,
            error: res.error ?? null,
          };
        } catch (err) {
          return {
            runnerId: runner.info.runnerId,
            hostname: runner.info.hostname,
            platform: runner.info.platform,
            ok: false,
            skipped: false,
            unreachable: false,
            exitCode: 1,
            output: '',
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }),
    );

    const nonSkipped = results.filter((r) => !r.skipped);
    const firstNonSkippedFailure = nonSkipped.find((r) => !r.ok);
    const ok = nonSkipped.length > 0 && !firstNonSkippedFailure;
    const output = results
      .map((r) => {
        const body = r.output.trim() || r.error?.trim() || '';
        return body ? `[${r.hostname}] ${body}` : '';
      })
      .filter(Boolean)
      .join('\n');
    const error =
      firstNonSkippedFailure?.error ??
      (nonSkipped.length === 0 ? results[0]?.error ?? 'No runners matched required labels' : null);

    return {
      companionId: params.companionId,
      ok,
      exitCode: firstNonSkippedFailure ? firstNonSkippedFailure.exitCode || 1 : 0,
      output,
      error,
      results,
    };
  }

  async triggerHarnessSync(params: {
    runnerId: string;
    mode?: HarnessSyncMode;
    harnesses?: HarnessType[];
    companionIds?: string[];
    force?: boolean;
    timeoutMs?: number;
  }): Promise<
    | {
        ok: true;
        payload: {
          ok: boolean;
          accepted: boolean;
          deferred: boolean;
          runner: RunnerConnectionInfo;
          status: RunnerHarnessSyncStatus | null;
          error: string | null;
        };
      }
    | { ok: false; statusCode: number; error: string; message: string }
  > {
    const runner = this.runners.get(params.runnerId);
    if (!runner || runner.socket.readyState !== WS_OPEN) {
      return {
        ok: false,
        statusCode: 404,
        error: 'not_found',
        message: `Runner "${params.runnerId}" is not connected`,
      };
    }

    const requestId = randomUUID();
    const timeoutMs = params.timeoutMs ?? 60_000;

    try {
      const result = await new Promise<RunnerSyncHarnessesResultMessage>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pendingHarnessSync.delete(requestId);
          reject(new RunnerRpcTimeoutError(`Harness sync timed out after ${timeoutMs}ms`));
        }, timeoutMs);

        this.pendingHarnessSync.set(requestId, {
          runnerId: runner.info.runnerId,
          resolve,
          reject,
          timer,
        });

        try {
          this.sendToRunner(runner, {
            type: 'sync_harnesses',
            requestId,
            mode: params.mode ?? 'update_all',
            ...(params.harnesses ? { harnesses: params.harnesses } : {}),
            ...(params.companionIds ? { companionIds: params.companionIds } : {}),
            force: params.force ?? true,
          });
        } catch (err) {
          clearTimeout(timer);
          this.pendingHarnessSync.delete(requestId);
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });

      const currentRunner = this.runners.get(params.runnerId) ?? runner;
      return {
        ok: true,
        payload: {
          ok: result.ok,
          accepted: result.accepted,
          deferred: result.deferred,
          runner: {
            ...currentRunner.info,
            activeTurnIds: Array.from(currentRunner.activeTurns),
          },
          status: result.status,
          error: result.error ?? null,
        },
      };
    } catch (err) {
      const currentRunner = this.runners.get(params.runnerId) ?? runner;
      return {
        ok: true,
        payload: {
          ok: false,
          accepted: false,
          deferred: false,
          runner: {
            ...currentRunner.info,
            activeTurnIds: Array.from(currentRunner.activeTurns),
          },
          status: currentRunner.info.harnessSyncStatus ?? null,
          error: err instanceof Error ? err.message : String(err),
        },
      };
    }
  }

  async triggerFleetHarnessSync(
    params: {
      mode?: HarnessSyncMode;
      harnesses?: HarnessType[];
      companionIds?: string[];
      force?: boolean;
      timeoutMs?: number;
    } = {},
  ): Promise<{
    ok: boolean;
    results: FleetHarnessSyncRunnerResult[];
  }> {
    const eligible = Array.from(this.runners.values()).filter(
      (r) => r.socket.readyState === WS_OPEN && r.info.agentExecution !== false,
    );
    const results = await Promise.all(
      eligible.map(async (runner): Promise<FleetHarnessSyncRunnerResult> => {
        const res = await this.triggerHarnessSync({
          runnerId: runner.info.runnerId,
          mode: params.mode,
          harnesses: params.harnesses,
          companionIds: params.companionIds,
          force: params.force,
          timeoutMs: params.timeoutMs,
        });
        if (!res.ok) {
          return {
            runnerId: runner.info.runnerId,
            hostname: runner.info.hostname,
            ok: false,
            accepted: false,
            deferred: false,
            status: runner.info.harnessSyncStatus ?? null,
            error: res.message,
          };
        }
        return {
          runnerId: runner.info.runnerId,
          hostname: runner.info.hostname,
          ok: res.payload.ok,
          accepted: res.payload.accepted,
          deferred: res.payload.deferred,
          status: res.payload.status,
          error: res.payload.error,
        };
      }),
    );

    return {
      ok: results.every((r) => r.ok),
      results,
    };
  }

  async discoverModels(params: {
    harness: HarnessType;
    cliProfile?: string;
    baseUrl?: string | null;
    apiKey?: string;
    modelsCommand?: string[];
    companionName?: string;
    companionLinked?: boolean;
    runnerId?: string;
    timeoutMs?: number;
  }): Promise<{
    harness: HarnessType;
    models: DiscoveredModel[];
    requiresAuth: boolean;
    detail?: string | null;
    error?: string | null;
  }> {
    const runner = params.runnerId
      ? this.resolveRunner(params.runnerId)
      : (this.selectLeastLoadedRunner({ harness: params.harness }) ??
        this.selectLeastLoadedRunner({}));
    if (!runner) {
      throw new RunnerUnavailableError('No online runner available for model discovery');
    }

    const requestId = randomUUID();
    const timeoutMs = params.timeoutMs ?? this.defaultRpcTimeoutMs;

    const result = await new Promise<RunnerDiscoverModelsResultMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingDiscoverModels.delete(requestId);
        reject(new RunnerRpcTimeoutError(`Model discovery timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pendingDiscoverModels.set(requestId, {
        runnerId: runner.info.runnerId,
        resolve,
        reject,
        timer,
      });

      try {
        this.sendToRunner(runner, {
          type: 'discover_models_request',
          requestId,
          harness: params.harness,
          ...(params.cliProfile ? { cliProfile: params.cliProfile } : {}),
          ...(params.baseUrl !== undefined ? { baseUrl: params.baseUrl } : {}),
          ...(params.apiKey ? { apiKey: params.apiKey } : {}),
          ...(params.modelsCommand && params.modelsCommand.length > 0
            ? { modelsCommand: params.modelsCommand }
            : {}),
          ...(params.companionName ? { companionName: params.companionName } : {}),
          ...(params.companionLinked !== undefined
            ? { companionLinked: params.companionLinked }
            : {}),
        });
      } catch (err) {
        clearTimeout(timer);
        this.pendingDiscoverModels.delete(requestId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });

    return {
      harness: result.harness,
      models: result.models,
      requiresAuth: result.requiresAuth,
      detail: result.detail ?? null,
      error: result.error ?? null,
    };
  }

  async requestProviderQuotas(params: {
    targets: ProviderQuotaProbeTarget[];
    runnerId?: string;
    timeoutMs?: number;
  }): Promise<{ snapshots: ProviderQuotaSnapshot[]; error?: string | null }> {
    if (params.targets.length === 0) {
      return { snapshots: [], error: null };
    }

    const runner = this.resolveRunner(params.runnerId);
    if (!runner) {
      throw new RunnerUnavailableError('No online runner available for provider quota probe');
    }

    const requestId = randomUUID();
    const timeoutMs = params.timeoutMs ?? this.defaultRpcTimeoutMs;

    const result = await new Promise<RunnerProviderQuotaResultMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingProviderQuotas.delete(requestId);
        reject(new RunnerRpcTimeoutError(`Provider quota request timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pendingProviderQuotas.set(requestId, {
        runnerId: runner.info.runnerId,
        resolve,
        reject,
        timer,
      });

      try {
        this.sendToRunner(runner, {
          type: 'provider_quota_request',
          requestId,
          targets: params.targets,
        });
      } catch (err) {
        clearTimeout(timer);
        this.pendingProviderQuotas.delete(requestId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });

    return {
      snapshots: result.snapshots,
      error: result.error ?? null,
    };
  }

  async listSkills(
    params: {
      runnerId?: string;
      timeoutMs?: number;
    } = {},
  ): Promise<{
    skills: SkillInfo[];
    error?: string | null;
  }> {
    const runner = this.resolveRunner(params.runnerId);
    if (!runner) {
      throw new RunnerUnavailableError('No online runner available for skill discovery');
    }

    const requestId = randomUUID();
    const timeoutMs = params.timeoutMs ?? this.defaultRpcTimeoutMs;

    const result = await new Promise<RunnerListSkillsResultMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingListSkills.delete(requestId);
        reject(new RunnerRpcTimeoutError(`List skills timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pendingListSkills.set(requestId, {
        runnerId: runner.info.runnerId,
        resolve,
        reject,
        timer,
      });

      try {
        this.sendToRunner(runner, {
          type: 'list_skills_request',
          requestId,
        });
      } catch (err) {
        clearTimeout(timer);
        this.pendingListSkills.delete(requestId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });

    return {
      skills: result.skills,
      error: result.error ?? null,
    };
  }

  /**
   * Runs an on-demand MCP connection probe on a connected runner using the
   * real resolved config (including decrypted secrets, which are never
   * returned to the browser). The runner performs MCP `initialize` +
   * `tools/list` within `timeoutMs` and replies with `test_mcp_server_result`.
   */
  async testMcpServer(
    params: {
      runnerId?: string;
      spec: TurnMcpServerSpec;
      timeoutMs?: number;
    },
    timeoutMs?: number,
  ): Promise<RunnerTestMcpServerResultMessage> {
    const runner = this.resolveRunner(params.runnerId);
    if (!runner) {
      throw new RunnerUnavailableError('No online runner available for MCP connection test');
    }

    const requestId = randomUUID();
    const rpcTimeoutMs = timeoutMs ?? params.timeoutMs ?? this.defaultRpcTimeoutMs;

    return new Promise<RunnerTestMcpServerResultMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingTestMcpServers.delete(requestId);
        reject(new RunnerRpcTimeoutError(`MCP connection test timed out after ${rpcTimeoutMs}ms`));
      }, rpcTimeoutMs);

      this.pendingTestMcpServers.set(requestId, {
        runnerId: runner.info.runnerId,
        resolve,
        reject,
        timer,
      });

      try {
        this.sendToRunner(runner, {
          type: 'test_mcp_server_request',
          requestId,
          spec: params.spec,
          timeoutMs: rpcTimeoutMs,
        });
      } catch (err) {
        clearTimeout(timer);
        this.pendingTestMcpServers.delete(requestId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async listRepoFiles(
    params: {
      runnerId?: string;
      repoSlug: string;
      cloneUrl: string;
      defaultBranch: string;
      githubPat?: string | null;
      path?: string;
      ref?: string;
      maxDepth?: number;
      maxEntries?: number;
    },
    timeoutMs = 30_000,
  ): Promise<RunnerRepoListFilesResultMessage> {
    const runner = this.resolveRunner(params.runnerId);
    if (!runner) {
      throw new RunnerUnavailableError('No online runner available to browse repository files');
    }
    const requestId = randomUUID();
    return new Promise<RunnerRepoListFilesResultMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRepoListFiles.delete(requestId);
        reject(new RunnerRpcTimeoutError(`repo_list_files timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pendingRepoListFiles.set(requestId, {
        runnerId: runner.info.runnerId,
        resolve,
        reject,
        timer,
      });
      try {
        this.sendToRunner(runner, {
          type: 'repo_list_files_request',
          requestId,
          repoSlug: params.repoSlug,
          cloneUrl: params.cloneUrl,
          defaultBranch: params.defaultBranch,
          githubPat: params.githubPat,
          path: params.path,
          ref: params.ref,
          maxDepth: params.maxDepth,
          maxEntries: params.maxEntries,
        });
      } catch (err) {
        clearTimeout(timer);
        this.pendingRepoListFiles.delete(requestId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async readRepoFile(
    params: {
      runnerId?: string;
      repoSlug: string;
      cloneUrl: string;
      defaultBranch: string;
      githubPat?: string | null;
      path: string;
      ref?: string;
      startLine?: number;
      endLine?: number;
      maxBytes?: number;
    },
    timeoutMs = 30_000,
  ): Promise<RunnerRepoReadFileResultMessage> {
    const runner = this.resolveRunner(params.runnerId);
    if (!runner) {
      throw new RunnerUnavailableError('No online runner available to read repository file');
    }
    const requestId = randomUUID();
    return new Promise<RunnerRepoReadFileResultMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRepoReadFiles.delete(requestId);
        reject(new RunnerRpcTimeoutError(`repo_read_file timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pendingRepoReadFiles.set(requestId, {
        runnerId: runner.info.runnerId,
        resolve,
        reject,
        timer,
      });
      try {
        this.sendToRunner(runner, {
          type: 'repo_read_file_request',
          requestId,
          repoSlug: params.repoSlug,
          cloneUrl: params.cloneUrl,
          defaultBranch: params.defaultBranch,
          githubPat: params.githubPat,
          path: params.path,
          ref: params.ref,
          startLine: params.startLine,
          endLine: params.endLine,
          maxBytes: params.maxBytes,
        });
      } catch (err) {
        clearTimeout(timer);
        this.pendingRepoReadFiles.delete(requestId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async prepareBranch(
    input: ServerPrepareBranchInput,
    timeoutMs: number = 120_000,
  ): Promise<RunnerBranchPreparedResultMessage> {
    // Control-plane-only routing hint: strip before spreading onto the wire frame.
    const { preferredRunner, ...wirePayload } = input;
    const selectOpts: SelectRunnerOptions = {
      requiredLabels: input.requiredLabels,
      minFreeDiskMb: this.getRequiredDiskForCheckout(true, input.useWorktrees),
      preferredRunner,
    };
    const { runner } = this.selectSessionPinnedRunner(input.sessionId, selectOpts);
    if (!runner) {
      throw this.buildSelectionUnavailableError(
        selectOpts,
        'No online runner available to prepare follow-up branch',
      );
    }

    const requestId = randomUUID();
    return new Promise<RunnerBranchPreparedResultMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingBranchPrepared.delete(requestId);
        reject(new RunnerRpcTimeoutError(`prepare_branch timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pendingBranchPrepared.set(requestId, {
        runnerId: runner.info.runnerId,
        resolve,
        reject,
        timer,
      });

      try {
        this.sendToRunner(runner, {
          ...wirePayload,
          type: 'prepare_branch',
          requestId,
        });
      } catch (err) {
        clearTimeout(timer);
        this.pendingBranchPrepared.delete(requestId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  hasPooledNpxRunner(): boolean {
    return this.selectPooledNpxRunner() !== null;
  }

  private selectPooledNpxRunner(): ConnectedRunner | null {
    const candidates = Array.from(this.runners.values())
      .filter(
        (r) =>
          r.socket.readyState === WS_OPEN &&
          r.info.role === 'pooled' &&
          r.info.npxAvailable === true,
      )
      .sort((a, b) => a.activeTurns.size - b.activeTurns.size);
    return candidates[0] ?? null;
  }

  async installNpxSkill(params: {
    args: string[];
    runnerId?: string;
    timeoutMs?: number;
  }): Promise<RunnerNpxSkillInstallResultMessage> {
    const runner = params.runnerId
      ? this.resolveRunner(params.runnerId)
      : this.selectPooledNpxRunner();
    if (!runner || runner.info.role !== 'pooled' || runner.info.npxAvailable !== true) {
      throw new RunnerUnavailableError(
        'No online pooled runner with npx available. npx skill installation requires a pooled runner with npx installed.',
        'no_runner',
      );
    }

    const requestId = randomUUID();
    const timeoutMs = params.timeoutMs ?? 135_000;

    return new Promise<RunnerNpxSkillInstallResultMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingNpxSkillInstalls.delete(requestId);
        reject(new RunnerRpcTimeoutError(`npx skill install timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pendingNpxSkillInstalls.set(requestId, {
        runnerId: runner.info.runnerId,
        resolve,
        reject,
        timer,
      });

      try {
        this.sendToRunner(runner, {
          type: 'npx_skill_install_request',
          requestId,
          args: params.args,
          timeoutMs: Math.min(timeoutMs, 120_000),
        });
      } catch (err) {
        clearTimeout(timer);
        this.pendingNpxSkillInstalls.delete(requestId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async harvestNpxSkills(params: {
    runnerId: string;
    stagingId: string;
    cleanup?: boolean;
    timeoutMs?: number;
  }): Promise<RunnerNpxSkillInstallResultMessage> {
    const runner = this.resolveRunner(params.runnerId);
    if (!runner) {
      throw new RunnerUnavailableError(
        `Runner "${params.runnerId}" is no longer online to harvest npx skills.`,
        'disconnected',
      );
    }

    const requestId = randomUUID();
    const timeoutMs = params.timeoutMs ?? 30_000;

    return new Promise<RunnerNpxSkillInstallResultMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingNpxSkillInstalls.delete(requestId);
        reject(new RunnerRpcTimeoutError(`npx skill harvest timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pendingNpxSkillInstalls.set(requestId, {
        runnerId: runner.info.runnerId,
        resolve,
        reject,
        timer,
      });

      try {
        this.sendToRunner(runner, {
          type: 'npx_skill_harvest_request',
          requestId,
          stagingId: params.stagingId,
          cleanup: params.cleanup ?? true,
        });
      } catch (err) {
        clearTimeout(timer);
        this.pendingNpxSkillInstalls.delete(requestId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  syncSkillAssets(params: {
    packages: SkillAssetSyncPackage[];
    removeSlugs?: string[];
    runnerId?: string;
  }): number {
    let sent = 0;
    const targets = params.runnerId
      ? (() => {
          const r = this.runners.get(params.runnerId);
          return r ? [r] : [];
        })()
      : Array.from(this.runners.values());
    for (const runner of targets) {
      if (runner.socket.readyState !== WS_OPEN) continue;
      try {
        this.sendToRunner(runner, {
          type: 'skills_sync_assets',
          packages: params.packages,
          ...(params.removeSlugs && params.removeSlugs.length > 0
            ? { removeSlugs: params.removeSlugs }
            : {}),
        });
        sent += 1;
      } catch {
        // Ignore transient write failures for individual runners
      }
    }
    return sent;
  }

  openTerminal(input: ServerTerminalOpenInput): string {
    const { runnerId: requestedRunnerId, ...terminalOpenPayload } = input;
    let runner: ConnectedRunner | null;
    if (input.target === 'npx_skill_install') {
      const candidate = requestedRunnerId
        ? this.resolveRunner(requestedRunnerId)
        : this.selectPooledNpxRunner();
      if (!candidate || candidate.info.role !== 'pooled' || candidate.info.npxAvailable !== true) {
        throw new RunnerUnavailableError(
          'No online pooled runner with npx available. Interactive npx skill installation requires a pooled runner with npx installed.',
          'no_runner',
        );
      }
      runner = candidate;
    } else {
      runner = requestedRunnerId
        ? this.resolveRunner(requestedRunnerId)
        : input.cliLoginHarness
          ? (this.resolveRunner(undefined, input.cliLoginHarness) ?? this.resolveRunner())
          : this.resolveRunner();
    }
    if (!runner) {
      throw new RunnerUnavailableError('No online runner available to open terminal');
    }

    this.terminalRunnerMap.set(input.terminalId, runner.info.runnerId);
    this.sendToRunner(runner, {
      ...terminalOpenPayload,
      cols: terminalOpenPayload.cols ?? 120,
      rows: terminalOpenPayload.rows ?? 32,
      type: 'terminal_open',
      requestId: randomUUID(),
    });
    return runner.info.runnerId;
  }

  sendTerminalInput(params: {
    terminalId: string;
    sessionId?: string;
    data: string;
    cols?: number;
    rows?: number;
  }): boolean {
    const runnerId = this.terminalRunnerMap.get(params.terminalId);
    const runner = runnerId ? this.runners.get(runnerId) : null;
    if (!runner || runner.socket.readyState !== WS_OPEN) {
      return false;
    }

    this.sendToRunner(runner, {
      type: 'terminal_input',
      terminalId: params.terminalId,
      data: params.data,
      cols: params.cols,
      rows: params.rows,
    });
    return true;
  }

  closeTerminal(terminalId: string, signal?: string): boolean {
    const runnerId = this.terminalRunnerMap.get(terminalId);
    this.terminalRunnerMap.delete(terminalId);
    const runner = runnerId ? this.runners.get(runnerId) : null;
    if (!runner || runner.socket.readyState !== WS_OPEN) {
      return false;
    }

    this.sendToRunner(runner, {
      type: 'terminal_close',
      terminalId,
      signal,
    });
    return true;
  }

  subscribeTerminal(terminalId: string, listener: TerminalEventListener): () => void {
    let set = this.terminalListeners.get(terminalId);
    if (!set) {
      set = new Set();
      this.terminalListeners.set(terminalId, set);
    }
    set.add(listener);

    return () => {
      const current = this.terminalListeners.get(terminalId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        this.terminalListeners.delete(terminalId);
      }
    };
  }

  private emitTerminalEvent(terminalId: string, event: TerminalStreamEvent): void {
    const set = this.terminalListeners.get(terminalId);
    if (!set) return;
    for (const listener of set) {
      try {
        listener(event);
      } catch {
        // isolate terminal listener errors
      }
    }
  }

  private pingAndEvictStaleRunners(): void {
    for (const [runnerId, runner] of Array.from(this.runners.entries())) {
      const { socket } = runner;
      if (socket.readyState !== WS_OPEN) {
        this.handleRunnerDisconnect(runnerId, socket);
        continue;
      }

      if (runner.missedPongs >= this.maxMissedPongs) {
        this.logger?.warn(
          {
            event: 'runner_ping_timeout',
            runnerId,
            missedPongs: runner.missedPongs,
            maxMissedPongs: this.maxMissedPongs,
          },
          'runner_ping_timeout',
        );
        try {
          if (typeof (socket as { terminate?: () => void }).terminate === 'function') {
            (socket as { terminate: () => void }).terminate();
          } else {
            socket.close(1001, 'Ping timeout');
          }
        } catch {
          // ignore socket termination errors
        }
        this.handleRunnerDisconnect(runnerId, socket);
        continue;
      }

      if (typeof (socket as { ping?: () => void }).ping === 'function') {
        runner.missedPongs += 1;
        try {
          (socket as { ping: () => void }).ping();
        } catch {
          this.handleRunnerDisconnect(runnerId, socket);
        }
      }
    }
  }

  /**
   * Gracefully clears pending timers and closes active runner sockets on server shutdown.
   */
  closeAll(): void {
    const shutdownErr = new RunnerUnavailableError('Server shutting down');
    const clearPending = <T>(map: Map<string, PendingRpc<T>>) => {
      for (const pending of map.values()) {
        clearTimeout(pending.timer);
        pending.reject(shutdownErr);
      }
      map.clear();
    };

    for (const waiter of this.runnerSlotWaiters.splice(0)) {
      waiter.cleanup();
      waiter.reject(shutdownErr);
    }

    clearPending(this.pendingTurnResults);
    clearPending(this.pendingDiffResults);
    clearPending(this.pendingCommandResults);
    clearPending(this.pendingWorktreeGcResults);
    clearPending(this.pendingBenchmarkVerifyResults);
    clearPending(this.pendingBenchmarkCaptureResults);
    clearPending(this.pendingSecurityScans);
    clearPending(this.pendingAuthVaultCaptures);
    clearPending(this.pendingAuthVaultSyncs);
    clearPending(this.pendingCliAuthStatus);
    clearPending(this.pendingDiscoverModels);
    clearPending(this.pendingProviderQuotas);
    clearPending(this.pendingListSkills);
    clearPending(this.pendingTestMcpServers);
    clearPending(this.pendingRepoListFiles);
    clearPending(this.pendingRepoReadFiles);
    clearPending(this.pendingNpxSkillInstalls);
    clearPending(this.pendingBranchPrepared);
    clearPending(this.pendingInstallCompanion);
    clearPending(this.pendingStrataControls);
    clearPending(this.pendingClearMemory);
    clearPending(this.pendingHarnessSync);
    if (this.strataIdleTimer) {
      clearInterval(this.strataIdleTimer);
    }
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
    }

    for (const runner of this.runners.values()) {
      try {
        runner.socket.close(1001, 'Server shutting down');
      } catch {
        // ignore
      }
    }
    this.runners.clear();
    this.turnEventListeners.clear();
    this.turnRunnerMap.clear();
    this.cancelledTurnIds.clear();
    this.terminalRunnerMap.clear();
    this.terminalListeners.clear();
  }
}
