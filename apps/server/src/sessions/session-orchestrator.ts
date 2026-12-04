import { randomUUID } from 'node:crypto';
import {
  appendActivityThought,
  buildHandoffBriefMarkdown,
  demotePendingTextToNote,
  finalizeTurnActivity,
  upsertActivityToolCall,
  upsertActivityToolResult,
} from '@agentmesh/shared';
import type {
  Attachment,
  HarnessType,
  MessageActivityItem,
  ProjectContextSelection,
  RoutingTier,
  RunnerTurnEvent,
  SessionMode,
  SessionPhase,
  ShipPolicy,
  ToolEvent,
  TurnAttachmentInput,
  TurnProjectContext,
  TurnProjectFileInput,
} from '@agentmesh/shared';
import type { WebPushService } from '../notifications/webpush.js';
import type { ProjectDto, ProjectStore } from '../projects/project-store.js';
import type { RepoDto, RepoStore } from '../repos/repo-service.js';
import type { AttachmentStorage } from '../storage/s3.js';
import { selectProvider } from '../routing/model-router.js';
import type { RoutingPolicyStore } from '../routing/policy-store.js';
import type {
  ProviderAccountDto,
  ProviderAccountStore,
  ProviderCredentials,
} from '../routing/provider-store.js';
import { classifyProviderFailure } from '../routing/quota-health.js';
import type { QuotaHealthTracker } from '../routing/quota-health.js';
import type { UsageLedgerStore } from '../routing/usage-store.js';
import {
  RunnerRpcTimeoutError,
  RunnerUnavailableError,
} from '../runner/runner-hub.js';
import type {
  RunnerDiffResultMessage,
  RunnerDispatcher,
  RunnerTurnResultMessage,
} from '../runner/runner-hub.js';
import type { SessionEventBus } from './event-bus.js';
import type { MessageDto, SessionArtifactDto, SessionDto, SessionStore } from './session-store.js';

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
  shipPolicy?: Partial<ShipPolicy> | null;
  projectContextSelection?: Partial<ProjectContextSelection> | null;
  initialMessage?: string;
  attachments?: Attachment[];
}

export interface SendMessageInput {
  content: string;
  attachments?: Attachment[];
}

export interface SendMessageResult {
  message: MessageDto;
  queued: boolean;
  turnId: string | null;
  session: SessionDto;
  slashCommand?: 'grill_me' | 'ship';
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
  attachmentStorage?: AttachmentStorage;
  providerStore: ProviderAccountStore;
  policyStore: RoutingPolicyStore;
  usageStore: UsageLedgerStore;
  quotaHealth: QuotaHealthTracker;
  runnerDispatcher: RunnerDispatcher;
  eventBus: SessionEventBus;
  webPushService?: WebPushService;
  /** Optional hook for v3-ship-loop when `/ship` slash command is sent. */
  onShipRequested?: (session: SessionDto, argsText: string) => Promise<boolean | void>;
  now?: () => Date;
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

interface TurnWorkItem {
  turnId: string;
  prompt: string;
  attachments: Attachment[];
}

interface ParsedSlashCommand {
  command?: 'grill_me' | 'ship';
  strippedPrompt: string;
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
    if (
      provider.baseUrl?.toLowerCase().includes('openrouter.ai') ||
      provider.id.toLowerCase().includes('openrouter')
    ) {
      env['OPENROUTER_API_KEY'] ??= creds.apiKey;
      env['OPENAI_API_KEY'] ??= creds.apiKey;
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

export class SessionOrchestrator {
  private readonly activeRuns = new Map<string, Promise<void>>();
  private readonly activeTurnIds = new Map<string, string>();
  private readonly cancelledSessions = new Set<string>();
  private readonly getNow: () => Date;

  constructor(private readonly deps: SessionOrchestratorOptions) {
    this.getNow = deps.now ?? (() => new Date());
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
      shipPolicy: input.shipPolicy ?? null,
      projectContextSelection: input.projectContextSelection ?? null,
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
  }> {
    const session = await this.deps.sessionStore.getById(sessionId);
    if (!session) {
      throw new SessionNotFoundError(sessionId);
    }
    const [messages, artifacts] = await Promise.all([
      this.deps.sessionStore.listMessages(sessionId),
      this.deps.sessionStore.listArtifacts(sessionId),
    ]);
    return { session, messages, artifacts };
  }

  async sendMessage(sessionId: string, input: SendMessageInput): Promise<SendMessageResult> {
    let session = await this.deps.sessionStore.getById(sessionId);
    if (!session) {
      throw new SessionNotFoundError(sessionId);
    }

    const attachments = input.attachments ?? [];
    const parsedSlash = parseSlashCommand(input.content);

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
    }

    // Mid-flight steering: queue prompt instead of rejecting when session is running
    if (this.activeRuns.has(sessionId) || session.status === 'running') {
      const updated =
        (await this.deps.sessionStore.enqueuePrompt(sessionId, {
          id: randomUUID(),
          content: parsedSlash.strippedPrompt,
          attachments,
          createdAt: this.getNow().toISOString(),
        })) ?? session;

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
      })) ?? session;

