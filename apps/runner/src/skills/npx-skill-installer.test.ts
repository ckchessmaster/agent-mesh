import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MAX_SKILL_COMPANION_FILE_BYTES } from '@agentmesh/shared';
import {
  harvestSkillsFromStaging,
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
});
