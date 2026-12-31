import {
  boolean,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { eq, sql } from 'drizzle-orm';
import type {
  ArtifactKind,
  Attachment,
  AuthVaultScopeType,
  BenchmarkCellArtifact,
  BenchmarkCellStatus,
  BenchmarkConfigSnapshot,
  BenchmarkDiffSummary,
  BenchmarkHumanReview,
  BenchmarkJudgeResult,
  BenchmarkMetrics,
  BenchmarkMode,
  BenchmarkRunStatus,
  BenchmarkRunSummary,
  BenchmarkTarget,
  BenchmarkVerifyOutput,
  CiStatus,
  CompanionFile,
  ContextBreakdown,
  CostTier,
  CustomSkillModeHint,
  CustomSkillTriggerMode,
  DelegatedAllowedTool,
  DelegatedToolAllowlist,
  HarnessType,
  InferenceConfig,
  AgenticConfig,
  JudgeConfig,
  MemoryCategory,
  MemoryScope,
  MemorySource,
  McpApprovalDecision,
  McpApprovalMode,
  McpApprovalOutcome,
  McpApprovalStatus,
  McpKeyScope,
  McpServerEntryKind,
  McpServerScope,
  McpToolPolicyEntry,
  McpTransport,
  MessageActivityItem,
  MessageRole,
  ProjectContextSelection,
  ProjectLink,
  ProviderHealthState,
  ProviderKind,
  ProviderQuotaUnit,
  QuotaConfig,
  ScheduleWindow,
  SecurityFindingCategory,
  SecurityFindingResolutionReason,
  SecurityFindingSeverity,
  SecurityFindingStatus,
  SecurityScanStatus,
  SecuritySummary,
  SecurityTriggerType,
  SessionKind,
  SessionMode,
  SessionPhase,
  SessionStatus,
  ShipPipelineDetails,
  ShipPolicy,
  ShipRunStatus,
  ThinkingLevel,
  ToolEvent,
  UsageFailureReason,
} from '@agentmesh/shared';

export type WorkHoursOverride = 'auto' | 'force_on' | 'force_off';

export type GitHubPatMode = 'default' | 'specific' | 'none';

export interface ReleaseConfig {
  bump?: 'patch' | 'minor' | 'major';
  tagPrefix?: string;
  createGithubRelease?: boolean;
  releaseBranch?: string;
  changelogPath?: string;
  [key: string]: unknown;
}

export interface QueuedPromptItem {
  id: string;
  content: string;
  attachments?: Attachment[];
  createdAt: string;
}

export const githubPats = pgTable(
  'github_pats',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull().unique(),
    encryptedToken: text('encrypted_token').notNull(),
    isDefault: boolean('is_default').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('idx_github_pats_default').on(table.isDefault)],
);

export const repos = pgTable('repos', {
  id: text('id').primaryKey(),
  slug: text('slug').notNull().unique(),
  name: text('name').notNull(),
  cloneUrl: text('clone_url').notNull(),
  defaultBranch: text('default_branch').notNull().default('main'),
  encryptedGithubPat: text('encrypted_github_pat'),
  githubPatId: text('github_pat_id').references(() => githubPats.id, { onDelete: 'set null' }),
  githubPatMode: text('github_pat_mode').$type<GitHubPatMode>().notNull().default('default'),
  defaultRoutingPreset: text('default_routing_preset'),
  homelabNamespaces: jsonb('homelab_namespaces').$type<string[]>().notNull().default([]),
  releaseConfig: jsonb('release_config').$type<ReleaseConfig>().notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const cliCompanions = pgTable(
  'cli_companions',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    binary: text('binary').notNull(),
    installCommand: text('install_command'),
    installCommandWindows: text('install_command_windows'),
    requiredRunnerLabels: jsonb('required_runner_labels').$type<string[]>().notNull().default([]),
    loginCommand: text('login_command'),
    authCheckCommand: text('auth_check_command'),
    modelsCommand: text('models_command'),
    healthCheckCommand: text('health_check_command'),
    quotaCommand: text('quota_command'),
    quotaRegex: text('quota_regex'),
    quotaLabel: text('quota_label'),
    quotaUnit: text('quota_unit').$type<ProviderQuotaUnit>(),
    stateDirs: jsonb('state_dirs').$type<string[]>().notNull().default([]),
    enabled: boolean('enabled').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('uq_cli_companions_name').on(table.name),
    index('idx_cli_companions_enabled').on(table.enabled),
  ],
);

export const providerAccounts = pgTable(
  'provider_accounts',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    kind: text('kind').$type<ProviderKind>().notNull().default('cli'),
    costTier: text('cost_tier').$type<CostTier>().notNull().default('metered'),
    harnessType: text('harness_type').$type<HarnessType>().notNull(),
    baseUrl: text('base_url'),
    modelId: text('model_id').notNull(),
    commandPrefix: jsonb('command_prefix').$type<string[]>().notNull().default([]),
    maxAutopilotContinues: integer('max_autopilot_continues'),
    maxConcurrentTurns: integer('max_concurrent_turns'),
    contextWindowTokens: integer('context_window_tokens'),
    httpTimeoutMs: integer('http_timeout_ms'),
    /** Optional provider-scoped thinking / reasoning effort override. */
    thinkingLevel: text('thinking_level').$type<ThinkingLevel>(),
    fallbackProviderId: text('fallback_provider_id').references(
      (): AnyPgColumn => providerAccounts.id,
      { onDelete: 'set null' },
    ),
    /** For `kind: 'strata'` providers: the runner hosting the Strata instance. */
    strataRunnerId: text('strata_runner_id'),
    /** For `kind: 'strata'` providers: the Strata instance id on that runner. */
    strataInstanceId: text('strata_instance_id'),
    companionId: text('companion_id').references(() => cliCompanions.id, {
      onDelete: 'set null',
    }),
    encryptedCreds: text('encrypted_creds'),
    scheduleJson: jsonb('schedule_json').$type<ScheduleWindow[]>().notNull().default([]),
    quotaConfigJson: jsonb('quota_config_json').$type<QuotaConfig>().notNull().default({}),
    healthState: text('health_state').$type<ProviderHealthState>().notNull().default('healthy'),
    cooldownUntil: timestamp('cooldown_until', { withTimezone: true }),
    lastError: text('last_error'),
    enabled: boolean('enabled').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_provider_accounts_harness_enabled').on(table.harnessType, table.enabled),
    index('idx_provider_accounts_companion_id').on(table.companionId),
    index('idx_provider_accounts_fallback_provider_id').on(table.fallbackProviderId),
  ],
);

