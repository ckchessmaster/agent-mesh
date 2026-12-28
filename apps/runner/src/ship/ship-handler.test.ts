import { describe, expect, it, vi } from 'vitest';
import { ShipPolicySchema } from '@agentmesh/shared';
import type { GitWorktreeManager } from '../git/worktree-manager.js';
import type { ServerRequestShipActionMessage } from '../runner-daemon.js';
import {
  buildShipGhEnv,
  bumpSemverTag,
  createRunnerShipHandler,
  findLatestSemverTag,
  parsePrUrlNumber,
  type ShipCommandRunner,
} from './ship-handler.js';

function makeShipRequest(
  overrides: Partial<ServerRequestShipActionMessage> = {},
): ServerRequestShipActionMessage {
  return {
    type: 'request_ship_action',
    requestId: 'req-1',
    shipRunId: 'ship-1',
    sessionId: 'sess-1',
    worktreePath: '/tmp/worktree-sess-1',
    branchName: 'agentmesh/feat-1',
    baseBranch: 'main',
    action: 'push',
    policy: ShipPolicySchema.parse({}),
    ...overrides,
  };
}

function makeMockWorktreeManager() {
  return {
    commitAndPush: vi.fn(async (worktreePath: string, branchName: string) => ({
      committed: true,
      pushed: true,
      headCommit: 'abc1234',
      branchName,
      worktreePath,
    })),
  } as unknown as GitWorktreeManager & { commitAndPush: ReturnType<typeof vi.fn> };
}

describe('ship-handler helpers', () => {
  it('computes next semver tags and defaults to v0.0.0 when no tags exist', () => {
    expect(bumpSemverTag(null, 'patch')).toBe('v0.0.1');
    expect(bumpSemverTag(undefined, 'minor')).toBe('v0.1.0');
    expect(bumpSemverTag('', 'major')).toBe('v1.0.0');

    expect(bumpSemverTag('v1.2.3', 'patch')).toBe('v1.2.4');
    expect(bumpSemverTag('v1.2.3', 'minor')).toBe('v1.3.0');
    expect(bumpSemverTag('v1.2.3', 'major')).toBe('v2.0.0');

    expect(bumpSemverTag('1.4.9', 'minor', '')).toBe('1.5.0');
    expect(bumpSemverTag('rel-v2.0.1', 'patch', 'rel-v')).toBe('rel-v2.0.2');
  });

  it('finds the highest numeric semver tag while ignoring non-semver and prerelease tags', () => {
    const tags = ['v0.9.0', 'v0.10.0', 'v0.2.9', 'v1.0.0-alpha.1', 'release-old', 'v0.10.2'];
    expect(findLatestSemverTag(tags)).toBe('v0.10.2');
    expect(findLatestSemverTag(['not-a-tag', 'v1.0.0-rc.1'])).toBeNull();
  });

  it('parses GitHub PR numbers from URLs', () => {
    expect(parsePrUrlNumber('https://github.com/ckingdon/agent-mesh/pull/42')).toBe(42);
    expect(parsePrUrlNumber('https://github.com/ckingdon/agent-mesh/pull/108/files')).toBe(108);
    expect(parsePrUrlNumber('https://github.com/ckingdon/agent-mesh/issues/12')).toBeNull();
  });

  it('isolates GH_TOKEN and strictly strips COPILOT_GITHUB_TOKEN', () => {
    const baseEnv: NodeJS.ProcessEnv = {
      PATH: '/usr/bin',
      COPILOT_GITHUB_TOKEN: 'gho_copilot_must_never_leak',
      GITHUB_TOKEN: 'gho_ambient_token',
    };

    const withPat = buildShipGhEnv('ghp_repo_scoped_pat', baseEnv);
    expect(withPat.GH_TOKEN).toBe('ghp_repo_scoped_pat');
    expect(withPat.COPILOT_GITHUB_TOKEN).toBeUndefined();
    expect(withPat.GITHUB_TOKEN).toBeUndefined();
    expect(withPat.GIT_TERMINAL_PROMPT).toBe('0');

    const withoutPat = buildShipGhEnv(undefined, baseEnv);
    expect(withoutPat.COPILOT_GITHUB_TOKEN).toBeUndefined();
    expect(withoutPat.GIT_TERMINAL_PROMPT).toBe('0');
  });
});

