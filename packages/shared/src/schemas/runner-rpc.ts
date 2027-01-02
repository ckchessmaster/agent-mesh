import { z } from 'zod';
import {
  AuthVaultBundlePayloadSchema,
  AuthVaultScopeTypeSchema,
  CompanionFilesArraySchema,
  ContextBreakdownSchema,
  DEFAULT_POOLED_RUNNER_PRIORITY,
  HarnessTypeSchema,
  HarvestedSkillCandidateSchema,
  McpApprovalModeSchema,
  McpServerToolInfoSchema,
  McpToolPolicyEntrySchema,
  MCP_TOOL_POLICY_MAX_ENTRIES,
  ProviderHealthStateSchema,
  ProviderHttpTimeoutMsSchema,
  ProviderQuotaSnapshotSchema,
  RoutingTierSchema,
  RunnerLabelSchema,
  RunnerRoleSchema,
  SessionModeSchema,
  SessionPhaseSchema,
  ShipPolicySchema,
  SkillInfoSchema,
  ThinkingLevelSchema,
} from './domain.js';
import { RunnerTurnEventSchema } from './events.js';
import {
  BenchmarkCaptureConfigSchema,
  BenchmarkConsoleEntrySchema,
  RunnerBenchmarkScreenshotPayloadSchema,
} from './benchmark-capture.js';

// ---------------------------------------------------------------------------
// Supporting RPC Schemas
// ---------------------------------------------------------------------------

export const RunnerCapabilitySchema = z.object({
  harness: HarnessTypeSchema,
  available: z.boolean(),
  version: z.string().nullable().optional(),
  binaryPath: z.string().nullable().optional(),
  error: z.string().nullable().optional(),
});
export type RunnerCapability = z.infer<typeof RunnerCapabilitySchema>;

export const GitFileChangeSchema = z.object({
  path: z.string().min(1),
  oldPath: z.string().optional(),
  status: z.enum(['added', 'modified', 'deleted', 'renamed', 'untracked']),
  additions: z.number().int().nonnegative().default(0),
  deletions: z.number().int().nonnegative().default(0),
});
export type GitFileChange = z.infer<typeof GitFileChangeSchema>;

export const TurnUsageSummarySchema = z.object({
  inputTokens: z.number().int().nonnegative().default(0),
  outputTokens: z.number().int().nonnegative().default(0),
  cacheReadTokens: z.number().int().nonnegative().default(0),
  cacheWriteTokens: z.number().int().nonnegative().default(0),
  estimatedCostUsd: z.number().nonnegative().default(0),
  /**
   * Context-window fill for the turn's last model step (input + cache read + cache write).
   * Differs from `inputTokens` when a turn spans multiple tool-use steps, since
   * per-step usage reflects the true prompt size sent to the model.
   */
  contextTokens: z.number().int().nonnegative().optional(),
  /** Context-window limit for the turn's model, when the harness reports one. */
  contextWindowTokens: z.number().int().positive().optional(),
  /** Per-category token breakdown (native `/context` or estimated). */
  contextBreakdown: ContextBreakdownSchema.optional(),
});
export type TurnUsageSummary = z.infer<typeof TurnUsageSummarySchema>;

export const ProviderHealthProbeTargetSchema = z
  .object({
    accountId: z.string().min(1),
    name: z.string().min(1),
    harness: HarnessTypeSchema,
    baseUrl: z.string().url().nullable().optional(),
    apiKey: z.string().min(1).optional(),
    healthCheckCommand: z.array(z.string().min(1)).max(16).optional(),
  })
  .refine(
    (t) => Boolean(t.baseUrl) || Boolean(t.healthCheckCommand && t.healthCheckCommand.length > 0),
    { message: 'ProviderHealthProbeTarget requires either baseUrl or healthCheckCommand' },
  );
export type ProviderHealthProbeTarget = z.infer<typeof ProviderHealthProbeTargetSchema>;

export const ProviderHealthReportItemSchema = z.object({
  accountId: z.string().min(1).optional(),
  harness: HarnessTypeSchema,
  baseUrl: z.string().url().optional(),
  healthState: ProviderHealthStateSchema,
  detail: z.string().optional(),
  httpStatus: z.number().int().nullable().optional(),
  cooldownSeconds: z.number().int().nonnegative().optional(),
  remainingPct: z.number().min(0).max(100).optional(),
  checkedAt: z.string().datetime(),
});
export type ProviderHealthReportItem = z.infer<typeof ProviderHealthReportItemSchema>;

export const CliHarnessAuthStatusSchema = z.object({
  harness: HarnessTypeSchema,
  available: z.boolean(),
  authenticated: z.boolean(),
  authMethod: z.string().nullable().optional(),
  detail: z.string().nullable().optional(),
  cliProfile: z.string().nullable().optional(),
});
export type CliHarnessAuthStatus = z.infer<typeof CliHarnessAuthStatusSchema>;

export const CompanionAuthStatusSchema = z.object({
  id: z.string().min(1).optional(),
  source: z.enum(['db', 'helm']).optional(),
  configured: z.boolean(),
  name: z.string().min(1),
  binary: z.string().min(1).optional(),
  installConfigured: z.boolean().optional(),
  available: z.boolean(),
  authenticated: z.boolean().nullable(),
  detail: z.string().nullable().optional(),
});
export type CompanionAuthStatus = z.infer<typeof CompanionAuthStatusSchema>;

export const CompanionProbeSpecSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  binary: z.string().min(1),
  installCommand: z.string().min(1).nullable().optional(),
  installCommandWindows: z.string().min(1).nullable().optional(),
  requiredRunnerLabels: z.array(RunnerLabelSchema).default([]),
  loginCommand: z.array(z.string().min(1)).optional(),
  authCheckCommand: z.array(z.string().min(1)).optional(),
  modelsCommand: z.array(z.string().min(1)).optional(),
  healthCheckCommand: z.array(z.string().min(1)).optional(),
  stateDirs: z.array(z.string().min(1)).default([]),
});
export type CompanionProbeSpec = z.infer<typeof CompanionProbeSpecSchema>;

export const HarnessSyncItemStateSchema = z.enum([
  'idle',
  'installing',
  'updating',
  'deferred',
  'up_to_date',
  'unreachable',
  'skipped',
  'failed',
]);
export type HarnessSyncItemState = z.infer<typeof HarnessSyncItemStateSchema>;

export const HarnessSyncItemKindSchema = z.enum(['harness', 'companion']);
export type HarnessSyncItemKind = z.infer<typeof HarnessSyncItemKindSchema>;

export const HarnessSyncItemStatusSchema = z.object({
  kind: HarnessSyncItemKindSchema,
  id: z.string().min(1),
  name: z.string().min(1),
  state: HarnessSyncItemStateSchema,
  version: z.string().nullable().optional(),
  method: z.string().nullable().optional(),
  detail: z.string().nullable().optional(),
  lastCheckedAt: z.string().datetime().nullable().optional(),
  lastUpdatedAt: z.string().datetime().nullable().optional(),
  nextRetryAt: z.string().datetime().nullable().optional(),
});
export type HarnessSyncItemStatus = z.infer<typeof HarnessSyncItemStatusSchema>;

export const RunnerHarnessSyncStateSchema = z.enum([
  'idle',
  'running',
  'deferred',
  'disabled',
]);
export type RunnerHarnessSyncState = z.infer<typeof RunnerHarnessSyncStateSchema>;

export const RunnerHarnessSyncStatusSchema = z.object({
  state: RunnerHarnessSyncStateSchema,
  enabled: z.boolean(),
  reason: z.string().nullable().optional(),
  currentTarget: z.string().nullable().optional(),
  lastRunAt: z.string().datetime().nullable().optional(),
  lastCompletedAt: z.string().datetime().nullable().optional(),
  nextScheduledAt: z.string().datetime().nullable().optional(),
  items: z.array(HarnessSyncItemStatusSchema).default([]),
});
export type RunnerHarnessSyncStatus = z.infer<typeof RunnerHarnessSyncStatusSchema>;

export const DiscoveredModelSchema = z.object({
  id: z.string().min(1),
  displayName: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
  source: z.enum(['cli', 'api', 'alias']).default('cli'),
  contextWindowTokens: z.number().int().positive().nullable().optional(),
});
export type DiscoveredModel = z.infer<typeof DiscoveredModelSchema>;

export const ProviderQuotaProbeTargetSchema = z.object({
  providerId: z.string().min(1),
  harness: HarnessTypeSchema,
  modelId: z.string().min(1).nullable().optional(),
  cliProfile: z.string().min(1).nullable().optional(),
  baseUrl: z.string().url().nullable().optional(),
  commandPrefix: z.array(z.string().min(1)).optional(),
  quotaCommand: z.array(z.string().min(1)).optional(),
  quotaRegex: z.string().min(1).optional(),
  quotaLabel: z.string().min(1).optional(),
  quotaUnit: z.enum(['percent', 'requests', 'usd', 'credits', 'tokens']).optional(),
});
export type ProviderQuotaProbeTarget = z.infer<typeof ProviderQuotaProbeTargetSchema>;

export const ShipActionTypeSchema = z.enum([
  'push',
  'create_pr',
  'check_ci',
  'merge_pr',
  'create_release',
  'full_ship',
]);
export type ShipActionType = z.infer<typeof ShipActionTypeSchema>;

// ---------------------------------------------------------------------------
// Runner-Managed PolyStrata Lifecycle & Workload Schemas
// ---------------------------------------------------------------------------

export const RunnerWorkloadModeSchema = z.enum(['auto', 'gpu', 'projects', 'both']);
export type RunnerWorkloadMode = z.infer<typeof RunnerWorkloadModeSchema>;

export const RunnerGpuInfoSchema = z.object({
  vendor: z.enum(['nvidia', 'amd', 'intel', 'unknown']),
  name: z.string().min(1),
  vramMb: z.number().nonnegative().nullable(),
});
export type RunnerGpuInfo = z.infer<typeof RunnerGpuInfoSchema>;

export const RunnerStrataStateSchema = z.enum([
  'uninstalled',
  'bootstrapping',
  'installing_model',
  'unloaded',
  'switching_model',
  'stopped',
  'starting',
  'running',
  'stopping',
  'misconfigured',
  'error',
]);
export type RunnerStrataState = z.infer<typeof RunnerStrataStateSchema>;

export const RunnerStrataBindStatusSchema = z.enum([
  'lan',
  'loopback_only',
  'not_listening',
  'unknown',
]);
export type RunnerStrataBindStatus = z.infer<typeof RunnerStrataBindStatusSchema>;

export const StrataControlActionSchema = z.enum([
  'start',
  'stop',
  'restart',
  'unload',
  'status',
  'bootstrap',
  'update',
  'switch_model',
]);
export type StrataControlAction = z.infer<typeof StrataControlActionSchema>;

export const StrataControlReasonSchema = z.enum(['manual', 'auto_start', 'idle_timeout']);
export type StrataControlReason = z.infer<typeof StrataControlReasonSchema>;

export const StrataInstalledModelSchema = z.object({
  id: z.string().min(1),
  configName: z.string().min(1),
  family: z.string().nullable().optional(),
  size: z.string().nullable().optional(),
  contextTokens: z.number().int().positive().nullable().optional(),
  vision: z.boolean().default(false),
  ready: z.boolean().default(true),
  active: z.boolean().default(false),
  missingFiles: z.array(z.string()).default([]),
});
export type StrataInstalledModel = z.infer<typeof StrataInstalledModelSchema>;

export const StrataInstallJobKindSchema = z.enum([
  'bootstrap',
  'update',
  'install_model',
  'pull_model',
  'remove_model',
]);
export type StrataInstallJobKind = z.infer<typeof StrataInstallJobKindSchema>;

export const StrataInstallJobStateSchema = z.enum([
  'running',
  'completed',
  'failed',
  'cancelled',
]);
export type StrataInstallJobState = z.infer<typeof StrataInstallJobStateSchema>;

export const StrataInstallJobStatusSchema = z.object({
  jobId: z.string().min(1),
  kind: StrataInstallJobKindSchema,
  state: StrataInstallJobStateSchema,
  family: z.string().nullable().optional(),
  model: z.string().nullable().optional(),
  step: z.string().nullable().optional(),
  stepTitle: z.string().nullable().optional(),
  progressLabel: z.string().nullable().optional(),
  doneBytes: z.number().nonnegative().nullable().optional(),
  totalBytes: z.number().nonnegative().nullable().optional(),
  message: z.string().nullable().optional(),
  error: z.string().nullable().optional(),
  hint: z.string().nullable().optional(),
  startedAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type StrataInstallJobStatus = z.infer<typeof StrataInstallJobStatusSchema>;

export const StrataCatalogModelSchema = z.object({
  id: z.string().min(1),
  label: z.string().optional(),
  quant: z.string().nullable().optional(),
  downloadGb: z.number().nonnegative().nullable().optional(),
  ramGb: z.number().nonnegative().nullable().optional(),
  vision: z.boolean().default(false),
  installed: z.boolean().default(false),
});
export type StrataCatalogModel = z.infer<typeof StrataCatalogModelSchema>;

export const StrataCatalogFamilySchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().nullable().optional(),
  contexts: z.array(z.string()).default([]),
  defaultContext: z.string().nullable().optional(),
  vision: z.boolean().default(false),
  models: z.array(StrataCatalogModelSchema).default([]),
});
export type StrataCatalogFamily = z.infer<typeof StrataCatalogFamilySchema>;

