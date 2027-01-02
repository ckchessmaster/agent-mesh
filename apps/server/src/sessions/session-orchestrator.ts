import { randomUUID } from 'node:crypto';
import {
  appendActivityThought,
  buildHandoffBriefMarkdown,
  demotePendingTextToNote,
  finalizeTurnActivity,
  formatProviderModelOverride,
  getDefaultOpenRouterBaseUrl,
  isAutopilotMode,
  isAllowedEphemeralDbEnvVar,
  isCustomEndpointBaseUrl,
  isOpenRouterProvider,
  parseRoutingOverride,
  resolveModelContextWindow,
  upsertActivityToolCall,
  upsertActivityToolResult,
} from '@agentmesh/shared';
import type {
  Attachment,
  ContextBreakdown,
  ContextBreakdownItem,
  CustomSkill,
  HarnessType,
  MessageActivityItem,
  ProjectContextSelection,
  RoutingTier,
  RunnerTurnEvent,
  SessionContextUsage,
  SessionMode,
  SessionPhase,
  ShipPolicy,
  ToolEvent,
  TurnAttachmentInput,
  TurnMemoryContext,
  TurnProjectContext,
  TurnProjectFileInput,
  TurnProjectSkippedFile,
  TurnSkillContext,
  TurnUsageSummary,
} from '@agentmesh/shared';
import { createMemoryTurnToken } from '../memories/memory-token.js';
import { createStrataProxyToken } from '../strata/strata-proxy-token.js';
import type { McpServerStore } from '../mcp/mcp-server-store.js';
import {
  computeAutoStartableProviderIds,
  computeUnavailableStrataProviderReasons,
  resolveStrataInstanceStatus,
} from '../strata/strata-readiness.js';
import type { MemoryStore } from '../memories/memory-store.js';
import type { EphemeralDbService } from '../ephemeral-db/ephemeral-db-service.js';
import type { WebPushService } from '../notifications/webpush.js';
import type { ProjectDto, ProjectStore } from '../projects/project-store.js';
import type { RepoDto, RepoStore } from '../repos/repo-service.js';
import type { ShipRunDto, ShipRunStore } from '../ship/ship-store.js';
import type { AttachmentStorage } from '../storage/s3.js';
import { selectProvider } from '../routing/model-router.js';
import type { AtCapacityCandidate } from '../routing/model-router.js';
import {
  ProviderConcurrencyAbortedError,
  ProviderConcurrencyLimiter,
  type SlotGrant,
} from '../routing/provider-concurrency.js';
import {
  resolveCompanionHealthCommand,
  type CliCompanionStore,
} from '../routing/companion-store.js';
import type { RoutingPolicyStore } from '../routing/policy-store.js';
import type {
  ProviderAccountDto,
  ProviderAccountStore,
  ProviderCredentials,
} from '../routing/provider-store.js';
import {
  classifyProviderFailure,
  classifyUsageFailureReason,
} from '../routing/quota-health.js';
import type { QuotaHealthTracker } from '../routing/quota-health.js';
import {
  computeSessionContextUsage,
  type UsageLedgerStore,
} from '../routing/usage-store.js';
import {
  RunnerRpcTimeoutError,
  RunnerUnavailableError,
} from '../runner/runner-hub.js';
import type {
  RunnerDiffResultMessage,
  RunnerDispatcher,
  RunnerSlotLease,
  RunnerTurnResultMessage,
  ServerStructuredLogger,
} from '../runner/runner-hub.js';
import type { SessionEventBus } from './event-bus.js';
import type { MessageDto, SessionArtifactDto, SessionDto, SessionStore } from './session-store.js';
import { normalizeSessionLabels } from './session-store.js';
import type { CustomSkillStore } from '../skills/custom-skill-store.js';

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
  worktreePath?: string | null;
  homelabContextEnabled?: boolean;
  computerUse?: boolean;
  memoryEnabled?: boolean;
  requiredLabels?: readonly string[] | null;
  /** Omit to inherit the project default; pass `null` explicitly to force Auto. */
  preferredRunner?: string | null;
  shipPolicy?: Partial<ShipPolicy> | null;
  projectContextSelection?: Partial<ProjectContextSelection> | null;
  benchmarkCellId?: string | null;
  initialMessage?: string;
  attachments?: Attachment[];
}

export interface SendMessageInput {
  content: string;
  attachments?: Attachment[];
  sendNow?: boolean;
}

export interface SendMessageResult {
  message: MessageDto;
  queued: boolean;
  turnId: string | null;
  session: SessionDto;
  slashCommand?: string;
  interruptedPreviousTurn?: boolean;
}

export interface StartFollowUpPatchInput {
  mode?: SessionMode;
  phase?: SessionPhase;
  branchName?: string;
}

export interface StartFollowUpPatchResult {
  session: SessionDto;
  previousBranchName: string | null;
  branchName: string;
  baseBranch: string;
  rolledOver: boolean;
}

export interface ForkFollowUpSessionInput {
  title?: string;
  mode?: SessionMode;
  phase?: SessionPhase;
  initialMessage?: string;
  attachments?: Attachment[];
}

export interface ExecuteAutopilotInput {
  tier?: RoutingTier;
  routingOverride?: string | null;
  prompt?: string;
}

export interface SwitchModelInput {
  routingOverride?: string | null;
  providerId?: string | null;
  tier?: RoutingTier | null;
}

export interface SessionOrchestratorOptions {
  sessionStore: SessionStore;
  repoStore: RepoStore;
  projectStore?: ProjectStore;
  shipStore?: ShipRunStore;
  attachmentStorage?: AttachmentStorage;
  companionStore?: CliCompanionStore;
  providerStore: ProviderAccountStore;
  policyStore: RoutingPolicyStore;
  usageStore: UsageLedgerStore;
  quotaHealth: QuotaHealthTracker;
  /** Central per-provider concurrency limiter (defaults to a new instance). */
  providerConcurrency?: ProviderConcurrencyLimiter;
  runnerDispatcher: RunnerDispatcher;
  eventBus: SessionEventBus;
  webPushService?: WebPushService;
  customSkillStore?: CustomSkillStore;
  /** User-configured MCP server registry resolved per turn (optional). */
  mcpServerStore?: McpServerStore;
  /**
   * Invoked after a turn is cancelled so pending MCP tool-call approvals for
   * the session can be cancelled too (the waiting runner proxy is gone).
   */
  onTurnCancelled?: (sessionId: string) => Promise<void>;
  /** Persistent memory store used to build per-turn memory context (optional). */
  memoryStore?: MemoryStore;
  /** Optional ephemeral test Postgres DB service for lazy auto-provision & sliding TTL refresh. */
  ephemeralDbService?: EphemeralDbService;
  /** HMAC secret for signing scoped memory turn tokens handed to the runner MCP server. */
  memoryTurnTokenSecret?: string | Buffer;
  /** HMAC secret for scoped Strata inference proxy tokens (defaults to memoryTurnTokenSecret). */
  strataProxyTokenSecret?: string | Buffer;
  /** Character budget for the injected core memory prompt block (default ~4,000). May be a getter for live settings. */
  memoryPromptBudgetChars?: number | (() => number);
  /** Maximum number of memories in the injected prompt block (default 15). May be a getter for live settings. */
  memoryPromptMaxItems?: number | (() => number);
  /** TTL for memory turn tokens (default 2h). */
  memoryTurnTokenTtlMs?: number;
  /** Live attachment size cap for runner dispatch (system settings); defaults to 25 MiB when unset. */
  getMaxAttachmentBytes?: () => number;
  /** Live handoff brief byte budget (system settings); defaults to the shared default when unset. */
  getHandoffMaxBytes?: () => number;
  /** Optional hook for v3-ship-loop when `/ship` slash command is sent. */
  onShipRequested?: (session: SessionDto, argsText: string) => Promise<boolean | void>;
  /** Maximum time to wait for a cancelled turn to finish runner teardown before failing handoff (default 30s). */
  teardownTimeoutMs?: number;
  now?: () => Date;
  logger?: ServerStructuredLogger;
}

export class SessionNotFoundError extends Error {
  readonly statusCode = 404;
  constructor(sessionId: string) {
    super(`Session "${sessionId}" not found`);
    this.name = 'SessionNotFoundError';
  }
}

export class RepoNotFoundError extends Error {
  readonly statusCode = 404;
  constructor(repoId: string) {
    super(`Repository "${repoId}" not found`);
    this.name = 'RepoNotFoundError';
  }
}

export class ProjectNotFoundError extends Error {
  readonly statusCode = 404;
  constructor(projectId: string) {
    super(`Project "${projectId}" not found`);
    this.name = 'ProjectNotFoundError';
  }
}

export class RepoRequiredError extends Error {
  readonly statusCode = 400;
  constructor(message = 'Session does not have an associated repository') {
    super(message);
    this.name = 'RepoRequiredError';
  }
}

export class DirtyWorktreeError extends Error {
  readonly statusCode = 409;
  constructor(
    message = 'Worktree has uncommitted changes; commit or discard them before rotating to a new branch.',
  ) {
    super(message);
    this.name = 'DirtyWorktreeError';
  }
}

export class BranchRolloverError extends Error {
  readonly statusCode = 409;
  constructor(message: string) {
    super(message);
    this.name = 'BranchRolloverError';
  }
}

export class NoUserMessageToRetryError extends Error {
  readonly statusCode = 400;
  constructor(message = 'Session has no user message to retry') {
    super(message);
    this.name = 'NoUserMessageToRetryError';
  }
}

export class SessionShippingConflictError extends Error {
  readonly statusCode = 409;
  constructor(
    message = 'Session has an active ship run; retry or cancel the ship run instead of replaying the last turn.',
  ) {
    super(message);
    this.name = 'SessionShippingConflictError';
  }
}

export class QueuedPromptNotFoundError extends Error {
  readonly statusCode = 404;
  constructor(promptId: string) {
    super(`Queued prompt "${promptId}" not found`);
    this.name = 'QueuedPromptNotFoundError';
  }
}

interface TurnWorkItem {
  turnId: string;
  prompt: string;
  attachments: Attachment[];
  invokedCustomSkillId?: string | null;
  /** Manual "Compact & Retry": force a fresh handoff brief instead of resuming the native CLI session. */
  compactNativeSession?: boolean;
}

interface QueuedSlot {
  provider: ProviderAccountDto;
  modelId: string;
  tier: RoutingTier;
  release: () => void;
}

interface ParsedSlashCommand {
  command?: string;
  strippedPrompt: string;
  matchedCustomSkill?: CustomSkill | null;
}

const CUSTOM_SLASH_PREFIX_RE = /^\/([a-z0-9][a-z0-9_-]{0,62})(?:[\s\r\n]+([\s\S]*))?$/i;

const MISSING_NATIVE_SESSION_RE =
  /\b(?:conversation\s+(?:"[^"]+"\s+|'[^']+'\s+)?not\s+found|no\s+conversation\s+found\s+with\s+(?:session\s+)?id|(?:session|thread|conversation)\s+(?:"[^"]+"\s+|'[^']+'\s+|id\s+[^\s]+\s+)?(?:not\s+found|does\s+not\s+exist|missing)|could\s+not\s+find\s+(?:session|conversation|thread)|no\s+rollout\s+found\s+for\s+thread|(?:session|conversation|thread)[^\n]{0,80}?(?:was\s+found\s+but\s+could\s+not\s+be\s+loaded|could\s+not\s+be\s+loaded|failed\s+to\s+load|corrupted|incompatible))\b/i;

function isMissingNativeSessionErrorMessage(error: string | null | undefined): boolean {
  return Boolean(error && MISSING_NATIVE_SESSION_RE.test(error));
}

const CORRUPT_STATE_ERROR_RE =
  /\b(?:database\s+disk\s+image\s+is\s+malformed|sqlite\s+quick\s+check\s+detected\s+corruption|file\s+is\s+not\s+a\s+database|sqlite(?:_corrupt|\s+error)?[^\n]*(?:corrupt(?:ed|ion)?|malformed))\b/i;

function isCorruptStateErrorMessage(error: string | null | undefined): boolean {
  return Boolean(error && CORRUPT_STATE_ERROR_RE.test(error));
}

// Defense-in-depth matchers for older runners that still report VRAM/KV-cache
// exhaustion or context-length overflow as a generic process_error 400.
const VRAM_EXHAUSTED_ERROR_RE =
  /\bnot\s+enough\s+(?:vram|video\s+memory)\b|\bgrow\s+the\s+attention\s+cache\b|\bvram\b[^\n]{0,80}?(?:exhausted|out\s+of|insufficient|allocation\s+failed|failed\s+to\s+allocate)|\bkv[\s_-]?cache\b[^\n]{0,60}?(?:full|exhausted|overflow|out\s+of\s+memory|allocation\s+failed)|\bcuda\s+out\s+of\s+memory\b|\bout\s+of\s+(?:video\s+memory|vram)\b|\bfailed\s+to\s+(?:allocate|reserve)\b[^\n]{0,60}?\b(?:vram|kv[\s_-]?cache|attention\s+cache)\b/i;

function isVramExhaustedErrorMessage(error: string | null | undefined): boolean {
  return Boolean(error && VRAM_EXHAUSTED_ERROR_RE.test(error));
}

const CONTEXT_OVERFLOW_ERROR_RE =
  /\bprompt\s+is\s+too\s+long\b|\bcontext[_\s]+length[_\s]+exceeded\b|\bmaximum\s+context\s+length\b|\bexceeds?[^\n]{0,60}?\bcontext\s+(?:window|limit|length)\b|\bcontext\s+(?:window|length)\s+(?:is\s+)?exceed(?:ed|s)\b|\btoo\s+many\s+tokens\b|\binput\s+is\s+too\s+long\b|\brequest\s+(?:is\s+)?too\s+large\b[^\n]{0,80}?\bcontext\b/i;

function isContextOverflowErrorMessage(error: string | null | undefined): boolean {
  return Boolean(error && CONTEXT_OVERFLOW_ERROR_RE.test(error));
}

function isVramOrContextOverflowFailure(
  errorCode: string | null | undefined,
  errorMessage: string | null | undefined,
): boolean {
  return (
    errorCode === 'vram_exhausted' ||
    errorCode === 'context_overflow' ||
    isVramExhaustedErrorMessage(errorMessage) ||
    isContextOverflowErrorMessage(errorMessage)
  );
}

export function computeNextPatchBranchName(
  currentBranch: string | null | undefined,
  sessionId: string,
  existingRuns: readonly Pick<ShipRunDto, 'branchName'>[] = [],
): string {
  const fallbackBase = `agentmesh/${sessionId.slice(0, 8)}`;
  const raw = currentBranch?.trim() || fallbackBase;
  const base = raw.replace(/-patch-\d+$/, '') || fallbackBase;

  const used = new Set<string>();
  if (currentBranch?.trim()) {
    used.add(currentBranch.trim());
  }
  let maxN = 0;
  for (const branch of [raw, ...existingRuns.map((r) => r.branchName)]) {
    used.add(branch);
    const match = /-patch-(\d+)$/.exec(branch);
    if (match?.[1]) {
      const parsed = Number.parseInt(match[1], 10);
      if (Number.isFinite(parsed) && parsed > maxN) {
        maxN = parsed;
      }
    }
  }

  let candidateN = maxN + 1;
  while (used.has(`${base}-patch-${candidateN}`)) {
    candidateN += 1;
  }
  return `${base}-patch-${candidateN}`;
}

interface EffectiveLabelProject {
  requiredLabels?: readonly string[] | null;
}

interface EffectiveLabelSession {
  requiredLabels?: readonly string[] | null;
  computerUse?: boolean;
}

/**
 * Computes the deduplicated union of runner labels required for any dispatch:
 * project labels + session labels + `computer-use` when the session opts into Computer Use.
 */
export function computeEffectiveRequiredLabels(
  project: EffectiveLabelProject | null | undefined,
  session: EffectiveLabelSession | null | undefined,
): string[] {
  return Array.from(
    new Set([
      ...(project?.requiredLabels ?? []),
      ...(session?.requiredLabels ?? []),
      ...(session?.computerUse ? ['computer-use'] : []),
    ]),
  );
}

function parseSlashCommand(rawContent: string): ParsedSlashCommand {
  const trimmed = rawContent.trim();
  const grillMatch = /^\/grill-me(?:\s+([\s\S]*))?$/i.exec(trimmed);
  if (grillMatch) {
    const rest = grillMatch[1]?.trim() ?? '';
    return {
      command: 'grill_me',
      strippedPrompt:
        rest ||
        'Begin a /grill-me discovery session. Ask focused clarifying questions and capture requirements in spec.md.',
    };
  }

  const shipMatch = /^\/ship(?:\s+([\s\S]*))?$/i.exec(trimmed);
  if (shipMatch) {
    const rest = shipMatch[1]?.trim() ?? '';
    return {
      command: 'ship',
      strippedPrompt: rest || 'Prepare and ship the current branch according to the repo ship policy.',
    };
  }

  const patchMatch = /^\/patch(?:\s+([\s\S]*))?$/i.exec(trimmed);
  if (patchMatch) {
    const rest = patchMatch[1]?.trim() ?? '';
    return {
      command: 'patch',
      strippedPrompt: rest,
    };
  }

  return { strippedPrompt: rawContent };
}

function buildProviderEnv(
  provider: ProviderAccountDto,
  creds: ProviderCredentials | null,
): { env?: Record<string, string>; cliProfile?: string | null } {
  const env: Record<string, string> = {};
  if (creds?.env) {
    for (const [k, v] of Object.entries(creds.env)) {
      env[k] = v;
    }
  }
  if (creds?.apiKey) {
    if (isOpenRouterProvider(provider)) {
      env['OPENROUTER_API_KEY'] ??= creds.apiKey;
      if (provider.harnessType === 'claude') {
        env['ANTHROPIC_AUTH_TOKEN'] ??= creds.apiKey;
        env['ANTHROPIC_API_KEY'] ??= '';
      } else {
        env['OPENAI_API_KEY'] ??= creds.apiKey;
      }
    } else if (provider.harnessType === 'claude') {
      env['ANTHROPIC_API_KEY'] ??= creds.apiKey;
    } else if (provider.harnessType === 'codex') {
      env['OPENAI_API_KEY'] ??= creds.apiKey;
    } else if (provider.harnessType === 'copilot') {
      env['GITHUB_TOKEN'] ??= creds.apiKey;
    } else {
      env['API_KEY'] ??= creds.apiKey;
    }
  }

  const cliProfile = creds?.cliProfile ?? null;
  return {
    env: Object.keys(env).length > 0 ? env : undefined,
    cliProfile,
  };
}

const HARNESS_UNATTRIBUTED_DETAIL =
  'CLI system prompt, built-in tool schemas, internal/truncated tool & subagent context, and tokenizer variance';

export function selectMessagesForActiveNativeSession(
  messages: readonly MessageDto[],
  scope?: {
    providerId: string;
    modelId: string;
    startedFreshNativeSession: boolean;
  },
): readonly MessageDto[] {
  if (!scope || messages.length === 0) {
    return messages;
  }

  if (scope.startedFreshNativeSession) {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i]!.role === 'user') {
        return messages.slice(i);
      }
    }
    return messages;
  }

  let startIndex = 0;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i]!;
    if (msg.role === 'assistant') {
      const providerMismatch =
        msg.providerId !== null && msg.providerId !== scope.providerId;
      const modelMismatch =
        msg.modelId !== null && msg.modelId !== scope.modelId;
      if (providerMismatch || modelMismatch) {
        startIndex = i + 1;
        break;
      }
    }
  }
  return messages.slice(startIndex);
}

