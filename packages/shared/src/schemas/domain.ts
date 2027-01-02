import { z } from 'zod';
import {
  McpApprovalModeSchema,
  McpToolPolicyEntrySchema,
  MCP_TOOL_POLICY_MAX_ENTRIES,
} from './mcp-approvals.js';
import {
  decodeAndMeasureBase64Bytes,
  MAX_SKILL_COMPANION_BASE64_LENGTH,
  MAX_SKILL_COMPANION_FILE_BYTES,
  MAX_SKILL_COMPANION_FILES_PER_SKILL,
  MAX_SKILL_COMPANION_TOTAL_BYTES,
  MAX_SKILLS_PER_PACKAGE_COMMIT,
} from '../skills/npx-command.js';

// ---------------------------------------------------------------------------
// Core Enums
// ---------------------------------------------------------------------------

export const HarnessTypeSchema = z.enum(['agy', 'copilot', 'claude', 'codex']);
export type HarnessType = z.infer<typeof HarnessTypeSchema>;

export const RunnerRoleSchema = z.enum(['pooled', 'local']);
export type RunnerRole = z.infer<typeof RunnerRoleSchema>;

export const RUNNER_LABEL_RE = /^[a-zA-Z0-9._:@/-]+$/;

/**
 * Default scheduling priority for pooled cluster runners (higher = preferred first).
 * Local workstation runners default lower so general work prefers the pool.
 */
export const DEFAULT_POOLED_RUNNER_PRIORITY = 100;
export const DEFAULT_LOCAL_RUNNER_PRIORITY = 10;

export const RunnerLabelSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(RUNNER_LABEL_RE, 'Runner label contains invalid characters')
  .refine(
    (val) => !val.split('/').includes('..') && !val.split('\\').includes('..'),
    'Runner label must not contain path traversal segments',
  );

/** Canonical target value meaning "any runner with role === 'pooled'". */
export const RUNNER_TARGET_POOLED = 'role:pooled' as const;
/** Prefix for a target that pins work to one exact runner id. */
export const RUNNER_TARGET_PREFIX = 'runner:' as const;

/**
 * Explicit runner targeting, persisted on projects (as a default) and sessions.
 *
 * - `null` → Auto (existing priority / load / label routing)
 * - `'role:pooled'` → any online runner with `role === 'pooled'`
 * - `'runner:<runnerId>'` → the one runner matching that id
 */
export const RunnerTargetSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .refine(
    (val) =>
      val === RUNNER_TARGET_POOLED ||
      (val.startsWith(RUNNER_TARGET_PREFIX) &&
        val.length > RUNNER_TARGET_PREFIX.length &&
        !/[\s\x00-\x1f]/.test(val.slice(RUNNER_TARGET_PREFIX.length))),
    'Runner target must be "role:pooled" or "runner:<runnerId>"',
  );
export type RunnerTarget = z.infer<typeof RunnerTargetSchema>;

/** Builds the `runner:<runnerId>` target encoding for a single runner. */
export function formatRunnerTarget(runnerId: string): string {
  return `${RUNNER_TARGET_PREFIX}${runnerId.trim()}`;
}

export type ParsedRunnerTarget =
  | { kind: 'auto' }
  | { kind: 'role'; role: 'pooled' }
  | { kind: 'runner'; runnerId: string };

/**
 * Normalizes a raw persisted value into a discriminated target. Blank or
 * malformed values degrade to `auto` rather than throwing, because these columns
 * predate the feature and older rows may hold anything.
 */
export function parseRunnerTarget(raw: string | null | undefined): ParsedRunnerTarget {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed) return { kind: 'auto' };
  if (trimmed === RUNNER_TARGET_POOLED) return { kind: 'role', role: 'pooled' };
  if (trimmed.startsWith(RUNNER_TARGET_PREFIX)) {
    const runnerId = trimmed.slice(RUNNER_TARGET_PREFIX.length).trim();
    if (runnerId) return { kind: 'runner', runnerId };
  }
  return { kind: 'auto' };
}

/**
 * Persists a runner target, collapsing blank values to `null` so "Auto" has a
 * single representation. Values that are not valid targets are rejected rather
 * than silently downgraded to Auto, which would route work to the wrong machine.
 */
export function normalizeRunnerTarget(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return RunnerTargetSchema.parse(trimmed);
}

export const ProviderKindSchema = z.enum(['cli', 'openrouter', 'custom', 'strata']);
export type ProviderKind = z.infer<typeof ProviderKindSchema>;

export const CostTierSchema = z.enum(['local', 'subscription', 'metered']);
export type CostTier = z.infer<typeof CostTierSchema>;

export const UsageFailureReasonSchema = z.enum([
  'timeout',
  'rate_limit',
  'crash',
  'runner_disconnect',
  'auth_failure',
  'context_overflow',
  'other',
]);
export type UsageFailureReason = z.infer<typeof UsageFailureReasonSchema>;

export const DASHBOARD_STALLED_THRESHOLD_MS = 30 * 60 * 1000;

export const RoutingTierSchema = z.enum(['high', 'medium', 'low']);
export type RoutingTier = z.infer<typeof RoutingTierSchema>;

/**
 * Optional provider-scoped thinking / reasoning effort.
 *
 * Each CLI harness maps this to its native flag (Claude `--effort`, Codex
 * `-c model_reasoning_effort=`, Copilot `--reasoning-effort`, Antigravity
 * `--effort`); `off` is normalized per-adapter (Claude omits the flag, the
 * others map to `none`) and enforced in the Strata inference proxy.
 */
export const ThinkingLevelSchema = z.enum(['off', 'low', 'medium', 'high', 'xhigh', 'max']);
export type ThinkingLevel = z.infer<typeof ThinkingLevelSchema>;

export const THINKING_LEVELS: readonly ThinkingLevel[] = [
  'off',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const;

export const LegacyRoutingTierSchema = z.enum(['heavy', 'workhorse', 'local-fast', 'budget']);
export type LegacyRoutingTier = z.infer<typeof LegacyRoutingTierSchema>;

export function normalizeRoutingTier(value: string | null | undefined): RoutingTier | null {
  if (!value) return null;
  const trimmed = value.trim().toLowerCase();
  if (trimmed === 'high' || trimmed === 'heavy') return 'high';
  if (trimmed === 'medium' || trimmed === 'workhorse') return 'medium';
  if (trimmed === 'low' || trimmed === 'local-fast' || trimmed === 'budget') return 'low';
  return null;
}

export const RoutingTierInputSchema = z.string().transform((val, ctx) => {
  const normalized = normalizeRoutingTier(val);
  if (!normalized) {
    ctx.addIssue({
      code: 'custom',
      message: `Invalid routing tier "${val}". Expected high, medium, or low.`,
    });
    return z.NEVER;
  }
  return normalized;
});

export const RoutingTierTargetSchema = z.object({
  providerId: z.string().min(1),
  modelId: z.string().min(1).optional(),
});
export type RoutingTierTarget = z.infer<typeof RoutingTierTargetSchema>;

export const RoutingModeDefaultsSchema = z.object({
  plan: RoutingTierSchema.default('high'),
  chat: RoutingTierSchema.default('medium'),
  prReview: RoutingTierSchema.default('high'),
});
export type RoutingModeDefaults = z.infer<typeof RoutingModeDefaultsSchema>;

export const FailoverConfigSchema = z.object({
  allowCrossTierFallback: z.boolean().default(true),
  maxFailoverHops: z.number().int().min(0).max(10).default(3),
});
export type FailoverConfig = z.infer<typeof FailoverConfigSchema>;

export const PROVIDER_MODEL_SEPARATOR = '::';

export function formatProviderModelOverride(
  providerId: string,
  modelId?: string | null,
): string {
  const pid = providerId.trim();
  const mid = modelId?.trim() ?? '';
  return mid.length > 0 ? `${pid}${PROVIDER_MODEL_SEPARATOR}${mid}` : pid;
}

export type ParsedRoutingOverride =
  | { kind: 'auto' }
  | { kind: 'tier'; tier: RoutingTier }
  | { kind: 'target'; providerId: string; modelId: string | null };

export function parseRoutingOverride(raw: string | null | undefined): ParsedRoutingOverride {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed) {
    return { kind: 'auto' };
  }
  const tier = normalizeRoutingTier(trimmed);
  if (tier) {
    return { kind: 'tier', tier };
  }
  const sepIdx = trimmed.indexOf(PROVIDER_MODEL_SEPARATOR);
  if (sepIdx >= 0) {
    const providerId = trimmed.slice(0, sepIdx).trim();
    const modelId = trimmed.slice(sepIdx + PROVIDER_MODEL_SEPARATOR.length).trim() || null;
    if (providerId) {
      return { kind: 'target', providerId, modelId };
    }
  }
  return { kind: 'target', providerId: trimmed, modelId: null };
}

export const SessionModeSchema = z.enum(['interactive', 'grill_me', 'autopilot']);
export type SessionMode = z.infer<typeof SessionModeSchema>;

/**
 * Distinguishes ordinary user sessions from attached child sessions spawned by
 * the control plane (e.g. the Ship lifecycle's read-only PR reviewer).
 */
export const SessionKindSchema = z.enum(['standard', 'pr_review']);
export type SessionKind = z.infer<typeof SessionKindSchema>;

/**
 * Normalizes legacy `'interactive'` sessions to Plan mode (`'grill_me'`).
 */
export function normalizeSessionMode(mode: SessionMode | null | undefined): 'grill_me' | 'autopilot' {
  return mode === 'autopilot' ? 'autopilot' : 'grill_me';
}

export function isAutopilotMode(mode: SessionMode | null | undefined): boolean {
  return mode === 'autopilot';
}

export const SessionPhaseSchema = z.enum([
  'chat',
  'grill_me',
  'triage',
  'implement',
  'ci_fix',
  'ship',
  'pr_review',
  'qa',
]);
export type SessionPhase = z.infer<typeof SessionPhaseSchema>;

export const SessionStatusSchema = z.enum([
  'idle',
  'queued',
  'running',
  'waiting_user',
  'shipping',
  'completed',
  'error',
  'archived',
]);
export type SessionStatus = z.infer<typeof SessionStatusSchema>;