export const StrataDiskFreeEntrySchema = z.object({
  path: z.string().min(1),
  freeMb: z.number().nonnegative(),
});
export type StrataDiskFreeEntry = z.infer<typeof StrataDiskFreeEntrySchema>;

export const StrataCatalogResponseSchema = z.object({
  ok: z.boolean(),
  families: z.array(StrataCatalogFamilySchema).default([]),
  defaultDataDir: z.string().nullable().optional(),
  diskFreeByPath: z.array(StrataDiskFreeEntrySchema).default([]),
  gpus: z.array(RunnerGpuInfoSchema).default([]),
  error: z.string().nullable().optional(),
});
export type StrataCatalogResponse = z.infer<typeof StrataCatalogResponseSchema>;

export const RunnerStrataStatusSchema = z.object({
  installed: z.boolean(),
  managed: z.boolean().default(true),
  gpuEligible: z.boolean().default(false),
  runtimeVersion: z.string().nullable().optional(),
  dataDir: z.string().nullable().optional(),
  state: RunnerStrataStateSchema,
  preset: z.string().nullable(),
  availablePresets: z.array(z.string()).default([]),
  expectedAccess: z.enum(['lan', 'local']),
  configuredAccess: z.enum(['lan', 'local']).nullable(),
  port: z.number().int().min(1).max(65535),
  lanAddresses: z.array(z.string()).default([]),
  endpoints: z.array(z.string()).default([]),
  bindStatus: RunnerStrataBindStatusSchema,
  bindOk: z.boolean(),
  listenAddresses: z.array(z.string()).default([]),
  healthOk: z.boolean(),
  modelsOk: z.boolean(),
  modelId: z.string().nullable(),
  availableModels: z.array(z.string()).default([]),
  installedModels: z.array(StrataInstalledModelSchema).default([]),
  configuredModel: z.string().nullable().optional(),
  contextTokens: z.number().int().positive().nullable(),
  expectedContextTokens: z.number().int().positive().nullable(),
  configuredContextTokens: z.number().int().positive().nullable().optional(),
  switchOnRequest: z.boolean().optional(),
  activeJob: StrataInstallJobStatusSchema.nullable().optional(),
  freeMemoryMb: z.number().nonnegative().nullable(),
  firewallRuleOk: z.boolean().nullable(),
  autoStartEnabled: z.boolean(),
  idleStopMinutes: z.number().int().min(0).max(1440),
  warnings: z.array(z.string()).default([]),
  lastError: z.string().nullable(),
  checkedAt: z.string().datetime(),
});
export type RunnerStrataStatus = z.infer<typeof RunnerStrataStatusSchema>;

/**
 * A single Strata instance (preset/port) hosted by a runner. Most machines
 * run exactly one instance (`instanceId: 'default'`), but the fleet manager
 * supports multiple presets/ports per machine.
 */
export const RunnerStrataInstanceStatusSchema = RunnerStrataStatusSchema.extend({
  instanceId: z.string().min(1).default('default'),
  displayName: z.string().min(1).optional(),
});
export type RunnerStrataInstanceStatus = z.infer<typeof RunnerStrataInstanceStatusSchema>;

/** One hardware/inference telemetry sample for a Strata instance. */
export const StrataTelemetrySampleSchema = z.object({
  instanceId: z.string().min(1),
  capturedAt: z.string().datetime(),
  state: RunnerStrataStateSchema.nullable().optional(),
  modelId: z.string().nullable().optional(),
  gpu: z
    .object({
      name: z.string().nullable().optional(),
      loadPct: z.number().min(0).max(100).nullable().optional(),
      vramUsedMb: z.number().nonnegative().nullable().optional(),
      vramTotalMb: z.number().nonnegative().nullable().optional(),
      tempC: z.number().nullable().optional(),
      powerW: z.number().nonnegative().nullable().optional(),
      powerLimitW: z.number().nonnegative().nullable().optional(),
      pcieRxMbPerSec: z.number().nonnegative().nullable().optional(),
      pcieTxMbPerSec: z.number().nonnegative().nullable().optional(),
    })
    .optional(),
  cpuLoadPct: z.number().min(0).max(100).nullable().optional(),
  memoryUsedMb: z.number().nonnegative().nullable().optional(),
  memoryTotalMb: z.number().nonnegative().nullable().optional(),
  diskReadMbPerSec: z.number().nonnegative().nullable().optional(),
  diskWriteMbPerSec: z.number().nonnegative().nullable().optional(),
  expertsCachedMb: z.number().nonnegative().nullable().optional(),
  contextTokens: z.number().int().nonnegative().nullable().optional(),
  contextWindowTokens: z.number().int().positive().nullable().optional(),
  decodeTokensPerSec: z.number().nonnegative().nullable().optional(),
  prefillTokensPerSec: z.number().nonnegative().nullable().optional(),
});
export type StrataTelemetrySample = z.infer<typeof StrataTelemetrySampleSchema>;

/** Proxy-measured record of one inference request tunneled through a runner. */
export const StrataRequestRecordSchema = z.object({
  requestId: z.string().min(1),
  instanceId: z.string().min(1),
  runnerId: z.string().min(1),
  method: z.string().min(1),
  path: z.string().min(1),
  model: z.string().nullable().optional(),
  startedAt: z.string().datetime(),
  finishedAt: z.string().datetime().nullable().optional(),
  durationMs: z.number().int().nonnegative(),
  httpStatus: z.number().int().nullable().optional(),
  promptTokens: z.number().int().nonnegative().nullable().optional(),
  cachedPromptTokens: z.number().int().nonnegative().nullable().optional(),
  outputTokens: z.number().int().nonnegative().nullable().optional(),
  prefillTokensPerSec: z.number().nonnegative().nullable().optional(),
  decodeTokensPerSec: z.number().nonnegative().nullable().optional(),
  error: z.string().nullable().optional(),
});
export type StrataRequestRecord = z.infer<typeof StrataRequestRecordSchema>;

/** Per-turn scoped Strata HTTP proxy target resolved by the control plane. */
export const StrataProxyTargetSchema = z.object({
  runnerId: z.string().min(1),
  instanceId: z.string().min(1),
  /** Short-lived HMAC proxy token presented as the bearer API key. */
  token: z.string().min(1),
});
export type StrataProxyTarget = z.infer<typeof StrataProxyTargetSchema>;

// ---------------------------------------------------------------------------
// Runner -> Server WebSocket RPC Messages
// ---------------------------------------------------------------------------

export const RunnerUpdateStateSchema = z.enum([
  'idle',
  'downloading',
  'verifying',
  'draining',
  'applying',
  'restarting',
  'failed',
]);
export type RunnerUpdateState = z.infer<typeof RunnerUpdateStateSchema>;

export const RunnerUpdateStatusSchema = z.object({
  state: RunnerUpdateStateSchema,
  targetVersion: z.string().min(1).optional(),
  message: z.string().optional(),
  progressPct: z.number().min(0).max(100).optional(),
  updatedAt: z.string().datetime(),
});
export type RunnerUpdateStatus = z.infer<typeof RunnerUpdateStatusSchema>;

export const RunnerLastUpdateResultSchema = z.object({
  status: z.enum(['failed', 'rolled_back']),
  targetVersion: z.string().min(1).optional(),
  message: z.string().min(1).max(1000),
  timestamp: z.string().datetime(),
});
export type RunnerLastUpdateResult = z.infer<typeof RunnerLastUpdateResultSchema>;

export const RunnerStartupStageSchema = z.enum([
  'initializing',
  'linking_state',
  'restoring_state',
  'waiting_tailscale',
  'starting_daemon',
  'probing_clis',
]);
export type RunnerStartupStage = z.infer<typeof RunnerStartupStageSchema>;

