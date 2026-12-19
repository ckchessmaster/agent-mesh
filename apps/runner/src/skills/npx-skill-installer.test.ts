import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MAX_SKILL_COMPANION_FILE_BYTES,
  MAX_SKILL_COMPANION_FILES_PER_SKILL,
} from '@agentmesh/shared';
import {
  buildNpxSkillEnv,
  harvestSkillsFromStaging,
  NpxStagingRegistry,
  resolveNpxSpawnCommand,
  runNpxSkillInstall,
  syncSkillAssetsToStateRoot,
} from './npx-skill-installer.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('npx-skill-installer', () => {
  it('harvests SKILL.md files, deduplicates across harness dirs, skips node_modules, and collects companion files', async () => {
    const staging = await makeTempDir('agentmesh-harvest-');

    const skillContent = [
      '---',
      'name: Modern Web Guidance',
      'description: Best practices for modern web APIs.',
      '---',
      '',
      '# Modern Web Guidance',
      'Use Baseline APIs.',
    ].join('\n');

    // Same skill placed in both .claude/skills and .agents/skills -> should dedupe preferring .agents/skills
    const claudeDir = path.join(staging, 'home', '.claude', 'skills', 'modern-web');
    const agentsDir = path.join(staging, 'workspace', '.agents', 'skills', 'modern-web');
    const nmDir = path.join(staging, 'workspace', 'node_modules', 'some-pkg');

    await fs.mkdir(path.join(agentsDir, 'references'), { recursive: true });
    await fs.mkdir(claudeDir, { recursive: true });
    await fs.mkdir(nmDir, { recursive: true });

    await fs.writeFile(path.join(claudeDir, 'SKILL.md'), skillContent, 'utf8');
    await fs.writeFile(path.join(agentsDir, 'SKILL.md'), skillContent, 'utf8');
    await fs.writeFile(
      path.join(agentsDir, 'references', 'checklist.md'),
      '# Checklist\n- Check Baseline',
      'utf8',
    );
    // Oversized companion file should be skipped
    await fs.writeFile(
      path.join(agentsDir, 'references', 'huge.bin'),
      Buffer.alloc(MAX_SKILL_COMPANION_FILE_BYTES + 10, 1),
    );
    // node_modules SKILL.md must be ignored
    await fs.writeFile(
      path.join(nmDir, 'SKILL.md'),
      '---\nname: Should Ignore\n---\nIgnored',
      'utf8',
    );

    const harvested = await harvestSkillsFromStaging(staging);
    expect(harvested).toHaveLength(1);
    expect(harvested[0]!.name).toBe('Modern Web Guidance');
    expect(harvested[0]!.description).toBe('Best practices for modern web APIs.');
    expect(harvested[0]!.sourcePath).toBe('workspace/.agents/skills/modern-web/SKILL.md');
    expect(harvested[0]!.slug).toBe('modern-web-guidance');
    expect(harvested[0]!.companionFiles).toHaveLength(1);
    expect(harvested[0]!.companionFiles[0]!.relativePath).toBe('references/checklist.md');
  });

  it('syncs companion assets into stateRoot/.agents/skills and removes deleted slugs', async () => {
    const stateRoot = await makeTempDir('agentmesh-sync-');

    const syncRes = await syncSkillAssetsToStateRoot(stateRoot, [
      {
        slug: 'web-guidance',
        files: [
          {
            relativePath: 'references/api.md',
            contentBase64: Buffer.from('hello world', 'utf8').toString('base64'),
            sizeBytes: 11,
          },
          {
            relativePath: '../escape.txt',
            contentBase64: Buffer.from('bad', 'utf8').toString('base64'),
            sizeBytes: 3,
          },
        ],
      },
    ]);

    expect(syncRes.syncedCount).toBe(1);
    const written = await fs.readFile(
      path.join(stateRoot, '.agents', 'skills', 'web-guidance', 'references', 'api.md'),
      'utf8',
    );
    expect(written).toBe('hello world');

    await expect(
      fs.access(path.join(stateRoot, '.agents', 'skills', 'escape.txt')),
    ).rejects.toThrow();

    const removeRes = await syncSkillAssetsToStateRoot(stateRoot, [], ['web-guidance']);
    expect(removeRes.removedCount).toBe(1);
    await expect(
      fs.access(path.join(stateRoot, '.agents', 'skills', 'web-guidance')),
    ).rejects.toThrow();
  });

  it('returns a clear error when npx is not available', async () => {
    const res = await runNpxSkillInstall({
      args: ['--yes', 'foo-skill'],
      findExecutableImpl: async () => null,
    });
    expect(res.ok).toBe(false);
    expect(res.exitCode).toBe(127);
    expect(res.error).toMatch(/npx is not installed/i);
  });

  it('executes in an isolated staging dir with redirected HOME and cleans up', async () => {
    const stateRoot = await makeTempDir('agentmesh-npx-state-');
    const mockScript = path.join(stateRoot, 'mock-npx.js');
    await fs.writeFile(
      mockScript,
      `
const fs = require('node:fs');
const path = require('node:path');
const outDir = path.join(process.cwd(), '.agents', 'skills', 'demo-skill');
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'SKILL.md'), '---\\nname: Demo Skill\\ndescription: From mock npx\\n---\\n\\nHello from staging.');
fs.writeFileSync(path.join(outDir, 'notes.txt'), 'companion note');
console.log('HOME=' + process.env.HOME);
`,
      'utf8',
    );

    const res = await runNpxSkillInstall({
      args: [mockScript],
      stateRoot,
      npxPathOverride: process.execPath,
    });

    expect(res.ok).toBe(true);
    expect(res.skills).toHaveLength(1);
    expect(res.skills[0]!.name).toBe('Demo Skill');
    expect(res.skills[0]!.companionFiles).toHaveLength(1);
    expect(res.stdout).toContain('agentmesh-npx-skill-');
  });

  it('uses a minimal allowlist env and never leaks runner secrets into npx processes', async () => {
    const env = buildNpxSkillEnv({
      homeDir: '/tmp/home',
      npmCacheDir: '/tmp/cache',
      baseEnv: {
        PATH: '/usr/bin',
        LANG: 'en_US.UTF-8',
        HTTPS_PROXY: 'http://proxy:8080',
        TERM: 'xterm-256color',
        RUNNER_TOKEN: 'super-secret-runner-token',
        OPENAI_API_KEY: 'sk-secret',
        ANTHROPIC_API_KEY: 'sk-ant-secret',
        GITHUB_TOKEN: 'ghp_secret',
        NPM_TOKEN: 'npm_secret',
        NODE_AUTH_TOKEN: 'node_secret',
        KUBECONFIG: '/root/.kube/config',
      },
      interactive: false,
    });

    expect(env.PATH).toBe('/usr/bin');
    expect(env.LANG).toBe('en_US.UTF-8');
    expect(env.HTTPS_PROXY).toBe('http://proxy:8080');
    expect(env.TERM).toBe('xterm-256color');
    expect(env.HOME).toBe('/tmp/home');
    expect(env.npm_config_cache).toBe('/tmp/cache');
    expect(env.RUNNER_TOKEN).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(env.NPM_TOKEN).toBeUndefined();
    expect(env.NODE_AUTH_TOKEN).toBeUndefined();
    expect(env.KUBECONFIG).toBeUndefined();

    // End-to-end check: spawned process cannot read secret from baseEnv
    const stateRoot = await makeTempDir('agentmesh-npx-env-');
    const mockScript = path.join(stateRoot, 'leak-check.js');
    await fs.writeFile(
      mockScript,
      `console.log('LEAK=' + (process.env.RUNNER_TOKEN || process.env.OPENAI_API_KEY || 'NONE'));`,
      'utf8',
    );
    const res = await runNpxSkillInstall({
      args: [mockScript],
      stateRoot,
      npxPathOverride: process.execPath,
      baseEnv: {
        PATH: process.env.PATH,
        RUNNER_TOKEN: 'top-secret',
        OPENAI_API_KEY: 'sk-top-secret',
      },
    });
    expect(res.ok).toBe(true);
    expect(res.stdout).toContain('LEAK=NONE');
  });

  it('rejects forbidden npx flags and refuses cmd.exe fallback for unresolvable Windows shims', async () => {
    const res = await runNpxSkillInstall({
      args: ['--yes', '--call', 'echo pwn'],
      npxPathOverride: process.execPath,
    });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/not allowed/i);

    expect(() =>
      resolveNpxSpawnCommand(
        'C:\\does-not-exist\\npx.cmd',
        ['--yes', 'modern-web-guidance@latest'],
        { ComSpec: 'cmd.exe' },
        'win32',
      ),
    ).toThrow(/Unable to safely resolve Windows shim/i);
  });

  it('enforces decoded size, file count, and total size limits in syncSkillAssetsToStateRoot', async () => {
    const stateRoot = await makeTempDir('agentmesh-sync-limits-');
    const chunk = Buffer.alloc(500 * 1024, 0x42);
    const chunkB64 = chunk.toString('base64');
    const oversized = Buffer.alloc(MAX_SKILL_COMPANION_FILE_BYTES + 1, 0x43);

    const syncRes = await syncSkillAssetsToStateRoot(stateRoot, [
      {
        slug: 'capped-skill',
        files: [
          // Oversized single file (skipped)
          {
            relativePath: 'too-big.bin',
            contentBase64: oversized.toString('base64'),
            sizeBytes: oversized.length,
          },
          // Invalid base64 (skipped)
          {
            relativePath: 'invalid.bin',
            contentBase64: 'not*valid*base64',
            sizeBytes: 10,
          },
          // Mismatched declared sizeBytes (skipped)
          {
            relativePath: 'mismatch.txt',
            contentBase64: Buffer.from('abc', 'utf8').toString('base64'),
            sizeBytes: 99,
          },
          // 5 valid 500 KB chunks -> only first 4 fit in 2 MB total cap
          ...Array.from({ length: 5 }, (_, i) => ({
            relativePath: `chunk-${i}.bin`,
            contentBase64: chunkB64,
            sizeBytes: chunk.length,
          })),
        ],
      },
      {
        slug: 'many-files',
        files: Array.from({ length: MAX_SKILL_COMPANION_FILES_PER_SKILL + 5 }, (_, i) => ({
          relativePath: `f-${i}.txt`,
          contentBase64: Buffer.from('ok', 'utf8').toString('base64'),
          sizeBytes: 2,
        })),
      },
    ]);

    expect(syncRes.syncedCount).toBe(4 + MAX_SKILL_COMPANION_FILES_PER_SKILL);
  });

  it('clears removed and renamed companion files on resync while preserving dir on all-malformed payloads', async () => {
    const stateRoot = await makeTempDir('agentmesh-sync-stale-');
    const skillDir = path.join(stateRoot, '.agents', 'skills', 'demo--1');

    // Initial sync with old.md and keep.md
    await syncSkillAssetsToStateRoot(stateRoot, [
      {
        slug: 'demo--1',
        files: [
          {
            relativePath: 'references/old.md',
            contentBase64: Buffer.from('old', 'utf8').toString('base64'),
            sizeBytes: 3,
          },
          {
            relativePath: 'references/keep.md',
            contentBase64: Buffer.from('keep v1', 'utf8').toString('base64'),
            sizeBytes: 7,
          },
        ],
      },
    ]);

    // Resync with keep.md updated and old.md replaced by new.md
    await syncSkillAssetsToStateRoot(stateRoot, [
      {
        slug: 'demo--1',
        files: [
          {
            relativePath: 'references/keep.md',
            contentBase64: Buffer.from('keep v2', 'utf8').toString('base64'),
            sizeBytes: 7,
          },
          {
            relativePath: 'references/new.md',
            contentBase64: Buffer.from('new', 'utf8').toString('base64'),
            sizeBytes: 3,
          },
        ],
      },
    ]);

    await expect(fs.access(path.join(skillDir, 'references', 'old.md'))).rejects.toThrow();
    expect(await fs.readFile(path.join(skillDir, 'references', 'keep.md'), 'utf8')).toBe('keep v2');
    expect(await fs.readFile(path.join(skillDir, 'references', 'new.md'), 'utf8')).toBe('new');

    // All-malformed payload must NOT wipe healthy existing directory
    await syncSkillAssetsToStateRoot(stateRoot, [
      {
        slug: 'demo--1',
        files: [
          {
            relativePath: 'bad.txt',
            contentBase64: 'not*valid*base64',
            sizeBytes: 5,
          },
        ],
      },
    ]);
    expect(await fs.readFile(path.join(skillDir, 'references', 'new.md'), 'utf8')).toBe('new');
  });

  it('proactively sweeps expired interactive staging workspaces on its timer', async () => {
    const dir = await makeTempDir('agentmesh-stage-ttl-');
    let cleaned = false;
    const registry = new NpxStagingRegistry(40, 20);
    registry.set({
      stagingId: 'stage-expire',
      stagingDir: dir,
      workspaceDir: dir,
      homeDir: dir,
      npmCacheDir: dir,
      createdAt: Date.now() - 50,
      cleanup: async () => {
        cleaned = true;
      },
    });
    expect(registry.size).toBe(1);

    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(cleaned).toBe(true);
    expect(registry.size).toBe(0);
    await registry.disposeAll();
  });
});
