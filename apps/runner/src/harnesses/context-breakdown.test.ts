import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  HARNESS_UNATTRIBUTED_DETAIL,
  estimateContextBreakdown,
  parseClaudeContextMarkdown,
  parseTokenCount,
  probeNativeContextBreakdown,
  readRepoInstructionStats,
} from './context-breakdown.js';

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })));
});

describe('context-breakdown', () => {
  it('parses human-readable token counts', () => {
    expect(parseTokenCount('3.2k')).toBe(3_200);
    expect(parseTokenCount('15,100')).toBe(15_100);
    expect(parseTokenCount('850')).toBe(850);
    expect(parseTokenCount('1.2M')).toBe(1_200_000);
    expect(parseTokenCount('45.0k tokens')).toBe(45_000);
    expect(parseTokenCount('invalid')).toBeNull();
  });

  it('parses Claude /context Markdown tables and skips Free space', () => {
    const md = `
## Context Usage
**Model:** claude-sonnet-4-5
**Tokens:** 73.3k / 200k (37%)

### Categories
| Category | Tokens | Percentage |
|---|---|---|
| System prompt | 3.2k | 1.6% |
| System tools | 15.1k | 7.6% |
| MCP tools | 4.8k | 2.4% |
| Custom agents | 1.2k | 0.6% |
| Memory files | 2.1k | 1.1% |
| Skills | 850 | 0.4% |
| Messages | 14.8k | 7.4% |
| Free space | 112.9k | 56.5% |
| Autocompact buffer | 45.0k | 22.5% |

### MCP tools
| Tool | Tokens |
|---|---|
| agentmesh-memory | 2.4k |
| playwright | 2.4k |

### Skills
| Skill | Tokens |
|---|---|
| aspire | 450 |
| pdf | 400 |
`;
    const parsed = parseClaudeContextMarkdown(md);
    expect(parsed).not.toBeNull();
    expect(parsed!.source).toBe('native');
    const byKey = new Map(parsed!.items.map((i) => [i.key, i]));
    expect(byKey.get('system_prompt')?.tokens).toBe(3_200);
    expect(byKey.get('system_tools')?.tokens).toBe(15_100);
    expect(byKey.get('mcp_tools')?.tokens).toBe(4_800);
    expect(byKey.get('mcp_tools')?.detail).toBe('agentmesh-memory, playwright');
    expect(byKey.get('project_context')?.tokens).toBe(1_200);
    expect(byKey.get('repo_instructions')?.tokens).toBe(2_100);
    expect(byKey.get('skills')?.tokens).toBe(850);
    expect(byKey.get('skills')?.detail).toBe('aspire, pdf');
    expect(byKey.get('messages')?.tokens).toBe(14_800);
    expect(byKey.get('buffer')?.tokens).toBe(45_000);
    expect(parsed!.items.some((i) => i.label.toLowerCase().includes('free'))).toBe(false);
  });

  it('probes native /context only for claude with an externalSessionId and handles errors gracefully', async () => {
    const execMock = vi.fn(async () => ({
      exitCode: 0,
      signal: null,
      stdout: '| System prompt | 3.0k | 1.5% |\n| Messages | 1.0k | 0.5% |',
      stderr: '',
      timedOut: false,
      aborted: false,
    }));

    const copilotResult = await probeNativeContextBreakdown({
      harness: 'copilot',
      externalSessionId: 'sess-123',
      binary: 'copilot',
      cwd: '/tmp',
      env: {},
      execImpl: execMock,
    });
    expect(copilotResult).toBeNull();
    expect(execMock).not.toHaveBeenCalled();

    const claudeResult = await probeNativeContextBreakdown({
      harness: 'claude',
      externalSessionId: 'sess-123',
      binary: 'claude',
      cwd: '/tmp',
      env: {},
      execImpl: execMock,
    });
    expect(claudeResult?.source).toBe('native');
    expect(claudeResult?.items).toHaveLength(2);
    expect(execMock).toHaveBeenCalledWith(
      'claude',
      ['-p', '/context', '--resume', 'sess-123'],
      expect.objectContaining({ timeoutMs: 5_000 }),
    );

    const timedOutMock = vi.fn(async () => ({
      exitCode: 0,
      signal: null,
      stdout: '',
      stderr: '',
      timedOut: true,
      aborted: false,
    }));
    const timedOut = await probeNativeContextBreakdown({
      harness: 'claude',
      externalSessionId: 'sess-123',
      binary: 'claude',
      cwd: '/tmp',
      env: {},
      execImpl: timedOutMock,
    });
    expect(timedOut).toBeNull();
  });

  it('estimates breakdown with Reasoning / Thinking, residual Harness & Unattributed, and scales if over total', () => {
    const est = estimateContextBreakdown({
      currentContextTokens: 10_000,
      repoInstructionFiles: [{ name: 'AGENTS.md', chars: 1_600 }],
      memoryChars: 800,
      skillsChars: 400,
      skillsDetail: '2 CLI skills',
      projectContextChars: 1_200,
      messagesChars: 2_000,
      reasoningChars: 1_200,
      toolIoChars: 400,
    });
    expect(est.source).toBe('estimated');
    const total = est.items.reduce((s, i) => s + i.tokens, 0);
    expect(total).toBe(10_000);
    const byKey = new Map(est.items.map((i) => [i.key, i]));
    expect(byKey.get('repo_instructions')?.tokens).toBe(400);
    expect(byKey.get('repo_instructions')?.detail).toBe('AGENTS.md');
    expect(byKey.get('memory')?.tokens).toBe(200);
    expect(byKey.get('skills')?.tokens).toBe(100);
    expect(byKey.get('project_context')?.tokens).toBe(300);
    expect(byKey.get('messages')?.tokens).toBe(500);
    expect(byKey.get('reasoning')?.tokens).toBe(300);
    expect(byKey.get('reasoning')?.label).toBe('Reasoning / Thinking');
    expect(byKey.get('tool_io')?.tokens).toBe(100);
    expect(byKey.get('unattributed')).toEqual({
      key: 'unattributed',
      label: 'Harness & Unattributed',
      tokens: 8_100,
      detail: HARNESS_UNATTRIBUTED_DETAIL,
    });
    expect(byKey.get('system_prompt')).toBeUndefined();
    expect(est.items[est.items.length - 1]?.key).toBe('unattributed');

    // When known estimates exceed currentContextTokens, scale proportionally
    const scaled = estimateContextBreakdown({
      currentContextTokens: 1_000,
      messagesChars: 8_000,
      memoryChars: 4_000,
    });
    const scaledTotal = scaled.items.reduce((s, i) => s + i.tokens, 0);
    expect(scaledTotal).toBe(1_000);
  });

  it('reads repo instruction files from worktreePath', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ctx-repo-'));
    tempDirs.push(dir);
    await fs.writeFile(path.join(dir, 'AGENTS.md'), 'hello world', 'utf8');
    await fs.mkdir(path.join(dir, '.github'), { recursive: true });
    await fs.writeFile(path.join(dir, '.github', 'copilot-instructions.md'), 'abc', 'utf8');

    const stats = await readRepoInstructionStats(dir);
    expect(stats).toEqual([
      { name: 'AGENTS.md', chars: 11 },
      { name: '.github/copilot-instructions.md', chars: 3 },
    ]);
  });
});