export const RunnerStartupStatusSchema = z.object({
  runnerId: z.string().min(1).max(128),
  stage: RunnerStartupStageSchema,
  detail: z.string().max(300).optional(),
  progressPct: z.number().min(0).max(100).optional(),
  hostname: z.string().max(255).optional(),
  version: z.string().max(64).optional(),
  startedAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type RunnerStartupStatus = z.infer<typeof RunnerStartupStatusSchema>;

export const RunnerStartupStatusInputSchema = z.object({
  runnerId: z.string().min(1).max(128),
  stage: RunnerStartupStageSchema,
  detail: z.string().max(300).optional(),
  progressPct: z.number().min(0).max(100).optional(),
  hostname: z.string().max(255).optional(),
  version: z.string().max(64).optional(),
  startedAt: z.string().datetime().optional(),
});
export type RunnerStartupStatusInput = z.infer<typeof RunnerStartupStatusInputSchema>;

export const RunnerReleaseAssetSchema = z.object({
  target: z.string().min(1),
  filename: z.string().min(1),
  downloadUrl: z.string().url(),
  sha256Url: z.string().url().optional(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/i).optional(),
});
export type RunnerReleaseAsset = z.infer<typeof RunnerReleaseAssetSchema>;

export const RunnerReleaseInfoSchema = z.object({
  tag: z.string().min(1),
  version: z.string().min(1),
  publishedAt: z.string().datetime().optional(),
  htmlUrl: z.string().url().optional(),
  assets: z.array(RunnerReleaseAssetSchema).default([]),
});
export type RunnerReleaseInfo = z.infer<typeof RunnerReleaseInfoSchema>;

export const RunnerLatestReleaseResponseSchema = z.object({
  release: RunnerReleaseInfoSchema.nullable(),
  checkedAt: z.string().datetime(),
  error: z.string().optional(),
});
export type RunnerLatestReleaseResponse = z.infer<typeof RunnerLatestReleaseResponseSchema>;

export const RunnerMaxConcurrentTurnsSchema = z.number().int().min(1).max(64);
export type RunnerMaxConcurrentTurns = z.infer<typeof RunnerMaxConcurrentTurnsSchema>;

export const RunnerHelloMessageSchema = z.object({
  type: z.literal('runner_hello'),
  runnerId: z.string().min(1),
  hostname: z.string().min(1),
  platform: z.string().min(1),
  arch: z.string().min(1).optional(),
  version: z.string().min(1),
  role: RunnerRoleSchema.default('pooled'),
  labels: z.array(RunnerLabelSchema).default([]),
  /** Scheduling priority reported by the runner (higher = preferred first). */
  priority: z.number().int().min(0).max(1000).optional(),
  /** When true the runner only accepts dispatches whose requiredLabels match (label-only mode). */
  dedicated: z.boolean().optional(),
  capabilities: z.array(RunnerCapabilitySchema),
  activeTurnIds: z.array(z.string().min(1)).default([]),
  selfUpdateSupported: z.boolean().optional(),
  /** Executable path reported by the runner process. */
  execPath: z.string().min(1).optional(),
  /** True when the runner is executing from a temporary staged update binary path. */
  stagedBinary: z.boolean().optional(),
  desktopLocked: z.boolean().optional(),
  strata: RunnerStrataStatusSchema.nullable().optional(),
  /** When false the runner is an inference-only (Strata-only) host and is never selected for agent turns. */
  agentExecution: z.boolean().optional(),
  /** True when this runner is enabled/eligible to host GPU inference (PolyStrata). */
  gpuInference: z.boolean().optional(),
  /** GPUs detected on this runner host. */
  gpus: z.array(RunnerGpuInfoSchema).optional(),
  /** Multi-instance Strata fleet statuses (defaults to the legacy single `strata` status). */
  strataInstances: z.array(RunnerStrataInstanceStatusSchema).optional(),
  /** True when the runner has headless Chromium + Playwright available for visual benchmark capture. */
  visualCaptureAvailable: z.boolean().optional(),
  /** True when the runner has `npx` available on PATH (used to gate npx skill installs). */
  npxAvailable: z.boolean().optional(),
  /** True when the runner has `trivy` available for deterministic security scans. */
  trivyAvailable: z.boolean().optional(),
  /** Detected Trivy CLI version on the runner, when available. */
  trivyVersion: z.string().nullable().optional(),
  /** True when bidirectional CLI auth vault sync is enabled on this runner (default true). */
  authSyncEnabled: z.boolean().optional(),
  /** Map of `${scopeType}:${scopeKey}:${cliProfile}` -> SHA-256 contentHash currently applied locally. */
  authBundleHashes: z.record(z.string(), z.string()).optional(),
  /** Map of `${scopeType}:${scopeKey}:${cliProfile}` -> applied bundle version currently on disk. */
  authBundleVersions: z.record(z.string(), z.number().int().nonnegative()).optional(),
  /** Map of `${scopeType}:${scopeKey}:${cliProfile}` -> last local apply/mirror error message. */
  authSyncErrors: z.record(z.string(), z.string()).optional(),
  /** Total physical system RAM in MiB. */
  totalMemoryMb: z.number().nonnegative().optional(),
  /** Maximum concurrent agent turns supported by this runner. */
  maxConcurrentTurns: RunnerMaxConcurrentTurnsSchema.optional(),
  harnessSyncStatus: RunnerHarnessSyncStatusSchema.nullable().optional(),
  lastUpdateResult: RunnerLastUpdateResultSchema.nullable().optional(),
  timestamp: z.string().datetime(),
});

export const RunnerInfoSchema = z.object({
  runnerId: z.string().min(1),
  hostname: z.string().min(1),
  platform: z.string().min(1),
  arch: z.string().min(1).optional(),
  version: z.string().min(1),
  role: RunnerRoleSchema,
  labels: z.array(RunnerLabelSchema).default([]),
  reportedLabels: z.array(RunnerLabelSchema).optional(),
  labelSource: z.enum(['runner', 'token']).optional(),
  /** Effective scheduling priority (token override > runner-reported > role default). */
  priority: z.number().int().min(0).max(1000).default(DEFAULT_POOLED_RUNNER_PRIORITY),
  /** Effective label-only mode (token override > runner-reported > false). */
  dedicated: z.boolean().default(false),
  reportedPriority: z.number().int().min(0).max(1000).optional(),
  reportedDedicated: z.boolean().optional(),
  prioritySource: z.enum(['runner', 'token']).optional(),
  dedicatedSource: z.enum(['runner', 'token']).optional(),
  authTokenId: z.string().min(1).nullable().optional(),
  capabilities: z.array(RunnerCapabilitySchema),
  activeTurnIds: z.array(z.string().min(1)).default([]),
  connectedAt: z.string().datetime(),
  lastHeartbeatAt: z.string().datetime(),
  cpuLoad: z.number().nonnegative().optional(),
  freeMemoryMb: z.number().nonnegative().optional(),
  totalMemoryMb: z.number().nonnegative().optional(),
  diskFreeMb: z.number().nonnegative().optional(),
  selfUpdateSupported: z.boolean().optional(),
  /** Executable path reported by the runner process. */
  execPath: z.string().min(1).optional(),
  /** True when the runner is executing from a temporary staged update binary path. */
  stagedBinary: z.boolean().optional(),
  updateStatus: RunnerUpdateStatusSchema.nullable().optional(),
  desktopLocked: z.boolean().optional(),
  strata: RunnerStrataStatusSchema.nullable().optional(),
  /** Effective agent-execution capability (token override > runner-reported > true). */
  agentExecution: z.boolean().default(true),
  reportedAgentExecution: z.boolean().optional(),
  agentExecutionSource: z.enum(['runner', 'token']).optional(),
  /** Effective GPU inference capability (token override > runner-reported > gpus.length > 0). */
  gpuInference: z.boolean().default(false),
  reportedGpuInference: z.boolean().optional(),
  gpuInferenceSource: z.enum(['runner', 'token']).optional(),
  gpus: z.array(RunnerGpuInfoSchema).default([]),
  strataInstances: z.array(RunnerStrataInstanceStatusSchema).default([]),
  visualCaptureAvailable: z.boolean().optional(),
  npxAvailable: z.boolean().optional(),
  trivyAvailable: z.boolean().optional(),
  trivyVersion: z.string().nullable().optional(),
  authSyncEnabled: z.boolean().optional(),
  authBundleHashes: z.record(z.string(), z.string()).optional(),
  authBundleVersions: z.record(z.string(), z.number().int().nonnegative()).optional(),
  authSyncErrors: z.record(z.string(), z.string()).optional(),
  authoritativeKeys: z.array(z.string().min(1)).optional(),
  /** Effective maximum concurrent agent turns (server override > runner-reported). */
  maxConcurrentTurns: RunnerMaxConcurrentTurnsSchema.optional(),
  /** Concurrency limit reported by the runner in runner_hello. */
  reportedMaxConcurrentTurns: RunnerMaxConcurrentTurnsSchema.optional(),
  maxConcurrentTurnsSource: z.enum(['runner', 'server']).optional(),
  /** Number of turns currently queued waiting for a runner slot. */
  queuedTurns: z.number().int().nonnegative().optional(),
  harnessSyncStatus: RunnerHarnessSyncStatusSchema.nullable().optional(),
});
export type RunnerInfo = z.infer<typeof RunnerInfoSchema>;

export const HarnessSyncModeSchema = z.enum(['ensure_missing', 'update_all']);
export type HarnessSyncMode = z.infer<typeof HarnessSyncModeSchema>;

export const TriggerHarnessSyncInputSchema = z.object({
  mode: HarnessSyncModeSchema.default('update_all'),
  harnesses: z.array(HarnessTypeSchema).optional(),
  companionIds: z.array(z.string().min(1)).optional(),
  force: z.boolean().default(true),
});
export type TriggerHarnessSyncInput = z.input<typeof TriggerHarnessSyncInputSchema>;

export const TriggerHarnessSyncResponseSchema = z.object({
  ok: z.boolean(),
  accepted: z.boolean(),
  deferred: z.boolean().default(false),
  runner: RunnerInfoSchema,
  status: RunnerHarnessSyncStatusSchema.nullable().optional(),
  error: z.string().nullable().optional(),
});
export type TriggerHarnessSyncResponse = z.infer<typeof TriggerHarnessSyncResponseSchema>;

export const FleetHarnessSyncRunnerResultSchema = z.object({
  runnerId: z.string().min(1),
  hostname: z.string().min(1),
  ok: z.boolean(),
  accepted: z.boolean(),
  deferred: z.boolean().default(false),
  status: RunnerHarnessSyncStatusSchema.nullable().optional(),
  error: z.string().nullable().optional(),
});
export type FleetHarnessSyncRunnerResult = z.infer<typeof FleetHarnessSyncRunnerResultSchema>;

export const FleetHarnessSyncResponseSchema = z.object({
  ok: z.boolean(),
  results: z.array(FleetHarnessSyncRunnerResultSchema).default([]),
});
export type FleetHarnessSyncResponse = z.infer<typeof FleetHarnessSyncResponseSchema>;

export const InstallCompanionInputSchema = z.object({
  runnerId: z.string().min(1).optional(),
  allRunners: z.boolean().optional(),
});
export type InstallCompanionInput = z.infer<typeof InstallCompanionInputSchema>;

export const InstallCompanionRunnerResultSchema = z.object({
  runnerId: z.string().min(1),
  hostname: z.string().min(1),
  platform: z.string().min(1),
  ok: z.boolean(),
  skipped: z.boolean().default(false),
  unreachable: z.boolean().default(false),
  exitCode: z.number().int(),
  output: z.string().default(''),
  error: z.string().nullable().optional(),
});
export type InstallCompanionRunnerResult = z.infer<typeof InstallCompanionRunnerResultSchema>;

export const StrataControlInputSchema = z.object({
  action: StrataControlActionSchema,
  preset: z.string().min(1).max(64).optional(),
  model: z.string().trim().min(1).max(256).optional(),
  /** Target a specific Strata instance (defaults to the legacy `default` instance). */
  instanceId: z.string().min(1).max(64).optional(),
  /** When true, bypasses a 409 busy /unload response and terminates the Strata process directly. */
  force: z.boolean().optional(),
});
export type StrataControlInput = z.infer<typeof StrataControlInputSchema>;

export const StrataControlResponseSchema = z.object({
  ok: z.boolean(),
  runner: RunnerInfoSchema,
  strata: RunnerStrataStatusSchema,
  error: z.string().nullable().optional(),
});
export type StrataControlResponse = z.infer<typeof StrataControlResponseSchema>;

export const UpdateRunnerStrataConfigInputSchema = z.object({
  autoStartEnabled: z.boolean().optional(),
  idleStopMinutes: z.number().int().min(0).max(1440).optional(),
  preset: z.string().min(1).max(64).optional(),
  model: z.string().trim().min(1).max(256).nullable().optional(),
  contextTokens: z.number().int().min(1024).max(2_097_152).nullable().optional(),
  dataDir: z.string().trim().min(1).max(512).nullable().optional(),
  switchOnRequest: z.boolean().optional(),
  instanceId: z.string().min(1).max(64).optional(),
});
export type UpdateRunnerStrataConfigInput = z.infer<typeof UpdateRunnerStrataConfigInputSchema>;

export const UpdateRunnerStrataConfigResponseSchema = z.object({
  runner: RunnerInfoSchema,
  strata: RunnerStrataStatusSchema,
});
export type UpdateRunnerStrataConfigResponse = z.infer<typeof UpdateRunnerStrataConfigResponseSchema>;

export const TriggerRunnerUpdateInputSchema = z.object({
  targetVersion: z.string().min(1).optional(),
  force: z.boolean().optional(),
});
export type TriggerRunnerUpdateInput = z.infer<typeof TriggerRunnerUpdateInputSchema>;

export const TriggerRunnerUpdateResponseSchema = z.object({
  runner: RunnerInfoSchema,
  requestId: z.string().min(1),
  targetVersion: z.string().min(1),
});
export type TriggerRunnerUpdateResponse = z.infer<typeof TriggerRunnerUpdateResponseSchema>;

export const RunnerListResponseSchema = z.object({
  runners: z.array(RunnerInfoSchema),
});
export type RunnerListResponse = z.infer<typeof RunnerListResponseSchema>;

export const SetRunnerConcurrencyInputSchema = z.object({
  maxConcurrentTurns: RunnerMaxConcurrentTurnsSchema.nullable(),
});
export type SetRunnerConcurrencyInput = z.infer<typeof SetRunnerConcurrencyInputSchema>;

export const SetRunnerConcurrencyResponseSchema = z.object({
  runner: RunnerInfoSchema,
});
export type SetRunnerConcurrencyResponse = z.infer<typeof SetRunnerConcurrencyResponseSchema>;

export const RunnerTokenSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  tokenPrefix: z.string().min(1),
  labels: z.array(RunnerLabelSchema).max(32).nullable().optional(),
  /** Server-side priority override for runners authenticating with this token (null = use runner default). */
  priority: z.number().int().min(0).max(1000).nullable().optional(),
  /** Server-side dedicated (label-only) override for runners authenticating with this token. */
  dedicated: z.boolean().nullable().optional(),
  /** Server-side agent-execution override: false marks the runner Strata-only (inference host). */
  agentExecution: z.boolean().nullable().optional(),
  /** Server-side GPU inference override: true enables PolyStrata, false marks Projects-only. */
  gpuInference: z.boolean().nullable().optional(),
  lastUsedAt: z.string().datetime().nullable().optional(),
  lastRunnerId: z.string().min(1).nullable().optional(),
  createdAt: z.string().datetime(),
});
export type RunnerToken = z.infer<typeof RunnerTokenSchema>;

export const CreateRunnerTokenInputSchema = z.object({
  name: z.string().trim().min(1, 'Token name is required').max(80),
  labels: z.array(RunnerLabelSchema).max(32).nullable().optional(),
  priority: z.number().int().min(0).max(1000).nullable().optional(),
  dedicated: z.boolean().nullable().optional(),
  agentExecution: z.boolean().nullable().optional(),
  gpuInference: z.boolean().nullable().optional(),
});
export type CreateRunnerTokenInput = z.infer<typeof CreateRunnerTokenInputSchema>;

/**
 * Partial update for a runner token: any subset of `{ labels, priority, dedicated, agentExecution, gpuInference }`.
 * Passing `null` for a field clears that override back to the runner `.env` / hello default.
 */
export const UpdateRunnerTokenInputSchema = z.object({
  labels: z.array(RunnerLabelSchema).max(32).nullable().optional(),
  priority: z.number().int().min(0).max(1000).nullable().optional(),
  dedicated: z.boolean().nullable().optional(),
  agentExecution: z.boolean().nullable().optional(),
  gpuInference: z.boolean().nullable().optional(),
});
export type UpdateRunnerTokenInput = z.infer<typeof UpdateRunnerTokenInputSchema>;

export const UpdateRunnerTokenResponseSchema = z.object({
  runnerToken: RunnerTokenSchema,
});
export type UpdateRunnerTokenResponse = z.infer<typeof UpdateRunnerTokenResponseSchema>;

export const CreateRunnerTokenResponseSchema = z.object({
  runnerToken: RunnerTokenSchema,
  token: z.string().min(1),
});
export type CreateRunnerTokenResponse = z.infer<typeof CreateRunnerTokenResponseSchema>;

