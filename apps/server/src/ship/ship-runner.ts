import { randomUUID } from 'node:crypto';
import { ShipPolicySchema } from '@agentmesh/shared';
import type {
  CiStatus,
  ReleaseTagStrategy,
  RetryShipAction,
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
  releaseVersion?: string;
  releaseTagStrategy?: ReleaseTagStrategy;
  /** When true, return the newly persisted `pushing` ShipRun immediately and execute push/PR creation asynchronously. */
  asyncDispatch?: boolean;
}

export interface RetryShipOptions {
  action?: RetryShipAction;
  skipPrReview?: boolean;
  releaseTagStrategy?: ReleaseTagStrategy;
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
  /** Default max automated CI / merge-conflict fix attempts when not overridden on the session or request (default 3). */
  maxCiFixAttempts?: number;
  /** Default max automated PR review fix attempts when not overridden on the session or request (default 2). */
  maxReviewFixAttempts?: number;
  /** Grace window in ms to wait for GitHub's async `202` `update-branch` to advance `headSha` (default 60_000). */
  branchUpdatePropagationGraceMs?: number;
  /** Factory for creating GitHub API clients (injectable in unit tests). */
  githubClientFactory?: (pat: string) => GitHubClient;
  /** Best-effort hook invoked the first time a ship run transitions to merged. */
  onPrMerged?: (session: SessionDto, run: ShipRunDto) => Promise<void> | void;
  /** Best-effort hook invoked when a session transitions to `completed` (merge or release finished). */
  onSessionCompleted?: (session: SessionDto, run: ShipRunDto) => Promise<void> | void;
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
const DEFAULT_MAX_CI_FIX_ATTEMPTS = 3;
const DEFAULT_MAX_REVIEW_FIX_ATTEMPTS = 2;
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
  runtimeDefaults: { maxCiFixAttempts: number; maxReviewFixAttempts: number },
): ShipPolicy {
  const repoRelease = repo.releaseConfig ?? {};
  const merged: Partial<ShipPolicy> = {
    defaultBaseBranch: repo.defaultBranch || 'main',
    // Global runtime settings seed the retry limits first so that explicit
    // `session.shipPolicy` values and per-request overrides still win.
    maxCiFixAttempts: runtimeDefaults.maxCiFixAttempts,
    maxReviewFixAttempts: runtimeDefaults.maxReviewFixAttempts,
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
    ...(overrides.enablePrReview !== undefined
      ? { enablePrReview: overrides.enablePrReview }
      : {}),
    ...(overrides.maxReviewFixAttempts !== undefined
      ? { maxReviewFixAttempts: overrides.maxReviewFixAttempts }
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

const FAILING_RELEASE_CONCLUSIONS = new Set([
  'failure',
  'timed_out',
  'action_required',
  'startup_failure',
  'cancelled',
]);

function isFailingReleaseRun(run: ShipWorkflowRun): boolean {
  return (
    run.status === 'completed' &&
    run.conclusion !== null &&
    FAILING_RELEASE_CONCLUSIONS.has(run.conclusion)
  );
}

function isReleaseStageFailure(run: ShipRunDto, policy: ShipPolicy): boolean {
  return run.releaseTag !== null || (run.mergedAt !== null && policy.mode === 'merge_and_release');
}

function formatReleaseFixPrompt(params: {
  releaseTag: string | null;
  branchName: string;
  baseBranch: string;
  failedRuns: ShipWorkflowRun[];
  logsSection: string;
  lastError: string | null;
}): string {
  const runLines = params.failedRuns
    .map((r) => {
      const failedJobs = r.jobs
        .filter((j) => j.conclusion && FAILING_RELEASE_CONCLUSIONS.has(j.conclusion))
        .map((j) => `${j.name} (${j.conclusion})`)
        .join(', ');
      const detail = failedJobs ? ` — failed jobs: ${failedJobs}` : '';
      return `- **${r.name}** (${r.conclusion ?? r.status})${r.htmlUrl ? ` — ${r.htmlUrl}` : ''}${detail}`;
    })
    .join('\n');

  const lines = [
    `The release pipeline${params.releaseTag ? ` for tag \`${params.releaseTag}\`` : ''} failed after merging into \`${params.baseBranch}\`.`,
    `You are now on follow-up patch branch \`${params.branchName}\` (branched from \`origin/${params.baseBranch}\`).`,
    '',
  ];

  if (params.lastError) {
    lines.push('### Failure Summary', params.lastError, '');
  }

  if (runLines) {
    lines.push('### Failing Release Workflows', runLines, '');
  }

  if (params.logsSection.trim().length > 0) {
    lines.push('### Failing Release Job Logs (tail)', '```', params.logsSection.trim(), '```', '');
  }

  lines.push(
    '### Instructions',
    '1. Diagnose the root cause from the failing release workflow/logs above (e.g., release script, changelog, build, packaging, or workflow YAML).',
    '2. Apply a clean, minimal fix on this branch and run relevant tests/typecheck locally to verify.',
    `3. Leave the worktree ready for review — do NOT push tags or trigger Ship automatically. When you trigger Ship, it will merge this fix and reuse \`${params.releaseTag ?? 'the target tag'}\` by default.`,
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

/**
 * Structured verdict emitted by the attached PR Review session. `parsed` is
 * false when the reviewer's output contained no readable verdict block, in
 * which case we degrade to a non-blocking `comment` rather than stalling Ship.
 */
export interface PrReviewVerdict {
  verdict: 'approve' | 'request_changes' | 'comment';
  summary: string;
  blockingIssues: string[];
  nonBlockingNotes: string[];
  /** Markdown review body intended for the GitHub PR. */
  body: string;
  parsed: boolean;
}

const PR_REVIEW_JSON_BLOCK_RE = /```json\s*([\s\S]*?)```/i;

const PR_REVIEW_VERDICS = new Set(['approve', 'request_changes', 'comment']);

function parseFencedJsonBlock(text: string): Record<string, unknown> | null {
  const match = PR_REVIEW_JSON_BLOCK_RE.exec(text);
  if (!match?.[1]) return null;
  try {
    const parsed: unknown = JSON.parse(match[1]);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function toBoundedStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => (typeof item === 'string' ? item.trim() : JSON.stringify(item)))
    .filter((item) => item.length > 0)
    .slice(0, 25);
}

/**
 * Parses the reviewer's required JSON verdict block out of its final message.
 *
 * Blocking issues are authoritative: a reviewer that reports any but claims
 * `approve` is treated as `request_changes`, so known-bad code never slips
 * through on a self-contradictory verdict.
 */
export function parsePrReviewVerdict(rawText: string | null | undefined): PrReviewVerdict {
  const text = (rawText ?? '').trim();
  const json = parseFencedJsonBlock(text);

  const rawVerdict = typeof json?.verdict === 'string' ? json.verdict.trim().toLowerCase() : '';
  const statedVerdict = PR_REVIEW_VERDICS.has(rawVerdict)
    ? (rawVerdict as PrReviewVerdict['verdict'])
    : 'comment';

  const blockingIssues = toBoundedStringArray(json?.blockingIssues);
  const nonBlockingNotes = toBoundedStringArray(json?.nonBlockingNotes);
  const summary =
    typeof json?.summary === 'string' ? json.summary.trim().slice(0, 2000) : '';

  // Markdown review body = everything after the verdict block (whole message
  // when the reviewer skipped the block).
  let body = text;
  const match = PR_REVIEW_JSON_BLOCK_RE.exec(text);
  if (match) {
    body = text.slice(match.index + match[0].length).trim();
  }

  const verdict: PrReviewVerdict['verdict'] =
    blockingIssues.length > 0 ? 'request_changes' : statedVerdict;

  return {
    verdict,
    summary: summary || (body ? body.slice(0, 500) : 'No summary provided.'),
    blockingIssues,
    nonBlockingNotes,
    body,
    parsed: Boolean(json),
  };
}

function formatPrReviewPrompt(params: {
  prNumber: number;
  prUrl: string | null;
  branchName: string;
  baseBranch: string;
  headSha: string | null;
}): string {
  const headLine = params.headSha
    ? `Head commit under review: \`${params.headSha}\`.\n`
    : '';
  return [
    `Automated pull request review for PR #${params.prNumber}${params.prUrl ? ` (${params.prUrl})` : ''} on branch \`${params.branchName}\` targeting \`${params.baseBranch}\`.`,
    headLine,
    '### Scope',
    `Inspect the change set with \`git diff origin/${params.baseBranch}...HEAD\` and \`git log origin/${params.baseBranch}..HEAD --oneline\`. Read surrounding files for context.`,
    'This session is attached **read-only**: do not edit, create, or delete files, and do not commit or push.',
    '',
    '### What to check',
    '1. **Correctness** — logic errors, broken edge cases, regressions to existing behavior.',
    '2. **Security** — injection, authz gaps, secrets in code or logs, unsafe input handling.',
    '3. **Tests** — is the change covered? Are existing tests still meaningful?',
    '4. **Maintainability** — dead code, unclear naming, needless complexity, missing error handling.',
    '5. **UI & Wiring Completeness** — flag new/modified user-facing endpoints (POST/PATCH/DELETE), API client methods, or newly extracted UI components that are not wired into a mounted component, or planned UI actions dropped during implementation. Treat as blocking (`request_changes`) when introduced by this PR; non-blocking (`comment`) for unrelated pre-existing gaps.',
    '',
    '### Required output format',
    'Start with exactly one fenced JSON block:',
    '',
    '```json',
    '{',
    '  "verdict": "approve" | "request_changes" | "comment",',
    '  "summary": "one or two sentence overall assessment",',
    '  "blockingIssues": ["must-fix item, or omit"],',
    '  "nonBlockingNotes": ["suggestion, or omit"]',
    '}',
    '```',
    '',
    'Use `request_changes` only for issues that genuinely block merge; use `comment` for advisory feedback that should not block. Then write the detailed review under a `## Review` heading (cite `file:line` where useful).',
  ].join('\n');
}

function formatPrReviewFixPrompt(params: {
  prNumber: number;
  branchName: string;
  baseBranch: string;
  attempt: number;
  maxAttempts: number;
  summary: string;
  blockingIssues: string[];
}): string {
  return [
    `PR #${params.prNumber} on branch \`${params.branchName}\` was reviewed and changes were requested.`,
    `Automated fix attempt ${params.attempt}/${params.maxAttempts}.`,
    '',
    `Review summary: ${params.summary}`,
    '',
    '### Blocking issues to fix',
    ...params.blockingIssues.map((issue, idx) => `${idx + 1}. ${issue}`),
    '',
    '### Instructions',
    '1. Fix every blocking issue listed above at its root cause.',
    '2. Add or update tests covering each fix.',
    '3. Run the relevant build/tests locally and confirm they pass.',
    '4. Commit the fixes so the Ship Loop can push, re-run CI, and re-review.',
  ].join('\n');
}

function formatPrReviewMessage(params: {
  run: ShipRunDto;
  verdict: PrReviewVerdict;
  reviewSessionId: string | null;
  commentUrl: string | null;
}): string {
  const prLink = params.run.prUrl
    ? `[PR #${params.run.prNumber}](${params.run.prUrl})`
    : `PR #${params.run.prNumber}`;
  const verdictLabel =
    params.verdict.verdict === 'approve'
      ? 'approved'
      : params.verdict.verdict === 'request_changes'
        ? 'requested changes'
        : 'commented';

  const lines = [
    `PR review complete: automated reviewer ${verdictLabel} ${prLink}.`,
    params.verdict.summary,
  ];
  if (params.verdict.blockingIssues.length > 0) {
    lines.push('', 'Blocking issues:');
    lines.push(...params.verdict.blockingIssues.map((issue) => `- ${issue}`));
  }
  if (params.verdict.nonBlockingNotes.length > 0) {
    lines.push('', 'Non-blocking notes:');
    lines.push(...params.verdict.nonBlockingNotes.map((note) => `- ${note}`));
  }
  if (params.commentUrl) {
    lines.push('', `Review posted: ${params.commentUrl}`);
  }
  if (params.reviewSessionId) {
    lines.push(`Open the review session \`${params.reviewSessionId}\` for the full analysis.`);
  }
  return lines.join('\n');
}

/** Markdown artifact persisted on the main session with the full review record. */
function formatPrReviewArtifact(params: {
  run: ShipRunDto;
  verdict: PrReviewVerdict;
  reviewSessionId: string;
}): string {
  const { run, verdict, reviewSessionId } = params;
  const prRef = run.prNumber ? `PR #${run.prNumber}` : `branch \`${run.branchName}\``;
  const verdictLabel =
    verdict.verdict === 'approve'
      ? 'Approved'
      : verdict.verdict === 'request_changes'
        ? 'Changes requested'
        : 'Commented';

  const lines = [
    `# Automated PR Review — ${prRef}`,
    '',
    `**Verdict:** ${verdictLabel}`,
    `**Review session:** \`${reviewSessionId}\``,
    run.prUrl ? `**PR:** ${run.prUrl}` : null,
    '',
    `## Summary`,
    '',
    verdict.summary || 'No summary provided.',
  ];

  if (verdict.blockingIssues.length > 0) {
    lines.push('', '## Blocking issues', '');
    lines.push(...verdict.blockingIssues.map((issue) => `- ${issue}`));
  }
  if (verdict.nonBlockingNotes.length > 0) {
    lines.push('', '## Non-blocking notes', '');
    lines.push(...verdict.nonBlockingNotes.map((note) => `- ${note}`));
  }
  if (verdict.body) {
    lines.push('', '## Review', '', verdict.body);
  }
  if (!verdict.parsed) {
    lines.push(
      '',
      '_Note: the reviewer output did not include a structured verdict block; the review was treated as a non-blocking comment._',
    );
  }

  return lines.filter((line) => line !== null).join('\n');
}

/** Markdown body posted as the GitHub pull request review. */
function formatPrReviewGithubBody(params: {
  run: ShipRunDto;
  verdict: PrReviewVerdict;
}): string {
  const { run, verdict } = params;
  const verdictLabel =
    verdict.verdict === 'approve'
      ? '✅ Approved'
      : verdict.verdict === 'request_changes'
        ? '🔁 Changes requested'
        : '💬 Commented';

  const lines = [
    `## Automated PR Review — ${verdictLabel}`,
    '',
    verdict.summary || 'No summary provided.',
  ];

  if (verdict.blockingIssues.length > 0) {
    lines.push('', '### Blocking issues', '');
    lines.push(...verdict.blockingIssues.map((issue) => `- ${issue}`));
  }
  if (verdict.nonBlockingNotes.length > 0) {
    lines.push('', '### Non-blocking notes', '');
    lines.push(...verdict.nonBlockingNotes.map((note) => `- ${note}`));
  }
  if (verdict.body) {
    lines.push('', verdict.body);
  }

  lines.push(
    '',
    run.prNumber
      ? `_Posted automatically by the AgentMesh ship loop for PR #${run.prNumber}._`
      : '_Posted automatically by the AgentMesh ship loop._',
  );

  return lines.join('\n');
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

/**
 * Deterministic ordering for per-repo release leader election:
 * earliest `createdAt` wins, with `id` as a stable tie-breaker.
 */
function compareShipRunOrder(a: ShipRunDto, b: ShipRunDto): number {
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
  return a.id.localeCompare(b.id);
}

function normalizePipelineDetails(
  existing?: Partial<ShipPipelineDetails> | null,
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
    reviewSessionId: existing?.reviewSessionId ?? null,
    reviewVerdict: existing?.reviewVerdict ?? null,
    reviewSummary: existing?.reviewSummary ?? null,
    reviewCommentUrl: existing?.reviewCommentUrl ?? null,
    ...(existing?.reviewBlockingIssues !== undefined
      ? { reviewBlockingIssues: existing.reviewBlockingIssues }
      : {}),
    ...(existing?.skipPrReview !== undefined ? { skipPrReview: existing.skipPrReview } : {}),
    reviewedHeadSha: existing?.reviewedHeadSha ?? null,
    releaseRecoveryTag: existing?.releaseRecoveryTag ?? null,
    releaseTagStrategy: existing?.releaseTagStrategy ?? null,
    releaseRerunRequestedAt: existing?.releaseRerunRequestedAt ?? null,
    ...(existing?.releaseSkipped !== undefined ? { releaseSkipped: existing.releaseSkipped } : {}),
    releaseQueuedBehindRunId: existing?.releaseQueuedBehindRunId ?? null,
    releaseQueuedBehindTag: existing?.releaseQueuedBehindTag ?? null,
    releaseCoalescedIntoRunId: existing?.releaseCoalescedIntoRunId ?? null,
    releaseCoalescedFromRunIds: existing?.releaseCoalescedFromRunIds ?? [],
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
  private pollIntervalMs: number;
  private readonly releaseWorkflowDiscoveryGraceMs: number;
  private readonly releaseLookupRetryDelayMs: number;
  private maxBranchUpdateAttempts: number;
  private maxMergeDeferralMs: number;
  private maxCiFixAttempts: number;
  private maxReviewFixAttempts: number;
  private readonly branchUpdatePropagationGraceMs: number;
  private readonly githubClientFactory: (pat: string) => GitHubClient;
  private readonly getNow: () => Date;
  private readonly tickingRunIds = new Set<string>();
  private readonly startingSessionIds = new Set<string>();
  private readonly lastSessionActivityTouchAt = new Map<string, number>();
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
    this.maxCiFixAttempts = deps.maxCiFixAttempts ?? DEFAULT_MAX_CI_FIX_ATTEMPTS;
    this.maxReviewFixAttempts =
      deps.maxReviewFixAttempts ?? DEFAULT_MAX_REVIEW_FIX_ATTEMPTS;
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
   * Applies live tuning from the system settings store. The poll timer is
   * re-armed only when `pollIntervalMs` actually changes and the runner is
   * running; the other knobs take effect on the next tick.
   */
  updateRuntimeConfig(config: {
    pollIntervalMs?: number;
    maxBranchUpdateAttempts?: number;
    maxMergeDeferralMs?: number;
    maxCiFixAttempts?: number;
    maxReviewFixAttempts?: number;
  }): void {
    if (
      typeof config.maxBranchUpdateAttempts === 'number' &&
      Number.isInteger(config.maxBranchUpdateAttempts) &&
      config.maxBranchUpdateAttempts >= 0 &&
      config.maxBranchUpdateAttempts <= 10
    ) {
      this.maxBranchUpdateAttempts = config.maxBranchUpdateAttempts;
    }
    if (
      typeof config.maxCiFixAttempts === 'number' &&
      Number.isInteger(config.maxCiFixAttempts) &&
      config.maxCiFixAttempts >= 0 &&
      config.maxCiFixAttempts <= 10
    ) {
      this.maxCiFixAttempts = config.maxCiFixAttempts;
    }
    if (
      typeof config.maxReviewFixAttempts === 'number' &&
      Number.isInteger(config.maxReviewFixAttempts) &&
      config.maxReviewFixAttempts >= 0 &&
      config.maxReviewFixAttempts <= 10
    ) {
      this.maxReviewFixAttempts = config.maxReviewFixAttempts;
    }
    if (
      typeof config.maxMergeDeferralMs === 'number' &&
      Number.isInteger(config.maxMergeDeferralMs) &&
      config.maxMergeDeferralMs >= 30_000 &&
      config.maxMergeDeferralMs <= 1_800_000
    ) {
      this.maxMergeDeferralMs = config.maxMergeDeferralMs;
    }
    if (
      typeof config.pollIntervalMs === 'number' &&
      Number.isInteger(config.pollIntervalMs) &&
      config.pollIntervalMs >= 5_000 &&
      config.pollIntervalMs <= 300_000 &&
      config.pollIntervalMs !== this.pollIntervalMs
    ) {
      this.pollIntervalMs = config.pollIntervalMs;
      if (this.running && this.pollTimer) {
        clearInterval(this.pollTimer);
        this.pollTimer = setInterval(() => {
          void this.tickAll();
        }, this.pollIntervalMs);
        this.pollTimer.unref?.();
      }
    }
  }

  /** Snapshot of the live runtime tuning knobs (used by settings wiring tests). */
  getRuntimeConfig(): {
    pollIntervalMs: number;
    maxBranchUpdateAttempts: number;
    maxMergeDeferralMs: number;
    maxCiFixAttempts: number;
    maxReviewFixAttempts: number;
  } {
    return {
      pollIntervalMs: this.pollIntervalMs,
      maxBranchUpdateAttempts: this.maxBranchUpdateAttempts,
      maxMergeDeferralMs: this.maxMergeDeferralMs,
      maxCiFixAttempts: this.maxCiFixAttempts,
      maxReviewFixAttempts: this.maxReviewFixAttempts,
    };
  }

  /**
   * Effective retry limits for a session: an explicit `session.shipPolicy`
   * override wins over the global runtime defaults; unknown sessions fall
   * back to the global runtime defaults.
   */
  async getEffectiveRetryLimits(
    sessionId: string,
  ): Promise<{ maxCiFixAttempts: number; maxReviewFixAttempts: number }> {
    const session = await this.deps.sessionStore.getById(sessionId);
    return {
      maxCiFixAttempts:
        session?.shipPolicy?.maxCiFixAttempts ?? this.maxCiFixAttempts,
      maxReviewFixAttempts:
        session?.shipPolicy?.maxReviewFixAttempts ?? this.maxReviewFixAttempts,
    };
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

      const effectivePolicy = resolveEffectiveShipPolicy(repo, session, opts, {
        maxCiFixAttempts: this.maxCiFixAttempts,
        maxReviewFixAttempts: this.maxReviewFixAttempts,
      });

      // Persist effective policy onto session so crash recovery after server
      // restart preserves mode & bump. Defaulted retry counts are omitted so
      // later global Settings changes apply live instead of staying frozen on
      // the session; explicitly provided (or previously stored) values persist.
      const persistedPolicy: Partial<ShipPolicy> = { ...effectivePolicy };
      if (
        opts.maxCiFixAttempts === undefined &&
        session.shipPolicy?.maxCiFixAttempts === undefined
      ) {
        delete persistedPolicy.maxCiFixAttempts;
      }
      if (
        opts.maxReviewFixAttempts === undefined &&
        session.shipPolicy?.maxReviewFixAttempts === undefined
      ) {
        delete persistedPolicy.maxReviewFixAttempts;
      }
      await this.deps.sessionStore.update(session.id, {
        phase: 'ship',
        status: 'shipping',
        shipPolicy: persistedPolicy,
      });

      const shipRunId = randomUUID();
      this.tickingRunIds.add(shipRunId);
      let handedOffAsync = false;
      try {
        let initialPipelineDetails: ShipPipelineDetails | undefined;
        if (effectivePolicy.mode === 'merge_and_release') {
          const explicitVersion = opts.releaseVersion?.trim() || null;
          if (explicitVersion) {
            initialPipelineDetails = normalizePipelineDetails({
              releaseRecoveryTag: explicitVersion,
              releaseTagStrategy: opts.releaseTagStrategy ?? 'reuse',
              updatedAt: this.getNow().toISOString(),
            });
          } else if (opts.releaseTagStrategy !== 'bump' && existingLatest?.status === 'failed') {
            const prevDetails = normalizePipelineDetails(existingLatest.pipelineDetails);
            const carriedTag =
              prevDetails.releaseTagStrategy !== 'bump'
                ? prevDetails.releaseRecoveryTag?.trim() ||
                  existingLatest.releaseTag?.trim() ||
                  null
                : null;
            if (carriedTag) {
              initialPipelineDetails = normalizePipelineDetails({
                releaseRecoveryTag: carriedTag,
                releaseTagStrategy: 'reuse',
                updatedAt: this.getNow().toISOString(),
              });
            }
          }
        }

        const created = await this.deps.shipStore.create({
          id: shipRunId,
          sessionId: session.id,
          branchName,
          ciStatus: 'unknown',
          ciFixAttempts: 0,
          ...(initialPipelineDetails ? { pipelineDetails: initialPipelineDetails } : {}),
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

      // Keep session last_activity_at fresh across every active Ship stage
      // (pushing, pr_open, ci_running, ci_fixing, pr_reviewing, merging, releasing)
      // so long-running ship pipelines never false-flag as stalled (>30m).
      const nowTouchMs = this.getNow().getTime();
      const lastTouchMs = this.lastSessionActivityTouchAt.get(session.id) ?? 0;
      if (nowTouchMs - lastTouchMs >= 60_000) {
        this.lastSessionActivityTouchAt.set(session.id, nowTouchMs);
        void this.deps.sessionStore
          .touchLastActivity([session.id], new Date(nowTouchMs))
          .catch(() => {});
      }

      if (!session.repoId) {
        return this.failRun(current, session, 'Session has no associated repository');
      }

      const repo = await this.deps.repoStore.getById(session.repoId);
      if (!repo) {
        return this.failRun(current, session, `Repository "${session.repoId}" no longer exists`);
      }

      const policy = resolveEffectiveShipPolicy(repo, session, {}, {
        maxCiFixAttempts: this.maxCiFixAttempts,
        maxReviewFixAttempts: this.maxReviewFixAttempts,
      });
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

        case 'pr_reviewing':
          return await this.handlePrReviewingState(current, session, repo, policy);

        case 'pr_review_fixing':
          return await this.handlePrReviewFixingState(current, session, repo, policy, worktreePath);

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

    if (latest.status === 'ci_fixing' || latest.status === 'pr_review_fixing') {
      await this.deps.sessionOrchestrator
        .cancelActiveTurn(sessionId, 'Ship run cancelled by user')
        .catch(() => undefined);
    }
    if (latest.status === 'pr_reviewing' && latest.reviewSessionId) {
      await this.deps.sessionOrchestrator
        .cancelActiveTurn(latest.reviewSessionId, 'Ship run cancelled by user')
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

    if (latest.status === 'releasing') {
      try {
        await this.unblockReleaseFollowers(latest);
      } catch {
        // Best-effort: followers re-elect on their own tick if this fails.
      }
    }

    this.emitShipUpdated(cancelled, 'Ship run cancelled.');
    return cancelled;
  }

  /**
   * Skips the automated PR review stage for the current ship run — either
   * advancing an active `pr_reviewing` / `pr_review_fixing` run immediately
   * or continuing a failed/cancelled run without running PR review.
   */
  async skipPrReview(
    sessionId: string,
    opts: { asyncDispatch?: boolean } = {},
  ): Promise<ShipRunDto> {
    const latest = await this.deps.shipStore.getLatestBySession(sessionId);
    if (!latest) {
      throw new ShipRunNotFoundError(sessionId);
    }

    if (!isActiveShipRunStatus(latest.status)) {
      if (latest.status === 'completed') {
        throw new ShipValidationError('Ship run is already completed');
      }
      return this.retryShip(sessionId, { ...opts, skipPrReview: true });
    }

    const session = await this.deps.sessionStore.getById(sessionId);
    if (!session) {
      throw new SessionNotFoundError(sessionId);
    }
    if (!session.repoId) {
      throw new ShipValidationError('Cannot skip PR review without an associated repository');
    }
    const repo = await this.deps.repoStore.getById(session.repoId);
    if (!repo) {
      throw new RepoNotFoundError(session.repoId);
    }

    const policy = resolveEffectiveShipPolicy(repo, session, {}, {
      maxCiFixAttempts: this.maxCiFixAttempts,
      maxReviewFixAttempts: this.maxReviewFixAttempts,
    });
    const details = normalizePipelineDetails(latest.pipelineDetails);
    const nextDetails: ShipPipelineDetails = {
      ...details,
      skipPrReview: true,
      updatedAt: this.getNow().toISOString(),
    };

    if (latest.status === 'pr_review_fixing') {
      await this.deps.sessionOrchestrator
        .cancelActiveTurn(session.id, 'PR review skipped by user')
        .catch(() => undefined);
    }
    if (latest.status === 'pr_reviewing' && latest.reviewSessionId) {
      await this.deps.sessionOrchestrator
        .cancelActiveTurn(latest.reviewSessionId, 'PR review skipped by user')
        .catch(() => undefined);
    }

    if (latest.status === 'pr_reviewing' || latest.status === 'pr_review_fixing') {
      await this.deps.sessionStore.update(session.id, { phase: 'ship', status: 'shipping' });
      const prepared =
        (await this.deps.shipStore.update(latest.id, {
          reviewSessionId: null,
          pipelineDetails: nextDetails,
          lastError: null,
        })) ?? latest;

      await this.postChatSummary(
        session.id,
        `Skipped automated PR review for ${prepared.prNumber ? `PR #${prepared.prNumber}` : `branch \`${prepared.branchName}\``}.`,
      );
      const advanced = await this.advanceAfterReview(prepared, session, policy, nextDetails);
      if (isActiveShipRunStatus(advanced.status)) {
        if (opts.asyncDispatch) {
          void this.tickRun(advanced).catch((err) => {
            this.deps.logger?.error?.('Async ship tick after skip-review failed', {
              shipRunId: advanced.id,
              sessionId: session.id,
              error: err instanceof Error ? err.message : String(err),
            });
          });
          return advanced;
        }
        return this.tickRun(advanced);
      }
      return advanced;
    }

    const updated =
      (await this.deps.shipStore.update(latest.id, {
        pipelineDetails: nextDetails,
      })) ?? latest;
    this.emitShipUpdated(updated, 'Automated PR review will be skipped for this ship run.');
    return updated;
  }

  /**
   * Resumes a failed or cancelled ship run from the furthest completed stage,
   * resetting `ciFixAttempts` and `reviewFixAttempts` so the user can continue
   * after exhausting retries, dispatch a targeted fix for blocking PR review
   * findings on the unchanged head, re-run review, or skip review.
   */
  async retryShip(
    sessionId: string,
    opts: RetryShipOptions = {},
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

    const policy = resolveEffectiveShipPolicy(repo, session, {}, {
      maxCiFixAttempts: this.maxCiFixAttempts,
      maxReviewFixAttempts: this.maxReviewFixAttempts,
    });
    const wantsSkipReview = Boolean(opts.skipPrReview || opts.action === 'skip_review');
    const existingDetails = normalizePipelineDetails(latest.pipelineDetails);

    if (isReleaseStageFailure(latest, policy)) {
      return this.handleReleaseRecoveryRetry(latest, session, repo, policy, existingDetails, opts);
    }

    // If the PR is still open on the same commit that just got `request_changes`,
    // continuing should fix those blocking issues rather than blindly re-running review.
    if (
      !wantsSkipReview &&
      opts.action !== 'rerun_review' &&
      latest.prNumber &&
      latest.releaseTag === null &&
      latest.mergedAt === null &&
      existingDetails.reviewVerdict === 'request_changes' &&
      this.shouldRunPrReview(policy, existingDetails) &&
      (policy.maxReviewFixAttempts > 0 || opts.action === 'fix_review')
    ) {
      let headMatchesReviewed = true;
      if (existingDetails.prHeadSha) {
        try {
          const github = await this.getGitHubClient(repo);
          const { owner, repo: repoName } = parseGitHubOwnerRepo(repo.cloneUrl);
          const pr = await github.getPullRequestStatus(owner, repoName, latest.prNumber);
          if (pr.merged) {
            return this.handleAlreadyMerged(latest, session, repo, policy);
          }
          if (pr.headSha && pr.headSha !== existingDetails.prHeadSha) {
            headMatchesReviewed = false;
          }
        } catch {
          // Fallback: treat as still on reviewed head if GitHub lookup is transient.
        }
      }

      if (headMatchesReviewed && policy.maxReviewFixAttempts > 0) {
        const blockingIssues = await this.resolveReviewBlockingIssues(
          latest,
          existingDetails,
        );
        const resetDetails: ShipPipelineDetails = {
          ...existingDetails,
          branchUpdateAttempts: 0,
          branchUpdatedFromSha: null,
          branchUpdatedAt: null,
          mergeDeferredSince: null,
          reviewBlockingIssues: blockingIssues,
          updatedAt: this.getNow().toISOString(),
        };
        const resetRun =
          (await this.deps.shipStore.update(latest.id, {
            ciFixAttempts: 0,
            reviewFixAttempts: 0,
            pipelineDetails: resetDetails,
            lastError: null,
          })) ?? latest;

        const baseBranch = policy.defaultBaseBranch || repo.defaultBranch || 'main';
        return this.dispatchPrReviewFixTurn(resetRun, session, policy, {
          baseBranch,
          details: resetDetails,
          summary:
            existingDetails.reviewSummary ??
            'PR review requested changes before merge.',
          blockingIssues,
        });
      }
    }

    let resumeStatus: ShipRunStatus;
    let resumeCiStatus: CiStatus = latest.ciStatus;
    if (latest.releaseTag || latest.mergedAt !== null) {
      resumeStatus = policy.mode === 'merge_and_release' ? 'releasing' : 'completed';
    } else if (latest.prNumber) {
      if (wantsSkipReview) {
        const ciSatisfied = !policy.requireCiPass || latest.ciStatus === 'passing';
        if (!ciSatisfied) {
          resumeStatus = 'ci_running';
          resumeCiStatus = 'pending';
        } else {
          resumeStatus = policy.mode === 'pr_only' ? 'completed' : 'merging';
        }
      } else {
        resumeStatus = policy.requireCiPass ? 'ci_running' : this.resolveAfterCiStatus(policy, existingDetails);
        resumeCiStatus = policy.requireCiPass ? 'pending' : latest.ciStatus;
      }
    } else {
      resumeStatus = 'pushing';
      resumeCiStatus = 'unknown';
    }

    if (resumeStatus === 'completed') {
      const nextDetails: ShipPipelineDetails | null =
        latest.pipelineDetails || wantsSkipReview
          ? {
              ...existingDetails,
              branchUpdateAttempts: 0,
              branchUpdatedFromSha: null,
              branchUpdatedAt: null,
              mergeDeferredSince: null,
              ...(wantsSkipReview ? { skipPrReview: true } : {}),
              updatedAt: this.getNow().toISOString(),
            }
          : null;
      const completed =
        (await this.deps.shipStore.update(latest.id, {
          status: 'completed',
          ciFixAttempts: 0,
          reviewFixAttempts: 0,
          reviewSessionId: null,
          ...(nextDetails !== null ? { pipelineDetails: nextDetails } : {}),
          lastError: null,
        })) ?? latest;
      await this.deps.sessionStore.update(session.id, { status: 'idle', phase: 'qa' });
      const msg = wantsSkipReview
        ? `PR #${completed.prNumber ?? ''} review skipped; ready.`
        : 'Ship run completed.';
      this.emitShipUpdated(completed, msg);
      if (wantsSkipReview && completed.prNumber) {
        await this.postChatSummary(session.id, formatPrReadyMessage(completed));
      }
      return completed;
    }

    await this.deps.sessionStore.update(session.id, {
      phase: 'ship',
      status: 'shipping',
    });

    const resetDetails: ShipPipelineDetails | null =
      latest.pipelineDetails || wantsSkipReview
        ? {
            ...existingDetails,
            branchUpdateAttempts: 0,
            branchUpdatedFromSha: null,
            branchUpdatedAt: null,
            mergeDeferredSince: null,
            ...(wantsSkipReview ? { skipPrReview: true } : {}),
            updatedAt: this.getNow().toISOString(),
          }
        : null;

    const resumed =
      (await this.deps.shipStore.update(latest.id, {
        status: resumeStatus,
        ciStatus: resumeCiStatus,
        ciFixAttempts: 0,
        reviewFixAttempts: 0,
        // Clear any prior review session reference so retrying cleanly re-runs review rather than re-reading an old verdict/error.
        reviewSessionId: null,
        ...(resetDetails !== null ? { pipelineDetails: resetDetails } : {}),
        lastError: null,
      })) ?? latest;

    this.emitShipUpdated(
      resumed,
      wantsSkipReview
        ? 'Skipping PR review and continuing ship run...'
        : 'Continuing ship run...',
    );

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

  private async resolveReleaseRecoveryTag(
    github: GitHubClient,
    owner: string,
    repoName: string,
    targetTag: string,
  ): Promise<{ strategy: ReleaseTagStrategy; recoveryTag: string | null; fallbackNote: string | null }> {
    const existingRelease =
      typeof github.getReleaseByTag === 'function'
        ? await github.getReleaseByTag(owner, repoName, targetTag)
        : null;

    if (existingRelease && !existingRelease.draft) {
      return {
        strategy: 'bump',
        recoveryTag: null,
        fallbackNote: `Published GitHub Release already exists for ${targetTag}; bumping to next semver version instead.`,
      };
    }

    if (existingRelease && existingRelease.draft && typeof github.deleteGitHubRelease === 'function') {
      await github.deleteGitHubRelease(owner, repoName, existingRelease.id);
    }

    return {
      strategy: 'reuse',
      recoveryTag: targetTag,
      fallbackNote: null,
    };
  }

  private async collectFailedReleaseLogs(
    repo: RepoDto,
    releaseTag: string | null,
    details: ShipPipelineDetails,
  ): Promise<{ failedRuns: ShipWorkflowRun[]; logsSection: string }> {
    let runs = details.releaseWorkflowRuns ?? [];
    let github: GitHubClient | null = null;
    let owner = '';
    let repoName = '';

    try {
      github = await this.getGitHubClient(repo);
      ({ owner, repo: repoName } = parseGitHubOwnerRepo(repo.cloneUrl));
      if (releaseTag && (runs.length === 0 || runs.every((r) => r.jobs.length === 0))) {
        const wf = await github.getReleaseWorkflowStatus(owner, repoName, releaseTag, {
          ...(details.releaseTargetSha ? { headSha: details.releaseTargetSha } : {}),
          includeJobs: true,
        });
        if (wf.runs.length > 0) {
          runs = mapWorkflowRuns(wf.runs);
        }
      }
    } catch {
      // Best-effort log/run retrieval
    }

    const failedRuns = runs.filter(isFailingReleaseRun);
    const candidateRuns = failedRuns.length > 0 ? failedRuns : runs;
    const failedJobs: ShipPipelineJob[] = [];
    for (const wfRun of candidateRuns) {
      for (const job of wfRun.jobs) {
        if (job.conclusion && FAILING_RELEASE_CONCLUSIONS.has(job.conclusion)) {
          failedJobs.push(job);
        }
      }
    }

    const logsParts: string[] = [];
    let collectedBytes = 0;
    if (github && owner && repoName) {
      for (const job of failedJobs.slice(0, 3)) {
        if (!job.id || collectedBytes >= MAX_COMBINED_CI_LOG_BYTES) {
          continue;
        }
        try {
          const remaining = MAX_COMBINED_CI_LOG_BYTES - collectedBytes;
          const logText = await github.getFailedJobLogs(owner, repoName, job.id, remaining);
          const section = `=== ${job.name} (job ${job.id}) ===\n${logText}`;
          logsParts.push(section);
          collectedBytes += Buffer.byteLength(section, 'utf8');
        } catch {
          // Best-effort log retrieval; continue even if job logs are unavailable
        }
      }
    }

    return {
      failedRuns: candidateRuns,
      logsSection: truncateUtf8(logsParts.join('\n\n'), MAX_COMBINED_CI_LOG_BYTES),
    };
  }

  private async handleReleaseRecoveryRetry(
    latest: ShipRunDto,
    session: SessionDto,
    repo: RepoDto,
    policy: ShipPolicy,
    existingDetails: ShipPipelineDetails,
    opts: RetryShipOptions,
  ): Promise<ShipRunDto> {
    if (
      opts.action === 'fix_review' ||
      opts.action === 'rerun_review' ||
      opts.action === 'skip_review'
    ) {
      throw new ShipValidationError('Cannot run PR review recovery action on a release-stage failure');
    }

    const nowIso = this.getNow().toISOString();
    const baseBranch = policy.releaseBranch || policy.defaultBaseBranch || repo.defaultBranch || 'main';
    const hasFailingWorkflow =
      latest.releaseTag !== null &&
      (existingDetails.releaseWorkflowStatus === 'failing' ||
        existingDetails.releaseWorkflowRuns.some(isFailingReleaseRun));

    const effectiveAction: RetryShipAction =
      !opts.action || opts.action === 'auto'
        ? hasFailingWorkflow
          ? 'rerun_release_jobs'
          : 'retag_release'
        : opts.action;

    if (effectiveAction === 'skip_release') {
      const nextDetails: ShipPipelineDetails = {
        ...existingDetails,
        releaseSkipped: true,
        releaseRerunRequestedAt: null,
        updatedAt: nowIso,
      };
      const completed =
        (await this.deps.shipStore.update(latest.id, {
          status: 'completed',
          pipelineDetails: nextDetails,
          lastError: null,
        })) ?? latest;
      await this.deps.sessionStore.update(session.id, { status: 'completed', phase: 'qa' });
      if (this.deps.onSessionCompleted) {
        try {
          await this.deps.onSessionCompleted(session, completed);
        } catch (err) {
          this.deps.logger?.warn?.(
            `[ship] onSessionCompleted hook failed for run ${completed.id}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      this.emitShipUpdated(completed, 'Release skipped; ship run marked completed (merged-only).');
      await this.postChatSummary(
        session.id,
        `Marked ship run completed as merged-only${completed.prNumber ? ` (PR #${completed.prNumber})` : ''} and skipped release${completed.releaseTag ? ` for \`${completed.releaseTag}\`` : ''}.`,
      );
      return completed;
    }

    if (effectiveAction === 'fix_release') {
      const requestedStrategy: ReleaseTagStrategy =
        opts.releaseTagStrategy ?? (latest.releaseTag ? 'reuse' : 'bump');
      const recoveryTag =
        requestedStrategy === 'reuse'
          ? latest.releaseTag?.trim() || existingDetails.releaseRecoveryTag?.trim() || null
          : null;

      const { failedRuns, logsSection } = await this.collectFailedReleaseLogs(
        repo,
        latest.releaseTag,
        existingDetails,
      );

      const rollover = await this.deps.sessionOrchestrator.startFollowUpPatch(session.id);

      const nextDetails: ShipPipelineDetails = {
        ...existingDetails,
        releaseRecoveryTag: recoveryTag,
        releaseTagStrategy: requestedStrategy,
        releaseRerunRequestedAt: null,
        updatedAt: nowIso,
      };
      const updatedRun =
        (await this.deps.shipStore.update(latest.id, {
          pipelineDetails: nextDetails,
        })) ?? latest;

      this.emitShipUpdated(
        updatedRun,
        `Created follow-up branch ${rollover.branchName} to fix release failure${latest.releaseTag ? ` (${latest.releaseTag})` : ''}.`,
      );

      const prompt = formatReleaseFixPrompt({
        releaseTag: latest.releaseTag,
        branchName: rollover.branchName,
        baseBranch: rollover.baseBranch,
        failedRuns,
        logsSection,
        lastError: latest.lastError,
      });
      await this.deps.sessionOrchestrator.sendMessage(session.id, { content: prompt });
      return updatedRun;
    }

    const github = await this.getGitHubClient(repo);
    const { owner, repo: repoName } = parseGitHubOwnerRepo(repo.cloneUrl);

    if (effectiveAction === 'rerun_release_jobs') {
      if (!latest.releaseTag) {
        throw new ShipValidationError(
          'No release tag exists to re-run; use Re-tag from main instead.',
        );
      }

      let runs = existingDetails.releaseWorkflowRuns;
      if (runs.length === 0) {
        const wf = await github.getReleaseWorkflowStatus(owner, repoName, latest.releaseTag, {
          ...(existingDetails.releaseTargetSha ? { headSha: existingDetails.releaseTargetSha } : {}),
          includeJobs: false,
        });
        runs = mapWorkflowRuns(wf.runs);
      }

      const failingRuns = runs.filter(isFailingReleaseRun);
      const runsToRerun = failingRuns.length > 0 ? failingRuns : runs;
      if (runsToRerun.length === 0) {
        throw new ShipValidationError(
          `No GitHub Actions workflow runs found for tag ${latest.releaseTag}; use Re-tag from main instead.`,
        );
      }

      for (const wfRun of runsToRerun) {
        await github.rerunFailedWorkflowJobs(owner, repoName, wfRun.id);
      }

      await this.deps.sessionStore.update(session.id, {
        phase: 'ship',
        status: 'shipping',
      });

      const nextDetails: ShipPipelineDetails = {
        ...existingDetails,
        releaseWorkflowStatus: 'discovering',
        releaseWorkflowRuns: [],
        releaseRerunRequestedAt: nowIso,
        releaseSkipped: false,
        updatedAt: nowIso,
      };
      const resumed =
        (await this.deps.shipStore.update(latest.id, {
          status: 'releasing',
          pipelineDetails: nextDetails,
          lastError: null,
        })) ?? latest;

      this.emitShipUpdated(resumed, `Re-running failed release jobs for ${latest.releaseTag}...`);
      if (opts.asyncDispatch) {
        void this.tickRun(resumed).catch((err) => {
          this.deps.logger?.error?.('Async ship release rerun tick failed', {
            shipRunId: resumed.id,
            sessionId: session.id,
            error: err instanceof Error ? err.message : String(err),
          });
        });
        return resumed;
      }
      return this.tickRun(resumed);
    }

    // effectiveAction === 'retag_release'
    const requestedStrategy: ReleaseTagStrategy =
      opts.releaseTagStrategy ?? (latest.releaseTag ? 'reuse' : 'bump');
    const targetTag = latest.releaseTag?.trim() || existingDetails.releaseRecoveryTag?.trim() || null;

    let effectiveStrategy: ReleaseTagStrategy = requestedStrategy;
    let recoveryTag: string | null = null;
    let fallbackNote: string | null = null;

    if (requestedStrategy === 'reuse' && targetTag) {
      const resolved = await this.resolveReleaseRecoveryTag(github, owner, repoName, targetTag);
      effectiveStrategy = resolved.strategy;
      recoveryTag = resolved.recoveryTag;
      fallbackNote = resolved.fallbackNote;
    }

    await this.deps.sessionStore.update(session.id, {
      phase: 'ship',
      status: 'shipping',
    });

    const nextDetails: ShipPipelineDetails = {
      ...existingDetails,
      releaseTargetSha: null,
      releaseTaggedAt: null,
      releaseWorkflowStatus: 'none',
      releaseWorkflowRuns: [],
      releasePublished: false,
      releaseDraft: false,
      releaseRecoveryTag: recoveryTag,
      releaseTagStrategy: effectiveStrategy,
      releaseRerunRequestedAt: null,
      releaseSkipped: false,
      updatedAt: nowIso,
    };

    const resumed =
      (await this.deps.shipStore.update(latest.id, {
        status: 'releasing',
        releaseTag: null,
        releaseUrl: null,
        pipelineDetails: nextDetails,
        lastError: null,
      })) ?? latest;

    const statusMsg =
      fallbackNote ??
      (recoveryTag
        ? `Re-tagging ${recoveryTag} from ${baseBranch}...`
        : `Cutting next release tag from ${baseBranch}...`);
    this.emitShipUpdated(resumed, statusMsg);
    if (fallbackNote) {
      await this.postChatSummary(session.id, fallbackNote);
    }

    if (opts.asyncDispatch) {
      void this.tickRun(resumed).catch((err) => {
        this.deps.logger?.error?.('Async ship retag tick failed', {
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
    preferredRunner?: string | null;
  }> {
    const project =
      session.projectId && this.deps.projectStore
        ? await this.deps.projectStore.getById(session.projectId)
        : null;
    const effectiveLabels = computeEffectiveRequiredLabels(project, session);
    return {
      ...(effectiveLabels.length > 0 ? { requiredLabels: effectiveLabels } : {}),
      useWorktrees: project?.useWorktrees ?? true,
      // Threaded into every ship RPC so push/PR/CI-fix/release all honor the
      // session's runner target instead of drifting back onto any runner.
      ...(session.preferredRunner ? { preferredRunner: session.preferredRunner } : {}),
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

      const nextStatus: ShipRunStatus = policy.requireCiPass
        ? 'ci_running'
        : this.resolveAfterCiStatus(policy, run.pipelineDetails);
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

  private shouldRunPrReview(
    policy: ShipPolicy,
    details?: ShipPipelineDetails | null,
  ): boolean {
    return policy.enablePrReview && !details?.skipPrReview;
  }

  /**
   * Resolves the status to enter once CI is satisfied (or not required): the
   * attached PR review stage when enabled, else `completed` for a `pr_only` run
   * that skips CI, else `merging`.
   */
  private resolveAfterCiStatus(
    policy: ShipPolicy,
    details?: ShipPipelineDetails | null,
    opts: { prOnlyWithoutCi?: boolean } = {},
  ): ShipRunStatus {
    if (this.shouldRunPrReview(policy, details)) return 'pr_reviewing';
    if (opts.prOnlyWithoutCi) return 'completed';
    return 'merging';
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

    const nextStatus: ShipRunStatus = policy.requireCiPass
      ? 'ci_running'
      : this.resolveAfterCiStatus(policy, run.pipelineDetails);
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
      // CI green: run the attached PR review stage first when enabled, so a
      // review verdict gates merge (and the pr_only "ready" handoff).
      if (this.shouldRunPrReview(policy, nextPipelineDetails)) {
        const reviewing =
          (await this.deps.shipStore.update(run.id, {
            ciStatus: 'passing',
            pipelineDetails: nextPipelineDetails,
            status: 'pr_reviewing',
            lastError: null,
          })) ?? run;
        this.emitShipUpdated(
          reviewing,
          `CI passed on PR #${run.prNumber}; running automated PR review.`,
        );
        return reviewing;
      }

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

  /**
   * Creates the attached read-only reviewer session for this ship run and
   * dispatches the structured review prompt into it.
   */
  private async dispatchPrReview(
    run: ShipRunDto,
    session: SessionDto,
    headSha: string | null,
    baseBranch: string,
  ): Promise<ShipRunDto> {
    const reviewSession = await this.deps.sessionStore.create({
      parentSessionId: session.id,
      sessionKind: 'pr_review',
      projectId: session.projectId,
      repoId: session.repoId,
      title: `PR Review: ${session.title}`,
      mode: 'interactive',
      phase: 'pr_review',
      status: 'idle',
      branchName: session.branchName,
      requiredLabels: session.requiredLabels,
    });

    await this.deps.shipStore.update(run.id, { reviewSessionId: reviewSession.id });

    const prompt = formatPrReviewPrompt({
      prNumber: run.prNumber!,
      prUrl: run.prUrl,
      branchName: run.branchName,
      baseBranch,
      headSha,
    });

    try {
      await this.deps.sessionOrchestrator.sendMessage(reviewSession.id, { content: prompt });
    } catch (err) {
      return this.failRun(
        run,
        session,
        `Could not dispatch PR review turn: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const updated = (await this.deps.shipStore.getById(run.id)) ?? run;
    this.emitShipUpdated(updated, `PR #${run.prNumber} review started in attached session.`);
    return updated;
  }

  /**
   * Runs the attached read-only PR Review stage.
   *
   * Spawns (or reuses) a child session pinned to this ship run's worktree,
   * dispatches the structured review prompt, and — once the reviewer's turn
   * finishes — records the verdict as an artifact on the main session, posts it
   * to GitHub, and summarizes it in the main thread. Non-blocking verdicts
   * advance to merge (or completion for `pr_only`); requested changes either
   * dispatch a fix turn on the main session or fail/complete-with-warning once
   * the configured retries are exhausted.
   */
  private async handlePrReviewingState(
    run: ShipRunDto,
    session: SessionDto,
    repo: RepoDto,
    policy: ShipPolicy,
  ): Promise<ShipRunDto> {
    if (!run.prNumber) {
      return this.failRun(run, session, 'Missing PR number while running PR review');
    }

    const github = await this.getGitHubClient(repo);
    const { owner, repo: repoName } = parseGitHubOwnerRepo(repo.cloneUrl);

    const pr = await github.getPullRequestStatus(owner, repoName, run.prNumber);
    if (pr.merged) {
      return this.handleAlreadyMerged(run, session, repo, policy);
    }
    if (pr.state === 'closed') {
      return this.failRun(run, session, `PR #${run.prNumber} was closed during PR review`);
    }

    const details = normalizePipelineDetails(run.pipelineDetails);
    if (!this.shouldRunPrReview(policy, details)) {
      return this.advanceAfterReview(run, session, policy, details);
    }
    const headSha = pr.headSha || null;
    const baseBranch = policy.defaultBaseBranch || repo.defaultBranch || 'main';

    // This exact head already cleared review — nothing left to do.
    if (headSha && details.reviewedHeadSha === headSha) {
      return this.advanceAfterReview(run, session, policy, details);
    }

    const existingReviewSessionId = run.reviewSessionId ?? details.reviewSessionId ?? null;
    const reviewSession = existingReviewSessionId
      ? await this.deps.sessionStore.getById(existingReviewSessionId)
      : null;

    if (!reviewSession) {
      return this.dispatchPrReview(run, session, headSha, baseBranch);
    }

    // Reviewer turn still in flight.
    if (reviewSession.status === 'running' || reviewSession.status === 'queued') {
      return run;
    }

    if (reviewSession.status === 'error') {
      return this.failRun(
        run,
        session,
        `PR review turn failed for PR #${run.prNumber}; retry the ship run to re-review`,
      );
    }

    const messages = await this.deps.sessionStore.listMessages(reviewSession.id);
    const lastAssistant = [...messages]
      .reverse()
      .find((m) => m.role === 'assistant' && m.content.trim().length > 0);

    const verdict = parsePrReviewVerdict(lastAssistant?.content ?? null);
    const nowIso = this.getNow().toISOString();

    // Persist the review as an artifact on the main session.
    await this.deps.sessionStore.upsertArtifact(session.id, 'pr-review', {
      kind: 'pr_review',
      content: formatPrReviewArtifact({ run, verdict, reviewSessionId: reviewSession.id }),
    });

    // Best-effort GitHub review; a posting failure must not block Ship.
    let commentUrl: string | null = null;
    let githubNote = '';
    try {
      const reviewRes = await github.createPullRequestReview(owner, repoName, run.prNumber, {
        body: formatPrReviewGithubBody({ run, verdict }),
        event:
          verdict.verdict === 'approve'
            ? 'APPROVE'
            : verdict.verdict === 'request_changes'
              ? 'REQUEST_CHANGES'
              : 'COMMENT',
      });
      commentUrl = reviewRes.htmlUrl;
      if (reviewRes.downgraded) {
        githubNote =
          ' (posted as a comment: GitHub does not allow approving or requesting changes on your own PR)';
      }
    } catch (err) {
      githubNote = ` (GitHub review not posted: ${err instanceof Error ? err.message : String(err)})`;
    }

    const reviewedDetails: ShipPipelineDetails = {
      ...details,
      prHeadSha: headSha ?? details.prHeadSha ?? null,
      reviewSessionId: reviewSession.id,
      reviewVerdict: verdict.verdict,
      reviewSummary: verdict.summary,
      reviewBlockingIssues: verdict.blockingIssues,
      reviewCommentUrl: commentUrl,
      // Only stamp the head when we are clearing it to merge; blocking verdicts
      // leave it unset so the post-fix head gets re-reviewed.
      reviewedHeadSha:
        verdict.verdict === 'request_changes' || !headSha ? null : headSha,
      updatedAt: nowIso,
    };

    await this.postChatSummary(
      session.id,
      formatPrReviewMessage({
        run,
        verdict,
        reviewSessionId: reviewSession.id,
        commentUrl,
      }) + githubNote,
    );

    if (verdict.verdict !== 'request_changes') {
      return this.advanceAfterReview(run, session, policy, reviewedDetails);
    }

    // Requested changes -> automated fix loop on the main session.
    if (run.reviewFixAttempts >= policy.maxReviewFixAttempts) {
      const reason = `PR review requested changes on PR #${run.prNumber} after exhausting ${policy.maxReviewFixAttempts} automated fix attempt(s)`;
      if (policy.mode === 'pr_only') {
        const completed =
          (await this.deps.shipStore.update(run.id, {
            status: 'completed',
            pipelineDetails: reviewedDetails,
            lastError: `${reason}; PR left open for manual follow-up`,
          })) ?? run;
        await this.deps.sessionStore.update(session.id, { status: 'idle', phase: 'qa' });
        this.emitShipUpdated(completed, reason);
        return completed;
      }
      return this.failRun(run, session, reason, run.ciStatus, reviewedDetails);
    }

    return this.dispatchPrReviewFixTurn(run, session, policy, {
      baseBranch,
      details: reviewedDetails,
      summary: verdict.summary,
      blockingIssues: verdict.blockingIssues,
    });
  }

  private async resolveReviewBlockingIssues(
    run: ShipRunDto,
    details: ShipPipelineDetails,
  ): Promise<string[]> {
    if (details.reviewBlockingIssues && details.reviewBlockingIssues.length > 0) {
      return details.reviewBlockingIssues;
    }
    const reviewSessionId = run.reviewSessionId ?? details.reviewSessionId ?? null;
    if (reviewSessionId) {
      const messages = await this.deps.sessionStore.listMessages(reviewSessionId);
      const lastAssistant = [...messages]
        .reverse()
        .find((m) => m.role === 'assistant' && m.content.trim().length > 0);
      if (lastAssistant) {
        const parsed = parsePrReviewVerdict(lastAssistant.content);
        if (parsed.blockingIssues.length > 0) {
          return parsed.blockingIssues;
        }
      }
    }
    return [details.reviewSummary || 'Address the blocking issues raised in PR review.'];
  }

  private async dispatchPrReviewFixTurn(
    run: ShipRunDto,
    session: SessionDto,
    policy: ShipPolicy,
    params: {
      baseBranch: string;
      details: ShipPipelineDetails;
      summary: string;
      blockingIssues: string[];
    },
  ): Promise<ShipRunDto> {
    const nextAttempts = run.reviewFixAttempts + 1;
    const fixing =
      (await this.deps.shipStore.update(run.id, {
        status: 'pr_review_fixing',
        reviewFixAttempts: nextAttempts,
        pipelineDetails: params.details,
        lastError: `PR review requested changes; dispatching fix attempt ${nextAttempts}/${policy.maxReviewFixAttempts}`,
      })) ?? run;

    this.emitShipUpdated(
      fixing,
      `PR review requested changes; dispatching fix attempt ${nextAttempts}/${policy.maxReviewFixAttempts}.`,
    );

    await this.deps.sessionStore.update(session.id, {
      mode: 'autopilot',
      phase: 'ship',
      consecutiveFailures: nextAttempts === 1 ? 0 : nextAttempts,
    });

    const fixPrompt = formatPrReviewFixPrompt({
      prNumber: run.prNumber!,
      branchName: run.branchName,
      baseBranch: params.baseBranch,
      attempt: nextAttempts,
      maxAttempts: policy.maxReviewFixAttempts,
      summary: params.summary,
      blockingIssues: params.blockingIssues,
    });

    try {
      await this.deps.sessionOrchestrator.sendMessage(session.id, { content: fixPrompt });
    } catch (err) {
      return this.failRun(
        fixing,
        session,
        `Could not dispatch PR review fix turn: ${err instanceof Error ? err.message : String(err)}`,
        fixing.ciStatus,
        params.details,
      );
    }

    return fixing;
  }

  /**
   * Advances a run whose review cleared: `completed` for `pr_only`, otherwise
   * `merging`.
   */
  private async advanceAfterReview(
    run: ShipRunDto,
    session: SessionDto,
    policy: ShipPolicy,
    details: ShipPipelineDetails,
  ): Promise<ShipRunDto> {
    if (policy.mode === 'pr_only') {
      const completed =
        (await this.deps.shipStore.update(run.id, {
          status: 'completed',
          pipelineDetails: details,
          lastError: null,
        })) ?? run;
      await this.deps.sessionStore.update(session.id, { status: 'idle', phase: 'qa' });
      this.emitShipUpdated(completed, `PR #${run.prNumber} review cleared; ready for review.`);
      await this.postChatSummary(session.id, formatPrReadyMessage(completed));
      await this.notifyPush(session, {
        title: `PR #${run.prNumber} reviewed: ${session.title}`,
        body: completed.prUrl ?? `PR #${run.prNumber} cleared automated review.`,
      });
      return completed;
    }

    const merging =
      (await this.deps.shipStore.update(run.id, {
        status: 'merging',
        pipelineDetails: details,
        lastError: null,
      })) ?? run;
    this.emitShipUpdated(merging, `PR #${run.prNumber} review cleared; merging pull request.`);
    return merging;
  }

  /**
   * Waits for the main session's review-fix turn, pushes the resulting commits,
   * and returns the run to CI (when required) or a fresh review pass.
   */
  private async handlePrReviewFixingState(
    run: ShipRunDto,
    session: SessionDto,
    repo: RepoDto,
    policy: ShipPolicy,
    worktreePath: string,
  ): Promise<ShipRunDto> {
    if (session.status === 'running' || session.status === 'queued') {
      return run;
    }

    if (session.status === 'error') {
      if (run.reviewFixAttempts >= policy.maxReviewFixAttempts) {
        return this.failRun(
          run,
          session,
          `PR review fix attempt ${run.reviewFixAttempts}/${policy.maxReviewFixAttempts} failed`,
        );
      }
      // Retry the fix turn directly from the existing review findings without
      // returning to pr_reviewing on stale reviewSessionId (which would post a duplicate GitHub review).
      const details = normalizePipelineDetails(run.pipelineDetails);
      const baseBranch = policy.defaultBaseBranch || repo.defaultBranch || 'main';
      const blockingIssues = await this.resolveReviewBlockingIssues(run, details);
      return this.dispatchPrReviewFixTurn(run, session, policy, {
        baseBranch,
        details,
        summary: details.reviewSummary ?? 'PR review requested changes.',
        blockingIssues,
      });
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
      prTitle: `fix: PR review fix attempt ${run.reviewFixAttempts}`,
    });

    if (pushRes.exitCode !== 0) {
      const errText =
        pushRes.error || pushRes.stderr.trim() || `git push exited with code ${pushRes.exitCode}`;
      return this.failRun(run, session, `Failed to push review fix: ${errText}`);
    }

    await this.deps.sessionStore.update(session.id, { phase: 'ship', status: 'shipping' });

    const details = normalizePipelineDetails(run.pipelineDetails);
    const reReviewDetails: ShipPipelineDetails = {
      ...details,
      // Detach the reviewer so the next review pass reads a fresh turn instead
      // of re-parsing the previous round's verdict.
      reviewSessionId: null,
      reviewedHeadSha: null,
      updatedAt: this.getNow().toISOString(),
    };

    const watching =
      (await this.deps.shipStore.update(run.id, {
        status: policy.requireCiPass
          ? 'ci_running'
          : this.resolveAfterCiStatus(policy, reReviewDetails),
        ...(policy.requireCiPass ? { ciStatus: 'pending' as CiStatus } : {}),
        reviewSessionId: null,
        pipelineDetails: reReviewDetails,
        lastError: null,
      })) ?? run;

    this.emitShipUpdated(
      watching,
      policy.requireCiPass
        ? `Pushed review fix ${run.reviewFixAttempts}; watching CI checks.`
        : `Pushed review fix ${run.reviewFixAttempts}; re-running PR review.`,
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
    const isFirstMerge = run.mergedAt === null;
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
      if (isFirstMerge && this.deps.onPrMerged) {
        try {
          await this.deps.onPrMerged(session, releasing);
        } catch (err) {
          this.deps.logger?.warn?.(
            `[ship] onPrMerged hook failed for run ${releasing.id}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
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

    await this.deps.sessionStore.update(session.id, { status: 'completed', phase: 'qa' });
    if (isFirstMerge && this.deps.onPrMerged) {
      try {
        await this.deps.onPrMerged(session, completed);
      } catch (err) {
        this.deps.logger?.warn?.(
          `[ship] onPrMerged hook failed for run ${completed.id}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    if (this.deps.onSessionCompleted) {
      try {
        await this.deps.onSessionCompleted(session, completed);
      } catch (err) {
        this.deps.logger?.warn?.(
          `[ship] onSessionCompleted hook failed for run ${completed.id}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    this.emitShipUpdated(completed, `PR #${run.prNumber} merged successfully.`);
    await this.postChatSummary(session.id, formatMergedMessage(completed));
    await this.notifyPush(session, {
      title: `PR #${run.prNumber} merged: ${session.title}`,
      body: completed.prUrl ?? `Branch ${run.branchName} merged.`,
    });
    return completed;
  }

  /**
   * Lists other active `releasing` ship runs for the same repository, ordered
   * deterministically (createdAt, then id) for per-repo release leader election.
   */
  private async listSameRepoReleasingRuns(run: ShipRunDto): Promise<ShipRunDto[]> {
    const session = await this.deps.sessionStore.getById(run.sessionId);
    if (!session?.repoId) return [];
    const active = await this.deps.shipStore.listActive();
    const candidates: ShipRunDto[] = [];
    for (const other of active) {
      if (other.id === run.id || other.status !== 'releasing') continue;
      const otherSession = await this.deps.sessionStore.getById(other.sessionId);
      if (otherSession?.repoId !== session.repoId) continue;
      candidates.push(other);
    }
    return candidates.sort(compareShipRunOrder);
  }

  /**
   * Clears queue/coalesce pointers on same-repo followers waiting on a run that
   * just failed or was cancelled, so they re-elect a leader and cut the
   * follow-up release themselves instead of failing with the leader.
   */
  private async unblockReleaseFollowers(failedRun: ShipRunDto): Promise<void> {
    const active = await this.deps.shipStore.listActive();
    for (const other of active) {
      if (other.id === failedRun.id || other.status !== 'releasing') continue;
      const details = normalizePipelineDetails(other.pipelineDetails);
      const pointsAtFailedRun =
        details.releaseQueuedBehindRunId === failedRun.id ||
        details.releaseCoalescedIntoRunId === failedRun.id;
      if (!pointsAtFailedRun) continue;
      await this.deps.shipStore.update(other.id, {
        pipelineDetails: {
          ...details,
          releaseWorkflowStatus: 'none',
          releaseQueuedBehindRunId: null,
          releaseQueuedBehindTag: null,
          releaseCoalescedIntoRunId: null,
          updatedAt: this.getNow().toISOString(),
        },
      });
    }
  }

  /**
   * Completes every coalesced follower run folded into the leader's release with
   * the leader's tag, resets their sessions, and notifies their owners.
   */
  private async completeCoalescedFollowers(
    leaderRun: ShipRunDto,
    leaderDetails: ShipPipelineDetails,
    repo: RepoDto,
    releaseTag: string,
    releaseUrl: string | null,
    releasePublished: boolean,
    releaseDraft: boolean,
    workflowState: ShipReleaseWorkflowState,
  ): Promise<void> {
    const coalescedIds = new Set(leaderDetails.releaseCoalescedFromRunIds ?? []);
    const active = await this.deps.shipStore.listActive();
    const followers: ShipRunDto[] = [];
    for (const other of active) {
      if (other.id === leaderRun.id || other.status !== 'releasing') continue;
      const otherDetails = normalizePipelineDetails(other.pipelineDetails);
      if (
        coalescedIds.has(other.id) ||
        otherDetails.releaseCoalescedIntoRunId === leaderRun.id
      ) {
        coalescedIds.add(other.id);
        followers.push(other);
      }
    }

    for (const follower of followers) {
      const followerDetails: ShipPipelineDetails = {
        ...normalizePipelineDetails(follower.pipelineDetails),
        releaseWorkflowStatus: workflowState,
        releasePublished,
        releaseDraft,
        releaseQueuedBehindRunId: null,
        releaseQueuedBehindTag: null,
        releaseSkipped: false,
        updatedAt: this.getNow().toISOString(),
      };
      const completedFollower =
        (await this.deps.shipStore.update(follower.id, {
          releaseTag,
          releaseUrl,
          pipelineDetails: followerDetails,
          status: 'completed',
          lastError: null,
        })) ?? follower;

      const followerSession = await this.deps.sessionStore.getById(follower.sessionId);
      if (!followerSession) continue;
      await this.deps.sessionStore.update(followerSession.id, { status: 'completed', phase: 'qa' });
      if (this.deps.onSessionCompleted) {
        try {
          await this.deps.onSessionCompleted(followerSession, completedFollower);
        } catch (err) {
          this.deps.logger?.warn?.(
            `[ship] onSessionCompleted hook failed for follower run ${completedFollower.id}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      this.emitShipUpdated(completedFollower, `Released ${releaseTag} (coalesced).`);
      await this.postChatSummary(
        followerSession.id,
        formatReleaseMessage(completedFollower, repo),
      );
      await this.notifyPush(followerSession, {
        title: `Released ${releaseTag}: ${repo.name}`,
        body: releaseUrl ?? `Release ${releaseTag} completed for ${repo.name}.`,
      });
    }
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
      let details = normalizePipelineDetails(run.pipelineDetails);

      // If this run was already folded into an in-flight leader's release, wait
      // silently for that release to finalize instead of dispatching or posting.
      if (
        details.releaseCoalescedIntoRunId &&
        details.releaseCoalescedIntoRunId !== run.id
      ) {
        const anchor = await this.deps.shipStore.getById(details.releaseCoalescedIntoRunId);
        if (anchor && anchor.status === 'releasing') {
          return run;
        }
        // Stale coalesce pointer (leader finished or vanished); clear and re-elect.
        details = {
          ...details,
          releaseCoalescedIntoRunId: null,
          releaseQueuedBehindRunId: null,
          releaseQueuedBehindTag: null,
        };
      }

      // Per-repo release lock: serialize concurrent releases on the same repo so
      // two ship runs never compute and push the same next semver tag at once.
      const sameRepoReleasing = await this.listSameRepoReleasingRuns(run);
      const taggedLeader = sameRepoReleasing.find((other) => other.releaseTag) ?? null;
      const untaggedOthers = sameRepoReleasing.filter((other) => !other.releaseTag);
      const earliestUntaggedOther = untaggedOthers[0] ?? null;
      const leader =
        taggedLeader ??
        (earliestUntaggedOther && compareShipRunOrder(earliestUntaggedOther, run) < 0
          ? earliestUntaggedOther
          : run);

      if (leader.id !== run.id) {
        // Follower: stay in `releasing` with no tag while the leader cuts its release.
        const leaderTag = leader.releaseTag ?? null;
        const alreadyWaiting =
          details.releaseWorkflowStatus === 'waiting_for_release' &&
          details.releaseQueuedBehindRunId === leader.id &&
          details.releaseQueuedBehindTag === leaderTag;
        if (alreadyWaiting) {
          return run;
        }
        const waitingDetails: ShipPipelineDetails = {
          ...details,
          releaseWorkflowStatus: 'waiting_for_release',
          releaseQueuedBehindRunId: leader.id,
          releaseQueuedBehindTag: leaderTag,
          releaseCoalescedFromRunIds: [],
          updatedAt: this.getNow().toISOString(),
        };
        const waiting =
          (await this.deps.shipStore.update(run.id, {
            pipelineDetails: waitingDetails,
          })) ?? run;
        this.emitShipUpdated(
          waiting,
          leaderTag
            ? `Waiting for release ${leaderTag} to finish before releasing.`
            : 'Waiting for an in-progress release on this repo to finish.',
        );
        await this.postChatSummary(
          session.id,
          leaderTag
            ? `Waiting for release \`${leaderTag}\` to finish before releasing.`
            : 'Waiting for an in-progress release on this repo to finish before releasing.',
        );
        return waiting;
      }

      // This run is the elected release leader for its repo. Clear any stale wait
      // pointers and record the coalesced batch of untagged same-repo followers,
      // whose merged commits are already on origin/<targetBranch>.
      const followers = untaggedOthers;
      const leaderDetails: ShipPipelineDetails = {
        ...details,
        releaseQueuedBehindRunId: null,
        releaseQueuedBehindTag: null,
        releaseCoalescedIntoRunId: null,
        releaseCoalescedFromRunIds: followers.map((f) => f.id),
        updatedAt: this.getNow().toISOString(),
      };
      await this.deps.shipStore.update(run.id, { pipelineDetails: leaderDetails });
      for (const follower of followers) {
        const followerDetails = normalizePipelineDetails(follower.pipelineDetails);
        if (followerDetails.releaseCoalescedIntoRunId === run.id) {
          continue; // Already marked; avoid duplicate chat notes on repeated ticks.
        }
        const markedFollower =
          (await this.deps.shipStore.update(follower.id, {
            pipelineDetails: {
              ...followerDetails,
              releaseCoalescedIntoRunId: run.id,
              releaseQueuedBehindRunId: null,
              releaseQueuedBehindTag: null,
              updatedAt: this.getNow().toISOString(),
            },
          })) ?? follower;
        const followerSession = await this.deps.sessionStore.getById(follower.sessionId);
        if (followerSession) {
          this.emitShipUpdated(
            markedFollower,
            'Coalesced into the release being cut now by another ship run on this repo.',
          );
          await this.postChatSummary(
            followerSession.id,
            'Your merged changes are included in the release being cut now by another ship run on this repo — no separate release is needed.',
          );
        }
      }

      let targetReleaseVersion: string | null =
        details.releaseTagStrategy !== 'bump'
          ? details.releaseRecoveryTag?.trim() || null
          : null;
      let replaceExistingTag = false;

      if (targetReleaseVersion) {
        try {
          const github = await this.getGitHubClient(repo);
          const { owner, repo: repoName } = parseGitHubOwnerRepo(repo.cloneUrl);
          const resolved = await this.resolveReleaseRecoveryTag(
            github,
            owner,
            repoName,
            targetReleaseVersion,
          );
          if (resolved.strategy === 'reuse' && resolved.recoveryTag) {
            targetReleaseVersion = resolved.recoveryTag;
            replaceExistingTag = true;
          } else {
            targetReleaseVersion = null;
            replaceExistingTag = false;
            if (resolved.fallbackNote) {
              await this.postChatSummary(session.id, resolved.fallbackNote);
            }
          }
        } catch {
          // Best-effort pre-check; still pass releaseVersion + replaceExistingTag
          replaceExistingTag = true;
        }
      }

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
        ...(targetReleaseVersion ? { releaseVersion: targetReleaseVersion } : {}),
        ...(replaceExistingTag ? { replaceExistingTag: true } : {}),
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
        // Spread the persisted leader details (carries releaseCoalescedFromRunIds
        // needed to complete coalesced followers in finalizeRelease).
        ...leaderDetails,
        releaseTargetSha,
        releaseTaggedAt,
        releaseWorkflowStatus: 'discovering',
        releaseWorkflowRuns: [],
        releasePublished: false,
        releaseDraft: false,
        releaseRecoveryTag: null,
        releaseTagStrategy: null,
        releaseRerunRequestedAt: null,
        releaseSkipped: false,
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
      ...(!details.releaseRerunRequestedAt && details.releaseTaggedAt
        ? { since: details.releaseTaggedAt }
        : {}),
      includeJobs: true,
    });
    const mappedRuns = mapWorkflowRuns(wf.runs);

    if (wf.status === 'pending') {
      const nextDetails: ShipPipelineDetails = {
        ...details,
        releaseWorkflowStatus: 'running',
        releaseWorkflowRuns: mappedRuns,
        releaseRerunRequestedAt: null,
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
      const rerunAtMs = details.releaseRerunRequestedAt
        ? Date.parse(details.releaseRerunRequestedAt)
        : NaN;
      const inRerunGrace =
        Number.isFinite(rerunAtMs) &&
        this.getNow().getTime() - rerunAtMs < this.releaseWorkflowDiscoveryGraceMs;
      const hasPostRerunFailure =
        Number.isFinite(rerunAtMs) &&
        wf.runs.some((r) => {
          const updatedMs = r.updatedAt ? Date.parse(r.updatedAt) : NaN;
          return Number.isFinite(updatedMs) && updatedMs > rerunAtMs;
        });

      if (inRerunGrace && !hasPostRerunFailure) {
        if (details.releaseWorkflowStatus !== 'discovering') {
          const nextDetails: ShipPipelineDetails = {
            ...details,
            releaseWorkflowStatus: 'discovering',
            updatedAt: this.getNow().toISOString(),
          };
          const updated =
            (await this.deps.shipStore.update(run.id, {
              pipelineDetails: nextDetails,
            })) ?? run;
          this.emitShipUpdated(updated, `Waiting for re-run release workflow for ${run.releaseTag}...`);
          return updated;
        }
        return run;
      }

      const nextDetails: ShipPipelineDetails = {
        ...details,
        releaseWorkflowStatus: 'failing',
        releaseWorkflowRuns: mappedRuns,
        releaseRerunRequestedAt: null,
        updatedAt: this.getNow().toISOString(),
      };
      const reason = formatReleaseFailureReason(run.releaseTag, mappedRuns);
      return this.failRun(run, session, reason, undefined, nextDetails);
    }

    if (wf.status === 'none') {
      const taggedAtStr = details.releaseRerunRequestedAt ?? details.releaseTaggedAt ?? run.updatedAt;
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
      releaseRerunRequestedAt: null,
      releaseSkipped: false,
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

    await this.deps.sessionStore.update(session.id, { status: 'completed', phase: 'qa' });
    if (this.deps.onSessionCompleted) {
      try {
        await this.deps.onSessionCompleted(session, completed);
      } catch (err) {
        this.deps.logger?.warn?.(
          `[ship] onSessionCompleted hook failed for run ${completed.id}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    this.emitShipUpdated(completed, `Released ${releaseTag}.`);
    await this.postChatSummary(session.id, formatReleaseMessage(completed, repo));
    await this.notifyPush(session, {
      title: `Released ${releaseTag}: ${repo.name}`,
      body: releaseUrl ?? `Release ${releaseTag} completed for ${repo.name}.`,
    });

    // Complete any same-repo follower runs coalesced into this release. Failures
    // here are non-fatal: followers stay active and re-elect a leader on the
    // next tick, cutting their own follow-up release.
    try {
      await this.completeCoalescedFollowers(
        run,
        details,
        repo,
        releaseTag,
        releaseUrl,
        releasePublished,
        releaseDraft,
        workflowState,
      );
    } catch (err) {
      this.deps.logger?.warn?.(
        `[ship] completeCoalescedFollowers failed for run ${run.id}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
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
    // A failed releasing run must not strand same-repo followers: clear their
    // wait/coalesce pointers so they re-elect a leader and cut a follow-up.
    if (run.status === 'releasing') {
      try {
        await this.unblockReleaseFollowers(run);
      } catch {
        // Best-effort: followers re-elect on their own tick if this fails.
      }
    }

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
      reviewFixAttempts: run.reviewFixAttempts,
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
