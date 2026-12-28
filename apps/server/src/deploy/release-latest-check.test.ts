import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const scriptPath = resolve(repoRoot, 'scripts/release-is-latest.sh');
const workflowYaml = readFileSync(resolve(repoRoot, '.github/workflows/release.yml'), 'utf8');

function isBashAvailable(): boolean {
  try {
    execFileSync('bash', ['-c', 'true'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'user.email=test@example.test', '-c', 'user.name=Test', ...args], {
    cwd,
    stdio: 'ignore',
  });
}

function createTagRepo(tags: readonly string[]): string {
  const dir = mkdtempSync(resolve(tmpdir(), 'release-is-latest-'));
  git(dir, 'init', '--quiet');
  git(dir, 'commit', '--quiet', '--allow-empty', '-m', 'init');
  for (const tag of tags) {
    git(dir, 'tag', tag);
  }
  return dir;
}

function runIsLatest(tag: string, repoDir: string): { stdout: string; stderr: string } {
  const result = spawnSync('bash', [scriptPath, tag, repoDir], {
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  return { stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

describe.runIf(isBashAvailable())('release-is-latest.sh', () => {
  let repoDir: string;

  beforeAll(() => {
    repoDir = createTagRepo(['v3.19.0', 'v3.20.0', 'v3.20.1-rc.1', 'v3.21.0-beta.2', 'not-a-tag']);
  });

  afterAll(() => {
    rmSync(repoDir, { recursive: true, force: true });
  });

  it('marks the newest stable tag as latest', () => {
    expect(runIsLatest('v3.21.0', repoDir).stdout.trim()).toBe('is_latest=true');
    expect(runIsLatest('v3.20.0', repoDir).stdout.trim()).toBe('is_latest=true');
  });

  it('refuses to move :latest backward for older stable tags', () => {
    const { stdout, stderr } = runIsLatest('v3.19.5', repoDir);
    expect(stdout.trim()).toBe('is_latest=false');
    expect(stderr).toContain('older than');
  });

  it('never marks prerelease tags as latest even when they sort after the newest stable tag', () => {
    // Regression: GNU `sort -V` orders 3.20.1-rc.1 after 3.20.0, so the old
    // inline logic wrongly claimed :latest for prereleases.
    for (const tag of ['v3.20.1-rc.1', 'v3.21.0-beta.2', 'v4.0.0-alpha.1', 'v3.20.0-rc.1']) {
      const { stdout, stderr } = runIsLatest(tag, repoDir);
      expect(stdout.trim(), tag).toBe('is_latest=false');
      expect(stderr, tag).toContain('prerelease');
    }
  });

  it('marks the first release as latest when no stable tags exist yet', () => {
    const emptyDir = createTagRepo([]);
    try {
      expect(runIsLatest('v1.0.0', emptyDir).stdout.trim()).toBe('is_latest=true');
    } finally {
      rmSync(emptyDir, { recursive: true, force: true });
    }
  });

  it('ignores prerelease-only tag histories when comparing', () => {
    const prereleaseOnly = createTagRepo(['v2.0.0-rc.1', 'v2.0.0-dev']);
    try {
      // Highest stable is unknown, so any stable tag advances :latest.
      expect(runIsLatest('v1.0.0', prereleaseOnly).stdout.trim()).toBe('is_latest=true');
    } finally {
      rmSync(prereleaseOnly, { recursive: true, force: true });
    }
  });

  it('is wired into both release workflow jobs without inline duplicated logic', () => {
    const scriptCalls = workflowYaml.match(/release-is-latest\.sh/g) ?? [];
    expect(scriptCalls).toHaveLength(2);
    expect(workflowYaml).not.toContain('HIGHEST_STABLE');
    expect(workflowYaml).toContain('cancel-in-progress: false');
  });
});