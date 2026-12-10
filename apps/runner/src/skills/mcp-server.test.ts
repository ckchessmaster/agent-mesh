import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildSkillsSystemPrompt,
  parseSkillsMcpCliArgs,
  SkillsMcpServer,
  SKILLS_MCP_SERVER_NAME,
} from './mcp-server.js';

describe('SkillsMcpServer', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('handles initialize, tools/list, skill_list, and skill_get from staged JSON file', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentmesh-skills-mcp-'));
    tempDirs.push(tmpDir);
    const skillsFile = path.join(tmpDir, 'skills.json');
    await fs.writeFile(
      skillsFile,
      JSON.stringify({
        skills: [
          {
            id: 'skill-mem-1',
            name: 'Memory Manager',
            description: 'Guidelines for saving and searching persistent memories.',
            slashCommand: '/memory',
            projectId: null,
            content: '# Memory Manager\nAlways search before saving.',
          },
          {
            id: 'skill-sec-2',
            name: 'Security Audit',
            description: 'Checks auth and secrets.',
            slashCommand: null,
            projectId: 'proj-1',
            content: '# Security Audit\nInspect all routes.',
          },
        ],
      }),
      'utf8',
    );

    const parsedArgs = parseSkillsMcpCliArgs(['--skills-file', skillsFile], {});
    expect(parsedArgs.skillsFilePath).toBe(skillsFile);

    const server = new SkillsMcpServer({ skillsFilePath: parsedArgs.skillsFilePath });

    const initRes = await server.handleRequest({ jsonrpc: '2.0', id: 1, method: 'initialize' });
    expect(initRes?.result).toMatchObject({
      serverInfo: { name: SKILLS_MCP_SERVER_NAME },
    });

    const listToolsRes = await server.handleRequest({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const tools = (listToolsRes?.result as { tools: Array<{ name: string }> }).tools;
    expect(tools.map((t) => t.name)).toEqual(['skill_get', 'skill_list']);

    const listRes = await server.callTool('skill_list', {});
    expect(listRes.isError).toBeUndefined();
    const listed = JSON.parse(listRes.content[0]!.text) as {
      skills: Array<{ name: string; content?: string }>;
    };
    expect(listed.skills).toHaveLength(2);
    expect(listed.skills[0]!.content).toBeUndefined();

    // Match by name (case-insensitive)
    const byName = await server.callTool('skill_get', { name: 'memory manager' });
    expect(byName.isError).toBeUndefined();
    expect(JSON.parse(byName.content[0]!.text)).toMatchObject({
      id: 'skill-mem-1',
      name: 'Memory Manager',
      content: '# Memory Manager\nAlways search before saving.',
    });

    // Match by slashCommand (with or without leading slash)
    const bySlash = await server.callTool('skill_get', { name: '/memory' });
    expect(JSON.parse(bySlash.content[0]!.text).id).toBe('skill-mem-1');

    // Match by id
    const byId = await server.callTool('skill_get', { name: 'skill-sec-2' });
    expect(JSON.parse(byId.content[0]!.text)).toMatchObject({
      name: 'Security Audit',
      content: '# Security Audit\nInspect all routes.',
    });

    // Missing skill returns structured error
    const missing = await server.callTool('skill_get', { name: 'nonexistent' });
    expect(missing.isError).toBe(true);
    expect(JSON.parse(missing.content[0]!.text)).toMatchObject({
      errorCode: 'skill_not_found',
      availableSkills: ['Memory Manager', 'Security Audit'],
    });
  });

  it('builds a compact [AgentMesh Auto-Trigger Skills] prompt block', () => {
    expect(buildSkillsSystemPrompt([])).toBe('');
    const prompt = buildSkillsSystemPrompt([
      {
        id: 's1',
        name: 'Memory Manager',
        description: 'Manage durable memories.',
        slashCommand: '/memory',
        projectId: null,
        content: 'BODY_SHOULD_NOT_BE_IN_CATALOG',
      },
    ]);
    expect(prompt).toContain('[AgentMesh Auto-Trigger Skills]');
    expect(prompt).toContain('- Memory Manager (/memory): Manage durable memories.');
    expect(prompt).toContain('skill_get');
    expect(prompt).not.toContain('BODY_SHOULD_NOT_BE_IN_CATALOG');
  });
});
