import { randomUUID } from 'node:crypto';
import { ShipPolicySchema } from '@agentmesh/shared';
import type {
  CiStatus,
  ShipPipelineDetails,
  ShipPipelineJob,
  ShipPolicy,
  ShipReleaseWorkflowState,
  ShipRunStatus,
  ShipWorkflowRun,
} from '@agentmesh/shared';
import type { WebPushService } from '../notifications/webpush.js';
import type { ProjectStore } from '../projects/project-store.js';
import type { RepoDto, RepoStore } from '../repos/repo-service.js';
import {
  RunnerRpcTimeoutError,
  RunnerUnavailableError,
} from '../runner/runner-hub.js';
import type { RunnerDispatcher } from '../runner/runner-hub.js';
import type { SessionEventBus } from '../sessions/event-bus.js';
import {
  RepoNotFoundError,
  SessionNotFoundError,
  computeEffectiveRequiredLabels,
} from '../sessions/session-orchestrator.js';
import type { SessionOrchestrator } from '../sessions/session-orchestrator.js';
import type { SessionDto, SessionStore } from '../sessions/session-store.js';
import {
  createGitHubClient,
  parseGitHubOwnerRepo,
} from './github-client.js';
import type {
  CheckRunSummary,
  CommitWorkflowJobsLookup,
  GitHubClient,
  GitHubReleaseResult,
  PullRequestStatus,
  ReleaseWorkflowRunSummary,
} from './github-client.js';
import { isActiveShipRunStatus } from './ship-store.js';
import type { ShipRunDto, ShipRunStore } from './ship-store.js';

export interface StartShipOptions extends Partial<ShipPolicy> {
  prTitle?: string;
  prBody?: string;
  commitMessage?: string;
  /** When true, return the newly persisted `pushing` ShipRun immediately and execute push/PR creation asynchronously. */
  asyncDispatch?: boolean;
}

export interface ShipRunnerLogger {
  info?(message: string, meta?: Record<string, unknown>): void;
  warn?(message: string, meta?: Record<string, unknown>): void;
  error?(message: string, meta?: Record<string, unknown>): void;
}

export interface ShipRunnerOptions {
  shipStore: ShipRunStore;
  sessionStore: SessionStore;
  repoStore: RepoStore;
  projectStore?: ProjectStore;
  runnerDispatcher: RunnerDispatcher;
  sessionOrchestrator: SessionOrchestrator;
  eventBus: SessionEventBus;
  webPushService?: WebPushService;
  /** Durable poll interval in milliseconds (default 15_000). */
  pollIntervalMs?: number;
  /** Grace window in ms to wait for tag-triggered release workflows to appear (default 60_000). */
  releaseWorkflowDiscoveryGraceMs?: number;
  /** Brief retry delay in ms when looking up a newly published GitHub Release (default 1_500). */
  releaseLookupRetryDelayMs?: number;
  /** Maximum automatic `update-branch` API calls per ship run when PR is `behind` (default 3). */
  maxBranchUpdateAttempts?: number;
  /** Maximum ms to stay in `merging` on retryable `checks_in_progress` deferrals before failing (default 5 * 60 * 1000). */
  maxMergeDeferralMs?: number;
  /** Grace window in ms to wait for GitHub's async `202` `update-branch` to advance `headSha` (default 60_000). */
  branchUpdatePropagationGraceMs?: number;
  /** Factory for creating GitHub API clients (injectable in unit tests). */
  githubClientFactory?: (pat: string) => GitHubClient;
  /** Clock provider (injectable in unit tests). */
  now?: () => Date;
  logger?: ShipRunnerLogger;
}

export class ShipValidationError extends Error {
  readonly statusCode = 400;
  constructor(message: string) {
    super(message);
    this.name = 'ShipValidationError';
  }
}

export class ShipRunAlreadyActiveError extends Error {
  readonly statusCode = 409;
  readonly shipRunId: string;
  constructor(sessionId: string, shipRunId: string) {
    super(`Session "${sessionId}" already has an active ship run "${shipRunId}"`);
    this.name = 'ShipRunAlreadyActiveError';
    this.shipRunId = shipRunId;
  }
}

export class ShipRunNotFoundError extends Error {
  readonly statusCode = 404;
  constructor(sessionId: string) {
    super(`No ship run found for session "${sessionId}"`);
    this.name = 'ShipRunNotFoundError';
  }
}

interface ParsedOpenPrStdout {
  prNumber?: number;
  prUrl?: string;
  branchName?: string;
}

interface ParsedCutReleaseStdout {
  releaseTag?: string;
  releaseUrl?: string | null;
  targetCommitish?: string;
}

const DEFAULT_POLL_INTERVAL_MS = 15_000;
const DEFAULT_RELEASE_DISCOVERY_GRACE_MS = 60_000;
const DEFAULT_RELEASE_LOOKUP_RETRY_DELAY_MS = 1_500;
const DEFAULT_MAX_BRANCH_UPDATE_ATTEMPTS = 3;
const DEFAULT_MAX_MERGE_DEFERRAL_MS = 5 * 60 * 1000;
const DEFAULT_BRANCH_UPDATE_PROPAGATION_GRACE_MS = 60_000;
const MAX_COMBINED_CI_LOG_BYTES = 8 * 1024;
const FAILING_CONCLUSIONS = new Set([
  'failure',
  'timed_out',
  'cancelled',
  'action_required',
  'startup_failure',
  'stale',
]);

/**
 * Parses `/ship` slash command arguments (e.g. `pr`, `merge`, `release minor`) into `StartShipOptions`.
 */
export function parseShipSlashArgs(argsText: string): StartShipOptions {
  const lower = argsText.trim().toLowerCase();
  if (!lower) {
    return {};
  }

  const opts: StartShipOptions = {};

  if (/\brelease\b/.test(lower) || /\bmerge_and_release\b/.test(lower)) {
    opts.mode = 'merge_and_release';
  } else if (/\bauto[_-]?merge\b/.test(lower) || /\bmerge\b/.test(lower)) {
    opts.mode = 'auto_merge';
  } else if (/\bpr[_-]?only\b/.test(lower) || /\bpr\b/.test(lower)) {
    opts.mode = 'pr_only';
  }

  if (/\bmajor\b/.test(lower)) {
    opts.releaseBump = 'major';
  } else if (/\bminor\b/.test(lower)) {
    opts.releaseBump = 'minor';
  } else if (/\bpatch\b/.test(lower)) {
    opts.releaseBump = 'patch';
  }

  return opts;
}

function resolveEffectiveShipPolicy(
  repo: RepoDto,
  session: SessionDto,
  overrides: StartShipOptions = {},
): ShipPolicy {
  const repoRelease = repo.releaseConfig ?? {};
  const merged: Partial<ShipPolicy> = {
    defaultBaseBranch: repo.defaultBranch || 'main',
    ...(repoRelease.bump ? { releaseBump: repoRelease.bump } : {}),
    ...(repoRelease.tagPrefix !== undefined ? { tagPrefix: repoRelease.tagPrefix } : {}),
    ...(repoRelease.createGithubRelease !== undefined
      ? { createGithubRelease: repoRelease.createGithubRelease }
      : {}),
    ...(repoRelease.releaseBranch ? { releaseBranch: repoRelease.releaseBranch } : {}),
    ...(session.shipPolicy ?? {}),
    ...(overrides.mode !== undefined ? { mode: overrides.mode } : {}),
    ...(overrides.defaultBaseBranch !== undefined
      ? { defaultBaseBranch: overrides.defaultBaseBranch }
      : {}),
    ...(overrides.requireCiPass !== undefined ? { requireCiPass: overrides.requireCiPass } : {}),
    ...(overrides.autoFixCi !== undefined ? { autoFixCi: overrides.autoFixCi } : {}),
    ...(overrides.maxCiFixAttempts !== undefined
      ? { maxCiFixAttempts: overrides.maxCiFixAttempts }
      : {}),
    ...(overrides.squashMerge !== undefined ? { squashMerge: overrides.squashMerge } : {}),
    ...(overrides.deleteBranchOnMerge !== undefined
      ? { deleteBranchOnMerge: overrides.deleteBranchOnMerge }
      : {}),
    ...(overrides.releaseBump !== undefined ? { releaseBump: overrides.releaseBump } : {}),
    ...(overrides.tagPrefix !== undefined ? { tagPrefix: overrides.tagPrefix } : {}),
    ...(overrides.createGithubRelease !== undefined
      ? { createGithubRelease: overrides.createGithubRelease }
      : {}),
    ...(overrides.draftGithubRelease !== undefined
      ? { draftGithubRelease: overrides.draftGithubRelease }
      : {}),
    ...(overrides.releaseBranch !== undefined ? { releaseBranch: overrides.releaseBranch } : {}),
  };

  return ShipPolicySchema.parse(merged);
}

function safeJsonParse<T>(text: string): T | null {
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

function truncateUtf8(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.byteLength <= maxBytes) return text;
  const suffix = '\n...[truncated]';
  const keep = Math.max(0, maxBytes - Buffer.byteLength(suffix, 'utf8'));
  return `${buf.subarray(0, keep).toString('utf8')}${suffix}`;
}

