import type { ShipPipelineJob, ShipWorkflowStep } from '@agentmesh/shared';

export interface GitHubOwnerRepo {
  owner: string;
  repo: string;
}

export interface PullRequestStatus {
  state: 'open' | 'closed';
  merged: boolean;
  mergeable: boolean | null;
  mergeableState: string;
  headSha: string;
  headRef: string;
  baseRef: string;
  title: string;
  htmlUrl: string;
}

export interface CheckRunSummary {
  name: string;
  status: string;
  conclusion: string | null;
  detailsUrl: string | null;
  jobId?: number;
  startedAt?: string | null;
  completedAt?: string | null;
  workflowName?: string | null;
  steps?: ShipWorkflowStep[];
}

export type CheckRunsRollupState = 'pending' | 'success' | 'failure';

export interface CheckRunsRollup {
  rollup: CheckRunsRollupState;
  checks: CheckRunSummary[];
}

export type MergePullRequestResult =
  | {
      outcome: 'merged';
      sha: string | null;
      message: string;
    }
  | {
      outcome: 'branch_behind';
      status: number;
      message: string;
    }
  | {
      outcome: 'checks_in_progress';
      status: number;
      message: string;
    }
  | {
      outcome: 'merge_conflict';
      status: number;
      message: string;
    }
  | {
      outcome: 'failed';
      status: number;
      message: string;
    };

export type UpdatePullRequestBranchResult =
  | {
      outcome: 'updated';
      message: string;
      url?: string;
    }
  | {
      outcome: 'merge_conflict';
      status: number;
      message: string;
    }
  | {
      outcome: 'failed';
      status: number;
      message: string;
    };

export interface GitHubReleaseResult {
  id: number;
  tagName: string;
  htmlUrl: string;
  name: string;
  draft: boolean;
  prerelease: boolean;
}

export interface ReleaseWorkflowRunSummary {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  htmlUrl: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
  jobs?: ShipPipelineJob[];
}

export interface ReleaseWorkflowStatusOptions {
  headSha?: string;
  since?: string;
  includeJobs?: boolean;
}

export interface CommitWorkflowJobsLookup {
  byJobId: Map<number, ShipPipelineJob>;
  byName: Map<string, ShipPipelineJob>;
}

export interface ReleaseWorkflowStatus {
  status: 'none' | 'pending' | 'success' | 'failure';
  runs: ReleaseWorkflowRunSummary[];
}

export interface MergePullRequestOptions {
  mergeMethod?: 'squash' | 'merge' | 'rebase';
  commitTitle?: string;
  commitMessage?: string;
}

/** GitHub PR review events. `COMMENT` is the only one allowed on your own PR. */
export type PullRequestReviewEvent = 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES';

export interface CreatePullRequestReviewOptions {
  body: string;
  event?: PullRequestReviewEvent;
}

export interface CreatePullRequestReviewResult {
  /** The event actually posted; differs from the request when self-review forced `COMMENT`. */
  event: PullRequestReviewEvent;
  /** Set when GitHub rejected the requested event and we fell back to `COMMENT`. */
  downgraded: boolean;
  reviewId: number | null;
  htmlUrl: string | null;
  state: string | null;
}

export interface GitHubClientOptions {
  pat: string;
  apiBaseUrl?: string;
  fetchFn?: typeof fetch;
}

export class GitHubApiError extends Error {
  readonly status: number;
  readonly responseBody: string;

  constructor(message: string, status: number, responseBody = '') {
    super(message);
    this.name = 'GitHubApiError';
    this.status = status;
    this.responseBody = responseBody;
  }
}

const DEFAULT_API_BASE_URL = 'https://api.github.com';
const DEFAULT_MAX_LOG_BYTES = 8 * 1024;

const FAILING_CONCLUSIONS = new Set([
  'failure',
  'timed_out',
  'cancelled',
  'action_required',
  'startup_failure',
  'stale',
]);

/**
 * Parses a GitHub repository clone URL into `{ owner, repo }`.
 * Supports HTTPS (`https://github.com/owner/repo.git`), SSH (`git@github.com:owner/repo.git`),
 * and `ssh://git@github.com/owner/repo.git` URLs.
 */