export const ProviderHealthStateSchema = z.enum([
  'healthy',
  'degraded',
  'cooldown',
  'disabled',
]);
export type ProviderHealthState = z.infer<typeof ProviderHealthStateSchema>;

export const ShipPolicyModeSchema = z.enum([
  'pr_only',
  'auto_merge',
  'merge_and_release',
]);
export type ShipPolicyMode = z.infer<typeof ShipPolicyModeSchema>;

export const ReleaseBumpSchema = z.enum(['patch', 'minor', 'major']);
export type ReleaseBump = z.infer<typeof ReleaseBumpSchema>;

export const MessageRoleSchema = z.enum(['user', 'assistant', 'system', 'handoff']);
export type MessageRole = z.infer<typeof MessageRoleSchema>;

export const ToolEventStatusSchema = z.enum(['started', 'completed', 'failed']);
export type ToolEventStatus = z.infer<typeof ToolEventStatusSchema>;

export const ArtifactKindSchema = z.enum([
  'spec',
  'plan',
  'handoff_brief',
  'diff',
  'qa_report',
  'pr_review',
  'release_notes',
  'screenshot',
  'custom',
]);
export type ArtifactKind = z.infer<typeof ArtifactKindSchema>;

export const ShipRunStatusSchema = z.enum([
  'pending',
  'pushing',
  'pr_open',
  'ci_running',
  'ci_fixing',
  'pr_reviewing',
  'pr_review_fixing',
  'merging',
  'releasing',
  'completed',
  'failed',
  'cancelled',
]);
export type ShipRunStatus = z.infer<typeof ShipRunStatusSchema>;

export const CiStatusSchema = z.enum(['unknown', 'pending', 'passing', 'failing']);
export type CiStatus = z.infer<typeof CiStatusSchema>;

export const ShipWorkflowStepSchema = z.object({
  number: z.number().int().positive(),
  name: z.string(),
  status: z.string(),
  conclusion: z.string().nullable().default(null),
  startedAt: z.string().nullable().optional(),
  completedAt: z.string().nullable().optional(),
});
export type ShipWorkflowStep = z.infer<typeof ShipWorkflowStepSchema>;

export const ShipPipelineJobSchema = z.object({
  id: z.number().int().positive().optional(),
  name: z.string(),
  workflowName: z.string().nullable().optional(),
  status: z.string(),
  conclusion: z.string().nullable().default(null),
  detailsUrl: z.string().nullable().optional(),
  startedAt: z.string().nullable().optional(),
  completedAt: z.string().nullable().optional(),
  steps: z.array(ShipWorkflowStepSchema).default([]),
});
export type ShipPipelineJob = z.infer<typeof ShipPipelineJobSchema>;

export const ShipWorkflowRunSchema = z.object({
  id: z.number().int().positive(),
  name: z.string(),
  status: z.string(),
  conclusion: z.string().nullable().default(null),
  htmlUrl: z.string().nullable().optional(),
  createdAt: z.string().nullable().optional(),
  updatedAt: z.string().nullable().optional(),
  jobs: z.array(ShipPipelineJobSchema).default([]),
});
export type ShipWorkflowRun = z.infer<typeof ShipWorkflowRunSchema>;

export const ShipReleaseWorkflowStateSchema = z.enum([
  'none',
  'discovering',
  'running',
  'passing',
  'failing',
  'waiting_for_release',
]);
export type ShipReleaseWorkflowState = z.infer<typeof ShipReleaseWorkflowStateSchema>;

export const ShipReviewVerdictSchema = z.enum(['approve', 'request_changes', 'comment']);
export type ShipReviewVerdict = z.infer<typeof ShipReviewVerdictSchema>;

export const ReleaseTagStrategySchema = z.enum(['reuse', 'bump']);
export type ReleaseTagStrategy = z.infer<typeof ReleaseTagStrategySchema>;

export const ShipPipelineDetailsSchema = z.object({
  prHeadSha: z.string().nullable().optional(),
  prChecks: z.array(ShipPipelineJobSchema).default([]),
  releaseTargetSha: z.string().nullable().optional(),
  releaseTaggedAt: z.string().nullable().optional(),
  releaseWorkflowStatus: ShipReleaseWorkflowStateSchema.default('none'),
  releaseWorkflowRuns: z.array(ShipWorkflowRunSchema).default([]),
  releasePublished: z.boolean().default(false),
  releaseDraft: z.boolean().default(false),
  /** Target tag (e.g. "v1.8.2") carried forward to reuse on the next create_release step. */
  releaseRecoveryTag: z.string().nullable().optional(),
  /** Tag strategy chosen for release recovery ('reuse' | 'bump'). */
  releaseTagStrategy: ReleaseTagStrategySchema.nullable().optional(),
  /** Timestamp when a GitHub Actions rerun was requested, used for discovery grace window. */
  releaseRerunRequestedAt: z.string().nullable().optional(),
  /** True when the user explicitly skipped release after PR merge (merged-only completion). */
  releaseSkipped: z.boolean().optional(),
  /** Ship run currently holding the per-repo release lock while this run waits. */
  releaseQueuedBehindRunId: z.string().nullable().optional(),
  /** Tag of the release this run is waiting on (null while the leader has not tagged yet). */
  releaseQueuedBehindTag: z.string().nullable().optional(),
  /** Leader ship run whose upcoming release will coalesce this run's merged changes. */
  releaseCoalescedIntoRunId: z.string().nullable().optional(),
  /** Followers coalesced into the leader's upcoming release (recorded on the leader run). */
  releaseCoalescedFromRunIds: z.array(z.string()).optional(),
  branchUpdateAttempts: z.number().int().min(0).optional(),
  branchUpdatedFromSha: z.string().nullable().optional(),
  branchUpdatedAt: z.string().nullable().optional(),
  mergeDeferredSince: z.string().nullable().optional(),
  /** Attached read-only child session that produced the latest PR review. */
  reviewSessionId: z.string().nullable().optional(),
  reviewVerdict: ShipReviewVerdictSchema.nullable().optional(),
  reviewSummary: z.string().nullable().optional(),
  reviewCommentUrl: z.string().nullable().optional(),
  /** Blocking issues extracted from the latest PR review, for UI display and review-fix retries. */
  reviewBlockingIssues: z.array(z.string()).optional(),
  /** True when the user explicitly skipped PR review for this ship run. */
  skipPrReview: z.boolean().optional(),
  /** Head SHA the current review verdict applies to; a newer head re-triggers review. */
  reviewedHeadSha: z.string().nullable().optional(),
  updatedAt: z.string().nullable().optional(),
});
export type ShipPipelineDetails = z.infer<typeof ShipPipelineDetailsSchema>;

export const RetryShipActionSchema = z.enum([
  'auto',
  'fix_review',
  'rerun_review',
  'skip_review',
  'rerun_release_jobs',
  'fix_release',
  'retag_release',
  'skip_release',
]);
export type RetryShipAction = z.infer<typeof RetryShipActionSchema>;

export const RetryShipInputSchema = z
  .object({
    action: RetryShipActionSchema.optional(),
    skipPrReview: z.boolean().optional(),
    releaseTagStrategy: ReleaseTagStrategySchema.optional(),
  })
  .default({});
export type RetryShipInput = z.infer<typeof RetryShipInputSchema>;

// ---------------------------------------------------------------------------
// Scheduling, Quotas, & Ship Policy
// ---------------------------------------------------------------------------

export function isValidIanaTimezone(timezone: string): boolean {
  const trimmed = timezone.trim();
  if (!trimmed) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: trimmed });
    return true;
  } catch {
    return false;
  }
}

export const ScheduleWindowSchema = z.object({
  /** 0 = Sunday .. 6 = Saturday */
  daysOfWeek: z.array(z.number().int().min(0).max(6)).min(1),
  startHour: z.number().int().min(0).max(23),
  startMinute: z.number().int().min(0).max(59).default(0),
  endHour: z.number().int().min(0).max(23),
  endMinute: z.number().int().min(0).max(59).default(0),
  timezone: z
    .string()
    .min(1)
    .default('UTC')
    .refine(isValidIanaTimezone, {
      message: 'Must be a valid IANA timezone (e.g. America/New_York, UTC)',
    }),
});
export type ScheduleWindow = z.infer<typeof ScheduleWindowSchema>;

export const QuotaConfigSchema = z.object({
  dailyTurnSoftCap: z.number().int().positive().optional(),
  weeklyTurnSoftCap: z.number().int().positive().optional(),
  manualRemainingPct: z.number().min(0).max(100).optional(),
  cooldownSecondsOn429: z.number().int().positive().optional(),
  cooldownSecondsOn503: z.number().int().positive().optional(),
  openRouterKeyCheck: z.boolean().optional(),
  quotaCommand: z.string().min(1).optional(),
  quotaRegex: z.string().min(1).optional(),
  quotaLabel: z.string().min(1).optional(),
  quotaUnit: z.enum(['percent', 'requests', 'usd', 'credits', 'tokens']).optional(),
});
export type QuotaConfig = z.infer<typeof QuotaConfigSchema>;

export const ProviderQuotaSourceSchema = z.enum([
  'agy',
  'copilot',
  'claude',
  'codex',
  'openrouter',
  'companion',
  'manual',
]);
export type ProviderQuotaSource = z.infer<typeof ProviderQuotaSourceSchema>;

export const ProviderQuotaUnitSchema = z.enum([
  'percent',
  'requests',
  'usd',
  'credits',
  'tokens',
]);
export type ProviderQuotaUnit = z.infer<typeof ProviderQuotaUnitSchema>;

export const CliCompanionSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  binary: z.string().min(1),
  installCommand: z.string().nullable().optional(),
  installCommandWindows: z.string().nullable().optional(),
  requiredRunnerLabels: z.array(RunnerLabelSchema).max(32).default([]),
  loginCommand: z.string().nullable().optional(),
  authCheckCommand: z.string().nullable().optional(),
  modelsCommand: z.string().nullable().optional(),
  healthCheckCommand: z.string().nullable().optional(),
  quotaCommand: z.string().nullable().optional(),
  quotaRegex: z.string().nullable().optional(),
  quotaLabel: z.string().nullable().optional(),
  quotaUnit: ProviderQuotaUnitSchema.nullable().optional(),
  stateDirs: z.array(z.string().min(1)).default([]),
  enabled: z.boolean().default(true),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type CliCompanion = z.infer<typeof CliCompanionSchema>;