    this.startBackgroundLoop(sessionId, {
      turnId,
      prompt: parsedSlash.strippedPrompt,
      attachments,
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
    const existing = await this.deps.sessionStore.getById(sessionId);
    if (!existing) {
      throw new SessionNotFoundError(sessionId);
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

    if (this.activeRuns.has(sessionId) || updated.status === 'running') {
      const queuedSession =
        (await this.deps.sessionStore.enqueuePrompt(sessionId, {
          id: randomUUID(),
          content: fullPrompt,
          attachments: [],
          createdAt: this.getNow().toISOString(),
        })) ?? updated;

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
      })) ?? updated;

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

    // Emit live model_switched notification if targeting a concrete provider
    if (nextOverride) {
      const targetProvider = await this.deps.providerStore.getById(nextOverride);
      if (targetProvider && targetProvider.id !== existing.activeProviderId) {
        const prevProvider = existing.activeProviderId
          ? await this.deps.providerStore.getById(existing.activeProviderId)
          : null;
        this.deps.eventBus.publish(sessionId, {
          type: 'model_switched',
          sessionId,
          turnId: this.activeTurnIds.get(sessionId) ?? `switch-${randomUUID().slice(0, 8)}`,
          timestamp: this.getNow().toISOString(),
          fromAccountId: prevProvider?.id ?? null,
          toAccountId: targetProvider.id,
          fromHarness: prevProvider?.harnessType ?? null,
          toHarness: targetProvider.harnessType,
          fromModel: prevProvider?.modelId ?? null,
          toModel: targetProvider.modelId,
          reason: 'user_requested_model_switch',
        });
      }
    }

    return updated;
  }