export const routingPolicies = pgTable('routing_policies', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  isDefault: boolean('is_default').notNull().default(false),
  tiersJson: jsonb('tiers_json').$type<Record<string, unknown>>().notNull().default({}),
  phaseMapJson: jsonb('phase_map_json').$type<Record<string, unknown>>().notNull().default({}),
  escalationConfigJson: jsonb('escalation_config_json')
    .$type<Record<string, unknown>>()
    .notNull()
    .default({}),
  workHoursOverride: text('work_hours_override')
    .$type<WorkHoursOverride>()
    .notNull()
    .default('auto'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const projects = pgTable('projects', {
  id: text('id').primaryKey(),
  slug: text('slug').notNull().unique(),
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  icon: text('icon').notNull().default('folder'),
  color: text('color').notNull().default('#6366f1'),
  instructions: text('instructions').notNull().default(''),
  links: jsonb('links').$type<ProjectLink[]>().notNull().default([]),
  defaultRoutingPreset: text('default_routing_preset'),
  homelabNamespaces: jsonb('homelab_namespaces').$type<string[]>().notNull().default([]),
  requiredLabels: jsonb('required_labels').$type<string[]>().notNull().default([]),
  /** Default runner target inherited by new sessions (`null` = Auto routing). */
  preferredRunner: text('preferred_runner'),
  useWorktrees: boolean('use_worktrees').notNull().default(true),
  securityScanEnabled: boolean('security_scan_enabled').notNull().default(false),
  ephemeralDbEnabled: boolean('ephemeral_db_enabled').notNull().default(false),
  ephemeralDbEnvVar: text('ephemeral_db_env_var').notNull().default('TEST_DATABASE_URL'),
  pinned: boolean('pinned').notNull().default(false),
  archivedAt: timestamp('archived_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const projectRepos = pgTable(
  'project_repos',
  {
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    repoId: text('repo_id')
      .notNull()
      .references(() => repos.id, { onDelete: 'cascade' }),
    isPrimary: boolean('is_primary').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.projectId, table.repoId] }),
    index('idx_project_repos_repo_id').on(table.repoId),
  ],
);

export const projectFiles = pgTable(
  'project_files',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    filename: text('filename').notNull(),
    mimeType: text('mime_type').notNull(),
    sizeBytes: integer('size_bytes').notNull().default(0),
    storageKey: text('storage_key').notNull(),
    sha256: text('sha256'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('idx_project_files_project_id').on(table.projectId)],
);

export const projectEnvVars = pgTable(
  'project_env_vars',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    encryptedValue: text('encrypted_value').notNull(),
    isSecret: boolean('is_secret').notNull().default(true),
    description: text('description'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex('uq_project_env_vars_project_id_key').on(table.projectId, table.key)],
);

export const mcpServers = pgTable(
  'mcp_servers',
  {
    id: text('id').primaryKey(),
    scope: text('scope').$type<McpServerScope>().notNull().default('global'),
    projectId: text('project_id').references(() => projects.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    transport: text('transport').$type<McpTransport>().notNull().default('stdio'),
    command: text('command'),
    argsJson: jsonb('args_json').$type<string[]>().notNull().default([]),
    url: text('url'),
    enabled: boolean('enabled').notNull().default(true),
    allowInPlanMode: boolean('allow_in_plan_mode').notNull().default(false),
    approvalMode: text('approval_mode').$type<McpApprovalMode>().notNull().default('off'),
    toolPolicies: jsonb('tool_policies')
      .$type<McpToolPolicyEntry[]>()
      .notNull()
      .default([]),
    allowDelegation: boolean('allow_delegation').notNull().default(false),
    delegatedAllowedTools: jsonb('delegated_allowed_tools')
      .$type<DelegatedAllowedTool[]>()
      .notNull()
      .default([]),
    delegatedToolPrefix: text('delegated_tool_prefix'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_mcp_servers_project_id').on(table.projectId),
    uniqueIndex('uq_mcp_servers_global_name').on(table.name).where(eq(table.scope, 'global')),
    uniqueIndex('uq_mcp_servers_project_name')
      .on(table.projectId, table.name)
      .where(eq(table.scope, 'project')),
    uniqueIndex('uq_mcp_servers_delegated_tool_prefix')
      .on(table.delegatedToolPrefix)
      .where(sql`${table.delegatedToolPrefix} IS NOT NULL`),
  ],
);

export const mcpServerEntries = pgTable(
  'mcp_server_entries',
  {
    id: text('id').primaryKey(),
    serverId: text('server_id')
      .notNull()
      .references(() => mcpServers.id, { onDelete: 'cascade' }),
    kind: text('kind').$type<McpServerEntryKind>().notNull().default('env'),
    key: text('key').notNull(),
    encryptedValue: text('encrypted_value').notNull(),
    isSecret: boolean('is_secret').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_mcp_server_entries_server_id').on(table.serverId),
    uniqueIndex('uq_mcp_server_entries_server_kind_key').on(
      table.serverId,
      table.kind,
      table.key,
    ),
  ],
);

/**
 * Human-in-the-loop approval requests raised by the runner's MCP approval
 * proxy when a gated MCP tool call needs user confirmation. `redactedArgs`
 * never contains secret values; `argsHash` binds the decision to the exact
 * canonicalized arguments.
 */
export const mcpApprovalRequests = pgTable(
  'mcp_approval_requests',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    turnId: text('turn_id').notNull(),
    serverId: text('server_id').notNull(),
    serverName: text('server_name').notNull(),
    toolName: text('tool_name').notNull(),
    argsHash: text('args_hash').notNull(),
    redactedArgs: jsonb('redacted_args'),
    status: text('status').$type<McpApprovalStatus>().notNull().default('pending'),
    decision: text('decision').$type<McpApprovalDecision>(),
    reason: text('reason'),
    outcome: text('outcome').$type<McpApprovalOutcome>(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    index('idx_mcp_approval_requests_session_id').on(table.sessionId),
    index('idx_mcp_approval_requests_status').on(table.status),
    index('idx_mcp_approval_requests_server_id').on(table.serverId),
  ],
);

/**
 * Session-scoped grants created by "Approve for this session": subsequent
 * calls to the same tool on the same server auto-approve for this session.
 */
export const mcpApprovalGrants = pgTable(
  'mcp_approval_grants',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    serverId: text('server_id').notNull(),
    toolName: text('tool_name').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('uq_mcp_approval_grants_session_server_tool').on(
      table.sessionId,
      table.serverId,
      table.toolName,
    ),
  ],
);

export const sessions = pgTable(
  'sessions',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id').references(() => projects.id, { onDelete: 'set null' }),
    repoId: text('repo_id').references(() => repos.id, { onDelete: 'set null' }),
    parentSessionId: text('parent_session_id').references((): AnyPgColumn => sessions.id, {
      onDelete: 'set null',
    }),
    title: text('title').notNull(),
    /** Distinguishes user sessions from control-plane spawned child sessions. */
    sessionKind: text('session_kind').$type<SessionKind>().notNull().default('standard'),
    mode: text('mode').$type<SessionMode>().notNull().default('interactive'),
    phase: text('phase').$type<SessionPhase>().notNull().default('chat'),
    status: text('status').$type<SessionStatus>().notNull().default('idle'),
    pinned: boolean('pinned').notNull().default(false),
    routingOverride: text('routing_override'),
    activeProviderId: text('active_provider_id').references(() => providerAccounts.id, {
      onDelete: 'set null',
    }),
    nativeSessionMap: jsonb('native_session_map')
      .$type<Record<string, string>>()
      .notNull()
      .default({}),
    branchName: text('branch_name'),
    worktreePath: text('worktree_path'),
    homelabContextEnabled: boolean('homelab_context_enabled').notNull().default(false),
    computerUse: boolean('computer_use').notNull().default(false),
    memoryEnabled: boolean('memory_enabled').notNull().default(true),
    requiredLabels: jsonb('required_labels').$type<string[]>().notNull().default([]),
    /** Explicit runner target for this session (`null` = Auto). */
    preferredRunner: text('preferred_runner'),
    /** Runner that most recently ran a turn here; survives control-plane restarts. */
    lastRunnerId: text('last_runner_id'),
    shipPolicy: jsonb('ship_policy').$type<Partial<ShipPolicy>>(),
    projectContextSelection: jsonb('project_context_selection')
      .$type<ProjectContextSelection>()
      .notNull()
      .default({ fileIds: [], artifactIds: [], envKeys: [] }),
    queuedPrompts: jsonb('queued_prompts').$type<QueuedPromptItem[]>().notNull().default([]),
    consecutiveFailures: integer('consecutive_failures').notNull().default(0),
    benchmarkCellId: text('benchmark_cell_id'),
    phaseEnteredAt: timestamp('phase_entered_at', { withTimezone: true }).notNull().defaultNow(),
    lastActivityAt: timestamp('last_activity_at', { withTimezone: true }).notNull().defaultNow(),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_sessions_project_id').on(table.projectId),
    index('idx_sessions_repo_id').on(table.repoId),
    index('idx_sessions_parent_session_id').on(table.parentSessionId),
    index('idx_sessions_status').on(table.status),
    index('idx_sessions_status_last_activity')
      .on(table.status, table.lastActivityAt)
      .where(sql`${table.archivedAt} IS NULL`),
    index('idx_sessions_archived_at').on(table.archivedAt),
    index('idx_sessions_benchmark_cell_id').on(table.benchmarkCellId),
  ],
);

export const projectArtifacts = pgTable(
  'project_artifacts',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    kind: text('kind').$type<ArtifactKind>().notNull().default('custom'),
    content: text('content').notNull(),
    version: integer('version').notNull().default(1),
    sourceSessionId: text('source_session_id').references(() => sessions.id, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex('uq_project_artifacts_project_id_name').on(table.projectId, table.name)],
);

export const messages = pgTable(
  'messages',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    role: text('role').$type<MessageRole>().notNull(),
    content: text('content').notNull(),
    attachments: jsonb('attachments').$type<Attachment[]>().notNull().default([]),
    providerId: text('provider_id'),
    modelId: text('model_id'),
    toolEvents: jsonb('tool_events').$type<ToolEvent[]>().notNull().default([]),
    activity: jsonb('activity').$type<MessageActivityItem[]>().notNull().default([]),
    turnDurationMs: integer('turn_duration_ms'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_messages_session_id_created_at').on(table.sessionId, table.createdAt),
  ],
);

export const sessionArtifacts = pgTable(
  'session_artifacts',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    kind: text('kind').$type<ArtifactKind>().notNull().default('custom'),
    content: text('content').notNull(),
    version: integer('version').notNull().default(1),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('uq_session_artifacts_session_id_name').on(table.sessionId, table.name),
  ],
);

