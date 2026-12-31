import { z } from 'zod';
import {
  CiStatusSchema,
  CostTierSchema,
  HarnessTypeSchema,
  ProviderHealthStateSchema,
  SessionPhaseSchema,
  SessionStatusSchema,
  ShipPolicyModeSchema,
  ShipReleaseWorkflowStateSchema,
  ShipRunStatusSchema,
  UsageFailureReasonSchema,
} from './domain.js';
import {
  SecurityFindingCategorySchema,
  SecurityFindingSeveritySchema,
  SecurityScanStatusSchema,
  SecuritySummarySchema,
} from './security.js';

export const AnalyticsRangeSchema = z.enum(['7d', '14d', '30d', '90d']);
export type AnalyticsRange = z.infer<typeof AnalyticsRangeSchema>;

export const AnalyticsPhaseBucketSchema = z.enum([
  'grill_plan',
  'implement',
  'review',
  'ci_fix',
]);
export type AnalyticsPhaseBucket = z.infer<typeof AnalyticsPhaseBucketSchema>;

export const ANALYTICS_PHASE_BUCKET_LABELS: Record<AnalyticsPhaseBucket, string> = {
  grill_plan: 'Grill / Plan',
  implement: 'Implement',
  review: 'Review',
  ci_fix: 'CI Fix',
};

export const ANALYTICS_PHASE_BUCKET_ORDER: readonly AnalyticsPhaseBucket[] = [
  'grill_plan',
  'implement',
  'review',
  'ci_fix',
] as const;

export function mapSessionPhaseToAnalyticsBucket(
  phase: string | null | undefined,
): AnalyticsPhaseBucket | null {
  switch (phase) {
    case 'grill_me':
    case 'chat':
    case 'triage':
      return 'grill_plan';
    case 'implement':
      return 'implement';
    case 'pr_review':
      return 'review';
    case 'ci_fix':
      return 'ci_fix';
    default:
      return null;
  }
}

export const DashboardAnalyticsQuerySchema = z.object({
  range: AnalyticsRangeSchema.default('7d'),
  projectId: z.string().min(1).optional(),
});
export type DashboardAnalyticsQuery = z.infer<typeof DashboardAnalyticsQuerySchema>;

export const AttentionWaitingUserItemSchema = z.object({
  kind: z.literal('waiting_user'),
  id: z.string(),
  sessionId: z.string(),
  projectId: z.string().nullable(),
  projectName: z.string().nullable(),
  title: z.string(),
  phase: SessionPhaseSchema,
  waitingSince: z.string(),
  durationMs: z.number().int().nonnegative(),
});

export const AttentionFailedSessionItemSchema = z.object({
  kind: z.literal('failed_session'),
  id: z.string(),
  sessionId: z.string(),
  projectId: z.string().nullable(),
  projectName: z.string().nullable(),
  title: z.string(),
  phase: SessionPhaseSchema,
  status: SessionStatusSchema,
  lastActivityAt: z.string(),
  errorSummary: z.string().nullable(),
});

export const AttentionStalledSessionItemSchema = z.object({
  kind: z.literal('stalled_session'),
  id: z.string(),
  sessionId: z.string(),
  projectId: z.string().nullable(),
  projectName: z.string().nullable(),
  title: z.string(),
  phase: SessionPhaseSchema,
  status: SessionStatusSchema,
  lastActivityAt: z.string(),
  stalledMs: z.number().int().nonnegative(),
  errorSummary: z.string().nullable(),
});

export const AttentionFailedShipItemSchema = z.object({
  kind: z.literal('failed_ship'),
  id: z.string(),
  sessionId: z.string(),
  shipRunId: z.string(),
  projectId: z.string().nullable(),
  projectName: z.string().nullable(),
  title: z.string(),
  prNumber: z.number().int().nullable(),
  branchName: z.string(),
  lastError: z.string().nullable(),
  updatedAt: z.string(),
});

export const AttentionSecurityFindingItemSchema = z.object({
  kind: z.literal('security_finding'),
  id: z.string(),
  findingId: z.string(),
  projectId: z.string(),
  projectName: z.string(),
  repoId: z.string().nullable(),
  severity: SecurityFindingSeveritySchema,
  category: SecurityFindingCategorySchema,
  title: z.string(),
  filePath: z.string().nullable(),
  packageName: z.string().nullable(),
  lastSeenAt: z.string(),
});