function formatCiFixPrompt(params: {
  prNumber: number;
  prUrl: string | null;
  branchName: string;
  attempt: number;
  maxAttempts: number;
  failedChecks: CheckRunSummary[];
  logsSection: string;
}): string {
  const checkLines = params.failedChecks
    .map(
      (c) =>
        `- **${c.name}** (${c.conclusion ?? c.status})${c.detailsUrl ? ` — ${c.detailsUrl}` : ''}`,
    )
    .join('\n');

  const lines = [
    `CI failed on PR #${params.prNumber}${params.prUrl ? ` (${params.prUrl})` : ''} on branch \`${params.branchName}\`.`,
    `This is automated CI fix attempt ${params.attempt}/${params.maxAttempts}.`,
    '',
    '### Failing Checks',
    checkLines || '- One or more checks failed.',
    '',
  ];

  if (params.logsSection.trim().length > 0) {
    lines.push('### Failing Job Logs (tail)', '```', params.logsSection.trim(), '```', '');
  }

  lines.push(
    '### Instructions',
    '1. Diagnose the root cause from the failing checks and logs above.',
    '2. Apply a clean, minimal fix in the worktree and run relevant tests/typecheck locally to verify.',
    '3. Leave the worktree clean or with your changes ready so the Ship Loop can commit & push the fix and re-watch CI.',
  );

  return lines.join('\n');
}

function formatConflictPrompt(params: {
  prNumber: number;
  prUrl: string | null;
  branchName: string;
  baseBranch: string;
  attempt: number;
  maxAttempts: number;
  reason: string;
}): string {
  return [
    `PR #${params.prNumber}${params.prUrl ? ` (${params.prUrl})` : ''} on branch \`${params.branchName}\` has a merge conflict against \`${params.baseBranch}\`.`,
    `Conflict detail: ${params.reason}`,
    `Automated resolution attempt ${params.attempt}/${params.maxAttempts}.`,
    '',
    '### Instructions',
    `1. The runner has already fetched the latest \`origin/${params.baseBranch}\` into this worktree's git mirror. Merge it into \`${params.branchName}\` with \`git merge origin/${params.baseBranch}\` (do not fail if \`git fetch\` prompts for credentials on a private repo).`,
    '2. Resolve all merge conflicts cleanly while preserving the PR intent.',
    '3. Run the relevant build/tests to verify the merged branch is green.',
    '4. Commit the merge resolution so the Ship Loop can push and re-watch CI.',
  ].join('\n');
}

function formatPrReadyMessage(run: ShipRunDto): string {
  const prLink = run.prUrl ? `[PR #${run.prNumber}](${run.prUrl})` : `PR #${run.prNumber}`;
  return [
    `Ship complete (PR ready): ${prLink} on branch \`${run.branchName}\` passed CI and is ready for review.`,
    'You can ask follow-up questions, request edits, or trigger `/ship merge` right here in this thread.',
  ].join('\n');
}

function formatMergedMessage(run: ShipRunDto): string {
  const prLink = run.prUrl ? `[PR #${run.prNumber}](${run.prUrl})` : `PR #${run.prNumber}`;
  return [
    `Ship complete (merged): ${prLink} from \`${run.branchName}\` has been merged.`,
    'Ask any post-merge verification, rollout, or QA questions right here in this thread.',
  ].join('\n');
}

function formatReleaseMessage(run: ShipRunDto, repo: RepoDto): string {
  const prLink = run.prUrl ? `[PR #${run.prNumber}](${run.prUrl})` : `PR #${run.prNumber}`;
  const releaseLink =
    run.releaseTag && run.releaseUrl
      ? `[${run.releaseTag}](${run.releaseUrl})`
      : run.releaseTag ?? 'new release';
  const namespacesHint =
    repo.homelabNamespaces.length > 0
      ? ` (namespaces: ${repo.homelabNamespaces.join(', ')})`
      : '';

  const headline = run.releaseUrl
    ? `Ship complete (merged & released): ${prLink} was merged, the release pipeline succeeded, and ${releaseLink} is published.`
    : `Ship complete (merged & released): ${prLink} was merged and tagged ${releaseLink} (release pipeline completed).`;

  return [
    headline,
    `Next steps: ask me to check the release workflow, watch the Helm/Flux deployment${namespacesHint}, or inspect pod logs right in this thread.`,
  ].join('\n');
}

function normalizePipelineDetails(
  existing?: ShipPipelineDetails | null,
): ShipPipelineDetails {
  return {
    prHeadSha: existing?.prHeadSha ?? null,
    prChecks: existing?.prChecks ?? [],
    releaseTargetSha: existing?.releaseTargetSha ?? null,
    releaseTaggedAt: existing?.releaseTaggedAt ?? null,
    releaseWorkflowStatus: existing?.releaseWorkflowStatus ?? 'none',
    releaseWorkflowRuns: existing?.releaseWorkflowRuns ?? [],
    releasePublished: existing?.releasePublished ?? false,
    releaseDraft: existing?.releaseDraft ?? false,
    branchUpdateAttempts: existing?.branchUpdateAttempts ?? 0,
    branchUpdatedFromSha: existing?.branchUpdatedFromSha ?? null,
    branchUpdatedAt: existing?.branchUpdatedAt ?? null,
    mergeDeferredSince: existing?.mergeDeferredSince ?? null,
    updatedAt: existing?.updatedAt ?? null,
  };
}

function serializePipelineSnapshot(details: ShipPipelineDetails | null | undefined): string {
  if (!details) return '';
  const { updatedAt: _ignored, ...rest } = normalizePipelineDetails(details);
  return JSON.stringify(rest);
}

function arePipelineDetailsEqual(
  a: ShipPipelineDetails | null | undefined,
  b: ShipPipelineDetails | null | undefined,
): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return serializePipelineSnapshot(a) === serializePipelineSnapshot(b);
}

function buildPrPipelineJobs(
  checks: CheckRunSummary[],
  jobsLookup?: CommitWorkflowJobsLookup,
): ShipPipelineJob[] {
  return checks.map((check) => {
    const matched =
      (check.jobId !== undefined ? jobsLookup?.byJobId.get(check.jobId) : undefined) ??
      jobsLookup?.byName.get(check.name);
    const id = check.jobId ?? matched?.id;
    return {
      ...(id !== undefined ? { id } : {}),
      name: check.name,
      workflowName: check.workflowName ?? matched?.workflowName ?? null,
      status: check.status,
      conclusion: check.conclusion,
      detailsUrl: check.detailsUrl ?? matched?.detailsUrl ?? null,
      startedAt: check.startedAt ?? matched?.startedAt ?? null,
      completedAt: check.completedAt ?? matched?.completedAt ?? null,
      steps: check.steps ?? matched?.steps ?? [],
    };
  });
}

function mapWorkflowRuns(runs: ReleaseWorkflowRunSummary[]): ShipWorkflowRun[] {
  return runs.map((run) => ({
    id: run.id,
    name: run.name,
    status: run.status,
    conclusion: run.conclusion,
    htmlUrl: run.htmlUrl ?? null,
    createdAt: run.createdAt ?? null,
    updatedAt: run.updatedAt ?? null,
    jobs: run.jobs ?? [],
  }));
}

function summarizeActiveJobAndStep(jobs: ShipPipelineJob[]): string | null {
  const activeJob =
    jobs.find((j) => j.status === 'in_progress') ?? jobs.find((j) => j.status !== 'completed');
  if (!activeJob) return null;
  const activeStep = activeJob.steps.find((s) => s.status === 'in_progress');
  return activeStep ? `${activeJob.name} (${activeStep.name})` : activeJob.name;
}

function summarizePrCiProgress(jobs: ShipPipelineJob[]): string {
  if (jobs.length === 0) {
    return 'Waiting for CI checks to start...';
  }
  const completed = jobs.filter((j) => j.status === 'completed').length;
  const activeHint = summarizeActiveJobAndStep(jobs);
  return activeHint
    ? `CI ${completed}/${jobs.length} · ${activeHint}`
    : `CI checks running (${completed}/${jobs.length} completed)...`;
}

function summarizeReleaseProgress(runs: ShipWorkflowRun[], releaseTag: string): string {
  const allJobs = runs.flatMap((r) => r.jobs ?? []);
  if (allJobs.length > 0) {
    const completed = allJobs.filter((j) => j.status === 'completed').length;
    const activeHint = summarizeActiveJobAndStep(allJobs);
    return activeHint
      ? `Release ${releaseTag} (${completed}/${allJobs.length} jobs) · ${activeHint}`
      : `Release ${releaseTag} (${completed}/${allJobs.length} jobs completed)...`;
  }
  const activeRun = runs.find((r) => r.status !== 'completed') ?? runs[0];
  return activeRun
    ? `Watching release workflow ${activeRun.name} for ${releaseTag}...`
    : `Watching release pipeline for ${releaseTag}...`;
}

