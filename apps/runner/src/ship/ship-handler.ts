import path from 'node:path';
import type { ReleaseBump } from '@agentmesh/shared';
import { buildGitEnv, type GitWorktreeManager } from '../git/worktree-manager.js';
import {
  execInProcessGroup,
  type ExecInProcessGroupOptions,
  type ExecInProcessGroupResult,
} from '../process/kill-tree.js';
import type {
  ServerRequestShipActionMessage,
  ShipActionHandler,
  ShipActionOutcome,
} from '../runner-daemon.js';

export type ShipCommandRunner = (
  command: string,
  args: readonly string[],
  options?: ExecInProcessGroupOptions,
) => Promise<ExecInProcessGroupResult>;

export interface RunnerShipHandlerOptions {
  /**
   * Optional PAT resolver for repository-scoped Git/GitHub operations.
   * Falls back to `AGENTMESH_GIT_PAT` / `GITHUB_PAT` / `GH_TOKEN` (never `COPILOT_GITHUB_TOKEN`).
   */
  getRepoPat?: (req: ServerRequestShipActionMessage) => Promise<string | undefined> | string | undefined;
  /** Optional custom subprocess executor (for unit tests). */
  execCommand?: ShipCommandRunner;
  /** Command timeout in milliseconds (default 120_000). */
  timeoutMs?: number;
  /** Base environment to inherit from (default `process.env`, injectable for tests). */
  baseEnv?: NodeJS.ProcessEnv;
}

export interface OpenPrActionResult {
  prNumber: number;
  prUrl: string;
  branchName: string;
  existing: boolean;
}

export interface CutReleaseActionResult {
  releaseTag: string;
  releaseUrl: string | null;
  targetCommitish: string;
  previousTag: string;
  ghReleaseCreated: boolean;
}

const DEFAULT_SHIP_TIMEOUT_MS = 120_000;

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function parseSemverTag(tag: string, tagPrefix: string): ParsedSemver | null {
  const trimmed = tag.trim();
  const re = new RegExp(`^${escapeRegExp(tagPrefix)}(\\d+)\\.(\\d+)\\.(\\d+)$`);
  const match = re.exec(trimmed);
  if (!match) {
    return null;
  }
  const major = Number.parseInt(match[1] ?? '', 10);
  const minor = Number.parseInt(match[2] ?? '', 10);
  const patch = Number.parseInt(match[3] ?? '', 10);
  if (!Number.isFinite(major) || !Number.isFinite(minor) || !Number.isFinite(patch)) {
    return null;
  }
  return { major, minor, patch };
}

function compareSemver(a: ParsedSemver, b: ParsedSemver): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  return a.patch - b.patch;
}

/**
 * Finds the highest numeric semver tag matching `<tagPrefix><major>.<minor>.<patch>`.
 * Ignores prerelease tags and non-semver tags.
 */
export function findLatestSemverTag(
  tags: readonly string[],
  tagPrefix = 'v',
): string | null {
  let bestTag: string | null = null;
  let bestParsed: ParsedSemver | null = null;

  for (const rawTag of tags) {
    const parsed = parseSemverTag(rawTag, tagPrefix);
    if (!parsed) {
      continue;
    }
    if (!bestParsed || compareSemver(parsed, bestParsed) > 0) {
      bestParsed = parsed;
      bestTag = rawTag.trim();
    }
  }

  return bestTag;
}

/**
 * Computes the next semver tag from `latestTag` (defaults to `<tagPrefix>0.0.0` when null/empty).
 */
export function bumpSemverTag(
  latestTag: string | null | undefined,
  bump: ReleaseBump,
  tagPrefix = 'v',
): string {
  const baseTag = latestTag && latestTag.trim().length > 0 ? latestTag.trim() : `${tagPrefix}0.0.0`;
  const parsed = parseSemverTag(baseTag, tagPrefix);
  if (!parsed) {
    throw new Error(`Invalid semver tag "${baseTag}" for prefix "${tagPrefix}"`);
  }

  let { major, minor, patch } = parsed;
  switch (bump) {
    case 'major':
      major += 1;
      minor = 0;
      patch = 0;
      break;
    case 'minor':
      minor += 1;
      patch = 0;
      break;
    case 'patch':
      patch += 1;
      break;
  }

  return `${tagPrefix}${major}.${minor}.${patch}`;
}

