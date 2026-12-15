import { z } from 'zod';
import {
  BenchmarkArtifactKindSchema,
  BenchmarkCaptureConfigSchema,
  BenchmarkCaptureStepSchema,
  BenchmarkConsoleEntrySchema,
  RunnerBenchmarkScreenshotPayloadSchema,
  type BenchmarkArtifactKind,
  type BenchmarkCaptureConfig,
  type BenchmarkCaptureStep,
  type BenchmarkConsoleEntry,
  type RunnerBenchmarkScreenshotPayload,
} from './benchmark-capture.js';
import { GitFileChangeSchema } from './runner-rpc.js';

export {
  BenchmarkArtifactKindSchema,
  BenchmarkCaptureConfigSchema,
  BenchmarkCaptureStepSchema,
  BenchmarkConsoleEntrySchema,
  RunnerBenchmarkScreenshotPayloadSchema,
};
export type {
  BenchmarkArtifactKind,
  BenchmarkCaptureConfig,
  BenchmarkCaptureStep,
  BenchmarkConsoleEntry,
  RunnerBenchmarkScreenshotPayload,
};

// ---------------------------------------------------------------------------
// Benchmark Enums
// ---------------------------------------------------------------------------

export const BenchmarkModeSchema = z.enum(['inference', 'agentic']);
export type BenchmarkMode = z.infer<typeof BenchmarkModeSchema>;

export const BenchmarkRunStatusSchema = z.enum([
  'queued',
  'running',
  'completed',
  'failed',
  'cancelled',
]);
export type BenchmarkRunStatus = z.infer<typeof BenchmarkRunStatusSchema>;

export const BenchmarkCellStatusSchema = z.enum([
  'queued',
  'preparing',
  'running',
  'verifying',
  'capturing',
  'judging',
  'completed',
  'failed',
  'cancelled',
]);
export type BenchmarkCellStatus = z.infer<typeof BenchmarkCellStatusSchema>;

// ---------------------------------------------------------------------------
// Visual Rubric, Screenshot, & Comparative Ranking Schemas
// ---------------------------------------------------------------------------

export const BenchmarkRubricCriterionSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1).max(120),
  weight: z.number().min(0).max(100),
  description: z.string().max(1000),
});
export type BenchmarkRubricCriterion = z.infer<typeof BenchmarkRubricCriterionSchema>;

export const BenchmarkJudgeCriterionScoreSchema = z.object({
  criterionId: z.string().min(1),
  name: z.string().min(1),
  score: z.number().min(0),
  maxScore: z.number().positive(),
  notes: z.string().default(''),
});
export type BenchmarkJudgeCriterionScore = z.infer<typeof BenchmarkJudgeCriterionScoreSchema>;

export const BenchmarkScreenshotSchema = z.object({
  label: z.string().min(1),
  storageKey: z.string().min(1),
  url: z.string().min(1),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  capturedAt: z.string().datetime(),
  diffFromPrevPct: z.number().min(0).max(100).optional(),
});
export type BenchmarkScreenshot = z.infer<typeof BenchmarkScreenshotSchema>;

export const BenchmarkCellArtifactSchema = z.object({
  kind: BenchmarkArtifactKindSchema,
  source: z.enum(['output_text', 'worktree_file']),
  filePath: z.string().nullable().optional(),
  htmlContent: z.string().nullable().optional(),
  truncatedOutputWarning: z.boolean().default(false),
  captureStatus: z.enum(['pending', 'captured', 'skipped', 'failed']).default('pending'),
  captureError: z.string().nullable().optional(),
  screenshots: z.array(BenchmarkScreenshotSchema).default([]),
  consoleLogs: z.array(BenchmarkConsoleEntrySchema).default([]),
  runtimeErrorCount: z.number().int().nonnegative().default(0),
  nonEmptyRender: z.boolean().nullable().optional(),
  animationDeltaPct: z.number().min(0).max(100).nullable().optional(),
  capturedAt: z.string().datetime().nullable().optional(),
});
export type BenchmarkCellArtifact = z.infer<typeof BenchmarkCellArtifactSchema>;

export const BenchmarkComparativeRankingEntrySchema = z.object({
  rank: z.number().int().positive(),
  cellId: z.string().min(1),
  targetLabel: z.string().min(1),
  score: z.number().nullable().optional(),
  summary: z.string(),
});
export type BenchmarkComparativeRankingEntry = z.infer<typeof BenchmarkComparativeRankingEntrySchema>;