export const RunnerTokenListResponseSchema = z.object({
  runnerTokens: z.array(RunnerTokenSchema),
});
export type RunnerTokenListResponse = z.infer<typeof RunnerTokenListResponseSchema>;

export const RunnerHeartbeatMessageSchema = z.object({
  type: z.literal('runner_heartbeat'),
  runnerId: z.string().min(1),
  activeTurnIds: z.array(z.string().min(1)).default([]),
  /**
   * Refreshed CLI harness capability snapshot. Optional for backward
   * compatibility with older runner binaries; when present the server
   * replaces the runner's stored capabilities (e.g. CLIs installed after
   * the runner started).
   */
  capabilities: z.array(RunnerCapabilitySchema).optional(),
  cpuLoad: z.number().nonnegative().optional(),
  freeMemoryMb: z.number().nonnegative().optional(),
  totalMemoryMb: z.number().nonnegative().optional(),
  diskFreeMb: z.number().nonnegative().optional(),
  desktopLocked: z.boolean().optional(),
  strata: RunnerStrataStatusSchema.nullable().optional(),
  agentExecution: z.boolean().optional(),
  gpuInference: z.boolean().optional(),
  gpus: z.array(RunnerGpuInfoSchema).optional(),
  strataInstances: z.array(RunnerStrataInstanceStatusSchema).optional(),
  visualCaptureAvailable: z.boolean().optional(),
  npxAvailable: z.boolean().optional(),
  trivyAvailable: z.boolean().optional(),
  trivyVersion: z.string().nullable().optional(),
  harnessSyncStatus: RunnerHarnessSyncStatusSchema.nullable().optional(),
  lastUpdateResult: RunnerLastUpdateResultSchema.nullable().optional(),
  timestamp: z.string().datetime(),
});

export const RunnerTurnEventMessageSchema = z.object({
  type: z.literal('turn_event'),
  runnerId: z.string().min(1),
  event: RunnerTurnEventSchema,
});

export const RunnerTurnResultMessageSchema = z.object({
  type: z.literal('turn_result'),
  requestId: z.string().min(1),
  sessionId: z.string().min(1),
  turnId: z.string().min(1),
  status: z.enum(['completed', 'failed', 'cancelled']),
  finalText: z.string().optional(),
  externalSessionId: z.string().nullable().optional(),
  usage: TurnUsageSummarySchema.optional(),
  error: z.string().nullable().optional(),
  errorCode: z.string().nullable().optional(),
  httpStatus: z.number().int().nullable().optional(),
  durationMs: z.number().int().nonnegative(),
});

export const RunnerDiffResultMessageSchema = z.object({
  type: z.literal('diff_result'),
  requestId: z.string().min(1),
  sessionId: z.string().min(1),
  branchName: z.string().nullable().optional(),
  baseBranch: z.string().nullable().optional(),
  files: z.array(GitFileChangeSchema).default([]),
  patch: z.string().default(''),
  truncated: z.boolean().default(false),
  error: z.string().nullable().optional(),
});

export const RunnerCommandResultMessageSchema = z.object({
  type: z.literal('command_result'),
  requestId: z.string().min(1),
  sessionId: z.string().min(1).optional(),
  command: z.string().min(1),
  exitCode: z.number().int(),
  stdout: z.string().default(''),
  stderr: z.string().default(''),
  durationMs: z.number().int().nonnegative(),
  error: z.string().nullable().optional(),
});

export const RunnerWorktreeGcResultMessageSchema = z.object({
  type: z.literal('worktree_gc_result'),
  requestId: z.string().min(1),
  removedPaths: z.array(z.string()).default([]),
  keptPaths: z.array(z.string()).default([]),
  errors: z
    .array(
      z.object({
        path: z.string(),
        error: z.string(),
      }),
    )
    .default([]),
});

export const RunnerProviderHealthReportMessageSchema = z.object({
  type: z.literal('provider_health_report'),
  runnerId: z.string().min(1),
  reports: z.array(ProviderHealthReportItemSchema),
});

export const RunnerTerminalOutputMessageSchema = z.object({
  type: z.literal('terminal_output'),
  terminalId: z.string().min(1),
  sessionId: z.string().min(1),
  data: z.string(),
});

export const RunnerTerminalExitMessageSchema = z.object({
  type: z.literal('terminal_exit'),
  terminalId: z.string().min(1),
  sessionId: z.string().min(1),
  exitCode: z.number().int().nullable().optional(),
  signal: z.string().nullable().optional(),
});

export const RunnerCliAuthStatusResultMessageSchema = z.object({
  type: z.literal('cli_auth_status_result'),
  requestId: z.string().min(1),
  statuses: z.array(CliHarnessAuthStatusSchema).default([]),
  companion: CompanionAuthStatusSchema.nullable().optional(),
  companions: z.array(CompanionAuthStatusSchema).default([]),
  error: z.string().nullable().optional(),
});

export const RunnerInstallCompanionResultMessageSchema = z.object({
  type: z.literal('install_companion_result'),
  requestId: z.string().min(1),
  runnerId: z.string().min(1).optional(),
  companionId: z.string().min(1),
  ok: z.boolean(),
  skipped: z.boolean().optional(),
  unreachable: z.boolean().optional(),
  exitCode: z.number().int(),
  output: z.string().default(''),
  error: z.string().nullable().optional(),
});

export const RunnerDiscoverModelsResultMessageSchema = z.object({
  type: z.literal('discover_models_result'),
  requestId: z.string().min(1),
  harness: HarnessTypeSchema,
  models: z.array(DiscoveredModelSchema).default([]),
  requiresAuth: z.boolean().default(false),
  detail: z.string().nullable().optional(),
  error: z.string().nullable().optional(),
});

export const RunnerProviderQuotaResultMessageSchema = z.object({
  type: z.literal('provider_quota_result'),
  requestId: z.string().min(1),
  snapshots: z.array(ProviderQuotaSnapshotSchema).default([]),
  error: z.string().nullable().optional(),
});

export const RunnerListSkillsResultMessageSchema = z.object({
  type: z.literal('list_skills_result'),
  requestId: z.string().min(1),
  skills: z.array(SkillInfoSchema).default([]),
  error: z.string().nullable().optional(),
});

export const RunnerNpxSkillInstallResultMessageSchema = z.object({
  type: z.literal('npx_skill_install_result'),
  requestId: z.string().min(1),
  ok: z.boolean(),
  exitCode: z.number().int(),
  stdout: z.string().default(''),
  stderr: z.string().default(''),
  skills: z.array(HarvestedSkillCandidateSchema).default([]),
  stagingId: z.string().min(1).nullable().optional(),
  error: z.string().nullable().optional(),
});
export type RunnerNpxSkillInstallResultMessage = z.infer<
  typeof RunnerNpxSkillInstallResultMessageSchema
>;

export const RunnerBranchPreparedResultMessageSchema = z.object({
  type: z.literal('branch_prepared_result'),
  requestId: z.string().min(1),
  sessionId: z.string().min(1),
  branchName: z.string().min(1),
  worktreePath: z.string().min(1),
  headCommit: z.string().optional(),
  dirtyWorktree: z.boolean().default(false),
  error: z.string().nullable().optional(),
});

export const RunnerUpdateStatusMessageSchema = z.object({
  type: z.literal('runner_update_status'),
  runnerId: z.string().min(1),
  requestId: z.string().min(1).optional(),
  state: RunnerUpdateStateSchema,
  targetVersion: z.string().min(1).optional(),
  message: z.string().optional(),
  progressPct: z.number().min(0).max(100).optional(),
  timestamp: z.string().datetime(),
});

export const RunnerDesktopLockAlertMessageSchema = z.object({
  type: z.literal('desktop_lock_alert'),
  runnerId: z.string().min(1),
  sessionId: z.string().min(1).optional(),
  turnId: z.string().min(1).optional(),
  detail: z.string().optional(),
  timestamp: z.string().datetime(),
});

export const RunnerStrataStatusMessageSchema = z.object({
  type: z.literal('strata_status'),
  runnerId: z.string().min(1),
  strata: RunnerStrataStatusSchema,
  /** Full multi-instance fleet snapshot when the runner manages more than one instance. */
  strataInstances: z.array(RunnerStrataInstanceStatusSchema).optional(),
  timestamp: z.string().datetime(),
});

export const RunnerStrataControlResultMessageSchema = z.object({
  type: z.literal('strata_control_result'),
  requestId: z.string().min(1),
  runnerId: z.string().min(1),
  action: z.enum([
    'start',
    'stop',
    'restart',
    'unload',
    'status',
    'bootstrap',
    'update',
    'switch_model',
    'config_update',
  ]),
  ok: z.boolean(),
  strata: RunnerStrataStatusSchema,
  error: z.string().nullable().optional(),
  durationMs: z.number().int().nonnegative(),
});

export const RunnerStrataCatalogResultMessageSchema = z.object({
  type: z.literal('strata_catalog_result'),
  requestId: z.string().min(1),
  ok: z.boolean(),
  families: z.array(StrataCatalogFamilySchema).default([]),
  defaultDataDir: z.string().nullable().optional(),
  diskFreeByPath: z.array(StrataDiskFreeEntrySchema).default([]),
  gpus: z.array(RunnerGpuInfoSchema).default([]),
  error: z.string().nullable().optional(),
});
export type RunnerStrataCatalogResultMessage = z.infer<
  typeof RunnerStrataCatalogResultMessageSchema
>;

export const RunnerStrataLogsResultMessageSchema = z.object({
  type: z.literal('strata_logs_result'),
  requestId: z.string().min(1),
  ok: z.boolean(),
  instanceId: z.string().min(1),
  logPath: z.string().nullable().optional(),
  content: z.string().default(''),
  truncated: z.boolean().default(false),
  error: z.string().nullable().optional(),
});
export type RunnerStrataLogsResultMessage = z.infer<
  typeof RunnerStrataLogsResultMessageSchema
>;

export const RunnerStrataJobProgressMessageSchema = z.object({
  type: z.literal('strata_job_progress'),
  runnerId: z.string().min(1),
  instanceId: z.string().min(1),
  job: StrataInstallJobStatusSchema,
  timestamp: z.string().datetime(),
});
export type RunnerStrataJobProgressMessage = z.infer<
  typeof RunnerStrataJobProgressMessageSchema
>;

export const StrataExportFileEntrySchema = z.object({
  id: z.string().min(1),
  kind: z.enum(['config', 'data']),
  relativePath: z.string().min(1),
  sizeBytes: z.number().nonnegative(),
});
export type StrataExportFileEntry = z.infer<typeof StrataExportFileEntrySchema>;

export const RunnerStrataModelExportPreparedMessageSchema = z.object({
  type: z.literal('strata_model_export_prepared'),
  requestId: z.string().min(1),
  runnerId: z.string().min(1),
  instanceId: z.string().min(1),
  ok: z.boolean(),
  exportId: z.string().min(1).optional(),
  port: z.number().int().min(1).max(65535).optional(),
  token: z.string().min(1).optional(),
  lanAddresses: z.array(z.string()).default([]),
  sourceDataDir: z.string().min(1).optional(),
  totalBytes: z.number().nonnegative().default(0),
  files: z.array(StrataExportFileEntrySchema).default([]),
  error: z.string().nullable().optional(),
});
export type RunnerStrataModelExportPreparedMessage = z.infer<
  typeof RunnerStrataModelExportPreparedMessageSchema
>;

export const RunnerStrataJobActionResultMessageSchema = z.object({
  type: z.literal('strata_job_action_result'),
  requestId: z.string().min(1),
  runnerId: z.string().min(1),
  instanceId: z.string().min(1),
  ok: z.boolean(),
  job: StrataInstallJobStatusSchema.nullable().optional(),
  strata: RunnerStrataStatusSchema.nullable().optional(),
  error: z.string().nullable().optional(),
});
export type RunnerStrataJobActionResultMessage = z.infer<
  typeof RunnerStrataJobActionResultMessageSchema
>;

/** Runner -> server: response status line + headers for a tunneled request. */
export const RunnerStrataHttpResponseHeadMessageSchema = z.object({
  type: z.literal('strata_http_response_head'),
  runnerId: z.string().min(1),
  requestId: z.string().min(1),
  instanceId: z.string().min(1),
  status: z.number().int().min(100).max(599),
  headers: z.record(z.string(), z.string()),
});
export type RunnerStrataHttpResponseHeadMessage = z.infer<
  typeof RunnerStrataHttpResponseHeadMessageSchema
>;

/** Runner -> server: one bounded response body chunk (base64). */
export const RunnerStrataHttpResponseChunkMessageSchema = z.object({
  type: z.literal('strata_http_response_chunk'),
  runnerId: z.string().min(1),
  requestId: z.string().min(1),
  chunkBase64: z.string(),
});
export type RunnerStrataHttpResponseChunkMessage = z.infer<
  typeof RunnerStrataHttpResponseChunkMessageSchema
>;

