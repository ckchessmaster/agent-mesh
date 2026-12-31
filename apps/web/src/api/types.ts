import type {
  AgenticConfig,
  AgenticPrompt,
  ApiKey,
  ArtifactKind,
  Attachment,
  AttentionQueueItem,
  AnalyticsPhaseBucket,
  AnalyticsRange,
  CostTierPhaseBucket,
  DashboardActiveSession,
  DashboardActiveShip,
  DashboardActiveShipReview,
  DashboardAnalyticsResponse,
  ModelPhaseCell,
  ModelShipQuality,
  DashboardOverviewResponse,
  DashboardRecentShip,
  DashboardReadyToShipSession,
  DashboardCompletedSession,
  DashboardSecurityProjectSummary,
  DashboardShippingBreakdown,
  ScanAllSecurityResponse,
  BenchmarkArtifactKind,
  BenchmarkCaptureConfig,
  BenchmarkCaptureStep,
  BenchmarkCellArtifact,
  BenchmarkCellDto,
  BenchmarkCellStatus,
  BenchmarkComparativeRanking,
  BenchmarkComparativeRankingEntry,
  BenchmarkConfigSnapshot,
  BenchmarkConsoleEntry,
  BenchmarkDiffSummary,
  BenchmarkHumanReview,
  BenchmarkJudgeCriterionScore,
  BenchmarkJudgeResult,
  BenchmarkMetrics,
  BenchmarkMode,
  BenchmarkPreset,
  BenchmarkRubricCriterion,
  BenchmarkRunDto,
  BenchmarkRunStatus,
  BenchmarkRunSummary,
  BenchmarkScreenshot,
  BenchmarkStreamEvent,
  BenchmarkSuiteDto,
  BenchmarkTarget,
  BenchmarkTargetAggregate,
  BenchmarkVerifyOutput,
  CiStatus,
  CostTier,
  ClearMemoryInput,
  ClearMemoryMode,
  ClearMemoryResult,
  ClearRunnerMemoryResponse,
  CliCompanion,
  CliHarnessAuthStatus,
  CompanionAuthStatus,
  CreateApiKeyInput,
  CreateApiKeyResponse,
  CreateBenchmarkRunInput,
  CreateBenchmarkSuiteInput,
  CreateCustomSkillInput,
  CreateMcpKeyInput,
  CreateMcpKeyResponse,
  CreateMcpOAuthClientInput,
  CreateMcpOAuthClientResponse,
  AuthentikGroup,
  McpOAuthClient,
  McpOAuthClientsStatus,
  UpdateMcpOAuthClientInput,
  CreateMcpServerInput,
  CreateMemoryInput,
  CreateRunnerTokenResponse,
  CustomSkill,
  CustomSkillModeHint,
  CustomSkillTriggerMode,
  HarvestedSkillCandidate,
  DiscoveredModel,
  FleetHarnessSyncResponse,
  FleetHarnessSyncRunnerResult,
  GitFileChange,
  HarnessSyncItemState,
  HarnessSyncItemStatus,
  HarnessSyncMode,
  HarnessType,
  InferenceConfig,
  InferencePrompt,
  InstallCompanionInput,
  InstallCompanionRunnerResult,
  JudgeConfig,
  MemoryCategory,
  MemoryDto,
  MemoryScope,
  MemorySearchQuery,
  MemorySource,
  McpKey,
  McpKeyPermissionPreset,
  McpKeyScope,
  McpServerDto,
  McpServerEntryDto,
  McpServerEntryKind,
  McpServerScope,
  McpServerToolInfo,
  McpTransport,
  MessageActivityItem,
  MessageRole,
  ProjectContextSelection,
  ProjectLink,
  ProviderHealthState,
  ProviderKind,
  ProviderQuotaSnapshot,
  ProviderQuotaUnit,
  ProviderQuotaWindow,
  QuotaConfig,
  ReleaseBump,
  RetryShipInput,
  RoutingTier,
  RunnerGpuInfo,
  RunnerHarnessSyncState,
  RunnerHarnessSyncStatus,
  RunnerInfo,
  RunnerLatestReleaseResponse,
  RunnerReleaseAsset,
  RunnerReleaseInfo,
  RunnerRole,
  RunnerStartupStage,
  RunnerStartupStatus,
  RunnerStrataBindStatus,
  RunnerStrataInstanceStatus,
  RunnerStrataState,
  RunnerStrataStatus,
  RunnerToken,
  RunnerUpdateState,
  RunnerUpdateStatus,
  RunnerWorkloadMode,
  ScheduleWindow,
  SessionContextUsage,
  SessionKind,
  SessionMode,
  SessionPhase,
  SessionStatus,
  ShipPipelineDetails,
  ShipPipelineJob,
  ShipPolicy,
  ShipPolicyMode,
  ShipReleaseWorkflowState,
  ShipRunStatus,
  ShipWorkflowRun,
  ShipWorkflowStep,
  SkillInfo,
  SkillPackage,
  SkillScope,
  SkillSource,
  StrataCatalogFamily,
  StrataCatalogModel,
  StrataCatalogResponse,
  StrataControlAction,
  StrataControlInput,
  StrataControlResponse,
  StrataDiskFreeEntry,
  StrataInstalledModel,
  StrataInstallJobKind,
  StrataInstallJobState,
  StrataInstallJobStatus,
  StrataRequestRecord,
  StrataTelemetrySample,
  PatchSystemSettingsInput,
  ResetSystemSettingsInput,
  SystemSettingKey,
  SystemSettingSection,
  SystemSettingSource,
  SystemSettingsLockedEntry,
  SystemSettingsOverrides,
  SystemSettingsResponse,
  SystemSettingsValues,
  TestMcpServerResult,
  ThinkingLevel,
  ToolEvent,
  TriggerBenchmarkCaptureInput,
  TriggerBenchmarkJudgeInput,
  TriggerHarnessSyncInput,
  TriggerHarnessSyncResponse,
  TriggerRunnerUpdateInput,
  TriggerRunnerUpdateResponse,
  UpdateBenchmarkReviewInput,
  UpdateBenchmarkSuiteInput,
  UpdateApiKeyInput,
  UpdateApiKeyResponse,
  UpdateMcpKeyInput,
  UpdateCustomSkillInput,
  UpdateMcpServerInput,
  UpdateMemoryInput,
  UpdateRunnerStrataConfigInput,
  UpdateRunnerStrataConfigResponse,
} from '@agentmesh/shared';