export const BenchmarkComparativeRankingSchema = z.object({
  promptId: z.string().min(1),
  promptLabel: z.string().min(1),
  providerId: z.string().min(1),
  modelId: z.string().min(1),
  usedVision: z.boolean().default(false),
  verdict: z.string(),
  rankings: z.array(BenchmarkComparativeRankingEntrySchema).default([]),
  judgedAt: z.string().datetime(),
  error: z.string().nullable().optional(),
});
export type BenchmarkComparativeRanking = z.infer<typeof BenchmarkComparativeRankingSchema>;

export const BenchmarkPresetSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  category: z.string().min(1),
  description: z.string(),
  artifactKind: z.enum(['html', 'svg']),
  recommendedMaxOutputTokens: z.number().int().positive(),
  prompt: z.string().min(1),
  systemPrompt: z.string().optional(),
  captureProbe: BenchmarkCaptureConfigSchema,
  rubricCriteria: z.array(BenchmarkRubricCriterionSchema).min(1),
  tags: z.array(z.string()).default([]),
});
export type BenchmarkPreset = z.infer<typeof BenchmarkPresetSchema>;

// ---------------------------------------------------------------------------
// Target & Mode Configuration Schemas
// ---------------------------------------------------------------------------

export const BenchmarkTargetSchema = z.object({
  id: z.string().min(1),
  label: z.string().trim().max(120).optional(),
  providerId: z.string().min(1),
  modelId: z.string().trim().min(1).optional(),
  strataPreset: z.string().trim().min(1).max(64).optional(),
  strataRunnerId: z.string().min(1).optional(),
  strataInstanceId: z.string().min(1).max(64).optional(),
  systemPromptOverride: z.string().max(16_000).optional(),
});
export type BenchmarkTarget = z.infer<typeof BenchmarkTargetSchema>;

const FLEET_STRATA_PROVIDER_PREFIX = 'strata::';

export function makeFleetStrataProviderId(runnerId: string, instanceId: string): string {
  return `${FLEET_STRATA_PROVIDER_PREFIX}${runnerId}::${instanceId}`;
}

export function parseFleetStrataProviderId(
  providerId: string,
): { runnerId: string; instanceId: string } | null {
  if (!providerId.startsWith(FLEET_STRATA_PROVIDER_PREFIX)) return null;
  const rest = providerId.slice(FLEET_STRATA_PROVIDER_PREFIX.length);
  const sepIndex = rest.indexOf('::');
  if (sepIndex <= 0) return null;
  const runnerId = rest.slice(0, sepIndex).trim();
  const instanceId = rest.slice(sepIndex + 2).trim();
  if (!runnerId || !instanceId) return null;
  return { runnerId, instanceId };
}

export const InferencePromptSchema = z.object({
  id: z.string().min(1),
  label: z.string().trim().min(1).max(120),
  content: z.string().min(1),
  systemPrompt: z.string().max(16_000).optional(),
  presetId: z.string().min(1).optional(),
  artifactKind: BenchmarkArtifactKindSchema.optional(),
  captureProbe: BenchmarkCaptureConfigSchema.optional(),
  rubricCriteria: z.array(BenchmarkRubricCriterionSchema).optional(),
});
export type InferencePrompt = z.infer<typeof InferencePromptSchema>;

export const InferenceConfigSchema = z.object({
  prompts: z.array(InferencePromptSchema).min(1),
  contextLengths: z.array(z.number().int().min(0).max(2_000_000)).min(1).default([0]),
  maxOutputTokens: z.number().int().min(1).max(65_536).default(512),
  temperature: z.number().min(0).max(2).optional(),
  repeats: z.number().int().min(1).max(50).default(1),
  warmup: z.boolean().default(false),
});
export type InferenceConfig = z.infer<typeof InferenceConfigSchema>;

export const AgenticPromptSchema = z.object({
  id: z.string().min(1),
  label: z.string().trim().min(1).max(120),
  content: z.string().min(1),
  presetId: z.string().min(1).optional(),
  artifactKind: BenchmarkArtifactKindSchema.optional(),
  captureProbe: BenchmarkCaptureConfigSchema.optional(),
  rubricCriteria: z.array(BenchmarkRubricCriterionSchema).optional(),
});
export type AgenticPrompt = z.infer<typeof AgenticPromptSchema>;

