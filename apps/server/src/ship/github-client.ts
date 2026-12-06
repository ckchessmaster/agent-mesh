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
): 'checks_in_progress' | 'merge_conflict' | 'failed' {
  const lower = message.toLowerCase();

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

    return tailUtf8Bytes(text, maxBytes);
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

  async getReleaseWorkflowStatus(
    owner: string,
    repo: string,
    tagName: string,
  ): Promise<ReleaseWorkflowStatus> {
    const { data } = await this.requestJson<{
      workflow_runs?: Array<{
        id: number;
        name?: string;
        status?: string;
        conclusion?: string | null;
        html_url?: string | null;
        head_branch?: string | null;
      }>;
    }>(
      'GET',
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs?branch=${encodeURIComponent(tagName)}&per_page=20`,
    );

    const runs: ReleaseWorkflowRunSummary[] = (data.workflow_runs ?? []).map((r) => ({
      id: r.id,
      name: r.name ?? 'release-workflow',
      status: r.status ?? 'queued',
      conclusion: r.conclusion ?? null,
      htmlUrl: r.html_url ?? null,
    }));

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
}

export function createGitHubClient(options: GitHubClientOptions): GitHubClient {
  return new GitHubClient(options);
}