export const AttentionQueueItemSchema = z.discriminatedUnion('kind', [
  AttentionWaitingUserItemSchema,
  AttentionFailedSessionItemSchema,
  AttentionStalledSessionItemSchema,
  AttentionFailedShipItemSchema,
  AttentionSecurityFindingItemSchema,
]);
export type AttentionQueueItem = z.infer<typeof AttentionQueueItemSchema>;

/** Attached `pr_review` child session for an actively reviewing ship run. */
export const DashboardActiveShipReviewSchema = z.object({
  sessionId: z.string(),
  status: SessionStatusSchema,
  providerName: z.string().nullable(),
  lastActivityAt: z.string(),
});
export type DashboardActiveShipReview = z.infer<typeof DashboardActiveShipReviewSchema>;

/**
 * Compact projection of an active ship run onto a dashboard active session.
 * Mirrors only summary fields the Dashboard needs (stage label, check counts,
 * active job/step, release pointers, reviewer session) — never full
 * `pipelineDetails` step arrays — so the polled overview payload stays small.
 */
export const DashboardActiveShipSchema = z.object({
  id: z.string(),
  status: ShipRunStatusSchema,
  branchName: z.string(),
  prNumber: z.number().int().nullable(),
  prUrl: z.string().nullable(),
  ciStatus: CiStatusSchema,
  ciFixAttempts: z.number().int().nonnegative(),
  reviewFixAttempts: z.number().int().nonnegative(),
  ciChecksTotal: z.number().int().nonnegative(),
  ciChecksCompleted: z.number().int().nonnegative(),
  releaseJobsTotal: z.number().int().nonnegative(),
  releaseJobsCompleted: z.number().int().nonnegative(),
  activeJobName: z.string().nullable(),
  activeStepName: z.string().nullable(),
  releaseTag: z.string().nullable(),
  releaseWorkflowStatus: ShipReleaseWorkflowStateSchema,
  releaseQueuedBehindTag: z.string().nullable(),
  releaseCoalescedIntoRunId: z.string().nullable(),
  lastError: z.string().nullable(),
  review: DashboardActiveShipReviewSchema.nullable(),
});
export type DashboardActiveShip = z.infer<typeof DashboardActiveShipSchema>;

/** Count of active ship runs grouped by the stage they are working on. */
export const DashboardShippingBreakdownSchema = z.object({
  pushing: z.number().int().nonnegative(),
  ci: z.number().int().nonnegative(),
  reviewing: z.number().int().nonnegative(),
  fixing: z.number().int().nonnegative(),
  merging: z.number().int().nonnegative(),
  releasing: z.number().int().nonnegative(),
});
export type DashboardShippingBreakdown = z.infer<typeof DashboardShippingBreakdownSchema>;

export const DashboardOverviewKpisSchema = z.object({
  needsInput: z.number().int().nonnegative(),
  running: z.number().int().nonnegative(),
  shipping: z.number().int().nonnegative(),
  shippingBreakdown: DashboardShippingBreakdownSchema.optional(),
  openFindings: z.number().int().nonnegative(),
  openFindingsTotal: z.number().int().nonnegative(),
  criticalFindings: z.number().int().nonnegative(),
  highFindings: z.number().int().nonnegative(),
});
export type DashboardOverviewKpis = z.infer<typeof DashboardOverviewKpisSchema>;

export const DashboardPulse7dSchema = z.object({
  totalTurns: z.number().int().nonnegative(),
  successRate: z.number().nullable(),
  fallbackCount: z.number().int().nonnegative(),
  medianTurnMs: z.number().nullable(),
});
export type DashboardPulse7d = z.infer<typeof DashboardPulse7dSchema>;

export const DashboardActiveSessionSchema = z.object({
  id: z.string(),
  title: z.string(),
  projectId: z.string().nullable(),
  projectName: z.string().nullable(),
  phase: SessionPhaseSchema,
  status: SessionStatusSchema,
  shipPolicyMode: ShipPolicyModeSchema.nullable(),
  providerId: z.string().nullable(),
  providerName: z.string().nullable(),
  costTier: CostTierSchema.nullable(),
  harnessType: HarnessTypeSchema.nullable(),
  phaseEnteredAt: z.string(),
  lastActivityAt: z.string(),
  elapsedMs: z.number().int().nonnegative(),
  isStalled: z.boolean(),
  activeShip: DashboardActiveShipSchema.nullable().default(null),
});
export type DashboardActiveSession = z.infer<typeof DashboardActiveSessionSchema>;