  async cancelActiveTurn(sessionId: string, reason = 'Cancelled by user'): Promise<{
    cancelled: boolean;
    session: SessionDto;
  }> {
    const existing = await this.deps.sessionStore.getById(sessionId);
    if (!existing) {
      throw new SessionNotFoundError(sessionId);
    }

    this.cancelledSessions.add(sessionId);
    const activeTurnId = this.activeTurnIds.get(sessionId);
    let cancelled = false;

    if (activeTurnId) {
      cancelled = await this.deps.runnerDispatcher.cancelTurn({
        sessionId,
        turnId: activeTurnId,
        reason,
      });
    }

    const updated =
      (await this.deps.sessionStore.update(sessionId, {
        status: 'idle',
      })) ?? existing;

    this.deps.eventBus.publish(sessionId, {
      type: 'turn_cancelled',
      sessionId,
      turnId: activeTurnId ?? `cancel-${randomUUID().slice(0, 8)}`,
      timestamp: this.getNow().toISOString(),
      reason,
    });

    return { cancelled: cancelled || Boolean(activeTurnId), session: updated };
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

    return this.deps.runnerDispatcher.requestDiff({
      sessionId: session.id,
      worktreePath: session.worktreePath ?? `/workspaces/sessions/${session.id}`,
      repoRemoteUrl: repo.cloneUrl,
      ...(session.branchName ? { branchName: session.branchName } : {}),
      baseBranch: repo.defaultBranch,
      ...(repoPat ? { githubPat: repoPat } : {}),
      includeUntracked: options.includeUntracked ?? true,
      maxBytes: options.maxBytes,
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
    this.cancelledSessions.delete(sessionId);
    const runPromise = this.runSessionLoop(sessionId, initialWork)
      .catch(async (err) => {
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
        if (this.activeRuns.get(sessionId) === runPromise) {
          this.activeRuns.delete(sessionId);
        }
        this.activeTurnIds.delete(sessionId);
      });
    this.activeRuns.set(sessionId, runPromise);
  }

  private async runSessionLoop(sessionId: string, firstWork: TurnWorkItem): Promise<void> {
    let currentWork: TurnWorkItem | null = firstWork;

    while (currentWork) {
      if (this.cancelledSessions.has(sessionId)) {
        break;
      }

      const outcome = await this.executeSingleTurnWithFailover(sessionId, currentWork);
      if (outcome !== 'completed' || this.cancelledSessions.has(sessionId)) {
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

    const latest = await this.deps.sessionStore.getById(sessionId);
    if (!latest || this.cancelledSessions.has(sessionId)) return;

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
  ): Promise<'completed' | 'failed' | 'cancelled'> {
    this.activeTurnIds.set(sessionId, work.turnId);

    const excludeProviderIds: string[] = [];
    let failoverAttempt = 0;
    let lastAttemptProvider: ProviderAccountDto | null = null;
    let lastFailoverReason: string | null = null;

    const policy = await this.deps.policyStore.getDefault();
    const maxFailoverHops = policy.escalationConfig.maxFailoverHops ?? 3;

    while (true) {
      if (this.cancelledSessions.has(sessionId)) {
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

      const selection = selectProvider({
        policy: currentPolicy,
        providers,
        phase: session.phase,
        routingOverride: session.routingOverride,
        excludeProviderIds,
        consecutiveFailures: session.consecutiveFailures,
        dailyUsageMap,
        now,
      });

      if (!selection.selected) {
        const skippedSummary = selection.skipped
          .map((s) => `${s.providerId} (${s.reason})`)
          .join(', ');
        const errMsg = skippedSummary
          ? `No eligible provider available for phase "${session.phase}" (tier ${selection.tier}). Skipped: ${skippedSummary}`
          : `No eligible provider available for phase "${session.phase}" (tier ${selection.tier})`;

        await this.handleUnrecoverableFailure(session, work.turnId, errMsg, 'no_eligible_provider');
        return 'failed';
      }

      const provider = selection.selected;

      // Determine native resume vs cross-harness handoff brief
      const previousProviderId = lastAttemptProvider?.id ?? session.activeProviderId;
      const previousProvider = lastAttemptProvider
        ? lastAttemptProvider
        : previousProviderId
          ? providers.find((p) => p.id === previousProviderId) ?? null
          : null;

      const stayingOnSameProvider =
        !lastAttemptProvider && session.activeProviderId === provider.id;
      const existingNativeId = session.nativeSessionMap[provider.id] ?? null;

      let externalSessionId: string | null = null;
      let handoffBrief: string | null = null;

      if (stayingOnSameProvider && existingNativeId) {
        // Zero-overhead native resume on the same provider/harness
        externalSessionId = existingNativeId;
      } else if (previousProvider && previousProvider.id !== provider.id) {
        // Cross-harness or cross-provider switch (mid-session switch OR auto-failover!)
        const reason = lastFailoverReason
          ? `failover: ${lastFailoverReason}`
          : selection.escalated
            ? `auto_escalated_to_${selection.tier}`
            : 'model_switched';

        handoffBrief = await this.buildSessionHandoffBrief(
          session,
          repo?.defaultBranch ?? 'main',
          previousProvider.harnessType,
          provider.harnessType,
          reason,
        );

        this.deps.eventBus.publish(sessionId, {
          type: 'model_switched',
          sessionId,
          turnId: work.turnId,
          timestamp: now.toISOString(),
          fromAccountId: previousProvider.id,
          toAccountId: provider.id,
          fromHarness: previousProvider.harnessType,
          toHarness: provider.harnessType,
          fromModel: previousProvider.modelId,
          toModel: provider.modelId,
          reason,
        });
      }

      const creds = await this.deps.providerStore.getDecryptedCredentials(provider.id);
      const { env: providerEnv, cliProfile } = buildProviderEnv(provider, creds);

      const { projectContext, projectEnv } = await this.resolveSessionProjectContext(
        session,
        project,
      );
      const mergedEnv =
        projectEnv || providerEnv
          ? { ...(projectEnv ?? {}), ...(providerEnv ?? {}) }
          : undefined;

      const mergedHomelabNamespaces = Array.from(
        new Set([...(project?.homelabNamespaces ?? []), ...(repo?.homelabNamespaces ?? [])]),
      );

      // Emit turn_started
      this.deps.eventBus.publish(sessionId, {
        type: 'turn_started',
        sessionId,
        turnId: work.turnId,
        timestamp: now.toISOString(),
        harness: provider.harnessType,
        accountId: provider.id,
        model: provider.modelId,
        tier: selection.tier,
        phase: session.phase,
        resumedExternalSessionId: externalSessionId,
        usedHandoffBrief: Boolean(handoffBrief),
      });

      const collectedToolEvents: ToolEvent[] = [];
      let activity: MessageActivityItem[] = [];
      let pendingText = '';

      const onRunnerEvent = async (event: RunnerTurnEvent) => {
        if (
          event.type === 'assistant_delta' ||
          event.type === 'thought_delta' ||
          event.type === 'tool_call' ||
          event.type === 'tool_result' ||
          event.type === 'artifact_updated'
        ) {
          this.deps.eventBus.publish(sessionId, event);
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

      let result: RunnerTurnResultMessage;
      const attemptStartMs = this.getNow().getTime();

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
            harness: provider.harnessType,
            accountId: provider.id,
            model: provider.modelId,
            tier: selection.tier,
            phase: session.phase,
            mode: session.mode,
            prompt: work.prompt,
            handoffBrief,
            externalSessionId,
            cliProfile,
            baseUrl: provider.baseUrl,
            ...(repoPat ? { githubPat: repoPat } : {}),
            env: mergedEnv,
            attachmentPaths: resolvedAttachments.unresolvedPaths,
            ...(resolvedAttachments.turnAttachments.length > 0
              ? { attachments: resolvedAttachments.turnAttachments }
              : {}),
            projectContext,
            homelabContextEnabled: session.homelabContextEnabled,
            homelabNamespaces: mergedHomelabNamespaces,
          },
          { onEvent: onRunnerEvent },
        );
      } catch (err) {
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

      if (result.status === 'cancelled' || this.cancelledSessions.has(sessionId)) {
        await this.deps.usageStore.record({
          sessionId: session.id,
          providerId: provider.id,
          modelId: provider.modelId,
          phase: session.phase,
          inputTokens: result.usage?.inputTokens ?? 0,
          outputTokens: result.usage?.outputTokens ?? 0,
          costUsd: result.usage?.estimatedCostUsd ?? 0,
          durationMs: result.durationMs,
          outcome: 'cancelled',
          createdAt: this.getNow(),
        });
        await this.deps.sessionStore.update(sessionId, { status: 'idle' });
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
          modelId: provider.modelId,
          toolEvents: collectedToolEvents,
          activity: finalized.activity,
          turnDurationMs: result.durationMs,
        });

        const nextNativeMap = { ...session.nativeSessionMap };
        if (result.externalSessionId) {
          nextNativeMap[provider.id] = result.externalSessionId;
        }

        await this.deps.sessionStore.update(session.id, {
          activeProviderId: provider.id,
          nativeSessionMap: nextNativeMap,
          consecutiveFailures: 0,
        });

        const inputTokens = result.usage?.inputTokens ?? 0;
        const outputTokens = result.usage?.outputTokens ?? 0;
        const costUsd = result.usage?.estimatedCostUsd ?? 0;

        await this.deps.usageStore.record({
          sessionId: session.id,
          providerId: provider.id,
          modelId: provider.modelId,
          phase: session.phase,
          inputTokens,
          outputTokens,
          costUsd,
          durationMs: result.durationMs,
          outcome: 'success',
          createdAt: completedAt,
        });

        this.deps.eventBus.publish(sessionId, {
          type: 'usage_recorded',
          sessionId: session.id,
          turnId: work.turnId,
          timestamp: completedAt.toISOString(),
          accountId: provider.id,
          harness: provider.harnessType,
          tier: selection.tier,
          model: provider.modelId,
          inputTokens,
          outputTokens,
          cacheReadTokens: result.usage?.cacheReadTokens,
          cacheWriteTokens: result.usage?.cacheWriteTokens,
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
          model: provider.modelId,
        });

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

      // Failed turn -> classify for automatic 503/429 failover
      const failureTime = this.getNow();
      const failureInput = {
        httpStatus: result.httpStatus,
        errorCode: result.errorCode,
        errorMessage: result.error,
      };
      const failureKind = classifyProviderFailure(failureInput);
      const recorded = await this.deps.quotaHealth.recordFailure(
        provider,
        failureInput,
        failureTime,
      );

      await this.deps.usageStore.record({
        sessionId: session.id,
        providerId: provider.id,
        modelId: provider.modelId,
        phase: session.phase,
        inputTokens: result.usage?.inputTokens ?? 0,
        outputTokens: result.usage?.outputTokens ?? 0,
        costUsd: result.usage?.estimatedCostUsd ?? 0,
        durationMs: result.durationMs,
        outcome: recorded.outcome,
        createdAt: failureTime,
      });

      if (recorded.failoverEligible && failoverAttempt < maxFailoverHops) {
        failoverAttempt += 1;
        excludeProviderIds.push(provider.id);
        lastAttemptProvider = provider;
        lastFailoverReason =
          result.error ||
          result.errorCode ||
          (failureKind === 'rate_limit' ? '429 rate limited' : '503 service unavailable');

        // Peek next candidate so failover_notice can include target details
        const refreshedProviders = await this.deps.providerStore.list();
        const peekNext = selectProvider({
          policy: currentPolicy,
          providers: refreshedProviders,
          phase: session.phase,
          routingOverride: session.routingOverride,
          excludeProviderIds,
          consecutiveFailures: session.consecutiveFailures,
          dailyUsageMap,
          now: failureTime,
        });

        this.deps.eventBus.publish(sessionId, {
          type: 'failover_notice',
          sessionId: session.id,
          turnId: work.turnId,
          timestamp: failureTime.toISOString(),
          fromAccountId: provider.id,
          toAccountId: peekNext.selected?.id ?? null,
          fromHarness: provider.harnessType,
          toHarness: peekNext.selected?.harnessType ?? null,
          reason: lastFailoverReason,
          httpStatus: result.httpStatus ?? (failureKind === 'rate_limit' ? 429 : 503),
          cooldownSeconds: recorded.cooldownSeconds,
          attempt: failoverAttempt,
        });

        // Immediately retry on next eligible provider WITHOUT pausing for the user
        continue;
      }

      // Unrecoverable error or failover hops exhausted
      await this.handleUnrecoverableFailure(
        session,
        work.turnId,
        result.error || result.errorCode || 'Turn failed',
        result.errorCode ?? null,
        result.httpStatus ?? null,
        provider.id,
        provider.harnessType,
      );
      return 'failed';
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

    return buildHandoffBriefMarkdown({
      sessionId: session.id,
      sessionTitle: session.title,
      goal: session.title,
      phase: session.phase,
      mode: session.mode,
      fromHarness,
      toHarness,
      reason,
      specExcerpt: specExcerpt || undefined,
      gitBranch: session.branchName ?? undefined,
      gitBaseBranch: baseBranch,
      recentTurns: messages.slice(-6).map((m) => ({
        role: m.role,
        content: m.content,
        timestamp: m.createdAt,
      })),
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

    const maxAttachmentBytes = 25 * 1024 * 1024;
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
    const maxFileBytes = 5 * 1024 * 1024;

    if (selection.fileIds.length > 0 && this.deps.attachmentStorage) {
      const files = await this.deps.projectStore.listFiles(project.id);
      const selectedFileSet = new Set(selection.fileIds);
      for (const file of files) {
        if (!selectedFileSet.has(file.id)) continue;
        if (file.sizeBytes > maxFileBytes) continue;
        try {
          const streamResult = await this.deps.attachmentStorage.getAttachmentStream(file.storageKey);
          if (!streamResult) continue;
          const chunks: Buffer[] = [];
          let totalBytes = 0;
          for await (const chunk of streamResult.stream) {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
            totalBytes += buf.byteLength;
            if (totalBytes > maxFileBytes) {
              chunks.length = 0;
              break;
            }
            chunks.push(buf);
          }
          if (chunks.length > 0 || file.sizeBytes === 0) {
            stagedFiles.push({
              filename: file.filename,
              mimeType: file.mimeType,
              contentBase64: Buffer.concat(chunks).toString('base64'),
            });
          }
        } catch {
          // Best-effort: skip unreadable project file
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
      trimmedInstructions.length > 0 || stagedFiles.length > 0
        ? {
            projectId: project.id,
            projectName: project.name,
            instructions: trimmedInstructions || null,
            files: stagedFiles,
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