/** Runner -> server: end-of-response with proxy-measured request metrics. */
export const RunnerStrataHttpResponseEndMessageSchema = z.object({
  type: z.literal('strata_http_response_end'),
  runnerId: z.string().min(1),
  requestId: z.string().min(1),
  instanceId: z.string().min(1),
  durationMs: z.number().int().nonnegative(),
  record: StrataRequestRecordSchema.nullable().optional(),
  error: z.string().nullable().optional(),
});
export type RunnerStrataHttpResponseEndMessage = z.infer<
  typeof RunnerStrataHttpResponseEndMessageSchema
>;

/** Runner -> server: one live telemetry sample for a subscribed instance. */
export const RunnerStrataTelemetrySampleMessageSchema = z.object({
  type: z.literal('strata_telemetry_sample'),
  runnerId: z.string().min(1),
  instanceId: z.string().min(1),
  sample: StrataTelemetrySampleSchema,
  timestamp: z.string().datetime(),
});
export type RunnerStrataTelemetrySampleMessage = z.infer<
  typeof RunnerStrataTelemetrySampleMessageSchema
>;

/** Runner -> server: tailed PolyStrata server.log lines forwarded to server logs / Loki. */
export const RunnerStrataLogLinesMessageSchema = z.object({
  type: z.literal('strata_log_lines'),
  runnerId: z.string().min(1),
  instanceId: z.string().min(1),
  lines: z.array(z.string()).min(1).max(200),
  timestamp: z.string().datetime(),
});
export type RunnerStrataLogLinesMessage = z.infer<
  typeof RunnerStrataLogLinesMessageSchema
>;

export const RunnerBenchmarkVerifyResultMessageSchema = z.object({
  type: z.literal('benchmark_verify_result'),
  requestId: z.string().min(1),
  exitCode: z.number().int(),
  stdout: z.string().default(''),
  stderr: z.string().default(''),
  durationMs: z.number().int().nonnegative(),
  timedOut: z.boolean().default(false),
  error: z.string().nullable().optional(),
});
export type RunnerBenchmarkVerifyResultMessage = z.infer<
  typeof RunnerBenchmarkVerifyResultMessageSchema
>;

export const RunnerBenchmarkCaptureResultMessageSchema = z.object({
  type: z.literal('benchmark_capture_result'),
  requestId: z.string().min(1),
  ok: z.boolean(),
  extractedHtml: z.string().optional(),
  extractedFilePath: z.string().optional(),
  screenshots: z.array(RunnerBenchmarkScreenshotPayloadSchema).default([]),
  consoleLogs: z.array(BenchmarkConsoleEntrySchema).default([]),
  runtimeErrorCount: z.number().int().nonnegative().default(0),
  nonEmptyRender: z.boolean().nullable().optional(),
  animationDeltaPct: z.number().min(0).max(100).nullable().optional(),
  durationMs: z.number().int().nonnegative().default(0),
  error: z.string().nullable().optional(),
});
export type RunnerBenchmarkCaptureResultMessage = z.infer<
  typeof RunnerBenchmarkCaptureResultMessageSchema
>;

export const RunnerAuthVaultNonPortableItemSchema = z.object({
  scopeType: AuthVaultScopeTypeSchema,
  scopeKey: z.string().min(1),
  cliProfile: z.string().default(''),
  detail: z.string(),
});
export type RunnerAuthVaultNonPortableItem = z.infer<typeof RunnerAuthVaultNonPortableItemSchema>;

export const RunnerAuthVaultUpdateMessageSchema = z.object({
  type: z.literal('auth_vault_update'),
  runnerId: z.string().min(1),
  requestId: z.string().min(1).optional(),
  reason: z.enum(['login', 'refresh', 'capture']),
  bundles: z.array(AuthVaultBundlePayloadSchema).default([]),
  nonPortable: z.array(RunnerAuthVaultNonPortableItemSchema).default([]),
  timestamp: z.string().datetime(),
});
export type RunnerAuthVaultUpdateMessage = z.infer<typeof RunnerAuthVaultUpdateMessageSchema>;

export const RunnerAuthVaultSyncAckItemSchema = z.object({
  key: z.string().min(1),
  status: z.enum(['applied', 'deleted', 'skipped', 'error']),
  error: z.string().nullable().optional(),
});
export type RunnerAuthVaultSyncAckItem = z.infer<typeof RunnerAuthVaultSyncAckItemSchema>;

export const RunnerAuthVaultSyncAckMessageSchema = z.object({
  type: z.literal('auth_vault_sync_ack'),
  runnerId: z.string().min(1),
  requestId: z.string().min(1).optional(),
  appliedHashes: z.record(z.string(), z.string()).default({}),
  appliedVersions: z.record(z.string(), z.number().int().nonnegative()).optional(),
  syncErrors: z.record(z.string(), z.string()).optional(),
  results: z.array(RunnerAuthVaultSyncAckItemSchema).default([]),
  timestamp: z.string().datetime(),
});
export type RunnerAuthVaultSyncAckMessage = z.infer<typeof RunnerAuthVaultSyncAckMessageSchema>;

export const ClearMemoryModeSchema = z.enum(['safe', 'aggressive']);
export type ClearMemoryMode = z.infer<typeof ClearMemoryModeSchema>;

export const ClearMemoryInputSchema = z.object({
  // Unified Clear RAM performs a deep reclaim by default. `safe` remains
  // available internally for automatic pre-start reclaims, and the field is
  // kept on the wire so rolling runner/server upgrades stay compatible.
  mode: ClearMemoryModeSchema.default('aggressive'),
  // Clear RAM must never stop or unload Strata; explicit true is only honored
  // for backward compatibility with older control planes.
  unloadStrata: z.boolean().default(false),
});
export type ClearMemoryInput = z.input<typeof ClearMemoryInputSchema>;

export const ClearMemoryProtectedProcessSchema = z.object({
  name: z.string().min(1),
  memoryMb: z.number().nonnegative(),
  privateMemoryMb: z.number().nonnegative().nullable().optional(),
});
export type ClearMemoryProtectedProcess = z.infer<typeof ClearMemoryProtectedProcessSchema>;

export const ClearMemoryResultSchema = z.object({
  ok: z.boolean(),
  mode: ClearMemoryModeSchema,
  beforeFreeMb: z.number().nonnegative(),
  afterFreeMb: z.number().nonnegative(),
  freedMb: z.number(),
  totalMemoryMb: z.number().nonnegative().nullable().optional(),
  actions: z.array(z.string()).default([]),
  closedProcesses: z.array(z.string()).default([]),
  strataUnloaded: z.boolean().default(false),
  warnings: z.array(z.string()).default([]),
  error: z.string().nullable().optional(),
  durationMs: z.number().int().nonnegative(),
  standbyCacheBeforeMb: z.number().nonnegative().nullable().optional(),
  standbyCacheAfterMb: z.number().nonnegative().nullable().optional(),
  standbyPurgedMb: z.number().nullable().optional(),
  commitUsedBeforeMb: z.number().nonnegative().nullable().optional(),
  commitUsedAfterMb: z.number().nonnegative().nullable().optional(),
  commitLimitMb: z.number().nonnegative().nullable().optional(),
  commitFreedMb: z.number().nullable().optional(),
  topProtectedProcess: ClearMemoryProtectedProcessSchema.nullable().optional(),
});
export type ClearMemoryResult = z.infer<typeof ClearMemoryResultSchema>;

export const ClearRunnerMemoryResponseSchema = z.object({
  ok: z.boolean(),
  result: ClearMemoryResultSchema,
  runner: RunnerInfoSchema,
});
export type ClearRunnerMemoryResponse = z.infer<typeof ClearRunnerMemoryResponseSchema>;

export const RunnerClearMemoryResultMessageSchema = z.object({
  type: z.literal('clear_memory_result'),
  requestId: z.string().min(1),
  runnerId: z.string().min(1),
  result: ClearMemoryResultSchema,
});
export type RunnerClearMemoryResultMessage = z.infer<
  typeof RunnerClearMemoryResultMessageSchema
>;

export const RunnerHarnessSyncStatusMessageSchema = z.object({
  type: z.literal('harness_sync_status'),
  runnerId: z.string().min(1),
  requestId: z.string().min(1).optional(),
  status: RunnerHarnessSyncStatusSchema,
  capabilities: z.array(RunnerCapabilitySchema).optional(),
  timestamp: z.string().datetime(),
});
export type RunnerHarnessSyncStatusMessage = z.infer<
  typeof RunnerHarnessSyncStatusMessageSchema
>;

export const RunnerSyncHarnessesResultMessageSchema = z.object({
  type: z.literal('sync_harnesses_result'),
  requestId: z.string().min(1),
  runnerId: z.string().min(1),
  ok: z.boolean(),
  accepted: z.boolean(),
  deferred: z.boolean().default(false),
  status: RunnerHarnessSyncStatusSchema,
  capabilities: z.array(RunnerCapabilitySchema).optional(),
  error: z.string().nullable().optional(),
});
export type RunnerSyncHarnessesResultMessage = z.infer<
  typeof RunnerSyncHarnessesResultMessageSchema
>;

/**
 * Resolved per-turn user-configured MCP server spec (global + project scopes,
 * project overriding global by name). `env` / `headers` contain decrypted
 * values and must only ever live in runner memory + staged per-turn manifests
 * that `cleanup()` deletes; they are never echoed back to the browser.
 */
export const TurnMcpServerSpecSchema = z.object({
  name: z.string().min(1).max(64),
  transport: z.enum(['stdio', 'http', 'sse']),
  /** stdio launch command (omitted for remote `url`-based servers). */
  command: z.string().min(1).nullable().optional(),
  args: z.array(z.string().min(1)).max(64).optional(),
  env: z.record(z.string(), z.string()).optional(),
  /** Remote MCP endpoint (mutually exclusive with `command`). */
  url: z.string().min(1).nullable().optional(),
  /** Decrypted HTTP headers for remote servers. */
  headers: z.record(z.string(), z.string()).optional(),
  /** When false, the server is filtered out of read-only Plan Mode turns. */
  allowInPlanMode: z.boolean().default(false),
  /** Stable id of the persisted MCP server row (needed for approval grants). */
  serverId: z.string().min(1).optional(),
  /** Approval gating mode for agent-turn tool calls from this server. */
  approvalMode: McpApprovalModeSchema.default('off'),
  /** Per-tool read/write/deny policies applied when gating is enabled. */
  toolPolicies: z
    .array(McpToolPolicyEntrySchema)
    .max(MCP_TOOL_POLICY_MAX_ENTRIES)
    .default([]),
  /** True when the turn runs in read-only Plan Mode (`grill_me`). */
  planMode: z.boolean().default(false),
});
export type TurnMcpServerSpec = z.infer<typeof TurnMcpServerSpecSchema>;

export const ServerTestMcpServerRequestMessageSchema = z.object({
  type: z.literal('test_mcp_server_request'),
  requestId: z.string().min(1),
  spec: TurnMcpServerSpecSchema,
  /** Probe budget; the runner enforces this as a hard ceiling. */
  timeoutMs: z.number().int().positive().max(120_000).optional(),
});
export type ServerTestMcpServerRequestMessage = z.infer<
  typeof ServerTestMcpServerRequestMessageSchema
>;

export const RunnerTestMcpServerResultMessageSchema = z.object({
  type: z.literal('test_mcp_server_result'),
  requestId: z.string().min(1),
  ok: z.boolean(),
  latencyMs: z.number().int().nonnegative(),
  toolCount: z.number().int().nonnegative(),
  tools: z.array(McpServerToolInfoSchema).max(200).default([]),
  error: z.string().nullable().optional(),
});
export type RunnerTestMcpServerResultMessage = z.infer<
  typeof RunnerTestMcpServerResultMessageSchema
>;

export const RepoFileEntrySchema = z.object({
  path: z.string().min(1),
  kind: z.enum(['file', 'dir']),
  sizeBytes: z.number().int().nonnegative().optional(),
});
export type RepoFileEntry = z.infer<typeof RepoFileEntrySchema>;

export const RunnerRepoListFilesResultMessageSchema = z.object({
  type: z.literal('repo_list_files_result'),
  requestId: z.string().min(1),
  ok: z.boolean(),
  ref: z.string().default(''),
  resolvedCommit: z.string().nullable().optional(),
  entries: z.array(RepoFileEntrySchema).default([]),
  truncated: z.boolean().default(false),
  omittedSecretCount: z.number().int().nonnegative().default(0),
  error: z.string().nullable().optional(),
});
export type RunnerRepoListFilesResultMessage = z.infer<
  typeof RunnerRepoListFilesResultMessageSchema
>;