export const DashboardReadyToShipSessionSchema = z.object({
  id: z.string(),
  title: z.string(),
  projectId: z.string().nullable(),
  projectName: z.string().nullable(),
  repoId: z.string(),
  branchName: z.string().nullable(),
  phase: SessionPhaseSchema,
  shipPolicyMode: ShipPolicyModeSchema.nullable(),
  providerId: z.string().nullable(),
  providerName: z.string().nullable(),
  costTier: CostTierSchema.nullable(),
  harnessType: HarnessTypeSchema.nullable(),
  lastActivityAt: z.string(),
});
export type DashboardReadyToShipSession = z.infer<
  typeof DashboardReadyToShipSessionSchema
>;

export const DashboardCompletedSessionSchema = z.object({
  id: z.string(),
  title: z.string(),
  projectId: z.string().nullable(),
  projectName: z.string().nullable(),
  repoId: z.string().nullable(),
  repoName: z.string().nullable(),
  branchName: z.string().nullable(),
  prNumber: z.number().int().nullable(),
  prUrl: z.string().nullable(),
  releaseTag: z.string().nullable(),
  releaseUrl: z.string().nullable(),
  updatedAt: z.string(),
});
export type DashboardCompletedSession = z.infer<
  typeof DashboardCompletedSessionSchema
>;

export const DashboardRunnerSummarySchema = z.object({
  runnerId: z.string(),
  name: z.string(),
  status: z.enum(['online', 'standby', 'offline']),
  activeTurns: z.number().int().nonnegative(),
  maxConcurrentTurns: z.number().int().positive(),
  labels: z.array(z.string()),
});

export const DashboardProviderSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  harnessType: HarnessTypeSchema,
  costTier: CostTierSchema,
  healthState: ProviderHealthStateSchema,
  enabled: z.boolean(),
  cooldownUntil: z.string().nullable(),
});

export const DashboardSecurityProjectSummarySchema = z.object({
  projectId: z.string(),
  projectName: z.string(),
  projectColor: z.string(),
  securityScanEnabled: z.boolean(),
  openSummary: SecuritySummarySchema,
  lastScanStatus: SecurityScanStatusSchema.nullable(),
  lastScanAt: z.string().nullable(),
  scanInProgress: z.boolean(),
});
export type DashboardSecurityProjectSummary = z.infer<
  typeof DashboardSecurityProjectSummarySchema
>;

export const DashboardRecentShipSchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  sessionTitle: z.string(),
  projectId: z.string().nullable(),
  projectName: z.string().nullable(),
  prNumber: z.number().int().nullable(),
  prUrl: z.string().nullable(),
  branchName: z.string(),
  mergedAt: z.string(),
  releaseTag: z.string().nullable(),
  releaseUrl: z.string().nullable(),
});
export type DashboardRecentShip = z.infer<typeof DashboardRecentShipSchema>;

export const DashboardOverviewResponseSchema = z.object({
  kpis: DashboardOverviewKpisSchema,
  pulse7d: DashboardPulse7dSchema,
  attentionQueue: z.array(AttentionQueueItemSchema),
  attentionQueueTotal: z.number().int().nonnegative().optional(),
  attentionQueueTruncated: z.boolean().optional(),
  activeSessions: z.array(DashboardActiveSessionSchema),
  readyToShip: z.array(DashboardReadyToShipSessionSchema).default([]),
  readyToShipTotal: z.number().int().nonnegative().optional(),
  completedSessions: z.array(DashboardCompletedSessionSchema).default([]),
  completedSessionsTotal: z.number().int().nonnegative().optional(),
  runnersAndProviders: z.object({
    runners: z.array(DashboardRunnerSummarySchema),
    providers: z.array(DashboardProviderSummarySchema),
    onlineRunnerCount: z.number().int().nonnegative(),
    standbyRunnerCount: z.number().int().nonnegative(),
    healthyProviderCount: z.number().int().nonnegative(),
    degradedProviderCount: z.number().int().nonnegative(),
  }),
  securityByProject: z.array(DashboardSecurityProjectSummarySchema),
  recentShips: z.array(DashboardRecentShipSchema),
  generatedAt: z.string(),
});
export type DashboardOverviewResponse = z.infer<typeof DashboardOverviewResponseSchema>;