function formatReleaseFailureReason(releaseTag: string, runs: ShipWorkflowRun[]): string {
  const failingRuns = runs.filter(
    (r) => r.conclusion !== null && FAILING_CONCLUSIONS.has(r.conclusion),
  );
  const targetRuns = failingRuns.length > 0 ? failingRuns : runs;
  const parts = targetRuns.map((run) => {
    const failingJobs = (run.jobs ?? []).filter(
      (j) => j.conclusion !== null && FAILING_CONCLUSIONS.has(j.conclusion),
    );
    const jobText =
      failingJobs.length > 0
        ? ` [${failingJobs.map((j) => `${j.name}: ${j.conclusion ?? j.status}`).join(', ')}]`
        : '';
    const urlText = run.htmlUrl ? ` (${run.htmlUrl})` : '';
    return `${run.name} (${run.conclusion ?? run.status})${jobText}${urlText}`;
  });

  return `Release pipeline failed for ${releaseTag}: ${parts.join('; ') || 'workflow failed'}`;
}

function formatFailureMessage(run: ShipRunDto, reason: string): string {
  const prRef = run.prNumber ? `PR #${run.prNumber}` : `branch \`${run.branchName}\``;
  return `Ship failed for ${prRef}: ${reason}`;
}

function sanitizeOptionalUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    new URL(url);
    return url;
  } catch {
    return null;
  }
}

/**
 * Durable Postgres-backed Ship Loop state poller (no Temporal).
 * Polls active `ship_runs` rows every `pollIntervalMs` and advances each run
 * idempotently across `pushing` -> `ci_running` -> `ci_fixing` -> `merging` -> `releasing` -> `completed`.
 */
export class ShipRunner {
  private readonly pollIntervalMs: number;
  private readonly releaseWorkflowDiscoveryGraceMs: number;
  private readonly releaseLookupRetryDelayMs: number;
  private readonly maxBranchUpdateAttempts: number;
  private readonly maxMergeDeferralMs: number;
  private readonly branchUpdatePropagationGraceMs: number;
  private readonly githubClientFactory: (pat: string) => GitHubClient;
  private readonly getNow: () => Date;
  private readonly tickingRunIds = new Set<string>();
  private readonly startingSessionIds = new Set<string>();
  private pollTimer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(private readonly deps: ShipRunnerOptions) {
    this.pollIntervalMs = deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.releaseWorkflowDiscoveryGraceMs =
      deps.releaseWorkflowDiscoveryGraceMs ?? DEFAULT_RELEASE_DISCOVERY_GRACE_MS;
    this.releaseLookupRetryDelayMs =
      deps.releaseLookupRetryDelayMs ?? DEFAULT_RELEASE_LOOKUP_RETRY_DELAY_MS;
    this.maxBranchUpdateAttempts =
      deps.maxBranchUpdateAttempts ?? DEFAULT_MAX_BRANCH_UPDATE_ATTEMPTS;
    this.maxMergeDeferralMs = deps.maxMergeDeferralMs ?? DEFAULT_MAX_MERGE_DEFERRAL_MS;
    this.branchUpdatePropagationGraceMs =
      deps.branchUpdatePropagationGraceMs ?? DEFAULT_BRANCH_UPDATE_PROPAGATION_GRACE_MS;
    this.githubClientFactory =
      deps.githubClientFactory ?? ((pat: string) => createGitHubClient({ pat }));
    this.getNow = deps.now ?? (() => new Date());
  }

  get isRunning(): boolean {
    return this.running;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.pollTimer = setInterval(() => {
      void this.tickAll();
    }, this.pollIntervalMs);
    this.pollTimer.unref?.();
    void this.tickAll();
  }