export function parseGitHubOwnerRepo(cloneUrl: string): GitHubOwnerRepo {
  const trimmed = cloneUrl.trim().replace(/\/+$/, '');
  if (!trimmed) {
    throw new Error('GitHub clone URL must not be empty');
  }

  let pathPart: string | null = null;

  // SCP-style SSH: git@github.com:owner/repo(.git)
  const scpMatch = /^[^@\s]+@[^:\s]+:(.+)$/.exec(trimmed);
  if (scpMatch?.[1]) {
    pathPart = scpMatch[1];
  } else {
    try {
      const parsed = new URL(trimmed);
      if (
        parsed.protocol === 'https:' ||
        parsed.protocol === 'http:' ||
        parsed.protocol === 'ssh:'
      ) {
        pathPart = parsed.pathname.replace(/^\/+/, '');
      }
    } catch {
      pathPart = null;
    }
  }

  if (!pathPart) {
    throw new Error(`Unsupported GitHub clone URL: "${cloneUrl}"`);
  }

  const normalized = pathPart.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/i, '');
  const segments = normalized.split('/').filter((s) => s.length > 0);
  if (segments.length < 2) {
    throw new Error(`Could not parse GitHub owner/repo from URL: "${cloneUrl}"`);
  }

  const owner = segments[0]!;
  const repo = segments[1]!;
  if (!/^[a-zA-Z0-9._-]+$/.test(owner) || !/^[a-zA-Z0-9._-]+$/.test(repo)) {
    throw new Error(`Invalid GitHub owner/repo parsed from URL: "${cloneUrl}"`);
  }

  return { owner, repo };
}

const FAILURE_LOG_MARKER =
  /(Failed Tests\b|\bFAIL\s+\S|AssertionError\b|TypeError\b|ReferenceError\b|SyntaxError\b|##\[error\]|Error:\s+ENOTEMPTY|\bERR_[A-Z_]+\b|Process completed with exit code [1-9])/;

function extractFailureLogExcerpt(text: string, maxBytes: number): string {
  const fullBuf = Buffer.from(text, 'utf8');
  if (fullBuf.byteLength <= maxBytes) {
    return text;
  }

  const lines = text.split('\n');
  const ranges: Array<[number, number]> = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (!FAILURE_LOG_MARKER.test(lines[i]!)) continue;
    const start = Math.max(0, i - 2);
    const end = Math.min(lines.length - 1, i + 8);
    const prev = ranges[ranges.length - 1];
    if (prev && start <= prev[1] + 1) {
      prev[1] = Math.max(prev[1], end);
    } else {
      ranges.push([start, end]);
    }
  }

  if (ranges.length === 0) {
    return tailUtf8Bytes(text, maxBytes);
  }

  const failureChunks = ranges.map(([start, end]) => lines.slice(start, end + 1).join('\n'));
  const failureHeader = '...[extracted failure excerpts]...\n';
  const tailBudget = Math.floor(maxBytes * 0.35);
  const failureBudget = Math.max(0, maxBytes - tailBudget - Buffer.byteLength('\n\n', 'utf8'));
  const rawFailureText = `${failureHeader}${failureChunks.join('\n...\n')}`;
  const failureBuf = Buffer.from(rawFailureText, 'utf8');
  const failurePart =
    failureBuf.byteLength <= failureBudget
      ? rawFailureText
      : `${failureBuf.subarray(0, Math.max(0, failureBudget - 15)).toString('utf8')}\n...[truncated]`;

  const remainingForTail = Math.max(
    0,
    maxBytes - Buffer.byteLength(failurePart, 'utf8') - Buffer.byteLength('\n\n', 'utf8'),
  );
  if (remainingForTail < 128) {
    return failurePart;
  }
  const tailPart = tailUtf8Bytes(text, remainingForTail);
  return `${failurePart}\n\n${tailPart}`;
}

function tailUtf8Bytes(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.byteLength <= maxBytes) {
    return text;
  }
  const prefix = '...[earlier logs truncated]...\n';
  const prefixBytes = Buffer.byteLength(prefix, 'utf8');
  const keepBytes = Math.max(0, maxBytes - prefixBytes);
  const sliced = buf.subarray(buf.byteLength - keepBytes).toString('utf8');
  return `${prefix}${sliced}`;
}