export const AgenticConfigSchema = z.object({
  prompts: z.array(AgenticPromptSchema).min(1),
  repoId: z.string().min(1).nullable().optional(),
  baseBranch: z.string().trim().min(1).nullable().optional(),
  verifyCommand: z.string().trim().min(1).max(2000).nullable().optional(),
  verifyTimeoutMs: z.number().int().min(1_000).max(600_000).default(120_000),
  cleanupWorktree: z.boolean().default(true),
  mode: z.enum(['autopilot', 'grill_me']).default('autopilot'),
  requiredLabels: z.array(z.string().min(1)).max(32).default([]),
  repeats: z.number().int().min(1).max(20).default(1),
});
export type AgenticConfig = z.infer<typeof AgenticConfigSchema>;

export const JudgeConfigSchema = z.object({
  enabled: z.boolean().default(false),
  providerId: z.string().min(1).optional(),
  modelId: z.string().trim().min(1).optional(),
  rubric: z
    .string()
    .max(8_000)
    .default('Evaluate correctness, completeness, clarity, and adherence to instructions.'),
  scaleMax: z.number().int().min(2).max(100).default(10),
  criteria: z.array(BenchmarkRubricCriterionSchema).optional(),
  includeScreenshots: z.boolean().default(true),
  runComparativeRanking: z.boolean().default(true),
});
export type JudgeConfig = z.infer<typeof JudgeConfigSchema>;

export const BenchmarkConfigSnapshotSchema = z.object({
  targets: z.array(BenchmarkTargetSchema).min(1),
  inferenceConfig: InferenceConfigSchema.optional(),
  agenticConfig: AgenticConfigSchema.optional(),
  judgeConfig: JudgeConfigSchema.optional(),
});
export type BenchmarkConfigSnapshot = z.infer<typeof BenchmarkConfigSnapshotSchema>;

// ---------------------------------------------------------------------------
// Cell Result, Metrics, Diff, Verification, Judge, & Human Review
// ---------------------------------------------------------------------------

export const BenchmarkMetricsSchema = z.object({
  ttftMs: z.number().nonnegative().optional(),
  prefillTokensPerSec: z.number().nonnegative().optional(),
  decodeTokensPerSec: z.number().nonnegative().optional(),
  totalDurationMs: z.number().nonnegative(),
  inputTokens: z.number().int().nonnegative().default(0),
  outputTokens: z.number().int().nonnegative().default(0),
  cachedPromptTokens: z.number().int().nonnegative().optional(),
  estimatedCostUsd: z.number().nonnegative().default(0),
  peakVramMb: z.number().nonnegative().optional(),
  peakRamMb: z.number().nonnegative().optional(),
  verifyExitCode: z.number().int().optional(),
  verifyDurationMs: z.number().int().nonnegative().optional(),
});
export type BenchmarkMetrics = z.infer<typeof BenchmarkMetricsSchema>;

export const BenchmarkDiffSummarySchema = z.object({
  branchName: z.string().nullable().optional(),
  baseBranch: z.string().nullable().optional(),
  filesChanged: z.number().int().nonnegative().default(0),
  additions: z.number().int().nonnegative().default(0),
  deletions: z.number().int().nonnegative().default(0),
  files: z.array(GitFileChangeSchema).default([]),
  patch: z.string().default(''),
  truncated: z.boolean().default(false),
});
export type BenchmarkDiffSummary = z.infer<typeof BenchmarkDiffSummarySchema>;

export const BenchmarkVerifyOutputSchema = z.object({
  command: z.string(),
  exitCode: z.number().int(),
  stdout: z.string().default(''),
  stderr: z.string().default(''),
  durationMs: z.number().int().nonnegative(),
  timedOut: z.boolean().default(false),
  error: z.string().nullable().optional(),
});
export type BenchmarkVerifyOutput = z.infer<typeof BenchmarkVerifyOutputSchema>;

export const BenchmarkJudgeResultSchema = z.object({
  score: z.number().min(0),
  maxScore: z.number().positive(),
  rationale: z.string(),
  providerId: z.string().min(1),
  modelId: z.string().min(1),
  judgedAt: z.string().datetime(),
  criteriaScores: z.array(BenchmarkJudgeCriterionScoreSchema).optional(),
  usedVision: z.boolean().optional(),
  visualSummary: z.string().nullable().optional(),
  error: z.string().nullable().optional(),
});
export type BenchmarkJudgeResult = z.infer<typeof BenchmarkJudgeResultSchema>;