  stop(): void {
    this.running = false;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  /**
   * Convenience adapter for `SessionOrchestratorOptions.onShipRequested`.
   */
  async handleSlashShip(session: SessionDto, argsText: string): Promise<boolean> {
    const opts = parseShipSlashArgs(argsText);
    await this.startShip(session.id, opts);
    return true;
  }

  /**
   * Validates session + repo, creates a durable `ship_runs` row, commits & pushes changes,
   * opens (or reuses) the PR on the runner, and moves the run into `ci_running` (or `completed`).
   */
  async startShip(sessionId: string, opts: StartShipOptions = {}): Promise<ShipRunDto> {
    if (this.startingSessionIds.has(sessionId)) {
      const existingLatest = await this.deps.shipStore.getLatestBySession(sessionId);
      throw new ShipRunAlreadyActiveError(sessionId, existingLatest?.id ?? 'starting');
    }

    this.startingSessionIds.add(sessionId);
    try {
      const session = await this.deps.sessionStore.getById(sessionId);
      if (!session) {
        throw new SessionNotFoundError(sessionId);
      }

      if (!session.repoId) {
        throw new ShipValidationError('Cannot ship a session without an associated repository');
      }

      const repo = await this.deps.repoStore.getById(session.repoId);
      if (!repo) {
        throw new RepoNotFoundError(session.repoId);
      }

      const existingLatest = await this.deps.shipStore.getLatestBySession(sessionId);
      if (existingLatest && isActiveShipRunStatus(existingLatest.status)) {
        throw new ShipRunAlreadyActiveError(sessionId, existingLatest.id);
      }

      const branchName = session.branchName?.trim();
      if (!branchName) {
        throw new ShipValidationError(`Session "${sessionId}" has no active git branch to ship`);
      }

      const allRuns = await this.deps.shipStore.listBySession(sessionId);
      const mergedOnSameBranch = allRuns.find(
        (r) => r.mergedAt !== null && r.branchName === branchName,
      );
      if (mergedOnSameBranch) {
        const baseRef = repo.defaultBranch || 'main';
        throw new ShipValidationError(
          `Branch "${branchName}" was already merged${mergedOnSameBranch.prNumber ? ` in PR #${mergedOnSameBranch.prNumber}` : ''}. Start a follow-up patch branch from ${baseRef} before shipping again.`,
        );
      }

      // Validate GitHub clone URL & repo PAT up front before creating a ship run
      try {
        parseGitHubOwnerRepo(repo.cloneUrl);
      } catch (err) {
        throw new ShipValidationError(
          err instanceof Error ? err.message : 'Repository clone URL is not a valid GitHub URL',
        );
      }

      const pat = await this.deps.repoStore.getDecryptedGithubPat(repo.id);
      if (!pat) {
        throw new ShipValidationError(
          `Repository "${repo.slug}" does not have a GitHub PAT configured`,
        );
      }

      const effectivePolicy = resolveEffectiveShipPolicy(repo, session, opts);

      // Persist effective policy onto session so crash recovery after server restart preserves mode & bump
      await this.deps.sessionStore.update(session.id, {
        phase: 'ship',
        status: 'shipping',
        shipPolicy: effectivePolicy,
      });

      const shipRunId = randomUUID();
      this.tickingRunIds.add(shipRunId);
      let handedOffAsync = false;
      try {
        const created = await this.deps.shipStore.create({
          id: shipRunId,
          sessionId: session.id,
          branchName,
          ciStatus: 'unknown',
          ciFixAttempts: 0,
          status: 'pushing',
        });

        this.emitShipUpdated(created, 'Committing, pushing branch, and opening pull request...');

        const worktreePath = session.worktreePath?.trim() || `/workspaces/sessions/${session.id}`;
        if (opts.asyncDispatch) {
          handedOffAsync = true;
          void this.executePushAndOpenPr(
            created,
            session,
            repo,
            effectivePolicy,
            worktreePath,
            opts,
          )
            .catch(async (err) => {
              const message = err instanceof Error ? err.message : String(err);
              this.deps.logger?.error?.('Async ship push/PR execution failed', {
                shipRunId: created.id,
                sessionId: session.id,
                error: message,
              });
              try {
                const latest = (await this.deps.shipStore.getById(created.id)) ?? created;
                if (isActiveShipRunStatus(latest.status)) {
                  await this.failRun(latest, session, message);
                }
              } catch {
                // Best-effort failure transition
              }
            })
            .finally(() => {
              this.tickingRunIds.delete(shipRunId);
            });
          return created;
        }

        return await this.executePushAndOpenPr(
          created,
          session,
          repo,
          effectivePolicy,
          worktreePath,
          opts,
        );
      } finally {
        if (!handedOffAsync) {
          this.tickingRunIds.delete(shipRunId);
        }
      }
    } finally {
      this.startingSessionIds.delete(sessionId);
    }
  }

  /**
   * Polls all active `ship_runs` rows once. Errors are isolated per run.
   */
  async tickAll(): Promise<ShipRunDto[]> {
    const active = await this.deps.shipStore.listActive();
    const results: ShipRunDto[] = [];
    for (const run of active) {
      try {
        results.push(await this.tickRun(run));
      } catch (err) {
        this.deps.logger?.error?.('Unhandled error ticking ship run', {
          shipRunId: run.id,
          sessionId: run.sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return results;
  }

  /**
   * Idempotently advances one ship run by a single durable state transition.
   */
  async tickRun(shipRun: ShipRunDto): Promise<ShipRunDto> {
    if (this.tickingRunIds.has(shipRun.id)) {
      return shipRun;
    }

    this.tickingRunIds.add(shipRun.id);
    try {
      const current = await this.deps.shipStore.getById(shipRun.id);
      if (!current || !isActiveShipRunStatus(current.status)) {
        return current ?? shipRun;
      }

      const session = await this.deps.sessionStore.getById(current.sessionId);
      if (!session) {
        return this.failRun(current, null, `Session "${current.sessionId}" no longer exists`);
      }

      if (!session.repoId) {
        return this.failRun(current, session, 'Session has no associated repository');
      }

      const repo = await this.deps.repoStore.getById(session.repoId);
      if (!repo) {
        return this.failRun(current, session, `Repository "${session.repoId}" no longer exists`);
      }

      const policy = resolveEffectiveShipPolicy(repo, session);
      const worktreePath = session.worktreePath?.trim() || `/workspaces/sessions/${session.id}`;

      switch (current.status) {
        case 'pending':
        case 'pushing':
          return await this.executePushAndOpenPr(current, session, repo, policy, worktreePath);

        case 'pr_open':
          return await this.handlePrOpenState(current, session, policy);

        case 'ci_running':
          return await this.handleCiRunningState(current, session, repo, policy);

        case 'ci_fixing':
          return await this.handleCiFixingState(current, session, repo, policy, worktreePath);

        case 'merging':
          return await this.handleMergingState(current, session, repo, policy);

        case 'releasing':
          return await this.handleReleasingState(current, session, repo, policy, worktreePath);

        default:
          return current;
      }
    } finally {
      this.tickingRunIds.delete(shipRun.id);
    }
  }

  /**
   * Cancels the latest active ship run for a session and emits `ship_updated`.
   */
  async cancelShip(sessionId: string): Promise<ShipRunDto> {
    const latest = await this.deps.shipStore.getLatestBySession(sessionId);
    if (!latest) {
      throw new ShipRunNotFoundError(sessionId);
    }

    if (!isActiveShipRunStatus(latest.status)) {
      return latest;
    }

    if (latest.status === 'ci_fixing') {
      await this.deps.sessionOrchestrator
        .cancelActiveTurn(sessionId, 'Ship run cancelled by user')
        .catch(() => undefined);
    }

    const cancelled =
      (await this.deps.shipStore.update(latest.id, {
        status: 'cancelled',
        lastError: 'Cancelled by user',
      })) ?? latest;

    const session = await this.deps.sessionStore.getById(sessionId);
    if (session && (session.status === 'shipping' || session.status === 'running')) {
      await this.deps.sessionStore.update(sessionId, { status: 'idle' });
    }

    this.emitShipUpdated(cancelled, 'Ship run cancelled.');
    return cancelled;
  }

  /**
   * Resumes a failed or cancelled ship run from the furthest completed stage,
   * resetting `ciFixAttempts` to 0 so the user can continue after exhausting retries.
   */
  async retryShip(
    sessionId: string,
    opts: { asyncDispatch?: boolean } = {},
  ): Promise<ShipRunDto> {
    const latest = await this.deps.shipStore.getLatestBySession(sessionId);
    if (!latest) {
      throw new ShipRunNotFoundError(sessionId);
    }

    if (isActiveShipRunStatus(latest.status)) {
      throw new ShipRunAlreadyActiveError(sessionId, latest.id);
    }

    if (latest.status === 'completed') {
      throw new ShipValidationError('Cannot retry a ship run that is already completed');
    }

    const session = await this.deps.sessionStore.getById(sessionId);
    if (!session) {
      throw new SessionNotFoundError(sessionId);
    }
    if (!session.repoId) {
      throw new ShipValidationError('Cannot retry ship without an associated repository');
    }
    const repo = await this.deps.repoStore.getById(session.repoId);
    if (!repo) {
      throw new RepoNotFoundError(session.repoId);
    }

    const policy = resolveEffectiveShipPolicy(repo, session);

    let resumeStatus: ShipRunStatus;
    let resumeCiStatus: CiStatus = latest.ciStatus;
    if (latest.releaseTag || latest.mergedAt !== null) {
      resumeStatus = policy.mode === 'merge_and_release' ? 'releasing' : 'completed';
    } else if (latest.prNumber) {
      resumeStatus = policy.requireCiPass ? 'ci_running' : 'merging';
      resumeCiStatus = policy.requireCiPass ? 'pending' : latest.ciStatus;
    } else {
      resumeStatus = 'pushing';
      resumeCiStatus = 'unknown';
    }

    if (resumeStatus === 'completed') {
      const completed =
        (await this.deps.shipStore.update(latest.id, {
          status: 'completed',
          lastError: null,
        })) ?? latest;
      this.emitShipUpdated(completed, 'Ship run completed.');
      return completed;
    }

    await this.deps.sessionStore.update(session.id, {
      phase: 'ship',
      status: 'shipping',
    });

    const resetDetails: ShipPipelineDetails | null = latest.pipelineDetails
      ? {
          ...normalizePipelineDetails(latest.pipelineDetails),
          branchUpdateAttempts: 0,
          branchUpdatedFromSha: null,
          branchUpdatedAt: null,
          mergeDeferredSince: null,
          updatedAt: this.getNow().toISOString(),
        }
      : null;

    const resumed =
      (await this.deps.shipStore.update(latest.id, {
        status: resumeStatus,
        ciStatus: resumeCiStatus,
        ciFixAttempts: 0,
        ...(resetDetails !== null ? { pipelineDetails: resetDetails } : {}),
        lastError: null,
      })) ?? latest;

    this.emitShipUpdated(resumed, 'Continuing ship run...');

    if (opts.asyncDispatch) {
      void this.tickRun(resumed).catch((err) => {
        this.deps.logger?.error?.('Async ship retry tick failed', {
          shipRunId: resumed.id,
          sessionId: session.id,
          error: err instanceof Error ? err.message : String(err),
        });
      });
      return resumed;
    }

    return this.tickRun(resumed);
  }

  private async resolveProjectRunnerOptions(session: SessionDto): Promise<{
    requiredLabels?: string[];
    useWorktrees: boolean;
  }> {
    const project =
      session.projectId && this.deps.projectStore
        ? await this.deps.projectStore.getById(session.projectId)
        : null;
    const effectiveLabels = computeEffectiveRequiredLabels(project, session);
    return {
      ...(effectiveLabels.length > 0 ? { requiredLabels: effectiveLabels } : {}),
      useWorktrees: project?.useWorktrees ?? true,
    };
  }

  private async executePushAndOpenPr(
    run: ShipRunDto,
    session: SessionDto,
    repo: RepoDto,
    policy: ShipPolicy,
    worktreePath: string,
    opts: StartShipOptions = {},
  ): Promise<ShipRunDto> {
    const baseBranch = policy.defaultBaseBranch || repo.defaultBranch || 'main';
    const prTitle = opts.prTitle?.trim() || session.title || `Ship ${run.branchName}`;
    const commitMsg = opts.commitMessage?.trim() || prTitle;
    const pat = await this.deps.repoStore.getDecryptedGithubPat(repo.id);
    const runnerOpts = await this.resolveProjectRunnerOptions(session);

    try {
      // 1. Commit & push branch on runner
      const pushRes = await this.deps.runnerDispatcher.requestShipAction({
        shipRunId: run.id,
        sessionId: session.id,
        worktreePath,
        repoRemoteUrl: repo.cloneUrl,
        branchName: run.branchName,
        baseBranch,
        action: 'push',
        policy,
        ...(pat ? { githubPat: pat } : {}),
        ...runnerOpts,
        prTitle: commitMsg,
      });

      if (pushRes.exitCode !== 0) {
        const ended = await this.getTerminalRunIfEnded(run.id);
        if (ended) return ended;
        const errText =
          pushRes.error || pushRes.stderr.trim() || `git push exited with code ${pushRes.exitCode}`;
        return this.failRun(run, session, `Failed to commit & push branch: ${errText}`);
      }

      const endedAfterPush = await this.getTerminalRunIfEnded(run.id);
      if (endedAfterPush) return endedAfterPush;

      // 2. Open PR (or reuse existing open PR) on runner
      const prRes = await this.deps.runnerDispatcher.requestShipAction({
        shipRunId: run.id,
        sessionId: session.id,
        worktreePath,
        repoRemoteUrl: repo.cloneUrl,
        branchName: run.branchName,
        baseBranch,
        action: 'create_pr',
        policy,
        ...(pat ? { githubPat: pat } : {}),
        ...runnerOpts,
        prTitle,
        ...(opts.prBody ? { prBody: opts.prBody } : {}),
      });

      if (prRes.exitCode !== 0) {
        const ended = await this.getTerminalRunIfEnded(run.id);
        if (ended) return ended;
        const errText =
          prRes.error || prRes.stderr.trim() || `open_pr exited with code ${prRes.exitCode}`;
        return this.failRun(run, session, `Failed to open pull request: ${errText}`);
      }

      const endedAfterPr = await this.getTerminalRunIfEnded(run.id);
      if (endedAfterPr) return endedAfterPr;

      const parsed = safeJsonParse<ParsedOpenPrStdout>(prRes.stdout);
      const prNumber = parsed?.prNumber ?? null;
      const prUrl = sanitizeOptionalUrl(parsed?.prUrl);
      const branchName = parsed?.branchName || run.branchName;

      if (!prNumber || !prUrl) {
        return this.failRun(
          run,
          session,
          `open_pr succeeded but returned invalid PR metadata: ${prRes.stdout.slice(0, 200)}`,
        );
      }

      if (policy.mode === 'pr_only' && !policy.requireCiPass) {
        const completed =
          (await this.deps.shipStore.update(run.id, {
            prNumber,
            prUrl,
            branchName,
            ciStatus: 'unknown',
            status: 'completed',
            lastError: null,
          })) ?? run;

        await this.deps.sessionStore.update(session.id, { status: 'idle', phase: 'qa' });
        this.emitShipUpdated(completed, `PR #${prNumber} opened and ready for review.`);
        await this.postChatSummary(session.id, formatPrReadyMessage(completed));
        await this.notifyPush(session, {
          title: `PR #${prNumber} ready: ${session.title}`,
          body: `Opened ${prUrl}`,
        });
        return completed;
      }

      const nextStatus: ShipRunStatus = policy.requireCiPass ? 'ci_running' : 'merging';
      const nextCiStatus: CiStatus = policy.requireCiPass ? 'pending' : 'unknown';

      const updated =
        (await this.deps.shipStore.update(run.id, {
          prNumber,
          prUrl,
          branchName,
          ciStatus: nextCiStatus,
          status: nextStatus,
          lastError: null,
        })) ?? run;

      this.emitShipUpdated(
        updated,
        nextStatus === 'ci_running'
          ? `PR #${prNumber} opened; watching CI checks.`
          : `PR #${prNumber} opened; ready to merge.`,
      );
      return updated;
    } catch (err) {
      const ended = await this.getTerminalRunIfEnded(run.id);
      if (ended) return ended;
      const errMsg = err instanceof Error ? err.message : String(err);
      await this.failRun(run, session, errMsg);
      if (err instanceof RunnerUnavailableError || err instanceof RunnerRpcTimeoutError) {
        throw err;
      }
      const failed = await this.deps.shipStore.getById(run.id);
      return failed ?? run;
    }
  }

  private async getTerminalRunIfEnded(runId: string): Promise<ShipRunDto | null> {
    const latest = await this.deps.shipStore.getById(runId);
    if (latest && !isActiveShipRunStatus(latest.status)) {
      return latest;
    }
    return null;
  }

  private async handlePrOpenState(
    run: ShipRunDto,
    session: SessionDto,
    policy: ShipPolicy,
  ): Promise<ShipRunDto> {
    if (policy.mode === 'pr_only' && !policy.requireCiPass) {
      const completed =
        (await this.deps.shipStore.update(run.id, { status: 'completed', lastError: null })) ?? run;
      await this.deps.sessionStore.update(session.id, { status: 'idle', phase: 'qa' });
      this.emitShipUpdated(completed, `PR #${run.prNumber} ready for review.`);
      await this.postChatSummary(session.id, formatPrReadyMessage(completed));
      await this.notifyPush(session, {
        title: `PR #${run.prNumber} ready: ${session.title}`,
        body: completed.prUrl ?? `PR #${run.prNumber} is ready for review.`,
      });
      return completed;
    }

    const nextStatus: ShipRunStatus = policy.requireCiPass ? 'ci_running' : 'merging';
    const updated =
      (await this.deps.shipStore.update(run.id, {
        status: nextStatus,
        ciStatus: policy.requireCiPass ? 'pending' : run.ciStatus,
      })) ?? run;
    this.emitShipUpdated(updated);
    return updated;
  }

  private async handleCiRunningState(
    run: ShipRunDto,
    session: SessionDto,
    repo: RepoDto,
    policy: ShipPolicy,
  ): Promise<ShipRunDto> {
    if (!run.prNumber) {
      return this.failRun(run, session, 'Missing PR number while watching CI');
    }

    const github = await this.getGitHubClient(repo);
    const { owner, repo: repoName } = parseGitHubOwnerRepo(repo.cloneUrl);

    const pr = await github.getPullRequestStatus(owner, repoName, run.prNumber);
    if (pr.merged) {
      return this.handleAlreadyMerged(run, session, repo, policy);
    }
    if (pr.state === 'closed') {
      return this.failRun(run, session, `PR #${run.prNumber} was closed without being merged`);
    }

    // GitHub refuses to run PR CI checks while a branch has merge conflicts;
    // detect dirty/conflicting PRs before waiting forever on empty check_runs.
    if (pr.mergeable === false || pr.mergeableState === 'dirty') {
      return this.dispatchConflictResolution(
        run,
        session,
        repo,
        policy,
        `Pull Request has merge conflicts (mergeable_state=${pr.mergeableState})`,
      );
    }

    const details = normalizePipelineDetails(run.pipelineDetails);
    let propagationElapsed = false;
    if (details.branchUpdatedFromSha) {
      const updatedAtMs = details.branchUpdatedAt ? Date.parse(details.branchUpdatedAt) : NaN;
      const elapsedMs = Number.isFinite(updatedAtMs)
        ? Math.max(0, this.getNow().getTime() - updatedAtMs)
        : 0;
      propagationElapsed = elapsedMs >= this.branchUpdatePropagationGraceMs;

      // GitHub's update-branch returns 202 asynchronously; wait for headSha to advance
      // so we don't read stale green checks from the pre-update commit.
      if (pr.headSha && pr.headSha === details.branchUpdatedFromSha && !propagationElapsed) {
        if (run.ciStatus !== 'pending') {
          const waiting =
            (await this.deps.shipStore.update(run.id, {
              ciStatus: 'pending',
            })) ?? run;
          this.emitShipUpdated(waiting, `Waiting for updated branch commit on PR #${run.prNumber}...`);
          return waiting;
        }
        return run;
      }
    }

    const rollupRes = await github.getCheckRunsRollup(owner, repoName, pr.headSha);

    let jobsLookup: CommitWorkflowJobsLookup | undefined;
    if (typeof github.getCommitWorkflowJobs === 'function' && pr.headSha) {
      try {
        jobsLookup = await github.getCommitWorkflowJobs(owner, repoName, pr.headSha);
      } catch {
        // Best-effort enrichment; missing actions:read permissions must never break Ship
      }
    }

    const prChecks = buildPrPipelineJobs(rollupRes.checks, jobsLookup);
    const shouldClearBranchUpdate =
      Boolean(details.branchUpdatedFromSha) &&
      (pr.headSha !== details.branchUpdatedFromSha || propagationElapsed);

    const nextPipelineDetails: ShipPipelineDetails = {
      ...details,
      ...(shouldClearBranchUpdate
        ? { branchUpdatedFromSha: null, branchUpdatedAt: null }
        : {}),
      prHeadSha: pr.headSha || null,
      prChecks,
      updatedAt: this.getNow().toISOString(),
    };
    const detailsChanged = !arePipelineDetailsEqual(run.pipelineDetails, nextPipelineDetails);

    if (rollupRes.rollup === 'pending') {
      if (run.ciStatus !== 'pending' || detailsChanged) {
        const updated =
          (await this.deps.shipStore.update(run.id, {
            ciStatus: 'pending',
            pipelineDetails: nextPipelineDetails,
          })) ?? run;
        this.emitShipUpdated(updated, summarizePrCiProgress(prChecks));
        return updated;
      }
      return run;
    }

    if (rollupRes.rollup === 'success') {
      if (policy.mode === 'pr_only') {
        const completed =
          (await this.deps.shipStore.update(run.id, {
            ciStatus: 'passing',
            pipelineDetails: nextPipelineDetails,
            status: 'completed',
            lastError: null,
          })) ?? run;
        await this.deps.sessionStore.update(session.id, { status: 'idle', phase: 'qa' });
        this.emitShipUpdated(completed, `CI passed on PR #${run.prNumber}; ready for review.`);
        await this.postChatSummary(session.id, formatPrReadyMessage(completed));
        await this.notifyPush(session, {
          title: `PR #${run.prNumber} ready: ${session.title}`,
          body: `All CI checks passed on ${completed.prUrl ?? run.branchName}.`,
        });
        return completed;
      }

      const merging =
        (await this.deps.shipStore.update(run.id, {
          ciStatus: 'passing',
          pipelineDetails: nextPipelineDetails,
          status: 'merging',
          lastError: null,
        })) ?? run;
      this.emitShipUpdated(merging, `CI passed on PR #${run.prNumber}; merging pull request.`);
      return merging;
    }

    // CI failed -> trigger automated ci_fix turn if retries remain
    const failedChecks = rollupRes.checks.filter(
      (c) => c.conclusion !== null && FAILING_CONCLUSIONS.has(c.conclusion),
    );
    const failedNames = failedChecks.map((c) => c.name).join(', ') || 'CI check';

    if (!policy.autoFixCi || run.ciFixAttempts >= policy.maxCiFixAttempts) {
      const reason = !policy.autoFixCi
        ? `CI failed (${failedNames}) and autoFixCi is disabled`
        : `CI failed (${failedNames}) after exhausting ${policy.maxCiFixAttempts} automated fix attempt(s)`;
      return this.failRun(run, session, reason, 'failing', nextPipelineDetails);
    }

    // Fetch bounded failing job logs (~8 KB max across failing jobs)
    const logsParts: string[] = [];
    let collectedBytes = 0;
    for (const check of failedChecks.slice(0, 3)) {
      if (!check.jobId || collectedBytes >= MAX_COMBINED_CI_LOG_BYTES) {
        continue;
      }
      try {
        const remaining = MAX_COMBINED_CI_LOG_BYTES - collectedBytes;
        const logText = await github.getFailedJobLogs(owner, repoName, check.jobId, remaining);
        const section = `=== ${check.name} (job ${check.jobId}) ===\n${logText}`;
        logsParts.push(section);
        collectedBytes += Buffer.byteLength(section, 'utf8');
      } catch {
        // Best-effort log retrieval; continue even if job logs are unavailable
      }
    }

    const nextAttempts = run.ciFixAttempts + 1;
    const fixing =
      (await this.deps.shipStore.update(run.id, {
        status: 'ci_fixing',
        ciStatus: 'failing',
        ciFixAttempts: nextAttempts,
        pipelineDetails: nextPipelineDetails,
        lastError: `CI failed (${failedNames}); running fix attempt ${nextAttempts}/${policy.maxCiFixAttempts}`,
      })) ?? run;

    this.emitShipUpdated(
      fixing,
      `CI failed (${failedNames}); dispatching fix attempt ${nextAttempts}/${policy.maxCiFixAttempts}.`,
    );

    // Always switch to autopilot so read-only Plan sessions can actually edit and fix CI.
    await this.deps.sessionStore.update(session.id, {
      mode: 'autopilot',
      phase: 'ci_fix',
    });

    const prompt = formatCiFixPrompt({
      prNumber: run.prNumber,
      prUrl: run.prUrl,
      branchName: run.branchName,
      attempt: nextAttempts,
      maxAttempts: policy.maxCiFixAttempts,
      failedChecks,
      logsSection: truncateUtf8(logsParts.join('\n\n'), MAX_COMBINED_CI_LOG_BYTES),
    });

    await this.deps.sessionOrchestrator.sendMessage(session.id, { content: prompt });
    return fixing;
  }

  private async handleCiFixingState(
    run: ShipRunDto,
    session: SessionDto,
    repo: RepoDto,
    policy: ShipPolicy,
    worktreePath: string,
  ): Promise<ShipRunDto> {
    // Wait until the dispatched ci_fix/conflict turn finishes running
    if (session.status === 'running' || session.status === 'queued') {
      return run;
    }

    // If the agent turn itself failed with an unrecoverable error:
    if (session.status === 'error') {
      if (run.ciFixAttempts >= policy.maxCiFixAttempts) {
        return this.failRun(
          run,
          session,
          `Automated fix attempt ${run.ciFixAttempts}/${policy.maxCiFixAttempts} failed`,
          run.ciStatus,
        );
      }
      // Return to ci_running so next tick can re-check CI
      await this.deps.sessionStore.update(session.id, { phase: 'ship', status: 'shipping' });
      const resumed =
        (await this.deps.shipStore.update(run.id, {
          status: 'ci_running',
          ciStatus: 'failing',
        })) ?? run;
      this.emitShipUpdated(resumed, 'Fix turn failed; re-checking CI for next attempt.');
      return resumed;
    }

    const baseBranch = policy.defaultBaseBranch || repo.defaultBranch || 'main';
    const pat = await this.deps.repoStore.getDecryptedGithubPat(repo.id);
    const runnerOpts = await this.resolveProjectRunnerOptions(session);
    const pushRes = await this.deps.runnerDispatcher.requestShipAction({
      shipRunId: run.id,
      sessionId: session.id,
      worktreePath,
      repoRemoteUrl: repo.cloneUrl,
      branchName: run.branchName,
      baseBranch,
      action: 'push',
      policy,
      ...(pat ? { githubPat: pat } : {}),
      ...runnerOpts,
      prTitle: `fix: automated ship fix attempt ${run.ciFixAttempts}`,
    });

    if (pushRes.exitCode !== 0) {
      const errText =
        pushRes.error || pushRes.stderr.trim() || `git push exited with code ${pushRes.exitCode}`;
      return this.failRun(run, session, `Failed to push CI fix: ${errText}`, 'failing');
    }

    await this.deps.sessionStore.update(session.id, {
      phase: 'ship',
      status: 'shipping',
    });

    const watching =
      (await this.deps.shipStore.update(run.id, {
        status: 'ci_running',
        ciStatus: 'pending',
        lastError: null,
      })) ?? run;

    this.emitShipUpdated(
      watching,
      `Pushed fix attempt ${run.ciFixAttempts}; watching CI checks.`,
    );
    return watching;
  }

  private async handleMergingState(
    run: ShipRunDto,
    session: SessionDto,
    repo: RepoDto,
    policy: ShipPolicy,
  ): Promise<ShipRunDto> {
    if (!run.prNumber) {
      return this.failRun(run, session, 'Missing PR number during merge');
    }

    const github = await this.getGitHubClient(repo);
    const { owner, repo: repoName } = parseGitHubOwnerRepo(repo.cloneUrl);
    const pr = await github.getPullRequestStatus(owner, repoName, run.prNumber);

    if (pr.merged) {
      return this.handleAlreadyMerged(run, session, repo, policy);
    }
    if (pr.state === 'closed') {
      return this.failRun(run, session, `PR #${run.prNumber} was closed before merge`);
    }

    if (pr.mergeable === false || pr.mergeableState === 'dirty') {
      return this.dispatchConflictResolution(
        run,
        session,
        repo,
        policy,
        `Pull Request has merge conflicts (mergeable_state=${pr.mergeableState})`,
      );
    }

    if (pr.mergeableState === 'behind') {
      return this.handleBranchBehind(run, session, repo, policy, github, owner, repoName, pr);
    }

    const mergeRes = await github.mergePullRequest(owner, repoName, run.prNumber, pr.headSha, {
      mergeMethod: policy.squashMerge ? 'squash' : 'merge',
    });

    if (mergeRes.outcome === 'branch_behind') {
      return this.handleBranchBehind(
        run,
        session,
        repo,
        policy,
        github,
        owner,
        repoName,
        pr,
        mergeRes.message,
      );
    }

    if (mergeRes.outcome === 'checks_in_progress') {
      const now = this.getNow();
      const nowIso = now.toISOString();
      const details = normalizePipelineDetails(run.pipelineDetails);
      const deferredSince = details.mergeDeferredSince ?? nowIso;
      const deferredSinceMs = Date.parse(deferredSince);
      const elapsedMs = Number.isFinite(deferredSinceMs)
        ? Math.max(0, now.getTime() - deferredSinceMs)
        : 0;

      if (elapsedMs >= this.maxMergeDeferralMs) {
        const clearedDetails: ShipPipelineDetails = {
          ...details,
          mergeDeferredSince: null,
          updatedAt: nowIso,
        };
        return this.failRun(
          run,
          session,
          `PR #${run.prNumber} could not be merged after ${Math.round(this.maxMergeDeferralMs / 60_000)}m (mergeable_state=${pr.mergeableState}): ${mergeRes.message}`,
          undefined,
          clearedDetails,
        );
      }

      if (!details.mergeDeferredSince) {
        const nextDetails: ShipPipelineDetails = {
          ...details,
          mergeDeferredSince: deferredSince,
          updatedAt: nowIso,
        };
        const deferred =
          (await this.deps.shipStore.update(run.id, {
            pipelineDetails: nextDetails,
          })) ?? run;
        this.deps.logger?.info?.('Merge deferred because checks are still in progress', {
          shipRunId: run.id,
          prNumber: run.prNumber,
          mergeableState: pr.mergeableState,
          message: mergeRes.message,
        });
        return deferred;
      }

      // Retryable HTTP 405 ("checks in progress"): stay in 'merging' and retry on next tick
      this.deps.logger?.info?.('Merge deferred because checks are still in progress', {
        shipRunId: run.id,
        prNumber: run.prNumber,
        mergeableState: pr.mergeableState,
        message: mergeRes.message,
      });
      return run;
    }

    if (mergeRes.outcome === 'merge_conflict') {
      return this.dispatchConflictResolution(run, session, repo, policy, mergeRes.message);
    }

    if (mergeRes.outcome === 'failed') {
      return this.failRun(
        run,
        session,
        `Failed to merge PR #${run.prNumber} (HTTP ${mergeRes.status}): ${mergeRes.message}`,
      );
    }

    // Merged! Best-effort branch cleanup
    if (policy.deleteBranchOnMerge) {
      await github.deleteBranch(owner, repoName, run.branchName).catch(() => undefined);
    }

    return this.handleAlreadyMerged(run, session, repo, policy);
  }

  private async handleBranchBehind(
    run: ShipRunDto,
    session: SessionDto,
    repo: RepoDto,
    policy: ShipPolicy,
    github: GitHubClient,
    owner: string,
    repoName: string,
    pr: PullRequestStatus,
    reason?: string,
  ): Promise<ShipRunDto> {
    const details = normalizePipelineDetails(run.pipelineDetails);
    const attempts = details.branchUpdateAttempts ?? 0;

    if (attempts >= this.maxBranchUpdateAttempts) {
      return this.failRun(
        run,
        session,
        `PR #${run.prNumber} is still out of date with base branch after ${this.maxBranchUpdateAttempts} automatic branch update attempt(s)${reason ? `: ${reason}` : ''}`,
      );
    }

    const updateRes = await github.updatePullRequestBranch(
      owner,
      repoName,
      run.prNumber!,
      pr.headSha || undefined,
    );

    if (updateRes.outcome === 'updated') {
      const nowIso = this.getNow().toISOString();
      const nextAttempts = attempts + 1;
      const nextDetails: ShipPipelineDetails = {
        ...details,
        branchUpdateAttempts: nextAttempts,
        branchUpdatedFromSha: pr.headSha || null,
        branchUpdatedAt: nowIso,
        mergeDeferredSince: null,
        updatedAt: nowIso,
      };
      const watching =
        (await this.deps.shipStore.update(run.id, {
          status: 'ci_running',
          ciStatus: 'pending',
          pipelineDetails: nextDetails,
          lastError: null,
        })) ?? run;
      this.emitShipUpdated(
        watching,
        `Updated PR #${run.prNumber} branch with ${pr.baseRef || policy.defaultBaseBranch} (attempt ${nextAttempts}/${this.maxBranchUpdateAttempts}); watching CI.`,
      );
      return watching;
    }

    const fallbackReason =
      updateRes.outcome === 'merge_conflict'
        ? `Branch is behind ${pr.baseRef || policy.defaultBaseBranch} and GitHub update-branch reported a merge conflict: ${updateRes.message}`
        : `Branch is behind ${pr.baseRef || policy.defaultBaseBranch} and GitHub update-branch failed (HTTP ${updateRes.status}): ${updateRes.message}`;

    return this.dispatchConflictResolution(run, session, repo, policy, fallbackReason);
  }

  private async dispatchConflictResolution(
    run: ShipRunDto,
    session: SessionDto,
    repo: RepoDto,
    policy: ShipPolicy,
    reason: string,
  ): Promise<ShipRunDto> {
    if (!run.prNumber) {
      return this.failRun(run, session, `Missing PR number while resolving conflict: ${reason}`);
    }

    if (!policy.autoFixCi) {
      return this.failRun(
        run,
        session,
        `Merge conflict on PR #${run.prNumber} and autoFixCi is disabled: ${reason}`,
      );
    }

    if (run.ciFixAttempts >= policy.maxCiFixAttempts) {
      return this.failRun(
        run,
        session,
        `Merge conflict on PR #${run.prNumber} could not be resolved after ${policy.maxCiFixAttempts} attempt(s): ${reason}`,
      );
    }

    const nextAttempts = run.ciFixAttempts + 1;
    const clearedDetails: ShipPipelineDetails | undefined = run.pipelineDetails?.mergeDeferredSince
      ? {
          ...normalizePipelineDetails(run.pipelineDetails),
          mergeDeferredSince: null,
          updatedAt: this.getNow().toISOString(),
        }
      : undefined;

    const fixing =
      (await this.deps.shipStore.update(run.id, {
        status: 'ci_fixing',
        ciFixAttempts: nextAttempts,
        ...(clearedDetails ? { pipelineDetails: clearedDetails } : {}),
        lastError: `Merge conflict detected (${reason}); dispatching conflict resolution`,
      })) ?? run;

    this.emitShipUpdated(
      fixing,
      `Merge conflict on PR #${run.prNumber}; dispatching conflict resolution attempt ${nextAttempts}/${policy.maxCiFixAttempts}.`,
    );

    await this.deps.sessionStore.update(session.id, {
      mode: 'autopilot',
      phase: 'ci_fix',
      consecutiveFailures: nextAttempts === 1 ? 0 : nextAttempts,
    });

    const baseBranch = policy.defaultBaseBranch || repo.defaultBranch || 'main';
    const conflictPrompt = formatConflictPrompt({
      prNumber: run.prNumber,
      prUrl: run.prUrl,
      branchName: run.branchName,
      baseBranch,
      attempt: nextAttempts,
      maxAttempts: policy.maxCiFixAttempts,
      reason,
    });

    await this.deps.sessionOrchestrator.sendMessage(session.id, { content: conflictPrompt });
    return fixing;
  }

  private async handleAlreadyMerged(
    run: ShipRunDto,
    session: SessionDto,
    repo: RepoDto,
    policy: ShipPolicy,
  ): Promise<ShipRunDto> {
    const mergedAt = run.mergedAt ?? this.getNow().toISOString();
    const clearedDetails: ShipPipelineDetails | undefined = run.pipelineDetails?.mergeDeferredSince
      ? {
          ...normalizePipelineDetails(run.pipelineDetails),
          mergeDeferredSince: null,
          updatedAt: this.getNow().toISOString(),
        }
      : undefined;

    if (policy.mode === 'merge_and_release') {
      const releasing =
        (await this.deps.shipStore.update(run.id, {
          mergedAt,
          ...(clearedDetails ? { pipelineDetails: clearedDetails } : {}),
          status: 'releasing',
          lastError: null,
        })) ?? run;
      this.emitShipUpdated(
        releasing,
        `PR #${run.prNumber} merged; cutting ${policy.releaseBump} release.`,
      );
      return releasing;
    }

    const completed =
      (await this.deps.shipStore.update(run.id, {
        mergedAt,
        ...(clearedDetails ? { pipelineDetails: clearedDetails } : {}),
        status: 'completed',
        lastError: null,
      })) ?? run;

    await this.deps.sessionStore.update(session.id, { status: 'idle', phase: 'qa' });
    this.emitShipUpdated(completed, `PR #${run.prNumber} merged successfully.`);
    await this.postChatSummary(session.id, formatMergedMessage(completed));
    await this.notifyPush(session, {
      title: `PR #${run.prNumber} merged: ${session.title}`,
      body: completed.prUrl ?? `Branch ${run.branchName} merged.`,
    });
    return completed;
  }

  private async handleReleasingState(
    run: ShipRunDto,
    session: SessionDto,
    repo: RepoDto,
    policy: ShipPolicy,
    worktreePath: string,
  ): Promise<ShipRunDto> {
    // Phase A: Tag has not been pushed yet -> dispatch tag-only create_release on runner
    if (!run.releaseTag) {
      const baseBranch = policy.releaseBranch || policy.defaultBaseBranch || repo.defaultBranch || 'main';
      const pat = await this.deps.repoStore.getDecryptedGithubPat(repo.id);
      const runnerOpts = await this.resolveProjectRunnerOptions(session);

      const releaseRes = await this.deps.runnerDispatcher.requestShipAction({
        shipRunId: run.id,
        sessionId: session.id,
        worktreePath,
        repoRemoteUrl: repo.cloneUrl,
        branchName: run.branchName,
        baseBranch,
        action: 'create_release',
        policy,
        ...(pat ? { githubPat: pat } : {}),
        ...runnerOpts,
        ...(run.prNumber ? { prNumber: run.prNumber } : {}),
      });

      if (releaseRes.exitCode !== 0) {
        const errText =
          releaseRes.error ||
          releaseRes.stderr.trim() ||
          `cut_release exited with code ${releaseRes.exitCode}`;
        return this.failRun(run, session, `Failed to cut release: ${errText}`);
      }

      const parsed = safeJsonParse<ParsedCutReleaseStdout>(releaseRes.stdout);
      const releaseTag = parsed?.releaseTag?.trim() || null;

      if (!releaseTag) {
        return this.failRun(
          run,
          session,
          `cut_release succeeded but did not return a releaseTag: ${releaseRes.stdout.slice(0, 200)}`,
        );
      }

      const releaseTaggedAt = this.getNow().toISOString();
      const releaseTargetSha = parsed?.targetCommitish?.trim() || null;
      const nextDetails: ShipPipelineDetails = {
        ...normalizePipelineDetails(run.pipelineDetails),
        releaseTargetSha,
        releaseTaggedAt,
        releaseWorkflowStatus: 'discovering',
        releaseWorkflowRuns: [],
        releasePublished: false,
        releaseDraft: false,
        updatedAt: releaseTaggedAt,
      };

      const watching =
        (await this.deps.shipStore.update(run.id, {
          releaseTag,
          releaseUrl: null,
          pipelineDetails: nextDetails,
          status: 'releasing',
          lastError: null,
        })) ?? run;

      this.emitShipUpdated(watching, `Tag ${releaseTag} pushed; watching release pipeline...`);
      const prPrefix = run.prNumber ? `PR #${run.prNumber} merged and tagged` : 'Tagged';
      await this.postChatSummary(
        session.id,
        `${prPrefix} \`${releaseTag}\`. Watching the release pipeline — I'll notify you once it finishes.`,
      );
      return watching;
    }

    // Phase B: Tag is already pushed -> watch tag-triggered GitHub Actions workflows
    const details = normalizePipelineDetails(run.pipelineDetails);
    const github = await this.getGitHubClient(repo);
    const { owner, repo: repoName } = parseGitHubOwnerRepo(repo.cloneUrl);
    const wf = await github.getReleaseWorkflowStatus(owner, repoName, run.releaseTag, {
      ...(details.releaseTargetSha ? { headSha: details.releaseTargetSha } : {}),
      includeJobs: true,
    });
    const mappedRuns = mapWorkflowRuns(wf.runs);

    if (wf.status === 'pending') {
      const nextDetails: ShipPipelineDetails = {
        ...details,
        releaseWorkflowStatus: 'running',
        releaseWorkflowRuns: mappedRuns,
        updatedAt: this.getNow().toISOString(),
      };
      if (!arePipelineDetailsEqual(run.pipelineDetails, nextDetails)) {
        const updated =
          (await this.deps.shipStore.update(run.id, {
            pipelineDetails: nextDetails,
          })) ?? run;
        this.emitShipUpdated(updated, summarizeReleaseProgress(mappedRuns, run.releaseTag));
        return updated;
      }
      return run;
    }

    if (wf.status === 'failure') {
      const nextDetails: ShipPipelineDetails = {
        ...details,
        releaseWorkflowStatus: 'failing',
        releaseWorkflowRuns: mappedRuns,
        updatedAt: this.getNow().toISOString(),
      };
      const reason = formatReleaseFailureReason(run.releaseTag, mappedRuns);
      return this.failRun(run, session, reason, undefined, nextDetails);
    }

    if (wf.status === 'none') {
      const taggedAtStr = details.releaseTaggedAt ?? run.updatedAt;
      const taggedAtMs = Date.parse(taggedAtStr);
      const elapsedMs = Number.isFinite(taggedAtMs)
        ? Math.max(0, this.getNow().getTime() - taggedAtMs)
        : this.releaseWorkflowDiscoveryGraceMs;

      if (elapsedMs < this.releaseWorkflowDiscoveryGraceMs) {
        if (details.releaseWorkflowStatus !== 'discovering' || !run.pipelineDetails) {
          const nextDetails: ShipPipelineDetails = {
            ...details,
            releaseWorkflowStatus: 'discovering',
            releaseWorkflowRuns: [],
            updatedAt: this.getNow().toISOString(),
          };
          const updated =
            (await this.deps.shipStore.update(run.id, {
              pipelineDetails: nextDetails,
            })) ?? run;
          this.emitShipUpdated(updated, `Waiting for release workflow for ${run.releaseTag}...`);
          return updated;
        }
        return run;
      }

      return this.finalizeRelease(
        run,
        session,
        repo,
        policy,
        github,
        owner,
        repoName,
        'none',
        [],
      );
    }

    // wf.status === 'success'
    return this.finalizeRelease(
      run,
      session,
      repo,
      policy,
      github,
      owner,
      repoName,
      'passing',
      mappedRuns,
    );
  }

  private async lookupPublishedRelease(
    github: GitHubClient,
    owner: string,
    repoName: string,
    releaseTag: string,
    retryIfMissing: boolean,
  ): Promise<GitHubReleaseResult | null> {
    if (typeof github.getReleaseByTag !== 'function') {
      return null;
    }
    try {
      const first = await github.getReleaseByTag(owner, repoName, releaseTag);
      if (first && !first.draft) {
        return first;
      }
      if (retryIfMissing && this.releaseLookupRetryDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, this.releaseLookupRetryDelayMs));
        const second = await github.getReleaseByTag(owner, repoName, releaseTag);
        if (second && !second.draft) {
          return second;
        }
      }
      return first;
    } catch {
      return null;
    }
  }

  private async finalizeRelease(
    run: ShipRunDto,
    session: SessionDto,
    repo: RepoDto,
    policy: ShipPolicy,
    github: GitHubClient,
    owner: string,
    repoName: string,
    workflowState: ShipReleaseWorkflowState,
    workflowRuns: ShipWorkflowRun[],
  ): Promise<ShipRunDto> {
    const releaseTag = run.releaseTag!;
    const details = normalizePipelineDetails(run.pipelineDetails);

    let releaseUrl: string | null = null;
    let releasePublished = false;
    let releaseDraft = false;

    const existingRelease = await this.lookupPublishedRelease(
      github,
      owner,
      repoName,
      releaseTag,
      workflowState === 'passing',
    );

    if (existingRelease && !existingRelease.draft) {
      releaseUrl = sanitizeOptionalUrl(existingRelease.htmlUrl);
      releasePublished = true;
      releaseDraft = false;
    } else if (policy.createGithubRelease === true) {
      try {
        const shouldDraft = policy.draftGithubRelease ?? false;
        const createdRelease = shouldDraft
          ? await github.createGitHubRelease(
              owner,
              repoName,
              releaseTag,
              details.releaseTargetSha ?? undefined,
              undefined,
              { draft: true },
            )
          : await github.createGitHubRelease(
              owner,
              repoName,
              releaseTag,
              details.releaseTargetSha ?? undefined,
            );
        releaseUrl = sanitizeOptionalUrl(createdRelease.htmlUrl);
        releasePublished = !createdRelease.draft;
        releaseDraft = createdRelease.draft;
      } catch (err) {
        const errDetails: ShipPipelineDetails = {
          ...details,
          releaseWorkflowStatus: workflowState,
          releaseWorkflowRuns: workflowRuns,
          releasePublished: false,
          releaseDraft: false,
          updatedAt: this.getNow().toISOString(),
        };
        return this.failRun(
          run,
          session,
          `Tag ${releaseTag} pushed, but GitHub Release creation failed: ${err instanceof Error ? err.message : String(err)}`,
          undefined,
          errDetails,
        );
      }
    } else {
      // Tag-only repo or CI workflow did not create a GitHub Release
      releaseUrl = null;
      releasePublished = true;
      releaseDraft = false;
    }

    const finalDetails: ShipPipelineDetails = {
      ...details,
      releaseWorkflowStatus: workflowState,
      releaseWorkflowRuns: workflowRuns,
      releasePublished,
      releaseDraft,
      updatedAt: this.getNow().toISOString(),
    };

    const completed =
      (await this.deps.shipStore.update(run.id, {
        releaseTag,
        releaseUrl,
        pipelineDetails: finalDetails,
        status: 'completed',
        lastError: null,
      })) ?? run;

    await this.deps.sessionStore.update(session.id, { status: 'idle', phase: 'qa' });
    this.emitShipUpdated(completed, `Released ${releaseTag}.`);
    await this.postChatSummary(session.id, formatReleaseMessage(completed, repo));
    await this.notifyPush(session, {
      title: `Released ${releaseTag}: ${repo.name}`,
      body: releaseUrl ?? `Release ${releaseTag} completed for ${repo.name}.`,
    });
    return completed;
  }

  private async getGitHubClient(repo: RepoDto): Promise<GitHubClient> {
    const pat = await this.deps.repoStore.getDecryptedGithubPat(repo.id);
    if (!pat) {
      throw new ShipValidationError(
        `Repository "${repo.slug}" does not have a GitHub PAT configured`,
      );
    }
    return this.githubClientFactory(pat);
  }

  private async failRun(
    run: ShipRunDto,
    session: SessionDto | null,
    reason: string,
    ciStatus?: CiStatus,
    pipelineDetails?: ShipPipelineDetails | null,
  ): Promise<ShipRunDto> {
    const failed =
      (await this.deps.shipStore.update(run.id, {
        status: 'failed',
        ...(ciStatus ? { ciStatus } : {}),
        ...(pipelineDetails !== undefined ? { pipelineDetails } : {}),
        lastError: reason,
      })) ?? run;

    if (session) {
      await this.deps.sessionStore.update(session.id, { status: 'error' });
      await this.postChatSummary(session.id, formatFailureMessage(failed, reason));
      await this.notifyPush(session, {
        title: `Ship failed: ${session.title}`,
        body: reason,
      });
    }

    this.emitShipUpdated(failed, reason);
    return failed;
  }

  private emitShipUpdated(run: ShipRunDto, message?: string): void {
    this.deps.eventBus.publish(run.sessionId, {
      type: 'ship_updated',
      sessionId: run.sessionId,
      turnId: `ship-${run.id}`,
      timestamp: this.getNow().toISOString(),
      shipRunId: run.id,
      status: run.status,
      prNumber: run.prNumber,
      prUrl: sanitizeOptionalUrl(run.prUrl),
      ciStatus: run.ciStatus,
      ciFixAttempts: run.ciFixAttempts,
      releaseTag: run.releaseTag,
      releaseUrl: sanitizeOptionalUrl(run.releaseUrl),
      pipelineDetails: run.pipelineDetails ?? null,
      ...(message ? { message } : {}),
      error: run.lastError,
    });
  }

  private async postChatSummary(sessionId: string, content: string): Promise<void> {
    await this.deps.sessionStore.appendMessage({
      sessionId,
      role: 'system',
      content,
    });
  }

  private async notifyPush(
    session: SessionDto,
    input: { title: string; body: string },
  ): Promise<void> {
    if (!this.deps.webPushService) return;
    await this.deps.webPushService
      .sendNotification({
        title: input.title,
        body: input.body,
        sessionId: session.id,
        url: `/sessions/${session.id}`,
        tag: `ship-${session.id}`,
      })
      .catch(() => undefined);
  }
}

export function createShipRunner(options: ShipRunnerOptions): ShipRunner {
  return new ShipRunner(options);
}
