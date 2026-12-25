import path from 'node:path';
import type { RepoFileEntry } from '@agentmesh/shared';
import { execInProcessGroup } from '../process/kill-tree.js';
import type { GitWorktreeManager } from './worktree-manager.js';

export interface RepoListFilesOptions {
  repoSlug: string;
  cloneUrl: string;
  defaultBranch: string;
  githubPat?: string | null;
  path?: string;
  ref?: string;
  maxDepth?: number;
  maxEntries?: number;
  minFetchIntervalMs?: number;
}

export interface RepoListFilesResult {
  ok: boolean;
  ref: string;
  resolvedCommit?: string | null;
  entries: RepoFileEntry[];
  truncated: boolean;
  omittedSecretCount: number;
  error?: string | null;
}

export interface RepoReadFileOptions {
  repoSlug: string;
  cloneUrl: string;
  defaultBranch: string;
  githubPat?: string | null;
  path: string;
  ref?: string;
  startLine?: number;
  endLine?: number;
  maxBytes?: number;
  minFetchIntervalMs?: number;
}

export interface RepoReadFileResult {
  ok: boolean;
  ref: string;
  resolvedCommit?: string | null;
  path: string;
  content?: string;
  totalLines?: number;
  startLine?: number;
  endLine?: number;
  sizeBytes?: number;
  truncated: boolean;
  isBinary: boolean;
  error?: string | null;
}

const DEFAULT_MAX_DEPTH = 3;
const MAX_ALLOWED_DEPTH = 10;
const DEFAULT_MAX_ENTRIES = 500;
const MAX_ALLOWED_ENTRIES = 2000;
const DEFAULT_MAX_BYTES = 128 * 1024;
const MAX_ALLOWED_BYTES = 512 * 1024;
const GIT_READ_TIMEOUT_MS = 30_000;

const SECRET_EXACT_BASENAMES = new Set([
  '.npmrc',
  '.pypirc',
  '.netrc',
  '.git-credentials',
  'secrets.yaml',
  'secrets.yml',
  'secrets.json',
  'credentials.json',
]);

const SECRET_EXT_PATTERNS = [
  /\.pem$/i,
  /\.key$/i,
  /\.p12$/i,
  /\.pfx$/i,
  /\.jks$/i,
  /\.keystore$/i,
  /\.kdbx$/i,
  /\.tfstate(\.|$)/i,
];

const SECRET_BASENAME_PATTERNS = [
  /^\.env(\.|$)/i,
  /^id_rsa(\.|$)/i,
  /^id_ed25519(\.|$)/i,
  /^id_ecdsa(\.|$)/i,
  /^id_dsa(\.|$)/i,
  /^service-account.*\.json$/i,
];

/**
 * Returns true if any segment of a repo-relative path matches the secret-file denylist.
 */
export function isSecretRepoPath(repoPath: string): boolean {
  const normalized = repoPath.replace(/\\/g, '/');
  const segments = normalized.split('/').filter(Boolean);
  for (const seg of segments) {
    const lower = seg.toLowerCase();
    if (SECRET_EXACT_BASENAMES.has(lower)) return true;
    if (SECRET_EXT_PATTERNS.some((re) => re.test(seg))) return true;
    if (SECRET_BASENAME_PATTERNS.some((re) => re.test(seg))) return true;
  }
  return false;
}

/**
 * Validates and normalizes a repo-relative path.
 * Rejects NUL bytes, leading `/`, Windows drive letters, backslashes, and `.` / `..` segments.
 */
export function validateRepoRelativePath(
  input: string | undefined,
  allowEmpty: boolean,
): { ok: true; value: string } | { ok: false; error: string } {
  if (input === undefined || input === '') {
    return allowEmpty
      ? { ok: true, value: '' }
      : { ok: false, error: 'Path is required.' };
  }
  if (input.includes('\0')) {
    return { ok: false, error: 'Path must not contain NUL bytes.' };
  }
  if (input.startsWith('/') || input.startsWith('\\')) {
    return { ok: false, error: 'Path must be relative to the repository root.' };
  }
  if (input.includes('\\')) {
    return { ok: false, error: 'Path must use forward slashes.' };
  }
  if (/^[a-zA-Z]:/.test(input)) {
    return { ok: false, error: 'Absolute Windows paths are not allowed.' };
  }
  const trimmed = input.replace(/\/+$/, '');
  if (!trimmed) {
    return allowEmpty
      ? { ok: true, value: '' }
      : { ok: false, error: 'Path is required.' };
  }
  const segments = trimmed.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') {
      return { ok: false, error: `Invalid path segment "${seg}".` };
    }
  }
  return { ok: true, value: segments.join('/') };
}