export const FallbackCauseBreakdownSchema = z.object({
  timeout: z.number().int().nonnegative(),
  rate_limit: z.number().int().nonnegative(),
  crash: z.number().int().nonnegative(),
  runner_disconnect: z.number().int().nonnegative(),
  auth_failure: z.number().int().nonnegative(),
  context_overflow: z.number().int().nonnegative(),
  other: z.number().int().nonnegative(),
});
export type FallbackCauseBreakdown = z.infer<typeof FallbackCauseBreakdownSchema>;

export const CostTierPhaseBucketSchema = z.object({
  bucket: AnalyticsPhaseBucketSchema,
  label: z.string(),
  localTurns: z.number().int().nonnegative(),
  subscriptionTurns: z.number().int().nonnegative(),
  meteredTurns: z.number().int().nonnegative(),
  localTokens: z.number().int().nonnegative(),
  subscriptionTokens: z.number().int().nonnegative(),
  meteredTokens: z.number().int().nonnegative(),
  meteredCostUsd: z.number().nonnegative(),
});
export type CostTierPhaseBucket = z.infer<typeof CostTierPhaseBucketSchema>;

export const ProviderReliabilityRowSchema = z.object({
  providerId: z.string(),
  name: z.string(),
  harnessType: HarnessTypeSchema.nullable(),
  costTier: CostTierSchema,
  turns: z.number().int().nonnegative(),
  successTurns: z.number().int().nonnegative(),
  successRate: z.number().nullable(),
  failovers: z.number().int().nonnegative(),
  timeouts: z.number().int().nonnegative(),
  rateLimits: z.number().int().nonnegative(),
  crashes: z.number().int().nonnegative(),
  runnerDisconnects: z.number().int().nonnegative(),
});
export type ProviderReliabilityRow = z.infer<typeof ProviderReliabilityRowSchema>;

export const ModelLatencyRowSchema = z.object({
  providerId: z.string(),
  modelId: z.string(),
  label: z.string(),
  costTier: CostTierSchema,
  turns: z.number().int().nonnegative(),
  medianMs: z.number().nullable(),
  p95Ms: z.number().nullable(),
});
export type ModelLatencyRow = z.infer<typeof ModelLatencyRowSchema>;

export const PhaseDurationRowSchema = z.object({
  phase: z.string(),
  label: z.string(),
  kind: z.enum(['active_compute', 'waiting_user', 'ship_wait']),
  totalMs: z.number().nonnegative(),
  eventCount: z.number().int().nonnegative(),
  avgMs: z.number().nonnegative(),
});
export type PhaseDurationRow = z.infer<typeof PhaseDurationRowSchema>;

export const DashboardShipQualitySchema = z.object({
  totalShipRuns: z.number().int().nonnegative(),
  mergedCount: z.number().int().nonnegative(),
  failedCount: z.number().int().nonnegative(),
  stalledCount: z.number().int().nonnegative(),
  cancelledCount: z.number().int().nonnegative(),
  firstPassCiRate: z.number().nullable(),
  firstPassCiPassed: z.number().int().nonnegative(),
  firstPassCiTotal: z.number().int().nonnegative(),
  firstPassReviewRate: z.number().nullable(),
  firstPassReviewPassed: z.number().int().nonnegative(),
  firstPassReviewTotal: z.number().int().nonnegative(),
  avgCiFixAttempts: z.number().nullable(),
  avgCiPasses: z.number().nullable(),
  avgReviewFixAttempts: z.number().nullable(),
  avgReviewPasses: z.number().nullable(),
  mergeRate: z.number().nullable(),
  statusBreakdown: z.array(
    z.object({
      status: ShipRunStatusSchema,
      count: z.number().int().nonnegative(),
    }),
  ),
});
export type DashboardShipQuality = z.infer<typeof DashboardShipQualitySchema>;

/**
 * Ship quality scoped to the PRs attributed to a single model. Averages divide
 * only by evaluated runs (skipped / unreviewed / still-pending runs excluded);
 * "passes" counts `1 + fixAttempts` so `1.0` means a clean first try.
 */