export const RunnerRepoReadFileResultMessageSchema = z.object({
  type: z.literal('repo_read_file_result'),
  requestId: z.string().min(1),
  ok: z.boolean(),
  ref: z.string().default(''),
  resolvedCommit: z.string().nullable().optional(),
  path: z.string().default(''),
  content: z.string().optional(),
  totalLines: z.number().int().nonnegative().optional(),
  startLine: z.number().int().positive().optional(),
  endLine: z.number().int().positive().optional(),
  sizeBytes: z.number().int().nonnegative().optional(),
  truncated: z.boolean().default(false),
  isBinary: z.boolean().default(false),
  error: z.string().nullable().optional(),
});
export type RunnerRepoReadFileResultMessage = z.infer<
  typeof RunnerRepoReadFileResultMessageSchema
>;

export const RunnerSecurityScanResultMessageSchema = z.object({
  type: z.literal('security_scan_result'),
  scanId: z.string().min(1),
  runnerId: z.string().min(1),
  status: z.enum(['completed', 'failed']),
  commitSha: z.string().nullable().optional(),
  scannerVersion: z.string().nullable().optional(),
  sarifJson: z.string().optional(),
  error: z.string().nullable().optional(),
});
export type RunnerSecurityScanResultMessage = z.infer<
  typeof RunnerSecurityScanResultMessageSchema
>;

export const RunnerToServerMessageSchema = z.discriminatedUnion('type', [
  RunnerHelloMessageSchema,
  RunnerHeartbeatMessageSchema,
  RunnerTurnEventMessageSchema,
  RunnerTurnResultMessageSchema,
  RunnerDiffResultMessageSchema,
  RunnerCommandResultMessageSchema,
  RunnerWorktreeGcResultMessageSchema,
  RunnerProviderHealthReportMessageSchema,
  RunnerTerminalOutputMessageSchema,
  RunnerTerminalExitMessageSchema,
  RunnerCliAuthStatusResultMessageSchema,
  RunnerInstallCompanionResultMessageSchema,
  RunnerDiscoverModelsResultMessageSchema,
  RunnerProviderQuotaResultMessageSchema,
  RunnerListSkillsResultMessageSchema,
  RunnerTestMcpServerResultMessageSchema,
  RunnerNpxSkillInstallResultMessageSchema,
  RunnerBranchPreparedResultMessageSchema,
  RunnerUpdateStatusMessageSchema,
  RunnerDesktopLockAlertMessageSchema,
  RunnerStrataStatusMessageSchema,
  RunnerStrataControlResultMessageSchema,
  RunnerStrataCatalogResultMessageSchema,
  RunnerStrataLogsResultMessageSchema,
  RunnerStrataJobProgressMessageSchema,
  RunnerStrataJobActionResultMessageSchema,
  RunnerStrataModelExportPreparedMessageSchema,
  RunnerStrataHttpResponseHeadMessageSchema,
  RunnerStrataHttpResponseChunkMessageSchema,
  RunnerStrataHttpResponseEndMessageSchema,
  RunnerStrataTelemetrySampleMessageSchema,
  RunnerStrataLogLinesMessageSchema,
  RunnerBenchmarkVerifyResultMessageSchema,
  RunnerBenchmarkCaptureResultMessageSchema,
  RunnerAuthVaultUpdateMessageSchema,
  RunnerAuthVaultSyncAckMessageSchema,
  RunnerClearMemoryResultMessageSchema,
  RunnerHarnessSyncStatusMessageSchema,
  RunnerSyncHarnessesResultMessageSchema,
  RunnerSecurityScanResultMessageSchema,
  RunnerRepoListFilesResultMessageSchema,
  RunnerRepoReadFileResultMessageSchema,
]);

export type RunnerToServerMessage = z.infer<typeof RunnerToServerMessageSchema>;
export type RunnerToServerMessageType = RunnerToServerMessage['type'];

// ---------------------------------------------------------------------------
// Server -> Runner WebSocket RPC Messages
// ---------------------------------------------------------------------------

export const TurnProjectFileInputSchema = z.object({
  filename: z.string().min(1),
  contentBase64: z.string().optional(),
  contentUtf8: z.string().optional(),
  url: z.string().optional(),
  mimeType: z.string().optional(),
});
export type TurnProjectFileInput = z.infer<typeof TurnProjectFileInputSchema>;

export const TurnAttachmentInputSchema = z.object({
  filename: z.string().min(1),
  mimeType: z.string().optional(),
  contentBase64: z.string().optional(),
  url: z.string().optional(),
  path: z.string().optional(),
});
export type TurnAttachmentInput = z.infer<typeof TurnAttachmentInputSchema>;

/**
 * A project file the user opted into for this session that the server could not
 * stage into the runner worktree (oversized, missing from object storage, stale
 * record, or unreadable). Surfaced to the runner so it can warn the agent instead
 * of the file silently vanishing from `.agentmesh/project-files/`.
 */
export const TurnProjectSkippedFileSchema = z.object({
  filename: z.string().min(1),
  reason: z.string().min(1),
});
export type TurnProjectSkippedFile = z.infer<typeof TurnProjectSkippedFileSchema>;

export const TurnProjectContextSchema = z.object({
  projectId: z.string().min(1),
  projectName: z.string().min(1),
  instructions: z.string().nullable().optional(),
  files: z.array(TurnProjectFileInputSchema).default([]),
  skippedFiles: z.array(TurnProjectSkippedFileSchema).default([]),
});
export type TurnProjectContext = z.infer<typeof TurnProjectContextSchema>;

/**
 * Per-turn persistent memory context. When `enabled`, the runner stages the
 * built-in `agentmesh-memory` MCP server and injects `promptBlock` (a compact,
 * bounded block of pinned + recent global/project memories) into the turn prompt.
 */
export const TurnMemoryContextSchema = z.object({
  enabled: z.boolean(),
  projectId: z.string().min(1).nullable(),
  /** Pre-rendered compact core memory block for prompt injection (may be null when no memories exist). */
  promptBlock: z.string().nullable(),
  /** Optional explicit API base URL; the runner can also derive it from the server WS URL. */
  apiBaseUrl: z.string().min(1).nullable(),
  /** Short-lived HMAC token scoped to { sessionId, projectId, turnId, exp } for the memory MCP server. */
  turnToken: z.string().min(1).nullable(),
});
export type TurnMemoryContext = z.infer<typeof TurnMemoryContextSchema>;

/**
 * Per-turn ephemeral test Postgres DB context. When `enabled`, the runner stages
 * the built-in `agentmesh-ephemeral-db` MCP server so the agent can create/drop
 * /list scoped logical databases via `/api/runner/ephemeral-dbs`.
 */
export const TurnEphemeralDbContextSchema = z.object({
  enabled: z.boolean(),
  projectId: z.string().min(1).nullable(),
  /** Optional explicit API base URL; the runner can also derive it from the server WS URL. */
  apiBaseUrl: z.string().min(1).nullable(),
  /** Short-lived HMAC token scoped to { sessionId, projectId, turnId, exp }. */
  turnToken: z.string().min(1).nullable(),
});
export type TurnEphemeralDbContext = z.infer<typeof TurnEphemeralDbContextSchema>;

/**
 * Per-turn artifact upload context. When `enabled`, the runner stages the
 * built-in `agentmesh-artifacts` MCP server so the agent can upload/list/read
 * session-scoped and (when the session has a project) project-scoped artifacts
 * via `/api/runner/artifacts/*`. Session-scoped tools are internal-only; the
 * external `/mcp` endpoint stays project-only.
 */
export const TurnArtifactContextSchema = z.object({
  enabled: z.boolean(),
  projectId: z.string().min(1).nullable(),
  /** Optional explicit API base URL; the runner can also derive it from the server WS URL. */
  apiBaseUrl: z.string().min(1).nullable(),
  /** Short-lived HMAC token scoped to { sessionId, projectId, turnId, exp }. */
  turnToken: z.string().min(1).nullable(),
});
export type TurnArtifactContext = z.infer<typeof TurnArtifactContextSchema>;

/**
 * Per-turn auto-trigger custom skill catalog. When `skills` is non-empty, the
 * runner stages a per-turn JSON snapshot and the built-in `agentmesh-skills`
 * MCP server, and injects a compact catalog into the turn prompt so the agent
 * can load full instructions on demand via `skill_get`.
 */
export const TurnSkillCatalogEntrySchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().default(''),
  slashCommand: z.string().nullable().default(null),
  projectId: z.string().min(1).nullable().default(null),
  content: z.string().min(1),
});
export type TurnSkillCatalogEntry = z.infer<typeof TurnSkillCatalogEntrySchema>;

export const TurnSkillContextSchema = z.object({
  skills: z.array(TurnSkillCatalogEntrySchema).default([]),
});
export type TurnSkillContext = z.infer<typeof TurnSkillContextSchema>;

export const ServerDispatchTurnMessageSchema = z.object({
  type: z.literal('dispatch_turn'),
  requestId: z.string().min(1),
  sessionId: z.string().min(1),
  turnId: z.string().min(1),
  repoLocalPath: z.string().min(1).nullable().optional(),
  repoRemoteUrl: z.string().min(1).nullable().optional(),
  worktreePath: z.string().min(1),
  branchName: z.string().min(1).nullable().optional(),
  baseBranch: z.string().min(1).nullable().optional(),
  harness: HarnessTypeSchema,
  accountId: z.string().min(1),
  model: z.string(),
  tier: RoutingTierSchema,
  phase: SessionPhaseSchema,
  mode: SessionModeSchema,
  prompt: z.string(),
  handoffBrief: z.string().nullable().optional(),
  externalSessionId: z.string().nullable().optional(),
  cliProfile: z.string().nullable().optional(),
  commandPrefix: z.array(z.string().min(1)).max(8).optional(),
  maxAutopilotContinues: z.number().int().min(1).max(200).nullable().optional(),
  /**
   * Optional provider-scoped thinking / reasoning effort. Each adapter maps this
   * to its native CLI flag; `off` is normalized per-adapter (Claude omits the
   * flag, the others pass `none`).
   */
  thinkingLevel: ThinkingLevelSchema.nullable().optional(),
  baseUrl: z.string().url().nullable().optional(),
  healthCheckCommand: z.array(z.string().min(1)).max(16).optional(),
  githubPat: z.string().min(1).optional(),
  env: z.record(z.string(), z.string()).optional(),
  attachmentPaths: z.array(z.string()).default([]),
  attachments: z.array(TurnAttachmentInputSchema).optional(),
  projectContext: TurnProjectContextSchema.nullable().optional(),
  memoryContext: TurnMemoryContextSchema.nullable().optional(),
  ephemeralDbContext: TurnEphemeralDbContextSchema.nullable().optional(),
  artifactContext: TurnArtifactContextSchema.nullable().optional(),
  /**
   * Auto-provisioned ephemeral test Postgres env vars (e.g. TEST_DATABASE_URL,
   * TEST_POSTGRES_CONNECTION_STRING) injected into the harness child process.
   * Treated as sensitive and never echoed to logs or UI.
   */
  ephemeralDbEnv: z.record(z.string(), z.string()).optional(),
  skillContext: TurnSkillContextSchema.nullable().optional(),
  /**
   * Resolved user-configured MCP servers for this turn (global + project
   * scope, project overriding global by name, Plan Mode filtered). `env` /
   * `headers` values are decrypted and must never be echoed to the browser.
   */
  mcpServers: z.array(TurnMcpServerSpecSchema).max(32).optional(),
  homelabContextEnabled: z.boolean().default(false),
  homelabNamespaces: z.array(z.string()).default([]),
  requiredLabels: z.array(RunnerLabelSchema).optional(),
  useWorktrees: z.boolean().optional(),
  /** When true, create/re-enter the session worktree in detached HEAD mode so it never locks `branchName`. */
  detachedHead: z.boolean().optional(),
  /** Optional git ref/SHA to check out when `detachedHead` is true. */
  startRef: z.string().min(1).optional(),
  /**
   * When true, allow `ensureWorktree()` to detach an inactive managed sibling worktree
   * even if it has uncommitted changes (files remain untouched on detached HEAD).
   */
  forceDetachBranch: z.boolean().optional(),
  computerUse: z.boolean().optional(),
  httpTimeoutMs: ProviderHttpTimeoutMsSchema.nullable().optional(),
  preflightRequired: z.boolean().optional(),
  timeoutMs: z.number().int().positive().optional(),
  /**
   * When the turn's provider is a first-class `kind: "strata"` account, the
   * control plane resolves it to this scoped proxy target. The executing
   * runner rewrites the harness base URL to the server proxy and presents
   * `token` as the bearer API key.
   */
  strataProxy: StrataProxyTargetSchema.optional(),
});

export const ServerCancelTurnMessageSchema = z.object({
  type: z.literal('cancel_turn'),
  requestId: z.string().min(1),
  sessionId: z.string().min(1),
  turnId: z.string().min(1),
  /** When set, only cancel the turn if the runner's active dispatch matches this requestId (prevents poisoning failover attempts). */
  targetRequestId: z.string().min(1).optional(),
  reason: z.string().optional(),
});