/**
 * Validates a git ref name to prevent flag injection and malformed revspecs.
 */
export function validateGitRef(ref: string): { ok: true; value: string } | { ok: false; error: string } {
  const trimmed = ref.trim();
  if (!trimmed) {
    return { ok: false, error: 'Git ref must not be empty.' };
  }
  if (trimmed.startsWith('-')) {
    return { ok: false, error: 'Git ref must not start with "-".' };
  }
  if (
    trimmed.includes('\0') ||
    trimmed.includes('..') ||
    trimmed.includes('@{') ||
    /\s/.test(trimmed) ||
    /[\x00-\x1f\x7f]/.test(trimmed)
  ) {
    return { ok: false, error: 'Invalid git ref.' };
  }
  return { ok: true, value: trimmed };
}

function redactPat(text: string, pat?: string | null): string {
  if (!pat || pat.length < 4) return text;
  return text.split(pat).join('[REDACTED]');
}

async function resolveCommit(
  mirrorPath: string,
  ref: string | undefined,
  defaultBranch: string,
): Promise<{ commit: string; resolvedRef: string } | null> {
  // `git clone --bare` freezes refs/heads/<branch> at the clone-time commit and
  // `fetch --prune` only maintains refs/remotes/origin/*, so remote-tracking
  // refs must win over bare names. `refs/heads/${ref}` is deliberately absent:
  // in a bare mirror it can only resolve to that frozen, stale local head.
  // The raw ref stays as the last fallback so full commit SHAs and explicit
  // fully-qualified refs (refs/tags/..., refs/remotes/...) still resolve.
  const candidates = ref
    ? [`origin/${ref}`, `refs/tags/${ref}`, ref]
    : [`origin/${defaultBranch}`, defaultBranch, 'HEAD'];

  for (const candidate of candidates) {
    const res = await execInProcessGroup(
      'git',
      ['--git-dir', mirrorPath, 'rev-parse', '--verify', `${candidate}^{commit}`],
      { timeoutMs: GIT_READ_TIMEOUT_MS },
    );
    if (res.exitCode === 0) {
      const commit = res.stdout.trim();
      if (/^[a-f0-9]{40,64}$/i.test(commit)) {
        return { commit, resolvedRef: candidate };
      }
    }
  }
  return null;
}