export const ModelShipQualitySchema = z.object({
  attributedPrs: z.number().int().nonnegative(),
  mergedPrs: z.number().int().nonnegative(),
  mixedPrs: z.number().int().nonnegative(),
  ciEvaluated: z.number().int().nonnegative(),
  firstPassCiPassed: z.number().int().nonnegative(),
  firstPassCiRate: z.number().nullable(),
  avgCiPasses: z.number().nullable(),
  avgCiFixAttempts: z.number().nullable(),
  reviewEvaluated: z.number().int().nonnegative(),
  firstPassReviewPassed: z.number().int().nonnegative(),
  firstPassReviewRate: z.number().nullable(),
  avgReviewPasses: z.number().nullable(),
  avgReviewFixAttempts: z.number().nullable(),
});
export type ModelShipQuality = z.infer<typeof ModelShipQualitySchema>;

export const ModelPhaseCellSchema = z.object({
  turns: z.number().int().nonnegative(),
  successRate: z.number().nullable(),
  successTurns: z.number().int().nonnegative(),
});
export type ModelPhaseCell = z.infer<typeof ModelPhaseCellSchema>;

export const ModelCapabilityRowSchema = z.object({
  providerId: z.string(),
  modelId: z.string(),
  label: z.string(),
  costTier: CostTierSchema,
  totalTurns: z.number().int().nonnegative(),
  /** Overall (all-phase) clean turn count backing `successRate`. */
  successTurns: z.number().int().nonnegative(),
  successRate: z.number().nullable(),
  /** Kept for backwards compatibility with existing API consumers. */
  phases: z.object({
    grill_plan: ModelPhaseCellSchema,
    implement: ModelPhaseCellSchema,
    review: ModelPhaseCellSchema,
    ci_fix: ModelPhaseCellSchema,
  }),
  shipQuality: ModelShipQualitySchema,
  fallbackOutPct: z.number().nullable(),
  failoverOutTurns: z.number().int().nonnegative(),
  medianTurnMs: z.number().nullable(),
});
export type ModelCapabilityRow = z.infer<typeof ModelCapabilityRowSchema>;

export const DashboardAnalyticsKpisSchema = z.object({
  totalTurns: z.number().int().nonnegative(),
  localOffloadPct: z.number().nullable(),
  localOffloadDeltaPts: z.number().nullable(),
  firstPassCiRate: z.number().nullable(),
  avgCiPasses: z.number().nullable(),
  firstPassReviewRate: z.number().nullable(),
  avgReviewPasses: z.number().nullable(),
  fallbackCount: z.number().int().nonnegative(),
  fallbackBreakdown: FallbackCauseBreakdownSchema,
  medianTurnMs: z.number().nullable(),
  meteredCostUsd: z.number().nonnegative(),
  meteredTurns: z.number().int().nonnegative(),
});
export type DashboardAnalyticsKpis = z.infer<typeof DashboardAnalyticsKpisSchema>;

export const DashboardAnalyticsResponseSchema = z.object({
  range: AnalyticsRangeSchema,
  projectId: z.string().nullable(),
  since: z.string(),
  until: z.string(),
  kpis: DashboardAnalyticsKpisSchema,
  costTierByPhase: z.array(CostTierPhaseBucketSchema),
  reliability: z.object({
    byProvider: z.array(ProviderReliabilityRowSchema),
    fallbackCauses: FallbackCauseBreakdownSchema,
  }),
  speedBottlenecks: z.object({
    byModel: z.array(ModelLatencyRowSchema),
    phaseDurations: z.array(PhaseDurationRowSchema),
  }),
  shipQuality: DashboardShipQualitySchema,
  modelMatrix: z.array(ModelCapabilityRowSchema),
  generatedAt: z.string(),
});
export type DashboardAnalyticsResponse = z.infer<typeof DashboardAnalyticsResponseSchema>;

export const ScanAllSecurityResponseSchema = z.object({
  triggered: z.array(
    z.object({
      projectId: z.string(),
      projectName: z.string(),
      scanCount: z.number().int().nonnegative(),
    }),
  ),
  skipped: z.array(
    z.object({
      projectId: z.string(),
      projectName: z.string(),
      reason: z.enum(['already_scanning', 'no_linked_repos', 'archived']),
    }),
  ),
  errors: z.array(
    z.object({
      projectId: z.string(),
      projectName: z.string(),
      message: z.string(),
    }),
  ),
});
export type ScanAllSecurityResponse = z.infer<typeof ScanAllSecurityResponseSchema>;

export { UsageFailureReasonSchema };