export const ServerRequestDiffMessageSchema = z.object({
  type: z.literal('request_diff'),
  requestId: z.string().min(1),
  sessionId: z.string().min(1),
  worktreePath: z.string().min(1),
  repoRemoteUrl: z.string().min(1).optional(),
  branchName: z.string().min(1).optional(),
  baseBranch: z.string().min(1),
  githubPat: z.string().min(1).optional(),
  requiredLabels: z.array(RunnerLabelSchema).optional(),
  useWorktrees: z.boolean().optional(),
  includeUntracked: z.boolean().default(true),
  maxBytes: z.number().int().positive().optional(),
});

export const ServerRequestWorktreeCleanupMessageSchema = z.object({
  type: z.literal('request_worktree_cleanup'),
  requestId: z.string().min(1),
  repoLocalPath: z.string().min(1),
  worktreePaths: z.array(z.string().min(1)).optional(),
  olderThanHours: z.number().nonnegative().optional(),
  pruneAllMerged: z.boolean().default(false),
});

export const ServerRequestShipActionMessageSchema = z.object({
  type: z.literal('request_ship_action'),
  requestId: z.string().min(1),
  shipRunId: z.string().min(1),
  sessionId: z.string().min(1),
  worktreePath: z.string().min(1),
  repoRemoteUrl: z.string().min(1).optional(),
  branchName: z.string().min(1),
  baseBranch: z.string().min(1),
  action: ShipActionTypeSchema,
  policy: ShipPolicySchema,
  githubPat: z.string().min(1).optional(),
  requiredLabels: z.array(RunnerLabelSchema).optional(),
  useWorktrees: z.boolean().optional(),
  prTitle: z.string().optional(),
  prBody: z.string().optional(),
  prNumber: z.number().int().positive().optional(),
  releaseVersion: z.string().optional(),
  releaseNotes: z.string().optional(),
  replaceExistingTag: z.boolean().optional(),
});

export const ServerTerminalOpenMessageSchema = z.object({
  type: z.literal('terminal_open'),
  requestId: z.string().min(1),
  terminalId: z.string().min(1),
  sessionId: z.string().min(1),
  cwd: z.string().min(1).optional(),
  cols: z.number().int().positive().default(120),
  rows: z.number().int().positive().default(32),
  shell: z.string().optional(),
  pty: z.boolean().optional(),
  cliLoginHarness: HarnessTypeSchema.optional(),
  cliLoginCompanion: z.boolean().optional(),
  cliLoginCompanionId: z.string().min(1).optional(),
  cliLoginCommand: z.array(z.string().min(1)).optional(),
  companionStateDirs: z.array(z.string().min(1)).optional(),
  cliProfile: z.string().min(1).optional(),
  reauthenticate: z.boolean().optional(),
  target: z.enum(['shell', 'cli_login', 'npx_skill_install']).optional(),
  npxArgs: z.array(z.string().min(1)).max(64).optional(),
  npxStagingId: z.string().min(1).max(128).optional(),
});

export const ServerTerminalInputMessageSchema = z.object({
  type: z.literal('terminal_input'),
  terminalId: z.string().min(1),
  data: z.string(),
  cols: z.number().int().positive().optional(),
  rows: z.number().int().positive().optional(),
});

export const ServerTerminalCloseMessageSchema = z.object({
  type: z.literal('terminal_close'),
  terminalId: z.string().min(1),
  signal: z.string().optional(),
});

export const ServerCliAuthStatusRequestMessageSchema = z.object({
  type: z.literal('cli_auth_status_request'),
  requestId: z.string().min(1),
  harnesses: z.array(HarnessTypeSchema).optional(),
  cliProfile: z.string().min(1).optional(),
  companions: z.array(CompanionProbeSpecSchema).optional(),
});

export const ServerSyncCompanionsMessageSchema = z.object({
  type: z.literal('sync_companions'),
  companions: z.array(CompanionProbeSpecSchema).default([]),
});

export const ServerSyncProviderProbesMessageSchema = z.object({
  type: z.literal('sync_provider_probes'),
  targets: z.array(ProviderHealthProbeTargetSchema).default([]),
  forceProbe: z.boolean().optional(),
});

const ServerInstallCompanionMessageBaseSchema = z.object({
  type: z.literal('install_companion'),
  requestId: z.string().min(1),
  companionId: z.string().min(1),
  name: z.string().min(1),
  binary: z.string().min(1),
  installCommand: z.string().min(1).nullable().optional(),
  installCommandWindows: z.string().min(1).nullable().optional(),
  requiredRunnerLabels: z.array(RunnerLabelSchema).default([]),
  stateDirs: z.array(z.string().min(1)).default([]),
});

export const ServerInstallCompanionMessageSchema = ServerInstallCompanionMessageBaseSchema.refine(
  (m) => Boolean(m.installCommand?.trim()) || Boolean(m.installCommandWindows?.trim()),
  { message: 'install_companion requires installCommand or installCommandWindows' },
);

export const ServerDiscoverModelsRequestMessageSchema = z.object({
  type: z.literal('discover_models_request'),
  requestId: z.string().min(1),
  harness: HarnessTypeSchema,
  cliProfile: z.string().min(1).optional(),
  baseUrl: z.string().url().nullable().optional(),
  apiKey: z.string().min(1).optional(),
  modelsCommand: z.array(z.string().min(1)).max(16).optional(),
  companionName: z.string().min(1).optional(),
  companionLinked: z.boolean().optional(),
});

export const ServerProviderQuotaRequestMessageSchema = z.object({
  type: z.literal('provider_quota_request'),
  requestId: z.string().min(1),
  targets: z.array(ProviderQuotaProbeTargetSchema).default([]),
});

export const ServerListSkillsRequestMessageSchema = z.object({
  type: z.literal('list_skills_request'),
  requestId: z.string().min(1),
});

export const ServerNpxSkillInstallRequestMessageSchema = z.object({
  type: z.literal('npx_skill_install_request'),
  requestId: z.string().min(1),
  args: z.array(z.string().min(1)).min(1).max(64),
  timeoutMs: z.number().int().positive().max(300_000).optional(),
});
export type ServerNpxSkillInstallRequestMessage = z.infer<
  typeof ServerNpxSkillInstallRequestMessageSchema
>;

export const ServerNpxSkillHarvestRequestMessageSchema = z.object({
  type: z.literal('npx_skill_harvest_request'),
  requestId: z.string().min(1),
  stagingId: z.string().min(1).max(128),
  cleanup: z.boolean().optional(),
});
export type ServerNpxSkillHarvestRequestMessage = z.infer<
  typeof ServerNpxSkillHarvestRequestMessageSchema
>;

export const SkillAssetSyncPackageSchema = z.object({
  slug: z.string().min(1).max(120),
  files: CompanionFilesArraySchema,
});
export type SkillAssetSyncPackage = z.infer<typeof SkillAssetSyncPackageSchema>;

export const ServerSkillsSyncAssetsMessageSchema = z.object({
  type: z.literal('skills_sync_assets'),
  packages: z.array(SkillAssetSyncPackageSchema).default([]),
  removeSlugs: z.array(z.string().min(1).max(120)).optional(),
});
export type ServerSkillsSyncAssetsMessage = z.infer<
  typeof ServerSkillsSyncAssetsMessageSchema
>;

export const ServerPrepareBranchMessageSchema = z.object({
  type: z.literal('prepare_branch'),
  requestId: z.string().min(1),
  sessionId: z.string().min(1),
  worktreePath: z.string().min(1),
  repoRemoteUrl: z.string().min(1).optional(),
  repoLocalPath: z.string().min(1).optional(),
  baseBranch: z.string().min(1),
  newBranchName: z.string().min(1),
  previousBranchName: z.string().min(1).optional(),
  githubPat: z.string().min(1).optional(),
  requiredLabels: z.array(RunnerLabelSchema).optional(),
  useWorktrees: z.boolean().optional(),
});

export const ServerUpdateRunnerMessageSchema = z.object({
  type: z.literal('update_runner'),
  requestId: z.string().min(1),
  targetVersion: z.string().min(1),
  downloadUrl: z.string().url(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/i),
  force: z.boolean().optional(),
});

export const ServerClearUpdateResultMessageSchema = z.object({
  type: z.literal('clear_update_result'),
});

export const ServerSyncRunnerStateMessageSchema = z.object({
  type: z.literal('sync_runner_state'),
  agentExecution: z.boolean().optional(),
  labels: z.array(RunnerLabelSchema).optional(),
});

/**
 * Fleet-wide default settings pushed from the server's `system_settings`
 * store. This is the FULL centrally managed set, not a delta: runners apply
 * every present field (overriding their boot-time env default) and revert any
 * previously applied key that is absent from the payload back to its boot
 * value. Resetting a server-side override therefore propagates to connected
 * runners without a restart; an empty object means "nothing is centrally
 * managed" and reverts every fleet-pushed key.
 */
export const RunnerFleetDefaultsSchema = z.object({
  worktreeTtlHours: z.number().min(0).max(8760).optional(),
  worktreeGcIntervalMs: z.number().int().min(0).max(86_400_000).optional(),
  heartbeatIntervalMs: z.number().int().min(5_000).max(120_000).optional(),
  gitAuthorName: z.string().trim().min(1).max(128).optional(),
  gitAuthorEmail: z.string().trim().min(1).max(128).optional(),
  autoManageHarnesses: z.boolean().optional(),
  harnessUpdateIntervalHours: z.number().min(0).max(720).optional(),
  playwrightIdleTimeoutMs: z
    .number()
    .int()
    .min(60_000)
    .max(14_400_000)
    .optional(),
});
export type RunnerFleetDefaults = z.infer<typeof RunnerFleetDefaultsSchema>;

export const ServerUpdateRunnerConfigMessageSchema = z.object({
  type: z.literal('update_runner_config'),
  maxConcurrentTurns: RunnerMaxConcurrentTurnsSchema.optional(),
  fleetDefaults: RunnerFleetDefaultsSchema.optional(),
});
export type ServerUpdateRunnerConfigMessage = z.infer<
  typeof ServerUpdateRunnerConfigMessageSchema
>;

export const ServerStrataControlMessageSchema = z.object({
  type: z.literal('strata_control'),
  requestId: z.string().min(1),
  action: StrataControlActionSchema,
  preset: z.string().min(1).max(64).optional(),
  model: z.string().trim().min(1).max(256).optional(),
  instanceId: z.string().min(1).max(64).optional(),
  reason: StrataControlReasonSchema.optional(),
  force: z.boolean().optional(),
});

export const ServerStrataConfigUpdateMessageSchema = z.object({
  type: z.literal('strata_config_update'),
  requestId: z.string().min(1),
  autoStartEnabled: z.boolean().optional(),
  idleStopMinutes: z.number().int().min(0).max(1440).optional(),
  preset: z.string().min(1).max(64).optional(),
  model: z.string().trim().min(1).max(256).nullable().optional(),
  contextTokens: z.number().int().min(1024).max(2_097_152).nullable().optional(),
  dataDir: z.string().trim().min(1).max(512).nullable().optional(),
  switchOnRequest: z.boolean().optional(),
  instanceId: z.string().min(1).max(64).optional(),
});

export const ServerStrataCatalogRequestMessageSchema = z.object({
  type: z.literal('strata_catalog_request'),
  requestId: z.string().min(1),
  instanceId: z.string().min(1).max(64).optional(),
});
export type ServerStrataCatalogRequestMessage = z.infer<
  typeof ServerStrataCatalogRequestMessageSchema
>;

export const ServerStrataLogsRequestMessageSchema = z.object({
  type: z.literal('strata_logs_request'),
  requestId: z.string().min(1),
  instanceId: z.string().min(1).max(64).optional(),
  maxLines: z.number().int().min(1).max(1000).optional(),
});
export type ServerStrataLogsRequestMessage = z.infer<
  typeof ServerStrataLogsRequestMessageSchema
>;

export const ServerStrataInstallModelMessageSchema = z.object({
  type: z.literal('strata_install_model'),
  requestId: z.string().min(1),
  instanceId: z.string().min(1).max(64).optional(),
  family: z.string().trim().min(1).max(128),
  model: z.string().trim().min(1).max(256),
  contextTokens: z.number().int().min(1024).max(2_097_152).optional(),
  vision: z.enum(['yes', 'no', 'gpu', 'cpu']).optional(),
  kv: z.string().trim().min(1).max(32).optional(),
  dataDir: z.string().trim().min(1).max(512).optional(),
  gpu: z.number().int().nonnegative().optional(),
  gpus: z.string().trim().min(1).max(128).optional(),
});
export type ServerStrataInstallModelMessage = z.infer<
  typeof ServerStrataInstallModelMessageSchema
>;