export type {
  AgenticConfig,
  AnalyticsPhaseBucket,
  AnalyticsRange,
  AttentionQueueItem,
  CostTier,
  CostTierPhaseBucket,
  DashboardActiveSession,
  DashboardActiveShip,
  DashboardActiveShipReview,
  DashboardAnalyticsResponse,
  ModelPhaseCell,
  ModelShipQuality,
  DashboardOverviewResponse,
  DashboardRecentShip,
  DashboardReadyToShipSession,
  DashboardCompletedSession,
  DashboardSecurityProjectSummary,
  DashboardShippingBreakdown,
  ScanAllSecurityResponse,
  AgenticPrompt,
  ApiKey,
  BenchmarkArtifactKind,
  BenchmarkCaptureConfig,
  BenchmarkCaptureStep,
  BenchmarkCellArtifact,
  BenchmarkCellDto,
  BenchmarkCellStatus,
  BenchmarkComparativeRanking,
  BenchmarkComparativeRankingEntry,
  BenchmarkConfigSnapshot,
  BenchmarkConsoleEntry,
  BenchmarkDiffSummary,
  BenchmarkHumanReview,
  BenchmarkJudgeCriterionScore,
  BenchmarkJudgeResult,
  BenchmarkMetrics,
  BenchmarkMode,
  BenchmarkPreset,
  BenchmarkRubricCriterion,
  BenchmarkRunDto,
  BenchmarkRunStatus,
  BenchmarkRunSummary,
  BenchmarkScreenshot,
  BenchmarkStreamEvent,
  BenchmarkSuiteDto,
  BenchmarkTarget,
  BenchmarkTargetAggregate,
  BenchmarkVerifyOutput,
  ClearMemoryInput,
  ClearMemoryMode,
  ClearMemoryResult,
  ClearRunnerMemoryResponse,
  CliHarnessAuthStatus,
  CompanionAuthStatus,
  CreateApiKeyInput,
  CreateApiKeyResponse,
  CreateBenchmarkRunInput,
  CreateBenchmarkSuiteInput,
  InferenceConfig,
  InferencePrompt,
  JudgeConfig,
  TriggerBenchmarkCaptureInput,
  TriggerBenchmarkJudgeInput,
  UpdateApiKeyInput,
  UpdateApiKeyResponse,
  UpdateMcpKeyInput,
  UpdateBenchmarkReviewInput,
  UpdateBenchmarkSuiteInput,
  CreateCustomSkillInput,
  CreateMcpKeyInput,
  CreateMcpKeyResponse,
  CreateMcpOAuthClientInput,
  CreateMcpOAuthClientResponse,
  AuthentikGroup,
  McpOAuthClient,
  McpOAuthClientsStatus,
  UpdateMcpOAuthClientInput,
  CreateMcpServerInput,
  CreateMemoryInput,
  CreateRunnerTokenResponse,
  CustomSkill,
  CustomSkillModeHint,
  CustomSkillTriggerMode,
  HarvestedSkillCandidate,
  DiscoveredModel,
  FleetHarnessSyncResponse,
  FleetHarnessSyncRunnerResult,
  McpKey,
  McpKeyPermissionPreset,
  McpKeyScope,
  McpServerDto,
  McpServerEntryDto,
  McpServerEntryKind,
  McpServerScope,
  McpServerToolInfo,
  McpTransport,
  HarnessSyncItemState,
  HarnessSyncItemStatus,
  HarnessSyncMode,
  HarnessType,
  InstallCompanionInput,
  InstallCompanionRunnerResult,
  MemoryCategory,
  MemoryDto,
  MemoryScope,
  MemorySearchQuery,
  MemorySource,
  ProjectContextSelection,
  ProjectLink,
  ProviderKind,
  RetryShipInput,
  RunnerGpuInfo,
  RunnerHarnessSyncState,
  RunnerHarnessSyncStatus,
  RunnerInfo,
  RunnerLatestReleaseResponse,
  RunnerReleaseAsset,
  RunnerReleaseInfo,
  RunnerRole,
  RunnerStartupStage,
  RunnerStartupStatus,
  RunnerStrataBindStatus,
  RunnerStrataInstanceStatus,
  RunnerStrataState,
  RunnerStrataStatus,
  RunnerToken,
  RunnerUpdateState,
  RunnerUpdateStatus,
  RunnerWorkloadMode,
  SessionContextUsage,
  ShipPipelineDetails,
  ShipPipelineJob,
  ShipReleaseWorkflowState,
  ShipWorkflowRun,
  ShipWorkflowStep,
  SkillInfo,
  SkillPackage,
  SkillScope,
  SkillSource,
  StrataCatalogFamily,
  StrataCatalogModel,
  StrataCatalogResponse,
  StrataControlAction,
  StrataControlInput,
  StrataControlResponse,
  StrataDiskFreeEntry,
  StrataInstalledModel,
  StrataInstallJobKind,
  StrataInstallJobState,
  StrataInstallJobStatus,
  StrataRequestRecord,
  StrataTelemetrySample,
  PatchSystemSettingsInput,
  ResetSystemSettingsInput,
  SystemSettingKey,
  SystemSettingSection,
  SystemSettingSource,
  SystemSettingsLockedEntry,
  SystemSettingsOverrides,
  SystemSettingsResponse,
  SystemSettingsValues,
  TestMcpServerResult,
  TriggerHarnessSyncInput,
  TriggerHarnessSyncResponse,
  TriggerRunnerUpdateInput,
  TriggerRunnerUpdateResponse,
  UpdateCustomSkillInput,
  UpdateMcpServerInput,
  UpdateMemoryInput,
  UpdateRunnerStrataConfigInput,
  UpdateRunnerStrataConfigResponse,
};

