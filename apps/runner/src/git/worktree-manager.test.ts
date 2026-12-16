import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execInProcessGroup } from '../process/kill-tree.js';
import {
  DirectCheckoutDirtyError,
  GitWorktreeManager,
  buildGitEnv,
  sanitizeRepoSlug,
  stripCredentialsFromUrl,
} from './worktree-manager.js';

const TEST_TMP_ROOT = path.resolve(process.cwd(), '.test-tmp-worktrees');

async function runGit(args: string[], cwd?: string): Promise<string> {
  const res = await execInProcessGroup('git', args, { cwd, timeoutMs: 30_000 });
  if (res.exitCode !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

async function createOriginBareRepo(rootDir: string): Promise<{
  bareOriginPath: string;
  seedClonePath: string;
}> {
  const bareOriginPath = path.join(rootDir, 'origin.git');
  const seedClonePath = path.join(rootDir, 'seed');

  await runGit(['init', '--bare', '--initial-branch=main', bareOriginPath]);
  await runGit(['clone', bareOriginPath, seedClonePath]);
  await runGit(['config', 'user.name', 'Test Author'], seedClonePath);
  await runGit(['config', 'user.email', 'test@example.com'], seedClonePath);

  await fs.writeFile(path.join(seedClonePath, 'README.md'), '# AgentMesh Test Repo\nline 2\n');
  await fs.writeFile(path.join(seedClonePath, 'app.txt'), 'v1\n');
  await runGit(['add', '-A'], seedClonePath);
  await runGit(['commit', '-m', 'Initial commit'], seedClonePath);
  await runGit(['push', '-u', 'origin', 'main'], seedClonePath);

  return { bareOriginPath, seedClonePath };
}

describe('GitWorktreeManager', () => {
  let runDir: string;
  let workspacesRoot: string;
  let bareOriginPath: string;
  let seedClonePath: string;
  let manager: GitWorktreeManager;

  beforeEach(async () => {
    await fs.mkdir(TEST_TMP_ROOT, { recursive: true });
    runDir = await fs.mkdtemp(path.join(TEST_TMP_ROOT, 'wt-'));
    workspacesRoot = path.join(runDir, 'workspaces');
    const repos = await createOriginBareRepo(runDir);
    bareOriginPath = repos.bareOriginPath;
    seedClonePath = repos.seedClonePath;
    manager = new GitWorktreeManager({ workspacesRoot });
  });

  afterEach(async () => {
    await fs.rm(runDir, { recursive: true, force: true });
    // Remove root test dir if now empty
    const remaining = await fs.readdir(TEST_TMP_ROOT).catch(() => []);
    if (remaining.length === 0) {
      await fs.rm(TEST_TMP_ROOT, { recursive: true, force: true });
    }
  });

  it('creates a bare mirror, fetches upstream updates, and never leaks PATs into git config or COPILOT_GITHUB_TOKEN', async () => {
    const previousCopilotToken = process.env.COPILOT_GITHUB_TOKEN;
    process.env.COPILOT_GITHUB_TOKEN = 'should-never-leak';
    try {
      const env = buildGitEnv('https://github.com/acme/repo.git', 'ghp_secret_pat_123');
      expect(env.COPILOT_GITHUB_TOKEN).toBeUndefined();
      expect(env.GIT_TERMINAL_PROMPT).toBe('0');
      expect(env.GIT_CONFIG_COUNT).toBe('2');
      expect(env.GIT_CONFIG_KEY_0).toBe('http.https://github.com/.extraHeader');
      expect(env.GIT_CONFIG_VALUE_0).toBe(
        `Authorization: Basic ${Buffer.from('x-access-token:ghp_secret_pat_123').toString('base64')}`,
      );
      expect(stripCredentialsFromUrl('https://user:secret@github.com/acme/repo.git')).toBe(
        'https://github.com/acme/repo.git',
      );
    } finally {
      if (previousCopilotToken === undefined) {
        delete process.env.COPILOT_GITHUB_TOKEN;
      } else {
        process.env.COPILOT_GITHUB_TOKEN = previousCopilotToken;
      }
    }

    const mirrorPath = await manager.ensureMirror('acme/demo-repo', bareOriginPath, 'ghp_secret_pat_123');
    expect(mirrorPath).toBe(path.join(workspacesRoot, 'mirrors', `${sanitizeRepoSlug('acme/demo-repo')}.git`));

    const mirrorConfig = await fs.readFile(path.join(mirrorPath, 'config'), 'utf8');
    expect(mirrorConfig).not.toContain('ghp_secret_pat_123');
    expect(mirrorConfig).toContain('+refs/heads/*:refs/remotes/origin/*');

    // Push a second commit to origin and verify ensureMirror fetches it
    await fs.writeFile(path.join(seedClonePath, 'app.txt'), 'v2\n');
    await runGit(['add', '-A'], seedClonePath);
    await runGit(['commit', '-m', 'Update app to v2'], seedClonePath);
    await runGit(['push', 'origin', 'main'], seedClonePath);
    const expectedHead = await runGit(['rev-parse', 'HEAD'], seedClonePath);

    await manager.ensureMirror('acme/demo-repo', bareOriginPath);
    const mirrorOriginMain = await runGit([
      '--git-dir',
      mirrorPath,
      'rev-parse',
      'refs/remotes/origin/main',
    ]);
    expect(mirrorOriginMain).toBe(expectedHead);
  });

  it('creates two isolated concurrent worktrees from the same mirror on different branches', async () => {
    const [wt1, wt2] = await Promise.all([
      manager.ensureWorktree({
        sessionId: 'sess-alpha-001',
        repoSlug: 'acme/demo-repo',
        cloneUrl: bareOriginPath,
        baseBranch: 'main',
      }),
      manager.ensureWorktree({
        sessionId: 'sess-beta-002',
        repoSlug: 'acme/demo-repo',
        cloneUrl: bareOriginPath,
        baseBranch: 'main',
      }),
    ]);

    expect(wt1.created).toBe(true);
    expect(wt2.created).toBe(true);
    expect(wt1.mirrorPath).toBe(wt2.mirrorPath);
    expect(wt1.worktreePath).not.toBe(wt2.worktreePath);
    expect(wt1.branchName).toBe('mesh/sess-alpha-0');
    expect(wt2.branchName).toBe('mesh/sess-beta-00');

    // Mutate wt1 and ensure wt2 remains completely isolated
    await fs.writeFile(path.join(wt1.worktreePath, 'app.txt'), 'alpha-change\n');
    const wt2Content = await fs.readFile(path.join(wt2.worktreePath, 'app.txt'), 'utf8');
    expect(wt2Content).toBe('v1\n');
  });

  it('re-enters an existing worktree non-destructively preserving uncommitted changes', async () => {
    const initial = await manager.ensureWorktree({
      sessionId: 'sess-preserve-1',
      repoSlug: 'acme/demo-repo',
      cloneUrl: bareOriginPath,
      baseBranch: 'main',
      branchName: 'mesh/preserve-1',
    });
    expect(initial.created).toBe(true);

    // Modify a tracked file and add an untracked file
    await fs.writeFile(path.join(initial.worktreePath, 'app.txt'), 'in-progress-edit\n');
    await fs.writeFile(path.join(initial.worktreePath, 'scratch.ts'), 'export const x = 42;\n');

    // Push a new upstream commit on main, then re-enter the existing worktree
    await fs.writeFile(path.join(seedClonePath, 'README.md'), '# Upstream change\n');
    await runGit(['add', '-A'], seedClonePath);
    await runGit(['commit', '-m', 'Upstream commit'], seedClonePath);
    await runGit(['push', 'origin', 'main'], seedClonePath);

    const reentered = await manager.ensureWorktree({
      sessionId: 'sess-preserve-1',
      repoSlug: 'acme/demo-repo',
      cloneUrl: bareOriginPath,
      baseBranch: 'main',
      branchName: 'mesh/preserve-1',
    });

    expect(reentered.created).toBe(false);
    expect(reentered.branchName).toBe('mesh/preserve-1');
    expect(await fs.readFile(path.join(reentered.worktreePath, 'app.txt'), 'utf8')).toBe(
      'in-progress-edit\n',
    );
    expect(await fs.readFile(path.join(reentered.worktreePath, 'scratch.ts'), 'utf8')).toBe(
      'export const x = 42;\n',
    );
  });

  it('extracts worktree diffs including tracked and untracked files, and truncates huge diffs cleanly', async () => {
    const wt = await manager.ensureWorktree({
      sessionId: 'sess-diff-1',
      repoSlug: 'acme/demo-repo',
      cloneUrl: bareOriginPath,
      baseBranch: 'main',
      branchName: 'mesh/diff-1',
    });

    await fs.writeFile(path.join(wt.worktreePath, 'app.txt'), 'v1\nmodified-line\n');
    await fs.writeFile(path.join(wt.worktreePath, 'new-file.txt'), 'hello\nworld\n');

    const diff = await manager.getWorktreeDiff(wt.worktreePath, 'main');
    expect(diff.branch).toBe('mesh/diff-1');
    expect(diff.headCommit).toBe(wt.headCommit);
    expect(diff.truncated).toBe(false);
    expect(diff.filesChanged.map((f) => f.path)).toEqual(
      expect.arrayContaining(['app.txt', 'new-file.txt']),
    );
    expect(diff.filesChanged.find((f) => f.path === 'app.txt')?.status).toBe('modified');
    expect(diff.filesChanged.find((f) => f.path === 'new-file.txt')?.status).toBe('untracked');
    expect(diff.summaryStat).toContain('app.txt');
    expect(diff.unifiedDiff).toContain('+modified-line');
    expect(diff.unifiedDiff).toContain('+hello');

    // Verify capping behavior on huge diff
    await fs.writeFile(path.join(wt.worktreePath, 'app.txt'), 'x'.repeat(2_000) + '\n');
    const capped = await manager.getWorktreeDiff(wt.worktreePath, 'main', { maxBytes: 256 });
    expect(capped.truncated).toBe(true);
    expect(capped.unifiedDiff).toContain('[diff truncated at 256 bytes]');
  });

  it('commits dirty changes and pushes the session branch back to origin', async () => {
    const wt = await manager.ensureWorktree({
      sessionId: 'sess-push-1',
      repoSlug: 'acme/demo-repo',
      cloneUrl: bareOriginPath,
      baseBranch: 'main',
      branchName: 'mesh/push-1',
    });

    await fs.writeFile(path.join(wt.worktreePath, 'feature.txt'), 'shipped!\n');
    const pushRes = await manager.commitAndPush(
      wt.worktreePath,
      'mesh/push-1',
      'Add feature file',
    );

    expect(pushRes.committed).toBe(true);
    expect(pushRes.pushed).toBe(true);
    expect(pushRes.branchName).toBe('mesh/push-1');

    const originSha = await runGit([
      '--git-dir',
      bareOriginPath,
      'rev-parse',
      'refs/heads/mesh/push-1',
    ]);
    expect(originSha).toBe(pushRes.headCommit);
  });

  it('fast-forwards when origin branch is already ahead of a clean worktree (cross-runner push)', async () => {
    const manager2 = new GitWorktreeManager({
      workspacesRoot: path.join(path.dirname(manager.workspacesRoot), 'workspaces-runner-2'),
    });
    const wt1 = await manager.ensureWorktree({
      sessionId: 'sess-cross-1',
      repoSlug: 'acme/demo-repo',
      cloneUrl: bareOriginPath,
      baseBranch: 'main',
      branchName: 'mesh/cross-1',
    });
    const wt2 = await manager2.ensureWorktree({
      sessionId: 'sess-cross-1',
      repoSlug: 'acme/demo-repo',
      cloneUrl: bareOriginPath,
      baseBranch: 'main',
      branchName: 'mesh/cross-1',
    });

    // Runner 1 commits & pushes
    await fs.writeFile(path.join(wt1.worktreePath, 'runner1.txt'), 'from runner 1\n');
    const push1 = await manager.commitAndPush(wt1.worktreePath, 'mesh/cross-1', 'Commit on runner 1');

    // Runner 2 has a clean worktree still at main and runs commitAndPush
    const push2 = await manager2.commitAndPush(wt2.worktreePath, 'mesh/cross-1', 'Ship from runner 2');
    expect(push2.committed).toBe(false);
    expect(push2.pushed).toBe(true);
    expect(push2.headCommit).toBe(push1.headCommit);
  }, 15_000);

  it('rebases and pushes when local worktree and origin branch have diverged cleanly', async () => {
    const manager2 = new GitWorktreeManager({
      workspacesRoot: path.join(path.dirname(manager.workspacesRoot), 'workspaces-runner-2b'),
    });
    const wt1 = await manager.ensureWorktree({
      sessionId: 'sess-div-1',
      repoSlug: 'acme/demo-repo',
      cloneUrl: bareOriginPath,
      baseBranch: 'main',
      branchName: 'mesh/div-1',
    });
    const wt2 = await manager2.ensureWorktree({
      sessionId: 'sess-div-1',
      repoSlug: 'acme/demo-repo',
      cloneUrl: bareOriginPath,
      baseBranch: 'main',
      branchName: 'mesh/div-1',
    });

    await fs.writeFile(path.join(wt1.worktreePath, 'file-a.txt'), 'a\n');
    await manager.commitAndPush(wt1.worktreePath, 'mesh/div-1', 'Commit A');

    await fs.writeFile(path.join(wt2.worktreePath, 'file-b.txt'), 'b\n');
    const push2 = await manager2.commitAndPush(wt2.worktreePath, 'mesh/div-1', 'Commit B');
    expect(push2.committed).toBe(true);
    expect(push2.pushed).toBe(true);

    const originSha = await runGit([
      '--git-dir',
      bareOriginPath,
      'rev-parse',
      'refs/heads/mesh/div-1',
    ]);
    expect(originSha).toBe(push2.headCommit);
  }, 15_000);

  it('removes worktrees cleanly and garbage-collects stale non-active worktrees by TTL', async () => {
    const wtActive = await manager.ensureWorktree({
      sessionId: 'sess-active',
      repoSlug: 'acme/demo-repo',
      cloneUrl: bareOriginPath,
      baseBranch: 'main',
    });
    const wtStale = await manager.ensureWorktree({
      sessionId: 'sess-stale',
      repoSlug: 'acme/demo-repo',
      cloneUrl: bareOriginPath,
      baseBranch: 'main',
    });
    const wtFresh = await manager.ensureWorktree({
      sessionId: 'sess-fresh',
      repoSlug: 'acme/demo-repo',
      cloneUrl: bareOriginPath,
      baseBranch: 'main',
    });
    const wtManual = await manager.ensureWorktree({
      sessionId: 'sess-manual',
      repoSlug: 'acme/demo-repo',
      cloneUrl: bareOriginPath,
      baseBranch: 'main',
    });

    // Explicit removal
    const removed = await manager.removeWorktree('sess-manual', 'acme/demo-repo');
    expect(removed).toBe(true);
    await expect(fs.access(wtManual.worktreePath)).rejects.toThrow();

    // Backdate both active and stale worktrees to 10 hours ago
    const tenHoursAgo = new Date(Date.now() - 10 * 3_600_000);
    await fs.utimes(wtActive.worktreePath, tenHoursAgo, tenHoursAgo);
    await fs.utimes(wtStale.worktreePath, tenHoursAgo, tenHoursAgo);

    const gc = await manager.gcWorktrees(['sess-active'], 2);
    expect(gc.errors).toEqual([]);
    expect(gc.removedPaths).toEqual([wtStale.worktreePath]);
    expect(gc.keptPaths).toEqual(
      expect.arrayContaining([wtActive.worktreePath, wtFresh.worktreePath]),
    );

    await expect(fs.access(wtStale.worktreePath)).rejects.toThrow();
    await expect(fs.access(wtActive.worktreePath)).resolves.toBeUndefined();
    await expect(fs.access(wtFresh.worktreePath)).resolves.toBeUndefined();
  });

  it('rolls over a clean worktree onto a fresh branch from latest origin/baseBranch and refuses dirty worktrees', async () => {
    const wt = await manager.ensureWorktree({
      sessionId: 'sess-rollover-1',
      repoSlug: 'acme/demo-repo',
      cloneUrl: bareOriginPath,
      baseBranch: 'main',
      branchName: 'agentmesh/rollover-1',
    });

    // Advance origin/main in a temporary clone to simulate a merged PR
    const tmpClone = path.join(runDir, 'tmp-main-advance');
    await runGit(['clone', bareOriginPath, tmpClone]);
    await runGit(['-C', tmpClone, 'config', 'user.name', 'Test User']);
    await runGit(['-C', tmpClone, 'config', 'user.email', 'test@example.com']);
    await fs.writeFile(path.join(tmpClone, 'merged.txt'), 'from merged PR\n');
    await runGit(['-C', tmpClone, 'add', 'merged.txt']);
    await runGit(['-C', tmpClone, 'commit', '-m', 'Advance main']);
    await runGit(['-C', tmpClone, 'push', 'origin', 'main']);
    const newMainSha = await runGit(['-C', tmpClone, 'rev-parse', 'HEAD']);

    // Dirty worktree should NOT be discarded
    await fs.writeFile(path.join(wt.worktreePath, 'uncommitted.txt'), 'wip');
    const dirtyRes = await manager.rolloverToFreshBranch({
      sessionId: 'sess-rollover-1',
      repoSlug: 'acme/demo-repo',
      cloneUrl: bareOriginPath,
      baseBranch: 'main',
      newBranchName: 'agentmesh/rollover-1-patch-1',
      previousBranchName: 'agentmesh/rollover-1',
    });
    expect(dirtyRes.dirtyWorktree).toBe(true);
    expect(dirtyRes.branchName).toBe('agentmesh/rollover-1');

    // Clean worktree rotates onto origin/main and prunes old local branch ref
    await fs.rm(path.join(wt.worktreePath, 'uncommitted.txt'));
    const rolled = await manager.rolloverToFreshBranch({
      sessionId: 'sess-rollover-1',
      repoSlug: 'acme/demo-repo',
      cloneUrl: bareOriginPath,
      baseBranch: 'main',
      newBranchName: 'agentmesh/rollover-1-patch-1',
      previousBranchName: 'agentmesh/rollover-1',
    });
    expect(rolled.dirtyWorktree).toBe(false);
    expect(rolled.branchName).toBe('agentmesh/rollover-1-patch-1');
    expect(rolled.headCommit).toBe(newMainSha);

    const checkedOutBranch = await runGit([
      '-C',
      wt.worktreePath,
      'rev-parse',
      '--abbrev-ref',
      'HEAD',
    ]);
    expect(checkedOutBranch).toBe('agentmesh/rollover-1-patch-1');
    await expect(fs.readFile(path.join(wt.worktreePath, 'merged.txt'), 'utf8')).resolves.toBe(
      'from merged PR\n',
    );
  });

  it('supports direct checkout mode: clones once, hard-resets to latest baseBranch, fails on dirty tree, and is ignored by GC', async () => {
    const first = await manager.ensureDirectCheckout({
      repoSlug: 'acme/godot-game',
      cloneUrl: bareOriginPath,
      baseBranch: 'main',
    });

    expect(first.created).toBe(true);
    expect(first.worktreePath).toBe(path.join(workspacesRoot, 'direct', 'acme__godot-game'));
    await expect(fs.readFile(path.join(first.worktreePath, 'app.txt'), 'utf8')).resolves.toBe(
      'v1\n',
    );

    // Advance origin/main
    const tmpClone = path.join(runDir, 'tmp-direct-advance');
    await runGit(['clone', bareOriginPath, tmpClone]);
    await runGit(['-C', tmpClone, 'config', 'user.name', 'Test User']);
    await runGit(['-C', tmpClone, 'config', 'user.email', 'test@example.com']);
    await fs.writeFile(path.join(tmpClone, 'app.txt'), 'v2\n');
    await runGit(['-C', tmpClone, 'add', 'app.txt']);
    await runGit(['-C', tmpClone, 'commit', '-m', 'Advance main to v2']);
    await runGit(['-C', tmpClone, 'push', 'origin', 'main']);
    const expectedHead = await runGit(['-C', tmpClone, 'rev-parse', 'HEAD']);

    // Dirty tree must fail clearly without clobbering user's uncommitted edit
    const sceneFile = path.join(first.worktreePath, 'main.tscn');
    await fs.writeFile(sceneFile, '[gd_scene format=3]\n');
    await expect(
      manager.ensureDirectCheckout({
        repoSlug: 'acme/godot-game',
        cloneUrl: bareOriginPath,
        baseBranch: 'main',
      }),
    ).rejects.toBeInstanceOf(DirectCheckoutDirtyError);
    await expect(fs.readFile(sceneFile, 'utf8')).resolves.toBe('[gd_scene format=3]\n');

    // Clean tree fetches and resets cleanly to latest origin/main
    await fs.rm(sceneFile);
    const second = await manager.ensureDirectCheckout({
      repoSlug: 'acme/godot-game',
      cloneUrl: bareOriginPath,
      baseBranch: 'main',
    });
    expect(second.created).toBe(false);
    expect(second.headCommit).toBe(expectedHead);
    await expect(fs.readFile(path.join(first.worktreePath, 'app.txt'), 'utf8')).resolves.toBe(
      'v2\n',
    );

    // Worktree GC must never remove direct checkouts
    const oldTime = new Date(Date.now() - 10 * 3_600_000);
    await fs.utimes(first.worktreePath, oldTime, oldTime);
    const gc = await manager.gcWorktrees([], 1);
    expect(gc.removedPaths).not.toContain(first.worktreePath);
    await expect(fs.access(first.worktreePath)).resolves.toBeUndefined();
  });

  it('evicts inactive worktrees oldest-first for disk space until target is met, skipping active and direct checkouts', async () => {
    const wtActiveOld = await manager.ensureWorktree({
      sessionId: 'sess-evict-active',
      repoSlug: 'acme/demo-repo',
      cloneUrl: bareOriginPath,
      baseBranch: 'main',
    });
    const wtOldest = await manager.ensureWorktree({
      sessionId: 'sess-evict-1',
      repoSlug: 'acme/demo-repo',
      cloneUrl: bareOriginPath,
      baseBranch: 'main',
    });
    const wtMiddle = await manager.ensureWorktree({
      sessionId: 'sess-evict-2',
      repoSlug: 'acme/demo-repo',
      cloneUrl: bareOriginPath,
      baseBranch: 'main',
    });
    const wtNewest = await manager.ensureWorktree({
      sessionId: 'sess-evict-3',
      repoSlug: 'acme/demo-repo',
      cloneUrl: bareOriginPath,
      baseBranch: 'main',
    });
    const direct = await manager.ensureDirectCheckout({
      repoSlug: 'acme/direct-evict',
      cloneUrl: bareOriginPath,
      baseBranch: 'main',
    });

    const now = Date.now();
    await fs.utimes(wtActiveOld.worktreePath, new Date(now - 50_000), new Date(now - 50_000));
    await fs.utimes(wtOldest.worktreePath, new Date(now - 40_000), new Date(now - 40_000));
    await fs.utimes(wtMiddle.worktreePath, new Date(now - 30_000), new Date(now - 30_000));
    await fs.utimes(wtNewest.worktreePath, new Date(now - 20_000), new Date(now - 20_000));
    await fs.utimes(direct.worktreePath, new Date(now - 60_000), new Date(now - 60_000));

    // Simulate 1000 MB free initially, +2000 MB reclaimed per removed worktree, target 4096 MB:
    // 1000 -> remove oldest -> 3000 -> remove middle -> 5000 >= 4096 -> stop, keeping newest!
    const candidates = [wtOldest.worktreePath, wtMiddle.worktreePath, wtNewest.worktreePath];
    const getFreeDiskMb = async () => {
      let existing = 0;
      for (const p of candidates) {
        try {
          await fs.access(p);
          existing++;
        } catch {
          // removed
        }
      }
      const removedCount = candidates.length - existing;
      return 1000 + removedCount * 2000;
    };

    const res = await manager.evictWorktreesForDiskSpace(
      ['sess-evict-active'],
      getFreeDiskMb,
      4096,
    );

    expect(res.errors).toEqual([]);
    expect(res.removedPaths).toEqual([wtOldest.worktreePath, wtMiddle.worktreePath]);
    expect(res.keptPaths).toEqual(
      expect.arrayContaining([wtActiveOld.worktreePath, wtNewest.worktreePath]),
    );
    await expect(fs.access(wtOldest.worktreePath)).rejects.toThrow();
    await expect(fs.access(wtMiddle.worktreePath)).rejects.toThrow();
    await expect(fs.access(wtNewest.worktreePath)).resolves.toBeUndefined();
    await expect(fs.access(wtActiveOld.worktreePath)).resolves.toBeUndefined();
    await expect(fs.access(direct.worktreePath)).resolves.toBeUndefined();
  });
});