export const BenchmarkHumanReviewSchema = z.object({
  rating: z.number().int().min(1).max(5).nullable().optional(),
  winner: z.boolean().optional(),
  notes: z.string().max(4000).nullable().optional(),
});
export type BenchmarkHumanReview = z.infer<typeof BenchmarkHumanReviewSchema>;

// ---------------------------------------------------------------------------
// Aggregate Run Summary
// ---------------------------------------------------------------------------

export const BenchmarkTargetAggregateSchema = z.object({
  targetId: z.string().min(1),
  targetLabel: z.string(),
  providerId: z.string().min(1),
  modelId: z.string(),
  strataPreset: z.string().nullable().optional(),
  contextLength: z.number().int().nonnegative(),
  totalCells: z.number().int().nonnegative(),
  completedCells: z.number().int().nonnegative(),
  failedCells: z.number().int().nonnegative(),
  medianTtftMs: z.number().nonnegative().nullable().optional(),
  p95TtftMs: z.number().nonnegative().nullable().optional(),
  medianDecodeTps: z.number().nonnegative().nullable().optional(),
  p95DecodeTps: z.number().nonnegative().nullable().optional(),
  medianPrefillTps: z.number().nonnegative().nullable().optional(),
  medianDurationMs: z.number().nonnegative().nullable().optional(),
  passRate: z.number().min(0).max(1).nullable().optional(),
  avgJudgeScore: z.number().nonnegative().nullable().optional(),
  avgHumanRating: z.number().nonnegative().nullable().optional(),
  totalCostUsd: z.number().nonnegative().default(0),
});
export type BenchmarkTargetAggregate = z.infer<typeof BenchmarkTargetAggregateSchema>;

export const BenchmarkRunSummarySchema = z.object({
  totalCells: z.number().int().nonnegative(),
  completedCells: z.number().int().nonnegative(),
  failedCells: z.number().int().nonnegative(),
  cancelledCells: z.number().int().nonnegative().default(0),
  totalCostUsd: z.number().nonnegative().default(0),
  aggregates: z.array(BenchmarkTargetAggregateSchema).default([]),
  comparativeRankings: z.array(BenchmarkComparativeRankingSchema).default([]),
});
export type BenchmarkRunSummary = z.infer<typeof BenchmarkRunSummarySchema>;

// ---------------------------------------------------------------------------
// Suite, Run, and Cell DTOs & API Inputs
// ---------------------------------------------------------------------------

export const BenchmarkSuiteDtoSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().default(''),
  mode: BenchmarkModeSchema,
  targets: z.array(BenchmarkTargetSchema),
  config: z.union([InferenceConfigSchema, AgenticConfigSchema]),
  judgeConfig: JudgeConfigSchema.nullable().optional(),
  tags: z.array(z.string()).default([]),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type BenchmarkSuiteDto = z.infer<typeof BenchmarkSuiteDtoSchema>;

export const CreateBenchmarkSuiteInputSchema = z.object({
  name: z.string().trim().min(1).max(160),
  description: z.string().max(2000).optional(),
  mode: BenchmarkModeSchema,
  targets: z.array(BenchmarkTargetSchema).min(1),
  config: z.union([InferenceConfigSchema, AgenticConfigSchema]),
  judgeConfig: JudgeConfigSchema.nullable().optional(),
  tags: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
});
export type CreateBenchmarkSuiteInput = z.infer<typeof CreateBenchmarkSuiteInputSchema>;

export const UpdateBenchmarkSuiteInputSchema = z.object({
  name: z.string().trim().min(1).max(160).optional(),
  description: z.string().max(2000).optional(),
  mode: BenchmarkModeSchema.optional(),
  targets: z.array(BenchmarkTargetSchema).min(1).optional(),
  config: z.union([InferenceConfigSchema, AgenticConfigSchema]).optional(),
  judgeConfig: JudgeConfigSchema.nullable().optional(),
  tags: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
});
export type UpdateBenchmarkSuiteInput = z.infer<typeof UpdateBenchmarkSuiteInputSchema>;

