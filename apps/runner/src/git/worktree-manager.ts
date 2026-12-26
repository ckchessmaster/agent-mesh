import fs from 'node:fs/promises';
import path from 'node:path';
import type { GitFileChange } from '@agentmesh/shared';
import { execInProcessGroup } from '../process/kill-tree.js';

export interface GitWorktreeManagerOptions {
  workspacesRoot: string;
  /** Default command timeout in ms for git operations (default 120_000). */
  gitTimeoutMs?: number;
  /** Default fallback author name if git user.name is unset. */
  defaultAuthorName?: string;
  /** Default fallback author email if git user.email is unset. */
  defaultAuthorEmail?: string;
}

export interface EnsureWorktreeOptions {
  sessionId: string;
  repoSlug: string;
  cloneUrl: string;
  baseBranch: string;
  branchName?: string;
  worktreePath?: string;
  pat?: string;
  /** When true, create/re-enter the worktree in detached HEAD mode so it never locks `branchName`. */
  detached?: boolean;
  /** Optional git ref/SHA to check out when `detached` is true. */
  startRef?: string;
  /** When true, allow detaching an inactive managed sibling worktree even if it has uncommitted changes. */
  forceDetachBranch?: boolean;
  /** Active session IDs on this runner (used to avoid detaching a worktree mid-turn). */
  activeSessionIds?: ReadonlySet<string>;
}

export interface WorktreeInfo {
  sessionId: string;
  repoSlug: string;
  mirrorPath: string;
  worktreePath: string;
  branchName: string;
  baseBranch: string;
  headCommit: string;
  created: boolean;
}

export interface RolloverBranchOptions {
  sessionId: string;
  repoSlug: string;
  cloneUrl: string;
  baseBranch: string;
  newBranchName: string;
  previousBranchName?: string;
  worktreePath?: string;
  pat?: string;
}

export interface RolloverBranchResult {
  sessionId: string;
  repoSlug: string;
  mirrorPath: string;
  worktreePath: string;
  branchName: string;
  baseBranch: string;
  headCommit: string;
  dirtyWorktree: boolean;
}

export interface GetWorktreeDiffOptions {
  includeUntracked?: boolean;
  maxBytes?: number;
}

export interface WorktreeDiff {
  branch: string;
  headCommit: string;
  filesChanged: GitFileChange[];
  summaryStat: string;
  unifiedDiff: string;
  truncated: boolean;
}

export interface CommitAndPushResult {
  committed: boolean;
  pushed: boolean;
  headCommit: string;
  branchName: string;
}

export interface WorktreeGcResult {
  removedPaths: string[];
  keptPaths: string[];
  errors: Array<{ path: string; error: string }>;
}

export interface EnsureDirectCheckoutOptions {
  repoSlug: string;
  cloneUrl: string;
  baseBranch: string;
  pat?: string;
}

export interface DirectCheckoutInfo {
  repoSlug: string;
  worktreePath: string;
  branchName: string;
  baseBranch: string;
  headCommit: string;
  created: boolean;
}

export type WorktreeBranchLockReason = 'active' | 'dirty' | 'external';

export class WorktreeBranchLockedError extends Error {
  readonly code = 'WORKTREE_BRANCH_LOCKED';
  readonly branchName: string;
  readonly conflictPath: string;
  readonly conflictSessionId: string | null;
  readonly reason: WorktreeBranchLockReason;

  constructor(params: {
    branchName: string;
    conflictPath: string;
    conflictSessionId?: string | null;
    reason: WorktreeBranchLockReason;
  }) {
    const ownerLabel = params.conflictSessionId
      ? `session "${params.conflictSessionId}"`
      : `worktree "${params.conflictPath}"`;
    const reasonDetail =
      params.reason === 'active'
        ? `${ownerLabel} is actively running a turn`
        : params.reason === 'dirty'
          ? `${ownerLabel} has uncommitted changes (use "Release Branch Lock & Retry" to detach it without losing files)`
          : `it is checked out outside AgentMesh's managed sessions directory at "${params.conflictPath}"`;
    super(
      `Branch '${params.branchName}' is already checked out at '${params.conflictPath}': ${reasonDetail}.`,
    );
    this.name = 'WorktreeBranchLockedError';
    this.branchName = params.branchName;
    this.conflictPath = params.conflictPath;
    this.conflictSessionId = params.conflictSessionId ?? null;
    this.reason = params.reason;
  }
}

export class DirectCheckoutDirtyError extends Error {
  readonly code = 'DIRECT_CHECKOUT_DIRTY';
  readonly checkoutPath: string;

  constructor(checkoutPath: string, detail?: string) {
    super(
      `Direct checkout at "${checkoutPath}" has uncommitted changes${detail ? ` (${detail})` : ''}. Commit, stash, or discard changes in your workspace before running an agent turn.`,
    );
    this.name = 'DirectCheckoutDirtyError';
    this.checkoutPath = checkoutPath;
  }
}

const DEFAULT_MAX_DIFF_BYTES = 256 * 1024;
const DEFAULT_GIT_TIMEOUT_MS = 120_000;

/**
 * Sanitizes a repository slug (e.g. `owner/repo`) into a safe flat filename segment.
 */
export function sanitizeRepoSlug(repoSlug: string): string {
  const trimmed = repoSlug.trim().replace(/\.git$/i, '');
  if (!trimmed) {
    throw new Error('repoSlug must not be empty');
  }
  const normalized = trimmed
    .replaceAll('/', '__')
    .replaceAll('\\', '__')
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/^\.+/, '')
    .replace(/\.{2,}/g, '.');

  if (!normalized || normalized === '.' || normalized === '..') {
    throw new Error(`Invalid repoSlug: "${repoSlug}"`);
  }
  return normalized;
}

/**
 * Sanitizes a session ID into a safe single directory name under `<workspacesRoot>/sessions/`.
 */
export function sanitizeSessionId(sessionId: string): string {
  const trimmed = sessionId.trim();
  if (!trimmed || trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..')) {
    throw new Error(`Invalid sessionId: "${sessionId}"`);
  }
  const sanitized = trimmed.replace(/[^a-zA-Z0-9._-]/g, '_');
  if (!sanitized || sanitized === '.' || sanitized === '..') {
    throw new Error(`Invalid sessionId: "${sessionId}"`);
  }
  return sanitized;
}

/**
 * Derives a stable repo slug from a remote URL or local path when no explicit slug is provided.
 */