export const sessionPhaseEvents = pgTable(
  'session_phase_events',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    phase: text('phase').$type<SessionPhase>().notNull(),
    status: text('status').$type<SessionStatus>().notNull(),
    enteredAt: timestamp('entered_at', { withTimezone: true }).notNull().defaultNow(),
    exitedAt: timestamp('exited_at', { withTimezone: true }),
    durationMs: integer('duration_ms'),
  },
  (table) => [
    index('idx_session_phase_events_session_entered').on(table.sessionId, table.enteredAt),
    index('idx_session_phase_events_entered_at').on(table.enteredAt),
  ],
);

export const usageLedger = pgTable(
  'usage_ledger',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id').references(() => sessions.id, { onDelete: 'set null' }),
    providerId: text('provider_id').notNull(),
    modelId: text('model_id').notNull(),
    phase: text('phase').$type<SessionPhase>().notNull(),
    inputTokens: integer('input_tokens').notNull().default(0),
    outputTokens: integer('output_tokens').notNull().default(0),
    cacheReadTokens: integer('cache_read_tokens').notNull().default(0),
    cacheWriteTokens: integer('cache_write_tokens').notNull().default(0),
    contextTokens: integer('context_tokens'),
    contextWindowTokens: integer('context_window_tokens'),
    contextBreakdown: jsonb('context_breakdown').$type<ContextBreakdown | null>(),
    costUsd: doublePrecision('cost_usd').notNull().default(0),
    durationMs: integer('duration_ms').notNull().default(0),
    outcome: text('outcome').notNull().default('success'),
    failureReason: text('failure_reason').$type<UsageFailureReason>(),
    isFailover: boolean('is_failover').notNull().default(false),
    fallbackFromProviderId: text('fallback_from_provider_id'),
    runnerId: text('runner_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_usage_ledger_session_id').on(table.sessionId),
    index('idx_usage_ledger_provider_created').on(table.providerId, table.createdAt),
    index('idx_usage_ledger_created_at').on(table.createdAt),
    index('idx_usage_ledger_phase_created').on(table.phase, table.createdAt),
    index('idx_usage_ledger_session_created').on(table.sessionId, table.createdAt),
  ],
);