export const ProviderQuotaWindowSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  remainingPct: z.number().min(0).max(100).nullable().optional(),
  used: z.number().nonnegative().nullable().optional(),
  remaining: z.number().nonnegative().nullable().optional(),
  limit: z.number().nonnegative().nullable().optional(),
  unit: ProviderQuotaUnitSchema.default('percent'),
  unlimited: z.boolean().default(false),
  resetsAt: z.string().datetime().nullable().optional(),
});
export type ProviderQuotaWindow = z.infer<typeof ProviderQuotaWindowSchema>;

export const ProviderQuotaSnapshotSchema = z.object({
  providerId: z.string().min(1).optional(),
  source: ProviderQuotaSourceSchema,
  supported: z.boolean(),
  plan: z.string().nullable().optional(),
  windows: z.array(ProviderQuotaWindowSchema).default([]),
  checkedAt: z.string().datetime(),
  error: z.string().nullable().optional(),
});
export type ProviderQuotaSnapshot = z.infer<typeof ProviderQuotaSnapshotSchema>;

export const ShipPolicySchema = z.object({
  mode: ShipPolicyModeSchema.default('pr_only'),
  defaultBaseBranch: z.string().min(1).default('main'),
  requireCiPass: z.boolean().default(true),
  autoFixCi: z.boolean().default(true),
  maxCiFixAttempts: z.number().int().min(0).max(10).default(3),
  /** Run an attached read-only PR review session after CI passes. */
  enablePrReview: z.boolean().default(true),
  /** Automated fix attempts on the main session when PR review requests changes. */
  maxReviewFixAttempts: z.number().int().min(0).max(10).default(2),
  squashMerge: z.boolean().default(true),
  deleteBranchOnMerge: z.boolean().default(true),
  releaseBump: ReleaseBumpSchema.default('patch'),
  tagPrefix: z.string().default('v'),
  createGithubRelease: z.boolean().default(false),
  draftGithubRelease: z.boolean().optional(),
  releaseBranch: z.string().min(1).optional(),
});
export type ShipPolicy = z.infer<typeof ShipPolicySchema>;

// ---------------------------------------------------------------------------
// Repositories
// ---------------------------------------------------------------------------

export const RepoSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  slug: z.string().min(1),
  remoteUrl: z.string().min(1),
  localPath: z.string().min(1),
  defaultBranch: z.string().min(1).default('main'),
  githubOwner: z.string().min(1).nullable().optional(),
  githubRepo: z.string().min(1).nullable().optional(),
  shipPolicy: ShipPolicySchema,
  defaultRoutingPolicyId: z.string().min(1).nullable().optional(),
  worktreeBaseDir: z.string().min(1).nullable().optional(),
  setupScript: z.string().nullable().optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type Repo = z.infer<typeof RepoSchema>;

export const CreateRepoInputSchema = z.object({
  name: z.string().min(1),
  slug: z.string().min(1).optional(),
  remoteUrl: z.string().min(1),
  localPath: z.string().min(1),
  defaultBranch: z.string().min(1).default('main'),
  githubOwner: z.string().min(1).nullable().optional(),
  githubRepo: z.string().min(1).nullable().optional(),
  shipPolicy: ShipPolicySchema.partial().optional(),
  defaultRoutingPolicyId: z.string().min(1).nullable().optional(),
  worktreeBaseDir: z.string().min(1).nullable().optional(),
  setupScript: z.string().nullable().optional(),
});
export type CreateRepoInput = z.infer<typeof CreateRepoInputSchema>;

// ---------------------------------------------------------------------------
// Provider Accounts & Routing Policies
// ---------------------------------------------------------------------------

export const MIN_PROVIDER_HTTP_TIMEOUT_MS = 5_000;
export const MAX_PROVIDER_HTTP_TIMEOUT_MS = 600_000;

export const ProviderHttpTimeoutMsSchema = z
  .number()
  .int()
  .min(MIN_PROVIDER_HTTP_TIMEOUT_MS)
  .max(MAX_PROVIDER_HTTP_TIMEOUT_MS);

export const ProviderAccountSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  harness: HarnessTypeSchema,
  tier: RoutingTierSchema,
  model: z.string().min(1),
  allowedModels: z.array(z.string().min(1)).default([]),
  priority: z.number().int().default(100),
  enabled: z.boolean().default(true),
  healthState: ProviderHealthStateSchema.default('healthy'),
  cooldownUntil: z.string().datetime().nullable().optional(),
  lastError: z.string().nullable().optional(),
  lastErrorAt: z.string().datetime().nullable().optional(),
  consecutiveFailures: z.number().int().min(0).default(0),
  scheduleWindows: z.array(ScheduleWindowSchema).default([]),
  quotaConfig: QuotaConfigSchema.default({}),
  cliProfile: z.string().nullable().optional(),
  baseUrl: z.string().url().nullable().optional(),
  httpTimeoutMs: ProviderHttpTimeoutMsSchema.nullable().optional(),
  thinkingLevel: ThinkingLevelSchema.nullable().optional(),
  fallbackProviderId: z.string().min(1).nullable().optional(),
  metadata: z.record(z.string(), z.unknown()).default({}),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type ProviderAccount = z.infer<typeof ProviderAccountSchema>;

export const CreateProviderAccountInputSchema = z.object({
  name: z.string().min(1),
  harness: HarnessTypeSchema,
  tier: RoutingTierSchema,
  model: z.string().min(1),
  allowedModels: z.array(z.string().min(1)).optional(),
  priority: z.number().int().optional(),
  enabled: z.boolean().optional(),
  scheduleWindows: z.array(ScheduleWindowSchema).optional(),
  quotaConfig: QuotaConfigSchema.optional(),
  cliProfile: z.string().nullable().optional(),
  baseUrl: z.string().url().nullable().optional(),
  httpTimeoutMs: ProviderHttpTimeoutMsSchema.nullable().optional(),
  thinkingLevel: ThinkingLevelSchema.nullable().optional(),
  fallbackProviderId: z.string().min(1).nullable().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type CreateProviderAccountInput = z.infer<typeof CreateProviderAccountInputSchema>;

export const RoutingPhaseRuleSchema = z.object({
  phase: SessionPhaseSchema,
  tier: RoutingTierSchema,
  preferredAccountIds: z.array(z.string().min(1)).default([]),
  fallbackTiers: z.array(RoutingTierSchema).default([]),
  allowCrossHarnessFailover: z.boolean().default(true),
});
export type RoutingPhaseRule = z.infer<typeof RoutingPhaseRuleSchema>;

export const RoutingPolicySchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().nullable().optional(),
  defaultTier: RoutingTierSchema.default('medium'),
  phaseRules: z.array(RoutingPhaseRuleSchema).default([]),
  preferLocalWhenAvailable: z.boolean().default(false),
  maxFailoversPerTurn: z.number().int().min(0).max(10).default(3),
  isDefault: z.boolean().default(false),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type RoutingPolicy = z.infer<typeof RoutingPolicySchema>;

// ---------------------------------------------------------------------------
// Projects & Context
// ---------------------------------------------------------------------------

export const ProjectLinkSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  url: z.string().url(),
});
export type ProjectLink = z.infer<typeof ProjectLinkSchema>;

export const ProjectContextSelectionSchema = z.object({
  fileIds: z.array(z.string().min(1)).default([]),
  artifactIds: z.array(z.string().min(1)).default([]),
  envKeys: z.array(z.string().min(1)).default([]),
});
export type ProjectContextSelection = z.infer<typeof ProjectContextSelectionSchema>;

export const ProjectFileSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  filename: z.string().min(1),
  mimeType: z.string().min(1),
  sizeBytes: z.number().int().nonnegative(),
  storageKey: z.string().min(1),
  url: z.string().optional(),
  sha256: z.string().nullable().optional(),
  createdAt: z.string().datetime(),
});
export type ProjectFile = z.infer<typeof ProjectFileSchema>;

export const ProjectArtifactSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  name: z.string().min(1),
  kind: ArtifactKindSchema.default('custom'),
  content: z.string(),
  version: z.number().int().positive().default(1),
  sourceSessionId: z.string().min(1).nullable().optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type ProjectArtifact = z.infer<typeof ProjectArtifactSchema>;

export const ProjectEnvVarSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  key: z.string().min(1),
  isSecret: z.boolean().default(true),
  description: z.string().nullable().optional(),
  hasValue: z.boolean().default(true),
  valuePreview: z.string().nullable().optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type ProjectEnvVar = z.infer<typeof ProjectEnvVarSchema>;

export const BLOCKED_EPHEMERAL_DB_ENV_VARS = new Set<string>([
  'DATABASE_URL',
  'PATH',
  'HOME',
  'USER',
  'SHELL',
  'TERM',
  'TMP',
  'TEMP',
  'TMPDIR',
  'PWD',
  'OLDPWD',
  'IFS',
  'ENV',
  'BASH_ENV',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'NODE_OPTIONS',
  'NODE_PATH',
  'NODE_ENV',
  'PYTHONPATH',
  'RUBYOPT',
  'PERL5OPT',
  'GIT_SSH_COMMAND',
  'GIT_ASKPASS',
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'OPENROUTER_API_KEY',
  'API_KEY',
  'RUNNER_TOKEN',
  'RUNNER_TOKENS',
  'RUNNER_SHARED_SECRET',
  'STATIC_API_KEY',
  'MASTER_ENCRYPTION_KEY',
  'EPHEMERAL_PG_ADMIN_URL',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'S3_ACCESS_KEY',
  'S3_SECRET_KEY',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'SSL_CERT_FILE',
  'NODE_EXTRA_CA_CERTS',
]);

export const BLOCKED_EPHEMERAL_DB_ENV_PREFIXES = [
  'AGENTMESH_',
  'RUNNER_',
  'EPHEMERAL_PG_',
  'LD_',
  'DYLD_',
  'GIT_CONFIG_',
] as const;

