import { z } from 'zod';
import {
  ArtifactKindSchema,
  CiStatusSchema,
  ContextBreakdownSchema,
  HarnessTypeSchema,
  MessageActivityItemSchema,
  RoutingTierSchema,
  SessionPhaseSchema,
  ShipPipelineDetailsSchema,
  ShipRunStatusSchema,
  ToolEventSchema,
} from './domain.js';

const BaseTurnEventSchema = z.object({
  eventId: z.string().min(1).optional(),
  sessionId: z.string().min(1),
  turnId: z.string().min(1),
  seq: z.number().int().nonnegative().optional(),
  timestamp: z.string().datetime(),
});

export const TurnStartedEventSchema = BaseTurnEventSchema.extend({
  type: z.literal('turn_started'),
  harness: HarnessTypeSchema,
  accountId: z.string().min(1),
  model: z.string(),
  tier: RoutingTierSchema,
  phase: SessionPhaseSchema,
  resumedExternalSessionId: z.string().nullable().optional(),
  usedHandoffBrief: z.boolean().optional(),
});

export const AssistantDeltaEventSchema = BaseTurnEventSchema.extend({
  type: z.literal('assistant_delta'),
  messageId: z.string().min(1).optional(),
  delta: z.string(),
});

export const AssistantMessageEventSchema = BaseTurnEventSchema.extend({
  type: z.literal('assistant_message'),
  messageId: z.string().min(1),
  content: z.string(),
  thought: z.string().nullable().optional(),
  activity: z.array(MessageActivityItemSchema).optional(),
  toolEvents: z.array(ToolEventSchema).optional(),
  turnDurationMs: z.number().int().nonnegative().nullable().optional(),
  harness: HarnessTypeSchema,
  accountId: z.string().min(1),
  model: z.string(),
});

export const ThoughtDeltaEventSchema = BaseTurnEventSchema.extend({
  type: z.literal('thought_delta'),
  delta: z.string(),
});

export const ToolCallEventSchema = BaseTurnEventSchema.extend({
  type: z.literal('tool_call'),
  toolCallId: z.string().min(1),
  toolName: z.string().min(1),
  input: z.unknown().optional(),
});

export const ToolResultEventSchema = BaseTurnEventSchema.extend({
  type: z.literal('tool_result'),
  toolCallId: z.string().min(1),
  toolName: z.string().min(1),
  status: z.enum(['completed', 'failed']),
  output: z.unknown().optional(),
  error: z.string().nullable().optional(),
  durationMs: z.number().int().nonnegative().optional(),
});

export const ArtifactUpdatedEventSchema = BaseTurnEventSchema.extend({
  type: z.literal('artifact_updated'),
  artifactId: z.string().min(1),
  kind: ArtifactKindSchema,
  title: z.string().min(1),
  content: z.string(),
  version: z.number().int().positive(),
});

export const ModelSwitchedEventSchema = BaseTurnEventSchema.extend({
  type: z.literal('model_switched'),
  fromAccountId: z.string().nullable().optional(),
  toAccountId: z.string().min(1),
  fromHarness: HarnessTypeSchema.nullable().optional(),
  toHarness: HarnessTypeSchema,
  fromModel: z.string().nullable().optional(),
  toModel: z.string(),
  reason: z.string().min(1),
});

export const FailoverNoticeEventSchema = BaseTurnEventSchema.extend({
  type: z.literal('failover_notice'),
  fromAccountId: z.string().min(1),
  toAccountId: z.string().nullable().optional(),
  fromHarness: HarnessTypeSchema,
  toHarness: HarnessTypeSchema.nullable().optional(),
  reason: z.string().min(1),
  httpStatus: z.number().int().nullable().optional(),
  cooldownSeconds: z.number().int().nonnegative().nullable().optional(),
  attempt: z.number().int().positive(),
});