export async function listRepoFiles(
  worktreeManager: GitWorktreeManager,
  options: RepoListFilesOptions,
): Promise<RepoListFilesResult> {
  const pathCheck = validateRepoRelativePath(options.path, true);
  if (!pathCheck.ok) {
    return {
      ok: false,
      ref: options.ref ?? options.defaultBranch,
      entries: [],
      truncated: false,
      omittedSecretCount: 0,
      error: pathCheck.error,
    };
  }
  const subpath = pathCheck.value;
  if (subpath && isSecretRepoPath(subpath)) {
    return {
      ok: false,
      ref: options.ref ?? options.defaultBranch,
      entries: [],
      truncated: false,
      omittedSecretCount: 1,
      error: 'Access to secret files or directories is denied.',
    };
  }

  let validatedRef: string | undefined;
  if (options.ref !== undefined && options.ref.trim() !== '') {
    const refCheck = validateGitRef(options.ref);
    if (!refCheck.ok) {
      return {
        ok: false,
        ref: options.ref,
        entries: [],
        truncated: false,
        omittedSecretCount: 0,
        error: refCheck.error,
      };
    }
    validatedRef = refCheck.value;
  }

  const maxDepth = Math.min(Math.max(options.maxDepth ?? DEFAULT_MAX_DEPTH, 1), MAX_ALLOWED_DEPTH);
  const maxEntries = Math.min(
    Math.max(options.maxEntries ?? DEFAULT_MAX_ENTRIES, 1),
    MAX_ALLOWED_ENTRIES,
  );

  try {
    let mirrorPath = await worktreeManager.ensureMirrorFresh(
      options.repoSlug,
      options.cloneUrl,
      options.githubPat ?? undefined,
      options.minFetchIntervalMs,
    );
    let resolved = await resolveCommit(mirrorPath, validatedRef, options.defaultBranch);
    if (!resolved) {
      // Force one refresh in case the requested ref was just pushed.
      mirrorPath = await worktreeManager.ensureMirror(
        options.repoSlug,
        options.cloneUrl,
        options.githubPat ?? undefined,
      );
      resolved = await resolveCommit(mirrorPath, validatedRef, options.defaultBranch);
    }
    if (!resolved) {
      return {
        ok: false,
        ref: validatedRef ?? options.defaultBranch,
        entries: [],
        truncated: false,
        omittedSecretCount: 0,
        error: `Git ref "${validatedRef ?? options.defaultBranch}" not found.`,
      };
    }

    const args = ['--git-dir', mirrorPath, 'ls-tree', '-r', '-t', '-l', '-z', resolved.commit];
    if (subpath) {
      args.push('--', subpath);
    }
    const res = await execInProcessGroup('git', args, { timeoutMs: GIT_READ_TIMEOUT_MS });
    if (res.exitCode !== 0) {
      return {
        ok: false,
        ref: resolved.resolvedRef,
        resolvedCommit: resolved.commit,
        entries: [],
        truncated: false,
        omittedSecretCount: 0,
        error: redactPat(res.stderr.trim() || 'git ls-tree failed', options.githubPat),
      };
    }

    const records = res.stdout.split('\0').filter(Boolean);
    const entries: RepoFileEntry[] = [];
    let omittedSecretCount = 0;
    let truncated = false;
    const prefix = subpath ? `${subpath}/` : '';

    for (const record of records) {
      const tabIdx = record.indexOf('\t');
      if (tabIdx === -1) continue;
      const meta = record.slice(0, tabIdx).trim().split(/\s+/);
      const entryPath = record.slice(tabIdx + 1);
      const mode = meta[0] ?? '';
      const type = meta[1] ?? '';
      const sizeRaw = meta[3] ?? '';

      // Skip symlinks (120000) and submodules (160000).
      if (mode === '120000' || mode === '160000') continue;

      // `git ls-tree -r -t` with a subpath pathspec also emits the ancestor
      // trees along that path (and the subpath tree itself). Only entries
      // strictly under the requested subpath belong to the listing; anything
      // else is skipped so ancestors never leak and depth counts stay correct.
      if (subpath) {
        if (entryPath === subpath || !entryPath.startsWith(prefix)) continue;
      }

      const rel = subpath ? entryPath.slice(prefix.length) : entryPath;
      const depth = rel.split('/').length;
      if (depth > maxDepth) {
        // Deeper content exists but was omitted by the depth limit.
        truncated = true;
        continue;
      }

      if (isSecretRepoPath(entryPath)) {
        omittedSecretCount += 1;
        continue;
      }

      if (entries.length >= maxEntries) {
        truncated = true;
        break;
      }

      const kind = type === 'tree' ? 'dir' : 'file';
      const parsedSize = kind === 'file' && /^\d+$/.test(sizeRaw) ? Number(sizeRaw) : undefined;
      entries.push({
        path: entryPath,
        kind,
        ...(parsedSize !== undefined ? { sizeBytes: parsedSize } : {}),
      });
    }

    return {
      ok: true,
      ref: resolved.resolvedRef,
      resolvedCommit: resolved.commit,
      entries,
      truncated,
      omittedSecretCount,
    };
  } catch (err) {
    return {
      ok: false,
      ref: validatedRef ?? options.defaultBranch,
      entries: [],
      truncated: false,
      omittedSecretCount: 0,
      error: redactPat(err instanceof Error ? err.message : String(err), options.githubPat),
    };
  }
}