function extractJobId(detailsUrl: string | null, rawId: unknown): number | undefined {
  if (detailsUrl) {
    const match = /\/jobs?\/(\d+)(?:[/?#]|$)/.exec(detailsUrl);
    if (match?.[1]) {
      const parsed = Number.parseInt(match[1], 10);
      if (Number.isInteger(parsed) && parsed > 0) {
        return parsed;
      }
    }
  }
  if (typeof rawId === 'number' && Number.isInteger(rawId) && rawId > 0) {
    return rawId;
  }
  return undefined;
}

function classifyMergeError(
  status: number,
  message: string,
): 'branch_behind' | 'checks_in_progress' | 'merge_conflict' | 'failed' {
  const lower = message.toLowerCase();

  if (
    (status === 405 || status === 422) &&
    (lower.includes('out of date') ||
      lower.includes('out-of-date') ||
      lower.includes('must be up to date') ||
      lower.includes('not up to date') ||
      lower.includes('branch is behind') ||
      lower.includes('base branch was modified'))
  ) {
    return 'branch_behind';
  }

  // Preserve v2 fix: GitHub returns HTTP 405 while required status checks are still running/pending
  if (
    status === 405 &&
    (lower.includes('checks in progress') ||
      lower.includes('check in progress') ||
      lower.includes('checks are still in progress') ||
      lower.includes('required status check') ||
      lower.includes('status check') ||
      lower.includes('waiting for status') ||
      lower.includes('pending') ||
      lower.includes('expected'))
  ) {
    return 'checks_in_progress';
  }

  if (
    status === 409 &&
    (lower.includes('head branch was modified') || lower.includes('does not match'))
  ) {
    return 'checks_in_progress';
  }

  if (
    status === 409 ||
    (status === 405 &&
      (lower.includes('not mergeable') ||
        lower.includes('merge conflict') ||
        lower.includes('conflict') ||
        lower.includes('cannot be merged')))
  ) {
    return 'merge_conflict';
  }

  return 'failed';
}

export class GitHubClient {
  private readonly pat: string;
  private readonly apiBaseUrl: string;
  private readonly fetchFn: typeof fetch;

  constructor(options: GitHubClientOptions) {
    if (!options.pat || !options.pat.trim()) {
      throw new Error('GitHub PAT is required');
    }
    this.pat = options.pat.trim();
    this.apiBaseUrl = (options.apiBaseUrl ?? DEFAULT_API_BASE_URL).replace(/\/+$/, '');
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
  }

  private buildHeaders(extra?: Record<string, string>): Record<string, string> {
    return {
      Authorization: `Bearer ${this.pat}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'AgentMesh-v3',
      ...extra,
    };
  }

  private async requestJson<T>(
    method: string,
    apiPath: string,
    body?: unknown,
  ): Promise<{ status: number; data: T }> {
    const res = await this.fetchFn(`${this.apiBaseUrl}${apiPath}`, {
      method,
      headers: this.buildHeaders(body !== undefined ? { 'Content-Type': 'application/json' } : undefined),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

    const text = await res.text();
    let parsed: unknown = null;
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { message: text };
      }
    }

    if (!res.ok) {
      const msg =
        parsed && typeof parsed === 'object' && 'message' in parsed && typeof parsed.message === 'string'
          ? parsed.message
          : `GitHub API ${method} ${apiPath} failed with status ${res.status}`;
      throw new GitHubApiError(msg, res.status, text);
    }

    return { status: res.status, data: parsed as T };
  }

  async getPullRequestStatus(
    owner: string,
    repo: string,
    prNumber: number,
  ): Promise<PullRequestStatus> {
    const { data } = await this.requestJson<{
      state: 'open' | 'closed';
      merged?: boolean;
      mergeable?: boolean | null;
      mergeable_state?: string;
      head?: { sha?: string; ref?: string };
      base?: { ref?: string };
      title?: string;
      html_url?: string;
    }>('GET', `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${prNumber}`);

    return {
      state: data.state === 'closed' ? 'closed' : 'open',
      merged: Boolean(data.merged),
      mergeable: data.mergeable ?? null,
      mergeableState: data.mergeable_state ?? 'unknown',
      headSha: data.head?.sha ?? '',
      headRef: data.head?.ref ?? '',
      baseRef: data.base?.ref ?? '',
      title: data.title ?? '',
      htmlUrl: data.html_url ?? '',
    };
  }

  async getCheckRunsRollup(
    owner: string,
    repo: string,
    headSha: string,
  ): Promise<CheckRunsRollup> {
    const { data } = await this.requestJson<{
      total_count?: number;
      check_runs?: Array<{
        id?: number;
        name?: string;
        status?: string;
        conclusion?: string | null;
        details_url?: string | null;
        html_url?: string | null;
        started_at?: string | null;
        completed_at?: string | null;
      }>;
    }>(
      'GET',
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(headSha)}/check-runs?per_page=100`,
    );

    const rawRuns = data.check_runs ?? [];
    const checks: CheckRunSummary[] = rawRuns.map((run) => {
      const detailsUrl = run.details_url ?? run.html_url ?? null;
      const jobId = extractJobId(detailsUrl, run.id);
      return {
        name: run.name ?? 'unknown-check',
        status: run.status ?? 'queued',
        conclusion: run.conclusion ?? null,
        detailsUrl,
        ...(jobId !== undefined ? { jobId } : {}),
        startedAt: run.started_at ?? null,
        completedAt: run.completed_at ?? null,
      };
    });

    if (checks.length === 0) {
      return { rollup: 'pending', checks };
    }

    const hasPending = checks.some((c) => c.status !== 'completed');
    if (hasPending) {
      return { rollup: 'pending', checks };
    }

    const hasFailure = checks.some(
      (c) => c.conclusion !== null && FAILING_CONCLUSIONS.has(c.conclusion),
    );
    if (hasFailure) {
      return { rollup: 'failure', checks };
    }

    return { rollup: 'success', checks };
  }

  async getFailedJobLogs(
    owner: string,
    repo: string,
    jobId: number,
    maxBytes = DEFAULT_MAX_LOG_BYTES,
  ): Promise<string> {
    const res = await this.fetchFn(
      `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/jobs/${jobId}/logs`,
      {
        method: 'GET',
        headers: this.buildHeaders(),
        redirect: 'follow',
      },
    );

    const text = await res.text();
    if (!res.ok) {
      throw new GitHubApiError(
        `Failed to fetch logs for job ${jobId} (HTTP ${res.status})`,
        res.status,
        text,
      );
    }

    return extractFailureLogExcerpt(text, maxBytes);
  }

  /**
   * Posts a pull request review. GitHub rejects `APPROVE` / `REQUEST_CHANGES`
   * with HTTP 422 when the authenticated user authored the PR (self-review), so
   * we retry once with `COMMENT` and report the downgrade rather than failing
   * the ship run over a cosmetic limitation.
   */
  async createPullRequestReview(
    owner: string,
    repo: string,
    prNumber: number,
    options: CreatePullRequestReviewOptions,
  ): Promise<CreatePullRequestReviewResult> {
    const requestedEvent = options.event ?? 'COMMENT';
    const apiPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${prNumber}/reviews`;

    const post = async (event: PullRequestReviewEvent) => {
      const res = await this.fetchFn(`${this.apiBaseUrl}${apiPath}`, {
        method: 'POST',
        headers: this.buildHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ body: options.body, event }),
      });
      const text = await res.text();
      let parsed: {
        id?: number;
        html_url?: string;
        state?: string;
        message?: string;
      } = {};
      if (text.length > 0) {
        try {
          parsed = JSON.parse(text) as typeof parsed;
        } catch {
          parsed = { message: text };
        }
      }
      return { res, parsed };
    };

    const first = await post(requestedEvent);
    if (first.res.ok) {
      return {
        event: requestedEvent,
        downgraded: false,
        reviewId: first.parsed.id ?? null,
        htmlUrl: first.parsed.html_url ?? null,
        state: first.parsed.state ?? null,
      };
    }

    // Self-review on your own PR: retry as a plain comment.
    if (first.res.status === 422 && requestedEvent !== 'COMMENT') {
      const fallback = await post('COMMENT');
      if (fallback.res.ok) {
        return {
          event: 'COMMENT',
          downgraded: true,
          reviewId: fallback.parsed.id ?? null,
          htmlUrl: fallback.parsed.html_url ?? null,
          state: fallback.parsed.state ?? null,
        };
      }
    }

    throw new GitHubApiError(
      first.parsed.message ??
        `GitHub API POST ${apiPath} failed with status ${first.res.status}`,
      first.res.status,
      '',
    );
  }

  async mergePullRequest(
    owner: string,
    repo: string,
    prNumber: number,
    sha?: string,
    options: MergePullRequestOptions = {},
  ): Promise<MergePullRequestResult> {
    const body: Record<string, unknown> = {
      merge_method: options.mergeMethod ?? 'squash',
    };
    if (sha) {
      body.sha = sha;
    }
    if (options.commitTitle) {
      body.commit_title = options.commitTitle;
    }
    if (options.commitMessage) {
      body.commit_message = options.commitMessage;
    }

    const res = await this.fetchFn(
      `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${prNumber}/merge`,
      {
        method: 'PUT',
        headers: this.buildHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(body),
      },
    );

    const text = await res.text();
    let parsed: { sha?: string; merged?: boolean; message?: string } = {};
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text) as { sha?: string; merged?: boolean; message?: string };
      } catch {
        parsed = { message: text };
      }
    }

    const message = parsed.message ?? (res.ok ? 'Pull Request successfully merged' : `HTTP ${res.status}`);

    if (res.ok) {
      return {
        outcome: 'merged',
        sha: parsed.sha ?? null,
        message,
      };
    }

    const classification = classifyMergeError(res.status, message);
    return {
      outcome: classification,
      status: res.status,
      message,
    };
  }

  async updatePullRequestBranch(
    owner: string,
    repo: string,
    prNumber: number,
    expectedHeadSha?: string,
  ): Promise<UpdatePullRequestBranchResult> {
    const body = expectedHeadSha ? { expected_head_sha: expectedHeadSha } : {};

    const res = await this.fetchFn(
      `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${prNumber}/update-branch`,
      {
        method: 'PUT',
        headers: this.buildHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(body),
      },
    );

    const text = await res.text();
    let parsed: { message?: string; url?: string } = {};
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text) as { message?: string; url?: string };
      } catch {
        parsed = { message: text };
      }
    }

    const message =
      parsed.message ?? (res.ok ? 'Updating pull request branch.' : `HTTP ${res.status}`);

    if (res.ok) {
      return {
        outcome: 'updated',
        message,
        ...(parsed.url ? { url: parsed.url } : {}),
      };
    }

    const lower = message.toLowerCase();
    if (
      res.status === 409 ||
      (res.status === 422 &&
        (lower.includes('conflict') ||
          lower.includes('cannot be merged') ||
          lower.includes('unable to merge')))
    ) {
      return {
        outcome: 'merge_conflict',
        status: res.status,
        message,
      };
    }

    return {
      outcome: 'failed',
      status: res.status,
      message,
    };
  }

  async deleteBranch(owner: string, repo: string, branchName: string): Promise<boolean> {
    const encodedRef = branchName
      .split('/')
      .map((seg) => encodeURIComponent(seg))
      .join('/');
    const res = await this.fetchFn(
      `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/refs/heads/${encodedRef}`,
      {
        method: 'DELETE',
        headers: this.buildHeaders(),
      },
    );
    if (res.ok) {
      return true;
    }
    if (res.status === 404 || res.status === 422) {
      return false;
    }
    const text = await res.text();
    throw new GitHubApiError(
      `Failed to delete branch ${branchName} (HTTP ${res.status})`,
      res.status,
      text,
    );
  }

  async areImmutableReleasesEnabled(owner: string, repo: string): Promise<boolean> {
    try {
      const { data } = await this.requestJson<{ enabled?: boolean }>(
        'GET',
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/immutable-releases`,
      );
      return Boolean(data?.enabled);
    } catch {
      return false;
    }
  }

  async createGitHubRelease(
    owner: string,
    repo: string,
    tagName: string,
    targetCommitish?: string,
    notes?: string,
    options?: { draft?: boolean },
  ): Promise<GitHubReleaseResult> {
    const body: Record<string, unknown> = {
      tag_name: tagName,
      name: tagName,
    };
    if (options?.draft) {
      body.draft = true;
    }
    if (targetCommitish) {
      body.target_commitish = targetCommitish;
    }
    if (notes && notes.trim().length > 0) {
      body.body = notes;
      body.generate_release_notes = false;
    } else {
      body.generate_release_notes = true;
    }

    const { data } = await this.requestJson<{
      id: number;
      tag_name: string;
      html_url: string;
      name?: string;
      draft?: boolean;
      prerelease?: boolean;
    }>('POST', `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases`, body);

    return {
      id: data.id,
      tagName: data.tag_name,
      htmlUrl: data.html_url,
      name: data.name ?? data.tag_name,
      draft: Boolean(data.draft),
      prerelease: Boolean(data.prerelease),
    };
  }

  async getWorkflowRunJobs(
    owner: string,
    repo: string,
    runId: number,
    workflowName?: string,
  ): Promise<ShipPipelineJob[]> {
    const { data } = await this.requestJson<{
      jobs?: Array<{
        id?: number;
        name?: string;
        workflow_name?: string | null;
        status?: string;
        conclusion?: string | null;
        html_url?: string | null;
        started_at?: string | null;
        completed_at?: string | null;
        steps?: Array<{
          number?: number;
          name?: string;
          status?: string;
          conclusion?: string | null;
          started_at?: string | null;
          completed_at?: string | null;
        }>;
      }>;
    }>(
      'GET',
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs/${runId}/jobs?per_page=100`,
    );

    return (data.jobs ?? []).map((job) => {
      const steps: ShipWorkflowStep[] = (job.steps ?? [])
        .filter((s) => typeof s.number === 'number' && Number.isInteger(s.number) && s.number > 0)
        .map((s) => ({
          number: s.number!,
          name: s.name ?? `Step ${s.number}`,
          status: s.status ?? 'queued',
          conclusion: s.conclusion ?? null,
          startedAt: s.started_at ?? null,
          completedAt: s.completed_at ?? null,
        }));

      return {
        ...(typeof job.id === 'number' && Number.isInteger(job.id) && job.id > 0
          ? { id: job.id }
          : {}),
        name: job.name ?? 'job',
        workflowName: job.workflow_name ?? workflowName ?? null,
        status: job.status ?? 'queued',
        conclusion: job.conclusion ?? null,
        detailsUrl: job.html_url ?? null,
        startedAt: job.started_at ?? null,
        completedAt: job.completed_at ?? null,
        steps,
      };
    });
  }

  async getCommitWorkflowJobs(
    owner: string,
    repo: string,
    headSha: string,
  ): Promise<CommitWorkflowJobsLookup> {
    const byJobId = new Map<number, ShipPipelineJob>();
    const byName = new Map<string, ShipPipelineJob>();

    const { data } = await this.requestJson<{
      workflow_runs?: Array<{
        id: number;
        name?: string | null;
      }>;
    }>(
      'GET',
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs?head_sha=${encodeURIComponent(headSha)}&per_page=20`,
    );

    const runs = (data.workflow_runs ?? []).slice(0, 5);
    for (const run of runs) {
      try {
        const jobs = await this.getWorkflowRunJobs(
          owner,
          repo,
          run.id,
          run.name ?? undefined,
        );
        for (const job of jobs) {
          if (job.id !== undefined) {
            byJobId.set(job.id, job);
          }
          if (!byName.has(job.name)) {
            byName.set(job.name, job);
          }
        }
      } catch {
        // Best-effort enrichment per workflow run
      }
    }

    return { byJobId, byName };
  }

  async getReleaseByTag(
    owner: string,
    repo: string,
    tagName: string,
  ): Promise<GitHubReleaseResult | null> {
    try {
      const { data } = await this.requestJson<{
        id: number;
        tag_name: string;
        html_url: string;
        name?: string;
        draft?: boolean;
        prerelease?: boolean;
      }>(
        'GET',
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases/tags/${encodeURIComponent(tagName)}`,
      );
      return {
        id: data.id,
        tagName: data.tag_name,
        htmlUrl: data.html_url,
        name: data.name ?? data.tag_name,
        draft: Boolean(data.draft),
        prerelease: Boolean(data.prerelease),
      };
    } catch (err) {
      if (err instanceof GitHubApiError && err.status === 404) {
        return null;
      }
      throw err;
    }
  }

  async getReleaseWorkflowStatus(
    owner: string,
    repo: string,
    tagName: string,
    options: ReleaseWorkflowStatusOptions = {},
  ): Promise<ReleaseWorkflowStatus> {
    type RawWorkflowRun = {
      id: number;
      name?: string;
      status?: string;
      conclusion?: string | null;
      html_url?: string | null;
      head_branch?: string | null;
      head_sha?: string | null;
      created_at?: string | null;
      updated_at?: string | null;
    };

    const { data } = await this.requestJson<{
      workflow_runs?: RawWorkflowRun[];
    }>(
      'GET',
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs?branch=${encodeURIComponent(tagName)}&per_page=20`,
    );

    let rawRuns = data.workflow_runs ?? [];
    if (rawRuns.length === 0 && options.headSha) {
      const fallback = await this.requestJson<{
        workflow_runs?: RawWorkflowRun[];
      }>(
        'GET',
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs?head_sha=${encodeURIComponent(options.headSha)}&event=push&per_page=20`,
      );
      rawRuns = (fallback.data.workflow_runs ?? []).filter((r) => r.head_branch === tagName);
    }

    const sinceMs = options.since ? Date.parse(options.since) : NaN;
    const hasSinceFilter = Number.isFinite(sinceMs);

    rawRuns = rawRuns.filter((r) => {
      if (options.headSha && r.head_sha && r.head_sha !== options.headSha) {
        return false;
      }
      if (hasSinceFilter && r.created_at) {
        const createdMs = Date.parse(r.created_at);
        // Allow 5s clock-skew tolerance between server timestamp and GitHub created_at
        if (Number.isFinite(createdMs) && createdMs < sinceMs - 5_000) {
          return false;
        }
      }
      return true;
    });

    const runs: ReleaseWorkflowRunSummary[] = rawRuns.map((r) => ({
      id: r.id,
      name: r.name ?? 'release-workflow',
      status: r.status ?? 'queued',
      conclusion: r.conclusion ?? null,
      htmlUrl: r.html_url ?? null,
      createdAt: r.created_at ?? null,
      updatedAt: r.updated_at ?? null,
      jobs: [],
    }));

    if (options.includeJobs && runs.length > 0) {
      for (const run of runs.slice(0, 5)) {
        try {
          run.jobs = await this.getWorkflowRunJobs(owner, repo, run.id, run.name);
        } catch {
          run.jobs = [];
        }
      }
    }

    if (runs.length === 0) {
      return { status: 'none', runs };
    }

    if (runs.some((r) => r.status !== 'completed')) {
      return { status: 'pending', runs };
    }

    if (runs.some((r) => r.conclusion !== null && FAILING_CONCLUSIONS.has(r.conclusion))) {
      return { status: 'failure', runs };
    }

    return { status: 'success', runs };
  }

  /**
   * Re-runs failed jobs in a GitHub Actions workflow run, falling back to a full
   * workflow rerun when failed-only rerun is rejected (400/403/422).
   */
  async rerunFailedWorkflowJobs(owner: string, repo: string, runId: number): Promise<void> {
    const base = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs/${runId}`;
    try {
      await this.requestJson<unknown>('POST', `${base}/rerun-failed-jobs`, {});
    } catch (err) {
      if (err instanceof GitHubApiError && (err.status === 400 || err.status === 403 || err.status === 422)) {
        await this.requestJson<unknown>('POST', `${base}/rerun`, {});
        return;
      }
      throw err;
    }
  }

  /**
   * Deletes a GitHub Release by ID. Callers must ensure this is only invoked
   * for draft releases (never published releases).
   */
  async deleteGitHubRelease(owner: string, repo: string, releaseId: number): Promise<void> {
    try {
      await this.requestJson<unknown>(
        'DELETE',
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases/${releaseId}`,
      );
    } catch (err) {
      if (err instanceof GitHubApiError && err.status === 404) {
        return;
      }
      throw err;
    }
  }
}

export function createGitHubClient(options: GitHubClientOptions): GitHubClient {
  return new GitHubClient(options);
}