export function deriveRepoSlug(repoUrlOrPath: string): string {
  const trimmed = repoUrlOrPath.trim().replace(/\/+$/, '').replace(/\.git$/i, '');
  if (!trimmed) {
    throw new Error('Cannot derive repo slug from empty input');
  }

  // Handle scp-like git@github.com:owner/repo
  const scpMatch = /^[^@]+@[^:]+:(.+)$/.exec(trimmed);
  if (scpMatch?.[1]) {
    return sanitizeRepoSlug(scpMatch[1]);
  }

  // Handle http(s)://, ssh://, file:// URLs
  try {
    const parsed = new URL(trimmed);
    const cleanedPath = parsed.pathname.replace(/^\/+/, '');
    if (cleanedPath) {
      return sanitizeRepoSlug(cleanedPath);
    }
  } catch {
    // Fall through to filesystem path handling
  }

  const base = path.basename(trimmed);
  const parent = path.basename(path.dirname(trimmed));
  const candidate = parent && parent !== '.' && parent !== '/' ? `${parent}/${base}` : base;
  return sanitizeRepoSlug(candidate);
}

/**
 * Strips any embedded credentials from an HTTP(S) URL so secrets are never written to `.git/config`.
 */
export function stripCredentialsFromUrl(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      parsed.username = '';
      parsed.password = '';
      return parsed.toString();
    }
    return url;
  } catch {
    return url;
  }
}

/**
 * Builds an isolated git subprocess environment.
 * - Never persists PATs into `.git/config` or CLI argv.
 * - Injects ephemeral HTTP Basic auth via `GIT_CONFIG_COUNT`/`http.<origin>/.extraHeader`.
 * - Explicitly strips `COPILOT_GITHUB_TOKEN` to enforce strict credential isolation.
 */
export function buildGitEnv(remoteUrl?: string, pat?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  // Prevent cross-contamination with Copilot / CLI auth tokens
  delete env.COPILOT_GITHUB_TOKEN;
  delete env.GIT_CONFIG_COUNT;
  for (const key of Object.keys(env)) {
    if (key.startsWith('GIT_CONFIG_KEY_') || key.startsWith('GIT_CONFIG_VALUE_')) {
      delete env[key];
    }
  }

  env.GIT_TERMINAL_PROMPT = '0';

  if (pat && pat.trim().length > 0) {
    let originPrefix = 'https://github.com/';
    if (remoteUrl) {
      try {
        const parsed = new URL(remoteUrl);
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
          originPrefix = `${parsed.origin}/`;
        }
      } catch {
        // Local file path or non-HTTP URL: keep default GitHub scope
      }
    }

    const encoded = Buffer.from(`x-access-token:${pat}`, 'utf8').toString('base64');
    env.GIT_CONFIG_COUNT = '2';
    env.GIT_CONFIG_KEY_0 = `http.${originPrefix}.extraHeader`;
    env.GIT_CONFIG_VALUE_0 = `Authorization: Basic ${encoded}`;
    env.GIT_CONFIG_KEY_1 = 'credential.helper';
    env.GIT_CONFIG_VALUE_1 = '';
  }

  return env;
}

function defaultBranchForSession(sessionId: string): string {
  const clean = sanitizeSessionId(sessionId);
  const shortId = clean.slice(0, 12);
  return `mesh/${shortId}`;
}

