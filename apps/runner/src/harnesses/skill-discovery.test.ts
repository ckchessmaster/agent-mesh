import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { discoverRunnerSkills, parseSkillFrontmatter } from './skill-discovery.js';

describe('Runner skill discovery', () => {
  let rootDir: string;
  let homeDir: string;
  let stateDir: string;

  beforeEach(async () => {
    rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentmesh-skills-'));
    homeDir = path.join(rootDir, 'home');
    stateDir = path.join(rootDir, 'state');
    await fs.mkdir(homeDir, { recursive: true });
    await fs.mkdir(stateDir, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(rootDir, { recursive: true, force: true });
  });

  it('parses single-line and multiline YAML frontmatter cleanly', () => {
    const parsed = parseSkillFrontmatter(`---
name: swarm
description: >-
  Run a swarm of agents
  collaborating in parallel.
metadata:
  icon: hub
---

# Swarm Guide
Body text here.`);
    expect(parsed.name).toBe('swarm');
    expect(parsed.description).toBe('Run a swarm of agents collaborating in parallel.');
    expect(parsed.body).toContain('# Swarm Guide');
  });

  it('discovers skills across agy, copilot cache/plugins, claude commands/skills, codex, and .agents with deduplication', async () => {
    // agy builtin
    const agySkillDir = path.join(
      homeDir,
      '.gemini',
      'antigravity-cli',
      'builtin',
      'skills',
      'automation',
    );
    await fs.mkdir(agySkillDir, { recursive: true });
    await fs.writeFile(
      path.join(agySkillDir, 'SKILL.md'),
      `---\nname: automation\ndescription: Scheduled cron automation.\n---\n# Automation\nDetails.`,
    );

    // copilot latest cache version (skips .extracting- and picks 1.0.120 over 1.0.112)
    const oldCopilot = path.join(
      homeDir,
      '.cache',
      'copilot',
      'pkg',
      'linux-x64',
      '1.0.112',
      'builtin-skills',
      'pr-stack',
    );
    const newCopilot = path.join(
      homeDir,
      '.cache',
      'copilot',
      'pkg',
      'linux-x64',
      '1.0.120',
      'builtin-skills',
      'pr-stack',
    );
    const extractingCopilot = path.join(
      homeDir,
      '.cache',
      'copilot',
      'pkg',
      'linux-x64',
      '.extracting-1.0.121',
      'builtin-skills',
      'ghost',
    );
    await fs.mkdir(oldCopilot, { recursive: true });
    await fs.mkdir(newCopilot, { recursive: true });
    await fs.mkdir(extractingCopilot, { recursive: true });
    await fs.writeFile(path.join(oldCopilot, 'SKILL.md'), `---\nname: pr-stack\ndescription: Old\n---\nOld`);
    await fs.writeFile(path.join(newCopilot, 'SKILL.md'), `---\nname: pr-stack\ndescription: Latest stack\n---\nNew`);
    await fs.writeFile(path.join(extractingCopilot, 'SKILL.md'), `---\nname: ghost\ndescription: Skip\n---\nSkip`);

    // claude custom command
    const claudeCmdDir = path.join(homeDir, '.claude', 'commands');
    await fs.mkdir(claudeCmdDir, { recursive: true });
    await fs.writeFile(
      path.join(claudeCmdDir, 'grill-me.md'),
      `---\ndescription: Interview the user.\n---\n# Grill Me\nAsk questions.`,
    );

    // codex user skill
    const codexSkillDir = path.join(homeDir, '.codex', 'skills', 'deploy-check');
    await fs.mkdir(codexSkillDir, { recursive: true });
    await fs.writeFile(
      path.join(codexSkillDir, 'SKILL.md'),
      `---\nname: deploy-check\ndescription: Verify deploy.\n---\nCheck helm.`,
    );

    const skills = await discoverRunnerSkills({ homeDir, stateRoot: stateDir, baseEnv: {} });
    const byId = new Map(skills.map((s) => [s.id, s]));

    expect(byId.get('agy:automation')).toMatchObject({
      source: 'agy',
      scope: 'builtin',
      description: 'Scheduled cron automation.',
    });
    expect(byId.get('copilot:pr-stack')?.description).toBe('Latest stack');
    expect(byId.get('copilot:ghost')).toBeUndefined();
    expect(byId.get('claude:grill-me')).toMatchObject({
      source: 'claude',
      slashCommand: '/grill-me',
      description: 'Interview the user.',
    });
    expect(byId.get('codex:deploy-check')?.source).toBe('codex');
  });
});