function formatTimelineNoticeContent(
  event: Extract<
    RunnerTurnEvent,
    { type: 'failover_notice' | 'model_switched' | 'session_notice' }
  >,
): string {
  switch (event.type) {
    case 'failover_notice': {
      const target = event.toAccountId ?? 'fallback';
      const statusPart = event.httpStatus ? ` (${event.httpStatus})` : '';
      const cooldownPart =
        event.cooldownSeconds && event.cooldownSeconds > 0
          ? ` · ${event.cooldownSeconds}s cooldown`
          : '';
      const summary = `Auto-switched ${event.fromAccountId} → ${target}${statusPart}`;
      const detail = `${event.reason}${cooldownPart}`;
      return detail ? `${summary} · ${detail}` : summary;
    }
    case 'model_switched': {
      const from = event.fromAccountId ?? event.fromModel ?? 'auto';
      const summary = `Switched model ${from} → ${event.toAccountId} (${event.toModel})`;
      return event.reason ? `${summary} · ${event.reason}` : summary;
    }
    case 'session_notice':
      return event.detail ? `${event.summary} · ${event.detail}` : event.summary;
  }
}

export class SessionOrchestrator {
  private readonly activeRuns = new Map<string, Promise<void>>();
  private readonly activeTurnIds = new Map<string, string>();
  /**
   * Per-run abort controllers: every `startBackgroundLoop()` creates a fresh
   * controller. Once a run is cancelled its controller stays aborted forever,
   * so a new run started right after can never inherit the cancellation (and
   * vice versa: a cancel can never leak into an unrelated newer run).
   */
  private readonly activeRunAborts = new Map<string, AbortController>();
  /** Per-turn cancellation tracking; entries are cleaned up in the `finally` of `executeSingleTurnWithFailover()`. */
  private readonly cancelledTurnIds = new Set<string>();
  /**
   * Monotonic per-session cancel counter. Incremented by `cancelActiveTurn()`
   * and re-checked after pre-loop DB awaits in the turn entry points so a
   * cancel racing with turn startup aborts cleanly instead of running a turn.
   */
  private readonly cancelSeq = new Map<string, number>();
  private readonly getNow: () => Date;
  private readonly teardownTimeoutMs: number;
  private readonly providerConcurrency: ProviderConcurrencyLimiter;
  /** Per-session abort controllers for pending provider-slot queue waits. */
  private readonly slotWaitAborts = new Map<string, AbortController>();
  /** Per-session serialization lock for interrupt-and-start handoffs. */
  private readonly interruptHandoffLocks = new Map<string, Promise<void>>();

  constructor(private readonly deps: SessionOrchestratorOptions) {
    this.getNow = deps.now ?? (() => new Date());
    this.teardownTimeoutMs = deps.teardownTimeoutMs ?? 30_000;
    this.providerConcurrency = deps.providerConcurrency ?? new ProviderConcurrencyLimiter();
  }

  /** Returns true if the session currently has an actively executing turn. */
  isSessionTurnActive(sessionId: string): boolean {
    return this.activeTurnIds.has(sessionId) || this.activeRuns.has(sessionId);
  }

  async createSession(input: CreateSessionInput): Promise<{
    session: SessionDto;
    initialDispatch?: SendMessageResult;
  }> {
    let project: ProjectDto | null = null;
    if (input.projectId) {
      if (!this.deps.projectStore) {
        throw new ProjectNotFoundError(input.projectId);
      }
      project = await this.deps.projectStore.getById(input.projectId);
      if (!project) {
        throw new ProjectNotFoundError(input.projectId);
      }
    }

    let repo: RepoDto | null = null;
    if (input.repoId) {
      repo = await this.deps.repoStore.getById(input.repoId);
      if (!repo) {
        throw new RepoNotFoundError(input.repoId);
      }
    }

    const sessionId = randomUUID();
    const shortId = sessionId.slice(0, 8);
    const mode: SessionMode = input.mode ?? 'interactive';
    const phase: SessionPhase = input.phase ?? (mode === 'grill_me' ? 'grill_me' : 'chat');
    const trimmedInitial = input.initialMessage?.trim() ?? '';
    const initialAttachments = input.attachments ?? [];
    const hasInitialDispatch = trimmedInitial.length > 0 || initialAttachments.length > 0;
    const defaultAttachmentTitle =
      initialAttachments.length === 1
        ? `Attached: ${initialAttachments[0]!.filename}`.slice(0, 80)
        : `Attached ${initialAttachments.length} files`;
    const title =
      input.title?.trim() ||
      (trimmedInitial
        ? trimmedInitial.slice(0, 80)
        : initialAttachments.length > 0
          ? defaultAttachmentTitle
          : `Session ${shortId}`);
    const branchName = repo ? (input.branchName ?? `agentmesh/${shortId}`) : null;
    const worktreePath = repo
      ? (input.worktreePath ?? `/workspaces/sessions/${sessionId}`)
      : (input.worktreePath ?? `/scratch/${sessionId}`);

    const session = await this.deps.sessionStore.create({
      id: sessionId,
      projectId: project?.id ?? null,
      repoId: repo?.id ?? null,
      parentSessionId: input.parentSessionId ?? null,
      title,
      mode,
      phase,
      status: 'idle',
      pinned: input.pinned ?? false,
      routingOverride:
        input.routingOverride ??
        project?.defaultRoutingPreset ??
        repo?.defaultRoutingPreset ??
        null,
      branchName,
      worktreePath,
      homelabContextEnabled: input.homelabContextEnabled ?? false,
      computerUse: input.computerUse ?? false,
      memoryEnabled: input.memoryEnabled ?? true,
      requiredLabels: normalizeSessionLabels(input.requiredLabels),
      // `undefined` inherits the project default; an explicit `null` forces Auto.
      preferredRunner:
        input.preferredRunner !== undefined
          ? input.preferredRunner
          : (project?.preferredRunner ?? null),
      shipPolicy: input.shipPolicy ?? null,
      projectContextSelection: input.projectContextSelection ?? null,
      benchmarkCellId: input.benchmarkCellId ?? null,
    });

    if (hasInitialDispatch) {
      const dispatchContent = trimmedInitial || '(Attached screenshot)';
      const initialDispatch = await this.sendMessage(session.id, {
        content: dispatchContent,
        attachments: initialAttachments,
      });
      return { session: initialDispatch.session, initialDispatch };
    }

    return { session };
  }

  async getSessionDetail(sessionId: string): Promise<{
    session: SessionDto;
    messages: MessageDto[];
    artifacts: SessionArtifactDto[];
    contextUsage: SessionContextUsage | null;
  }> {
    const session = await this.deps.sessionStore.getById(sessionId);
    if (!session) {
      throw new SessionNotFoundError(sessionId);
    }
    const [messages, artifacts, usageEntries] = await Promise.all([
      this.deps.sessionStore.listMessages(sessionId),
      this.deps.sessionStore.listArtifacts(sessionId),
      this.deps.usageStore.list({ sessionIds: [sessionId] }),
    ]);
    return {
      session,
      messages,
      artifacts,
      contextUsage: computeSessionContextUsage(usageEntries),
    };
  }

  async sendMessage(sessionId: string, input: SendMessageInput): Promise<SendMessageResult> {
    const cancelSeqAtStart = this.cancelSeq.get(sessionId) ?? 0;
    let session = await this.deps.sessionStore.getById(sessionId);
    if (!session) {
      throw new SessionNotFoundError(sessionId);
    }

    const attachments = input.attachments ?? [];
    const parsedSlash = await this.resolveSlashCommand(input.content, session.projectId);
    const matchedCustomSkill = parsedSlash.matchedCustomSkill ?? null;
    const isPlanSlash =
      parsedSlash.command === 'grill_me' || matchedCustomSkill?.modeHint === 'grill_me';

    // Handle explicit /patch or lazy rollover if editing a previously merged branch
    let rolloverNote = '';
    if (parsedSlash.command === 'patch') {
      const rolled = await this.startFollowUpPatch(sessionId, {
        mode: 'autopilot',
        phase: 'implement',
      });
      session = rolled.session;
      if (!parsedSlash.strippedPrompt) {
        const message = await this.deps.sessionStore.appendMessage({
          sessionId,
          role: 'user',
          content: input.content,
          attachments,
        });
        return {
          message,
          queued: false,
          turnId: null,
          session,
          slashCommand: 'patch',
        };
      }
      rolloverNote = `[Git Branch Context: Now working on fresh branch "${rolled.branchName}" branched from updated "origin/${rolled.baseBranch}".]\n\n`;
    } else if (!isPlanSlash && parsedSlash.command !== 'ship' && session.mode === 'autopilot') {
      const autoRolled = await this.maybeRolloverPostMergeBranch(session);
      if (autoRolled) {
        session = autoRolled.session;
        rolloverNote = `[Git Branch Context: Previous PR was merged; automatically rotated to fresh branch "${autoRolled.branchName}" from updated "origin/${autoRolled.baseBranch}".]\n\n`;
      }
    }

    // Persist user message immediately
    const message = await this.deps.sessionStore.appendMessage({
      sessionId,
      role: 'user',
      content: input.content,
      attachments,
    });

    // Apply slash-command transitions
    if (parsedSlash.command === 'grill_me') {
      session =
        (await this.deps.sessionStore.update(sessionId, {
          mode: 'grill_me',
          phase: 'grill_me',
        })) ?? session;
    } else if (parsedSlash.command === 'ship') {
      session =
        (await this.deps.sessionStore.update(sessionId, {
          phase: 'ship',
        })) ?? session;

      if (this.deps.onShipRequested) {
        const handled = await this.deps.onShipRequested(session, parsedSlash.strippedPrompt);
        if (handled !== false) {
          return {
            message,
            queued: false,
            turnId: null,
            session,
            slashCommand: 'ship',
          };
        }
      }
    } else if (matchedCustomSkill) {
      if (matchedCustomSkill.modeHint === 'grill_me') {
        session =
          (await this.deps.sessionStore.update(sessionId, {
            mode: 'grill_me',
            phase: 'grill_me',
          })) ?? session;
      } else if (matchedCustomSkill.modeHint === 'autopilot') {
        session =
          (await this.deps.sessionStore.update(sessionId, {
            mode: 'autopilot',
            phase: session.phase === 'grill_me' ? 'chat' : session.phase,
          })) ?? session;
      }
    }

    const effectivePrompt = `${rolloverNote}${parsedSlash.strippedPrompt}`;

    if (input.sendNow) {
      const result = await this.interruptAndStartTurn(
        sessionId,
        {
          turnId: randomUUID(),
          prompt: effectivePrompt,
          attachments,
          invokedCustomSkillId: matchedCustomSkill?.id ?? null,
        },
        { reason: 'Interrupted to send message now' },
      );

      return {
        message,
        queued: false,
        turnId: result.turnId,
        session: result.session,
        slashCommand: parsedSlash.command,
        interruptedPreviousTurn: result.interruptedPreviousTurn,
      };
    }

    // A manually cancelled run may still be tearing down (runner cleanup).
    // Wait for it (bounded) so this prompt starts a fresh turn instead of
    // being stranded in `queuedPrompts`.
    await this.settleCancelledRunIfNeeded(sessionId);
    const latestSession = (await this.deps.sessionStore.getById(sessionId)) ?? session;

    // Mid-flight steering: queue prompt instead of rejecting when session is running
    if (this.activeRuns.has(sessionId) || latestSession.status === 'running') {
      const updated =
        (await this.deps.sessionStore.enqueuePrompt(sessionId, {
          id: randomUUID(),
          content: effectivePrompt,
          attachments,
          createdAt: this.getNow().toISOString(),
        })) ?? latestSession;

      return {
        message,
        queued: true,
        turnId: null,
        session: updated,
        slashCommand: parsedSlash.command,
      };
    }

    const turnId = randomUUID();
    const runningSession =
      (await this.deps.sessionStore.update(sessionId, {
        status: 'running',
      })) ?? latestSession;

    if ((this.cancelSeq.get(sessionId) ?? 0) !== cancelSeqAtStart) {
      // A manual cancel raced with this turn's startup: don't start the loop.
      const idleSession =
        (await this.deps.sessionStore.update(sessionId, { status: 'idle' })) ?? runningSession;
      return {
        message,
        queued: false,
        turnId: null,
        session: idleSession,
        slashCommand: parsedSlash.command,
      };
    }

    this.startBackgroundLoop(sessionId, {
      turnId,
      prompt: effectivePrompt,
      attachments,
      invokedCustomSkillId: matchedCustomSkill?.id ?? null,
    });

    return {
      message,
      queued: false,
      turnId,
      session: runningSession,
      slashCommand: parsedSlash.command,
    };
  }

  /**
   * Transitions a `/grill-me` or `interactive` session to `autopilot` + `implement`
   * phase, embedding references to living `spec.md` / `plan.md` artifacts.
   */
  async executeInAutopilot(
    sessionId: string,
    input: ExecuteAutopilotInput = {},
  ): Promise<SendMessageResult> {
    const cancelSeqAtStart = this.cancelSeq.get(sessionId) ?? 0;
    let existing = await this.deps.sessionStore.getById(sessionId);
    if (!existing) {
      throw new SessionNotFoundError(sessionId);
    }

    const autoRolled = await this.maybeRolloverPostMergeBranch(existing);
    if (autoRolled) {
      existing = autoRolled.session;
    }

    const nextOverride =
      input.tier !== undefined
        ? input.tier
        : input.routingOverride !== undefined
          ? input.routingOverride
          : existing.routingOverride;

    const updated =
      (await this.deps.sessionStore.update(sessionId, {
        mode: 'autopilot',
        phase: 'implement',
        routingOverride: nextOverride,
      })) ?? existing;

    const [specArtifact, planArtifact] = await Promise.all([
      this.deps.sessionStore.getArtifact(sessionId, 'spec.md'),
      this.deps.sessionStore.getArtifact(sessionId, 'plan.md'),
    ]);

    const promptParts: string[] = [
      'Execute the agreed specification in Autopilot mode. Implement cleanly in the current worktree, run tests, and report results.',
    ];
    if (specArtifact) {
      promptParts.push(
        `\n## Living Artifact: spec.md (v${specArtifact.version})\n${specArtifact.content}`,
      );
    }
    if (planArtifact) {
      promptParts.push(
        `\n## Living Artifact: plan.md (v${planArtifact.version})\n${planArtifact.content}`,
      );
    }
    if (input.prompt?.trim()) {
      promptParts.push(`\n## Additional Instructions\n${input.prompt.trim()}`);
    }

    const fullPrompt = promptParts.join('\n');
    const message = await this.deps.sessionStore.appendMessage({
      sessionId,
      role: 'user',
      content: input.prompt?.trim()
        ? `[Execute in Autopilot] ${input.prompt.trim()}`
        : '[Execute in Autopilot]',
    });

    await this.settleCancelledRunIfNeeded(sessionId);
    const latestSession = (await this.deps.sessionStore.getById(sessionId)) ?? updated;

    if (this.activeRuns.has(sessionId) || latestSession.status === 'running') {
      const queuedSession =
        (await this.deps.sessionStore.enqueuePrompt(sessionId, {
          id: randomUUID(),
          content: fullPrompt,
          attachments: [],
          createdAt: this.getNow().toISOString(),
        })) ?? latestSession;

      return {
        message,
        queued: true,
        turnId: null,
        session: queuedSession,
      };
    }

    const turnId = randomUUID();
    const runningSession =
      (await this.deps.sessionStore.update(sessionId, {
        status: 'running',
      })) ?? latestSession;

    if ((this.cancelSeq.get(sessionId) ?? 0) !== cancelSeqAtStart) {
      // A manual cancel raced with this turn's startup: don't start the loop.
      const idleSession =
        (await this.deps.sessionStore.update(sessionId, { status: 'idle' })) ?? runningSession;
      return {
        message,
        queued: false,
        turnId: null,
        session: idleSession,
      };
    }

    this.startBackgroundLoop(sessionId, {
      turnId,
      prompt: fullPrompt,
      attachments: [],
    });

    return {
      message,
      queued: false,
      turnId,
      session: runningSession,
    };
  }

  private async findMergedRunOnCurrentBranch(session: SessionDto): Promise<ShipRunDto | null> {
    if (!this.deps.shipStore || !session.repoId || !session.branchName) {
      return null;
    }
    const runs = await this.deps.shipStore.listBySession(session.id);
    return (
      runs.find((r) => r.mergedAt !== null && r.branchName === session.branchName) ?? null
    );
  }

  private async maybeRolloverPostMergeBranch(
    session: SessionDto,
  ): Promise<StartFollowUpPatchResult | null> {
    const mergedRun = await this.findMergedRunOnCurrentBranch(session);
    if (!mergedRun) {
      return null;
    }
    return this.startFollowUpPatch(session.id, {
      mode: session.mode,
      phase: 'implement',
    });
  }

  /**
   * Prepares a fresh follow-up patch branch from latest `origin/<baseBranch>` in the same
   * session thread so post-ship fixes never commit onto an already-merged/deleted branch.
   */
  async startFollowUpPatch(
    sessionId: string,
    input: StartFollowUpPatchInput = {},
  ): Promise<StartFollowUpPatchResult> {
    const session = await this.deps.sessionStore.getById(sessionId);
    if (!session) {
      throw new SessionNotFoundError(sessionId);
    }
    if (!session.repoId) {
      throw new RepoRequiredError('Follow-up patch branches require a session linked to a repository');
    }
    const repo = await this.deps.repoStore.getById(session.repoId);
    if (!repo) {
      throw new RepoNotFoundError(session.repoId);
    }

    const runs = this.deps.shipStore
      ? await this.deps.shipStore.listBySession(session.id)
      : [];
    const baseBranch =
      session.shipPolicy?.defaultBaseBranch?.trim() || repo.defaultBranch || 'main';
    const previousBranchName = session.branchName ?? null;
    const newBranchName =
      input.branchName?.trim() ||
      computeNextPatchBranchName(previousBranchName, session.id, runs);

    const project =
      session.projectId && this.deps.projectStore
        ? await this.deps.projectStore.getById(session.projectId)
        : null;

    if (this.deps.runnerDispatcher.prepareBranch) {
      const pat = await this.deps.repoStore.getDecryptedGithubPat(repo.id);
      const effectiveLabels = computeEffectiveRequiredLabels(project, session);
      const prepared = await this.deps.runnerDispatcher.prepareBranch({
        sessionId: session.id,
        worktreePath: session.worktreePath ?? `/workspaces/sessions/${session.id}`,
        repoRemoteUrl: repo.cloneUrl,
        repoLocalPath: `/repos/${repo.slug}`,
        baseBranch,
        newBranchName,
        ...(previousBranchName ? { previousBranchName } : {}),
        ...(pat ? { githubPat: pat } : {}),
        ...(effectiveLabels.length > 0 ? { requiredLabels: effectiveLabels } : {}),
        useWorktrees: project ? project.useWorktrees : true,
        preferredRunner: session.preferredRunner,
      });

      if (prepared.dirtyWorktree) {
        throw new DirtyWorktreeError(
          `Worktree on "${previousBranchName ?? 'current branch'}" has uncommitted changes; commit or discard them before creating "${newBranchName}".`,
        );
      }
      if (prepared.error) {
        throw new BranchRolloverError(prepared.error);
      }
    }

    const nextMode = input.mode ?? 'autopilot';
    const nextPhase = input.phase ?? 'implement';
    const updated =
      (await this.deps.sessionStore.update(session.id, {
        branchName: newBranchName,
        mode: nextMode,
        phase: nextPhase,
        status: session.status === 'error' ? 'idle' : session.status,
      })) ?? session;

    const mergedRef = runs.find(
      (r) => r.mergedAt !== null && r.branchName === previousBranchName,
    );
    const summaryText = mergedRef?.prNumber
      ? `Started follow-up patch branch \`${newBranchName}\` from \`origin/${baseBranch}\` (after PR #${mergedRef.prNumber} merged).`
      : `Started follow-up patch branch \`${newBranchName}\` from \`origin/${baseBranch}\`.`;

    await this.deps.sessionStore.appendMessage({
      sessionId: session.id,
      role: 'system',
      content: summaryText,
    });

    this.deps.eventBus.publish(session.id, {
      type: 'session_notice',
      sessionId: session.id,
      turnId: `patch-${randomUUID().slice(0, 8)}`,
      timestamp: this.getNow().toISOString(),
      kind: 'branch_rolled_over',
      summary: `Switched to follow-up branch ${newBranchName}`,
      detail: `Branched from origin/${baseBranch}`,
    });

    return {
      session: updated,
      previousBranchName,
      branchName: newBranchName,
      baseBranch,
      rolledOver: true,
    };
  }