export const UsageRecordedEventSchema = BaseTurnEventSchema.extend({
  type: z.literal('usage_recorded'),
  accountId: z.string().min(1),
  harness: HarnessTypeSchema,
  tier: RoutingTierSchema,
  model: z.string(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative().optional(),
  cacheWriteTokens: z.number().int().nonnegative().optional(),
  contextTokens: z.number().int().nonnegative().optional(),
  contextWindowTokens: z.number().int().positive().optional(),
  contextBreakdown: ContextBreakdownSchema.optional(),
  estimatedCostUsd: z.number().nonnegative().optional(),
  durationMs: z.number().int().nonnegative().optional(),
});

export const TurnCompletedEventSchema = BaseTurnEventSchema.extend({
  type: z.literal('turn_completed'),
  messageId: z.string().min(1).optional(),
  externalSessionId: z.string().nullable().optional(),
  summary: z.string().optional(),
  durationMs: z.number().int().nonnegative().optional(),
  nextPhase: SessionPhaseSchema.optional(),
});

export const TurnFailedEventSchema = BaseTurnEventSchema.extend({
  type: z.literal('turn_failed'),
  error: z.string().min(1),
  errorCode: z.string().nullable().optional(),
  httpStatus: z.number().int().nullable().optional(),
  retryable: z.boolean().optional(),
  accountId: z.string().nullable().optional(),
  harness: HarnessTypeSchema.nullable().optional(),
});

export const TurnCancelledEventSchema = BaseTurnEventSchema.extend({
  type: z.literal('turn_cancelled'),
  reason: z.string().optional(),
  superseded: z.boolean().optional(),
});

export const ShipUpdatedEventSchema = BaseTurnEventSchema.extend({
  type: z.literal('ship_updated'),
  shipRunId: z.string().min(1),
  status: ShipRunStatusSchema,
  prNumber: z.number().int().positive().nullable().optional(),
  prUrl: z.string().url().nullable().optional(),
  ciStatus: CiStatusSchema.optional(),
  ciFixAttempts: z.number().int().nonnegative().optional(),
  reviewFixAttempts: z.number().int().nonnegative().optional(),
  releaseTag: z.string().nullable().optional(),
  releaseUrl: z.string().url().nullable().optional(),
  pipelineDetails: ShipPipelineDetailsSchema.nullable().optional(),
  message: z.string().optional(),
  error: z.string().nullable().optional(),
});

export const SessionNoticeEventSchema = BaseTurnEventSchema.extend({
  type: z.literal('session_notice'),
  kind: z.enum(['session_recovered', 'branch_rolled_over', 'info']),
  summary: z.string().min(1),
  detail: z.string().optional(),
});

/**
 * Emitted when the runner's MCP approval proxy pauses a gated tool call and
 * the server persists a pending approval request. `redactedArgs` never
 * contains secret values (masked server-side before broadcast).
 */
export const McpApprovalRequestedEventSchema = BaseTurnEventSchema.extend({
  type: z.literal('mcp_approval_requested'),
  requestId: z.string().min(1),
  serverId: z.string().min(1),
  serverName: z.string().min(1),
  toolName: z.string().min(1),
  /** SHA-256 (hex) over canonicalized tool arguments. */
  argsHash: z.string().min(1),
  redactedArgs: z.unknown().nullable().optional(),
  /** Approval wait budget; the request fails closed after this deadline. */
  expiresAt: z.string().datetime(),
});

/** Emitted when a pending MCP approval request reaches a terminal state. */
export const McpApprovalResolvedEventSchema = BaseTurnEventSchema.extend({
  type: z.literal('mcp_approval_resolved'),
  requestId: z.string().min(1),
  serverName: z.string().min(1),
  toolName: z.string().min(1),
  status: z.enum(['approved', 'denied', 'expired', 'cancelled']),
  decision: z
    .enum(['approve_once', 'approve_session', 'approve_always', 'deny'])
    .nullable()
    .optional(),
  reason: z.string().nullable().optional(),
});

export const RunnerTurnEventSchema = z.discriminatedUnion('type', [
  TurnStartedEventSchema,
  AssistantDeltaEventSchema,
  AssistantMessageEventSchema,
  ThoughtDeltaEventSchema,
  ToolCallEventSchema,
  ToolResultEventSchema,
  ArtifactUpdatedEventSchema,
  ModelSwitchedEventSchema,
  FailoverNoticeEventSchema,
  UsageRecordedEventSchema,
  TurnCompletedEventSchema,
  TurnFailedEventSchema,
  TurnCancelledEventSchema,
  ShipUpdatedEventSchema,
  SessionNoticeEventSchema,
  McpApprovalRequestedEventSchema,
  McpApprovalResolvedEventSchema,
]);

export type RunnerTurnEvent = z.infer<typeof RunnerTurnEventSchema>;
export type RunnerTurnEventType = RunnerTurnEvent['type'];

export const SseStreamEnvelopeSchema = z.object({
  id: z.string().min(1),
  event: RunnerTurnEventSchema,
});
export type SseStreamEnvelope = z.infer<typeof SseStreamEnvelopeSchema>;