export function isAllowedEphemeralDbEnvVar(name: string): boolean {
  if (!/^[A-Z_][A-Z0-9_]*$/.test(name) || name.length > 64) {
    return false;
  }
  if (BLOCKED_EPHEMERAL_DB_ENV_VARS.has(name)) {
    return false;
  }
  return !BLOCKED_EPHEMERAL_DB_ENV_PREFIXES.some((prefix) => name.startsWith(prefix));
}

export const EphemeralDbEnvVarSchema = z
  .string()
  .trim()
  .regex(/^[A-Z_][A-Z0-9_]*$/, 'Must be a valid uppercase environment variable name')
  .max(64)
  .refine(isAllowedEphemeralDbEnvVar, {
    message:
      'Reserved or sensitive env var names (such as DATABASE_URL, PATH, LD_PRELOAD, NODE_OPTIONS, RUNNER_*, AGENTMESH_*) are not allowed.',
  });

export const ProjectSchema = z.object({
  id: z.string().min(1),
  slug: z.string().min(1),
  name: z.string().min(1),
  description: z.string().default(''),
  icon: z.string().default('folder'),
  color: z.string().default('#6366f1'),
  instructions: z.string().default(''),
  links: z.array(ProjectLinkSchema).default([]),
  defaultRoutingPreset: z.string().min(1).nullable().optional(),
  homelabNamespaces: z.array(z.string()).default([]),
  requiredLabels: z.array(RunnerLabelSchema).default([]),
  /** Default runner target inherited by new sessions (`null` = Auto routing). */
  preferredRunner: RunnerTargetSchema.nullable().default(null),
  useWorktrees: z.boolean().default(true),
  securityScanEnabled: z.boolean().default(false),
  ephemeralDbEnabled: z.boolean().default(false),
  ephemeralDbEnvVar: EphemeralDbEnvVarSchema.default('TEST_DATABASE_URL'),
  pinned: z.boolean().default(false),
  archivedAt: z.string().datetime().nullable().optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type Project = z.infer<typeof ProjectSchema>;

export const CreateProjectInputSchema = z.object({
  name: z.string().min(1).max(120),
  slug: z.string().min(1).max(120).optional(),
  description: z.string().max(2000).optional(),
  icon: z.string().min(1).max(40).optional(),
  color: z.string().min(1).max(32).optional(),
  instructions: z.string().optional(),
  links: z.array(ProjectLinkSchema).optional(),
  defaultRoutingPreset: z.string().min(1).nullable().optional(),
  homelabNamespaces: z.array(z.string()).optional(),
  requiredLabels: z.array(RunnerLabelSchema).max(32).optional(),
  preferredRunner: RunnerTargetSchema.nullable().optional(),
  useWorktrees: z.boolean().optional(),
  securityScanEnabled: z.boolean().optional(),
  ephemeralDbEnabled: z.boolean().optional(),
  ephemeralDbEnvVar: EphemeralDbEnvVarSchema.optional(),
  repoIds: z.array(z.string().min(1)).optional(),
});
export type CreateProjectInput = z.infer<typeof CreateProjectInputSchema>;

export const UpdateProjectInputSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  slug: z.string().min(1).max(120).optional(),
  description: z.string().max(2000).optional(),
  icon: z.string().min(1).max(40).optional(),
  color: z.string().min(1).max(32).optional(),
  instructions: z.string().optional(),
  links: z.array(ProjectLinkSchema).optional(),
  defaultRoutingPreset: z.string().min(1).nullable().optional(),
  homelabNamespaces: z.array(z.string()).optional(),
  requiredLabels: z.array(RunnerLabelSchema).max(32).optional(),
  preferredRunner: RunnerTargetSchema.nullable().optional(),
  useWorktrees: z.boolean().optional(),
  securityScanEnabled: z.boolean().optional(),
  ephemeralDbEnabled: z.boolean().optional(),
  ephemeralDbEnvVar: EphemeralDbEnvVarSchema.optional(),
  pinned: z.boolean().optional(),
  archivedAt: z.string().datetime().nullable().optional(),
});
export type UpdateProjectInput = z.infer<typeof UpdateProjectInputSchema>;

// ---------------------------------------------------------------------------
// Sessions, Messages, Attachments, Tool Events, Artifacts
// ---------------------------------------------------------------------------

export const SessionSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1).nullable().optional(),
  repoId: z.string().min(1).nullable().optional(),
  /**
   * Set when this session is an attached child of another session. `'pr_review'`
   * child sessions are read-only reviewers spawned by the Ship lifecycle and are
   * hidden from the top-level sidebar list (reachable via the parent's Ship tab).
   */
  sessionKind: SessionKindSchema.default('standard'),
  parentSessionId: z.string().min(1).nullable().optional(),
  title: z.string().min(1),
  goal: z.string().default(''),
  mode: SessionModeSchema.default('interactive'),
  phase: SessionPhaseSchema.default('chat'),
  status: SessionStatusSchema.default('idle'),
  pinned: z.boolean().default(false),
  branchName: z.string().nullable().optional(),
  baseBranch: z.string().min(1).default('main'),
  worktreePath: z.string().nullable().optional(),
  activeHarness: HarnessTypeSchema.nullable().optional(),
  activeAccountId: z.string().nullable().optional(),
  activeModel: z.string().nullable().optional(),
  activeTier: RoutingTierSchema.nullable().optional(),
  routingPolicyId: z.string().nullable().optional(),
  /** Maps accountId or harness -> native CLI session id for native resume */
  externalSessionIds: z.record(z.string(), z.string()).default({}),
  shipPolicyOverride: ShipPolicySchema.partial().nullable().optional(),
  projectContextSelection: ProjectContextSelectionSchema.default({
    fileIds: [],
    artifactIds: [],
    envKeys: [],
  }),
  computerUse: z.boolean().default(false),
  /** Whether persistent memory context + the `agentmesh-memory` MCP server are active for this session. */
  memoryEnabled: z.boolean().default(true),
  /** Session-specific runner labels; effective labels are the union with project labels (+ `computer-use`). */
  requiredLabels: z.array(RunnerLabelSchema).max(32).default([]),
  /** Explicit runner target for this session (`null` = Auto). Single source of truth once created. */
  preferredRunner: RunnerTargetSchema.nullable().optional(),
  /** Runner that most recently ran a turn on this session; survives server restarts. */
  lastRunnerId: z.string().min(1).nullable().optional(),
  prNumber: z.number().int().positive().nullable().optional(),
  prUrl: z.string().url().nullable().optional(),
  lastError: z.string().nullable().optional(),
  turnCount: z.number().int().min(0).default(0),
  createdBy: z.string().nullable().optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  archivedAt: z.string().datetime().nullable().optional(),
});
export type Session = z.infer<typeof SessionSchema>;

export const CreateSessionInputSchema = z.object({
  projectId: z.string().min(1).nullable().optional(),
  repoId: z.string().min(1).nullable().optional(),
  title: z.string().min(1).optional(),
  goal: z.string().default(''),
  mode: SessionModeSchema.default('interactive'),
  phase: SessionPhaseSchema.default('chat'),
  baseBranch: z.string().min(1).optional(),
  branchName: z.string().min(1).optional(),
  routingPolicyId: z.string().min(1).nullable().optional(),
  preferredAccountId: z.string().min(1).nullable().optional(),
  preferredTier: RoutingTierSchema.nullable().optional(),
  shipPolicyOverride: ShipPolicySchema.partial().nullable().optional(),
  projectContextSelection: ProjectContextSelectionSchema.partial().optional(),
  computerUse: z.boolean().optional(),
  memoryEnabled: z.boolean().optional(),
  requiredLabels: z.array(RunnerLabelSchema).max(32).optional(),
  /** Omit to inherit the project default; send `null` explicitly to force Auto. */
  preferredRunner: RunnerTargetSchema.nullable().optional(),
  pinned: z.boolean().optional(),
  initialMessage: z.string().min(1).optional(),
});
export type CreateSessionInput = z.infer<typeof CreateSessionInputSchema>;

export const AttachmentSchema = z.object({
  id: z.string().min(1),
  sessionId: z.string().min(1),
  messageId: z.string().nullable().optional(),
  filename: z.string().min(1),
  mimeType: z.string().min(1),
  sizeBytes: z.number().int().nonnegative(),
  storageKey: z.string().min(1),
  url: z.string().optional(),
  sha256: z.string().optional(),
  createdAt: z.string().datetime(),
});
export type Attachment = z.infer<typeof AttachmentSchema>;

export const MessageActivityThoughtSchema = z.object({
  id: z.string().min(1),
  kind: z.literal('thought'),
  text: z.string(),
  timestamp: z.string().datetime(),
});
export type MessageActivityThought = z.infer<typeof MessageActivityThoughtSchema>;

export const MessageActivityNoteSchema = z.object({
  id: z.string().min(1),
  kind: z.literal('note'),
  text: z.string(),
  timestamp: z.string().datetime(),
});
export type MessageActivityNote = z.infer<typeof MessageActivityNoteSchema>;

export const MessageActivityToolSchema = z.object({
  id: z.string().min(1),
  kind: z.literal('tool'),
  toolCallId: z.string().min(1),
  toolName: z.string().min(1),
  status: ToolEventStatusSchema,
  input: z.unknown().optional(),
  output: z.unknown().optional(),
  error: z.string().nullable().optional(),
  durationMs: z.number().int().nonnegative().nullable().optional(),
  timestamp: z.string().datetime(),
});
export type MessageActivityTool = z.infer<typeof MessageActivityToolSchema>;

export const MessageActivityItemSchema = z.discriminatedUnion('kind', [
  MessageActivityThoughtSchema,
  MessageActivityNoteSchema,
  MessageActivityToolSchema,
]);
export type MessageActivityItem = z.infer<typeof MessageActivityItemSchema>;

export const MessageSchema = z.object({
  id: z.string().min(1),
  sessionId: z.string().min(1),
  turnId: z.string().nullable().optional(),
  role: MessageRoleSchema,
  content: z.string(),
  thought: z.string().nullable().optional(),
  harness: HarnessTypeSchema.nullable().optional(),
  accountId: z.string().nullable().optional(),
  model: z.string().nullable().optional(),
  attachments: z.array(AttachmentSchema).default([]),
  activity: z.array(MessageActivityItemSchema).default([]),
  turnDurationMs: z.number().int().nonnegative().nullable().optional(),
  metadata: z.record(z.string(), z.unknown()).default({}),
  createdAt: z.string().datetime(),
});
export type Message = z.infer<typeof MessageSchema>;