export async function readRepoFile(
  worktreeManager: GitWorktreeManager,
  options: RepoReadFileOptions,
): Promise<RepoReadFileResult> {
  const pathCheck = validateRepoRelativePath(options.path, false);
  if (!pathCheck.ok) {
    return {
      ok: false,
      ref: options.ref ?? options.defaultBranch,
      path: options.path,
      truncated: false,
      isBinary: false,
      error: pathCheck.error,
    };
  }
  const filePath = pathCheck.value;
  if (isSecretRepoPath(filePath)) {
    return {
      ok: false,
      ref: options.ref ?? options.defaultBranch,
      path: filePath,
      truncated: false,
      isBinary: false,
      error: 'Access to secret files is denied.',
    };
  }

  let validatedRef: string | undefined;
  if (options.ref !== undefined && options.ref.trim() !== '') {
    const refCheck = validateGitRef(options.ref);
    if (!refCheck.ok) {
      return {
        ok: false,
        ref: options.ref,
        path: filePath,
        truncated: false,
        isBinary: false,
        error: refCheck.error,
      };
    }
    validatedRef = refCheck.value;
  }

  const maxBytes = Math.min(Math.max(options.maxBytes ?? DEFAULT_MAX_BYTES, 1), MAX_ALLOWED_BYTES);

  try {
    let mirrorPath = await worktreeManager.ensureMirrorFresh(
      options.repoSlug,
      options.cloneUrl,
      options.githubPat ?? undefined,
      options.minFetchIntervalMs,
    );
    let resolved = await resolveCommit(mirrorPath, validatedRef, options.defaultBranch);
    if (!resolved) {
      mirrorPath = await worktreeManager.ensureMirror(
        options.repoSlug,
        options.cloneUrl,
        options.githubPat ?? undefined,
      );
      resolved = await resolveCommit(mirrorPath, validatedRef, options.defaultBranch);
    }
    if (!resolved) {
      return {
        ok: false,
        ref: validatedRef ?? options.defaultBranch,
        path: filePath,
        truncated: false,
        isBinary: false,
        error: `Git ref "${validatedRef ?? options.defaultBranch}" not found.`,
      };
    }

    // Verify entry exists and is a regular blob (not a symlink, tree, or submodule).
    const treeRes = await execInProcessGroup(
      'git',
      ['--git-dir', mirrorPath, 'ls-tree', '-l', '-z', resolved.commit, '--', filePath],
      { timeoutMs: GIT_READ_TIMEOUT_MS },
    );
    const treeRecord = treeRes.stdout.split('\0').find(Boolean);
    if (treeRes.exitCode !== 0 || !treeRecord) {
      return {
        ok: false,
        ref: resolved.resolvedRef,
        resolvedCommit: resolved.commit,
        path: filePath,
        truncated: false,
        isBinary: false,
        error: `File "${filePath}" not found at ref "${resolved.resolvedRef}".`,
      };
    }
    const tabIdx = treeRecord.indexOf('\t');
    const meta = (tabIdx === -1 ? treeRecord : treeRecord.slice(0, tabIdx)).trim().split(/\s+/);
    const mode = meta[0] ?? '';
    const type = meta[1] ?? '';
    const sizeBytes = /^\d+$/.test(meta[3] ?? '') ? Number(meta[3]) : undefined;

    if (mode === '120000') {
      return {
        ok: false,
        ref: resolved.resolvedRef,
        resolvedCommit: resolved.commit,
        path: filePath,
        truncated: false,
        isBinary: false,
        error: 'Reading symlinks is not allowed.',
      };
    }
    if (type !== 'blob') {
      return {
        ok: false,
        ref: resolved.resolvedRef,
        resolvedCommit: resolved.commit,
        path: filePath,
        truncated: false,
        isBinary: false,
        error: `"${filePath}" is not a regular file.`,
      };
    }

    const showRes = await execInProcessGroup(
      'git',
      ['--git-dir', mirrorPath, 'show', `${resolved.commit}:${filePath}`],
      { timeoutMs: GIT_READ_TIMEOUT_MS },
    );
    if (showRes.exitCode !== 0) {
      return {
        ok: false,
        ref: resolved.resolvedRef,
        resolvedCommit: resolved.commit,
        path: filePath,
        truncated: false,
        isBinary: false,
        error: redactPat(showRes.stderr.trim() || 'git show failed', options.githubPat),
      };
    }

    const rawBuffer = Buffer.from(showRes.stdout, 'utf8');
    const probeSlice = rawBuffer.subarray(0, 8192);
    if (probeSlice.includes(0)) {
      return {
        ok: true,
        ref: resolved.resolvedRef,
        resolvedCommit: resolved.commit,
        path: filePath,
        sizeBytes: sizeBytes ?? rawBuffer.byteLength,
        truncated: false,
        isBinary: true,
      };
    }

    const allLines = showRes.stdout.split('\n');
    const totalLines = allLines.length;
    const startLine = options.startLine ? Math.max(1, Math.min(options.startLine, totalLines)) : 1;
    const endLine = options.endLine
      ? Math.max(startLine, Math.min(options.endLine, totalLines))
      : totalLines;

    let selected = allLines.slice(startLine - 1, endLine).join('\n');
    let truncated = false;
    if (Buffer.byteLength(selected, 'utf8') > maxBytes) {
      selected = Buffer.from(selected, 'utf8').subarray(0, maxBytes).toString('utf8');
      truncated = true;
    }

    return {
      ok: true,
      ref: resolved.resolvedRef,
      resolvedCommit: resolved.commit,
      path: path.posix.normalize(filePath),
      content: selected,
      totalLines,
      startLine,
      endLine,
      sizeBytes: sizeBytes ?? rawBuffer.byteLength,
      truncated,
      isBinary: false,
    };
  } catch (err) {
    return {
      ok: false,
      ref: validatedRef ?? options.defaultBranch,
      path: filePath,
      truncated: false,
      isBinary: false,
      error: redactPat(err instanceof Error ? err.message : String(err), options.githubPat),
    };
  }
}