export const BenchmarkCellDtoSchema = z.object({
  id: z.string().min(1),
  runId: z.string().min(1),
  targetId: z.string().min(1),
  targetLabel: z.string(),
  providerId: z.string().min(1),
  modelId: z.string(),
  strataRunnerId: z.string().nullable().optional(),
  strataInstanceId: z.string().nullable().optional(),
  strataPreset: z.string().nullable().optional(),
  promptId: z.string().min(1),
  promptLabel: z.string(),
  contextLength: z.number().int().nonnegative().default(0),
  repeatIndex: z.number().int().nonnegative().default(0),
  status: BenchmarkCellStatusSchema,
  sessionId: z.string().nullable().optional(),
  outputText: z.string().nullable().optional(),
  diffSummary: BenchmarkDiffSummarySchema.nullable().optional(),
  verifyOutput: BenchmarkVerifyOutputSchema.nullable().optional(),
  metrics: BenchmarkMetricsSchema.nullable().optional(),
  artifact: BenchmarkCellArtifactSchema.nullable().optional(),
  judgeResult: BenchmarkJudgeResultSchema.nullable().optional(),
  humanReview: BenchmarkHumanReviewSchema.nullable().optional(),
  error: z.string().nullable().optional(),
  startedAt: z.string().datetime().nullable().optional(),
  finishedAt: z.string().datetime().nullable().optional(),
  createdAt: z.string().datetime(),
});
export type BenchmarkCellDto = z.infer<typeof BenchmarkCellDtoSchema>;

export const BenchmarkRunDtoSchema = z.object({
  id: z.string().min(1),
  suiteId: z.string().nullable().optional(),
  name: z.string().min(1),
  mode: BenchmarkModeSchema,
  status: BenchmarkRunStatusSchema,
  configSnapshot: BenchmarkConfigSnapshotSchema,
  summary: BenchmarkRunSummarySchema.nullable().optional(),
  winnerCellId: z.string().nullable().optional(),
  startedAt: z.string().datetime().nullable().optional(),
  finishedAt: z.string().datetime().nullable().optional(),
  createdAt: z.string().datetime(),
});
export type BenchmarkRunDto = z.infer<typeof BenchmarkRunDtoSchema>;

export const CreateBenchmarkRunInputSchema = z
  .object({
    suiteId: z.string().min(1).optional(),
    name: z.string().trim().min(1).max(160).optional(),
    mode: BenchmarkModeSchema.optional(),
    targets: z.array(BenchmarkTargetSchema).min(1).optional(),
    inferenceConfig: InferenceConfigSchema.optional(),
    agenticConfig: AgenticConfigSchema.optional(),
    judgeConfig: JudgeConfigSchema.optional(),
  })
  .refine(
    (v) => Boolean(v.suiteId) || (Boolean(v.mode) && Boolean(v.targets && v.targets.length > 0)),
    { message: 'Either suiteId or (mode + targets) must be provided' },
  );
export type CreateBenchmarkRunInput = z.infer<typeof CreateBenchmarkRunInputSchema>;

export const UpdateBenchmarkReviewInputSchema = z.object({
  rating: z.number().int().min(1).max(5).nullable().optional(),
  winner: z.boolean().optional(),
  notes: z.string().max(4000).nullable().optional(),
});
export type UpdateBenchmarkReviewInput = z.infer<typeof UpdateBenchmarkReviewInputSchema>;

export const TriggerBenchmarkJudgeInputSchema = z.object({
  judgeConfig: JudgeConfigSchema.optional(),
  cellIds: z.array(z.string().min(1)).optional(),
});
export type TriggerBenchmarkJudgeInput = z.infer<typeof TriggerBenchmarkJudgeInputSchema>;

export const TriggerBenchmarkCaptureInputSchema = z.object({
  cellIds: z.array(z.string().min(1)).optional(),
});
export type TriggerBenchmarkCaptureInput = z.infer<typeof TriggerBenchmarkCaptureInputSchema>;

// ---------------------------------------------------------------------------
// SSE Stream Events
// ---------------------------------------------------------------------------

export const BenchmarkStreamEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('run_updated'),
    run: BenchmarkRunDtoSchema,
  }),
  z.object({
    type: z.literal('cell_updated'),
    cell: BenchmarkCellDtoSchema,
  }),
  z.object({
    type: z.literal('cell_progress'),
    runId: z.string().min(1),
    cellId: z.string().min(1),
    phase: z.string().min(1),
    delta: z.string().optional(),
    tokensSoFar: z.number().int().nonnegative().optional(),
  }),
  z.object({
    type: z.literal('run_completed'),
    run: BenchmarkRunDtoSchema,
  }),
]);
export type BenchmarkStreamEvent = z.infer<typeof BenchmarkStreamEventSchema>;