// Runtime metadata for the global Settings view (sections, key groupings,
// and code defaults shown as helper text fallbacks).
export {
  SYSTEM_SETTINGS_SECTIONS,
  SYSTEM_SETTING_KEYS,
  SYSTEM_SETTING_KEYS_BY_SECTION,
  SYSTEM_SETTING_DEFAULTS,
} from '@agentmesh/shared';

export type RunnerDto = RunnerInfo;
export type RunnerTokenDto = RunnerToken;
export type ApiKeyDto = ApiKey;

/** Inbound MCP key (`amm_...`) for the stateless Streamable HTTP `/mcp` endpoint. */
export type McpKeyDto = McpKey;
export type McpOAuthClientDto = McpOAuthClient;

/** A Strata instance reported by a connected runner (fleet overview card). */
export interface StrataInstanceDto extends RunnerStrataInstanceStatus {
  runnerId: string;
  hostname: string;
}

/** Rolling telemetry snapshot for one Strata instance (monitor detail). */
export interface StrataTelemetrySnapshot {
  runnerId: string;
  instanceId: string;
  samples: StrataTelemetrySample[];
  requests: StrataRequestRecord[];
}

export interface StrataInstallModelInput {
  family: string;
  model: string;
  contextTokens?: number;
  vision?: 'yes' | 'no' | 'gpu' | 'cpu';
  kv?: string;
  dataDir?: string;
  gpu?: number;
  gpus?: string;
}

export interface SkillsListResponse {
  runnerOnline: boolean;
  runnerError?: string | null;
  npxSkillInstallAvailable?: boolean;
  packages?: SkillPackage[];
  skills: SkillInfo[];
}

// ---- MCP Servers ----

export interface McpServersListResponse {
  servers: McpServerDto[];
}

export interface McpServerResponse {
  server: McpServerDto;
}