export const shipRuns = pgTable(
  'ship_runs',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    prNumber: integer('pr_number'),
    prUrl: text('pr_url'),
    branchName: text('branch_name').notNull(),
    ciStatus: text('ci_status').$type<CiStatus>().notNull().default('unknown'),
    ciFixAttempts: integer('ci_fix_attempts').notNull().default(0),
    /** Attached read-only child session spawned to review the PR. */
    reviewSessionId: text('review_session_id').references((): AnyPgColumn => sessions.id, {
      onDelete: 'set null',
    }),
    /** Automated fix attempts dispatched after a request_changes review verdict. */
    reviewFixAttempts: integer('review_fix_attempts').notNull().default(0),
    mergedAt: timestamp('merged_at', { withTimezone: true }),
    releaseTag: text('release_tag'),
    releaseUrl: text('release_url'),
    pipelineDetails: jsonb('pipeline_details').$type<ShipPipelineDetails | null>(),
    status: text('status').$type<ShipRunStatus>().notNull().default('pending'),
    lastError: text('last_error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_ship_runs_session_id').on(table.sessionId),
    index('idx_ship_runs_created_at').on(table.createdAt),
    index('idx_ship_runs_status_updated').on(table.status, table.updatedAt),
  ],
);

export const pushSubscriptions = pgTable('push_subscriptions', {
  id: text('id').primaryKey(),
  endpoint: text('endpoint').notNull().unique(),
  p256dh: text('p256dh').notNull(),
  auth: text('auth').notNull(),
  userId: text('user_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const runnerTokens = pgTable(
  'runner_tokens',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull().unique(),
    tokenHash: text('token_hash').notNull().unique(),
    tokenPrefix: text('token_prefix').notNull(),
    labels: jsonb('labels').$type<string[] | null>(),
    priority: integer('priority'),
    dedicated: boolean('dedicated'),
    /** Server-side agent-execution override: false marks runners Strata-only. */
    agentExecution: boolean('agent_execution'),
    /** Server-side GPU inference override: true enables PolyStrata, false marks Projects-only. */
    gpuInference: boolean('gpu_inference'),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    lastRunnerId: text('last_runner_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('idx_runner_tokens_token_hash').on(table.tokenHash)],
);

/**
 * External OpenAI-compatible API keys (`am_...`) for `/v1/*` access.
 * Keys are SHA-256 hashed at rest (like `runnerTokens`); the raw key is
 * returned exactly once at creation. `allowedProviderIds` / `allowedModels`
 * are optional scoping allowlists (`null` = unrestricted).
 */
export const apiKeys = pgTable(
  'api_keys',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull().unique(),
    keyHash: text('key_hash').notNull().unique(),
    keyPrefix: text('key_prefix').notNull(),
    enabled: boolean('enabled').notNull().default(true),
    allowedProviderIds: jsonb('allowed_provider_ids').$type<string[] | null>(),
    allowedModels: jsonb('allowed_models').$type<string[] | null>(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('idx_api_keys_key_hash').on(table.keyHash)],
);

/**
 * Inbound MCP keys (`amm_...`) for the stateless Streamable HTTP MCP endpoint
 * (`POST /mcp`). Keys are SHA-256 hashed at rest (like `apiKeys`); the raw key
 * is returned exactly once at creation. `scopes` is a non-empty capability
 * subset; `allowedProjectIds` is an optional project allowlist (`null` = all
 * projects and global resources); `expiresAt` optionally caps the key's
 * lifetime. Never accepted on `/v1/*` or `/api/*` surfaces.
 */
export const mcpKeys = pgTable(
  'mcp_keys',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull().unique(),
    keyHash: text('key_hash').notNull().unique(),
    keyPrefix: text('key_prefix').notNull(),
    enabled: boolean('enabled').notNull().default(true),
    scopes: jsonb('scopes').$type<McpKeyScope[]>().notNull(),
    allowedProjectIds: jsonb('allowed_project_ids').$type<string[] | null>(),
    allowedDelegatedServerIds: jsonb('allowed_delegated_server_ids')
      .$type<string[]>()
      .notNull()
      .default([]),
    delegatedToolAllowlist: jsonb('delegated_tool_allowlist').$type<DelegatedToolAllowlist | null>(),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('idx_mcp_keys_key_hash').on(table.keyHash)],
);

/**
 * Managed OAuth 2.1 MCP clients backed by dedicated Authentik OAuth2/OpenID
 * Providers & Applications. Client secrets are never persisted here.
 */
export const mcpOAuthClients = pgTable(
  'mcp_oauth_clients',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull().unique(),
    slug: text('slug').notNull().unique(),
    clientId: text('client_id').notNull().unique(),
    issuer: text('issuer').notNull(),
    authentikProviderId: integer('authentik_provider_id'),
    authentikAppPk: text('authentik_app_pk'),
    redirectUris: jsonb('redirect_uris').$type<string[]>().notNull(),
    enabled: boolean('enabled').notNull().default(true),
    scopes: jsonb('scopes').$type<McpKeyScope[]>().notNull(),
    allowedProjectIds: jsonb('allowed_project_ids').$type<string[] | null>(),
    allowedDelegatedServerIds: jsonb('allowed_delegated_server_ids')
      .$type<string[]>()
      .notNull()
      .default([]),
    delegatedToolAllowlist: jsonb('delegated_tool_allowlist').$type<DelegatedToolAllowlist | null>(),
    allowedGroups: jsonb('allowed_groups').$type<string[] | null>(),
    groupScopeOverrides: jsonb('group_scope_overrides').$type<Record<string, McpKeyScope[]> | null>(),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('idx_mcp_oauth_clients_client_id').on(table.clientId)],
);

export const runnerSettings = pgTable('runner_settings', {
  runnerId: text('runner_id').primaryKey(),
  maxConcurrentTurns: integer('max_concurrent_turns'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/** Singleton row (id = 'default') holding global runtime setting overrides. */
export const systemSettings = pgTable('system_settings', {
  id: text('id').primaryKey(),
  overrides: jsonb('overrides').$type<Record<string, unknown>>().notNull().default({}),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  updatedBy: text('updated_by'),
});

export const skillPackages = pgTable(
  'skill_packages',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    command: text('command').notNull(),
    projectId: text('project_id').references(() => projects.id, { onDelete: 'cascade' }),
    defaultTriggerMode: text('default_trigger_mode')
      .$type<CustomSkillTriggerMode>()
      .notNull()
      .default('auto'),
    lastInstalledAt: timestamp('last_installed_at', { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('idx_skill_packages_project_id').on(table.projectId)],
);

export const customSkills = pgTable(
  'custom_skills',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id').references(() => projects.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    slashCommand: text('slash_command'),
    modeHint: text('mode_hint').$type<CustomSkillModeHint>().notNull().default('inherit'),
    triggerMode: text('trigger_mode').$type<CustomSkillTriggerMode>().notNull().default('manual'),
    autoInject: boolean('auto_inject').notNull().default(false),
    enabled: boolean('enabled').notNull().default(true),
    content: text('content').notNull(),
    packageId: text('package_id').references(() => skillPackages.id, { onDelete: 'cascade' }),
    sourcePath: text('source_path'),
    companionFiles: jsonb('companion_files').$type<CompanionFile[] | null>(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_custom_skills_project_id').on(table.projectId),
    index('idx_custom_skills_enabled').on(table.enabled),
    index('idx_custom_skills_package_id').on(table.packageId),
  ],
);

/**
 * Persistent global/project memories. The Postgres-managed generated
 * `search_vector` tsvector column (see drizzle/0014_memories.sql) is
 * intentionally not mirrored here; search queries reference it via raw SQL.
 */
export const memories = pgTable(
  'memories',
  {
    id: text('id').primaryKey(),
    scope: text('scope').$type<MemoryScope>().notNull(),
    projectId: text('project_id').references(() => projects.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    content: text('content').notNull(),
    category: text('category').$type<MemoryCategory>().notNull().default('other'),
    tags: jsonb('tags').$type<string[]>().notNull().default([]),
    pinned: boolean('pinned').notNull().default(false),
    source: text('source').$type<MemorySource>().notNull().default('user'),
    sourceSessionId: text('source_session_id').references(() => sessions.id, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    lastAccessedAt: timestamp('last_accessed_at', { withTimezone: true }),
  },
  (table) => [
    index('idx_memories_scope_project_pinned').on(table.scope, table.projectId, table.pinned, table.updatedAt),
    index('idx_memories_source_session_id').on(table.sourceSessionId),
  ],
);

export const benchmarkSuites = pgTable(
  'benchmark_suites',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    mode: text('mode').$type<BenchmarkMode>().notNull(),
    targetsJson: jsonb('targets_json').$type<BenchmarkTarget[]>().notNull().default([]),
    configJson: jsonb('config_json').$type<InferenceConfig | AgenticConfig>().notNull(),
    judgeConfigJson: jsonb('judge_config_json').$type<JudgeConfig | null>(),
    tags: jsonb('tags').$type<string[]>().notNull().default([]),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('idx_benchmark_suites_mode').on(table.mode)],
);

export const benchmarkRuns = pgTable(
  'benchmark_runs',
  {
    id: text('id').primaryKey(),
    suiteId: text('suite_id').references(() => benchmarkSuites.id, { onDelete: 'set null' }),
    name: text('name').notNull(),
    mode: text('mode').$type<BenchmarkMode>().notNull(),
    status: text('status').$type<BenchmarkRunStatus>().notNull().default('queued'),
    configSnapshotJson: jsonb('config_snapshot_json').$type<BenchmarkConfigSnapshot>().notNull(),
    summaryJson: jsonb('summary_json').$type<BenchmarkRunSummary | null>(),
    winnerCellId: text('winner_cell_id'),
    startedAt: timestamp('started_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_benchmark_runs_suite_id').on(table.suiteId),
    index('idx_benchmark_runs_status').on(table.status),
    index('idx_benchmark_runs_created_at').on(table.createdAt),
  ],
);

export const benchmarkCells = pgTable(
  'benchmark_cells',
  {
    id: text('id').primaryKey(),
    runId: text('run_id')
      .notNull()
      .references(() => benchmarkRuns.id, { onDelete: 'cascade' }),
    targetId: text('target_id').notNull(),
    targetLabel: text('target_label').notNull(),
    providerId: text('provider_id').notNull(),
    modelId: text('model_id').notNull(),
    strataRunnerId: text('strata_runner_id'),
    strataInstanceId: text('strata_instance_id'),
    strataPreset: text('strata_preset'),
    promptId: text('prompt_id').notNull(),
    promptLabel: text('prompt_label').notNull(),
    contextLength: integer('context_length').notNull().default(0),
    repeatIndex: integer('repeat_index').notNull().default(0),
    status: text('status').$type<BenchmarkCellStatus>().notNull().default('queued'),
    sessionId: text('session_id').references(() => sessions.id, { onDelete: 'set null' }),
    outputText: text('output_text'),
    diffSummaryJson: jsonb('diff_summary_json').$type<BenchmarkDiffSummary | null>(),
    verifyOutputJson: jsonb('verify_output_json').$type<BenchmarkVerifyOutput | null>(),
    metricsJson: jsonb('metrics_json').$type<BenchmarkMetrics | null>(),
    artifactJson: jsonb('artifact_json').$type<BenchmarkCellArtifact | null>(),
    judgeResultJson: jsonb('judge_result_json').$type<BenchmarkJudgeResult | null>(),
    humanReviewJson: jsonb('human_review_json').$type<BenchmarkHumanReview | null>(),
    error: text('error'),
    startedAt: timestamp('started_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_benchmark_cells_run_id').on(table.runId),
    index('idx_benchmark_cells_status').on(table.status),
    index('idx_benchmark_cells_session_id').on(table.sessionId),
  ],
);

export const cliAuthBundles = pgTable(
  'cli_auth_bundles',
  {
    id: text('id').primaryKey(),
    scopeType: text('scope_type').$type<AuthVaultScopeType>().notNull(),
    scopeKey: text('scope_key').notNull(),
    cliProfile: text('cli_profile').notNull().default(''),
    encryptedBundle: text('encrypted_bundle').notNull(),
    contentHash: text('content_hash').notNull(),
    version: integer('version').notNull().default(1),
    sourceRunnerId: text('source_runner_id'),
    sourcePlatform: text('source_platform'),
    accountHint: text('account_hint'),
    fileCount: integer('file_count').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('uq_cli_auth_bundles_scope').on(
      table.scopeType,
      table.scopeKey,
      table.cliProfile,
    ),
  ],
);

export const securityScans = pgTable(
  'security_scans',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    repoId: text('repo_id').references(() => repos.id, { onDelete: 'cascade' }),
    runnerId: text('runner_id'),
    triggerType: text('trigger_type').$type<SecurityTriggerType>().notNull(),
    status: text('status').$type<SecurityScanStatus>().notNull(),
    commitSha: text('commit_sha'),
    scanner: text('scanner').notNull().default('trivy'),
    scannerVersion: text('scanner_version'),
    summaryJson: jsonb('summary_json').$type<SecuritySummary>(),
    errorMessage: text('error_message'),
    startedAt: timestamp('started_at', { withTimezone: true }),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_security_scans_project_created').on(table.projectId, table.createdAt),
    index('idx_security_scans_status').on(table.status),
  ],
);

export const securityFindings = pgTable(
  'security_findings',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    repoId: text('repo_id').references(() => repos.id, { onDelete: 'cascade' }),
    fingerprint: text('fingerprint').notNull(),
    category: text('category').$type<SecurityFindingCategory>().notNull(),
    severity: text('severity').$type<SecurityFindingSeverity>().notNull(),
    status: text('status').$type<SecurityFindingStatus>().notNull().default('open'),
    ruleId: text('rule_id').notNull(),
    title: text('title').notNull(),
    description: text('description'),
    filePath: text('file_path'),
    startLine: integer('start_line'),
    packageName: text('package_name'),
    installedVer: text('installed_ver'),
    fixedVer: text('fixed_ver'),
    redactedSnippet: text('redacted_snippet'),
    lastScanId: text('last_scan_id').references(() => securityScans.id, {
      onDelete: 'set null',
    }),
    sessionId: text('session_id'),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    resolvedReason: text('resolved_reason').$type<SecurityFindingResolutionReason>(),
    firstSeenAt: timestamp('first_seen_at', { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('uq_security_findings_project_fingerprint').on(
      table.projectId,
      table.fingerprint,
    ),
    index('idx_security_findings_project_status_severity').on(
      table.projectId,
      table.status,
      table.severity,
    ),
    index('idx_security_findings_project_repo').on(table.projectId, table.repoId),
    index('idx_security_findings_session_status')
      .on(table.sessionId, table.status)
      .where(sql`${table.sessionId} is not null`),
  ],
);

export type EphemeralDbEndpointType = 'in_cluster' | 'lan';
export type EphemeralDbLeaseStatus = 'active' | 'dropping' | 'dropped' | 'drop_failed';

export const ephemeralDbLeases = pgTable(
  'ephemeral_db_leases',
  {
    id: text('id').primaryKey(),
    dbName: text('db_name').notNull().unique(),
    roleName: text('role_name').notNull().unique(),
    sessionId: text('session_id').references(() => sessions.id, { onDelete: 'set null' }),
    projectId: text('project_id').references(() => projects.id, { onDelete: 'set null' }),
    runnerId: text('runner_id'),
    endpointType: text('endpoint_type').$type<EphemeralDbEndpointType>().notNull(),
    templateName: text('template_name'),
    status: text('status').$type<EphemeralDbLeaseStatus>().notNull(),
    lastError: text('last_error'),
    dropAttempts: integer('drop_attempts').notNull().default(0),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    droppedAt: timestamp('dropped_at', { withTimezone: true }),
  },
  (table) => [
    index('idx_ephemeral_db_leases_status_expires').on(table.status, table.expiresAt),
    index('idx_ephemeral_db_leases_session_id').on(table.sessionId),
    index('idx_ephemeral_db_leases_project_status').on(table.projectId, table.status),
  ],
);

export const schema = {
  githubPats,
  apiKeys,
  mcpKeys,
  runnerTokens,
  runnerSettings,
  systemSettings,
  cliAuthBundles,
  skillPackages,
  customSkills,
  memories,
  repos,
  projects,
  projectRepos,
  projectFiles,
  projectArtifacts,
  projectEnvVars,
  mcpServers,
  mcpServerEntries,
  mcpApprovalRequests,
  mcpApprovalGrants,
  cliCompanions,
  providerAccounts,
  routingPolicies,
  sessions,
  sessionPhaseEvents,
  messages,
  sessionArtifacts,
  usageLedger,
  shipRuns,
  pushSubscriptions,
  benchmarkSuites,
  benchmarkRuns,
  benchmarkCells,
  securityScans,
  securityFindings,
  ephemeralDbLeases,
};

export type GitHubPatRow = typeof githubPats.$inferSelect;
export type NewGitHubPatRow = typeof githubPats.$inferInsert;
export type RepoRow = typeof repos.$inferSelect;
export type NewRepoRow = typeof repos.$inferInsert;
export type ProjectRow = typeof projects.$inferSelect;
export type NewProjectRow = typeof projects.$inferInsert;
export type ProjectRepoRow = typeof projectRepos.$inferSelect;
export type NewProjectRepoRow = typeof projectRepos.$inferInsert;
export type ProjectFileRow = typeof projectFiles.$inferSelect;
export type NewProjectFileRow = typeof projectFiles.$inferInsert;
export type ProjectArtifactRow = typeof projectArtifacts.$inferSelect;
export type NewProjectArtifactRow = typeof projectArtifacts.$inferInsert;
export type ProjectEnvVarRow = typeof projectEnvVars.$inferSelect;
export type NewProjectEnvVarRow = typeof projectEnvVars.$inferInsert;
export type McpServerRow = typeof mcpServers.$inferSelect;
export type NewMcpServerRow = typeof mcpServers.$inferInsert;
export type McpServerEntryRow = typeof mcpServerEntries.$inferSelect;
export type NewMcpServerEntryRow = typeof mcpServerEntries.$inferInsert;
export type McpApprovalRequestRow = typeof mcpApprovalRequests.$inferSelect;
export type NewMcpApprovalRequestRow = typeof mcpApprovalRequests.$inferInsert;
export type McpApprovalGrantRow = typeof mcpApprovalGrants.$inferSelect;
export type NewMcpApprovalGrantRow = typeof mcpApprovalGrants.$inferInsert;
export type CliCompanionRow = typeof cliCompanions.$inferSelect;
export type NewCliCompanionRow = typeof cliCompanions.$inferInsert;
export type ProviderAccountRow = typeof providerAccounts.$inferSelect;
export type NewProviderAccountRow = typeof providerAccounts.$inferInsert;
export type RoutingPolicyRow = typeof routingPolicies.$inferSelect;
export type NewRoutingPolicyRow = typeof routingPolicies.$inferInsert;
export type SessionRow = typeof sessions.$inferSelect;
export type NewSessionRow = typeof sessions.$inferInsert;
export type SessionPhaseEventRow = typeof sessionPhaseEvents.$inferSelect;
export type NewSessionPhaseEventRow = typeof sessionPhaseEvents.$inferInsert;
export type MessageRow = typeof messages.$inferSelect;
export type NewMessageRow = typeof messages.$inferInsert;
export type SessionArtifactRow = typeof sessionArtifacts.$inferSelect;
export type NewSessionArtifactRow = typeof sessionArtifacts.$inferInsert;
export type UsageLedgerRow = typeof usageLedger.$inferSelect;
export type NewUsageLedgerRow = typeof usageLedger.$inferInsert;
export type ShipRunRow = typeof shipRuns.$inferSelect;
export type NewShipRunRow = typeof shipRuns.$inferInsert;
export type PushSubscriptionRow = typeof pushSubscriptions.$inferSelect;
export type NewPushSubscriptionRow = typeof pushSubscriptions.$inferInsert;
export type RunnerTokenRow = typeof runnerTokens.$inferSelect;
export type NewRunnerTokenRow = typeof runnerTokens.$inferInsert;
export type ApiKeyRow = typeof apiKeys.$inferSelect;
export type NewApiKeyRow = typeof apiKeys.$inferInsert;
export type McpKeyRow = typeof mcpKeys.$inferSelect;
export type NewMcpKeyRow = typeof mcpKeys.$inferInsert;
export type RunnerSettingsRow = typeof runnerSettings.$inferSelect;
export type NewRunnerSettingsRow = typeof runnerSettings.$inferInsert;
export type SystemSettingsRow = typeof systemSettings.$inferSelect;
export type NewSystemSettingsRow = typeof systemSettings.$inferInsert;
export type SkillPackageRow = typeof skillPackages.$inferSelect;
export type NewSkillPackageRow = typeof skillPackages.$inferInsert;
export type CustomSkillRow = typeof customSkills.$inferSelect;
export type NewCustomSkillRow = typeof customSkills.$inferInsert;
export type MemoryRow = typeof memories.$inferSelect;
export type NewMemoryRow = typeof memories.$inferInsert;
export type BenchmarkSuiteRow = typeof benchmarkSuites.$inferSelect;
export type NewBenchmarkSuiteRow = typeof benchmarkSuites.$inferInsert;
export type BenchmarkRunRow = typeof benchmarkRuns.$inferSelect;
export type NewBenchmarkRunRow = typeof benchmarkRuns.$inferInsert;
export type BenchmarkCellRow = typeof benchmarkCells.$inferSelect;
export type NewBenchmarkCellRow = typeof benchmarkCells.$inferInsert;
export type SecurityScanRow = typeof securityScans.$inferSelect;
export type NewSecurityScanRow = typeof securityScans.$inferInsert;
export type SecurityFindingRow = typeof securityFindings.$inferSelect;
export type NewSecurityFindingRow = typeof securityFindings.$inferInsert;
export type CliAuthBundleRow = typeof cliAuthBundles.$inferSelect;
export type NewCliAuthBundleRow = typeof cliAuthBundles.$inferInsert;