/**
 * Extracts a GitHub pull request number from a PR URL (e.g. `https://github.com/o/r/pull/42`).
 */
export function parsePrUrlNumber(url: string): number | null {
  const match = /\/pull\/(\d+)(?:[/?#]|$)/.exec(url.trim());
  if (!match?.[1]) {
    return null;
  }
  const num = Number.parseInt(match[1], 10);
  return Number.isInteger(num) && num > 0 ? num : null;
}

/**
 * Builds an isolated child environment for `gh` CLI commands.
 * - Always strips `COPILOT_GITHUB_TOKEN` so Copilot credentials never leak into repo ship actions.
 * - Injects `GH_TOKEN=<repoPat>` cleanly and removes competing `GITHUB_TOKEN` when a repo PAT is provided.
 */
export function buildShipGhEnv(
  repoPat?: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  delete env.COPILOT_GITHUB_TOKEN;
  env.GIT_TERMINAL_PROMPT = '0';

  if (repoPat && repoPat.trim().length > 0) {
    env.GH_TOKEN = repoPat.trim();
    delete env.GITHUB_TOKEN;
  }

  return env;
}

function buildIsolatedGitEnv(
  remoteUrl: string | undefined,
  repoPat: string | undefined,
  baseEnv: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const merged = buildGitEnv(remoteUrl, repoPat);
  // Apply caller-supplied baseEnv overrides (primarily for tests) while preserving PAT isolation.
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  delete env.COPILOT_GITHUB_TOKEN;
  delete env.GIT_CONFIG_COUNT;
  for (const key of Object.keys(env)) {
    if (key.startsWith('GIT_CONFIG_KEY_') || key.startsWith('GIT_CONFIG_VALUE_')) {
      delete env[key];
    }
  }
  env.GIT_TERMINAL_PROMPT = '0';
  if (merged.GIT_CONFIG_COUNT) {
    env.GIT_CONFIG_COUNT = merged.GIT_CONFIG_COUNT;
    env.GIT_CONFIG_KEY_0 = merged.GIT_CONFIG_KEY_0;
    env.GIT_CONFIG_VALUE_0 = merged.GIT_CONFIG_VALUE_0;
    env.GIT_CONFIG_KEY_1 = merged.GIT_CONFIG_KEY_1;
    env.GIT_CONFIG_VALUE_1 = merged.GIT_CONFIG_VALUE_1;
  }
  return env;
}

async function resolvePat(
  req: ServerRequestShipActionMessage,
  options: RunnerShipHandlerOptions,
  baseEnv: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  if (options.getRepoPat) {
    const resolved = await options.getRepoPat(req);
    if (resolved && resolved.trim().length > 0) {
      return resolved.trim();
    }
  }

  if (typeof req.githubPat === 'string' && req.githubPat.trim().length > 0) {
    return req.githubPat.trim();
  }

  // Dedicated repo PAT environment fallbacks — intentionally NEVER reads COPILOT_GITHUB_TOKEN
  const envPat = baseEnv.AGENTMESH_GIT_PAT ?? baseEnv.GITHUB_PAT ?? baseEnv.GH_TOKEN;
  return envPat && envPat.trim().length > 0 ? envPat.trim() : undefined;
}

function extractFirstUrl(text: string): string | null {
  const match = /https?:\/\/[^\s"'<>]+/.exec(text);
  return match?.[0] ?? null;
}

/**
 * Creates a `ShipActionHandler` for `RunnerDaemon` supporting:
 * - `push` (`commit_and_push`): commits dirty worktree changes and pushes with isolated PAT auth
 * - `create_pr` (`open_pr`): detects existing open PR or creates one via `gh pr create` with `GH_TOKEN` isolation
 * - `create_release` (`cut_release`): fetches base branch + tags, bumps semver tag, and pushes the annotated tag (GitHub Release resolution/creation is handled server-side after release pipelines finish)
 */
export function createRunnerShipHandler(
  options: RunnerShipHandlerOptions = {},
): ShipActionHandler {
  const execCommand = options.execCommand ?? execInProcessGroup;
  const timeoutMs = options.timeoutMs ?? DEFAULT_SHIP_TIMEOUT_MS;

  return async function handleShipAction(
    req: ServerRequestShipActionMessage,
    worktreeManager: GitWorktreeManager,
    signal: AbortSignal,
  ): Promise<ShipActionOutcome> {
    const baseEnv = options.baseEnv ?? process.env;
    const pat = await resolvePat(req, options, baseEnv);
    const worktreePath = path.resolve(req.worktreePath);

    switch (req.action) {
      case 'push': {
        const commitMsg = req.prTitle?.trim() || `AgentMesh ship push (${req.branchName})`;
        const result = await worktreeManager.commitAndPush(
          worktreePath,
          req.branchName,
          commitMsg,
          pat,
        );
        return {
          exitCode: 0,
          stdout: JSON.stringify(result),
          stderr: '',
        };
      }

      case 'create_pr': {
        return handleOpenPr({
          req,
          worktreePath,
          pat,
          baseEnv,
          execCommand,
          timeoutMs,
          signal,
        });
      }

      case 'create_release': {
        return handleCutRelease({
          req,
          worktreePath,
          pat,
          baseEnv,
          execCommand,
          timeoutMs,
          signal,
        });
      }

      default:
        return {
          exitCode: 1,
          stdout: '',
          stderr: `Ship action "${req.action}" is handled server-side or not supported on runner`,
          error: `Unsupported runner ship action "${req.action}"`,
        };
    }
  };
}

interface ActionContext {
  req: ServerRequestShipActionMessage;
  worktreePath: string;
  pat?: string;
  baseEnv: NodeJS.ProcessEnv;
  execCommand: ShipCommandRunner;
  timeoutMs: number;
  signal: AbortSignal;
}

async function handleOpenPr(ctx: ActionContext): Promise<ShipActionOutcome> {
  const { req, worktreePath, pat, baseEnv, execCommand, timeoutMs, signal } = ctx;
  const ghEnv = buildShipGhEnv(pat, baseEnv);

  // 1. Check for an existing open PR for this branch to keep open_pr idempotent
  const listRes = await execCommand(
    'gh',
    ['pr', 'list', '--head', req.branchName, '--state', 'open', '--json', 'number,url'],
    {
      cwd: worktreePath,
      env: ghEnv,
      timeoutMs,
      signal,
    },
  );

  if (listRes.exitCode !== 0) {
    const errMsg = listRes.stderr.trim() || listRes.stdout.trim() || 'gh pr list failed';
    return {
      exitCode: listRes.exitCode,
      stdout: listRes.stdout,
      stderr: listRes.stderr,
      error: `Failed to check existing pull requests: ${errMsg}`,
    };
  }

  let existingList: Array<{ number?: number; url?: string }> = [];
  if (listRes.stdout.trim().length > 0) {
    try {
      const parsed: unknown = JSON.parse(listRes.stdout);
      if (Array.isArray(parsed)) {
        existingList = parsed as Array<{ number?: number; url?: string }>;
      }
    } catch {
      // Ignore malformed JSON from empty/non-JSON output and fall through to creation
    }
  }

  const existingPr = existingList.find(
    (item) => typeof item.number === 'number' && typeof item.url === 'string' && item.url.length > 0,
  );
  if (existingPr && existingPr.number && existingPr.url) {
    const payload: OpenPrActionResult = {
      prNumber: existingPr.number,
      prUrl: existingPr.url,
      branchName: req.branchName,
      existing: true,
    };
    return {
      exitCode: 0,
      stdout: JSON.stringify(payload),
      stderr: '',
    };
  }

  // 2. Create a new PR
  const title = req.prTitle?.trim() || `Ship ${req.branchName}`;
  const body = req.prBody?.trim() || `Automated pull request opened by AgentMesh for branch \`${req.branchName}\`.`;
  const baseBranch = req.baseBranch || req.policy.defaultBaseBranch || 'main';

  const createRes = await execCommand(
    'gh',
    [
      'pr',
      'create',
      '--head',
      req.branchName,
      '--base',
      baseBranch,
      '--title',
      title,
      '--body',
      body,
    ],
    {
      cwd: worktreePath,
      env: ghEnv,
      timeoutMs,
      signal,
    },
  );

  if (createRes.exitCode !== 0) {
    const combinedOutput = `${createRes.stderr}\n${createRes.stdout}`;
    if (/already exists/i.test(combinedOutput)) {
      let existingUrl =
        extractFirstUrl(createRes.stderr) ?? extractFirstUrl(createRes.stdout);
      let existingNumber = existingUrl ? parsePrUrlNumber(existingUrl) : null;

      if (!existingUrl || !existingNumber) {
        const fallbackListRes = await execCommand(
          'gh',
          ['pr', 'list', '--head', req.branchName, '--state', 'open', '--json', 'number,url'],
          {
            cwd: worktreePath,
            env: ghEnv,
            timeoutMs,
            signal,
          },
        );
        if (fallbackListRes.exitCode === 0 && fallbackListRes.stdout.trim().length > 0) {
          try {
            const parsed: unknown = JSON.parse(fallbackListRes.stdout);
            if (Array.isArray(parsed)) {
              const found = (parsed as Array<{ number?: number; url?: string }>).find(
                (item) =>
                  typeof item.number === 'number' &&
                  typeof item.url === 'string' &&
                  item.url.length > 0,
              );
              if (found?.number && found?.url) {
                existingNumber = found.number;
                existingUrl = found.url;
              }
            }
          } catch {
            // Fall through to gh pr view / error
          }
        }
      }

      if (!existingUrl || !existingNumber) {
        const viewRes = await execCommand(
          'gh',
          ['pr', 'view', req.branchName, '--json', 'number,url'],
          {
            cwd: worktreePath,
            env: ghEnv,
            timeoutMs,
            signal,
          },
        );
        if (viewRes.exitCode === 0 && viewRes.stdout.trim().length > 0) {
          try {
            const viewed = JSON.parse(viewRes.stdout) as { number?: number; url?: string };
            if (typeof viewed.url === 'string' && viewed.url.length > 0) {
              existingUrl = viewed.url;
            }
            if (typeof viewed.number === 'number') {
              existingNumber = viewed.number;
            }
          } catch {
            // Fall through to error
          }
        }
      }

      if (existingUrl && existingNumber) {
        const payload: OpenPrActionResult = {
          prNumber: existingNumber,
          prUrl: existingUrl,
          branchName: req.branchName,
          existing: true,
        };
        return {
          exitCode: 0,
          stdout: JSON.stringify(payload),
          stderr: '',
        };
      }
    }

    const errMsg = createRes.stderr.trim() || createRes.stdout.trim() || 'gh pr create failed';
    return {
      exitCode: createRes.exitCode,
      stdout: createRes.stdout,
      stderr: createRes.stderr,
      error: `Failed to create pull request: ${errMsg}`,
    };
  }

  let prUrl = extractFirstUrl(createRes.stdout) ?? extractFirstUrl(createRes.stderr);
  let prNumber = prUrl ? parsePrUrlNumber(prUrl) : null;

  if (!prUrl || !prNumber) {
    const viewRes = await execCommand(
      'gh',
      ['pr', 'view', req.branchName, '--json', 'number,url'],
      {
        cwd: worktreePath,
        env: ghEnv,
        timeoutMs,
        signal,
      },
    );
    if (viewRes.exitCode === 0 && viewRes.stdout.trim()) {
      try {
        const viewed = JSON.parse(viewRes.stdout) as { number?: number; url?: string };
        if (typeof viewed.url === 'string') prUrl = viewed.url;
        if (typeof viewed.number === 'number') prNumber = viewed.number;
      } catch {
        // Handled below
      }
    }
  }

  if (!prUrl || !prNumber) {
    return {
      exitCode: 1,
      stdout: createRes.stdout,
      stderr: createRes.stderr,
      error: 'Pull request created but could not determine PR number and URL',
    };
  }

  const payload: OpenPrActionResult = {
    prNumber,
    prUrl,
    branchName: req.branchName,
    existing: false,
  };

  return {
    exitCode: 0,
    stdout: JSON.stringify(payload),
    stderr: '',
  };
}

async function handleCutRelease(ctx: ActionContext): Promise<ShipActionOutcome> {
  const { req, worktreePath, pat, baseEnv, execCommand, timeoutMs, signal } = ctx;
  const targetBranch = req.policy.releaseBranch || req.baseBranch || req.policy.defaultBaseBranch || 'main';
  const tagPrefix = req.policy.tagPrefix ?? 'v';
  const bump: ReleaseBump = req.policy.releaseBump ?? 'patch';

  const remoteUrlRes = await execCommand(
    'git',
    ['-C', worktreePath, 'remote', 'get-url', 'origin'],
    {
      cwd: worktreePath,
      env: buildIsolatedGitEnv(undefined, undefined, baseEnv),
      timeoutMs,
      signal,
    },
  );
  const remoteUrl = remoteUrlRes.exitCode === 0 ? remoteUrlRes.stdout.trim() : undefined;
  const gitEnv = buildIsolatedGitEnv(remoteUrl, pat, baseEnv);

  // 1. Fetch latest default/release branch and tags from origin.
  // `--force` keeps a stale local tag (e.g. left behind by a previous crashed
  // cut_release attempt) from aborting the fetch with "(would clobber existing tag)".
  const fetchRes = await execCommand(
    'git',
    ['-C', worktreePath, 'fetch', 'origin', targetBranch, '--tags', '--force'],
    {
      cwd: worktreePath,
      env: gitEnv,
      timeoutMs,
      signal,
    },
  );
  if (fetchRes.exitCode !== 0) {
    return {
      exitCode: fetchRes.exitCode,
      stdout: fetchRes.stdout,
      stderr: fetchRes.stderr,
      error: `Failed to fetch origin/${targetBranch} and tags: ${fetchRes.stderr.trim() || fetchRes.stdout.trim()}`,
    };
  }

  // 2. Read semver tags and compute next tag
  const tagListRes = await execCommand(
    'git',
    ['-C', worktreePath, 'tag', '--list', `${tagPrefix}*.*.*`],
    {
      cwd: worktreePath,
      env: gitEnv,
      timeoutMs,
      signal,
    },
  );
  if (tagListRes.exitCode !== 0) {
    return {
      exitCode: tagListRes.exitCode,
      stdout: tagListRes.stdout,
      stderr: tagListRes.stderr,
      error: `Failed to list git tags: ${tagListRes.stderr.trim()}`,
    };
  }

  const tags = tagListRes.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  let latestTag = findLatestSemverTag(tags, tagPrefix);
  let previousTag = latestTag ?? `${tagPrefix}0.0.0`;
  let nextTag = req.releaseVersion?.trim() || bumpSemverTag(latestTag, bump, tagPrefix);

  // 3. Resolve target commit SHA on origin/<targetBranch> (fallback HEAD)
  let targetCommitish = '';
  for (const ref of [`origin/${targetBranch}`, 'FETCH_HEAD', 'HEAD']) {
    const revRes = await execCommand('git', ['-C', worktreePath, 'rev-parse', ref], {
      cwd: worktreePath,
      env: gitEnv,
      timeoutMs,
      signal,
    });
    if (revRes.exitCode === 0 && revRes.stdout.trim()) {
      targetCommitish = revRes.stdout.trim();
      break;
    }
  }
  if (!targetCommitish) {
    return {
      exitCode: 1,
      stdout: '',
      stderr: `Unable to resolve commit SHA for origin/${targetBranch}`,
      error: `Unable to resolve commit SHA for origin/${targetBranch}`,
    };
  }

  // 3b. When reusing a failed release tag, delete the existing remote + local tag first
  // so pushing the new annotated tag triggers a fresh `on: push: tags:` workflow run.
  if (req.replaceExistingTag === true && req.releaseVersion?.trim()) {
    const deleteRemoteRes = await execCommand(
      'git',
      ['-C', worktreePath, 'push', 'origin', `:refs/tags/${nextTag}`],
      {
        cwd: worktreePath,
        env: gitEnv,
        timeoutMs,
        signal,
      },
    );
    if (deleteRemoteRes.exitCode !== 0) {
      const errText = `${deleteRemoteRes.stderr}\n${deleteRemoteRes.stdout}`.toLowerCase();
      const isMissingRef =
        errText.includes('remote ref does not exist') || errText.includes('does not exist');
      if (!isMissingRef) {
        return {
          exitCode: deleteRemoteRes.exitCode,
          stdout: deleteRemoteRes.stdout,
          stderr: deleteRemoteRes.stderr,
          error: `Failed to delete existing remote tag ${nextTag}: ${deleteRemoteRes.stderr.trim() || deleteRemoteRes.stdout.trim()}`,
        };
      }
    }

    await execCommand('git', ['-C', worktreePath, 'tag', '-d', nextTag], {
      cwd: worktreePath,
      env: gitEnv,
      timeoutMs,
      signal,
    });
  }

  // 4. Create annotated tag and push it to origin
  const tagMessage = req.releaseNotes?.trim() || `Release ${nextTag}`;
  const createTagRes = await execCommand(
    'git',
    ['-C', worktreePath, 'tag', '-a', nextTag, targetCommitish, '-m', tagMessage],
    {
      cwd: worktreePath,
      env: gitEnv,
      timeoutMs,
      signal,
    },
  );
  if (createTagRes.exitCode !== 0) {
    return {
      exitCode: createTagRes.exitCode,
      stdout: createTagRes.stdout,
      stderr: createTagRes.stderr,
      error: `Failed to create annotated tag ${nextTag}: ${createTagRes.stderr.trim() || createTagRes.stdout.trim()}`,
    };
  }

  const pushTagRes = await execCommand(
    'git',
    ['-C', worktreePath, 'push', 'origin', `refs/tags/${nextTag}`],
    {
      cwd: worktreePath,
      env: gitEnv,
      timeoutMs,
      signal,
    },
  );
  if (pushTagRes.exitCode !== 0) {
    // Tag-collision retry: a concurrent release may have claimed the same computed
    // semver tag between our fetch and push. When the tag was not explicitly pinned
    // (and we are not force-replacing an existing tag), re-fetch origin, recompute
    // the next tag from the freshest tag list, re-tag, and retry the push once.
    const pushErrText = `${pushTagRes.stderr}\n${pushTagRes.stdout}`;
    const isTagCollision =
      /already exists|fetch first|non-fast-forward|rejected/i.test(pushErrText);
    const canRetryBump =
      req.replaceExistingTag !== true &&
      !req.releaseVersion?.trim() &&
      isTagCollision;

    if (!canRetryBump) {
      return {
        exitCode: pushTagRes.exitCode,
        stdout: pushTagRes.stdout,
        stderr: pushTagRes.stderr,
        error: `Failed to push tag ${nextTag}: ${pushTagRes.stderr.trim() || pushTagRes.stdout.trim()}`,
      };
    }

    // `--force` is required here: the colliding local tag `nextTag` still exists
    // with a different OID than origin's, and without --force git aborts the
    // refetch with "(would clobber existing tag)" before we can re-tag.
    const refetchRes = await execCommand(
      'git',
      ['-C', worktreePath, 'fetch', 'origin', targetBranch, '--tags', '--force'],
      {
        cwd: worktreePath,
        env: gitEnv,
        timeoutMs,
        signal,
      },
    );
    if (refetchRes.exitCode !== 0) {
      return {
        exitCode: refetchRes.exitCode,
        stdout: refetchRes.stdout,
        stderr: refetchRes.stderr,
        error: `Tag ${nextTag} collision; refetch failed: ${refetchRes.stderr.trim() || refetchRes.stdout.trim()}`,
      };
    }

    const retryTagListRes = await execCommand(
      'git',
      ['-C', worktreePath, 'tag', '--list', `${tagPrefix}*.*.*`],
      {
        cwd: worktreePath,
        env: gitEnv,
        timeoutMs,
        signal,
      },
    );
    if (retryTagListRes.exitCode !== 0) {
      return {
        exitCode: retryTagListRes.exitCode,
        stdout: retryTagListRes.stdout,
        stderr: retryTagListRes.stderr,
        error: `Tag ${nextTag} collision; failed to re-list git tags: ${retryTagListRes.stderr.trim()}`,
      };
    }

    const retryTags = retryTagListRes.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    const retryLatestTag = findLatestSemverTag(retryTags, tagPrefix);
    const retryNextTag = bumpSemverTag(retryLatestTag, bump, tagPrefix);
    if (retryNextTag === nextTag) {
      return {
        exitCode: pushTagRes.exitCode,
        stdout: pushTagRes.stdout,
        stderr: pushTagRes.stderr,
        error: `Failed to push tag ${nextTag}: ${pushTagRes.stderr.trim() || pushTagRes.stdout.trim()}`,
      };
    }

    // Resolve the freshest origin/<targetBranch> SHA for the re-tagged release.
    let retryCommitish = '';
    for (const ref of [`origin/${targetBranch}`, 'FETCH_HEAD']) {
      const revRes = await execCommand('git', ['-C', worktreePath, 'rev-parse', ref], {
        cwd: worktreePath,
        env: gitEnv,
        timeoutMs,
        signal,
      });
      if (revRes.exitCode === 0 && revRes.stdout.trim()) {
        retryCommitish = revRes.stdout.trim();
        break;
      }
    }
    if (!retryCommitish) {
      return {
        exitCode: 1,
        stdout: '',
        stderr: `Tag ${nextTag} collision; unable to resolve commit SHA for origin/${targetBranch} after refetch`,
        error: `Tag ${nextTag} collision; unable to resolve commit SHA for origin/${targetBranch} after refetch`,
      };
    }

    // Drop the stale local tag from the failed attempt, then re-tag and push once.
    await execCommand('git', ['-C', worktreePath, 'tag', '-d', nextTag], {
      cwd: worktreePath,
      env: gitEnv,
      timeoutMs,
      signal,
    });

    const createRetryTagRes = await execCommand(
      'git',
      ['-C', worktreePath, 'tag', '-a', retryNextTag, retryCommitish, '-m', tagMessage],
      {
        cwd: worktreePath,
        env: gitEnv,
        timeoutMs,
        signal,
      },
    );
    if (createRetryTagRes.exitCode !== 0) {
      return {
        exitCode: createRetryTagRes.exitCode,
        stdout: createRetryTagRes.stdout,
        stderr: createRetryTagRes.stderr,
        error: `Failed to create annotated tag ${retryNextTag} after collision: ${createRetryTagRes.stderr.trim() || createRetryTagRes.stdout.trim()}`,
      };
    }

    const retryPushRes = await execCommand(
      'git',
      ['-C', worktreePath, 'push', 'origin', `refs/tags/${retryNextTag}`],
      {
        cwd: worktreePath,
        env: gitEnv,
        timeoutMs,
        signal,
      },
    );
    if (retryPushRes.exitCode !== 0) {
      return {
        exitCode: retryPushRes.exitCode,
        stdout: retryPushRes.stdout,
        stderr: retryPushRes.stderr,
        error: `Failed to push tag ${retryNextTag} after collision retry: ${retryPushRes.stderr.trim() || retryPushRes.stdout.trim()}`,
      };
    }

    latestTag = retryLatestTag;
    previousTag = retryLatestTag ?? `${tagPrefix}0.0.0`;
    nextTag = retryNextTag;
    targetCommitish = retryCommitish;
  }

  // Server-side ShipRunner handles waiting for tag-triggered release workflows and
  // either resolving the CI-published GitHub Release or creating one if opted in.
  const payload: CutReleaseActionResult = {
    releaseTag: nextTag,
    releaseUrl: null,
    targetCommitish,
    previousTag,
    ghReleaseCreated: false,
  };

  return {
    exitCode: 0,
    stdout: JSON.stringify(payload),
    stderr: '',
  };
}