export interface TestMcpServerResponse {
  result: TestMcpServerResult;
}

export interface NpxSkillPreviewResponse {
  command: string;
  packageName: string;
  args: string[];
  ok: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
  skills: HarvestedSkillCandidate[];
  error?: string | null;
}

export interface NpxSkillCommitInput {
  command: string;
  packageName?: string;
  projectId?: string | null;
  defaultTriggerMode?: CustomSkillTriggerMode;
  selectedSkills: HarvestedSkillCandidate[];
}

export interface NpxSkillCommitResponse {
  package: SkillPackage;
  skills: CustomSkill[];
  skillInfos: SkillInfo[];
  addedCount: number;
  updatedCount: number;
  removedCount: number;
}

export interface NpxSkillPackageUpdateResponse {
  package: SkillPackage;
  addedCount: number;
  updatedCount: number;
  removedCount: number;
  skills: CustomSkill[];
  stdout?: string;
  stderr?: string;
}

export interface NpxSkillInstallWsParams {
  command: string;
  cols?: number;
  rows?: number;
}

export type WorkHoursOverride = 'auto' | 'force_on' | 'force_off';

export interface PublicAuthConfig {
  authEnabled: boolean;
  oidcEnabled: boolean;
  oidcAuthority: string | null;
  oidcClientId: string | null;
  staticApiKeyEnabled: boolean;
  devBypass: boolean;
  // Optional compatibility aliases
  issuer?: string | null;
  clientId?: string | null;
  staticKeyEnabled?: boolean;
}

export interface AuthenticatedUser {
  subject: string;
  authMethod: 'static_api_key' | 'oidc_jwt' | 'dev_bypass';
  email?: string;
  name?: string;
  scopes?: string[];
}

export interface HealthResponse {
  status: string;
  service: string;
  harnesses: HarnessType[];
  uptimeSeconds: number;
}

export interface ReleaseConfig {
  bump?: ReleaseBump;
  tagPrefix?: string;
  createGithubRelease?: boolean;
  releaseBranch?: string;
  changelogPath?: string;
}

export type GitHubPatMode = 'default' | 'specific' | 'none';

