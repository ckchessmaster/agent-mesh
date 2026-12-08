import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AgyHarnessAdapter,
  buildComputerUseMcpServers,
  buildComputerUseSystemPrompt,
  ClaudeHarnessAdapter,
  CodexHarnessAdapter,
  CopilotHarnessAdapter,
  formatCodexMcpConfigOverrides,
  resolveDesktopMcpCommand,
  stageMcpConfigForTurn,
  type HarnessTurnRequest,
} from './index.js';

function makeBaseRequest(
  worktreePath: string,
  overrides: Partial<HarnessTurnRequest> = {},
): HarnessTurnRequest {
  return {
    type: 'dispatch_turn',
    requestId: 'req-mcp-1',
    sessionId: 'sess-cu-123',
    turnId: 'turn-cu-1',
    repoLocalPath: worktreePath,
    repoRemoteUrl: 'https://github.com/acme/repo.git',
    worktreePath,
    branchName: 'agentmesh/sess-cu',
    baseBranch: 'main',
    harness: 'claude',
    accountId: 'acct-1',
    model: 'claude-sonnet-4-5',
    tier: 'high',
    phase: 'implement',
    mode: 'autopilot',
    prompt: 'Open Notepad',
    attachmentPaths: [],
    homelabContextEnabled: false,
    homelabNamespaces: [],
    computerUse: true,
    runnerId: 'win-runner-1',
    ...overrides,
  };
}