describe('createRunnerShipHandler', () => {
  it('executes commit_and_push via worktreeManager with isolated PAT and never uses COPILOT_GITHUB_TOKEN', async () => {
    const worktreeManager = makeMockWorktreeManager();
    const handler = createRunnerShipHandler({
      getRepoPat: () => 'ghp_dedicated_repo_pat',
      baseEnv: {
        PATH: '/usr/bin',
        COPILOT_GITHUB_TOKEN: 'gho_copilot_do_not_use',
      },
    });

    const outcome = await handler(
      makeShipRequest({ action: 'push', prTitle: 'feat: ship loop' }),
      worktreeManager,
      new AbortController().signal,
    );

    expect(outcome.exitCode).toBe(0);
    expect(worktreeManager.commitAndPush).toHaveBeenCalledTimes(1);
    const [, branchArg, msgArg, patArg] = worktreeManager.commitAndPush.mock.calls[0]!;
    expect(branchArg).toBe('agentmesh/feat-1');
    expect(msgArg).toBe('feat: ship loop');
    expect(patArg).toBe('ghp_dedicated_repo_pat');

    // When no repo PAT is configured, COPILOT_GITHUB_TOKEN is still NEVER picked up
    const noPatWorktree = makeMockWorktreeManager();
    const noPatHandler = createRunnerShipHandler({
      baseEnv: {
        PATH: '/usr/bin',
        COPILOT_GITHUB_TOKEN: 'gho_copilot_do_not_use',
      },
    });
    await noPatHandler(
      makeShipRequest({ action: 'push' }),
      noPatWorktree,
      new AbortController().signal,
    );
    expect(noPatWorktree.commitAndPush.mock.calls[0]![3]).toBeUndefined();
  });

  it('detects an existing open PR for the branch without creating a duplicate', async () => {
    const calls: Array<{ cmd: string; args: readonly string[]; env?: NodeJS.ProcessEnv }> = [];
    const execCommand: ShipCommandRunner = async (cmd, args, opts) => {
      calls.push({ cmd, args, env: opts?.env });
      return {
        exitCode: 0,
        signal: null,
        stdout: JSON.stringify([
          { number: 77, url: 'https://github.com/ckingdon/agent-mesh/pull/77' },
        ]),
        stderr: '',
        timedOut: false,
        aborted: false,
      };
    };

    const handler = createRunnerShipHandler({
      getRepoPat: () => 'ghp_isolated_pat',
      execCommand,
      baseEnv: {
        PATH: '/usr/bin',
        COPILOT_GITHUB_TOKEN: 'gho_copilot_secret',
        GITHUB_TOKEN: 'gho_other_secret',
      },
    });

    const outcome = await handler(
      makeShipRequest({ action: 'create_pr' }),
      makeMockWorktreeManager(),
      new AbortController().signal,
    );

    expect(outcome.exitCode).toBe(0);
    expect(JSON.parse(outcome.stdout)).toEqual({
      prNumber: 77,
      prUrl: 'https://github.com/ckingdon/agent-mesh/pull/77',
      branchName: 'agentmesh/feat-1',
      existing: true,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.cmd).toBe('gh');
    expect(calls[0]!.args).toContain('list');
    expect(calls[0]!.env?.GH_TOKEN).toBe('ghp_isolated_pat');
    expect(calls[0]!.env?.COPILOT_GITHUB_TOKEN).toBeUndefined();
    expect(calls[0]!.env?.GITHUB_TOKEN).toBeUndefined();
  });

  it('creates a new PR via gh pr create when no existing open PR is found', async () => {
    const calls: Array<{ cmd: string; args: readonly string[]; env?: NodeJS.ProcessEnv }> = [];
    const execCommand: ShipCommandRunner = async (cmd, args, opts) => {
      calls.push({ cmd, args, env: opts?.env });
      if (args[0] === 'pr' && args[1] === 'list') {
        return {
          exitCode: 0,
          signal: null,
          stdout: '[]',
          stderr: '',
          timedOut: false,
          aborted: false,
        };
      }
      if (args[0] === 'pr' && args[1] === 'create') {
        return {
          exitCode: 0,
          signal: null,
          stdout: 'https://github.com/ckingdon/agent-mesh/pull/88\n',
          stderr: '',
          timedOut: false,
          aborted: false,
        };
      }
      throw new Error(`Unexpected command: ${cmd} ${args.join(' ')}`);
    };

    const handler = createRunnerShipHandler({
      getRepoPat: () => 'ghp_pr_create_pat',
      execCommand,
      baseEnv: { PATH: '/usr/bin', COPILOT_GITHUB_TOKEN: 'gho_copilot_secret' },
    });

    const outcome = await handler(
      makeShipRequest({
        action: 'create_pr',
        prTitle: 'feat: durable ship loop',
        prBody: 'Implements v3 ship loop',
      }),
      makeMockWorktreeManager(),
      new AbortController().signal,
    );

    expect(outcome.exitCode).toBe(0);
    expect(JSON.parse(outcome.stdout)).toEqual({
      prNumber: 88,
      prUrl: 'https://github.com/ckingdon/agent-mesh/pull/88',
      branchName: 'agentmesh/feat-1',
      existing: false,
    });
    expect(calls).toHaveLength(2);
    expect(calls[1]!.args).toEqual([
      'pr',
      'create',
      '--head',
      'agentmesh/feat-1',
      '--base',
      'main',
      '--title',
      'feat: durable ship loop',
      '--body',
      'Implements v3 ship loop',
    ]);
    expect(calls[1]!.env?.GH_TOKEN).toBe('ghp_pr_create_pat');
    expect(calls[1]!.env?.COPILOT_GITHUB_TOKEN).toBeUndefined();
  });

  it('cuts a release by bumping the latest semver tag and pushing the annotated tag without creating a GitHub Release early', async () => {
    const calls: Array<{ cmd: string; args: readonly string[]; env?: NodeJS.ProcessEnv }> = [];
    const execCommand: ShipCommandRunner = async (cmd, args, opts) => {
      calls.push({ cmd, args, env: opts?.env });

      if (cmd === 'git' && args.includes('get-url')) {
        return {
          exitCode: 0,
          signal: null,
          stdout: 'https://github.com/ckingdon/agent-mesh.git\n',
          stderr: '',
          timedOut: false,
          aborted: false,
        };
      }
      if (cmd === 'git' && args.includes('fetch')) {
        return { exitCode: 0, signal: null, stdout: '', stderr: '', timedOut: false, aborted: false };
      }
      if (cmd === 'git' && args.includes('--list')) {
        return {
          exitCode: 0,
          signal: null,
          stdout: 'v0.9.0\nv0.10.2\nv0.8.5\n',
          stderr: '',
          timedOut: false,
          aborted: false,
        };
      }
      if (cmd === 'git' && args.includes('rev-parse')) {
        return {
          exitCode: 0,
          signal: null,
          stdout: 'deadbeef1234567890\n',
          stderr: '',
          timedOut: false,
          aborted: false,
        };
      }
      if (cmd === 'git' && args.includes('tag') && args.includes('-a')) {
        return { exitCode: 0, signal: null, stdout: '', stderr: '', timedOut: false, aborted: false };
      }
      if (cmd === 'git' && args.includes('push')) {
        return { exitCode: 0, signal: null, stdout: '', stderr: '', timedOut: false, aborted: false };
      }
      throw new Error(`Unexpected command: ${cmd} ${args.join(' ')}`);
    };

    const handler = createRunnerShipHandler({
      getRepoPat: () => 'ghp_release_pat',
      execCommand,
      baseEnv: { PATH: '/usr/bin', COPILOT_GITHUB_TOKEN: 'gho_copilot_secret' },
    });

    const outcome = await handler(
      makeShipRequest({
        action: 'create_release',
        policy: ShipPolicySchema.parse({
          mode: 'merge_and_release',
          releaseBump: 'minor',
          createGithubRelease: true,
        }),
      }),
      makeMockWorktreeManager(),
      new AbortController().signal,
    );

    expect(outcome.exitCode).toBe(0);
    expect(JSON.parse(outcome.stdout)).toEqual({
      releaseTag: 'v0.11.0',
      releaseUrl: null,
      targetCommitish: 'deadbeef1234567890',
      previousTag: 'v0.10.2',
      ghReleaseCreated: false,
    });

    // Verify annotated tag creation & push used v0.11.0 and isolated env
    const tagCall = calls.find((c) => c.cmd === 'git' && c.args.includes('-a'));
    expect(tagCall?.args).toContain('v0.11.0');
    expect(tagCall?.args).toContain('deadbeef1234567890');
    expect(tagCall?.env?.COPILOT_GITHUB_TOKEN).toBeUndefined();

    const pushTagCall = calls.find((c) => c.cmd === 'git' && c.args.includes('push'));
    expect(pushTagCall?.args).toContain('refs/tags/v0.11.0');
    expect(pushTagCall?.env?.GIT_CONFIG_KEY_0).toBe('http.https://github.com/.extraHeader');
    expect(pushTagCall?.env?.COPILOT_GITHUB_TOKEN).toBeUndefined();

    // Never invokes `gh` during tag push even when createGithubRelease is true
    expect(calls.some((c) => c.cmd === 'gh')).toBe(false);
  });

  it('pushes tag and returns targetCommitish without invoking gh when merge_and_release is used', async () => {
    const execCommand: ShipCommandRunner = async (cmd, args) => {
      if (cmd === 'git' && args.includes('get-url')) {
        return { exitCode: 0, signal: null, stdout: 'https://github.com/o/r.git\n', stderr: '', timedOut: false, aborted: false };
      }
      if (cmd === 'git' && args.includes('fetch')) {
        return { exitCode: 0, signal: null, stdout: '', stderr: '', timedOut: false, aborted: false };
      }
      if (cmd === 'git' && args.includes('--list')) {
        return { exitCode: 0, signal: null, stdout: '', stderr: '', timedOut: false, aborted: false };
      }
      if (cmd === 'git' && args.includes('rev-parse')) {
        return { exitCode: 0, signal: null, stdout: 'feedface00112233\n', stderr: '', timedOut: false, aborted: false };
      }
      if (cmd === 'git') {
        return { exitCode: 0, signal: null, stdout: '', stderr: '', timedOut: false, aborted: false };
      }
      throw new Error(`Unexpected command: ${cmd}`);
    };

    const handler = createRunnerShipHandler({ execCommand });
    const outcome = await handler(
      makeShipRequest({
        action: 'create_release',
        policy: ShipPolicySchema.parse({ mode: 'merge_and_release', releaseBump: 'patch' }),
      }),
      makeMockWorktreeManager(),
      new AbortController().signal,
    );

    expect(outcome.exitCode).toBe(0);
    expect(JSON.parse(outcome.stdout)).toEqual({
      releaseTag: 'v0.0.1',
      releaseUrl: null,
      targetCommitish: 'feedface00112233',
      previousTag: 'v0.0.0',
      ghReleaseCreated: false,
    });
  });

  it('uses typed req.githubPat directly for push, create_pr, and create_release while stripping COPILOT_GITHUB_TOKEN', async () => {
    const worktreeManager = makeMockWorktreeManager();
    const calls: Array<{ cmd: string; args: readonly string[]; env?: NodeJS.ProcessEnv }> = [];
    const execCommand: ShipCommandRunner = async (cmd, args, opts) => {
      calls.push({ cmd, args, env: opts?.env });
      if (cmd === 'gh' && args[0] === 'pr' && args[1] === 'list') {
        return { exitCode: 0, signal: null, stdout: '[]', stderr: '', timedOut: false, aborted: false };
      }
      if (cmd === 'gh' && args[0] === 'pr' && args[1] === 'create') {
        return { exitCode: 0, signal: null, stdout: 'https://github.com/o/r/pull/99\n', stderr: '', timedOut: false, aborted: false };
      }
      if (cmd === 'git' && args.includes('get-url')) {
        return { exitCode: 0, signal: null, stdout: 'https://github.com/o/r.git\n', stderr: '', timedOut: false, aborted: false };
      }
      if (cmd === 'git' && args.includes('rev-parse')) {
        return { exitCode: 0, signal: null, stdout: 'cafebabe1234\n', stderr: '', timedOut: false, aborted: false };
      }
      if (cmd === 'git') {
        return { exitCode: 0, signal: null, stdout: '', stderr: '', timedOut: false, aborted: false };
      }
      throw new Error(`Unexpected command: ${cmd} ${args.join(' ')}`);
    };

    const handler = createRunnerShipHandler({
      execCommand,
      baseEnv: {
        PATH: '/usr/bin',
        COPILOT_GITHUB_TOKEN: 'gho_copilot_must_never_leak',
      },
    });

    // 1. push uses req.githubPat
    const pushOutcome = await handler(
      makeShipRequest({ action: 'push', githubPat: 'ghp_from_rpc_push' }),
      worktreeManager,
      new AbortController().signal,
    );
    expect(pushOutcome.exitCode).toBe(0);
    expect(worktreeManager.commitAndPush.mock.calls[0]?.[3]).toBe('ghp_from_rpc_push');

    // 2. create_pr uses req.githubPat in GH_TOKEN
    const prOutcome = await handler(
      makeShipRequest({ action: 'create_pr', githubPat: 'ghp_from_rpc_pr' }),
      worktreeManager,
      new AbortController().signal,
    );
    expect(prOutcome.exitCode).toBe(0);
    const prCreateCall = calls.find((c) => c.cmd === 'gh' && c.args[1] === 'create');
    expect(prCreateCall?.env?.GH_TOKEN).toBe('ghp_from_rpc_pr');
    expect(prCreateCall?.env?.COPILOT_GITHUB_TOKEN).toBeUndefined();

    // 3. create_release uses req.githubPat in git extraHeader and never creates a GitHub Release directly
    const relOutcome = await handler(
      makeShipRequest({
        action: 'create_release',
        githubPat: 'ghp_from_rpc_rel',
        policy: ShipPolicySchema.parse({ mode: 'merge_and_release', createGithubRelease: true }),
      }),
      worktreeManager,
      new AbortController().signal,
    );
    expect(relOutcome.exitCode).toBe(0);
    const pushTagCall = calls.find((c) => c.cmd === 'git' && c.args.includes('push'));
    expect(pushTagCall?.env?.GIT_CONFIG_KEY_0).toBe('http.https://github.com/.extraHeader');
    expect(pushTagCall?.env?.GIT_CONFIG_VALUE_0).toContain(
      Buffer.from('x-access-token:ghp_from_rpc_rel', 'utf8').toString('base64'),
    );
    expect(calls.some((c) => c.cmd === 'gh' && c.args[0] === 'release')).toBe(false);
  });

  it('recovers existing PR URL and number when gh pr create fails with "already exists" containing the PR URL', async () => {
    const calls: string[][] = [];
    const execCommand: ShipCommandRunner = async (cmd, args) => {
      calls.push([cmd, ...args]);
      if (cmd === 'gh' && args[0] === 'pr' && args[1] === 'list') {
        return { exitCode: 0, signal: null, stdout: '[]', stderr: '', timedOut: false, aborted: false };
      }
      if (cmd === 'gh' && args[0] === 'pr' && args[1] === 'create') {
        return {
          exitCode: 1,
          signal: null,
          stdout: '',
          stderr:
            'a pull request for branch "agentmesh/feat-1" into branch "main" already exists:\nhttps://github.com/ckingdon/agent-mesh/pull/167\n',
          timedOut: false,
          aborted: false,
        };
      }
      throw new Error(`Unexpected command: ${cmd} ${args.join(' ')}`);
    };

    const handler = createRunnerShipHandler({ execCommand, getRepoPat: () => 'ghp_test' });
    const outcome = await handler(
      makeShipRequest({ action: 'create_pr' }),
      makeMockWorktreeManager(),
      new AbortController().signal,
    );

    expect(outcome.exitCode).toBe(0);
    expect(JSON.parse(outcome.stdout)).toEqual({
      prNumber: 167,
      prUrl: 'https://github.com/ckingdon/agent-mesh/pull/167',
      branchName: 'agentmesh/feat-1',
      existing: true,
    });
    expect(calls).toHaveLength(2);
  });

  it('falls back to re-querying gh pr list when "already exists" error omits the PR URL', async () => {
    let listCount = 0;
    const execCommand: ShipCommandRunner = async (cmd, args) => {
      if (cmd === 'gh' && args[0] === 'pr' && args[1] === 'list') {
        listCount += 1;
        return {
          exitCode: 0,
          signal: null,
          stdout:
            listCount === 1
              ? '[]'
              : JSON.stringify([
                  { number: 168, url: 'https://github.com/ckingdon/agent-mesh/pull/168' },
                ]),
          stderr: '',
          timedOut: false,
          aborted: false,
        };
      }
      if (cmd === 'gh' && args[0] === 'pr' && args[1] === 'create') {
        return {
          exitCode: 1,
          signal: null,
          stdout: '',
          stderr: 'a pull request for branch "agentmesh/feat-1" into branch "main" already exists',
          timedOut: false,
          aborted: false,
        };
      }
      throw new Error(`Unexpected command: ${cmd} ${args.join(' ')}`);
    };

    const handler = createRunnerShipHandler({ execCommand, getRepoPat: () => 'ghp_test' });
    const outcome = await handler(
      makeShipRequest({ action: 'create_pr' }),
      makeMockWorktreeManager(),
      new AbortController().signal,
    );

    expect(outcome.exitCode).toBe(0);
    expect(JSON.parse(outcome.stdout)).toEqual({
      prNumber: 168,
      prUrl: 'https://github.com/ckingdon/agent-mesh/pull/168',
      branchName: 'agentmesh/feat-1',
      existing: true,
    });
    expect(listCount).toBe(2);
  });

  it('deletes remote and local tag before re-creating annotated tag when replaceExistingTag is true', async () => {
    const gitCalls: string[][] = [];
    const execCommand: ShipCommandRunner = async (cmd, args) => {
      if (cmd !== 'git') {
        throw new Error(`Unexpected command: ${cmd}`);
      }
      gitCalls.push([...args]);
      if (args.includes('get-url')) {
        return {
          exitCode: 0,
          signal: null,
          stdout: 'https://github.com/ckingdon/agent-mesh.git\n',
          stderr: '',
          timedOut: false,
          aborted: false,
        };
      }
      if (args.includes('--list')) {
        return {
          exitCode: 0,
          signal: null,
          stdout: 'v1.8.1\nv1.8.2\n',
          stderr: '',
          timedOut: false,
          aborted: false,
        };
      }
      if (args.includes('rev-parse')) {
        return {
          exitCode: 0,
          signal: null,
          stdout: 'deadbeef12345678\n',
          stderr: '',
          timedOut: false,
          aborted: false,
        };
      }
      if (args.includes(':refs/tags/v1.8.2')) {
        return {
          exitCode: 1,
          signal: null,
          stdout: '',
          stderr: "error: unable to delete 'refs/tags/v1.8.2': remote ref does not exist",
          timedOut: false,
          aborted: false,
        };
      }
      return { exitCode: 0, signal: null, stdout: '', stderr: '', timedOut: false, aborted: false };
    };

    const handler = createRunnerShipHandler({ execCommand });
    const outcome = await handler(
      makeShipRequest({
        action: 'create_release',
        releaseVersion: 'v1.8.2',
        replaceExistingTag: true,
        policy: ShipPolicySchema.parse({ mode: 'merge_and_release', releaseBump: 'patch' }),
      }),
      makeMockWorktreeManager(),
      new AbortController().signal,
    );

    expect(outcome.exitCode).toBe(0);
    expect(JSON.parse(outcome.stdout)).toEqual({
      releaseTag: 'v1.8.2',
      releaseUrl: null,
      targetCommitish: 'deadbeef12345678',
      previousTag: 'v1.8.2',
      ghReleaseCreated: false,
    });

    const deleteRemoteIdx = gitCalls.findIndex((a) => a.includes(':refs/tags/v1.8.2'));
    const deleteLocalIdx = gitCalls.findIndex((a) => a.includes('-d') && a.includes('v1.8.2'));
    const createTagIdx = gitCalls.findIndex((a) => a.includes('-a') && a.includes('v1.8.2'));
    const pushTagIdx = gitCalls.findIndex((a) => a.includes('refs/tags/v1.8.2'));

    expect(deleteRemoteIdx).toBeGreaterThan(-1);
    expect(deleteLocalIdx).toBeGreaterThan(deleteRemoteIdx);
    expect(createTagIdx).toBeGreaterThan(deleteLocalIdx);
    expect(pushTagIdx).toBeGreaterThan(createTagIdx);
  });
});

describe('createRunnerShipHandler tag-collision retry', () => {
  function makeReleaseExec(options: {
    firstTagList: string;
    retryTagList: string;
    firstPushFails: boolean;
    retryPushFails?: boolean;
    revParseSha?: string;
  }): {
    execCommand: ShipCommandRunner;
    gitCalls: string[][];
    fetchCount: () => number;
  } {
    const gitCalls: string[][] = [];
    let tagListCount = 0;
    let fetchCount = 0;
    const execCommand: ShipCommandRunner = async (cmd, args) => {
      if (cmd !== 'git') {
        throw new Error(`Unexpected command: ${cmd} ${args.join(' ')}`);
      }
      gitCalls.push([...args]);
      const ok = { exitCode: 0, signal: null, stdout: '', stderr: '', timedOut: false, aborted: false };
      if (args.includes('get-url')) {
        return { ...ok, stdout: 'https://github.com/ckingdon/agent-mesh.git\n' };
      }
      if (args.includes('fetch')) {
        fetchCount += 1;
        // Real git aborts a non-forced tag fetch when a local tag with a
        // different OID already exists ("would clobber existing tag"). The
        // initial fetch runs before any local tag is created, but the
        // collision-retry refetch must therefore pass --force.
        if (fetchCount > 1 && !args.includes('--force')) {
          return {
            exitCode: 1,
            signal: null,
            stdout: '',
            stderr:
              ' * [new tag]           v1.2.4 -> v1.2.4\t[rejected] (would clobber existing tag)\nErrors during fetch were encountered.',
            timedOut: false,
            aborted: false,
          };
        }
        return ok;
      }
      if (args.includes('--list')) {
        tagListCount += 1;
        return { ...ok, stdout: tagListCount === 1 ? options.firstTagList : options.retryTagList };
      }
      if (args.includes('rev-parse')) {
        return { ...ok, stdout: `${options.revParseSha ?? 'deadbeef12345678'}\n` };
      }
      if (args.includes('tag') && args.includes('-a')) {
        return ok;
      }
      if (args.includes('push')) {
        const ref = args.find((a) => a.startsWith('refs/tags/'));
        if (ref === 'refs/tags/v1.2.4' && options.firstPushFails) {
          return {
            exitCode: 1,
            signal: null,
            stdout: '',
            stderr:
              ' ! [rejected]                v1.2.4 -> v1.2.4 (fetch first)\nerror: failed to push some refs to',
            timedOut: false,
            aborted: false,
          };
        }
        if (ref === 'refs/tags/v1.2.5' && options.retryPushFails) {
          return {
            exitCode: 1,
            signal: null,
            stdout: '',
            stderr: 'remote: error byproduct',
            timedOut: false,
            aborted: false,
          };
        }
        return ok;
      }
      return ok;
    };
    return { execCommand, gitCalls, fetchCount: () => fetchCount };
  }

  it('re-fetches and re-bumps the tag once when the computed tag push collides with a concurrent release', async () => {
    const { execCommand, gitCalls, fetchCount } = makeReleaseExec({
      firstTagList: 'v1.2.3\n',
      retryTagList: 'v1.2.3\nv1.2.4\n',
      firstPushFails: true,
      revParseSha: 'cafe1234567890',
    });

    const handler = createRunnerShipHandler({ execCommand });
    const outcome = await handler(
      makeShipRequest({
        action: 'create_release',
        policy: ShipPolicySchema.parse({ mode: 'merge_and_release', releaseBump: 'patch' }),
      }),
      makeMockWorktreeManager(),
      new AbortController().signal,
    );

    expect(outcome.exitCode).toBe(0);
    expect(JSON.parse(outcome.stdout)).toEqual({
      releaseTag: 'v1.2.5',
      releaseUrl: null,
      targetCommitish: 'cafe1234567890',
      previousTag: 'v1.2.4',
      ghReleaseCreated: false,
    });

    // Initial fetch + exactly one refetch after the rejected push, and the
    // refetch must be forced so the stale local tag can't block it.
    expect(fetchCount()).toBe(2);
    expect(
      gitCalls.filter((a) => a.includes('fetch') && a.includes('--force')).length,
    ).toBeGreaterThanOrEqual(1);
    // The stale local tag was dropped and the retry tag re-created + pushed
    expect(gitCalls.some((a) => a.includes('-d') && a.includes('v1.2.4'))).toBe(true);
    const retryTagCall = gitCalls.find((a) => a.includes('-a') && a.includes('v1.2.5'));
    expect(retryTagCall).toBeDefined();
    expect(retryTagCall).toContain('cafe1234567890');
    expect(
      gitCalls.some((a) => a.includes('push') && a.includes('refs/tags/v1.2.5')),
    ).toBe(true);
  });

  it('fails without retrying when a pinned releaseVersion tag push is rejected', async () => {
    const { execCommand, gitCalls, fetchCount } = makeReleaseExec({
      firstTagList: 'v1.2.3\n',
      retryTagList: 'v1.2.3\nv1.2.4\n',
      firstPushFails: true,
    });

    const handler = createRunnerShipHandler({ execCommand });
    const outcome = await handler(
      makeShipRequest({
        action: 'create_release',
        releaseVersion: 'v1.2.4',
        policy: ShipPolicySchema.parse({ mode: 'merge_and_release', releaseBump: 'patch' }),
      }),
      makeMockWorktreeManager(),
      new AbortController().signal,
    );

    expect(outcome.exitCode).toBe(1);
    expect(outcome.error).toContain('Failed to push tag v1.2.4');
    // Pinned tags never trigger the re-bump retry path (only the initial fetch)
    expect(fetchCount()).toBe(1);
    expect(gitCalls.filter((a) => a.includes('-a'))).toHaveLength(1);
  });

  it('surfaces the retry push error when the re-bumped tag also collides', async () => {
    const { execCommand } = makeReleaseExec({
      firstTagList: 'v1.2.3\n',
      retryTagList: 'v1.2.3\nv1.2.4\n',
      firstPushFails: true,
      retryPushFails: true,
    });

    const handler = createRunnerShipHandler({ execCommand });
    const outcome = await handler(
      makeShipRequest({
        action: 'create_release',
        policy: ShipPolicySchema.parse({ mode: 'merge_and_release', releaseBump: 'patch' }),
      }),
      makeMockWorktreeManager(),
      new AbortController().signal,
    );

    expect(outcome.exitCode).toBe(1);
    expect(outcome.error).toContain('after collision retry');
    expect(outcome.error).toContain('v1.2.5');
  });
});