  /**
   * Records the runner that most recently executed a turn for this session.
   *
   * The hub's `sessionRunnerMap` pin is in-memory only and resets on
   * control-plane restart, so worktree-locality warnings need this persisted
   * copy. Best-effort: a failed write must never break turn dispatch.
   */
  private async recordLastRunner(
    sessionId: string,
    runnerId: string,
    currentLastRunnerId: string | null | undefined,
  ): Promise<void> {
    if (!runnerId || currentLastRunnerId === runnerId) return;
    try {
      await this.deps.sessionStore.update(sessionId, { lastRunnerId: runnerId });
    } catch {
      // Best-effort telemetry; ignore write failures.
    }
  }

  /**
   * Creates a linked child session (`parentSessionId`) on a fresh branch from the repo base,
   * carrying over `spec.md`/`plan.md` artifacts and a compact handoff summary.
   */
  async forkFollowUpSession(
    sessionId: string,
    input: ForkFollowUpSessionInput = {},
  ): Promise<{
    session: SessionDto;
    initialDispatch?: SendMessageResult;
  }> {
    const parent = await this.deps.sessionStore.getById(sessionId);
    if (!parent) {
      throw new SessionNotFoundError(sessionId);
    }

    const [parentMessages, specArtifact, planArtifact, runs] = await Promise.all([
      this.deps.sessionStore.listMessages(parent.id),
      this.deps.sessionStore.getArtifact(parent.id, 'spec.md'),
      this.deps.sessionStore.getArtifact(parent.id, 'plan.md'),
      this.deps.shipStore ? this.deps.shipStore.listBySession(parent.id) : Promise.resolve([]),
    ]);

    const title = input.title?.trim() || `${parent.title} (Follow-up)`;
    // Strip defaulted retry limits so forked sessions inherit global Settings
    // instead of freezing the parent's stored counts (legacy pre-v3.29.3 rows
    // persisted full effective policies with hardcoded maxCiFixAttempts/maxReviewFixAttempts).
    const inheritedShipPolicy: Partial<ShipPolicy> | null = parent.shipPolicy
      ? (() => {
          const next: Partial<ShipPolicy> = { ...parent.shipPolicy };
          delete next.maxCiFixAttempts;
          delete next.maxReviewFixAttempts;
          return Object.keys(next).length > 0 ? next : null;
        })()
      : null;
    const created = await this.createSession({
      projectId: parent.projectId,
      repoId: parent.repoId,
      parentSessionId: parent.id,
      title,
      mode: input.mode ?? 'autopilot',
      phase: input.phase ?? 'implement',
      routingOverride: parent.routingOverride,
      homelabContextEnabled: parent.homelabContextEnabled,
      computerUse: parent.computerUse,
      memoryEnabled: parent.memoryEnabled,
      requiredLabels: parent.requiredLabels,
      // Carry the parent's target forward explicitly so a fork never silently
      // re-inherits a (possibly different) project default.
      preferredRunner: parent.preferredRunner,
      shipPolicy: inheritedShipPolicy,
      projectContextSelection: parent.projectContextSelection,
    });

    if (specArtifact) {
      await this.deps.sessionStore.upsertArtifact(created.session.id, 'spec.md', {
        kind: specArtifact.kind,
        content: specArtifact.content,
      });
    }
    if (planArtifact) {
      await this.deps.sessionStore.upsertArtifact(created.session.id, 'plan.md', {
        kind: planArtifact.kind,
        content: planArtifact.content,
      });
    }

    const latestMerged = runs.find((r) => r.mergedAt !== null);
    const recentLines = parentMessages
      .filter((m) => m.role === 'user' || m.role === 'assistant')
      .slice(-4)
      .map((m) => `- **${m.role}**: ${m.content.replace(/\s+/g, ' ').slice(0, 280)}`);

    const handoffLines = [
      `Follow-up session forked from **${parent.title}** (\`${parent.id}\`).`,
      ...(latestMerged
        ? [
            `Previous PR ${latestMerged.prNumber ? `#${latestMerged.prNumber}` : ''} on branch \`${latestMerged.branchName}\` was merged${latestMerged.releaseTag ? ` and released as \`${latestMerged.releaseTag}\`` : ''}.`,
          ]
        : []),
      ...(recentLines.length > 0 ? ['', '### Recent Context', ...recentLines] : []),
    ];

    await this.deps.sessionStore.appendMessage({
      sessionId: created.session.id,
      role: 'handoff',
      content: handoffLines.join('\n'),
    });

    if (input.initialMessage?.trim() || (input.attachments && input.attachments.length > 0)) {
      const initialDispatch = await this.sendMessage(created.session.id, {
        content: input.initialMessage?.trim() || '(Attached screenshot)',
        attachments: input.attachments,
      });
      return { session: initialDispatch.session, initialDispatch };
    }

    return { session: created.session };
  }

  /**
   * Mid-session tier or specific provider switch. Next turn will automatically
   * generate a compact cross-harness handoff brief when switching harnesses.
   */
  async switchModel(sessionId: string, input: SwitchModelInput): Promise<SessionDto> {
    const existing = await this.deps.sessionStore.getById(sessionId);
    if (!existing) {
      throw new SessionNotFoundError(sessionId);
    }

    const nextOverride =
      input.providerId !== undefined
        ? input.providerId
        : input.tier !== undefined
          ? input.tier
          : input.routingOverride !== undefined
            ? input.routingOverride
            : null;

    const updated =
      (await this.deps.sessionStore.update(sessionId, {
        routingOverride: nextOverride,
      })) ?? existing;

    // Emit live model_switched notification if targeting a concrete provider or provider::model
    if (nextOverride) {
      const parsed = parseRoutingOverride(nextOverride);
      if (parsed.kind === 'target') {
        const targetProvider = await this.deps.providerStore.getById(parsed.providerId);
        const targetModel = parsed.modelId ?? targetProvider?.modelId ?? '';
        if (targetProvider) {
          const prevProvider = existing.activeProviderId
            ? await this.deps.providerStore.getById(existing.activeProviderId)
            : null;
          if (targetProvider.id !== existing.activeProviderId || targetModel !== (prevProvider?.modelId ?? '')) {
            this.emitNotice(sessionId, {
              type: 'model_switched',
              sessionId,
              turnId: this.activeTurnIds.get(sessionId) ?? `switch-${randomUUID().slice(0, 8)}`,
              timestamp: this.getNow().toISOString(),
              fromAccountId: prevProvider?.id ?? null,
              toAccountId: targetProvider.id,
              fromHarness: prevProvider?.harnessType ?? null,
              toHarness: targetProvider.harnessType,
              fromModel: prevProvider?.modelId ?? null,
              toModel: targetModel,
              reason: 'user_requested_model_switch',
            });
          }
        }
      }
    }

    return updated;
  }

  /**
   * Re-runs the most recent user message in a session (e.g. "Retry on High" after a failure)
   * without duplicating the user message in chat history.
   */
  async retryLastTurn(
    sessionId: string,
    input: {
      tier?: RoutingTier;
      routingOverride?: string | null;
      /** Manually compact: drop native CLI session state and retry from a compact handoff brief. */
      compact?: boolean;
    } = {},
  ): Promise<{ session: SessionDto; turnId: string | null; queued: boolean }> {
    const cancelSeqAtStart = this.cancelSeq.get(sessionId) ?? 0;
    const existing = await this.deps.sessionStore.getById(sessionId);
    if (!existing) {
      throw new SessionNotFoundError(sessionId);
    }

    const messages = await this.deps.sessionStore.listMessages(sessionId);
    const lastUserMessage = [...messages].reverse().find((m) => m.role === 'user');
    if (!lastUserMessage) {
      throw new NoUserMessageToRetryError();
    }

    const nextOverride =
      input.tier !== undefined
        ? input.tier
        : input.routingOverride !== undefined
          ? input.routingOverride
          : existing.routingOverride;

    const parsedSlash = await this.resolveSlashCommand(
      lastUserMessage.content,
      existing.projectId,
    );
    const matchedCustomSkill = parsedSlash.matchedCustomSkill ?? null;
    const effectivePrompt = parsedSlash.strippedPrompt || lastUserMessage.content;
    const attachments = lastUserMessage.attachments ?? [];

    const modePatch =
      matchedCustomSkill?.modeHint === 'grill_me'
        ? { mode: 'grill_me' as const, phase: 'grill_me' as const }
        : matchedCustomSkill?.modeHint === 'autopilot'
          ? {
              mode: 'autopilot' as const,
              phase: existing.phase === 'grill_me' ? ('chat' as const) : existing.phase,
            }
          : {};

    const compactRequested = input.compact === true;
    if (existing.status === 'shipping') {
      throw new SessionShippingConflictError();
    }
    const isStalledOrOrphaned =
      !this.activeRuns.has(sessionId) &&
      (existing.status === 'running' || existing.status === 'queued');
    const updated =
      (await this.deps.sessionStore.update(sessionId, {
        routingOverride: nextOverride,
        consecutiveFailures: 0,
        ...(isStalledOrOrphaned ? { status: 'idle' as const } : {}),
        ...(compactRequested && Object.keys(existing.nativeSessionMap).length > 0
          ? { nativeSessionMap: {} }
          : {}),
        ...modePatch,
      })) ?? existing;

    if (compactRequested) {
      this.emitNotice(sessionId, {
        type: 'session_notice',
        sessionId,
        turnId: `retry-${randomUUID().slice(0, 8)}`,
        timestamp: this.getNow().toISOString(),
        kind: 'session_recovered',
        summary:
          'Compacted native session state; retrying from a compact handoff brief instead of the oversized CLI session.',
      });
    }

    await this.settleCancelledRunIfNeeded(sessionId);
    const latestSession = (await this.deps.sessionStore.getById(sessionId)) ?? updated;

    if (this.activeRuns.has(sessionId) || latestSession.status === 'running') {
      const queuedSession =
        (await this.deps.sessionStore.enqueuePrompt(sessionId, {
          id: randomUUID(),
          content: effectivePrompt,
          attachments,
          createdAt: this.getNow().toISOString(),
        })) ?? latestSession;

      return {
        session: queuedSession,
        turnId: null,
        queued: true,
      };
    }

    const turnId = randomUUID();
    const runningSession =
      (await this.deps.sessionStore.update(sessionId, {
        status: 'running',
      })) ?? latestSession;

    if ((this.cancelSeq.get(sessionId) ?? 0) !== cancelSeqAtStart) {
      // A manual cancel raced with this turn's startup: don't start the loop.
      const idleSession =
        (await this.deps.sessionStore.update(sessionId, { status: 'idle' })) ?? runningSession;
      return {
        session: idleSession,
        turnId: null,
        queued: false,
      };
    }

    this.startBackgroundLoop(sessionId, {
      turnId,
      prompt: effectivePrompt,
      attachments,
      invokedCustomSkillId: matchedCustomSkill?.id ?? null,
      ...(compactRequested ? { compactNativeSession: true } : {}),
    });

    return {
      session: runningSession,
      turnId,
      queued: false,
    };
  }

  async cancelActiveTurn(
    sessionId: string,
    reason = 'Cancelled by user',
    options: { clearQueuedPrompts?: boolean; superseded?: boolean } = {},
  ): Promise<{
    cancelled: boolean;
    session: SessionDto;
  }> {
    const { clearQueuedPrompts = true, superseded = false } = options;
    const existing = await this.deps.sessionStore.getById(sessionId);
    if (!existing) {
      throw new SessionNotFoundError(sessionId);
    }

    // Signal any turn-startup races and abort the current run (per-run
    // controller: never leaks into a subsequently started run) plus any
    // pending provider-concurrency queue wait.
    this.cancelSeq.set(sessionId, (this.cancelSeq.get(sessionId) ?? 0) + 1);
    this.activeRunAborts.get(sessionId)?.abort();
    this.slotWaitAborts.get(sessionId)?.abort();
    const activeTurnId = this.activeTurnIds.get(sessionId);
    let cancelled = false;

    if (activeTurnId) {
      // Track the cancelled turn id so late runner events/results for it are
      // normalized instead of triggering failover.
      this.cancelledTurnIds.add(activeTurnId);
      this.pruneCancelledTurnIds();
      cancelled = await this.deps.runnerDispatcher.cancelTurn({
        sessionId,
        turnId: activeTurnId,
        reason,
      });
    }

    const updated =
      (await this.deps.sessionStore.update(
        sessionId,
        clearQueuedPrompts
          ? { status: 'idle', queuedPrompts: [] }
          : { status: 'idle' },
      )) ?? existing;

    // Cancel any MCP tool-call approvals parked for this session: the runner
    // proxy waiting on them is being torn down with the turn.
    if (this.deps.onTurnCancelled) {
      await this.deps.onTurnCancelled(sessionId).catch(() => undefined);
    }

    this.deps.eventBus.publish(sessionId, {
      type: 'turn_cancelled',
      sessionId,
      turnId: activeTurnId ?? `cancel-${randomUUID().slice(0, 8)}`,
      timestamp: this.getNow().toISOString(),
      reason,
      ...(superseded ? { superseded: true } : {}),
    });

    return { cancelled: cancelled || Boolean(activeTurnId), session: updated };
  }

  /**
   * Removes a single queued steering prompt, preserving the FIFO order of any
   * remaining queued items.
   */
  async removeQueuedPrompt(
    sessionId: string,
    promptId: string,
  ): Promise<{ removed: boolean; session: SessionDto | null }> {
    const existing = await this.deps.sessionStore.getById(sessionId);
    if (!existing) {
      throw new SessionNotFoundError(sessionId);
    }
    const result = await this.deps.sessionStore.removeQueuedPrompt(sessionId, promptId);
    if (!result.item) {
      throw new QueuedPromptNotFoundError(promptId);
    }
    return { removed: true, session: result.session };
  }

  /**
   * Interrupts the active turn (if any) and immediately runs a specific queued
   * steering prompt. Remaining queued prompts keep their FIFO order and will
   * drain after this turn completes. The user message for the queued prompt is
   * already persisted, so no duplicate message is appended here.
   */
  async sendQueuedPromptNow(
    sessionId: string,
    promptId: string,
  ): Promise<{
    session: SessionDto;
    turnId: string;
    interruptedPreviousTurn: boolean;
  }> {
    const existing = await this.deps.sessionStore.getById(sessionId);
    if (!existing) {
      throw new SessionNotFoundError(sessionId);
    }

    const removed = await this.deps.sessionStore.removeQueuedPrompt(sessionId, promptId);
    if (!removed.item) {
      throw new QueuedPromptNotFoundError(promptId);
    }
    const item = removed.item;

    return this.interruptAndStartTurn(
      sessionId,
      {
        turnId: randomUUID(),
        prompt: item.content,
        attachments: item.attachments ?? [],
      },
      { reason: 'Interrupted to send queued prompt now' },
    );
  }

  private async interruptAndStartTurn(
    sessionId: string,
    work: TurnWorkItem,
    options: { reason?: string } = {},
  ): Promise<{
    session: SessionDto;
    turnId: string;
    interruptedPreviousTurn: boolean;
  }> {
    const previousLock = this.interruptHandoffLocks.get(sessionId) ?? Promise.resolve();
    let releaseLock!: () => void;
    const currentLock = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    const chainedLock = previousLock.then(() => currentLock);
    this.interruptHandoffLocks.set(sessionId, chainedLock);

    try {
      await previousLock;

      const latest = await this.deps.sessionStore.getById(sessionId);
      if (!latest) {
        throw new SessionNotFoundError(sessionId);
      }

      const hasActiveRun = this.activeRuns.has(sessionId);
      const interruptible =
        hasActiveRun || latest.status === 'running' || latest.status === 'queued';
      let interruptedPreviousTurn = false;

      if (interruptible) {
        interruptedPreviousTurn = true;
        await this.cancelActiveTurn(
          sessionId,
          options.reason ?? 'Interrupted to send message now',
          {
            clearQueuedPrompts: false,
            superseded: true,
          },
        );
        // Ensure the worktree, provider concurrency slot, and runner slot are
        // released before starting the new turn.
        const settled = await this.awaitCancelledRunTeardown(sessionId, this.teardownTimeoutMs);
        if (!settled) {
          this.emitNotice(sessionId, {
            type: 'session_notice',
            sessionId,
            turnId: work.turnId,
            timestamp: this.getNow().toISOString(),
            kind: 'info',
            summary:
              'Previous turn is still cleaning up on the runner; please retry once it finishes.',
          });
          throw new RunnerRpcTimeoutError(
            'Timed out waiting for the previous turn to finish cleaning up on the runner',
          );
        }
      }

      const runningSession =
        (await this.deps.sessionStore.update(sessionId, {
          status: 'running',
        })) ?? latest;

      if (interruptedPreviousTurn) {
        this.emitNotice(sessionId, {
          type: 'session_notice',
          sessionId,
          turnId: work.turnId,
          timestamp: this.getNow().toISOString(),
          kind: 'info',
          summary: 'Interrupted previous turn to send your message now.',
        });
      }

      this.startBackgroundLoop(sessionId, work);

      return { session: runningSession, turnId: work.turnId, interruptedPreviousTurn };
    } finally {
      releaseLock();
      if (this.interruptHandoffLocks.get(sessionId) === chainedLock) {
        this.interruptHandoffLocks.delete(sessionId);
      }
    }
  }

