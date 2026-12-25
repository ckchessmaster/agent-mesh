import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execInProcessGroup } from '../process/kill-tree.js';
import {
  isSecretRepoPath,
  listRepoFiles,
  readRepoFile,
  validateGitRef,
  validateRepoRelativePath,
} from './repo-reader.js';
import { GitWorktreeManager } from './worktree-manager.js';

const TEST_TMP_ROOT = path.resolve(process.cwd(), '.test-tmp-repo-reader');

async function runGit(args: string[], cwd?: string): Promise<string> {
  const res = await execInProcessGroup('git', args, { cwd, timeoutMs: 30_000 });
  if (res.exitCode !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

/**
 * Creates a bare origin repo with a nested tree, secret files, a binary file,
 * and a symlink — the full fixture set the repo reader must handle. Returns
 * the origin path plus the seed working clone for pushing follow-up commits.
 */
async function createFixtureOrigin(rootDir: string): Promise<{ originPath: string; seedPath: string }> {
  const originPath = path.join(rootDir, 'origin.git');
  const seedPath = path.join(rootDir, 'seed');
  await runGit(['init', '--bare', '--initial-branch=main', originPath]);
  await runGit(['clone', originPath, seedPath]);
  await runGit(['config', 'user.name', 'Test Author'], seedPath);
  await runGit(['config', 'user.email', 'test@example.com'], seedPath);

  await fs.writeFile(path.join(seedPath, 'README.md'), 'line one\nline two\nline three\n');
  await fs.writeFile(path.join(seedPath, '.env'), 'SECRET=hunter2\n');
  await fs.writeFile(path.join(seedPath, 'server.key'), 'PRIVATE KEY\n');
  await fs.mkdir(path.join(seedPath, 'src', 'components', 'deep'), { recursive: true });
  await fs.writeFile(path.join(seedPath, 'src', 'index.ts'), 'export const x = 1;\n');
  await fs.writeFile(
    path.join(seedPath, 'src', 'components', 'Button.tsx'),
    'export function Button() { return null; }\n',
  );
  await fs.writeFile(path.join(seedPath, 'src', 'components', 'deep', 'Util.ts'), 'export {}\n');
  await fs.mkdir(path.join(seedPath, 'assets'), { recursive: true });
  await fs.writeFile(path.join(seedPath, 'assets', 'logo.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));
  await fs.symlink('README.md', path.join(seedPath, 'link.md'));
  // A file larger than the default read cap for truncation tests.
  await fs.writeFile(path.join(seedPath, 'big.txt'), 'x'.repeat(200 * 1024));

  await runGit(['add', '-A'], seedPath);
  await runGit(['commit', '-m', 'fixture'], seedPath);
  await runGit(['push', '-u', 'origin', 'main'], seedPath);
  return { originPath, seedPath };
}

describe('repo-reader (bare mirror, read-only)', () => {
  let runDir: string;
  let workspacesRoot: string;
  let originPath: string;
  let seedPath: string;
  let manager: GitWorktreeManager;

  const listOpts = (overrides: Record<string, unknown> = {}) => ({
    repoSlug: 'acme/fixture',
    cloneUrl: originPath,
    defaultBranch: 'main',
    ...overrides,
  });

  beforeEach(async () => {
    await fs.mkdir(TEST_TMP_ROOT, { recursive: true });
    runDir = await fs.mkdtemp(path.join(TEST_TMP_ROOT, 'rr-'));
    workspacesRoot = path.join(runDir, 'workspaces');
    const fixture = await createFixtureOrigin(runDir);
    originPath = fixture.originPath;
    seedPath = fixture.seedPath;
    manager = new GitWorktreeManager({ workspacesRoot });
  });

  afterEach(async () => {
    await fs.rm(runDir, { recursive: true, force: true });
    const remaining = await fs.readdir(TEST_TMP_ROOT).catch(() => []);
    if (remaining.length === 0) {
      await fs.rm(TEST_TMP_ROOT, { recursive: true, force: true });
    }
  });

  describe('pure validators', () => {
    it('flags secret paths across all denylist patterns', () => {
      expect(isSecretRepoPath('.env')).toBe(true);
      expect(isSecretRepoPath('config/.env.local')).toBe(true);
      expect(isSecretRepoPath('keys/id_rsa.pub')).toBe(true);
      expect(isSecretRepoPath('certs/server.pem')).toBe(true);
      expect(isSecretRepoPath('.npmrc')).toBe(true);
      expect(isSecretRepoPath('src/index.ts')).toBe(false);
      expect(isSecretRepoPath('docs/README.md')).toBe(false);
    });

    it('rejects traversal, absolute, and backslash paths', () => {
      expect(validateRepoRelativePath('../etc/passwd', false).ok).toBe(false);
      expect(validateRepoRelativePath('src/../../secret', false).ok).toBe(false);
      expect(validateRepoRelativePath('/etc/passwd', false).ok).toBe(false);
      expect(validateRepoRelativePath('src\\index.ts', false).ok).toBe(false);
      expect(validateRepoRelativePath('C:/windows', false).ok).toBe(false);
      expect(validateRepoRelativePath('src/components/', false)).toEqual({
        ok: true,
        value: 'src/components',
      });
      expect(validateRepoRelativePath(undefined, true)).toEqual({ ok: true, value: '' });
      expect(validateRepoRelativePath(undefined, false).ok).toBe(false);
    });

    it('rejects flag-injection and malformed git refs', () => {
      expect(validateGitRef('-x').ok).toBe(false);
      expect(validateGitRef('feature/main').ok).toBe(true);
      expect(validateGitRef('a..b').ok).toBe(false);
      expect(validateGitRef('has space').ok).toBe(false);
      expect(validateGitRef('').ok).toBe(false);
    });
  });

  describe('listRepoFiles', () => {
    it('lists root entries, omitting secrets and symlinks', async () => {
      const result = await listRepoFiles(manager, listOpts());
      expect(result.ok).toBe(true);
      const paths = result.entries.map((e) => e.path);
      expect(paths).toContain('README.md');
      expect(paths).toContain('src');
      expect(paths).toContain('assets');
      // Secret files are omitted but counted.
      expect(paths).not.toContain('.env');
      expect(paths).not.toContain('server.key');
      expect(result.omittedSecretCount).toBeGreaterThanOrEqual(2);
      // Symlinks are never listed.
      expect(paths).not.toContain('link.md');
      // src/components/deep/Util.ts sits at depth 4, beyond the default
      // maxDepth of 3, so the listing honestly reports truncation.
      expect(result.truncated).toBe(true);
    });

    it('never emits ancestor directories when listing a subpath', async () => {
      const result = await listRepoFiles(manager, listOpts({ path: 'src/components' }));
      expect(result.ok).toBe(true);
      const paths = result.entries.map((e) => e.path);
      // No ancestors (`src`, repo root) and no siblings leak into the listing.
      expect(paths).not.toContain('src');
      expect(paths).not.toContain('README.md');
      expect(paths.every((p) => p === 'src/components' || p.startsWith('src/components/'))).toBe(
        true,
      );
      expect(paths).toContain('src/components/Button.tsx');
      expect(paths).toContain('src/components/deep');
      expect(paths).toContain('src/components/deep/Util.ts');
    });

    it('enforces maxDepth and reports truncation for deeper content', async () => {
      const result = await listRepoFiles(manager, listOpts({ maxDepth: 1 }));
      expect(result.ok).toBe(true);
      const paths = result.entries.map((e) => e.path);
      expect(paths).toContain('README.md');
      expect(paths).toContain('src');
      expect(paths.every((p) => !p.includes('/'))).toBe(true);
      // Nested content exists beyond depth 1, so the listing is truncated.
      expect(result.truncated).toBe(true);
    });

    it('enforces maxEntries and reports truncation', async () => {
      const result = await listRepoFiles(manager, listOpts({ maxEntries: 2 }));
      expect(result.ok).toBe(true);
      expect(result.entries).toHaveLength(2);
      expect(result.truncated).toBe(true);
    });

    it('rejects traversal paths and secret subpaths', async () => {
      const traversal = await listRepoFiles(manager, listOpts({ path: '../etc' }));
      expect(traversal.ok).toBe(false);
      expect(traversal.error).toBeTruthy();

      const secret = await listRepoFiles(manager, listOpts({ path: '.env' }));
      expect(secret.ok).toBe(false);
      expect(secret.omittedSecretCount).toBe(1);
    });

    it('rejects invalid refs and reports missing refs', async () => {
      const badRef = await listRepoFiles(manager, listOpts({ ref: '--help' }));
      expect(badRef.ok).toBe(false);

      const missing = await listRepoFiles(manager, listOpts({ ref: 'no-such-branch' }));
      expect(missing.ok).toBe(false);
      expect(missing.error).toMatch(/not found/i);
    });

    it('resolves explicit branch refs to the freshest origin head, not the frozen clone-time local head', async () => {
      // First read clones the mirror; refs/heads/main freezes at this commit.
      const first = await listRepoFiles(manager, listOpts());
      expect(first.ok).toBe(true);
      const frozenCommit = first.resolvedCommit;
      expect(frozenCommit).toBeTruthy();

      // Push a follow-up commit and tag on origin.
      await fs.writeFile(path.join(seedPath, 'NEW.md'), 'brand new\n');
      await runGit(['add', 'NEW.md'], seedPath);
      await runGit(['commit', '-m', 'second'], seedPath);
      await runGit(['tag', 'v-test-1'], seedPath);
      await runGit(['push', 'origin', 'main', '--tags'], seedPath);
      const freshCommit = await runGit(['rev-parse', 'HEAD'], seedPath);
      expect(freshCommit).not.toBe(frozenCommit);

      // Explicit branch name must resolve through origin/main (kept fresh by
      // fetch --prune), never the stale refs/heads/main created by clone --bare.
      const byBranch = await listRepoFiles(manager, listOpts({ ref: 'main', minFetchIntervalMs: 0 }));
      expect(byBranch.ok).toBe(true);
      expect(byBranch.resolvedCommit).toBe(freshCommit);
      expect(byBranch.entries.map((e) => e.path)).toContain('NEW.md');

      // Tag names resolve via refs/tags.
      const byTag = await readRepoFile(
        manager,
        listOpts({ path: 'NEW.md', ref: 'v-test-1', minFetchIntervalMs: 0 }),
      );
      expect(byTag.ok).toBe(true);
      expect(byTag.content).toBe('brand new\n');

      // Full commit SHAs still resolve via the raw-ref fallback, old and new.
      const bySha = await readRepoFile(
        manager,
        listOpts({ path: 'NEW.md', ref: freshCommit, minFetchIntervalMs: 0 }),
      );
      expect(bySha.ok).toBe(true);
      expect(bySha.content).toBe('brand new\n');
      const oldSha = await readRepoFile(
        manager,
        listOpts({ path: 'README.md', ref: frozenCommit!, minFetchIntervalMs: 0 }),
      );
      expect(oldSha.ok).toBe(true);
      expect(oldSha.content).toContain('line one');
    });
  });

  describe('readRepoFile', () => {
    it('reads committed file content with line slicing', async () => {
      const result = await readRepoFile(manager, listOpts({ path: 'README.md' }));
      expect(result.ok).toBe(true);
      expect(result.content).toBe('line one\nline two\nline three\n');
      expect(result.totalLines).toBe(4); // trailing newline yields a final empty line
      expect(result.isBinary).toBe(false);

      const sliced = await readRepoFile(
        manager,
        listOpts({ path: 'README.md', startLine: 2, endLine: 2 }),
      );
      expect(sliced.ok).toBe(true);
      expect(sliced.content).toBe('line two');
    });

    it('denies secret files and symlinks', async () => {
      const secret = await readRepoFile(manager, listOpts({ path: '.env' }));
      expect(secret.ok).toBe(false);
      expect(secret.error).toMatch(/secret/i);

      const symlink = await readRepoFile(manager, listOpts({ path: 'link.md' }));
      expect(symlink.ok).toBe(false);
      expect(symlink.error).toMatch(/symlink/i);
    });

    it('detects binary files without returning content', async () => {
      const result = await readRepoFile(manager, listOpts({ path: 'assets/logo.bin' }));
      expect(result.ok).toBe(true);
      expect(result.isBinary).toBe(true);
      expect(result.content).toBeUndefined();
    });

    it('truncates oversized text content', async () => {
      const result = await readRepoFile(manager, listOpts({ path: 'big.txt', maxBytes: 1024 }));
      expect(result.ok).toBe(true);
      expect(result.truncated).toBe(true);
      expect((result.content ?? '').length).toBeLessThanOrEqual(1024);
    });

    it('errors on missing files, directories, and traversal paths', async () => {
      const missing = await readRepoFile(manager, listOpts({ path: 'nope.txt' }));
      expect(missing.ok).toBe(false);
      expect(missing.error).toMatch(/not found/i);

      const dir = await readRepoFile(manager, listOpts({ path: 'src' }));
      expect(dir.ok).toBe(false);

      const traversal = await readRepoFile(manager, listOpts({ path: '../origin.git/HEAD' }));
      expect(traversal.ok).toBe(false);
    });
  });

  describe('ensureMirrorFresh', () => {
    it('serves from cache within the TTL and refetches when expired', async () => {
      // First call clones the mirror from the origin.
      const mirrorPath = await manager.ensureMirrorFresh('acme/fixture', originPath);

      // Remove the origin; a cached refresh must still succeed without fetching.
      await fs.rm(originPath, { recursive: true, force: true });
      await expect(
        manager.ensureMirrorFresh('acme/fixture', originPath, undefined, 60_000),
      ).resolves.toBe(mirrorPath);

      // With an expired TTL the fetch is attempted and fails (origin is gone).
      await expect(
        manager.ensureMirrorFresh('acme/fixture', originPath, undefined, 0),
      ).rejects.toThrow();
    });
  });
});