export const ToolEventSchema = z.object({
  id: z.string().min(1),
  sessionId: z.string().min(1),
  turnId: z.string().min(1),
  toolCallId: z.string().min(1),
  toolName: z.string().min(1),
  status: ToolEventStatusSchema,
  input: z.unknown().optional(),
  output: z.unknown().optional(),
  error: z.string().nullable().optional(),
  durationMs: z.number().int().nonnegative().nullable().optional(),
  createdAt: z.string().datetime(),
});
export type ToolEvent = z.infer<typeof ToolEventSchema>;

export const SessionArtifactSchema = z.object({
  id: z.string().min(1),
  sessionId: z.string().min(1),
  kind: ArtifactKindSchema,
  title: z.string().min(1),
  content: z.string(),
  version: z.number().int().positive().default(1),
  createdByHarness: HarnessTypeSchema.nullable().optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type SessionArtifact = z.infer<typeof SessionArtifactSchema>;

// ---------------------------------------------------------------------------
// Usage Ledger & Ship Runs
// ---------------------------------------------------------------------------

export const UsageLedgerEntrySchema = z.object({
  id: z.string().min(1),
  sessionId: z.string().min(1),
  turnId: z.string().min(1),
  accountId: z.string().min(1),
  harness: HarnessTypeSchema,
  tier: RoutingTierSchema,
  model: z.string().min(1),
  phase: SessionPhaseSchema,
  inputTokens: z.number().int().nonnegative().default(0),
  outputTokens: z.number().int().nonnegative().default(0),
  cacheReadTokens: z.number().int().nonnegative().default(0),
  cacheWriteTokens: z.number().int().nonnegative().default(0),
  estimatedCostUsd: z.number().nonnegative().default(0),
  durationMs: z.number().int().nonnegative().default(0),
  success: z.boolean().default(true),
  httpStatus: z.number().int().nullable().optional(),
  errorCode: z.string().nullable().optional(),
  createdAt: z.string().datetime(),
});
export type UsageLedgerEntry = z.infer<typeof UsageLedgerEntrySchema>;

export const ContextBreakdownCategoryKeySchema = z.enum([
  'system_prompt',
  'system_tools',
  'mcp_tools',
  'repo_instructions',
  'memory',
  'skills',
  'project_context',
  'messages',
  'reasoning',
  'tool_io',
  'unattributed',
  'buffer',
]);
export type ContextBreakdownCategoryKey = z.infer<typeof ContextBreakdownCategoryKeySchema>;

export const ContextBreakdownItemSchema = z.object({
  key: ContextBreakdownCategoryKeySchema,
  label: z.string().min(1),
  tokens: z.number().int().nonnegative(),
  detail: z.string().optional(),
});
export type ContextBreakdownItem = z.infer<typeof ContextBreakdownItemSchema>;

export const ContextBreakdownSchema = z.object({
  source: z.enum(['native', 'estimated']),
  items: z.array(ContextBreakdownItemSchema),
  capturedAt: z.string().datetime().optional(),
});
export type ContextBreakdown = z.infer<typeof ContextBreakdownSchema>;

/**
 * Per-session context-window snapshot + cumulative usage totals derived from
 * the session's usage ledger. Powers the Composer context pill and the
 * SideDrawer "Context Usage" card.
 */
export const SessionContextUsageSchema = z.object({
  /** Context tokens used by the most recent turn that reported a context fill. */
  currentContextTokens: z.number().int().nonnegative(),
  /** Effective context-window limit (harness-reported, provider override, or built-in map). */
  contextWindowTokens: z.number().int().positive().nullable(),
  lastInputTokens: z.number().int().nonnegative(),
  lastOutputTokens: z.number().int().nonnegative(),
  lastCacheReadTokens: z.number().int().nonnegative(),
  lastCacheWriteTokens: z.number().int().nonnegative(),
  totalInputTokens: z.number().int().nonnegative(),
  totalOutputTokens: z.number().int().nonnegative(),
  totalCacheReadTokens: z.number().int().nonnegative(),
  totalCacheWriteTokens: z.number().int().nonnegative(),
  totalCostUsd: z.number().nonnegative(),
  turnCount: z.number().int().nonnegative(),
  model: z.string().nullable(),
  providerId: z.string().nullable(),
  updatedAt: z.string().datetime().nullable(),
  contextBreakdown: ContextBreakdownSchema.nullable().optional(),
});
export type SessionContextUsage = z.infer<typeof SessionContextUsageSchema>;

export const ShipRunSchema = z.object({
  id: z.string().min(1),
  sessionId: z.string().min(1),
  repoId: z.string().min(1),
  policyMode: ShipPolicyModeSchema,
  status: ShipRunStatusSchema,
  branchName: z.string().min(1),
  baseBranch: z.string().min(1),
  prNumber: z.number().int().positive().nullable().optional(),
  prUrl: z.string().url().nullable().optional(),
  ciStatus: CiStatusSchema.default('unknown'),
  ciFixAttempts: z.number().int().min(0).default(0),
  mergeCommitSha: z.string().nullable().optional(),
  releaseTag: z.string().nullable().optional(),
  releaseUrl: z.string().url().nullable().optional(),
  error: z.string().nullable().optional(),
  logs: z.array(z.string()).default([]),
  startedAt: z.string().datetime(),
  completedAt: z.string().datetime().nullable().optional(),
  updatedAt: z.string().datetime(),
});
export type ShipRun = z.infer<typeof ShipRunSchema>;

// ---------------------------------------------------------------------------
// Skills
// ---------------------------------------------------------------------------

export const SkillSourceSchema = z.enum([
  'agentmesh',
  'agy',
  'copilot',
  'claude',
  'codex',
  'agents',
]);
export type SkillSource = z.infer<typeof SkillSourceSchema>;

export const SkillScopeSchema = z.enum(['builtin', 'user', 'plugin', 'custom']);
export type SkillScope = z.infer<typeof SkillScopeSchema>;

export const CustomSkillModeHintSchema = z.enum(['inherit', 'grill_me', 'autopilot']);
export type CustomSkillModeHint = z.infer<typeof CustomSkillModeHintSchema>;

export const CustomSkillTriggerModeSchema = z.enum(['manual', 'auto', 'always']);
export type CustomSkillTriggerMode = z.infer<typeof CustomSkillTriggerModeSchema>;

export const CompanionFileSchema = z
  .object({
    relativePath: z
      .string()
      .min(1)
      .max(512)
      .refine(
        (p) =>
          !p.startsWith('/') &&
          !p.startsWith('\\') &&
          !/^[a-zA-Z]:/.test(p) &&
          !p.includes('\0') &&
          p.split(/[\\/]/).every((seg) => seg.length > 0 && seg !== '.' && seg !== '..'),
        'relativePath must be a safe relative path without traversal segments',
      ),
    contentBase64: z.string().max(MAX_SKILL_COMPANION_BASE64_LENGTH),
    sizeBytes: z.number().int().nonnegative().max(MAX_SKILL_COMPANION_FILE_BYTES),
  })
  .superRefine((val, ctx) => {
    const decodedBytes = decodeAndMeasureBase64Bytes(val.contentBase64);
    if (decodedBytes === null) {
      ctx.addIssue({
        code: 'custom',
        path: ['contentBase64'],
        message: 'contentBase64 must be valid base64 without whitespace.',
      });
      return;
    }
    if (decodedBytes > MAX_SKILL_COMPANION_FILE_BYTES) {
      ctx.addIssue({
        code: 'custom',
        path: ['contentBase64'],
        message: `Companion file exceeds maximum size of ${MAX_SKILL_COMPANION_FILE_BYTES} bytes.`,
      });
      return;
    }
    if (decodedBytes !== val.sizeBytes) {
      ctx.addIssue({
        code: 'custom',
        path: ['sizeBytes'],
        message: `sizeBytes (${val.sizeBytes}) does not match decoded base64 length (${decodedBytes}).`,
      });
    }
  });
export type CompanionFile = z.infer<typeof CompanionFileSchema>;

export const CompanionFilesArraySchema = z
  .array(CompanionFileSchema)
  .max(MAX_SKILL_COMPANION_FILES_PER_SKILL)
  .superRefine((files, ctx) => {
    let totalBytes = 0;
    for (const f of files) {
      const decoded = decodeAndMeasureBase64Bytes(f.contentBase64) ?? 0;
      totalBytes += decoded;
      if (totalBytes > MAX_SKILL_COMPANION_TOTAL_BYTES) {
        ctx.addIssue({
          code: 'custom',
          message: `Companion files exceed maximum total size of ${MAX_SKILL_COMPANION_TOTAL_BYTES} bytes per skill.`,
        });
        return;
      }
    }
  });

export const SkillPackageSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1).max(200),
  command: z.string().min(1).max(2000),
  projectId: z.string().min(1).nullable().default(null),
  defaultTriggerMode: CustomSkillTriggerModeSchema.default('auto'),
  skillCount: z.number().int().nonnegative().optional(),
  lastInstalledAt: z.string().datetime(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type SkillPackage = z.infer<typeof SkillPackageSchema>;

export const HarvestedSkillCandidateSchema = z.object({
  name: z.string().min(1).max(120),
  description: z.string().max(500).default(''),
  content: z.string().min(1).max(64_000),
  sourcePath: z.string().min(1).max(512),
  slug: z.string().min(1).max(120),
  companionFiles: CompanionFilesArraySchema.default([]),
});
export type HarvestedSkillCandidate = z.infer<typeof HarvestedSkillCandidateSchema>;

export const NpxSkillPreviewRequestSchema = z.object({
  command: z.string().trim().min(1).max(2000),
});
export type NpxSkillPreviewRequest = z.infer<typeof NpxSkillPreviewRequestSchema>;

export const NpxSkillCommitRequestSchema = z.object({
  command: z.string().trim().min(1).max(2000),
  packageName: z.string().trim().min(1).max(200).optional(),
  projectId: z
    .union([z.string().trim().min(1), z.literal(''), z.null()])
    .optional()
    .transform((v) => (v === '' || v === undefined ? null : v)),
  defaultTriggerMode: CustomSkillTriggerModeSchema.default('auto'),
  selectedSkills: z.array(HarvestedSkillCandidateSchema).min(1).max(MAX_SKILLS_PER_PACKAGE_COMMIT),
});
export type NpxSkillCommitRequest = z.input<typeof NpxSkillCommitRequestSchema>;

export const UpdateSkillPackageOptionsSchema = z
  .object({
    pruneStale: z.boolean().default(false),
  })
  .default({ pruneStale: false });
export type UpdateSkillPackageOptions = z.input<typeof UpdateSkillPackageOptionsSchema>;

export const SkillInfoSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().default(''),
  source: SkillSourceSchema,
  sourceLabel: z.string().min(1),
  scope: SkillScopeSchema.default('builtin'),
  filePath: z.string().nullable().optional(),
  slashCommand: z.string().nullable().optional(),
  content: z.string(),
  editable: z.boolean().optional(),
  customSkillId: z.string().nullable().optional(),
  projectId: z.string().nullable().optional(),
  modeHint: CustomSkillModeHintSchema.optional(),
  triggerMode: CustomSkillTriggerModeSchema.optional(),
  autoInject: z.boolean().optional(),
  enabled: z.boolean().optional(),
  packageId: z.string().nullable().optional(),
  packageName: z.string().nullable().optional(),
  companionFileCount: z.number().int().nonnegative().optional(),
  updatedAt: z.string().nullable().optional(),
});
export type SkillInfo = z.infer<typeof SkillInfoSchema>;