  private pruneCancelledTurnIds(maxEntries = 200): void {
    if (this.cancelledTurnIds.size <= maxEntries) return;
    const excess = this.cancelledTurnIds.size - maxEntries;
    let removed = 0;
    for (const turnId of this.cancelledTurnIds) {
      if (removed >= excess) break;
      this.cancelledTurnIds.delete(turnId);
      removed += 1;
    }
  }

  /**
   * When a manually cancelled run is still finishing runner cleanup, awaits
   * its teardown (bounded) so follow-up sends can start a fresh turn instead
   * of stranding the prompt in `queuedPrompts`. Returns true if teardown
   * settled (or no cancelled run was active), false if the timeout elapsed.
   */
  async awaitCancelledRunTeardown(
    sessionId: string,
    timeoutMs = this.teardownTimeoutMs,
  ): Promise<boolean> {
    const pending = this.activeRuns.get(sessionId);
    if (!pending) return true;
    const runAbort = this.activeRunAborts.get(sessionId);
    if (!runAbort?.signal.aborted) return true;

    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const timeoutPromise = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
    });
    try {
      await Promise.race([
        pending.catch(() => undefined).then(() => {
          settled = true;
        }),
        timeoutPromise,
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    return settled;
  }

  private async settleCancelledRunIfNeeded(sessionId: string): Promise<void> {
    const pending = this.activeRuns.get(sessionId);
    if (!pending) return;
    const runAbort = this.activeRunAborts.get(sessionId);
    if (!runAbort?.signal.aborted) return;
    await this.awaitCancelledRunTeardown(sessionId);
  }

  async getDiff(
    sessionId: string,
    options: { includeUntracked?: boolean; maxBytes?: number } = {},
  ): Promise<RunnerDiffResultMessage> {
    const session = await this.deps.sessionStore.getById(sessionId);
    if (!session) {
      throw new SessionNotFoundError(sessionId);
    }
    if (!session.repoId) {
      throw new RepoRequiredError('Git diff is not available for sessions without a repository');
    }
    const repo = await this.deps.repoStore.getById(session.repoId);
    if (!repo) {
      throw new RepoNotFoundError(session.repoId);
    }

    const repoPat = await this.deps.repoStore.getDecryptedGithubPat(repo.id);
    const project =
      session.projectId && this.deps.projectStore
        ? await this.deps.projectStore.getById(session.projectId)
        : null;

    const effectiveLabels = computeEffectiveRequiredLabels(project, session);
    return this.deps.runnerDispatcher.requestDiff({
      sessionId: session.id,
      worktreePath: session.worktreePath ?? `/workspaces/sessions/${session.id}`,
      repoRemoteUrl: repo.cloneUrl,
      ...(session.branchName ? { branchName: session.branchName } : {}),
      baseBranch: repo.defaultBranch,
      ...(repoPat ? { githubPat: repoPat } : {}),
      ...(effectiveLabels.length > 0 ? { requiredLabels: effectiveLabels } : {}),
      useWorktrees: project ? project.useWorktrees : true,
      includeUntracked: options.includeUntracked ?? true,
      maxBytes: options.maxBytes,
      preferredRunner: session.preferredRunner,
    });
  }

  /**
   * Awaits completion of any in-flight turn loop (and queued steering prompts) for a session.
   */
  async waitForSessionIdle(sessionId: string): Promise<void> {
    const pending = this.activeRuns.get(sessionId);
    if (pending) {
      await pending;
    }
  }

  /**
   * Reconciles sessions left in `running` or `queued` after an unexpected server restart
   * so they and any waiting `ship_runs` do not stay permanently wedged.
   */
  async reconcileOrphanedSessions(): Promise<number> {
    const [runningSessions, queuedSessions] = await Promise.all([
      this.deps.sessionStore.list({ status: 'running' }),
      this.deps.sessionStore.list({ status: 'queued' }),
    ]);

    const seen = new Set<string>();
    let reconciled = 0;

    for (const session of [...runningSessions, ...queuedSessions]) {
      if (seen.has(session.id) || this.activeRuns.has(session.id)) {
        continue;
      }
      seen.add(session.id);
      await this.deps.sessionStore.update(session.id, { status: 'idle' });
      reconciled += 1;
    }

    return reconciled;
  }

  private startBackgroundLoop(sessionId: string, initialWork: TurnWorkItem): void {
    const runAbort = new AbortController();
    this.activeRunAborts.set(sessionId, runAbort);
    const runPromise: Promise<void> = this.runSessionLoop(sessionId, initialWork, runAbort)
      .catch(async (err) => {
        if (runAbort.signal.aborted) return;
        const errorMessage = err instanceof Error ? err.message : String(err);
        const currentTurnId = this.activeTurnIds.get(sessionId) ?? initialWork.turnId;
        try {
          const latest = await this.deps.sessionStore.getById(sessionId);
          if (latest) {
            await this.handleUnrecoverableFailure(
              latest,
              currentTurnId,
              `Turn execution failed unexpectedly: ${errorMessage}`,
              'internal_error',
            );
          }
        } catch {
          // Best-effort failure recording; never crash the server process
        }
      })
      .finally(() => {
        // Only clean up when this run is still the current one for the session:
        // a newer run may have replaced the entries while we were exiting.
        if (this.activeRuns.get(sessionId) === runPromise) {
          this.activeRuns.delete(sessionId);
          this.activeTurnIds.delete(sessionId);
          if (this.activeRunAborts.get(sessionId) === runAbort) {
            this.activeRunAborts.delete(sessionId);
          }
        }
      });
    this.activeRuns.set(sessionId, runPromise);
  }

  private async runSessionLoop(
    sessionId: string,
    firstWork: TurnWorkItem,
    runAbort: AbortController,
  ): Promise<void> {
    let currentWork: TurnWorkItem | null = firstWork;

    while (currentWork) {
      if (runAbort.signal.aborted) {
        break;
      }

      let outcome: 'completed' | 'failed' | 'cancelled';
      try {
        outcome = await this.executeSingleTurnWithFailover(sessionId, currentWork, runAbort);
      } finally {
        this.cancelledTurnIds.delete(currentWork.turnId);
      }
      if (outcome !== 'completed' || runAbort.signal.aborted) {
        return;
      }

      // Drain queued mid-flight steering prompts automatically
      const dequeued = await this.deps.sessionStore.dequeuePrompt(sessionId);
      if (dequeued.item) {
        currentWork = {
          turnId: randomUUID(),
          prompt: dequeued.item.content,
          attachments: dequeued.item.attachments ?? [],
        };
      } else {
        currentWork = null;
      }
    }

    if (runAbort.signal.aborted) return;

    const latest = await this.deps.sessionStore.getById(sessionId);
    if (!latest) return;

    const finalStatus = latest.mode === 'grill_me' ? 'waiting_user' : 'idle';
    await this.deps.sessionStore.update(sessionId, { status: finalStatus });

    // Send Web Push ONLY on meaningful events (autopilot finished, waiting for user input),
    // skipping intermediate ship/ci_fix turns where ShipRunner owns completion notifications.
    const ownedByShipLoop = latest.phase === 'ci_fix' || latest.phase === 'ship';
    if (this.deps.webPushService && !ownedByShipLoop) {
      if (latest.mode === 'autopilot') {
        await this.deps.webPushService.sendNotification({
          title: `Autopilot finished: ${latest.title}`,
          body: 'Implementation turn completed and is ready for review.',
          sessionId: latest.id,
          url: `/sessions/${latest.id}`,
          tag: `session-${latest.id}`,
        });
      } else if (finalStatus === 'waiting_user') {
        await this.deps.webPushService.sendNotification({
          title: `Waiting for input: ${latest.title}`,
          body: 'Agent has follow-up questions in /grill-me mode.',
          sessionId: latest.id,
          url: `/sessions/${latest.id}`,
          tag: `session-${latest.id}`,
        });
      }
    }
  }

  private async executeSingleTurnWithFailover(
    sessionId: string,
    work: TurnWorkItem,
    runAbort: AbortController,
  ): Promise<'completed' | 'failed' | 'cancelled'> {
    this.activeTurnIds.set(sessionId, work.turnId);
    // Strict per-run/per-turn cancellation check: the run's own abort
    // controller (never a shared session-scoped flag) plus the turn id
    // recorded by `cancelActiveTurn()`.
    const isCancelled = () =>
      runAbort.signal.aborted || this.cancelledTurnIds.has(work.turnId);

    const excludeTargets: string[] = [];
    let failoverAttempt = 0;
    let lastAttemptProvider: ProviderAccountDto | null = null;
    let lastAttemptModel: string | null = null;
    let lastFailoverReason: string | null = null;
    let recoveredStaleResume = false;
    let recoveredContextOverflow = false;
    // Manual "Compact & Retry": start the first attempt from a compact handoff brief
    let forceRecoveryHandoff = work.compactNativeSession === true;
    let recoveryHandoffReason = work.compactNativeSession
      ? 'user_requested_compact_retry'
      : 'runner_session_missing_recovered';

    const policy = await this.deps.policyStore.getDefault();
    const maxFailoverHops = policy.failoverConfig.maxFailoverHops ?? 3;

    while (true) {
      if (isCancelled()) {
        return 'cancelled';
      }

      const now = this.getNow();
      const [session, providers, currentPolicy, dailyUsageMap] = await Promise.all([
        this.deps.sessionStore.getById(sessionId),
        this.deps.providerStore.list(),
        this.deps.policyStore.getDefault(),
        this.deps.usageStore.getProviderRollingUsage(now),
      ]);

      if (!session) return 'failed';

      const repo = session.repoId
        ? await this.deps.repoStore.getById(session.repoId)
        : null;
      if (session.repoId && !repo) return 'failed';

      const project =
        session.projectId && this.deps.projectStore
          ? await this.deps.projectStore.getById(session.projectId)
          : null;

      // Keep the limiter's known caps fresh so queued waiters and capacity
      // checks evaluate against the latest provider configuration.
      this.providerConcurrency.syncLimits(providers);

      const autoStartableProviderIds = computeAutoStartableProviderIds(this.deps.runnerDispatcher, providers);
      // Constrain tier-routed selection to harnesses the eligible runners can
      // actually execute (null = unconstrained: no matching runner or the
      // runner does not report capabilities). Pinned overrides bypass this.
      const selectionRequiredLabels = computeEffectiveRequiredLabels(project, session);
      const availableHarnesses =
        this.deps.runnerDispatcher.getAvailableHarnesses?.(
          selectionRequiredLabels,
          session.preferredRunner,
        ) ?? null;
      const selection = selectProvider({
        policy: currentPolicy,
        providers,
        phase: session.phase,
        mode: session.mode,
        routingOverride: session.routingOverride,
        excludeTargets,
        dailyUsageMap,
        activeConcurrencyMap: this.providerConcurrency.getActiveCounts(),
        autoStartableProviderIds,
        unavailableProviderReasons: computeUnavailableStrataProviderReasons(this.deps.runnerDispatcher, providers),
        availableHarnesses,
        now,
      });

      // --- Provider concurrency slot acquisition -------------------------
      // Tries to acquire the selected provider's slot immediately. When the
      // provider (pinned) or every hard-eligible provider (tier-routed) is at
      // its `maxConcurrentTurns` cap, the turn queues FIFO with `queued`
      // session status until a slot opens or the turn is cancelled.
      let provider: ProviderAccountDto | null = null;
      let effectiveModel = '';
      let effectiveTier: RoutingTier = selection.tier;
      let slotRelease: (() => void) | null = null;
      let runnerLease: RunnerSlotLease | null = null;

      const queueOnCandidates = async (
        candidates: AtCapacityCandidate[],
      ): Promise<QueuedSlot | null> =>
        this.queueForProviderSlot(session, work, candidates, runAbort);

      if (selection.selected && !selection.atCapacity) {
        const lease = this.providerConcurrency.tryAcquire(
          selection.selected.id,
          selection.selected.maxConcurrentTurns ?? null,
          work.turnId,
        );
        if (lease) {
          provider = selection.selected;
          effectiveModel = selection.modelId;
          effectiveTier = selection.tier;
          slotRelease = lease.release;
        } else {
          // Race: capacity filled between selection and acquisition
          const queued = await queueOnCandidates([
            {
              provider: selection.selected,
              modelId: selection.modelId,
              tier: selection.tier,
            },
          ]);
          if (!queued) return 'cancelled';
          provider = queued.provider;
          effectiveModel = queued.modelId;
          effectiveTier = queued.tier;
          slotRelease = queued.release;
        }
      } else if (selection.selected && selection.atCapacity) {
        // Pinned provider at capacity: queue FIFO on the pinned provider
        const queued = await queueOnCandidates([
          {
            provider: selection.selected,
            modelId: selection.modelId,
            tier: selection.tier,
          },
        ]);
        if (!queued) return 'cancelled';
        provider = queued.provider;
        effectiveModel = queued.modelId;
        effectiveTier = queued.tier;
        slotRelease = queued.release;
      } else if (selection.atCapacityCandidates && selection.atCapacityCandidates.length > 0) {
        // All hard-eligible providers at capacity: queue across the tier
        const queued = await queueOnCandidates(selection.atCapacityCandidates);
        if (!queued) return 'cancelled';
        provider = queued.provider;
        effectiveModel = queued.modelId;
        effectiveTier = queued.tier;
        slotRelease = queued.release;
      }

      if (!provider) {
        if (isCancelled()) {
          return 'cancelled';
        }
        if (selection.pinnedProvider) {
          const parsedOverride = parseRoutingOverride(session.routingOverride);
          const overrideRef =
            parsedOverride.kind === 'target'
              ? parsedOverride.providerId
              : session.routingOverride?.trim() ?? '';
          const lowerRef = overrideRef.toLowerCase();
          const pinned =
            providers.find((p) => p.id === overrideRef) ??
            providers.find((p) => p.name.toLowerCase() === lowerRef) ??
            null;
          const skipReason = selection.skipped[0]?.reason ?? 'unavailable';
          const detail = pinned?.lastError?.trim() || skipReason;
          const errMsg = pinned
            ? `Pinned provider "${pinned.name}" is currently unavailable (${detail}). Switch the session's model or wait for it to recover.`
            : `Pinned provider "${overrideRef}" was not found. Switch the session's model to continue.`;

          this.deps.logger?.warn(
            {
              event: 'turn_unrecoverable_failure',
              sessionId: session.id,
              turnId: work.turnId,
              providerId: pinned?.id ?? overrideRef,
              providerName: pinned?.name ?? null,
              harness: pinned?.harnessType ?? null,
              errorCode: 'provider_unavailable',
              httpStatus: 503,
              pinnedProvider: true,
              error: errMsg,
            },
            'turn_unrecoverable_failure',
          );

          await this.handleUnrecoverableFailure(
            session,
            work.turnId,
            errMsg,
            'provider_unavailable',
            503,
            pinned?.id ?? null,
            pinned?.harnessType ?? null,
          );
          return 'failed';
        }

        const skippedSummary = selection.skipped
          .map((s) => `${s.providerId} (${s.reason})`)
          .join(', ');
        const errMsg = skippedSummary
          ? `No eligible provider available for phase "${session.phase}" (tier ${selection.tier}). Skipped: ${skippedSummary}`
          : `No eligible provider available for phase "${session.phase}" (tier ${selection.tier})`;

        this.deps.logger?.warn(
          {
            event: 'turn_unrecoverable_failure',
            sessionId: session.id,
            turnId: work.turnId,
            phase: session.phase,
            tier: selection.tier,
            errorCode: 'no_eligible_provider',
            error: errMsg,
          },
          'turn_unrecoverable_failure',
        );

        await this.handleUnrecoverableFailure(session, work.turnId, errMsg, 'no_eligible_provider');
        return 'failed';
      }

      // The provider concurrency slot is held for the whole attempt and always
      // released in `finally` so failover, errors, timeouts, and cancellations
      // never leak slots.
      try {
      if (isCancelled()) {
        return 'cancelled';
      }
      const attemptTargetKey = formatProviderModelOverride(provider.id, effectiveModel);
      const matchedStrataRunner =
        provider.kind !== 'strata' &&
        provider.baseUrl &&
        this.deps.runnerDispatcher.findStrataRunnerForBaseUrl
          ? this.deps.runnerDispatcher.findStrataRunnerForBaseUrl(provider.baseUrl)
          : null;
      const strataTarget =
        provider.kind === 'strata' ? resolveStrataInstanceStatus(this.deps.runnerDispatcher, provider) : null;
      const strataAutoStartStatus = strataTarget?.status ?? matchedStrataRunner?.strata ?? null;
      const targetModel = (effectiveModel || provider.modelId || '').trim() || undefined;
      const installedMatch =
        targetModel && strataTarget
          ? strataTarget.status.installedModels.some((m) => m.id === targetModel) ||
            strataTarget.status.availableModels.includes(targetModel)
          : false;
      const needsAutoStart =
        Boolean(strataAutoStartStatus?.installed) &&
        Boolean(strataAutoStartStatus?.autoStartEnabled) &&
        (strataAutoStartStatus?.state === 'stopped' ||
          strataAutoStartStatus?.state === 'starting' ||
          strataAutoStartStatus?.state === 'unloaded');
      const needsModelSwitch =
        Boolean(strataTarget) &&
        strataTarget!.status.state === 'running' &&
        Boolean(targetModel) &&
        strataTarget!.status.modelId !== targetModel &&
        installedMatch;

      if (
        (needsAutoStart || needsModelSwitch) &&
        this.deps.runnerDispatcher.controlStrata &&
        (strataTarget || matchedStrataRunner)
      ) {
        const strataRunnerId = strataTarget?.runnerId ?? matchedStrataRunner!.runnerId;
        const strataInstanceId = strataTarget?.instanceId ?? 'default';
        const strataHostname = strataTarget?.hostname ?? matchedStrataRunner!.hostname;
        const modelLabel = targetModel ?? strataAutoStartStatus?.preset ?? 'default';
        const controlAction = needsModelSwitch ? 'switch_model' : 'start';
        this.emitNotice(sessionId, {
          type: 'session_notice',
          sessionId: session.id,
          turnId: work.turnId,
          timestamp: this.getNow().toISOString(),
          kind: 'info',
          summary: needsModelSwitch
            ? `Switching PolyStrata on ${strataHostname} to ${modelLabel}…`
            : `Starting PolyStrata (${modelLabel}) on ${strataHostname}…`,
        });

        let startOk = false;
        let startError: string | null = null;
        let startBindOk = false;
        try {
          const startRes = await this.deps.runnerDispatcher.controlStrata({
            runnerId: strataRunnerId,
            instanceId: strataInstanceId,
            action: controlAction,
            ...(targetModel ? { model: targetModel } : {}),
            reason: 'auto_start',
            timeoutMs: 185_000,
          });
          startOk = startRes.ok;
          startBindOk = startRes.strata.bindOk;
          startError = startRes.error ?? startRes.strata.lastError ?? null;
        } catch (err) {
          startError = err instanceof Error ? err.message : String(err);
        }

        if (isCancelled()) {
          return 'cancelled';
        }

        if (startOk && startBindOk) {
          await this.deps.quotaHealth.resetHealth(provider.id);
          this.emitNotice(sessionId, {
            type: 'session_notice',
            sessionId: session.id,
            turnId: work.turnId,
            timestamp: this.getNow().toISOString(),
            kind: 'info',
            summary: `PolyStrata ready (${modelLabel}) on ${strataHostname}.`,
          });
        } else {
          const failureTime = this.getNow();
          const detail = startError ?? 'Strata auto-start failed or failed binding verification';
          const recorded = await this.deps.quotaHealth.recordFailure(
            provider,
            {
              httpStatus: 503,
              errorCode: 'strata_start_failed',
              errorMessage: detail,
            },
            failureTime,
          );
          const hasConfiguredFallback = Boolean(provider.fallbackProviderId?.trim());
          const canAttemptFailover =
            recorded.failoverEligible &&
            failoverAttempt < maxFailoverHops &&
            (!selection.pinnedProvider || hasConfiguredFallback);

          if (canAttemptFailover) {
            const nextExcludeTargets = [...excludeTargets, attemptTargetKey];
            const refreshedProviders = await this.deps.providerStore.list();
            this.providerConcurrency.syncLimits(refreshedProviders);
            const peekNext = selectProvider({
              policy: currentPolicy,
              providers: refreshedProviders,
              phase: session.phase,
              mode: session.mode,
              routingOverride: session.routingOverride,
              excludeTargets: nextExcludeTargets,
              dailyUsageMap,
              activeConcurrencyMap: this.providerConcurrency.getActiveCounts(),
              autoStartableProviderIds: computeAutoStartableProviderIds(this.deps.runnerDispatcher, refreshedProviders),
              unavailableProviderReasons: computeUnavailableStrataProviderReasons(this.deps.runnerDispatcher, refreshedProviders),
              now: failureTime,
            });
            if (peekNext.selected || (!selection.pinnedProvider && !hasConfiguredFallback)) {
              failoverAttempt += 1;
              excludeTargets.push(attemptTargetKey);
              lastAttemptProvider = provider;
              lastAttemptModel = effectiveModel;
              lastFailoverReason = detail;
              this.emitNotice(sessionId, {
                type: 'failover_notice',
                sessionId: session.id,
                turnId: work.turnId,
                timestamp: failureTime.toISOString(),
                fromAccountId: provider.id,
                toAccountId: peekNext.selected?.id ?? null,
                fromHarness: provider.harnessType,
                toHarness: peekNext.selected?.harnessType ?? null,
                reason: detail,
                httpStatus: 503,
                cooldownSeconds: recorded.cooldownSeconds,
                attempt: failoverAttempt,
              });
              continue;
            }
          }

          await this.handleUnrecoverableFailure(
            session,
            work.turnId,
            `Provider "${provider.name}" could not auto-start Strata (${detail}).`,
            'strata_start_failed',
            503,
            provider.id,
            provider.harnessType,
          );
          return 'failed';
        }
      }

      // First-class Strata providers must resolve to a connected runner
      // instance; when the target is offline/unknown, fail over like any
      // other provider-level outage.
      if (provider.kind === 'strata' && !strataTarget) {
        const detail =
          `Strata target for provider "${provider.name}" is unavailable ` +
          `(runner "${provider.strataRunnerId ?? '?'}" instance "${provider.strataInstanceId ?? 'default'}" offline or unknown)`;
        const failureTime = this.getNow();
        const recorded = await this.deps.quotaHealth.recordFailure(
          provider,
          {
            httpStatus: 503,
            errorCode: 'strata_target_unavailable',
            errorMessage: detail,
          },
          failureTime,
        );
        const hasConfiguredFallback = Boolean(provider.fallbackProviderId?.trim());
        const canAttemptFailover =
          recorded.failoverEligible &&
          failoverAttempt < maxFailoverHops &&
          (!selection.pinnedProvider || hasConfiguredFallback);
        if (canAttemptFailover) {
          const nextExcludeTargets = [...excludeTargets, attemptTargetKey];
          const refreshedProviders = await this.deps.providerStore.list();
          this.providerConcurrency.syncLimits(refreshedProviders);
          const peekNext = selectProvider({
            policy: currentPolicy,
            providers: refreshedProviders,
            phase: session.phase,
            mode: session.mode,
            routingOverride: session.routingOverride,
            excludeTargets: nextExcludeTargets,
            dailyUsageMap,
            activeConcurrencyMap: this.providerConcurrency.getActiveCounts(),
            autoStartableProviderIds: computeAutoStartableProviderIds(this.deps.runnerDispatcher, refreshedProviders),
            unavailableProviderReasons: computeUnavailableStrataProviderReasons(this.deps.runnerDispatcher, refreshedProviders),
            now: failureTime,
          });
          if (peekNext.selected || (!selection.pinnedProvider && !hasConfiguredFallback)) {
            failoverAttempt += 1;
            excludeTargets.push(attemptTargetKey);
            lastAttemptProvider = provider;
            lastAttemptModel = effectiveModel;
            lastFailoverReason = detail;
            this.emitNotice(sessionId, {
              type: 'failover_notice',
              sessionId: session.id,
              turnId: work.turnId,
              timestamp: failureTime.toISOString(),
              fromAccountId: provider.id,
              toAccountId: peekNext.selected?.id ?? null,
              fromHarness: provider.harnessType,
              toHarness: peekNext.selected?.harnessType ?? null,
              reason: detail,
              httpStatus: 503,
              cooldownSeconds: recorded.cooldownSeconds,
              attempt: failoverAttempt,
            });
            continue;
          }
        }
        await this.handleUnrecoverableFailure(
          session,
          work.turnId,
          `Provider "${provider.name}" ${detail}.`,
          'strata_target_unavailable',
          503,
          provider.id,
          provider.harnessType,
        );
        return 'failed';
      }

      if (
        failoverAttempt === 0 &&
        selection.usedFallbackProvider &&
        selection.fallbackFromProviderId
      ) {
        const fromProvider =
          providers.find((p) => p.id === selection.fallbackFromProviderId) ?? null;
        const preDispatchReason = selection.fallbackReason ?? 'primary_unavailable';
        this.deps.logger?.warn(
          {
            event: 'turn_failover',
            trigger: 'pre_dispatch_fallback',
            sessionId: session.id,
            turnId: work.turnId,
            fromProviderId: selection.fallbackFromProviderId,
            fromProviderName: fromProvider?.name ?? null,
            toProviderId: provider.id,
            toProviderName: provider.name,
            reason: preDispatchReason.slice(0, 300),
            attempt: 1,
          },
          'turn_failover',
        );
        this.emitNotice(sessionId, {
          type: 'failover_notice',
          sessionId: session.id,
          turnId: work.turnId,
          timestamp: now.toISOString(),
          fromAccountId: selection.fallbackFromProviderId,
          toAccountId: provider.id,
          fromHarness: fromProvider?.harnessType ?? provider.harnessType,
          toHarness: provider.harnessType,
          reason: preDispatchReason,
          httpStatus: 503,
          cooldownSeconds: null,
          attempt: 1,
        });
      }

      // Determine native resume vs cross-harness/cross-model handoff brief
      const previousProviderId = lastAttemptProvider?.id ?? session.activeProviderId;
      const previousProvider = lastAttemptProvider
        ? lastAttemptProvider
        : previousProviderId
          ? providers.find((p) => p.id === previousProviderId) ?? null
          : null;

      let previousModel: string | null = lastAttemptModel;
      if (!previousModel && previousProvider) {
        const sessionMessages = await this.deps.sessionStore.listMessages(session.id);
        const lastAssistant = [...sessionMessages]
          .reverse()
          .find((m) => m.role === 'assistant' && m.providerId === previousProvider.id);
        previousModel = lastAssistant?.modelId ?? previousProvider.modelId;
      }

      const targetNativeKey = formatProviderModelOverride(provider.id, effectiveModel);
      const isDefaultProviderModel = effectiveModel === provider.modelId.trim();
      const stayingOnSameTarget =
        !lastAttemptProvider &&
        session.activeProviderId === provider.id &&
        (previousModel ?? provider.modelId).trim() === effectiveModel;
      const existingNativeId =
        session.nativeSessionMap[targetNativeKey] ??
        (isDefaultProviderModel ? session.nativeSessionMap[provider.id] : null) ??
        null;

      let externalSessionId: string | null = null;
      let handoffBrief: string | null = null;

      if (stayingOnSameTarget && existingNativeId && !forceRecoveryHandoff) {
        // Zero-overhead native resume on the same provider + model
        externalSessionId = existingNativeId;
      } else if (forceRecoveryHandoff) {
        externalSessionId = null;
        handoffBrief = await this.buildSessionHandoffBrief(
          session,
          repo?.defaultBranch ?? 'main',
          provider.harnessType,
          provider.harnessType,
          recoveryHandoffReason,
        );
        // The recovery handoff is consumed by this attempt: clear the sticky flag so
        // a later Stage 2 failover to a DIFFERENT provider still takes the
        // cross-provider branch (correct from->to harness pair, `failover: ...`
        // reason, and model_switched SSE event).
        forceRecoveryHandoff = false;
      } else if (
        !previousProvider &&
        !existingNativeId &&
        session.parentSessionId &&
        Object.keys(session.nativeSessionMap).length === 0
      ) {
        const existingMessages = await this.deps.sessionStore.listMessages(session.id);
        if (existingMessages.some((m) => m.role === 'handoff')) {
          handoffBrief = await this.buildSessionHandoffBrief(
            session,
            repo?.defaultBranch ?? 'main',
            provider.harnessType,
            provider.harnessType,
            'forked_follow_up_session',
          );
        }
      } else if (
        previousProvider &&
        (previousProvider.id !== provider.id || (previousModel ?? '').trim() !== effectiveModel)
      ) {
        // Cross-harness, cross-provider, or cross-model switch (mid-session switch OR auto-failover!)
        const reason = lastFailoverReason
          ? `failover: ${lastFailoverReason}`
          : selection.usedCrossTierFallback
            ? `cross_tier_fallback_to_${selection.tier}`
            : 'model_switched';

        handoffBrief = await this.buildSessionHandoffBrief(
          session,
          repo?.defaultBranch ?? 'main',
          previousProvider.harnessType,
          provider.harnessType,
          reason,
        );

        if (isCancelled()) {
          return 'cancelled';
        }

        this.emitNotice(sessionId, {
          type: 'model_switched',
          sessionId,
          turnId: work.turnId,
          timestamp: now.toISOString(),
          fromAccountId: previousProvider.id,
          toAccountId: provider.id,
          fromHarness: previousProvider.harnessType,
          toHarness: provider.harnessType,
          fromModel: previousModel ?? previousProvider.modelId,
          toModel: effectiveModel,
          reason,
        });
      }

      const creds = await this.deps.providerStore.getDecryptedCredentials(provider.id);
      const { env: providerEnv, cliProfile } = buildProviderEnv(provider, creds);

      const { projectContext, projectEnv } = await this.resolveSessionProjectContext(
        session,
        project,
      );
      const dispatchPrompt = await this.applyAutoInjectedSkills(
        work.prompt,
        session.projectId ?? null,
        work.invokedCustomSkillId ?? null,
      );
      const mergedEnv =
        projectEnv || providerEnv
          ? { ...(projectEnv ?? {}), ...(providerEnv ?? {}) }
          : undefined;

      const mergedHomelabNamespaces = Array.from(
        new Set([...(project?.homelabNamespaces ?? []), ...(repo?.homelabNamespaces ?? [])]),
      );

      let memoryContext = await this.buildTurnMemoryContext(session, work.turnId, now);
      const skillContext = await this.buildTurnSkillContext(
        session.projectId ?? null,
        work.invokedCustomSkillId ?? null,
      );
      const mcpServers = this.deps.mcpServerStore
        ? await this.deps.mcpServerStore.resolveEffectiveMcpServers(session.projectId ?? null, {
            planMode: !isAutopilotMode(session.mode),
          })
        : [];

      // The runner's MCP approval proxy authenticates against
      // `/api/runner/mcp-approvals/*` with a scoped per-turn HMAC token.
      // Guarantee one exists whenever a gated MCP server is attached, even
      // when the memory context is unavailable (fail-closed otherwise).
      const hasGatedMcpServers = mcpServers.some(
        (spec) => (spec.approvalMode ?? 'off') !== 'off',
      );
      if (
        hasGatedMcpServers &&
        !memoryContext?.turnToken &&
        this.deps.memoryTurnTokenSecret
      ) {
        const approvalTurnToken = createMemoryTurnToken(
          this.deps.memoryTurnTokenSecret,
          {
            sessionId: session.id,
            projectId: session.projectId ?? null,
            turnId: work.turnId,
          },
          {
            nowMs: now.getTime(),
            ...(this.deps.memoryTurnTokenTtlMs !== undefined
              ? { ttlMs: this.deps.memoryTurnTokenTtlMs }
              : {}),
          },
        );
        memoryContext = memoryContext
          ? { ...memoryContext, turnToken: approvalTurnToken }
          : {
              enabled: false,
              projectId: session.projectId ?? null,
              promptBlock: null,
              apiBaseUrl: null,
              turnToken: approvalTurnToken,
            };
      }

      if (isCancelled()) {
        return 'cancelled';
      }

      // Emit turn_started
      this.deps.eventBus.publish(sessionId, {
        type: 'turn_started',
        sessionId,
        turnId: work.turnId,
        timestamp: now.toISOString(),
        harness: provider.harnessType,
        accountId: provider.id,
        model: effectiveModel,
        tier: effectiveTier,
        phase: session.phase,
        resumedExternalSessionId: externalSessionId,
        usedHandoffBrief: Boolean(handoffBrief),
      });

      const collectedToolEvents: ToolEvent[] = [];
      let activity: MessageActivityItem[] = [];
      let pendingText = '';
      let lastActivityTouchMs = 0;

      const onRunnerEvent = async (event: RunnerTurnEvent) => {
        // Once cancelled, suppress every trailing delta/tool/artifact event so
        // nothing re-enters the stream or the session artifact store.
        if (isCancelled()) {
          return;
        }
        if (
          event.type === 'assistant_delta' ||
          event.type === 'thought_delta' ||
          event.type === 'tool_call' ||
          event.type === 'tool_result' ||
          event.type === 'artifact_updated'
        ) {
          this.deps.eventBus.publish(sessionId, event);
          const nowTouchMs = this.getNow().getTime();
          if (nowTouchMs - lastActivityTouchMs >= 60_000) {
            lastActivityTouchMs = nowTouchMs;
            void this.deps.sessionStore
              .touchLastActivity([sessionId], new Date(nowTouchMs))
              .catch(() => {});
          }
        }

        if (event.type === 'assistant_delta') {
          pendingText += event.delta;
        } else if (event.type === 'thought_delta') {
          activity = appendActivityThought(activity, event.delta, event.timestamp);
        } else if (event.type === 'tool_call') {
          if (pendingText.trim().length > 0) {
            activity = demotePendingTextToNote(activity, pendingText, event.timestamp);
            pendingText = '';
          }
          activity = upsertActivityToolCall(activity, {
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            input: event.input,
            timestamp: event.timestamp,
          });

          const existingIdx = collectedToolEvents.findIndex(
            (t) => t.toolCallId === event.toolCallId,
          );
          const nextEvent: ToolEvent = {
            id: existingIdx >= 0 ? collectedToolEvents[existingIdx]!.id : randomUUID(),
            sessionId,
            turnId: work.turnId,
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            status: 'started',
            input: event.input,
            createdAt: event.timestamp,
          };
          if (existingIdx >= 0) {
            collectedToolEvents[existingIdx] = nextEvent;
          } else {
            collectedToolEvents.push(nextEvent);
          }
        } else if (event.type === 'tool_result') {
          activity = upsertActivityToolResult(activity, {
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            status: event.status,
            output: event.output,
            error: event.error ?? null,
            durationMs: event.durationMs ?? null,
            timestamp: event.timestamp,
          });

          const existingIdx = collectedToolEvents.findIndex(
            (t) => t.toolCallId === event.toolCallId,
          );
          if (existingIdx >= 0) {
            const existing = collectedToolEvents[existingIdx]!;
            collectedToolEvents[existingIdx] = {
              ...existing,
              toolName: event.toolName || existing.toolName,
              status: event.status,
              output: event.output,
              error: event.error ?? null,
              durationMs: event.durationMs ?? null,
            };
          } else {
            collectedToolEvents.push({
              id: randomUUID(),
              sessionId,
              turnId: work.turnId,
              toolCallId: event.toolCallId,
              toolName: event.toolName,
              status: event.status,
              output: event.output,
              error: event.error ?? null,
              durationMs: event.durationMs ?? null,
              createdAt: event.timestamp,
            });
          }
        } else if (event.type === 'artifact_updated') {
          await this.deps.sessionStore.upsertArtifact(sessionId, event.title, {
            kind: event.kind,
            content: event.content,
          });
        }
      };

      const repoPat = repo ? await this.deps.repoStore.getDecryptedGithubPat(repo.id) : null;

      let resolvedAttachments: {
        turnAttachments: TurnAttachmentInput[];
        unresolvedPaths: string[];
      };
      try {
        resolvedAttachments = await this.resolveTurnAttachments(work.attachments);
      } catch (err) {
        if (isCancelled()) {
          return 'cancelled';
        }
        const msg = err instanceof Error ? err.message : String(err);
        await this.handleUnrecoverableFailure(
          session,
          work.turnId,
          msg,
          'attachment_load_failed',
          null,
          provider.id,
          provider.harnessType,
        );
        return 'failed';
      }
      if (isCancelled()) {
        return 'cancelled';
      }

      const effectiveBaseUrl =
        provider.baseUrl?.trim() ||
        (provider.kind === 'openrouter'
          ? getDefaultOpenRouterBaseUrl(provider.harnessType)
          : null);

      let effectiveCommandPrefix = provider.commandPrefix;
      let companionHealthCommand: string[] | undefined;
      if (provider.companionId && this.deps.companionStore) {
        const linked = await this.deps.companionStore.getById(provider.companionId);
        if (linked && linked.enabled) {
          if (effectiveCommandPrefix.length === 0 && linked.binary) {
            effectiveCommandPrefix = [linked.binary];
          }
          if (!effectiveBaseUrl) {
            companionHealthCommand = resolveCompanionHealthCommand(linked);
          }
        }
      }

      let result: RunnerTurnResultMessage;
      const attemptStartMs = this.getNow().getTime();

      const effectiveRequiredLabels = computeEffectiveRequiredLabels(project, session);
      const strataProxySecret =
        this.deps.strataProxyTokenSecret ?? this.deps.memoryTurnTokenSecret ?? null;
      const strataProxyToken =
        provider.kind === 'strata' && strataTarget && strataProxySecret
          ? createStrataProxyToken(strataProxySecret, {
              runnerId: strataTarget.runnerId,
              instanceId: strataTarget.instanceId,
              sessionId: session.id,
              turnId: work.turnId,
              thinkingLevel: provider.thinkingLevel ?? null,
            })
          : null;
      if (provider.kind === 'strata' && !strataProxyToken) {
        await this.handleUnrecoverableFailure(
          session,
          work.turnId,
          `Provider "${provider.name}" could not be dispatched: no Strata proxy token secret configured or target unresolved.`,
          'strata_proxy_unavailable',
          500,
          provider.id,
          provider.harnessType,
        );
        return 'failed';
      }
      const shouldPreflight =
        provider.kind === 'strata'
          ? true
          : Boolean(effectiveBaseUrl) &&
            (provider.kind === 'custom' ||
              isCustomEndpointBaseUrl(effectiveBaseUrl) ||
              Boolean(provider.fallbackProviderId));

      const strataActivityRunnerId = strataTarget?.runnerId ?? matchedStrataRunner?.runnerId ?? null;
      const strataActivityInstanceId = strataTarget?.instanceId ?? null;
      if (strataActivityRunnerId) {
        this.deps.runnerDispatcher.markStrataActivity?.(
          strataActivityRunnerId,
          1,
          strataActivityInstanceId ?? undefined,
        );
      }
      try {
        if (this.deps.runnerDispatcher.acquireRunnerSlot) {
          let queuedOnRunner = false;
          let onQueuedDone: Promise<void> = Promise.resolve();
          const acquireRunnerAndEnsureProviderSlot = async (): Promise<
            RunnerSlotLease | null
          > => {
            while (true) {
              if (isCancelled()) return null;
              const acquired = await this.deps.runnerDispatcher.acquireRunnerSlot!({
                sessionId: session.id,
                turnId: work.turnId,
                harness: provider!.harnessType,
                requiredLabels: effectiveRequiredLabels,
                preferredRunner: session.preferredRunner,
                abortSignal: runAbort.signal,
                onQueued: (info) => {
                  queuedOnRunner = true;
                  // Never hold a provider concurrency slot while waiting in the runner queue.
                  slotRelease?.();
                  slotRelease = null;
                  onQueuedDone = (async () => {
                    await this.deps.sessionStore.update(session.id, { status: 'queued' });
                    this.emitNotice(session.id, {
                      type: 'session_notice',
                      sessionId: session.id,
                      turnId: work.turnId,
                      timestamp: this.getNow().toISOString(),
                      kind: 'info',
                      summary: `Waiting for runner slot (${info.activeTurns}/${info.maxConcurrentTurns} active, #${info.position} in queue)`,
                    });
                  })();
                },
              });
              await onQueuedDone;
              if (isCancelled()) {
                acquired.release();
                return null;
              }
              if (slotRelease) {
                if (queuedOnRunner) {
                  await this.deps.sessionStore.update(session.id, { status: 'running' });
                }
                return acquired;
              }
              // Re-acquire provider concurrency slot after waiting in the runner queue.
              const reacquired = this.providerConcurrency.tryAcquire(
                provider!.id,
                provider!.maxConcurrentTurns ?? null,
                work.turnId,
              );
              if (reacquired) {
                slotRelease = reacquired.release;
                if (queuedOnRunner) {
                  await this.deps.sessionStore.update(session.id, { status: 'running' });
                }
                return acquired;
              }
              // Provider filled up while we waited for a runner: release runner slot first,
              // wait in provider queue, then re-acquire a runner slot.
              acquired.release();
              const queued = await queueOnCandidates([
                {
                  provider: provider!,
                  modelId: effectiveModel,
                  tier: effectiveTier,
                },
              ]);
              if (!queued) return null;
              provider = queued.provider;
              effectiveModel = queued.modelId;
              effectiveTier = queued.tier;
              slotRelease = queued.release;
            }
          };

          runnerLease = await acquireRunnerAndEnsureProviderSlot();
          if (!runnerLease) {
            return 'cancelled';
          }
          await this.recordLastRunner(
            session.id,
            runnerLease.runnerId,
            session.lastRunnerId,
          );
        }

        this.deps.logger?.info(
          {
            event: 'turn_dispatch',
            sessionId: session.id,
            turnId: work.turnId,
            runnerId: runnerLease?.runnerId ?? null,
            providerId: provider.id,
            providerName: provider.name,
            harness: provider.harnessType,
            model: effectiveModel,
            tier: effectiveTier,
            phase: session.phase,
            baseUrl: effectiveBaseUrl,
            resuming: Boolean(externalSessionId),
            pinnedProvider: Boolean(selection.pinnedProvider),
            failoverAttempt,
          },
          'turn_dispatch',
        );

        // Slide any session-bound ephemeral DB lease TTL forward on active turn
        if (this.deps.ephemeralDbService?.isConfigured()) {
          void this.deps.ephemeralDbService.refreshSessionLeases(session.id).catch(() => undefined);
        }

        // Lazy auto-provision ephemeral test Postgres DB on non-plan turns when project opts in
        let ephemeralDbEnv: Record<string, string> | undefined;
        let ephemeralDbContext:
          | {
              enabled: boolean;
              projectId: string | null;
              apiBaseUrl: string | null;
              turnToken: string | null;
            }
          | null = null;
        if (this.deps.ephemeralDbService?.isConfigured()) {
          const isNonPlanPhase =
            session.phase === 'implement' ||
            session.phase === 'ci_fix' ||
            session.phase === 'qa' ||
            session.phase === 'ship';
          if (this.deps.memoryTurnTokenSecret) {
            const dbTurnToken =
              memoryContext?.turnToken ??
              createMemoryTurnToken(
                this.deps.memoryTurnTokenSecret,
                {
                  sessionId: session.id,
                  projectId: session.projectId ?? null,
                  turnId: work.turnId,
                },
                {
                  nowMs: now.getTime(),
                  ...(this.deps.memoryTurnTokenTtlMs !== undefined
                    ? { ttlMs: this.deps.memoryTurnTokenTtlMs }
                    : {}),
                },
              );
            ephemeralDbContext = {
              enabled: true,
              projectId: session.projectId ?? null,
              apiBaseUrl: memoryContext?.apiBaseUrl ?? null,
              turnToken: dbTurnToken,
            };
          }
          if (project?.ephemeralDbEnabled && session.repoId && isNonPlanPhase) {
            try {
              const provisioned = await this.deps.ephemeralDbService.ensureSessionDatabase({
                sessionId: session.id,
                projectId: project.id,
                runnerId: runnerLease?.runnerId ?? session.lastRunnerId ?? null,
              });
              const requestedEnvVar = (project.ephemeralDbEnvVar || 'TEST_DATABASE_URL').trim();
              let envVarName = requestedEnvVar;
              if (!isAllowedEphemeralDbEnvVar(envVarName)) {
                this.deps.logger?.warn?.(
                  { sessionId: session.id, projectId: project.id, envVar: requestedEnvVar },
                  'ephemeral_db_env_var_blocked',
                );
                envVarName = 'TEST_DATABASE_URL';
              }
              ephemeralDbEnv = {
                [envVarName]: provisioned.databaseUrl,
                ...(envVarName !== 'TEST_POSTGRES_CONNECTION_STRING'
                  ? { TEST_POSTGRES_CONNECTION_STRING: provisioned.databaseUrl }
                  : {}),
              };
            } catch (err) {
              const detail = err instanceof Error ? err.message : String(err);
              this.deps.logger?.warn?.(
                { sessionId: session.id, projectId: project.id, error: detail },
                'ephemeral_db_auto_provision_failed',
              );
              this.deps.eventBus.publish(sessionId, {
                type: 'session_notice',
                kind: 'info',
                sessionId,
                turnId: work.turnId,
                timestamp: this.getNow().toISOString(),
                summary: 'Ephemeral test Postgres DB unavailable',
                detail,
              });
            }
          }
        }

        // Per-turn artifact upload context for the built-in `agentmesh-artifacts`
        // MCP server: session-scoped uploads always, project-scoped uploads when
        // the session has a project (read-only Plan Mode hides/blocks durable
        // project writes on both runner and server). Disabled for automated
        // `pr_review` child sessions so reviewers stay strictly read-only.
        let artifactContext:
          | {
              enabled: boolean;
              projectId: string | null;
              apiBaseUrl: string | null;
              turnToken: string | null;
            }
          | null = null;
        if (this.deps.memoryTurnTokenSecret && session.sessionKind !== 'pr_review') {
          const artifactTurnToken =
            memoryContext?.turnToken ??
            createMemoryTurnToken(
              this.deps.memoryTurnTokenSecret,
              {
                sessionId: session.id,
                projectId: session.projectId ?? null,
                turnId: work.turnId,
              },
              {
                nowMs: now.getTime(),
                ...(this.deps.memoryTurnTokenTtlMs !== undefined
                  ? { ttlMs: this.deps.memoryTurnTokenTtlMs }
                  : {}),
              },
            );
          artifactContext = {
            enabled: true,
            projectId: session.projectId ?? null,
            apiBaseUrl: memoryContext?.apiBaseUrl ?? null,
            turnToken: artifactTurnToken,
          };
        }

        try {
          result = await this.deps.runnerDispatcher.dispatchTurn(
            {
              sessionId: session.id,
              turnId: work.turnId,
              repoLocalPath: repo ? `/repos/${repo.slug}` : null,
              repoRemoteUrl: repo ? repo.cloneUrl : null,
              worktreePath:
                session.worktreePath ??
                (repo ? `/workspaces/sessions/${session.id}` : `/scratch/${session.id}`),
              branchName: repo ? (session.branchName ?? `agentmesh/${session.id.slice(0, 8)}`) : null,
              baseBranch: repo ? repo.defaultBranch : null,
              ...(session.sessionKind === 'pr_review' ? { detachedHead: true } : {}),
              harness: provider.harnessType,
              accountId: provider.id,
              model: effectiveModel,
              tier: effectiveTier,
              phase: session.phase,
              mode: session.mode,
              prompt: dispatchPrompt,
              handoffBrief,
              externalSessionId,
              cliProfile,
              ...(effectiveCommandPrefix.length > 0
                ? { commandPrefix: effectiveCommandPrefix }
                : {}),
              ...(provider.maxAutopilotContinues != null
                ? { maxAutopilotContinues: provider.maxAutopilotContinues }
                : {}),
              ...(provider.httpTimeoutMs != null
                ? { httpTimeoutMs: provider.httpTimeoutMs }
                : {}),
              ...(provider.thinkingLevel != null
                ? { thinkingLevel: provider.thinkingLevel }
                : {}),
              ...(shouldPreflight ? { preflightRequired: true } : {}),
              ...(strataTarget && strataProxyToken
                ? {
                    strataProxy: {
                      runnerId: strataTarget.runnerId,
                      instanceId: strataTarget.instanceId,
                      token: strataProxyToken,
                    },
                  }
                : {}),
              baseUrl: effectiveBaseUrl,
              ...(companionHealthCommand && companionHealthCommand.length > 0
                ? { healthCheckCommand: companionHealthCommand }
                : {}),
              ...(repoPat ? { githubPat: repoPat } : {}),
              env: mergedEnv,
              attachmentPaths: resolvedAttachments.unresolvedPaths,
              ...(resolvedAttachments.turnAttachments.length > 0
                ? { attachments: resolvedAttachments.turnAttachments }
                : {}),
              projectContext,
              memoryContext,
              ...(ephemeralDbContext ? { ephemeralDbContext } : {}),
              ...(artifactContext ? { artifactContext } : {}),
              ...(ephemeralDbEnv ? { ephemeralDbEnv } : {}),
              skillContext,
              ...(mcpServers.length > 0 ? { mcpServers } : {}),
              homelabContextEnabled: session.homelabContextEnabled,
              homelabNamespaces: mergedHomelabNamespaces,
              ...(effectiveRequiredLabels.length > 0
                ? { requiredLabels: effectiveRequiredLabels }
                : {}),
              useWorktrees: project ? project.useWorktrees : true,
              computerUse: session.computerUse,
            },
            {
              onEvent: onRunnerEvent,
              ...(runnerLease ? { runnerId: runnerLease.runnerId } : {}),
              preferredRunner: session.preferredRunner,
            },
          );
        } finally {
          if (strataActivityRunnerId) {
            this.deps.runnerDispatcher.markStrataActivity?.(
              strataActivityRunnerId,
              -1,
              strataActivityInstanceId ?? undefined,
            );
          }
        }
        if (!runnerLease) {
          // No slot lease was configured, so the hub picked the runner
          // internally; recover it from the hub's pin.
          const selectedRunnerId = this.deps.runnerDispatcher.getLastRunnerForSession?.(
            session.id,
          );
          if (selectedRunnerId) {
            await this.recordLastRunner(session.id, selectedRunnerId, session.lastRunnerId);
          }
        }
      } catch (err) {
        if (isCancelled()) {
          // Cancel raced with a dispatch rejection (e.g. runner disconnect
          // during teardown): never treat it as a failover-eligible failure.
          return 'cancelled';
        }
        if (
          err instanceof RunnerUnavailableError &&
          err.reason &&
          (err.reason === 'missing_labels' ||
            err.reason === 'missing_harness' ||
            err.reason === 'insufficient_disk' ||
            // An explicit runner target could not be satisfied. Never fail over:
            // the user asked for this machine, so running elsewhere is wrong.
            err.reason === 'target_unavailable')
        ) {
          await this.handleUnrecoverableFailure(
            session,
            work.turnId,
            err.message,
            err.code,
            err.httpStatus,
            provider.id,
            provider.harnessType,
          );
          return 'failed';
        }
        const durationMs = Math.max(0, this.getNow().getTime() - attemptStartMs);
        const httpStatus =
          err instanceof RunnerUnavailableError || err instanceof RunnerRpcTimeoutError
            ? err.httpStatus
            : 503;
        const errorCode =
          err instanceof RunnerUnavailableError || err instanceof RunnerRpcTimeoutError
            ? err.code
            : 'service_unavailable';
        result = {
          type: 'turn_result',
          requestId: 'dispatch-error',
          sessionId: session.id,
          turnId: work.turnId,
          status: 'failed',
          error: err instanceof Error ? err.message : String(err),
          errorCode,
          httpStatus,
          durationMs,
        };
      }

      // A cancelled turn is NEVER failover-eligible: skip quota-health
      // penalties and retry loops entirely, regardless of how the runner
      // reported the outcome (cancelled, failed, or disconnected mid-kill).
      if (
        isCancelled() ||
        result.status === 'cancelled' ||
        result.errorCode === 'cancelled' ||
        result.errorCode === 'TURN_CANCELLED'
      ) {
        const cancelledContext = this.resolveContextUsageFields(
          effectiveModel,
          provider,
          result.usage,
        );
        await this.deps.usageStore.record({
          sessionId: session.id,
          providerId: provider.id,
          modelId: effectiveModel,
          phase: session.phase,
          inputTokens: result.usage?.inputTokens ?? 0,
          outputTokens: result.usage?.outputTokens ?? 0,
          cacheReadTokens: result.usage?.cacheReadTokens ?? 0,
          cacheWriteTokens: result.usage?.cacheWriteTokens ?? 0,
          contextTokens: cancelledContext.contextTokens,
          contextWindowTokens: cancelledContext.contextWindowTokens,
          contextBreakdown: result.usage?.contextBreakdown ?? null,
          costUsd: provider.costTier === 'metered' ? (result.usage?.estimatedCostUsd ?? 0) : 0,
          durationMs: result.durationMs,
          outcome: 'cancelled',
          failureReason: null,
          isFailover: false,
          fallbackFromProviderId: lastAttemptProvider?.id ?? null,
          runnerId: runnerLease?.runnerId ?? null,
          createdAt: this.getNow(),
        });
        // Only reset to idle while this run still owns the session: a newer
        // run (e.g. "send now" for a queued prompt) must not be clobbered.
        if (this.activeRunAborts.get(sessionId) === runAbort) {
          await this.deps.sessionStore.update(sessionId, { status: 'idle' });
        }
        return 'cancelled';
      }

      if (result.status === 'completed') {
        const completedAt = this.getNow();
        await this.deps.quotaHealth.recordSuccess(provider.id);

        const finalized = finalizeTurnActivity(activity, pendingText, result.finalText);
        const assistantMessage = await this.deps.sessionStore.appendMessage({
          sessionId: session.id,
          role: 'assistant',
          content: finalized.content,
          providerId: provider.id,
          modelId: effectiveModel,
          toolEvents: collectedToolEvents,
          activity: finalized.activity,
          turnDurationMs: result.durationMs,
        });

        const nextNativeMap = { ...session.nativeSessionMap };
        if (result.externalSessionId) {
          if (isDefaultProviderModel) {
            nextNativeMap[provider.id] = result.externalSessionId;
          } else {
            nextNativeMap[targetNativeKey] = result.externalSessionId;
          }
        }

        await this.deps.sessionStore.update(session.id, {
          activeProviderId: provider.id,
          nativeSessionMap: nextNativeMap,
          consecutiveFailures: 0,
        });

        const inputTokens = result.usage?.inputTokens ?? 0;
        const outputTokens = result.usage?.outputTokens ?? 0;
        const costUsd = provider.costTier === 'metered' ? (result.usage?.estimatedCostUsd ?? 0) : 0;
        const contextUsageFields = this.resolveContextUsageFields(
          effectiveModel,
          provider,
          result.usage,
        );
        const contextBreakdown = await this.enrichEstimatedContextBreakdown(
          session.id,
          contextUsageFields.contextTokens,
          result.usage?.contextBreakdown,
          {
            providerId: provider.id,
            modelId: effectiveModel,
            startedFreshNativeSession: !externalSessionId,
          },
        );
        const estimatedContextTokens =
          contextUsageFields.contextTokens === null &&
          contextBreakdown &&
          contextBreakdown.items.length > 0
            ? (() => {
                const sum = contextBreakdown.items.reduce((acc, item) => acc + item.tokens, 0);
                if (sum <= 0) return null;
                return contextUsageFields.contextWindowTokens !== null
                  ? Math.min(sum, contextUsageFields.contextWindowTokens)
                  : sum;
              })()
            : null;
        const effectiveContextTokens =
          contextUsageFields.contextTokens ?? estimatedContextTokens;

        await this.deps.usageStore.record({
          sessionId: session.id,
          providerId: provider.id,
          modelId: effectiveModel,
          phase: session.phase,
          inputTokens,
          outputTokens,
          cacheReadTokens: result.usage?.cacheReadTokens ?? 0,
          cacheWriteTokens: result.usage?.cacheWriteTokens ?? 0,
          contextTokens: effectiveContextTokens,
          contextWindowTokens: contextUsageFields.contextWindowTokens,
          contextBreakdown,
          costUsd,
          durationMs: result.durationMs,
          outcome: 'success',
          failureReason: null,
          isFailover: false,
          fallbackFromProviderId: lastAttemptProvider?.id ?? null,
          runnerId: runnerLease?.runnerId ?? null,
          createdAt: completedAt,
        });

        this.deps.eventBus.publish(sessionId, {
          type: 'usage_recorded',
          sessionId: session.id,
          turnId: work.turnId,
          timestamp: completedAt.toISOString(),
          accountId: provider.id,
          harness: provider.harnessType,
          tier: effectiveTier,
          model: effectiveModel,
          inputTokens,
          outputTokens,
          cacheReadTokens: result.usage?.cacheReadTokens,
          cacheWriteTokens: result.usage?.cacheWriteTokens,
          contextTokens: effectiveContextTokens ?? undefined,
          contextWindowTokens: contextUsageFields.contextWindowTokens ?? undefined,
          contextBreakdown: contextBreakdown ?? undefined,
          estimatedCostUsd: costUsd,
          durationMs: result.durationMs,
        });

        this.deps.eventBus.publish(sessionId, {
          type: 'assistant_message',
          sessionId: session.id,
          turnId: work.turnId,
          timestamp: completedAt.toISOString(),
          messageId: assistantMessage.id,
          content: finalized.content,
          activity: finalized.activity,
          toolEvents: collectedToolEvents,
          turnDurationMs: result.durationMs,
          harness: provider.harnessType,
          accountId: provider.id,
          model: effectiveModel,
        });

        this.deps.logger?.info(
          {
            event: 'turn_completed',
            sessionId: session.id,
            turnId: work.turnId,
            providerId: provider.id,
            providerName: provider.name,
            harness: provider.harnessType,
            durationMs: result.durationMs,
            inputTokens,
            outputTokens,
          },
          'turn_completed',
        );

        this.deps.eventBus.publish(sessionId, {
          type: 'turn_completed',
          sessionId: session.id,
          turnId: work.turnId,
          timestamp: completedAt.toISOString(),
          messageId: assistantMessage.id,
          externalSessionId: result.externalSessionId ?? null,
          durationMs: result.durationMs,
        });

        return 'completed';
      }

      if (result.errorCode === 'RUNNER_AT_CAPACITY') {
        // Never penalize provider quota health or trigger model failover on runner capacity.
        runnerLease?.release();
        runnerLease = null;
        slotRelease?.();
        slotRelease = null;
        await this.deps.sessionStore.update(session.id, { status: 'queued' });
        this.emitNotice(session.id, {
          type: 'session_notice',
          sessionId: session.id,
          turnId: work.turnId,
          timestamp: this.getNow().toISOString(),
          kind: 'info',
          summary: 'Waiting for runner slot (runner at capacity)',
        });
        await new Promise<void>((resolve) => setTimeout(resolve, 100));
        if (isCancelled()) {
          return 'cancelled';
        }
        continue;
      }

      // Stale native CLI session / corrupt local SQLite state recovery:
      // - If `--resume <externalSessionId>` failed because the runner lost its local conversation
      //   state (e.g. pod restart), clear the stale ID and retry using a handoff brief.
      // - If the runner reported `corrupt_state` (e.g. malformed Codex SQLite DB, which the runner
      //   already quarantined), clear any stale native ID and immediately retry once without
      //   penalizing provider quota health.
      const isCorruptState =
        result.errorCode === 'corrupt_state' ||
        isCorruptStateErrorMessage(result.error);
      const isStaleMissingSession =
        Boolean(externalSessionId) &&
        (result.errorCode === 'session_not_found' ||
          isMissingNativeSessionErrorMessage(result.error));

      if (!recoveredStaleResume && (isStaleMissingSession || isCorruptState)) {
        recoveredStaleResume = true;
        if (externalSessionId) {
          forceRecoveryHandoff = true;

          const clearedNativeMap = { ...session.nativeSessionMap };
          delete clearedNativeMap[targetNativeKey];
          if (isDefaultProviderModel) {
            delete clearedNativeMap[provider.id];
          }
          await this.deps.sessionStore.update(session.id, {
            nativeSessionMap: clearedNativeMap,
          });
        }

        const recoverySummary = isCorruptState
          ? externalSessionId
            ? 'Corrupt runner SQLite state was quarantined; resumed from session history.'
            : 'Corrupt runner SQLite state was quarantined; retrying turn cleanly.'
          : 'Previous runner conversation was missing or corrupted; resumed from session history.';

        this.emitNotice(sessionId, {
          type: 'session_notice',
          sessionId: session.id,
          turnId: work.turnId,
          timestamp: this.getNow().toISOString(),
          kind: 'session_recovered',
          summary: recoverySummary,
          ...(result.error ? { detail: result.error } : {}),
        });

        continue;
      }

      // VRAM / KV-cache exhaustion or context-length overflow recovery (Stage 1):
      // The bloated native CLI session can no longer fit in the provider's
      // attention cache / context window. Compact it once: clear the stale native
      // ID for this provider+model and immediately retry on the SAME provider with
      // a compact handoff brief rebuilt from spec/plan + recent turns.
      const isContextOverflowFailure = isVramOrContextOverflowFailure(
        result.errorCode,
        result.error,
      );
      if (isContextOverflowFailure && externalSessionId && !recoveredContextOverflow) {
        recoveredContextOverflow = true;
        forceRecoveryHandoff = true;
        recoveryHandoffReason = 'vram_context_overflow_compacted';

        const clearedNativeMap = { ...session.nativeSessionMap };
        delete clearedNativeMap[targetNativeKey];
        if (isDefaultProviderModel) {
          delete clearedNativeMap[provider.id];
        }
        await this.deps.sessionStore.update(session.id, {
          nativeSessionMap: clearedNativeMap,
        });

        this.emitNotice(sessionId, {
          type: 'session_notice',
          sessionId: session.id,
          turnId: work.turnId,
          timestamp: this.getNow().toISOString(),
          kind: 'session_recovered',
          summary: isVramExhaustedErrorMessage(result.error) || result.errorCode === 'vram_exhausted'
            ? 'Native session exceeded the provider GPU VRAM/KV-cache limit; compacting to a handoff brief and retrying on the same provider.'
            : 'Native session exceeded the provider context window; compacting to a handoff brief and retrying on the same provider.',
          ...(result.error ? { detail: result.error } : {}),
        });

        continue;
      }

      // Failed turn -> classify for automatic 503/429 failover (or runner-scoped model_unavailable)
      const failureTime = this.getNow();
      const failureInput = {
        httpStatus: result.httpStatus,
        errorCode: result.errorCode,
        errorMessage: result.error,
      };
      const failureKind = classifyProviderFailure(failureInput);
      const isRunnerModelUnavailable = result.errorCode === 'model_unavailable';
      // VRAM/context overflow is session-size dependent, not a host outage: fail over
      // this turn with ZERO provider cooldown so small sessions keep routing to the
      // local provider (mirrors model_unavailable).
      const bypassProviderCooldown = isRunnerModelUnavailable || isContextOverflowFailure;
      const recorded = bypassProviderCooldown
        ? {
            kind: failureKind,
            failoverEligible: true,
            cooldownSeconds: 0,
            cooldownUntil: null,
            healthState: provider.healthState,
            outcome: 'error' as const,
            consecutive503Count: this.deps.quotaHealth.getConsecutive503Count(provider.id),
          }
        : await this.deps.quotaHealth.recordFailure(
            provider,
            failureInput,
            failureTime,
          );

      const failedContext = this.resolveContextUsageFields(
        effectiveModel,
        provider,
        result.usage,
      );
      await this.deps.usageStore.record({
        sessionId: session.id,
        providerId: provider.id,
        modelId: effectiveModel,
        phase: session.phase,
        inputTokens: result.usage?.inputTokens ?? 0,
        outputTokens: result.usage?.outputTokens ?? 0,
        cacheReadTokens: result.usage?.cacheReadTokens ?? 0,
        cacheWriteTokens: result.usage?.cacheWriteTokens ?? 0,
        contextTokens: failedContext.contextTokens,
        contextWindowTokens: failedContext.contextWindowTokens,
        contextBreakdown: result.usage?.contextBreakdown ?? null,
        costUsd: provider.costTier === 'metered' ? (result.usage?.estimatedCostUsd ?? 0) : 0,
        durationMs: result.durationMs,
        outcome: recorded.outcome,
        failureReason: classifyUsageFailureReason(failureInput),
        isFailover: recorded.failoverEligible,
        fallbackFromProviderId: lastAttemptProvider?.id ?? null,
        runnerId: runnerLease?.runnerId ?? null,
        createdAt: failureTime,
      });

      this.deps.logger?.warn(
        {
          event: 'turn_failed_attempt',
          sessionId: session.id,
          turnId: work.turnId,
          runnerId: runnerLease?.runnerId ?? null,
          providerId: provider.id,
          providerName: provider.name,
          harness: provider.harnessType,
          errorCode: result.errorCode ?? null,
          httpStatus: result.httpStatus ?? null,
          failureKind,
          failoverEligible: recorded.failoverEligible,
          pinnedProvider: Boolean(selection.pinnedProvider),
          cooldownSeconds: recorded.cooldownSeconds,
          error: (result.error ?? '').slice(0, 300),
        },
        'turn_failed_attempt',
      );

      const hasConfiguredFallback = Boolean(provider.fallbackProviderId?.trim());
      const canAttemptFailover =
        recorded.failoverEligible &&
        failoverAttempt < maxFailoverHops &&
        (!selection.pinnedProvider || hasConfiguredFallback);

      let exhaustedFallbackChain = false;
      if (canAttemptFailover) {
        const nextExcludeTargets = [...excludeTargets, targetNativeKey];

        // Peek next candidate so failover_notice can include target details
        const refreshedProviders = await this.deps.providerStore.list();
        this.providerConcurrency.syncLimits(refreshedProviders);
        if (isCancelled()) {
          // Cancelled during the post-failure provider refresh: stop before
          // publishing any failover_notice or re-dispatching.
          return 'cancelled';
        }
        const peekNext = selectProvider({
          policy: currentPolicy,
          providers: refreshedProviders,
          phase: session.phase,
          mode: session.mode,
          routingOverride: session.routingOverride,
          excludeTargets: nextExcludeTargets,
          dailyUsageMap,
          activeConcurrencyMap: this.providerConcurrency.getActiveCounts(),
          autoStartableProviderIds: computeAutoStartableProviderIds(this.deps.runnerDispatcher, refreshedProviders),
          unavailableProviderReasons: computeUnavailableStrataProviderReasons(this.deps.runnerDispatcher, refreshedProviders),
          now: failureTime,
        });

        if (
          !peekNext.selected &&
          (selection.pinnedProvider || result.errorCode === 'preflight_unreachable')
        ) {
          exhaustedFallbackChain = true;
        } else {
          failoverAttempt += 1;
          excludeTargets.push(targetNativeKey);
          lastAttemptProvider = provider;
          lastAttemptModel = effectiveModel;
          lastFailoverReason =
            result.error ||
            result.errorCode ||
            (failureKind === 'rate_limit'
              ? '429 rate limited'
              : failureKind === 'auth_failure'
                ? 'Authentication failed — switched to fallback provider'
                : '503 service unavailable');

          this.deps.logger?.warn(
            {
              event: 'turn_failover',
              sessionId: session.id,
              turnId: work.turnId,
              fromProviderId: provider.id,
              fromProviderName: provider.name,
              toProviderId: peekNext.selected?.id ?? null,
              toProviderName: peekNext.selected?.name ?? null,
              preflightFailed: result.errorCode === 'preflight_unreachable',
              usedFallbackProvider: Boolean(peekNext.usedFallbackProvider),
              reason: lastFailoverReason.slice(0, 300),
              attempt: failoverAttempt,
              cooldownSeconds: recorded.cooldownSeconds,
            },
            'turn_failover',
          );

          this.emitNotice(sessionId, {
            type: 'failover_notice',
            sessionId: session.id,
            turnId: work.turnId,
            timestamp: failureTime.toISOString(),
            fromAccountId: provider.id,
            toAccountId: peekNext.selected?.id ?? null,
            fromHarness: provider.harnessType,
            toHarness: peekNext.selected?.harnessType ?? null,
            reason: lastFailoverReason,
            httpStatus:
              result.httpStatus ??
              (failureKind === 'rate_limit'
                ? 429
                : failureKind === 'auth_failure'
                  ? 401
                  : 503),
            cooldownSeconds: recorded.cooldownSeconds,
            attempt: failoverAttempt,
          });

          // Immediately retry on next eligible provider WITHOUT pausing for the user
          continue;
        }
      }

      // Unrecoverable error, pinned provider unavailable, or failover hops exhausted
      if (isCancelled()) {
        return 'cancelled';
      }
      const failureDetail = result.error || result.errorCode || 'connection failed';
      const finalError =
        isContextOverflowFailure && (selection.pinnedProvider || exhaustedFallbackChain)
          ? `Provider "${provider.name}" hit VRAM/context limits (${failureDetail}). Use "Compact & Retry" to rebuild this session from a compact handoff brief, or switch to a larger-context model.`
          : result.errorCode === 'preflight_unreachable' && !hasConfiguredFallback
          ? `Provider "${provider.name}" failed pre-flight readiness check (${failureDetail}) and has no fallbackProviderId configured.`
          : exhaustedFallbackChain
            ? `Provider "${provider.name}" is unavailable (${failureDetail}) and its fallback provider chain is exhausted or unavailable.`
            : selection.pinnedProvider && recorded.failoverEligible
              ? `Pinned provider "${provider.name}" is unavailable (${failureDetail}). Switch the session's model or retry once it is back online.`
              : result.error || result.errorCode || 'Turn failed';

      this.deps.logger?.error(
        {
          event: 'turn_unrecoverable_failure',
          sessionId: session.id,
          turnId: work.turnId,
          runnerId: runnerLease?.runnerId ?? null,
          providerId: provider.id,
          providerName: provider.name,
          harness: provider.harnessType,
          errorCode: result.errorCode ?? null,
          httpStatus: result.httpStatus ?? null,
          pinnedProvider: Boolean(selection.pinnedProvider),
          error: finalError.slice(0, 300),
        },
        'turn_unrecoverable_failure',
      );

      await this.handleUnrecoverableFailure(
        session,
        work.turnId,
        finalError,
        result.errorCode ?? null,
        result.httpStatus ?? null,
        provider.id,
        provider.harnessType,
      );
      return 'failed';
      } finally {
        runnerLease?.release();
        slotRelease?.();
      }
    }
  }

  /**
   * Queues FIFO for a provider concurrency slot on one (pinned) or several
   * (all-at-capacity tier) providers. Marks the session `queued`, emits a
   * `session_notice` with live counts and queue position, then waits until a
   * slot opens or the abort signal fires (cancel). Returns `null` when the
   * wait was cancelled; `cancelActiveTurn()` restores the session to `idle`.
   */
  private async queueForProviderSlot(
    session: SessionDto,
    work: TurnWorkItem,
    candidates: AtCapacityCandidate[],
    runAbort: AbortController,
  ): Promise<QueuedSlot | null> {
    const controller = new AbortController();
    this.slotWaitAborts.set(session.id, controller);

    const primary = candidates[0]!;
    const primaryMax = primary.provider.maxConcurrentTurns ?? null;

    // The waiter registers synchronously inside `waitForSlot`, so `isQueued`
    // right after the call is authoritative.
    const grantPromise = this.providerConcurrency.waitForSlot(
      candidates.map((candidate) => candidate.provider.id),
      { turnId: work.turnId, sessionId: session.id, abortSignal: controller.signal },
    );

    if (this.providerConcurrency.isQueued(work.turnId)) {
      const position = this.providerConcurrency.getWaitPosition(
        primary.provider.id,
        work.turnId,
      );
      const snapshot = this.providerConcurrency.getSnapshot(primary.provider.id, primaryMax);
      await this.deps.sessionStore.update(session.id, { status: 'queued' });
      this.emitNotice(session.id, {
        type: 'session_notice',
        sessionId: session.id,
        turnId: work.turnId,
        timestamp: this.getNow().toISOString(),
        kind: 'info',
        summary: `Waiting for slot on ${primary.provider.name} (${snapshot.activeTurns}/${primaryMax ?? '∞'} active${
          snapshot.queuedTurns > 0 ? `, #${position + 1} in queue` : ''
        })`,
        ...(candidates.length > 1
          ? {
              detail: `Spill-over candidates: ${candidates
                .map((candidate) => candidate.provider.name)
                .join(', ')}`,
            }
          : {}),
      });
    }

    let grant: SlotGrant;
    try {
      grant = await grantPromise;
    } catch (err) {
      if (err instanceof ProviderConcurrencyAbortedError) {
        // Ensure the session does not stay wedged in `queued` if the cancel
        // raced with the queued-status update above.
        const latest = await this.deps.sessionStore.getById(session.id);
        if (latest && latest.status === 'queued') {
          await this.deps.sessionStore.update(session.id, { status: 'idle' });
        }
        return null;
      }
      throw err;
    } finally {
      this.slotWaitAborts.delete(session.id);
    }

    if (runAbort.signal.aborted || this.cancelledTurnIds.has(work.turnId)) {
      // Cancelled while a slot was being granted: release it and abort.
      grant.release();
      return null;
    }

    await this.deps.sessionStore.update(session.id, { status: 'running' });

    const candidate = candidates.find((c) => c.provider.id === grant.providerId);
    return {
      provider: candidate?.provider ?? primary.provider,
      modelId: candidate?.modelId ?? primary.modelId,
      tier: candidate?.tier ?? primary.tier,
      release: grant.release,
    };
  }

  private async resolveSlashCommand(
    rawContent: string,
    projectId: string | null | undefined,
  ): Promise<ParsedSlashCommand> {
    const builtin = parseSlashCommand(rawContent);
    if (builtin.command) {
      return builtin;
    }

    if (!this.deps.customSkillStore) {
      return builtin;
    }

    const trimmed = rawContent.trim();
    const match = CUSTOM_SLASH_PREFIX_RE.exec(trimmed);
    if (!match?.[1]) {
      return builtin;
    }

    const slashToken = `/${match[1].toLowerCase()}`;
    const skill = await this.deps.customSkillStore.findBySlashCommand(
      slashToken,
      projectId ?? null,
    );
    if (!skill) {
      return builtin;
    }

    const rest = (match[2] ?? '').trim();
    const header = `[Custom Skill: ${skill.name}${skill.slashCommand ? ` (${skill.slashCommand})` : ''}\n${skill.content}\n]`;
    const body = rest || 'Follow the skill instructions above.';
    return {
      command: skill.slashCommand ?? slashToken,
      strippedPrompt: `${header}\n\n${body}`,
      matchedCustomSkill: skill,
    };
  }

  private async applyAutoInjectedSkills(
    prompt: string,
    projectId: string | null,
    invokedCustomSkillId: string | null,
  ): Promise<string> {
    if (!this.deps.customSkillStore) {
      return prompt;
    }
    const candidates = await this.deps.customSkillStore.list({
      projectId,
      includeGlobal: true,
      enabledOnly: true,
    });
    const toInject = candidates.filter(
      (s) =>
        s.triggerMode === 'always' &&
        s.id !== invokedCustomSkillId &&
        !prompt.includes(`[Custom Skill: ${s.name}`),
    );
    if (toInject.length === 0) {
      return prompt;
    }

    const blocks = toInject.map(
      (s) => `### ${s.name}${s.slashCommand ? ` (${s.slashCommand})` : ''}\n${s.content}`,
    );
    return `[Auto-Injected Custom Skills:\n${blocks.join('\n\n')}\n]\n\n${prompt}`;
  }

  /**
   * Builds the per-turn auto-trigger custom skill catalog (`triggerMode === 'auto'`),
   * applying project-over-global precedence by name and excluding any skill
   * explicitly invoked via `/slash` on this turn.
   */
  private async buildTurnSkillContext(
    projectId: string | null,
    invokedCustomSkillId: string | null,
  ): Promise<TurnSkillContext | null> {
    if (!this.deps.customSkillStore) {
      return null;
    }
    const candidates = await this.deps.customSkillStore.list({
      projectId,
      includeGlobal: true,
      enabledOnly: true,
    });

    const byName = new Map<string, (typeof candidates)[number]>();
    for (const skill of candidates) {
      if (skill.projectId === null) {
        byName.set(skill.name.trim().toLowerCase(), skill);
      }
    }
    for (const skill of candidates) {
      if (skill.projectId !== null) {
        byName.set(skill.name.trim().toLowerCase(), skill);
      }
    }

    const autoSkills = Array.from(byName.values())
      .filter((s) => s.triggerMode === 'auto' && s.id !== invokedCustomSkillId)
      .sort((a, b) => a.name.localeCompare(b.name));

    if (autoSkills.length === 0) {
      return null;
    }

    return {
      skills: autoSkills.map((s) => ({
        id: s.id,
        name: s.name,
        description: s.description,
        slashCommand: s.slashCommand,
        projectId: s.projectId,
        content: s.content,
      })),
    };
  }

  private emitNotice(
    sessionId: string,
    event: Extract<
      RunnerTurnEvent,
      { type: 'failover_notice' | 'model_switched' | 'session_notice' }
    >,
  ): void {
    this.deps.eventBus.publish(sessionId, event);
    const content = formatTimelineNoticeContent(event);
    const parsedTime = new Date(event.timestamp);
    void this.deps.sessionStore
      .appendMessage({
        sessionId,
        role: 'system',
        content,
        createdAt: Number.isNaN(parsedTime.getTime()) ? this.getNow() : parsedTime,
      })
      .catch(() => {
        // Best-effort persistence: never fail a turn because a notice write failed
      });
  }

  /**
   * Resolves the context-window fields persisted with a usage-ledger row:
   * the runner-reported context fill (when present) plus the effective
   * context-window limit using provider override → harness/companion-reported →
   * built-in model map precedence.
   */
  private resolveContextUsageFields(
    model: string,
    provider: ProviderAccountDto,
    usage: TurnUsageSummary | undefined,
  ): { contextTokens: number | null; contextWindowTokens: number | null } {
    const reported = usage?.contextTokens;
    let contextTokens =
      typeof reported === 'number' && Number.isFinite(reported) && reported >= 0
        ? Math.floor(reported)
        : null;
    const contextWindowTokens = resolveModelContextWindow(model, {
      reported: usage?.contextWindowTokens ?? null,
      providerOverride: provider.contextWindowTokens ?? null,
    });
    if (
      contextTokens !== null &&
      contextWindowTokens !== null &&
      contextTokens > contextWindowTokens
    ) {
      contextTokens = null;
    }
    return { contextTokens, contextWindowTokens };
  }

  /**
   * Enriches an estimated context breakdown with full multi-turn conversation
   * history (`messages`, `reasoning`, and `tool_io` char counts) from `sessionStore`,
   * scoped to the active native conversation when a switch starts fresh (`resume=false`).
   */
  private async enrichEstimatedContextBreakdown(
    sessionId: string,
    contextTokens: number | null,
    breakdown: ContextBreakdown | undefined,
    scope?: {
      providerId: string;
      modelId: string;
      startedFreshNativeSession: boolean;
    },
  ): Promise<ContextBreakdown | null> {
    if (!breakdown) return null;
    if (breakdown.source === 'native') return breakdown;

    try {
      const allMessages = await this.deps.sessionStore.listMessages(sessionId);
      const messages = selectMessagesForActiveNativeSession(allMessages, scope);
      if (messages.length === 0) return breakdown;

      let messageChars = 0;
      let reasoningChars = 0;
      let toolIoChars = 0;
      for (const msg of messages) {
        if (
          msg.role === 'system' &&
          (msg.content.startsWith('Auto-switched ') || msg.content.startsWith('Switched model '))
        ) {
          continue;
        }
        messageChars += msg.content.length;
        const hasToolEvents = (msg.toolEvents?.length ?? 0) > 0;
        for (const item of msg.activity ?? []) {
          if (item.kind === 'note') {
            messageChars += item.text.length;
          } else if (item.kind === 'thought') {
            reasoningChars += item.text.length;
          } else if (item.kind === 'tool' && !hasToolEvents) {
            try {
              if (item.input !== undefined) toolIoChars += JSON.stringify(item.input).length;
              if (item.output !== undefined) toolIoChars += JSON.stringify(item.output).length;
            } catch {
              // Ignore non-serializable tool payloads
            }
            if (item.error) toolIoChars += item.error.length;
          }
        }
        for (const te of msg.toolEvents ?? []) {
          try {
            if (te.input !== undefined) toolIoChars += JSON.stringify(te.input).length;
            if (te.output !== undefined) toolIoChars += JSON.stringify(te.output).length;
          } catch {
            // Ignore non-serializable tool payloads
          }
          if (te.error) toolIoChars += te.error.length;
        }
      }

      const messagesTokens = Math.ceil(messageChars / 4);
      const reasoningTokens = Math.ceil(reasoningChars / 4);
      const toolIoTokens = Math.ceil(toolIoChars / 4);
      const nonSystemItems: ContextBreakdownItem[] = breakdown.items.filter(
        (item) =>
          item.key !== 'system_prompt' &&
          item.key !== 'unattributed' &&
          item.key !== 'messages' &&
          item.key !== 'reasoning' &&
          item.key !== 'tool_io',
      );
      if (messagesTokens > 0) {
        nonSystemItems.push({
          key: 'messages',
          label: 'Messages',
          tokens: messagesTokens,
          detail: `${messages.length} message${messages.length === 1 ? '' : 's'}`,
        });
      }
      if (reasoningTokens > 0) {
        nonSystemItems.push({
          key: 'reasoning',
          label: 'Reasoning / Thinking',
          tokens: reasoningTokens,
        });
      }
      if (toolIoTokens > 0) {
        nonSystemItems.push({
          key: 'tool_io',
          label: 'Tool I/O',
          tokens: toolIoTokens,
        });
      }

      const totalContext = contextTokens ?? 0;
      if (totalContext <= 0) {
        return { ...breakdown, items: nonSystemItems };
      }

      const knownSum = nonSystemItems.reduce((sum, item) => sum + item.tokens, 0);
      if (knownSum <= totalContext) {
        const residual = totalContext - knownSum;
        const items =
          residual > 0
            ? [
                ...nonSystemItems,
                {
                  key: 'unattributed' as const,
                  label: 'Harness & Unattributed',
                  tokens: residual,
                  detail: HARNESS_UNATTRIBUTED_DETAIL,
                },
              ]
            : nonSystemItems;
        return { ...breakdown, items };
      }

      const scale = totalContext / knownSum;
      const scaled = nonSystemItems
        .map((item) => ({ ...item, tokens: Math.floor(item.tokens * scale) }))
        .filter((item) => item.tokens > 0);
      const scaledSum = scaled.reduce((sum, item) => sum + item.tokens, 0);
      const remainder = totalContext - scaledSum;
      const items =
        remainder > 0
          ? [
              ...scaled,
              {
                key: 'unattributed' as const,
                label: 'Harness & Unattributed',
                tokens: remainder,
                detail: HARNESS_UNATTRIBUTED_DETAIL,
              },
            ]
          : scaled;
      return { ...breakdown, items };
    } catch {
      return breakdown;
    }
  }

  /**
   * Builds the per-turn memory context: a bounded block of pinned + recent
   * global/project memories plus a short-lived scoped turn token for the
   * runner's `agentmesh-memory` MCP server. Persistent memory is always on
   * for every session; returns null only when no memory store is configured.
   */
  private async buildTurnMemoryContext(
    session: SessionDto,
    turnId: string,
    now: Date,
  ): Promise<TurnMemoryContext | null> {
    if (!this.deps.memoryStore) {
      return null;
    }

    try {
      const budgetChars =
        typeof this.deps.memoryPromptBudgetChars === 'function'
          ? this.deps.memoryPromptBudgetChars()
          : this.deps.memoryPromptBudgetChars;
      const maxItems =
        typeof this.deps.memoryPromptMaxItems === 'function'
          ? this.deps.memoryPromptMaxItems()
          : this.deps.memoryPromptMaxItems;
      const core = await this.deps.memoryStore.getCoreMemoriesForPrompt(
        session.projectId ?? null,
        budgetChars,
        maxItems,
      );

      let turnToken: string | null = null;
      if (this.deps.memoryTurnTokenSecret) {
        turnToken = createMemoryTurnToken(
          this.deps.memoryTurnTokenSecret,
          {
            sessionId: session.id,
            projectId: session.projectId ?? null,
            turnId,
          },
          {
            nowMs: now.getTime(),
            ...(this.deps.memoryTurnTokenTtlMs !== undefined
              ? { ttlMs: this.deps.memoryTurnTokenTtlMs }
              : {}),
          },
        );
      }

      return {
        enabled: true,
        projectId: session.projectId ?? null,
        promptBlock: core.promptBlock,
        apiBaseUrl: null,
        turnToken,
      };
    } catch (err) {
      // Memory context is best-effort: never fail a turn because of it.
      this.deps.logger?.warn(
        {
          event: 'memory_context_failed',
          sessionId: session.id,
          turnId,
          error: err instanceof Error ? err.message : String(err),
        },
        'memory_context_failed',
      );
      return null;
    }
  }

  private async buildSessionHandoffBrief(
    session: SessionDto,
    baseBranch: string,
    fromHarness: HarnessType,
    toHarness: HarnessType,
    reason: string,
  ): Promise<string> {
    const [messages, specArtifact, planArtifact] = await Promise.all([
      this.deps.sessionStore.listMessages(session.id),
      this.deps.sessionStore.getArtifact(session.id, 'spec.md'),
      this.deps.sessionStore.getArtifact(session.id, 'plan.md'),
    ]);

    const specExcerpt = [specArtifact?.content, planArtifact?.content]
      .filter((s): s is string => Boolean(s && s.trim().length > 0))
      .join('\n\n');

    const firstUserMessage = messages.find((m) => m.role === 'user' && m.content.trim().length > 0);

    const handoffMaxBytes = this.deps.getHandoffMaxBytes?.();
    return buildHandoffBriefMarkdown({
      sessionId: session.id,
      sessionTitle: session.title,
      goal: firstUserMessage?.content.trim() || session.title,
      phase: session.phase,
      mode: session.mode,
      fromHarness,
      toHarness,
      reason,
      specExcerpt: specExcerpt || undefined,
      gitBranch: session.branchName ?? undefined,
      gitBaseBranch: baseBranch,
      recentTurns: messages.slice(-8).map((m) => ({
        role: m.role,
        content: m.content,
        timestamp: m.createdAt,
      })),
      ...(handoffMaxBytes !== undefined ? { maxBytes: handoffMaxBytes } : {}),
    });
  }

  private async resolveTurnAttachments(attachments: Attachment[]): Promise<{
    turnAttachments: TurnAttachmentInput[];
    unresolvedPaths: string[];
  }> {
    if (attachments.length === 0) {
      return { turnAttachments: [], unresolvedPaths: [] };
    }

    if (!this.deps.attachmentStorage) {
      return {
        turnAttachments: [],
        unresolvedPaths: attachments.map((a) => a.storageKey),
      };
    }

    // Resolved from the system settings store (`maxAttachmentBytes`) so the
    // dispatch cap tracks the upload cap without a restart.
    const maxAttachmentBytes = this.deps.getMaxAttachmentBytes?.() ?? 25 * 1024 * 1024;
    const turnAttachments: TurnAttachmentInput[] = [];

    for (const attachment of attachments) {
      if (attachment.sizeBytes > maxAttachmentBytes) {
        throw new Error(
          `Attachment "${attachment.filename}" exceeds ${maxAttachmentBytes} bytes limit for runner dispatch`,
        );
      }

      const streamResult = await this.deps.attachmentStorage.getAttachmentStream(
        attachment.storageKey,
      );
      if (!streamResult) {
        throw new Error(
          `Attachment "${attachment.filename}" (${attachment.storageKey}) was not found in storage`,
        );
      }

      const chunks: Buffer[] = [];
      let totalBytes = 0;
      for await (const chunk of streamResult.stream) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
        totalBytes += buf.byteLength;
        if (totalBytes > maxAttachmentBytes) {
          throw new Error(
            `Attachment "${attachment.filename}" exceeds ${maxAttachmentBytes} bytes limit for runner dispatch`,
          );
        }
        chunks.push(buf);
      }

      turnAttachments.push({
        filename: attachment.filename,
        mimeType: attachment.mimeType,
        contentBase64: Buffer.concat(chunks).toString('base64'),
      });
    }

    return { turnAttachments, unresolvedPaths: [] };
  }

  private async resolveSessionProjectContext(
    session: SessionDto,
    project: ProjectDto | null,
  ): Promise<{
    projectContext: TurnProjectContext | null;
    projectEnv: Record<string, string> | undefined;
  }> {
    if (!project || !this.deps.projectStore) {
      return { projectContext: null, projectEnv: undefined };
    }

    const selection = session.projectContextSelection ?? {
      fileIds: [],
      artifactIds: [],
      envKeys: [],
    };
    const stagedFiles: TurnProjectFileInput[] = [];
    const skippedFiles: TurnProjectSkippedFile[] = [];
    // Track the staging cap so every opt-in file that cannot be staged is reported
    // (logged + surfaced on `projectContext.skippedFiles`) instead of silently dropped.
    const recordSkip = (
      entry: { fileId?: string; filename: string; reason: string },
      extra: Record<string, unknown> = {},
    ): void => {
      skippedFiles.push({ filename: entry.filename, reason: entry.reason });
      this.deps.logger?.warn(
        {
          event: 'project_file_skipped',
          sessionId: session.id,
          projectId: project.id,
          fileId: entry.fileId ?? null,
          filename: entry.filename,
          reason: entry.reason,
          ...extra,
        },
        'Skipped project file during context staging',
      );
    };
    // Match resolveTurnAttachments: the staging cap follows the live upload cap
    // (system settings `maxAttachmentBytes`) rather than a hardcoded 5 MiB, so files
    // that uploaded cleanly are never silently skipped.
    const maxFileBytes = this.deps.getMaxAttachmentBytes?.() ?? 25 * 1024 * 1024;

    if (selection.fileIds.length > 0) {
      if (!this.deps.attachmentStorage) {
        // Object storage is not configured on the server: report every opted-in file
        // rather than dropping the selection without a trace.
        const files = await this.deps.projectStore.listFiles(project.id);
        const nameById = new Map(files.map((f) => [f.id, f.filename]));
        for (const fileId of selection.fileIds) {
          recordSkip(
            { fileId, filename: nameById.get(fileId) ?? fileId, reason: 'object storage unavailable on server' },
            { skippedCount: selection.fileIds.length },
          );
        }
      } else {
        const files = await this.deps.projectStore.listFiles(project.id);
        const selectedFileSet = new Set(selection.fileIds);
        const fileById = new Map(files.map((f) => [f.id, f]));

        // Stale selection: the session opted into a fileId that no longer has a
        // project_files record (e.g. the file was deleted after the session was created).
        for (const fileId of selection.fileIds) {
          if (!fileById.has(fileId)) {
            recordSkip({ fileId, filename: fileId, reason: 'project file record no longer exists' });
          }
        }

        for (const file of files) {
          if (!selectedFileSet.has(file.id)) continue;

          if (file.sizeBytes > maxFileBytes) {
            recordSkip(
              { fileId: file.id, filename: file.filename, reason: `exceeds max staging size (${file.sizeBytes} > ${maxFileBytes} bytes)` },
              { sizeBytes: file.sizeBytes, maxFileBytes },
            );
            continue;
          }

          try {
            const streamResult = await this.deps.attachmentStorage.getAttachmentStream(file.storageKey);
            if (!streamResult) {
              recordSkip(
                { fileId: file.id, filename: file.filename, reason: 'file object not found in storage' },
                { storageKey: file.storageKey },
              );
              continue;
            }
            const chunks: Buffer[] = [];
            let totalBytes = 0;
            let overflowed = false;
            for await (const chunk of streamResult.stream) {
              const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
              totalBytes += buf.byteLength;
              if (totalBytes > maxFileBytes) {
                overflowed = true;
                break;
              }
              chunks.push(buf);
            }
            if (overflowed) {
              recordSkip(
                { fileId: file.id, filename: file.filename, reason: `stream exceeded max staging size (${maxFileBytes} bytes)` },
                { maxFileBytes },
              );
              continue;
            }
            if (chunks.length > 0 || file.sizeBytes === 0) {
              stagedFiles.push({
                filename: file.filename,
                mimeType: file.mimeType,
                contentBase64: Buffer.concat(chunks).toString('base64'),
              });
            }
          } catch (err) {
            recordSkip(
              {
                fileId: file.id,
                filename: file.filename,
                reason: `storage read failed: ${err instanceof Error ? err.message : String(err)}`,
              },
              { storageKey: file.storageKey },
            );
          }
        }
      }
    }

    if (selection.artifactIds.length > 0) {
      const artifacts = await this.deps.projectStore.listArtifacts(project.id);
      const selectedArtifactSet = new Set(selection.artifactIds);
      for (const artifact of artifacts) {
        if (!selectedArtifactSet.has(artifact.id)) continue;
        const filename = artifact.name.endsWith('.md') ? artifact.name : `${artifact.name}.md`;
        stagedFiles.push({
          filename,
          mimeType: 'text/markdown',
          contentUtf8: artifact.content,
        });
      }
    }

    let projectEnv: Record<string, string> | undefined;
    if (selection.envKeys.length > 0) {
      const decrypted = await this.deps.projectStore.getDecryptedEnvVars(
        project.id,
        selection.envKeys,
      );
      if (Object.keys(decrypted).length > 0) {
        projectEnv = decrypted;
      }
    }

    const trimmedInstructions = project.instructions.trim();
    const projectContext: TurnProjectContext | null =
      trimmedInstructions.length > 0 || stagedFiles.length > 0 || skippedFiles.length > 0
        ? {
            projectId: project.id,
            projectName: project.name,
            instructions: trimmedInstructions || null,
            files: stagedFiles,
            skippedFiles,
          }
        : null;

    return { projectContext, projectEnv };
  }

  private async handleUnrecoverableFailure(
    session: SessionDto,
    turnId: string,
    error: string,
    errorCode: string | null = null,
    httpStatus: number | null = null,
    accountId: string | null = null,
    harness: HarnessType | null = null,
  ): Promise<void> {
    const now = this.getNow();
    await this.deps.sessionStore.update(session.id, {
      status: 'error',
      consecutiveFailures: session.consecutiveFailures + 1,
    });

    try {
      await this.deps.sessionStore.appendMessage({
        sessionId: session.id,
        role: 'system',
        content: `Turn failed: ${error}`,
        providerId: accountId,
      });
    } catch {
      // Best-effort persistence: still publish turn_failed SSE event even if DB insert fails
    }

    this.deps.eventBus.publish(session.id, {
      type: 'turn_failed',
      sessionId: session.id,
      turnId,
      timestamp: now.toISOString(),
      error,
      errorCode,
      httpStatus,
      retryable: false,
      accountId,
      harness,
    });

    if (this.deps.webPushService) {
      await this.deps.webPushService.sendNotification({
        title: `Session error: ${session.title}`,
        body: error.slice(0, 180),
        sessionId: session.id,
        url: `/sessions/${session.id}`,
        tag: `session-error-${session.id}`,
      });
    }
  }
}