describe('MCP config injection for computerUse', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await fs.rm(dir, { recursive: true, force: true });
      }
    }
  });

  it('registers desktop + playwright on win32, playwright-only on linux, and nothing when disabled', () => {
    const disabled = buildComputerUseMcpServers({
      computerUse: false,
      sessionId: 'sess-1',
      stateRoot: '/state',
      worktreePath: '/worktree',
      platform: 'win32',
    });
    expect(disabled.servers).toEqual({});
    expect(disabled.browserProfileDir).toBeNull();

    const win = buildComputerUseMcpServers({
      computerUse: true,
      sessionId: 'Sess/One!',
      stateRoot: '/state',
      worktreePath: '/worktree',
      platform: 'win32',
      desktopCommandSpec: {
        command: 'C:\\AgentMesh\\agentmesh-runner-win32-x64.exe',
        args: ['--desktop-mcp-server', '--worktree', 'C:\\worktree'],
      },
    });
    expect(Object.keys(win.servers)).toEqual(['agentmesh-desktop', 'playwright']);
    expect(win.browserProfileDir).toBe(path.join('/state', 'browser-profiles', 'sess-one'));
    expect(win.servers.playwright).toMatchObject({
      command: 'npx.cmd',
      args: ['-y', '@playwright/mcp@latest', '--user-data-dir', win.browserProfileDir!],
    });
    expect(win.servers.playwright!.args).not.toContain('--headless');

    const linux = buildComputerUseMcpServers({
      computerUse: true,
      sessionId: 'sess-2',
      stateRoot: '/state',
      worktreePath: '/worktree',
      platform: 'linux',
      playwrightHeadless: true,
    });
    expect(Object.keys(linux.servers)).toEqual(['playwright']);
    expect(linux.servers.playwright!.args).toContain('--headless');
  });

  it('resolves desktop MCP entrypoint for compiled binaries, Bun $bunfs, tsx, and node scripts', () => {
    const compiled = resolveDesktopMcpCommand('C:\\wt', {
      execPath: 'C:\\AgentMesh\\agentmesh-runner-win32-x64.exe',
      argv1: '/$bunfs/root/runner',
    });
    expect(compiled.command).toBe('C:\\AgentMesh\\agentmesh-runner-win32-x64.exe');
    expect(compiled.args).toEqual(['--desktop-mcp-server', '--worktree', 'C:\\wt']);

    const tsxRun = resolveDesktopMcpCommand('/wt', {
      execPath: '/usr/local/bin/node',
      argv1: '/repo/apps/runner/src/index.ts',
      allowVisionFallback: false,
    });
    expect(tsxRun.command).toBe('/usr/local/bin/node');
    expect(tsxRun.args).toEqual([
      '--import',
      'tsx',
      path.resolve('/repo/apps/runner/src/index.ts'),
      '--desktop-mcp-server',
      '--worktree',
      '/wt',
      '--no-vision-fallback',
    ]);
  });

  it('escapes Windows paths in Codex TOML -c overrides and wires all 4 harness adapters', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'am-mcp-'));
    tempDirs.push(root);
    const stateRoot = path.join(root, 'state');
    const worktree = path.join(root, 'worktree');
    await fs.mkdir(worktree, { recursive: true });

    const codexOverrides = formatCodexMcpConfigOverrides({
      'agentmesh-desktop': {
        command: 'C:\\AgentMesh\\runner.exe',
        args: ['--desktop-mcp-server', '--worktree', 'C:\\wt\\a'],
        env: { AGENTMESH_DESKTOP_WORKTREE: 'C:\\wt\\a' },
      },
    });
    expect(codexOverrides).toEqual([
      '-c',
      'mcp_servers.agentmesh-desktop.command="C:\\\\AgentMesh\\\\runner.exe"',
      '-c',
      'mcp_servers.agentmesh-desktop.args=["--desktop-mcp-server", "--worktree", "C:\\\\wt\\\\a"]',
      '-c',
      'mcp_servers.agentmesh-desktop.env={ AGENTMESH_DESKTOP_WORKTREE = "C:\\\\wt\\\\a" }',
    ]);

    // Claude
    const claudeStaged = await stageMcpConfigForTurn({
      computerUse: true,
      harness: 'claude',
      sessionId: 'sess-1',
      turnId: 'turn-1',
      stateRoot,
      worktreePath: worktree,
      platform: 'win32',
    });
    const claudeInv = await new ClaudeHarnessAdapter().buildInvocation({
      request: makeBaseRequest(worktree, { harness: 'claude' }),
      prompt: 'test',
      stagedAttachments: [],
      stateRoot,
      baseEnv: {},
      mcpConfig: claudeStaged,
    });
    expect(claudeInv.args).toContain('--mcp-config');
    expect(claudeInv.args).toContain(claudeStaged.claudeConfigPath);
    expect(claudeInv.args).not.toContain('--strict-mcp-config');
    expect(claudeInv.args.slice(-2)).toEqual(['--', 'test']);

    const claudeNoMcpInv = await new ClaudeHarnessAdapter().buildInvocation({
      request: makeBaseRequest(worktree, { harness: 'claude' }),
      prompt: 'test',
      stagedAttachments: [],
      stateRoot,
      baseEnv: {},
    });
    expect(claudeNoMcpInv.args).not.toContain('--');
    expect(claudeNoMcpInv.args.at(-1)).toBe('test');

    await claudeStaged.cleanup();
    await expect(fs.stat(claudeStaged.claudeConfigPath!)).rejects.toThrow();

    // Codex
    const codexStaged = await stageMcpConfigForTurn({
      computerUse: true,
      harness: 'codex',
      sessionId: 'sess-1',
      turnId: 'turn-2',
      stateRoot,
      worktreePath: worktree,
      platform: 'win32',
    });
    const codexInv = await new CodexHarnessAdapter().buildInvocation({
      request: makeBaseRequest(worktree, {
        harness: 'codex',
        externalSessionId: 'thr_1',
      }),
      prompt: 'test',
      stagedAttachments: [],
      stateRoot,
      baseEnv: {},
      mcpConfig: codexStaged,
    });
    const resumeIdx = codexInv.args.indexOf('resume');
    const firstConfigIdx = codexInv.args.indexOf('-c');
    expect(firstConfigIdx).toBeGreaterThan(-1);
    expect(firstConfigIdx).toBeLessThan(resumeIdx);
    await codexStaged.cleanup();

    // Copilot
    const copilotStaged = await stageMcpConfigForTurn({
      computerUse: true,
      harness: 'copilot',
      sessionId: 'sess-1',
      turnId: 'turn-3',
      stateRoot,
      worktreePath: worktree,
      platform: 'win32',
    });
    const copilotJson = JSON.parse(
      await fs.readFile(copilotStaged.copilotConfigPath!, 'utf8'),
    ) as { mcpServers: Record<string, { type: string; tools: string[] }> };
    expect(copilotJson.mcpServers['agentmesh-desktop']?.type).toBe('local');
    expect(copilotJson.mcpServers['agentmesh-desktop']?.tools).toEqual(['*']);
    const copilotInv = await new CopilotHarnessAdapter().buildInvocation({
      request: makeBaseRequest(worktree, { harness: 'copilot' }),
      prompt: 'test',
      stagedAttachments: [],
      stateRoot,
      baseEnv: {},
      mcpConfig: copilotStaged,
    });
    expect(copilotInv.args).toContain('--additional-mcp-config');
    expect(copilotInv.args).toContain(`@${copilotStaged.copilotConfigPath}`);
    await copilotStaged.cleanup();

    // Agy (stages ephemeral .agents/plugins/agentmesh-computer-use and cleans up completely)
    const agyStaged = await stageMcpConfigForTurn({
      computerUse: true,
      harness: 'agy',
      sessionId: 'sess-1',
      turnId: 'turn-4',
      stateRoot,
      worktreePath: worktree,
      platform: 'win32',
    });
    expect(agyStaged.agyMcpConfigPath).toBe(
      path.join(worktree, '.agents', 'plugins', 'agentmesh-computer-use', 'mcp_config.json'),
    );
    const agyInv = await new AgyHarnessAdapter().buildInvocation({
      request: makeBaseRequest(worktree, { harness: 'agy' }),
      prompt: 'test',
      stagedAttachments: [],
      stateRoot,
      baseEnv: {},
      mcpConfig: agyStaged,
    });
    expect(agyInv.env.AGENTMESH_MCP_CONFIG_PATH).toBe(agyStaged.agyMcpConfigPath);
    await agyStaged.cleanup();
    await expect(fs.stat(path.join(worktree, '.agents'))).rejects.toThrow();

    const sysPrompt = buildComputerUseSystemPrompt({
      hasDesktop: true,
      hasBrowser: true,
      browserProfileDir: '/state/browser-profiles/sess-1',
    });
    expect(sysPrompt).toContain('Windows UI Automation first');
    expect(sysPrompt).toContain('click_at');
    expect(sysPrompt).toContain('/state/browser-profiles/sess-1');
  });
});