export const RESERVED_SKILL_SLASH_COMMANDS = ['/grill-me', '/ship', '/patch'] as const;
export const SKILL_SLASH_COMMAND_TOKEN_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;

/**
 * Normalizes a custom skill slash command (e.g. `Review ` -> `/review`),
 * validating characters and rejecting commands reserved by AgentMesh.
 */
export function normalizeSlashCommand(raw?: string | null): string | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  const withSlash = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  const token = withSlash.slice(1);
  if (!SKILL_SLASH_COMMAND_TOKEN_RE.test(token)) {
    throw new Error(
      'Slash command must start with a letter or digit and contain only lowercase letters, digits, hyphens, or underscores (max 63 chars).',
    );
  }
  if ((RESERVED_SKILL_SLASH_COMMANDS as readonly string[]).includes(withSlash)) {
    throw new Error(`Slash command "${withSlash}" is reserved by AgentMesh.`);
  }
  return withSlash;
}

const OptionalSlashCommandSchema = z
  .union([z.string(), z.null()])
  .optional()
  .transform((val, ctx) => {
    if (val === undefined) return undefined;
    if (val === null) return null;
    const trimmed = val.trim();
    if (!trimmed) return null;
    try {
      return normalizeSlashCommand(trimmed);
    } catch (err) {
      ctx.addIssue({
        code: 'custom',
        message: err instanceof Error ? err.message : 'Invalid slash command',
      });
      return z.NEVER;
    }
  });

export const CustomSkillSchema = z
  .object({
    id: z.string().min(1),
    projectId: z.string().min(1).nullable().default(null),
    name: z.string().min(1).max(120),
    description: z.string().max(500).default(''),
    slashCommand: z.string().min(2).max(64).nullable().default(null),
    modeHint: CustomSkillModeHintSchema.default('inherit'),
    triggerMode: CustomSkillTriggerModeSchema.optional(),
    autoInject: z.boolean().default(false),
    enabled: z.boolean().default(true),
    content: z.string().min(1).max(64_000),
    packageId: z.string().min(1).nullable().optional(),
    packageName: z.string().min(1).nullable().optional(),
    sourcePath: z.string().min(1).nullable().optional(),
    companionFiles: CompanionFilesArraySchema.nullable().optional(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .transform((val) => {
    const triggerMode: CustomSkillTriggerMode =
      val.triggerMode ?? (val.autoInject ? 'always' : 'manual');
    return {
      ...val,
      triggerMode,
      autoInject: triggerMode === 'always',
    };
  });
export type CustomSkill = z.infer<typeof CustomSkillSchema>;

export const CreateCustomSkillSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    description: z.string().trim().max(500).default(''),
    slashCommand: OptionalSlashCommandSchema.transform((v) => v ?? null),
    projectId: z
      .union([z.string().trim().min(1), z.literal(''), z.null()])
      .optional()
      .transform((v) => (v === '' || v === undefined ? null : v)),
    modeHint: CustomSkillModeHintSchema.default('inherit'),
    triggerMode: CustomSkillTriggerModeSchema.optional(),
    autoInject: z.boolean().optional(),
    enabled: z.boolean().default(true),
    content: z.string().trim().min(1).max(64_000),
  })
  .transform((val) => {
    const triggerMode: CustomSkillTriggerMode =
      val.triggerMode ?? (val.autoInject === true ? 'always' : 'auto');
    return {
      ...val,
      triggerMode,
      autoInject: triggerMode === 'always',
    };
  });
export type CreateCustomSkillInput = z.input<typeof CreateCustomSkillSchema>;

export const UpdateCustomSkillSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    description: z.string().trim().max(500).optional(),
    slashCommand: OptionalSlashCommandSchema,
    projectId: z
      .union([z.string().trim().min(1), z.literal(''), z.null()])
      .optional()
      .transform((v) => (v === '' ? null : v)),
    modeHint: CustomSkillModeHintSchema.optional(),
    triggerMode: CustomSkillTriggerModeSchema.optional(),
    autoInject: z.boolean().optional(),
    enabled: z.boolean().optional(),
    content: z.string().trim().min(1).max(64_000).optional(),
  })
  .transform((val) => {
    if (val.triggerMode !== undefined) {
      return {
        ...val,
        triggerMode: val.triggerMode,
        autoInject: val.triggerMode === 'always',
      };
    }
    if (val.autoInject !== undefined) {
      const triggerMode: CustomSkillTriggerMode = val.autoInject ? 'always' : 'manual';
      return {
        ...val,
        triggerMode,
        autoInject: val.autoInject,
      };
    }
    return val;
  });
export type UpdateCustomSkillInput = z.input<typeof UpdateCustomSkillSchema>;

// ---------------------------------------------------------------------------
// Persistent Memory (Global & Project scoped)
// ---------------------------------------------------------------------------

export const MemoryScopeSchema = z.enum(['global', 'project']);
export type MemoryScope = z.infer<typeof MemoryScopeSchema>;

export const MemoryCategorySchema = z.enum([
  'preference',
  'architecture',
  'convention',
  'fact',
  'workflow',
  'troubleshooting',
  'other',
]);
export type MemoryCategory = z.infer<typeof MemoryCategorySchema>;

export const MemorySourceSchema = z.enum(['user', 'agent']);
export type MemorySource = z.infer<typeof MemorySourceSchema>;

export const MEMORY_TITLE_MAX_LENGTH = 200;
export const MEMORY_CONTENT_MAX_LENGTH = 32_000;
export const MEMORY_TAG_MAX_LENGTH = 48;
/** Hard validation cap: inputs above this are rejected by Zod (keeps legacy rows parseable). */
export const MEMORY_TAGS_MAX_COUNT = 16;
/** Soft guidance cap: writes are silently truncated to this many tags (after normalize/dedupe). */
export const MEMORY_TAGS_SOFT_CAP = 6;

const MemoryTagsSchema = z
  .array(z.string().trim().min(1).max(MEMORY_TAG_MAX_LENGTH))
  .max(MEMORY_TAGS_MAX_COUNT);

/** Normalizes a raw tag list: trims, drops empties, lowercases, de-duplicates, and truncates to the soft cap. */
export function normalizeMemoryTags(
  tags: readonly (string | null | undefined)[] | null | undefined,
): string[] {
  if (!tags) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const tag of tags) {
    if (typeof tag !== 'string') continue;
    const normalized = tag.trim().toLowerCase().replace(/\s+/g, '-');
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized.slice(0, MEMORY_TAG_MAX_LENGTH));
    if (out.length >= MEMORY_TAGS_SOFT_CAP) break;
  }
  return out;
}

export const MemoryDtoSchema = z.object({
  id: z.string().min(1),
  scope: MemoryScopeSchema,
  projectId: z.string().min(1).nullable(),
  title: z.string().min(1).max(MEMORY_TITLE_MAX_LENGTH),
  content: z.string().max(MEMORY_CONTENT_MAX_LENGTH),
  category: MemoryCategorySchema.default('other'),
  tags: MemoryTagsSchema.default([]),
  pinned: z.boolean().default(false),
  source: MemorySourceSchema.default('user'),
  sourceSessionId: z.string().min(1).nullable().optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  lastAccessedAt: z.string().datetime().nullable().optional(),
});
export type MemoryDto = z.infer<typeof MemoryDtoSchema>;

export const CreateMemoryInputSchema = z.object({
  scope: MemoryScopeSchema.default('global'),
  projectId: z
    .union([z.string().trim().min(1), z.literal(''), z.null()])
    .optional()
    .transform((v) => (v === '' || v === undefined ? null : v)),
  title: z.string().trim().min(1).max(MEMORY_TITLE_MAX_LENGTH),
  content: z.string().trim().min(1).max(MEMORY_CONTENT_MAX_LENGTH),
  category: MemoryCategorySchema.default('other'),
  tags: MemoryTagsSchema.optional(),
  pinned: z.boolean().default(false),
  source: MemorySourceSchema.default('user'),
  sourceSessionId: z.string().min(1).nullable().optional(),
});
export type CreateMemoryInput = z.input<typeof CreateMemoryInputSchema>;

export const UpdateMemoryInputSchema = z.object({
  scope: MemoryScopeSchema.optional(),
  projectId: z
    .union([z.string().trim().min(1), z.literal(''), z.null()])
    .optional()
    .transform((v) => (v === '' ? null : v)),
  title: z.string().trim().min(1).max(MEMORY_TITLE_MAX_LENGTH).optional(),
  content: z.string().trim().min(1).max(MEMORY_CONTENT_MAX_LENGTH).optional(),
  category: MemoryCategorySchema.optional(),
  tags: MemoryTagsSchema.optional(),
  pinned: z.boolean().optional(),
});
export type UpdateMemoryInput = z.input<typeof UpdateMemoryInputSchema>;