export const ServerStrataRemoveModelMessageSchema = z.object({
  type: z.literal('strata_remove_model'),
  requestId: z.string().min(1),
  instanceId: z.string().min(1).max(64).optional(),
  model: z.string().trim().min(1).max(256),
  deleteFiles: z.boolean().optional(),
});
export type ServerStrataRemoveModelMessage = z.infer<
  typeof ServerStrataRemoveModelMessageSchema
>;

export const ServerStrataCancelJobMessageSchema = z.object({
  type: z.literal('strata_cancel_job'),
  requestId: z.string().min(1),
  instanceId: z.string().min(1).max(64).optional(),
  jobId: z.string().min(1).optional(),
});
export type ServerStrataCancelJobMessage = z.infer<typeof ServerStrataCancelJobMessageSchema>;

export const ServerStrataPrepareModelExportMessageSchema = z.object({
  type: z.literal('strata_prepare_model_export'),
  requestId: z.string().min(1),
  instanceId: z.string().min(1).max(64).optional(),
  model: z.string().trim().min(1).max(256),
});
export type ServerStrataPrepareModelExportMessage = z.infer<
  typeof ServerStrataPrepareModelExportMessageSchema
>;

export const ServerStrataCloseModelExportMessageSchema = z.object({
  type: z.literal('strata_close_model_export'),
  instanceId: z.string().min(1).max(64).optional(),
  exportId: z.string().min(1),
});
export type ServerStrataCloseModelExportMessage = z.infer<
  typeof ServerStrataCloseModelExportMessageSchema
>;

export const ServerStrataPullModelMessageSchema = z.object({
  type: z.literal('strata_pull_model'),
  requestId: z.string().min(1),
  instanceId: z.string().min(1).max(64).optional(),
  model: z.string().trim().min(1).max(256),
  sourceRunnerId: z.string().min(1),
  sourceHostname: z.string().min(1),
  sourceUrls: z.array(z.string().min(1)).min(1),
  token: z.string().min(1),
  sourceDataDir: z.string().min(1),
  targetDataDir: z.string().trim().min(1).max(512).optional(),
  totalBytes: z.number().nonnegative(),
  files: z.array(StrataExportFileEntrySchema).min(1),
});
export type ServerStrataPullModelMessage = z.infer<typeof ServerStrataPullModelMessageSchema>;

// ---------------------------------------------------------------------------
// Strata inference proxy + telemetry tunnel messages
// ---------------------------------------------------------------------------

/** Server -> runner: tunnel one HTTP request to a loopback-only Strata instance. */
export const ServerStrataHttpRequestMessageSchema = z.object({
  type: z.literal('strata_http_request'),
  requestId: z.string().min(1),
  instanceId: z.string().min(1).max(64),
  method: z.string().min(1).max(16),
  /** Path + query only (e.g. `/v1/chat/completions`); forwarded verbatim. */
  path: z.string().min(1),
  headers: z.record(z.string(), z.string()).default({}),
  /** Request body as base64 (omitted for bodyless requests). */
  bodyBase64: z.string().optional(),
  timeoutMs: z.number().int().positive().optional(),
});
export type ServerStrataHttpRequestMessage = z.infer<typeof ServerStrataHttpRequestMessageSchema>;

/** Server -> runner: abort an in-flight tunneled Strata HTTP request. */
export const ServerStrataHttpAbortMessageSchema = z.object({
  type: z.literal('strata_http_abort'),
  requestId: z.string().min(1),
});
export type ServerStrataHttpAbortMessage = z.infer<typeof ServerStrataHttpAbortMessageSchema>;

/** Server -> runner: start/stop high-frequency telemetry streaming for an instance. */
export const ServerStrataTelemetrySubscribeMessageSchema = z.object({
  type: z.literal('strata_telemetry_subscribe'),
  requestId: z.string().min(1),
  instanceId: z.string().min(1).max(64),
  enabled: z.boolean(),
  intervalMs: z.number().int().min(500).max(30_000).optional(),
});
export type ServerStrataTelemetrySubscribeMessage = z.infer<
  typeof ServerStrataTelemetrySubscribeMessageSchema
>;

export const ServerBenchmarkVerifyMessageSchema = z.object({
  type: z.literal('benchmark_verify'),
  requestId: z.string().min(1),
  sessionId: z.string().min(1),
  worktreePath: z.string().min(1),
  command: z.string().min(1),
  timeoutMs: z.number().int().positive().default(120_000),
});
export type ServerBenchmarkVerifyMessage = z.infer<typeof ServerBenchmarkVerifyMessageSchema>;

export const ServerBenchmarkCaptureMessageSchema = z.object({
  type: z.literal('benchmark_capture'),
  requestId: z.string().min(1),
  htmlContent: z.string().optional(),
  worktreePath: z.string().optional(),
  artifactFilePath: z.string().optional(),
  probe: BenchmarkCaptureConfigSchema.optional(),
  timeoutMs: z.number().int().positive().default(30_000),
});
export type ServerBenchmarkCaptureMessage = z.infer<typeof ServerBenchmarkCaptureMessageSchema>;

export const AuthVaultBundleScopeRefSchema = z.object({
  scopeType: AuthVaultScopeTypeSchema,
  scopeKey: z.string().min(1),
  cliProfile: z.string().default(''),
});
export type AuthVaultBundleScopeRef = z.infer<typeof AuthVaultBundleScopeRefSchema>;

export const ServerAuthVaultSyncMessageSchema = z.object({
  type: z.literal('auth_vault_sync'),
  requestId: z.string().min(1).optional(),
  upserts: z.array(AuthVaultBundlePayloadSchema).default([]),
  deletes: z.array(AuthVaultBundleScopeRefSchema).default([]),
  /** Companion bundle keys for which this runner is the elected periodic refresh authority. */
  authoritativeKeys: z.array(z.string().min(1)).optional(),
});
export type ServerAuthVaultSyncMessage = z.infer<typeof ServerAuthVaultSyncMessageSchema>;

export const AuthVaultCaptureTargetSchema = z.object({
  scopeType: AuthVaultScopeTypeSchema,
  scopeKey: z.string().min(1),
  cliProfile: z.string().default(''),
  stateDirs: z.array(z.string().min(1)).optional(),
  /** Prefer reading the runner's live native login directory (`'native'`) vs vault (`'vault'`). */
  forceSource: z.enum(['native', 'vault']).optional(),
});
export type AuthVaultCaptureTarget = z.infer<typeof AuthVaultCaptureTargetSchema>;

export const ServerAuthVaultCaptureRequestMessageSchema = z.object({
  type: z.literal('auth_vault_capture_request'),
  requestId: z.string().min(1),
  targets: z.array(AuthVaultCaptureTargetSchema).optional(),
});
export type ServerAuthVaultCaptureRequestMessage = z.infer<
  typeof ServerAuthVaultCaptureRequestMessageSchema
>;

export const ServerClearMemoryMessageSchema = z.object({
  type: z.literal('clear_memory'),
  requestId: z.string().min(1),
  mode: ClearMemoryModeSchema.default('aggressive'),
  unloadStrata: z.boolean().default(false),
});
export type ServerClearMemoryMessage = z.infer<typeof ServerClearMemoryMessageSchema>;

/**
 * Fire-and-forget request to tear down the runner-managed persistent
 * Playwright browser (and its Chromium process tree) for a computer-use
 * session. Sent when the session is archived or deleted, and from the manual
 * "Close Browser" API. No ack is expected.
 */
export const ServerCloseBrowserSessionMessageSchema = z.object({
  type: z.literal('close_browser_session'),
  sessionId: z.string().min(1),
});
export type ServerCloseBrowserSessionMessage = z.infer<
  typeof ServerCloseBrowserSessionMessageSchema
>;

export const ServerSyncHarnessesMessageSchema = z.object({
  type: z.literal('sync_harnesses'),
  requestId: z.string().min(1),
  mode: HarnessSyncModeSchema.default('update_all'),
  harnesses: z.array(HarnessTypeSchema).optional(),
  companionIds: z.array(z.string().min(1)).optional(),
  force: z.boolean().default(false),
});
export type ServerSyncHarnessesMessage = z.infer<typeof ServerSyncHarnessesMessageSchema>;

export const ServerRepoListFilesRequestMessageSchema = z.object({
  type: z.literal('repo_list_files_request'),
  requestId: z.string().min(1),
  repoSlug: z.string().min(1),
  cloneUrl: z.string().min(1),
  defaultBranch: z.string().min(1).default('main'),
  githubPat: z.string().nullable().optional(),
  path: z.string().optional(),
  ref: z.string().optional(),
  maxDepth: z.number().int().min(1).max(10).optional(),
  maxEntries: z.number().int().min(1).max(2000).optional(),
});
export type ServerRepoListFilesRequestMessage = z.infer<
  typeof ServerRepoListFilesRequestMessageSchema
>;

export const ServerRepoReadFileRequestMessageSchema = z.object({
  type: z.literal('repo_read_file_request'),
  requestId: z.string().min(1),
  repoSlug: z.string().min(1),
  cloneUrl: z.string().min(1),
  defaultBranch: z.string().min(1).default('main'),
  githubPat: z.string().nullable().optional(),
  path: z.string().min(1),
  ref: z.string().optional(),
  startLine: z.number().int().positive().optional(),
  endLine: z.number().int().positive().optional(),
  maxBytes: z.number().int().positive().max(524_288).optional(),
});
export type ServerRepoReadFileRequestMessage = z.infer<
  typeof ServerRepoReadFileRequestMessageSchema
>;

export const ServerSecurityScanRequestMessageSchema = z.object({
  type: z.literal('security_scan_request'),
  scanId: z.string().min(1),
  projectId: z.string().min(1),
  repoId: z.string().min(1).nullable().optional(),
  cloneUrl: z.string().min(1),
  baseBranch: z.string().min(1).default('main'),
  githubPat: z.string().nullable().optional(),
  scanners: z.array(z.enum(['vuln', 'secret', 'misconfig'])).default(['vuln', 'secret', 'misconfig']),
});
export type ServerSecurityScanRequestMessage = z.infer<
  typeof ServerSecurityScanRequestMessageSchema
>;

export const ServerToRunnerMessageSchema = z
  .discriminatedUnion('type', [
    ServerDispatchTurnMessageSchema,
    ServerCancelTurnMessageSchema,
    ServerRequestDiffMessageSchema,
    ServerRequestWorktreeCleanupMessageSchema,
    ServerRequestShipActionMessageSchema,
    ServerTerminalOpenMessageSchema,
    ServerTerminalInputMessageSchema,
    ServerTerminalCloseMessageSchema,
    ServerCliAuthStatusRequestMessageSchema,
    ServerSyncCompanionsMessageSchema,
    ServerSyncProviderProbesMessageSchema,
    ServerInstallCompanionMessageBaseSchema,
    ServerDiscoverModelsRequestMessageSchema,
    ServerProviderQuotaRequestMessageSchema,
    ServerListSkillsRequestMessageSchema,
    ServerTestMcpServerRequestMessageSchema,
    ServerNpxSkillInstallRequestMessageSchema,
    ServerNpxSkillHarvestRequestMessageSchema,
    ServerSkillsSyncAssetsMessageSchema,
    ServerPrepareBranchMessageSchema,
    ServerUpdateRunnerMessageSchema,
    ServerClearUpdateResultMessageSchema,
    ServerSyncRunnerStateMessageSchema,
    ServerUpdateRunnerConfigMessageSchema,
    ServerStrataControlMessageSchema,
    ServerStrataConfigUpdateMessageSchema,
    ServerStrataCatalogRequestMessageSchema,
    ServerStrataLogsRequestMessageSchema,
    ServerStrataInstallModelMessageSchema,
    ServerStrataRemoveModelMessageSchema,
    ServerStrataCancelJobMessageSchema,
    ServerStrataPrepareModelExportMessageSchema,
    ServerStrataCloseModelExportMessageSchema,
    ServerStrataPullModelMessageSchema,
    ServerStrataHttpRequestMessageSchema,
    ServerStrataHttpAbortMessageSchema,
    ServerStrataTelemetrySubscribeMessageSchema,
    ServerBenchmarkVerifyMessageSchema,
    ServerBenchmarkCaptureMessageSchema,
    ServerAuthVaultSyncMessageSchema,
    ServerAuthVaultCaptureRequestMessageSchema,
    ServerClearMemoryMessageSchema,
    ServerSyncHarnessesMessageSchema,
    ServerCloseBrowserSessionMessageSchema,
    ServerSecurityScanRequestMessageSchema,
    ServerRepoListFilesRequestMessageSchema,
    ServerRepoReadFileRequestMessageSchema,
  ])
  .superRefine((msg, ctx) => {
    if (
      msg.type === 'install_companion' &&
      !msg.installCommand?.trim() &&
      !msg.installCommandWindows?.trim()
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'install_companion requires installCommand or installCommandWindows',
      });
    }
  });

export type ServerToRunnerMessage = z.infer<typeof ServerToRunnerMessageSchema>;
export type ServerToRunnerMessageType = ServerToRunnerMessage['type'];