export interface GitHubPatDto {
  id: string;
  name: string;
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface CreateGitHubPatInput {
  name: string;
  token: string;
  isDefault?: boolean;
}

export interface UpdateGitHubPatInput {
  name?: string;
  token?: string;
  isDefault?: boolean;
}

export interface RepoDto {
  id: string;
  slug: string;
  name: string;
  cloneUrl: string;
  defaultBranch: string;
  githubPatId: string | null;
  githubPatMode: GitHubPatMode;
  hasGithubPat: boolean;
  defaultRoutingPreset: string | null;
  homelabNamespaces: string[];
  releaseConfig: ReleaseConfig;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectDto {
  id: string;
  slug: string;
  name: string;
  description: string;
  icon: string;
  color: string;
  instructions: string;
  links: ProjectLink[];
  defaultRoutingPreset: string | null;
  homelabNamespaces: string[];
  requiredLabels: string[];
  /** Default runner target inherited by new sessions (`null` = Auto routing). */
  preferredRunner: string | null;
  useWorktrees: boolean;
  securityScanEnabled: boolean;
  ephemeralDbEnabled?: boolean;
  ephemeralDbEnvVar?: string;
  pinned: boolean;
  archivedAt: string | null;
  repoIds: string[];
  sessionCount?: number;
  activeSessionCount?: number;
  openPrCount?: number;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectRepoDto extends RepoDto {
  isPrimary: boolean;
}

export interface ProjectFileDto {
  id: string;
  projectId: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  storageKey: string;
  url: string;
  sha256: string | null;
  createdAt: string;
}

export interface ProjectArtifactDto {
  id: string;
  projectId: string;
  name: string;
  kind: ArtifactKind;
  content: string;
  version: number;
  sourceSessionId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectEnvVarDto {
  id: string;
  projectId: string;
  key: string;
  isSecret: boolean;
  description: string | null;
  hasValue: boolean;
  valuePreview: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectDetailResponse {
  project: ProjectDto;
  repos: ProjectRepoDto[];
  files: ProjectFileDto[];
  artifacts: ProjectArtifactDto[];
  envVars: ProjectEnvVarDto[];
  usage: UsageRollupResult;
  shipRuns: ShipRunDto[];
  /**
   * Live per-file staging/upload cap in bytes (system settings `maxAttachmentBytes`).
   * Optional for backward compatibility with older servers; the UI falls back to
   * 25 MiB (26_214_400) when absent.
   */
  maxAttachmentBytes?: number;
}

export interface CreateProjectInput {
  name: string;
  slug?: string;
  description?: string;
  icon?: string;
  color?: string;
  instructions?: string;
  links?: ProjectLink[];
  defaultRoutingPreset?: string | null;
  homelabNamespaces?: string[];
  requiredLabels?: string[];
  /** `undefined` = server default (Auto); `null` = explicitly Auto. */
  preferredRunner?: string | null;
  useWorktrees?: boolean;
  ephemeralDbEnabled?: boolean;
  ephemeralDbEnvVar?: string;
  repoIds?: string[];
}

export interface UpdateProjectInput {
  name?: string;
  slug?: string;
  description?: string;
  icon?: string;
  color?: string;
  instructions?: string;
  links?: ProjectLink[];
  defaultRoutingPreset?: string | null;
  homelabNamespaces?: string[];
  requiredLabels?: string[];
  /** `null` clears the default back to Auto routing. */
  preferredRunner?: string | null;
  useWorktrees?: boolean;
  securityScanEnabled?: boolean;
  ephemeralDbEnabled?: boolean;
  ephemeralDbEnvVar?: string;
  pinned?: boolean;
  archivedAt?: string | null;
}

export interface SecuritySummary {
  critical: number;
  high: number;
  medium: number;
  low: number;
  unknown: number;
}

export interface SecurityScanDto {
  id: string;
  projectId: string;
  repoId: string | null;
  repoSlug?: string | null;
  runnerId: string | null;
  triggerType: 'scheduled' | 'manual';
  status: 'queued' | 'running' | 'completed' | 'failed';
  commitSha: string | null;
  scanner: string;
  scannerVersion: string | null;
  summaryJson: SecuritySummary | null;
  errorMessage: string | null;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
}

export interface SecurityFindingDto {
  id: string;
  projectId: string;
  repoId: string | null;
  repoSlug?: string | null;
  fingerprint: string;
  category: 'vuln' | 'secret' | 'misconfig';
  severity: 'critical' | 'high' | 'medium' | 'low' | 'unknown';
  status: 'open' | 'in_progress' | 'ignored' | 'resolved';
  ruleId: string;
  title: string;
  description: string | null;
  filePath: string | null;
  startLine: number | null;
  packageName: string | null;
  installedVer: string | null;
  fixedVer: string | null;
  redactedSnippet: string | null;
  lastScanId: string | null;
  sessionId: string | null;
  resolvedAt?: string | null;
  resolvedReason?: 'scan' | 'manual' | null;
  firstSeenAt: string;
  lastSeenAt: string;
}

export interface ProjectSecurityResponse {
  scans: SecurityScanDto[];
  findings: SecurityFindingDto[];
  openSummary: SecuritySummary;
}

export interface CreateRepoInput {
  slug?: string;
  name: string;
  cloneUrl: string;
  defaultBranch?: string;
  githubPatId?: string | null;
  githubPatMode?: GitHubPatMode;
  githubPat?: string | null;
  defaultRoutingPreset?: string | null;
  homelabNamespaces?: string[];
  releaseConfig?: ReleaseConfig;
}

export interface ProviderCredentialsInput {
  apiKey?: string;
  cliProfile?: string;
  env?: Record<string, string>;
}

export interface ProviderCredentialsUpdateInput {
  apiKey?: string | null;
  cliProfile?: string | null;
  env?: Record<string, string | null>;
  removeEnvKeys?: string[];
}

export interface ProviderAccountDto {
  id: string;
  name: string;
  kind?: ProviderKind;
  costTier?: CostTier;
  harnessType: HarnessType;
  baseUrl: string | null;
  modelId: string;
  commandPrefix?: string[];
  maxAutopilotContinues?: number | null;
  maxConcurrentTurns?: number | null;
  contextWindowTokens?: number | null;
  httpTimeoutMs?: number | null;
  /** Optional provider-scoped thinking / reasoning effort override. */
  thinkingLevel?: ThinkingLevel | null;
  fallbackProviderId?: string | null;
  /** For `kind: 'strata'` providers: runner hosting the Strata instance. */
  strataRunnerId?: string | null;
  /** For `kind: 'strata'` providers: Strata instance id on that runner. */
  strataInstanceId?: string | null;
  companionId?: string | null;
  hasCredentials: boolean;
  envKeys?: string[];
  scheduleJson: ScheduleWindow[];
  quotaConfigJson: QuotaConfig;
  healthState: ProviderHealthState;
  cooldownUntil: string | null;
  lastError: string | null;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface CreateProviderInput {
  id?: string;
  name: string;
  kind?: ProviderKind;
  costTier?: CostTier;
  harnessType: HarnessType;
  baseUrl?: string | null;
  modelId?: string;
  commandPrefix?: string[];
  maxAutopilotContinues?: number | null;
  maxConcurrentTurns?: number | null;
  contextWindowTokens?: number | null;
  httpTimeoutMs?: number | null;
  /** Optional provider-scoped thinking / reasoning effort override. */
  thinkingLevel?: ThinkingLevel | null;
  fallbackProviderId?: string | null;
  strataRunnerId?: string | null;
  strataInstanceId?: string | null;
  companionId?: string | null;
  credentials?: ProviderCredentialsInput | null;
  scheduleJson?: ScheduleWindow[];
  quotaConfigJson?: QuotaConfig;
  enabled?: boolean;
}

export interface UpdateProviderInput {
  name?: string;
  kind?: ProviderKind;
  costTier?: CostTier;
  harnessType?: HarnessType;
  baseUrl?: string | null;
  modelId?: string;
  commandPrefix?: string[];
  maxAutopilotContinues?: number | null;
  maxConcurrentTurns?: number | null;
  contextWindowTokens?: number | null;
  httpTimeoutMs?: number | null;
  /** Optional provider-scoped thinking / reasoning effort override. */
  thinkingLevel?: ThinkingLevel | null;
  fallbackProviderId?: string | null;
  strataRunnerId?: string | null;
  strataInstanceId?: string | null;
  companionId?: string | null;
  credentials?: ProviderCredentialsUpdateInput | null;
  scheduleJson?: ScheduleWindow[];
  quotaConfigJson?: QuotaConfig;
  healthState?: ProviderHealthState;
  cooldownUntil?: string | null;
  lastError?: string | null;
  enabled?: boolean;
}

export type CliCompanionDto = CliCompanion;

export interface CreateCliCompanionInput {
  name: string;
  binary: string;
  installCommand?: string | null;
  installCommandWindows?: string | null;
  requiredRunnerLabels?: string[];
  loginCommand?: string | null;
  authCheckCommand?: string | null;
  modelsCommand?: string | null;
  healthCheckCommand?: string | null;
  quotaCommand?: string | null;
  quotaRegex?: string | null;
  quotaLabel?: string | null;
  quotaUnit?: ProviderQuotaUnit | null;
  stateDirs?: string[];
  enabled?: boolean;
}

export interface UpdateCliCompanionInput {
  name?: string;
  binary?: string;
  installCommand?: string | null;
  installCommandWindows?: string | null;
  requiredRunnerLabels?: string[];
  loginCommand?: string | null;
  authCheckCommand?: string | null;
  modelsCommand?: string | null;
  healthCheckCommand?: string | null;
  quotaCommand?: string | null;
  quotaRegex?: string | null;
  quotaLabel?: string | null;
  quotaUnit?: ProviderQuotaUnit | null;
  stateDirs?: string[];
  enabled?: boolean;
}

export interface InstallCompanionResult {
  companionId: string;
  ok: boolean;
  skipped?: boolean;
  unreachable?: boolean;
  exitCode: number;
  output: string;
  error?: string | null;
  results?: InstallCompanionRunnerResult[];
}

export interface ProviderUsageStats {
  providerId: string;
  dailyTurns: number;
  weeklyTurns: number;
  dailyInputTokens: number;
  dailyOutputTokens: number;
  weeklyInputTokens: number;
  weeklyOutputTokens: number;
  dailyCostUsd: number;
  weeklyCostUsd: number;
  dailyFailovers: number;
  weeklyFailovers: number;
}

export interface QuotaEvaluationResult {
  softCapped: boolean;
  reason?: string;
  dailyTurns: number;
  weeklyTurns: number;
  dailyTurnSoftCap?: number;
  weeklyTurnSoftCap?: number;
  manualRemainingPct?: number;
}

export interface OpenRouterBalanceInfo {
  providerId: string;
  label?: string | null;
  usageUsd: number | null;
  limitUsd: number | null;
  remainingUsd: number | null;
  isFreeTier?: boolean;
  checkedAt: string;
  error?: string;
}

export interface ProviderStatusItem {
  provider: ProviderAccountDto;
  effectiveHealthState: ProviderHealthState;
  inCooldown: boolean;
  consecutive503Count: number;
  eligible: boolean;
  schedule: {
    eligible: boolean;
    reason?: string;
    nextChangeAt: string | null;
  };
  quota: QuotaEvaluationResult;
  usage: ProviderUsageStats;
  openRouterBalance: OpenRouterBalanceInfo | null;
  providerQuota?: ProviderQuotaSnapshot | null;
  concurrency?: {
    activeTurns: number;
    maxConcurrentTurns: number | null;
    queuedTurns: number;
  };
}

export type { ProviderQuotaSnapshot, ProviderQuotaWindow };

export interface ProviderStatusResponse {
  evaluatedAt: string;
  workHoursOverride: WorkHoursOverride;
  providers: ProviderStatusItem[];
}

export interface CliAuthStatusResponse {
  runnerOnline: boolean;
  runnerId?: string | null;
  statuses: CliHarnessAuthStatus[];
  companion?: CompanionAuthStatus | null;
  companions?: CompanionAuthStatus[];
  error: string | null;
}

export interface DiscoverModelsInput {
  kind?: ProviderKind;
  harnessType: HarnessType;
  baseUrl?: string | null;
  apiKey?: string;
  cliProfile?: string;
  accountId?: string;
  companionId?: string | null;
  strataRunnerId?: string | null;
  strataInstanceId?: string | null;
  runnerId?: string;
}

export interface DiscoverModelsResponse {
  runnerOnline: boolean;
  harness: HarnessType;
  models: DiscoveredModel[];
  requiresAuth: boolean;
  detail?: string | null;
  error?: string | null;
}

export interface CliLoginWsParams {
  harness?: HarnessType;
  target?: 'companion';
  companionId?: string;
  cliProfile?: string;
  runnerId?: string;
  reauthenticate?: boolean;
  cols?: number;
  rows?: number;
}

export interface RunnerAuthSyncSummary {
  runnerId: string;
  hostname: string;
  platform: string;
  role: string;
  authSyncEnabled: boolean;
  syncedKeys: string[];
  staleKeys: string[];
  appliedVersions?: Record<string, number>;
  syncErrors?: Record<string, string>;
  authoritativeKeys?: string[];
}

export interface AuthVaultListResponse {
  bundles: import('@agentmesh/shared').AuthVaultBundleMetadata[];
  runners: RunnerAuthSyncSummary[];
  authoritativeRunnerByKey?: Record<string, string | null>;
}

export interface CaptureAuthVaultResponse {
  runnerId: string;
  capturedCount: number;
  nonPortable: Array<{
    scopeType: 'harness' | 'companion';
    scopeKey: string;
    cliProfile: string;
    detail: string;
  }>;
  bundles: import('@agentmesh/shared').AuthVaultBundleMetadata[];
}

export interface SyncAuthVaultResponse {
  runnerIds: string[];
  bundleCount: number;
}

export interface RoutingTierTarget {
  providerId: string;
  modelId?: string;
}

export interface RoutingModeDefaults {
  plan: RoutingTier;
  chat: RoutingTier;
  /** Dedicated tier for attached PR Review sessions spawned by the Ship loop. */
  prReview: RoutingTier;
}

export interface FailoverConfig {
  allowCrossTierFallback: boolean;
  maxFailoverHops: number;
}

export type RoutingTiersMap = Record<RoutingTier, RoutingTierTarget[]>;

export interface RoutingPolicyDto {
  id: string;
  name: string;
  isDefault: boolean;
  tiers: RoutingTiersMap;
  modeDefaults: RoutingModeDefaults;
  failoverConfig: FailoverConfig;
  workHoursOverride: WorkHoursOverride;
  createdAt: string;
  updatedAt: string;
}

export interface UpdateRoutingPolicyInput {
  name?: string;
  tiers?: Partial<RoutingTiersMap>;
  modeDefaults?: Partial<RoutingModeDefaults>;
  failoverConfig?: Partial<FailoverConfig>;
  workHoursOverride?: WorkHoursOverride;
}

export interface UsageRollupBucket {
  key: string;
  turns: number;
  successTurns: number;
  failoverTurns: number;
  errorTurns: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  durationMs: number;
}

export interface UsageRollupResult {
  since: string | null;
  until: string | null;
  totals: Omit<UsageRollupBucket, 'key'>;
  byProvider: UsageRollupBucket[];
  byDay: UsageRollupBucket[];
  byPhase: UsageRollupBucket[];
}

export interface QueuedPromptItem {
  id: string;
  content: string;
  attachments?: Attachment[];
  createdAt: string;
}

export interface SessionDto {
  id: string;
  projectId: string | null;
  repoId: string | null;
  parentSessionId: string | null;
  /** Distinguishes user sessions from control-plane spawned child sessions. */
  sessionKind?: SessionKind;
  title: string;
  mode: SessionMode;
  phase: SessionPhase;
  status: SessionStatus;
  pinned: boolean;
  routingOverride: string | null;
  activeProviderId: string | null;
  nativeSessionMap: Record<string, string>;
  branchName: string | null;
  worktreePath: string | null;
  homelabContextEnabled: boolean;
  computerUse: boolean;
  memoryEnabled: boolean;
  requiredLabels: string[];
  /** Explicit runner target for this session (`null` = Auto). Source of truth once created. */
  preferredRunner: string | null;
  /** Runner that most recently ran a turn here; worktree changes are stranded when the target moves. */
  lastRunnerId: string | null;
  shipPolicy: Partial<ShipPolicy> | null;
  projectContextSelection: ProjectContextSelection;
  queuedPrompts: QueuedPromptItem[];
  consecutiveFailures: number;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface MessageDto {
  id: string;
  sessionId: string;
  role: MessageRole;
  content: string;
  attachments: Attachment[];
  providerId: string | null;
  modelId: string | null;
  toolEvents: ToolEvent[];
  activity?: MessageActivityItem[];
  turnDurationMs?: number | null;
  createdAt: string;
}

export interface SessionArtifactDto {
  id: string;
  sessionId: string;
  name: string;
  kind: ArtifactKind;
  content: string;
  version: number;
  updatedAt: string;
}

export interface SessionDetailResponse {
  session: SessionDto;
  messages: MessageDto[];
  artifacts: SessionArtifactDto[];
  contextUsage?: SessionContextUsage | null;
}

export interface CreateSessionInput {
  projectId?: string | null;
  repoId?: string | null;
  parentSessionId?: string | null;
  title?: string;
  mode?: SessionMode;
  phase?: SessionPhase;
  pinned?: boolean;
  routingOverride?: string | null;
  branchName?: string | null;
  homelabContextEnabled?: boolean;
  computerUse?: boolean;
  memoryEnabled?: boolean;
  requiredLabels?: string[] | null;
  /** Omit to inherit the project default; send `null` explicitly to force Auto. */
  preferredRunner?: string | null;
  shipPolicy?: Partial<ShipPolicy> | null;
  projectContextSelection?: Partial<ProjectContextSelection> | null;
  initialMessage?: string;
  attachments?: Attachment[];
}

export interface SendMessageResponse {
  message: MessageDto;
  queued: boolean;
  turnId: string | null;
  session: SessionDto;
  slashCommand?: string;
  interruptedPreviousTurn?: boolean;
}

export interface DiffResultDto {
  branchName?: string | null;
  baseBranch?: string | null;
  files: GitFileChange[];
  patch: string;
  truncated?: boolean;
  error?: string | null;
}

export interface ShipRunDto {
  id: string;
  sessionId: string;
  prNumber?: number | null;
  prUrl?: string | null;
  branchName: string;
  ciStatus: CiStatus;
  ciFixAttempts: number;
  /** Attached read-only child session spawned to review the PR. */
  reviewSessionId?: string | null;
  /** Automated fix attempts dispatched after a request_changes review verdict. */
  reviewFixAttempts?: number;
  mergedAt?: string | null;
  releaseTag?: string | null;
  releaseUrl?: string | null;
  pipelineDetails?: ShipPipelineDetails | null;
  status: ShipRunStatus;
  lastError?: string | null;
  error?: string | null;
  createdAt?: string;
  startedAt?: string;
  updatedAt: string;
}

export interface ShipStatusResponse {
  shipRun: ShipRunDto | null;
  history: ShipRunDto[];
  /** Effective retry limits resolved server-side (session override -> global settings -> defaults). */
  effectivePolicy?: Pick<ShipPolicy, 'maxCiFixAttempts' | 'maxReviewFixAttempts'>;
}

export interface StartShipInput {
  mode?: ShipPolicyMode;
  releaseBump?: ReleaseBump;
  releaseVersion?: string;
  releaseTagStrategy?: 'reuse' | 'bump';
  enablePrReview?: boolean;
  maxReviewFixAttempts?: number;
  title?: string;
  body?: string;
}

export interface StartFollowUpPatchInput {
  mode?: SessionMode;
  phase?: SessionPhase;
  branchName?: string;
}

export interface StartFollowUpPatchResponse {
  session: SessionDto;
  previousBranchName: string | null;
  branchName: string;
  baseBranch: string;
  rolledOver: boolean;
}

export interface ForkSessionInput {
  title?: string;
  mode?: SessionMode;
  phase?: SessionPhase;
  initialMessage?: string;
  attachments?: Attachment[];
}

export interface ForkSessionResponse {
  session: SessionDto;
  initialDispatch?: SendMessageResponse;
}

export interface VapidKeyResponse {
  enabled: boolean;
  publicKey: string | null;
}

// ---------------------------------------------------------------------------
// Persistent Memory (global + project scoped)
// ---------------------------------------------------------------------------

export interface MemoryListResponse {
  memories: MemoryDto[];
  total: number;
}

export interface MemoryFilters {
  q?: string;
  scope?: 'all' | MemoryScope;
  projectId?: string | null;
  category?: MemoryCategory;
  tag?: string;
  source?: MemorySource;
  pinned?: boolean;
  limit?: number;
  offset?: number;
}