const QueryBooleanSchema = z
  .union([z.boolean(), z.enum(['true', 'false'])])
  .transform((v) => (typeof v === 'boolean' ? v : v === 'true'));

export const MemorySearchQuerySchema = z.object({
  q: z.string().trim().max(500).optional(),
  scope: z
    .union([MemoryScopeSchema, z.literal('all')])
    .optional(),
  projectId: z.string().trim().min(1).nullable().optional(),
  category: MemoryCategorySchema.optional(),
  tag: z.string().trim().min(1).max(MEMORY_TAG_MAX_LENGTH).optional(),
  source: MemorySourceSchema.optional(),
  pinned: QueryBooleanSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).default(0),
});
export type MemorySearchQuery = z.infer<typeof MemorySearchQuerySchema>;

// ---------------------------------------------------------------------------
// Centralized CLI Auth Vault
// ---------------------------------------------------------------------------

export const AuthVaultScopeTypeSchema = z.enum(['harness', 'companion']);
export type AuthVaultScopeType = z.infer<typeof AuthVaultScopeTypeSchema>;

export const AuthVaultBundleFileSchema = z.object({
  relativePath: z
    .string()
    .min(1)
    .max(512)
    .refine(
      (p) => !p.startsWith('/') && !p.startsWith('\\') && !/^[a-zA-Z]:/.test(p) && !p.split(/[\\/]/).includes('..'),
      'relativePath must be a safe relative path without traversal segments',
    ),
  contentBase64: z.string(),
  mode: z.number().int().min(0).max(0o777).optional(),
});
export type AuthVaultBundleFile = z.infer<typeof AuthVaultBundleFileSchema>;

export const AuthVaultBundleMetadataSchema = z.object({
  id: z.string().min(1),
  scopeType: AuthVaultScopeTypeSchema,
  scopeKey: z.string().min(1),
  cliProfile: z.string().default(''),
  contentHash: z.string().min(1),
  version: z.number().int().positive(),
  sourceRunnerId: z.string().nullable().optional(),
  sourcePlatform: z.string().nullable().optional(),
  accountHint: z.string().nullable().optional(),
  fileCount: z.number().int().nonnegative().optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type AuthVaultBundleMetadata = z.infer<typeof AuthVaultBundleMetadataSchema>;

export const AuthVaultBundlePayloadSchema = z.object({
  scopeType: AuthVaultScopeTypeSchema,
  scopeKey: z.string().min(1),
  cliProfile: z.string().default(''),
  contentHash: z.string().min(1),
  version: z.number().int().positive().default(1),
  /** Version this payload was derived from (used for optimistic CAS on `reason: 'refresh'`). */
  baseVersion: z.number().int().positive().nullable().optional(),
  accountHint: z.string().nullable().optional(),
  files: z.array(AuthVaultBundleFileSchema).default([]),
});
export type AuthVaultBundlePayload = z.infer<typeof AuthVaultBundlePayloadSchema>;

export function formatAuthVaultBundleKey(
  scopeType: AuthVaultScopeType,
  scopeKey: string,
  cliProfile?: string | null,
): string {
  return `${scopeType}:${scopeKey}:${cliProfile?.trim() ?? ''}`;
}

// ---------------------------------------------------------------------------
// User-Configurable MCP Servers (Global & Project scoped)
// ---------------------------------------------------------------------------

/**
 * MCP server names reserved for AgentMesh built-in runner plumbing. User
 * configs may never register or override these (they would break platform
 * capabilities such as computer use, memory, and skills).
 */
export const RESERVED_MCP_SERVER_NAMES = [
  'playwright',
  'agentmesh-desktop',
  'agentmesh-memory',
  'agentmesh-skills',
  'agentmesh-ephemeral-db',
  'agentmesh-artifacts',
] as const;

export const MCP_SERVER_NAME_MAX_LENGTH = 64;
/** Slug-safe server name: lowercase letters, digits, dots, underscores, hyphens. */
export const MCP_SERVER_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const MCP_SERVER_MAX_ENTRIES = 64;
export const MCP_SERVER_MAX_ARGS = 64;

export const McpTransportSchema = z.enum(['stdio', 'http', 'sse']);
export type McpTransport = z.infer<typeof McpTransportSchema>;

export const McpServerScopeSchema = z.enum(['global', 'project']);
export type McpServerScope = z.infer<typeof McpServerScopeSchema>;

export const McpServerEntryKindSchema = z.enum(['env', 'header']);
export type McpServerEntryKind = z.infer<typeof McpServerEntryKindSchema>;

/** True when the transport connects to a remote URL instead of a stdio subprocess. */
export function isRemoteMcpTransport(transport: McpTransport): boolean {
  return transport === 'http' || transport === 'sse';
}

/** Validates a user-supplied MCP server name (slug-safe, non-reserved). */
export function validateMcpServerName(raw: string): string {
  const name = raw.trim().toLowerCase();
  if (!MCP_SERVER_NAME_RE.test(name)) {
    throw new Error(
      'MCP server name must start with a letter or digit and contain only lowercase letters, digits, dots, underscores, or hyphens (max 64 chars).',
    );
  }
  if ((RESERVED_MCP_SERVER_NAMES as readonly string[]).includes(name)) {
    throw new Error(`MCP server name "${name}" is reserved by AgentMesh.`);
  }
  return name;
}

/** Validates a remote MCP URL: must parse and use `http:` or `https:`. */
export function validateMcpServerUrl(raw: string): string {
  const url = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('MCP server URL must be a valid absolute URL.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('MCP server URL must use the http:// or https:// scheme.');
  }
  return url;
}

/**
 * An MCP server env var (stdio) or HTTP header (remote) entry as returned by
 * the API. Secret values are write-only: `value` is `null` and `hasValue`
 * indicates a stored ciphertext exists. Non-secret values are plaintext.
 */
export const McpServerEntryDtoSchema = z.object({
  id: z.string().min(1),
  kind: McpServerEntryKindSchema,
  key: z.string().min(1).max(200),
  value: z.string().nullable().default(null),
  hasValue: z.boolean().default(false),
  isSecret: z.boolean().default(true),
});
export type McpServerEntryDto = z.infer<typeof McpServerEntryDtoSchema>;

export const DelegatedToolAccessSchema = z.enum(['read', 'write']);
export type DelegatedToolAccess = z.infer<typeof DelegatedToolAccessSchema>;

export {
  McpApprovalModeSchema,
  McpToolPolicySchema,
  McpToolPolicyEntrySchema,
  MCP_TOOL_POLICY_MAX_ENTRIES,
} from './mcp-approvals.js';

export const DelegatedAllowedToolSchema = z.object({
  name: z.string().trim().min(1).max(200),
  access: DelegatedToolAccessSchema.default('write'),
});
export type DelegatedAllowedTool = z.infer<typeof DelegatedAllowedToolSchema>;

export const DelegatedToolPrefixSchema = z
  .string()
  .trim()
  .min(1)
  .max(32)
  .regex(/^[a-z0-9_-]+$/, 'Tool prefix must contain only lowercase letters, numbers, underscores, and hyphens.');
export type DelegatedToolPrefix = z.infer<typeof DelegatedToolPrefixSchema>;

export const McpServerDtoSchema = z.object({
  id: z.string().min(1),
  scope: McpServerScopeSchema,
  projectId: z.string().min(1).nullable(),
  name: z.string().min(1).max(MCP_SERVER_NAME_MAX_LENGTH),
  description: z.string().max(500).default(''),
  transport: McpTransportSchema,
  command: z.string().max(2000).nullable().default(null),
  args: z.array(z.string().max(2000)).max(MCP_SERVER_MAX_ARGS).default([]),
  url: z.string().max(2000).nullable().default(null),
  enabled: z.boolean().default(true),
  allowInPlanMode: z.boolean().default(false),
  /** Approval gating mode for agent-turn tool calls from this server. */
  approvalMode: McpApprovalModeSchema.default('off'),
  /** Per-tool read/write/deny policies applied when `approvalMode` gates. */
  toolPolicies: z.array(McpToolPolicyEntrySchema).max(MCP_TOOL_POLICY_MAX_ENTRIES).default([]),
  allowDelegation: z.boolean().default(false),
  delegatedAllowedTools: z.array(DelegatedAllowedToolSchema).max(500).default([]),
  delegatedToolPrefix: z.string().max(32).nullable().default(null),
  env: z.array(McpServerEntryDtoSchema).max(MCP_SERVER_MAX_ENTRIES).default([]),
  headers: z.array(McpServerEntryDtoSchema).max(MCP_SERVER_MAX_ENTRIES).default([]),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type McpServerDto = z.infer<typeof McpServerDtoSchema>;

/** Env/header entry on create: every entry must carry an initial value. */
const McpServerEntryCreateSchema = z.object({
  kind: McpServerEntryKindSchema,
  key: z.string().trim().min(1).max(200),
  value: z.string().max(8000),
  isSecret: z.boolean().default(true),
});

/**
 * Env/header entry on update, matched by (kind, key):
 * - `value` set -> rotate/replace the stored value.
 * - `value` omitted -> preserve the existing stored value (secrets keep their ciphertext).
 * - key absent from the list -> delete the entry.
 */
const McpServerEntryUpdateSchema = z.object({
  kind: McpServerEntryKindSchema,
  key: z.string().trim().min(1).max(200),
  value: z.string().max(8000).optional(),
  isSecret: z.boolean().optional(),
});

function refineMcpServerFields(
  val: {
    scope: 'global' | 'project';
    projectId: string | null;
    name?: string;
    transport: 'stdio' | 'http' | 'sse';
    command?: string;
    args?: string[];
    url?: string;
    env?: readonly { kind: string; key: string }[];
    headers?: readonly { kind: string; key: string }[];
  },
  ctx: z.RefinementCtx,
  requireName: boolean,
): void {
  if (requireName) {
    const name = val.name?.trim();
    if (!name) {
      ctx.addIssue({ code: 'custom', path: ['name'], message: 'name is required.' });
    } else {
      try {
        validateMcpServerName(name);
      } catch (err) {
        ctx.addIssue({
          code: 'custom',
          path: ['name'],
          message: err instanceof Error ? err.message : 'Invalid MCP server name',
        });
      }
    }
  }

  if (val.scope === 'global' && val.projectId !== null) {
    ctx.addIssue({
      code: 'custom',
      path: ['projectId'],
      message: 'Global MCP servers must not have a projectId.',
    });
  }
  if (val.scope === 'project' && !val.projectId) {
    ctx.addIssue({
      code: 'custom',
      path: ['projectId'],
      message: 'Project MCP servers require a projectId.',
    });
  }

  if (val.transport === 'stdio') {
    if (!val.command?.trim()) {
      ctx.addIssue({
        code: 'custom',
        path: ['command'],
        message: 'stdio MCP servers require a command.',
      });
    }
    if (val.url?.trim()) {
      ctx.addIssue({
        code: 'custom',
        path: ['url'],
        message: 'stdio MCP servers must not set a url.',
      });
    }
    if (val.headers && val.headers.length > 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['headers'],
        message: 'stdio MCP servers do not accept HTTP headers; use env entries instead.',
      });
    }
    for (const entry of val.env ?? []) {
      if (entry.kind !== 'env') {
        ctx.addIssue({
          code: 'custom',
          path: ['env'],
          message: 'stdio MCP servers only accept env entries.',
        });
      }
    }
  } else {
    const url = val.url?.trim();
    if (!url) {
      ctx.addIssue({
        code: 'custom',
        path: ['url'],
        message: 'Remote MCP servers require a url.',
      });
    } else {
      try {
        validateMcpServerUrl(url);
      } catch (err) {
        ctx.addIssue({
          code: 'custom',
          path: ['url'],
          message: err instanceof Error ? err.message : 'Invalid MCP server URL',
        });
      }
    }
    if (val.command?.trim()) {
      ctx.addIssue({
        code: 'custom',
        path: ['command'],
        message: 'Remote MCP servers must not set a command.',
      });
    }
    if (val.args && val.args.length > 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['args'],
        message: 'Remote MCP servers do not accept command args.',
      });
    }
    if (val.env && val.env.length > 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['env'],
        message: 'Remote MCP servers do not accept env entries; use headers instead.',
      });
    }
    for (const entry of val.headers ?? []) {
      if (entry.kind !== 'header') {
        ctx.addIssue({
          code: 'custom',
          path: ['headers'],
          message: 'Remote MCP servers only accept header entries.',
        });
      }
    }
  }

  const seen = new Set<string>();
  for (const entry of [...(val.env ?? []), ...(val.headers ?? [])]) {
    const dedupeKey = `${entry.kind}:${entry.key}`;
    if (seen.has(dedupeKey)) {
      ctx.addIssue({
        code: 'custom',
        message: `Duplicate entry "${entry.key}".`,
      });
      return;
    }
    seen.add(dedupeKey);
  }
}