function truncateUtf8(text: string, maxBytes: number): { value: string; truncated: boolean } {
  const buf = Buffer.from(text, 'utf8');
  if (buf.byteLength <= maxBytes) {
    return { value: text, truncated: false };
  }
  const suffix = `\n... [diff truncated at ${maxBytes} bytes]\n`;
  const suffixBytes = Buffer.byteLength(suffix, 'utf8');
  const keepBytes = Math.max(0, maxBytes - suffixBytes);
  const sliced = buf.subarray(0, keepBytes).toString('utf8');
  return { value: `${sliced}${suffix}`, truncated: true };
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

export class GitWorktreeManager {
  readonly workspacesRoot: string;
  readonly mirrorsDir: string;
  readonly sessionsDir: string;
  readonly directDir: string;
  private readonly gitTimeoutMs: number;
  private defaultAuthorName: string;
  private defaultAuthorEmail: string;
  /** Constructor-effective author defaults (fleet-default revert target). */
  private readonly bootAuthorName: string;
  private readonly bootAuthorEmail: string;
  private readonly repoLocks = new Map<string, Promise<void>>();
  private readonly lastFetchAt = new Map<string, number>();

  constructor(options: GitWorktreeManagerOptions) {
    this.workspacesRoot = path.resolve(options.workspacesRoot);
    this.mirrorsDir = path.join(this.workspacesRoot, 'mirrors');
    this.sessionsDir = path.join(this.workspacesRoot, 'sessions');
    this.directDir = path.join(this.workspacesRoot, 'direct');
    this.gitTimeoutMs = options.gitTimeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
    this.defaultAuthorName = options.defaultAuthorName ?? 'AgentMesh Runner';
    this.defaultAuthorEmail = options.defaultAuthorEmail ?? 'runner@agentmesh.local';
    this.bootAuthorName = this.defaultAuthorName;
    this.bootAuthorEmail = this.defaultAuthorEmail;
  }

  /**
   * Applies a fleet-pushed default git author (system settings). Applies to
   * subsequent commits/rebases only; existing worktrees keep their history.
   */
  setDefaultAuthor(name?: string, email?: string): void {
    if (name && name.trim().length > 0) {
      this.defaultAuthorName = name.trim();
    }
    if (email && email.trim().length > 0) {
      this.defaultAuthorEmail = email.trim();
    }
  }

  /**
   * Restores one default-author field to its constructor-effective value
   * (fleet-default revert when a key leaves the centrally managed set).
   */
  resetDefaultAuthor(field: 'name' | 'email'): void {
    if (field === 'name') {
      this.defaultAuthorName = this.bootAuthorName;
    } else {
      this.defaultAuthorEmail = this.bootAuthorEmail;
    }
  }

  /** Current default-author pair (diagnostics + tests). */
  getDefaultAuthor(): { name: string; email: string } {
    return { name: this.defaultAuthorName, email: this.defaultAuthorEmail };
  }

  getMirrorPath(repoSlug: string): string {
    return path.join(this.mirrorsDir, `${sanitizeRepoSlug(repoSlug)}.git`);
  }

  getSessionWorktreePath(sessionId: string): string {
    return path.join(this.sessionsDir, sanitizeSessionId(sessionId));
  }

  getDirectCheckoutPath(repoSlug: string): string {
    return path.join(this.directDir, sanitizeRepoSlug(repoSlug));
  }

  /**
   * Serializes git mirror/worktree mutations per repository mirror key so
   * concurrent sessions sharing one bare mirror never collide on lock files.
   */
  private async withRepoLock<T>(lockKey: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.repoLocks.get(lockKey) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous.then(() => current);
    this.repoLocks.set(lockKey, chained);

    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.repoLocks.get(lockKey) === chained) {
        this.repoLocks.delete(lockKey);
      }
    }
  }

  private async runGit(
    args: readonly string[],
    options: { cwd?: string; remoteUrl?: string; pat?: string; allowNonZero?: boolean } = {},
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    const result = await execInProcessGroup('git', args, {
      cwd: options.cwd,
      env: buildGitEnv(options.remoteUrl, options.pat),
      timeoutMs: this.gitTimeoutMs,
    });

    if (result.timedOut) {
      throw new Error(`git ${args[0] ?? ''} timed out after ${this.gitTimeoutMs}ms`);
    }
    if (!options.allowNonZero && result.exitCode !== 0) {
      const detail = result.stderr.trim() || result.stdout.trim() || `exit code ${result.exitCode}`;
      throw new Error(`git ${args.join(' ')} failed: ${detail}`);
    }
    return {
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
    };
  }

  /**
   * Ensures a bare mirror exists at `<workspacesRoot>/mirrors/<sanitized>.git`
   * and fetches latest remote refs with `--prune`.
   */
  async ensureMirror(repoSlug: string, cloneUrl: string, pat?: string): Promise<string> {
    const sanitized = sanitizeRepoSlug(repoSlug);
    const mirrorPath = path.join(this.mirrorsDir, `${sanitized}.git`);
    const cleanUrl = stripCredentialsFromUrl(cloneUrl);

    return this.withRepoLock(mirrorPath, async () => {
      await fs.mkdir(this.mirrorsDir, { recursive: true });
      const headExists = await pathExists(path.join(mirrorPath, 'HEAD'));

      if (!headExists) {
        if (await pathExists(mirrorPath)) {
          await fs.rm(mirrorPath, { recursive: true, force: true });
        }
        await this.runGit(['clone', '--bare', cleanUrl, mirrorPath], {
          remoteUrl: cleanUrl,
          pat,
        });
        await this.runGit(
          ['--git-dir', mirrorPath, 'config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*'],
        );
        await this.runGit(['--git-dir', mirrorPath, 'fetch', '--prune', 'origin'], {
          remoteUrl: cleanUrl,
          pat,
        });
      } else {
        await this.runGit(
          ['--git-dir', mirrorPath, 'config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*'],
        );
        const currentUrlRes = await this.runGit(
          ['--git-dir', mirrorPath, 'remote', 'get-url', 'origin'],
          { allowNonZero: true },
        );
        if (currentUrlRes.exitCode !== 0 || currentUrlRes.stdout.trim() !== cleanUrl) {
          await this.runGit(['--git-dir', mirrorPath, 'remote', 'set-url', 'origin', cleanUrl]);
        }
        await this.runGit(['--git-dir', mirrorPath, 'fetch', '--prune', 'origin'], {
          remoteUrl: cleanUrl,
          pat,
        });
      }

      this.lastFetchAt.set(mirrorPath, Date.now());
      return mirrorPath;
    });
  }

  /**
   * Ensures a bare mirror exists and refreshes it only when it has never been
   * fetched in this process or when `minFetchIntervalMs` (default 60s) has elapsed.
   */
  async ensureMirrorFresh(
    repoSlug: string,
    cloneUrl: string,
    pat?: string,
    minFetchIntervalMs = 60_000,
  ): Promise<string> {
    const mirrorPath = this.getMirrorPath(repoSlug);
    const headExists = await pathExists(path.join(mirrorPath, 'HEAD'));
    const lastFetch = this.lastFetchAt.get(mirrorPath) ?? 0;
    if (headExists && Date.now() - lastFetch < minFetchIntervalMs) {
      return mirrorPath;
    }
    return this.ensureMirror(repoSlug, cloneUrl, pat);
  }

  /**
   * Creates or non-destructively re-enters a per-session isolated git worktree.
   * Existing worktrees are never reset or overwritten (`checkout -B` is never used).
   *
   * When `options.detached` is true, the worktree is checked out in detached HEAD mode
   * so it never locks `refs/heads/<branchName>` (used by read-only `pr_review` sessions).
   */
  async ensureWorktree(options: EnsureWorktreeOptions): Promise<WorktreeInfo> {
    const mirrorPath = await this.ensureMirror(options.repoSlug, options.cloneUrl, options.pat);
    const branchName = options.branchName?.trim() || defaultBranchForSession(options.sessionId);
    const worktreePath = options.worktreePath
      ? path.resolve(options.worktreePath)
      : this.getSessionWorktreePath(options.sessionId);
    const detached = options.detached === true;

    return this.withRepoLock(mirrorPath, async () => {
      await fs.mkdir(path.dirname(worktreePath), { recursive: true });

      if (await this.isValidWorktree(worktreePath)) {
        const currentBranch = (
          await this.runGit(['-C', worktreePath, 'rev-parse', '--abbrev-ref', 'HEAD'])
        ).stdout.trim();
        const headCommit = (
          await this.runGit(['-C', worktreePath, 'rev-parse', 'HEAD'])
        ).stdout.trim();
        const now = new Date();
        await fs.utimes(worktreePath, now, now).catch(() => undefined);

        return {
          sessionId: options.sessionId,
          repoSlug: options.repoSlug,
          mirrorPath,
          worktreePath,
          branchName: detached ? currentBranch : currentBranch,
          baseBranch: options.baseBranch,
          headCommit,
          created: false,
        };
      }

      await this.runGit(['--git-dir', mirrorPath, 'worktree', 'prune'], { allowNonZero: true });
      if (await pathExists(worktreePath)) {
        await fs.rm(worktreePath, { recursive: true, force: true });
      }

      if (detached) {
        const targetRef = await this.resolveDetachedStartRef(
          mirrorPath,
          options.startRef,
          branchName,
          options.baseBranch,
        );
        await this.runGit([
          '--git-dir',
          mirrorPath,
          'worktree',
          'add',
          '--detach',
          worktreePath,
          targetRef,
        ]);
        const headCommit = (
          await this.runGit(['-C', worktreePath, 'rev-parse', 'HEAD'])
        ).stdout.trim();

        return {
          sessionId: options.sessionId,
          repoSlug: options.repoSlug,
          mirrorPath,
          worktreePath,
          branchName: 'HEAD',
          baseBranch: options.baseBranch,
          headCommit,
          created: true,
        };
      }

      const branchExists =
        (
          await this.runGit(
            ['--git-dir', mirrorPath, 'show-ref', '--verify', '--quiet', `refs/heads/${branchName}`],
            { allowNonZero: true },
          )
        ).exitCode === 0;

      if (branchExists) {
        await this.releaseBranchLockIfSafe({
          mirrorPath,
          branchName,
          targetWorktreePath: worktreePath,
          forceDetach: options.forceDetachBranch === true,
          activeSessionIds: options.activeSessionIds,
        });
        await this.runGit(['--git-dir', mirrorPath, 'worktree', 'add', worktreePath, branchName]);
      } else {
        const startRef = await this.resolveStartRef(mirrorPath, options.baseBranch);
        await this.runGit([
          '--git-dir',
          mirrorPath,
          'worktree',
          'add',
          '-b',
          branchName,
          worktreePath,
          startRef,
        ]);
      }

      const headCommit = (
        await this.runGit(['-C', worktreePath, 'rev-parse', 'HEAD'])
      ).stdout.trim();

      return {
        sessionId: options.sessionId,
        repoSlug: options.repoSlug,
        mirrorPath,
        worktreePath,
        branchName,
        baseBranch: options.baseBranch,
        headCommit,
        created: true,
      };
    });
  }

  /**
   * Resolves the best ref to check out in detached HEAD mode:
   * explicit `startRef` -> `origin/<branchName>` -> `refs/heads/<branchName>` -> `resolveStartRef(baseBranch)`.
   */
  private async resolveDetachedStartRef(
    mirrorPath: string,
    startRef: string | undefined,
    branchName: string,
    baseBranch: string,
  ): Promise<string> {
    const candidates: string[] = [];
    if (startRef?.trim()) {
      candidates.push(startRef.trim());
    }
    if (branchName) {
      candidates.push(`refs/remotes/origin/${branchName}`, `refs/heads/${branchName}`);
    }
    for (const ref of candidates) {
      const verify = await this.runGit(
        ['--git-dir', mirrorPath, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`],
        { allowNonZero: true },
      );
      if (verify.exitCode === 0) {
        return ref;
      }
    }
    return this.resolveStartRef(mirrorPath, baseBranch);
  }

  /**
   * Checks `git worktree list --porcelain` for another worktree holding `refs/heads/<branchName>`.
   * - If the conflicting path no longer exists on disk, prunes stale worktree entries.
   * - If it is a managed sibling worktree under `this.sessionsDir`, inactive, and either clean
   *   or `forceDetach` is set, detaches its HEAD (`checkout --detach`) preserving all files.
   * - Otherwise throws `WorktreeBranchLockedError`.
   */
  private async releaseBranchLockIfSafe(params: {
    mirrorPath: string;
    branchName: string;
    targetWorktreePath: string;
    forceDetach: boolean;
    activeSessionIds?: ReadonlySet<string>;
  }): Promise<void> {
    const listRes = await this.runGit(
      ['--git-dir', params.mirrorPath, 'worktree', 'list', '--porcelain'],
      { allowNonZero: true },
    );
    if (listRes.exitCode !== 0) return;

    const targetRef = `refs/heads/${params.branchName}`;
    const resolvedTarget = path.resolve(params.targetWorktreePath);
    const resolvedSessionsDir = path.resolve(this.sessionsDir);

    let currentPath: string | null = null;
    let currentBranch: string | null = null;
    const conflicts: string[] = [];

    const flush = () => {
      if (
        currentPath &&
        currentBranch === targetRef &&
        path.resolve(currentPath) !== resolvedTarget
      ) {
        conflicts.push(path.resolve(currentPath));
      }
      currentPath = null;
      currentBranch = null;
    };

    for (const rawLine of listRes.stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) {
        flush();
        continue;
      }
      if (line.startsWith('worktree ')) {
        currentPath = line.slice('worktree '.length).trim();
      } else if (line.startsWith('branch ')) {
        currentBranch = line.slice('branch '.length).trim();
      }
    }
    flush();

    for (const conflictPath of conflicts) {
      if (!(await pathExists(conflictPath))) {
        await this.runGit(['--git-dir', params.mirrorPath, 'worktree', 'prune'], {
          allowNonZero: true,
        });
        continue;
      }

      const rel = path.relative(resolvedSessionsDir, conflictPath);
      const isManagedSibling =
        rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel);

      if (!isManagedSibling) {
        throw new WorktreeBranchLockedError({
          branchName: params.branchName,
          conflictPath,
          reason: 'external',
        });
      }

      const conflictSessionId = rel.split(path.sep)[0] ?? null;
      if (conflictSessionId && params.activeSessionIds?.has(conflictSessionId)) {
        throw new WorktreeBranchLockedError({
          branchName: params.branchName,
          conflictPath,
          conflictSessionId,
          reason: 'active',
        });
      }

      if (!params.forceDetach) {
        const statusRes = await this.runGit(['-C', conflictPath, 'status', '--porcelain'], {
          allowNonZero: true,
        });
        if (statusRes.exitCode === 0 && statusRes.stdout.trim().length > 0) {
          throw new WorktreeBranchLockedError({
            branchName: params.branchName,
            conflictPath,
            conflictSessionId,
            reason: 'dirty',
          });
        }
      }

      await this.runGit(['-C', conflictPath, 'checkout', '--detach']);
    }
  }

  /**
   * Transitions a session worktree onto a fresh branch rooted at latest `origin/<baseBranch>`,
   * refusing to discard uncommitted changes if the worktree is dirty, and pruning the old
   * merged local branch ref from the bare mirror.
   */
  async rolloverToFreshBranch(options: RolloverBranchOptions): Promise<RolloverBranchResult> {
    const mirrorPath = await this.ensureMirror(options.repoSlug, options.cloneUrl, options.pat);
    const newBranchName = options.newBranchName.trim();
    if (!newBranchName) {
      throw new Error('newBranchName must not be empty');
    }
    const worktreePath = options.worktreePath
      ? path.resolve(options.worktreePath)
      : this.getSessionWorktreePath(options.sessionId);

    return this.withRepoLock(mirrorPath, async () => {
      await fs.mkdir(path.dirname(worktreePath), { recursive: true });
      const startRef = await this.resolveStartRef(mirrorPath, options.baseBranch);

      if (await this.isValidWorktree(worktreePath)) {
        const statusRes = await this.runGit(['-C', worktreePath, 'status', '--porcelain']);
        if (statusRes.stdout.trim().length > 0) {
          const currentBranch = (
            await this.runGit(['-C', worktreePath, 'rev-parse', '--abbrev-ref', 'HEAD'])
          ).stdout.trim();
          const headCommit = (
            await this.runGit(['-C', worktreePath, 'rev-parse', 'HEAD'])
          ).stdout.trim();
          return {
            sessionId: options.sessionId,
            repoSlug: options.repoSlug,
            mirrorPath,
            worktreePath,
            branchName: currentBranch,
            baseBranch: options.baseBranch,
            headCommit,
            dirtyWorktree: true,
          };
        }

        await this.runGit(['-C', worktreePath, 'checkout', '-B', newBranchName, startRef]);
      } else {
        await this.runGit(['--git-dir', mirrorPath, 'worktree', 'prune'], { allowNonZero: true });
        if (await pathExists(worktreePath)) {
          await fs.rm(worktreePath, { recursive: true, force: true });
        }
        await this.runGit([
          '--git-dir',
          mirrorPath,
          'worktree',
          'add',
          '-B',
          newBranchName,
          worktreePath,
          startRef,
        ]);
      }

      const prevBranch = options.previousBranchName?.trim();
      if (prevBranch && prevBranch !== newBranchName) {
        await this.runGit(['--git-dir', mirrorPath, 'branch', '-D', prevBranch], {
          allowNonZero: true,
        });
      }

      const headCommit = (
        await this.runGit(['-C', worktreePath, 'rev-parse', 'HEAD'])
      ).stdout.trim();
      const now = new Date();
      await fs.utimes(worktreePath, now, now).catch(() => undefined);

      return {
        sessionId: options.sessionId,
        repoSlug: options.repoSlug,
        mirrorPath,
        worktreePath,
        branchName: newBranchName,
        baseBranch: options.baseBranch,
        headCommit,
        dirtyWorktree: false,
      };
    });
  }

  /**
   * Ensures a persistent direct checkout exists at `<workspacesRoot>/direct/<repoSlug>`.
   * First use clones the repository; subsequent uses refuse to clobber a dirty tree,
   * fetch origin, and hard-reset `baseBranch` to the latest remote head.
   */
  async ensureDirectCheckout(options: EnsureDirectCheckoutOptions): Promise<DirectCheckoutInfo> {
    const sanitizedSlug = sanitizeRepoSlug(options.repoSlug);
    const directPath = this.getDirectCheckoutPath(sanitizedSlug);
    const cleanUrl = stripCredentialsFromUrl(options.cloneUrl);
    const lockKey = `direct:${sanitizedSlug}`;

    return this.withRepoLock(lockKey, async () => {
      await fs.mkdir(this.directDir, { recursive: true });

      if (await this.isValidWorktree(directPath)) {
        const statusRes = await this.runGit(['-C', directPath, 'status', '--porcelain']);
        if (statusRes.stdout.trim().length > 0) {
          const preview = statusRes.stdout
            .trim()
            .split(/\r?\n/)
            .slice(0, 3)
            .map((l) => l.trim())
            .join(', ');
          throw new DirectCheckoutDirtyError(directPath, preview);
        }

        const currentUrlRes = await this.runGit(
          ['-C', directPath, 'remote', 'get-url', 'origin'],
          { allowNonZero: true },
        );
        if (currentUrlRes.exitCode !== 0) {
          await this.runGit(['-C', directPath, 'remote', 'add', 'origin', cleanUrl]);
        } else if (currentUrlRes.stdout.trim() !== cleanUrl) {
          await this.runGit(['-C', directPath, 'remote', 'set-url', 'origin', cleanUrl]);
        }

        await this.runGit(['-C', directPath, 'fetch', '--prune', 'origin'], {
          remoteUrl: cleanUrl,
          pat: options.pat,
        });

        const targetRef = await this.resolveDirectTargetRef(directPath, options.baseBranch);
        await this.runGit([
          '-C',
          directPath,
          'checkout',
          '-B',
          options.baseBranch,
          targetRef,
        ]);
        await this.runGit(['-C', directPath, 'reset', '--hard', targetRef]);

        const headCommit = (
          await this.runGit(['-C', directPath, 'rev-parse', 'HEAD'])
        ).stdout.trim();

        return {
          repoSlug: options.repoSlug,
          worktreePath: directPath,
          branchName: options.baseBranch,
          baseBranch: options.baseBranch,
          headCommit,
          created: false,
        };
      }

      if (await pathExists(directPath)) {
        const entries = await fs.readdir(directPath);
        if (entries.length > 0) {
          throw new Error(
            `Direct checkout path "${directPath}" exists and is not an empty or valid git repository`,
          );
        }
        await fs.rm(directPath, { recursive: true, force: true });
      }

      const branchCloneRes = await this.runGit(
        ['clone', '--branch', options.baseBranch, cleanUrl, directPath],
        {
          remoteUrl: cleanUrl,
          pat: options.pat,
          allowNonZero: true,
        },
      );
      if (branchCloneRes.exitCode !== 0) {
        if (await pathExists(directPath)) {
          await fs.rm(directPath, { recursive: true, force: true });
        }
        await this.runGit(['clone', cleanUrl, directPath], {
          remoteUrl: cleanUrl,
          pat: options.pat,
        });
      }

      const currentBranch = (
        await this.runGit(['-C', directPath, 'rev-parse', '--abbrev-ref', 'HEAD'])
      ).stdout.trim();
      const headCommit = (
        await this.runGit(['-C', directPath, 'rev-parse', 'HEAD'])
      ).stdout.trim();

      return {
        repoSlug: options.repoSlug,
        worktreePath: directPath,
        branchName: currentBranch || options.baseBranch,
        baseBranch: options.baseBranch,
        headCommit,
        created: true,
      };
    });
  }

  private async resolveDirectTargetRef(directPath: string, baseBranch: string): Promise<string> {
    const candidates = [
      `refs/remotes/origin/${baseBranch}`,
      `refs/heads/${baseBranch}`,
      'HEAD',
    ];
    for (const ref of candidates) {
      const res = await this.runGit(['-C', directPath, 'rev-parse', '--verify', '--quiet', ref], {
        allowNonZero: true,
      });
      if (res.exitCode === 0) {
        return ref;
      }
    }
    throw new Error(`Unable to resolve baseBranch "${baseBranch}" in checkout "${directPath}"`);
  }

  private async isValidWorktree(worktreePath: string): Promise<boolean> {
    if (!(await pathExists(path.join(worktreePath, '.git')))) {
      return false;
    }
    const res = await this.runGit(['-C', worktreePath, 'rev-parse', '--is-inside-work-tree'], {
      allowNonZero: true,
    });
    return res.exitCode === 0 && res.stdout.trim() === 'true';
  }

  private async resolveStartRef(mirrorPath: string, baseBranch: string): Promise<string> {
    const candidates = [
      `refs/remotes/origin/${baseBranch}`,
      `refs/heads/${baseBranch}`,
      'HEAD',
    ];
    for (const ref of candidates) {
      const res = await this.runGit(
        ['--git-dir', mirrorPath, 'rev-parse', '--verify', '--quiet', ref],
        { allowNonZero: true },
      );
      if (res.exitCode === 0) {
        return ref;
      }
    }
    throw new Error(`Unable to resolve baseBranch "${baseBranch}" in mirror "${mirrorPath}"`);
  }

  /**
   * Computes branch diff (committed + staged + unstaged + optional untracked) relative
   * to the merge-base with `baseBranch`, capped cleanly at `maxBytes`.
   */
  async getWorktreeDiff(
    worktreePath: string,
    baseBranch: string,
    options: GetWorktreeDiffOptions = {},
  ): Promise<WorktreeDiff> {
    const resolvedPath = path.resolve(worktreePath);
    const includeUntracked = options.includeUntracked ?? true;
    const maxBytes = options.maxBytes ?? DEFAULT_MAX_DIFF_BYTES;

    const branch = (
      await this.runGit(['-C', resolvedPath, 'rev-parse', '--abbrev-ref', 'HEAD'])
    ).stdout.trim();
    const headCommit = (
      await this.runGit(['-C', resolvedPath, 'rev-parse', 'HEAD'])
    ).stdout.trim();

    const diffBase = await this.resolveDiffBase(resolvedPath, baseBranch);

    const [nameStatusRes, numstatRes, statRes, diffRes] = await Promise.all([
      this.runGit(['-C', resolvedPath, 'diff', '--name-status', diffBase]),
      this.runGit(['-C', resolvedPath, 'diff', '--numstat', diffBase]),
      this.runGit(['-C', resolvedPath, 'diff', '--stat', diffBase]),
      this.runGit(['-C', resolvedPath, 'diff', diffBase]),
    ]);

    const filesChanged = parseGitChanges(nameStatusRes.stdout, numstatRes.stdout);
    let unifiedDiff = diffRes.stdout;
    let summaryStat = statRes.stdout.trim();

    if (includeUntracked) {
      const untrackedRes = await this.runGit([
        '-C',
        resolvedPath,
        'ls-files',
        '--others',
        '--exclude-standard',
      ]);
      const untrackedPaths = untrackedRes.stdout
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0);

      for (const relPath of untrackedPaths) {
        const absFile = path.join(resolvedPath, relPath);
        let additions = 0;
        let untrackedPatch = '';
        try {
          const stat = await fs.stat(absFile);
          if (stat.isFile() && stat.size <= maxBytes) {
            const content = await fs.readFile(absFile, 'utf8');
            const lines = content.length === 0 ? [] : content.split('\n');
            additions = lines.length;
            if (Buffer.byteLength(unifiedDiff, 'utf8') < maxBytes) {
              const patchLines = lines.map((l) => `+${l}`).join('\n');
              untrackedPatch = [
                `diff --git a/${relPath} b/${relPath}`,
                'new file mode 100644',
                '--- /dev/null',
                `+++ b/${relPath}`,
                `@@ -0,0 +1,${additions} @@`,
                patchLines,
                '',
              ].join('\n');
            }
          }
        } catch {
          // Best-effort read of untracked file
        }

        filesChanged.push({
          path: relPath,
          status: 'untracked',
          additions,
          deletions: 0,
        });
        if (untrackedPatch) {
          unifiedDiff = unifiedDiff
            ? `${unifiedDiff.endsWith('\n') ? unifiedDiff : `${unifiedDiff}\n`}${untrackedPatch}`
            : untrackedPatch;
        }
      }

      if (untrackedPaths.length > 0) {
        const untrackedSummary = `${untrackedPaths.length} untracked file(s): ${untrackedPaths.join(', ')}`;
        summaryStat = summaryStat ? `${summaryStat}\n${untrackedSummary}` : untrackedSummary;
      }
    }

    const capped = truncateUtf8(unifiedDiff, maxBytes);

    return {
      branch,
      headCommit,
      filesChanged,
      summaryStat,
      unifiedDiff: capped.value,
      truncated: capped.truncated,
    };
  }

  private async resolveDiffBase(worktreePath: string, baseBranch: string): Promise<string> {
    const candidates = [`origin/${baseBranch}`, baseBranch];
    for (const ref of candidates) {
      const res = await this.runGit(['-C', worktreePath, 'merge-base', 'HEAD', ref], {
        allowNonZero: true,
      });
      if (res.exitCode === 0 && res.stdout.trim()) {
        return res.stdout.trim();
      }
    }
    return 'HEAD';
  }

  /**
   * Stages and commits all changes if dirty, then pushes the branch to `origin`
   * using ephemeral PAT auth (never written to `.git/config`).
   */
  async commitAndPush(
    worktreePath: string,
    branchName: string,
    commitMessage: string,
    pat?: string,
  ): Promise<CommitAndPushResult> {
    const resolvedPath = path.resolve(worktreePath);
    const statusRes = await this.runGit(['-C', resolvedPath, 'status', '--porcelain']);
    let committed = false;

    if (statusRes.stdout.trim().length > 0) {
      await this.runGit(['-C', resolvedPath, 'add', '-A']);

      const commitArgs = ['-C', resolvedPath];
      const nameRes = await this.runGit(['-C', resolvedPath, 'config', '--get', 'user.name'], {
        allowNonZero: true,
      });
      const emailRes = await this.runGit(['-C', resolvedPath, 'config', '--get', 'user.email'], {
        allowNonZero: true,
      });
      if (nameRes.exitCode !== 0 || !nameRes.stdout.trim()) {
        commitArgs.push('-c', `user.name=${this.defaultAuthorName}`);
      }
      if (emailRes.exitCode !== 0 || !emailRes.stdout.trim()) {
        commitArgs.push('-c', `user.email=${this.defaultAuthorEmail}`);
      }

      commitArgs.push('commit', '-m', commitMessage);
      await this.runGit(commitArgs);
      committed = true;
    }

    const remoteUrlRes = await this.runGit(['-C', resolvedPath, 'remote', 'get-url', 'origin'], {
      allowNonZero: true,
    });
    const remoteUrl = remoteUrlRes.exitCode === 0 ? remoteUrlRes.stdout.trim() : undefined;

    const pushArgs = ['-C', resolvedPath, 'push', '-u', 'origin', `HEAD:refs/heads/${branchName}`];
    const pushRes = await this.runGit(pushArgs, {
      remoteUrl,
      pat,
      allowNonZero: true,
    });

    if (pushRes.exitCode !== 0) {
      const pushErrText = `${pushRes.stderr}\n${pushRes.stdout}`;
      const isNonFastForward =
        /fetch first|non-fast-forward|updates were rejected/i.test(pushErrText);

      if (!isNonFastForward) {
        throw new Error(
          `git ${pushArgs.join(' ')} failed (exit ${pushRes.exitCode}): ${pushRes.stderr.trim() || pushRes.stdout.trim()}`,
        );
      }

      // Remote branch is ahead (e.g. pushed from another runner or manually).
      // Fetch remote branch and either fast-forward if local is behind or rebase local commits.
      const remoteRef = `refs/remotes/origin/${branchName}`;
      await this.runGit(
        ['-C', resolvedPath, 'fetch', 'origin', `refs/heads/${branchName}:${remoteRef}`],
        { remoteUrl, pat },
      );

      const ancestorRes = await this.runGit(
        ['-C', resolvedPath, 'merge-base', '--is-ancestor', 'HEAD', remoteRef],
        { allowNonZero: true },
      );

      if (ancestorRes.exitCode === 0) {
        await this.runGit(['-C', resolvedPath, 'merge', '--ff-only', remoteRef]);
      } else {
        const rebaseArgs = ['-C', resolvedPath];
        const nameRes = await this.runGit(['-C', resolvedPath, 'config', '--get', 'user.name'], {
          allowNonZero: true,
        });
        const emailRes = await this.runGit(['-C', resolvedPath, 'config', '--get', 'user.email'], {
          allowNonZero: true,
        });
        if (nameRes.exitCode !== 0 || !nameRes.stdout.trim()) {
          rebaseArgs.push('-c', `user.name=${this.defaultAuthorName}`);
        }
        if (emailRes.exitCode !== 0 || !emailRes.stdout.trim()) {
          rebaseArgs.push('-c', `user.email=${this.defaultAuthorEmail}`);
        }
        rebaseArgs.push('rebase', remoteRef);
        const rebaseRes = await this.runGit(rebaseArgs, {
          allowNonZero: true,
        });
        if (rebaseRes.exitCode !== 0) {
          await this.runGit(['-C', resolvedPath, 'rebase', '--abort'], { allowNonZero: true });
          throw new Error(
            `git rebase ${remoteRef} failed after non-fast-forward push: ${rebaseRes.stderr.trim() || rebaseRes.stdout.trim()}`,
          );
        }
        await this.runGit(pushArgs, { remoteUrl, pat });
      }
    }

    const headCommit = (
      await this.runGit(['-C', resolvedPath, 'rev-parse', 'HEAD'])
    ).stdout.trim();

    return {
      committed,
      pushed: true,
      headCommit,
      branchName,
    };
  }

  /**
   * Removes a session worktree by sessionId and repoSlug, pruning mirror worktree metadata.
   */
  async removeWorktree(sessionId: string, repoSlug: string): Promise<boolean> {
    const mirrorPath = this.getMirrorPath(repoSlug);
    const worktreePath = this.getSessionWorktreePath(sessionId);
    return this.removeWorktreeByPath(worktreePath, mirrorPath);
  }

  /**
   * Removes a worktree by absolute path, auto-discovering its owning bare mirror if omitted.
   */
  async removeWorktreeByPath(worktreePath: string, mirrorPath?: string): Promise<boolean> {
    const resolvedWorktree = path.resolve(worktreePath);
    const existed = await pathExists(resolvedWorktree);
    const resolvedMirror = mirrorPath
      ? path.resolve(mirrorPath)
      : await this.discoverOwningMirror(resolvedWorktree);

    const performRemove = async () => {
      if (resolvedMirror && (await pathExists(path.join(resolvedMirror, 'HEAD')))) {
        await this.runGit(
          ['--git-dir', resolvedMirror, 'worktree', 'remove', '--force', resolvedWorktree],
          { allowNonZero: true },
        );
        await this.runGit(['--git-dir', resolvedMirror, 'worktree', 'prune'], {
          allowNonZero: true,
        });
      }

      if (await pathExists(resolvedWorktree)) {
        await fs.rm(resolvedWorktree, { recursive: true, force: true });
      }
      return existed;
    };

    if (resolvedMirror) {
      return this.withRepoLock(resolvedMirror, performRemove);
    }
    return performRemove();
  }

  private async discoverOwningMirror(worktreePath: string): Promise<string | undefined> {
    const dotGitPath = path.join(worktreePath, '.git');
    try {
      const stat = await fs.stat(dotGitPath);
      if (!stat.isFile()) {
        return undefined;
      }
      const content = await fs.readFile(dotGitPath, 'utf8');
      const match = /^gitdir:\s*(.+)$/m.exec(content);
      if (!match?.[1]) {
        return undefined;
      }
      const gitdir = path.resolve(worktreePath, match[1].trim());
      // `<mirrorPath>/worktrees/<name>` -> `<mirrorPath>`
      const worktreesParent = path.dirname(gitdir);
      if (path.basename(worktreesParent) === 'worktrees') {
        return path.dirname(worktreesParent);
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Garbage-collects stale non-active session worktrees older than `ttlHours`
   * and prunes dangling worktree entries across all bare mirrors.
   */
  async gcWorktrees(
    activeSessionIds: Iterable<string>,
    ttlHours: number,
  ): Promise<WorktreeGcResult> {
    const activeSet = new Set<string>();
    for (const id of activeSessionIds) {
      try {
        activeSet.add(sanitizeSessionId(id));
      } catch {
        activeSet.add(id);
      }
    }

    const removedPaths: string[] = [];
    const keptPaths: string[] = [];
    const errors: Array<{ path: string; error: string }> = [];

    const cutoffMs = Date.now() - Math.max(0, ttlHours) * 3_600_000;

    if (await pathExists(this.sessionsDir)) {
      const entries = await fs.readdir(this.sessionsDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) {
          continue;
        }
        const entryPath = path.join(this.sessionsDir, entry.name);
        if (activeSet.has(entry.name)) {
          keptPaths.push(entryPath);
          continue;
        }
        try {
          const stat = await fs.stat(entryPath);
          if (stat.mtimeMs <= cutoffMs) {
            await this.removeWorktreeByPath(entryPath);
            removedPaths.push(entryPath);
          } else {
            keptPaths.push(entryPath);
          }
        } catch (err) {
          errors.push({
            path: entryPath,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    // Prune all bare mirrors for any dangling worktree records
    await this.pruneAllMirrors();

    return { removedPaths, keptPaths, errors };
  }

  /**
   * Evicts inactive session worktrees oldest-first by mtime until `getFreeDiskMb()`
   * reaches `targetFreeDiskMb` (or no inactive session worktrees remain).
   * Never removes active session worktrees or direct checkouts.
   */
  async evictWorktreesForDiskSpace(
    activeSessionIds: Iterable<string>,
    getFreeDiskMb: () => Promise<number | undefined>,
    targetFreeDiskMb: number,
  ): Promise<WorktreeGcResult> {
    const activeSet = new Set<string>();
    for (const id of activeSessionIds) {
      try {
        activeSet.add(sanitizeSessionId(id));
      } catch {
        activeSet.add(id);
      }
    }

    const removedPaths: string[] = [];
    const keptPaths: string[] = [];
    const errors: Array<{ path: string; error: string }> = [];

    if (targetFreeDiskMb <= 0 || !(await pathExists(this.sessionsDir))) {
      return { removedPaths, keptPaths, errors };
    }

    let currentFreeMb = await getFreeDiskMb();
    if (currentFreeMb === undefined || currentFreeMb >= targetFreeDiskMb) {
      return { removedPaths, keptPaths, errors };
    }

    const entries = await fs.readdir(this.sessionsDir, { withFileTypes: true });
    const candidates: Array<{ entryPath: string; mtimeMs: number }> = [];

    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      const entryPath = path.join(this.sessionsDir, entry.name);
      if (activeSet.has(entry.name)) {
        keptPaths.push(entryPath);
        continue;
      }
      try {
        const stat = await fs.stat(entryPath);
        candidates.push({ entryPath, mtimeMs: stat.mtimeMs });
      } catch (err) {
        errors.push({
          path: entryPath,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    candidates.sort((a, b) => a.mtimeMs - b.mtimeMs);

    for (const candidate of candidates) {
      if (currentFreeMb !== undefined && currentFreeMb >= targetFreeDiskMb) {
        keptPaths.push(candidate.entryPath);
        continue;
      }
      try {
        await this.removeWorktreeByPath(candidate.entryPath);
        removedPaths.push(candidate.entryPath);
        currentFreeMb = await getFreeDiskMb();
      } catch (err) {
        errors.push({
          path: candidate.entryPath,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    if (removedPaths.length > 0) {
      await this.pruneAllMirrors();
    }

    return { removedPaths, keptPaths, errors };
  }

  private async pruneAllMirrors(): Promise<void> {
    if (!(await pathExists(this.mirrorsDir))) {
      return;
    }
    const mirrors = await fs.readdir(this.mirrorsDir, { withFileTypes: true });
    for (const mirror of mirrors) {
      if (!mirror.isDirectory()) {
        continue;
      }
      const mirrorPath = path.join(this.mirrorsDir, mirror.name);
      if (await pathExists(path.join(mirrorPath, 'HEAD'))) {
        await this.withRepoLock(mirrorPath, async () => {
          await this.runGit(['--git-dir', mirrorPath, 'worktree', 'prune'], {
            allowNonZero: true,
          });
        }).catch(() => undefined);
      }
    }
  }

  /**
   * Lists existing session worktree directories under `<workspacesRoot>/sessions`.
   */
  async listSessionWorktrees(): Promise<string[]> {
    if (!(await pathExists(this.sessionsDir))) {
      return [];
    }
    const entries = await fs.readdir(this.sessionsDir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(this.sessionsDir, entry.name));
  }
}

function parseGitChanges(nameStatusOutput: string, numstatOutput: string): GitFileChange[] {
  const numstatByPath = new Map<string, { additions: number; deletions: number }>();

  for (const rawLine of numstatOutput.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    const additions = parts[0] === '-' ? 0 : Number.parseInt(parts[0] ?? '0', 10) || 0;
    const deletions = parts[1] === '-' ? 0 : Number.parseInt(parts[1] ?? '0', 10) || 0;
    const filePath = parts[parts.length - 1] ?? '';
    if (filePath) {
      numstatByPath.set(filePath, { additions, deletions });
    }
  }

  const changes: GitFileChange[] = [];
  for (const rawLine of nameStatusOutput.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split('\t');
    const code = parts[0] ?? '';
    if (!code) continue;

    if (code.startsWith('R') && parts.length >= 3) {
      const oldPath = parts[1] ?? '';
      const newPath = parts[2] ?? '';
      const counts = numstatByPath.get(newPath) ?? { additions: 0, deletions: 0 };
      changes.push({
        path: newPath,
        oldPath,
        status: 'renamed',
        additions: counts.additions,
        deletions: counts.deletions,
      });
      continue;
    }

    const filePath = parts[1] ?? '';
    if (!filePath) continue;
    const counts = numstatByPath.get(filePath) ?? { additions: 0, deletions: 0 };
    let status: GitFileChange['status'] = 'modified';
    if (code.startsWith('A')) {
      status = 'added';
    } else if (code.startsWith('D')) {
      status = 'deleted';
    } else if (code.startsWith('C')) {
      status = 'added';
    }

    changes.push({
      path: filePath,
      status,
      additions: counts.additions,
      deletions: counts.deletions,
    });
  }

  return changes;
}