export const CreateMcpServerInputSchema = z
  .object({
    scope: McpServerScopeSchema.default('global'),
    projectId: z
      .union([z.string().trim().min(1), z.literal(''), z.null()])
      .optional()
      .transform((v) => (v === '' || v === undefined ? null : v)),
    name: z.string().trim().min(1).max(MCP_SERVER_NAME_MAX_LENGTH),
    description: z.string().trim().max(500).default(''),
    transport: McpTransportSchema,
    command: z.string().trim().max(2000).optional(),
    args: z.array(z.string().trim().min(1).max(2000)).max(MCP_SERVER_MAX_ARGS).optional(),
    url: z.string().trim().max(2000).optional(),
    enabled: z.boolean().default(true),
    allowInPlanMode: z.boolean().default(false),
    approvalMode: McpApprovalModeSchema.default('off'),
    toolPolicies: z
      .array(McpToolPolicyEntrySchema)
      .max(MCP_TOOL_POLICY_MAX_ENTRIES)
      .optional()
      .default([]),
    allowDelegation: z.boolean().default(false),
    delegatedAllowedTools: z.array(DelegatedAllowedToolSchema).max(500).default([]),
    delegatedToolPrefix: z
      .union([DelegatedToolPrefixSchema, z.literal(''), z.null()])
      .optional()
      .transform((v) => (v === '' || v === undefined ? null : v)),
    env: z.array(McpServerEntryCreateSchema).max(MCP_SERVER_MAX_ENTRIES).optional(),
    headers: z.array(McpServerEntryCreateSchema).max(MCP_SERVER_MAX_ENTRIES).optional(),
  })
  .superRefine((val, ctx) => {
    refineMcpServerFields(val, ctx, true);
  });
export type CreateMcpServerInput = z.input<typeof CreateMcpServerInputSchema>;

export const UpdateMcpServerInputSchema = z
  .object({
    name: z.string().trim().min(1).max(MCP_SERVER_NAME_MAX_LENGTH).optional(),
    description: z.string().trim().max(500).optional(),
    transport: McpTransportSchema.optional(),
    command: z.string().trim().max(2000).nullable().optional(),
    args: z.array(z.string().trim().min(1).max(2000)).max(MCP_SERVER_MAX_ARGS).optional(),
    url: z.string().trim().max(2000).nullable().optional(),
    enabled: z.boolean().optional(),
    allowInPlanMode: z.boolean().optional(),
    approvalMode: McpApprovalModeSchema.optional(),
    toolPolicies: z
      .array(McpToolPolicyEntrySchema)
      .max(MCP_TOOL_POLICY_MAX_ENTRIES)
      .optional(),
    allowDelegation: z.boolean().optional(),
    delegatedAllowedTools: z.array(DelegatedAllowedToolSchema).max(500).optional(),
    delegatedToolPrefix: z
      .union([DelegatedToolPrefixSchema, z.literal(''), z.null()])
      .optional()
      .transform((v) => (v === '' ? null : v)),
    env: z.array(McpServerEntryUpdateSchema).max(MCP_SERVER_MAX_ENTRIES).optional(),
    headers: z.array(McpServerEntryUpdateSchema).max(MCP_SERVER_MAX_ENTRIES).optional(),
  })
  .superRefine((val, ctx) => {
    // Validate name/entries shape unconditionally; transport/url/command
    // cross-field checks run against the *final* merged state in the store
    // (partial updates may legitimately change only one side), but we still
    // reject obviously contradictory payloads here.
    if (val.name !== undefined) {
      try {
        validateMcpServerName(val.name);
      } catch (err) {
        ctx.addIssue({
          code: 'custom',
          path: ['name'],
          message: err instanceof Error ? err.message : 'Invalid MCP server name',
        });
      }
    }
    if (val.transport === 'stdio') {
      if (val.url !== undefined && val.url !== null && val.url.trim()) {
        ctx.addIssue({
          code: 'custom',
          path: ['url'],
          message: 'stdio MCP servers must not set a url.',
        });
      }
      if (val.headers !== undefined && val.headers.length > 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['headers'],
          message: 'stdio MCP servers do not accept HTTP headers.',
        });
      }
    }
    if (val.transport !== undefined && !isRemoteMcpTransport(val.transport)) {
      if (val.env !== undefined) {
        for (const entry of val.env) {
          if (entry.kind !== 'env') {
            ctx.addIssue({
              code: 'custom',
              path: ['env'],
              message: 'stdio MCP servers only accept env entries.',
            });
          }
        }
      }
    }
    if (val.transport !== undefined && isRemoteMcpTransport(val.transport)) {
      if (val.command !== undefined && val.command !== null && val.command.trim()) {
        ctx.addIssue({
          code: 'custom',
          path: ['command'],
          message: 'Remote MCP servers must not set a command.',
        });
      }
      if (val.env !== undefined && val.env.length > 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['env'],
          message: 'Remote MCP servers do not accept env entries.',
        });
      }
      for (const entry of val.headers ?? []) {
        if (entry.kind !== 'header') {
          ctx.addIssue({
            code: 'custom',
            path: ['headers'],
            message: 'Remote MCP servers only accept header entries.',
          });
        }
      }
    }
    const seen = new Set<string>();
    for (const entry of [...(val.env ?? []), ...(val.headers ?? [])]) {
      const dedupeKey = `${entry.kind}:${entry.key}`;
      if (seen.has(dedupeKey)) {
        ctx.addIssue({
          code: 'custom',
          message: `Duplicate entry "${entry.key}".`,
        });
        return;
      }
      seen.add(dedupeKey);
    }
  });
export type UpdateMcpServerInput = z.input<typeof UpdateMcpServerInputSchema>;

/** Tool descriptor returned by a successful MCP `tools/list` probe. */
export const McpServerToolInfoSchema = z.object({
  name: z.string().min(1).max(200),
  description: z.string().max(2000).default(''),
});
export type McpServerToolInfo = z.infer<typeof McpServerToolInfoSchema>;

/** Result of the on-demand runner-side "Test connection" probe. */
export const TestMcpServerResultSchema = z.object({
  ok: z.boolean(),
  latencyMs: z.number().int().nonnegative(),
  toolCount: z.number().int().nonnegative().default(0),
  tools: z.array(McpServerToolInfoSchema).max(200).default([]),
  error: z.string().nullable().default(null),
});
export type TestMcpServerResult = z.infer<typeof TestMcpServerResultSchema>;

/** Optional body for `POST /api/mcp-servers/:id/test`. */
export const TestMcpServerRequestSchema = z.object({
  runnerId: z.string().trim().min(1).optional(),
});
export type TestMcpServerRequest = z.input<typeof TestMcpServerRequestSchema>;

/** Tool descriptor returned by API-pod discovery for delegated HTTP MCP servers. */
export const DiscoveredMcpServerToolSchema = z.object({
  name: z.string().min(1).max(200),
  description: z.string().max(4000).default(''),
  inputSchema: z.record(z.string(), z.unknown()).default({ type: 'object' }),
});
export type DiscoveredMcpServerTool = z.infer<typeof DiscoveredMcpServerToolSchema>;

/** Response for `POST /api/mcp-servers/:id/discover-tools`. */
export const DiscoverMcpServerToolsResponseSchema = z.object({
  ok: z.boolean(),
  latencyMs: z.number().int().nonnegative(),
  tools: z.array(DiscoveredMcpServerToolSchema).max(500).default([]),
  error: z.string().nullable().default(null),
});
export type DiscoverMcpServerToolsResponse = z.infer<typeof DiscoverMcpServerToolsResponseSchema>;
