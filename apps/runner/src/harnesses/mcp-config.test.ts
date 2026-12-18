import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AgyHarnessAdapter,
  buildComputerUseMcpServers,
  buildComputerUseSystemPrompt,
  buildMemorySystemPrompt,
  ClaudeHarnessAdapter,
  CodexHarnessAdapter,
  CopilotHarnessAdapter,
  formatCodexMcpConfigOverrides,
  getPlanModeAllowedMcpServers,
  memoryApiBaseUrlFromServerUrl,
  resolveDesktopMcpCommand,
  resolveMemoryMcpCommand,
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

describe('agentmesh-memory MCP staging', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await fs.rm(dir, { recursive: true, force: true });
      }
    }
  });

  async function makeTempDir(): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentmesh-mem-mcp-'));
    tempDirs.push(dir);
    return dir;
  }

  it('resolves the memory MCP entrypoint for compiled binaries, tsx, and node scripts', () => {
    const compiled = resolveMemoryMcpCommand({
      execPath: '/opt/bin/agentmesh-runner',
      argv1: undefined,
      isSea: false,
    });
    expect(compiled.command).toBe('/opt/bin/agentmesh-runner');
    expect(compiled.args).toEqual(['--memory-mcp-server']);

    const tsxRun = resolveMemoryMcpCommand({
      execPath: '/usr/bin/node',
      argv1: '/repo/apps/runner/src/index.ts',
      isSea: false,
    });
    expect(tsxRun.args.slice(0, 3)).toEqual(['--import', 'tsx', '/repo/apps/runner/src/index.ts']);
    expect(tsxRun.args).toContain('--memory-mcp-server');

    const bunRun = resolveMemoryMcpCommand({
      execPath: '/usr/bin/node',
      argv1: '/repo/apps/runner/dist/$bunfs/root/runner',
      isSea: false,
    });
    expect(bunRun.args).toEqual(['--memory-mcp-server']);
  });

  it('derives the memory API base URL from server WS URLs', () => {
    expect(memoryApiBaseUrlFromServerUrl('ws://server.local:5000/ws/runner')).toBe(
      'http://server.local:5000',
    );
    expect(memoryApiBaseUrlFromServerUrl('wss://mesh.example.com/ws/runner?secret=abc#frag')).toBe(
      'https://mesh.example.com',
    );
    expect(memoryApiBaseUrlFromServerUrl('wss://mesh.example.com/subpath/ws/runner')).toBe(
      'https://mesh.example.com/subpath',
    );
    expect(memoryApiBaseUrlFromServerUrl('wss://mesh.example.com/subpath/ws/runner/')).toBe(
      'https://mesh.example.com/subpath',
    );
    expect(memoryApiBaseUrlFromServerUrl('https://mesh.example.com/')).toBe('https://mesh.example.com');
    expect(memoryApiBaseUrlFromServerUrl('https://mesh.example.com')).toBe('https://mesh.example.com');
    expect(memoryApiBaseUrlFromServerUrl(undefined)).toBeNull();
    expect(memoryApiBaseUrlFromServerUrl('ftp://x')).toBeNull();
    expect(memoryApiBaseUrlFromServerUrl('https://')).toBeNull();
  });

  it('stages the memory server alongside (and without) computer-use servers', async () => {
    const stateRoot = await makeTempDir();
    const worktree = await makeTempDir();

    // Memory-only turn (computerUse disabled) still stages a config file
    const memoryOnly = await stageMcpConfigForTurn({
      computerUse: false,
      harness: 'claude',
      sessionId: 'sess-mem',
      turnId: 'turn-mem',
      stateRoot,
      worktreePath: worktree,
      memoryServer: {
        command: '/usr/bin/node',
        args: ['--memory-mcp-server'],
        env: {
          AGENTMESH_MEMORY_API_URL: 'http://server.local:5000',
          AGENTMESH_MEMORY_TURN_TOKEN: 'tok-123',
        },
      },
    });
    expect(Object.keys(memoryOnly.servers)).toEqual(['agentmesh-memory']);
    expect(memoryOnly.claudeConfigPath).not.toBeNull();
    const claudeConfig = JSON.parse(
      await fs.readFile(memoryOnly.claudeConfigPath!, 'utf8'),
    ) as { mcpServers: Record<string, { command: string; env?: Record<string, string> }> };
    expect(claudeConfig.mcpServers['agentmesh-memory']?.command).toBe('/usr/bin/node');
    expect(claudeConfig.mcpServers['agentmesh-memory']?.env?.AGENTMESH_MEMORY_TURN_TOKEN).toBe(
      'tok-123',
    );
    await memoryOnly.cleanup();

    // Computer-use + memory merge into one server map for every harness
    for (const harness of ['claude', 'copilot', 'codex', 'agy'] as const) {
      const staged = await stageMcpConfigForTurn({
        computerUse: true,
        harness,
        sessionId: 'sess-mem-2',
        turnId: 'turn-mem-2',
        stateRoot,
        worktreePath: worktree,
        platform: 'linux',
        memoryServer: { command: 'node', args: ['--memory-mcp-server'] },
      });
      expect(staged.servers['agentmesh-memory']).toBeDefined();
      expect(staged.servers.playwright).toBeDefined();
      await staged.cleanup();
    }

    // Codex renders the memory server as TOML -c overrides
    const codexStaged = await stageMcpConfigForTurn({
      computerUse: false,
      harness: 'codex',
      sessionId: 'sess-mem-3',
      turnId: 'turn-mem-3',
      stateRoot,
      worktreePath: worktree,
      memoryServer: { command: 'node', args: ['--memory-mcp-server'] },
    });
    expect(
      codexStaged.codexConfigArgs.some((arg) =>
        arg.includes('mcp_servers.agentmesh-memory.command'),
      ),
    ).toBe(true);
    expect(
      codexStaged.codexConfigArgs.some((arg) =>
        arg.includes('mcp_servers.agentmesh-memory.args'),
      ),
    ).toBe(true);
    await codexStaged.cleanup();

    // Nothing staged when both memory and computer-use are off
    const none = await stageMcpConfigForTurn({
      computerUse: false,
      harness: 'claude',
      sessionId: 'sess-mem-4',
      turnId: 'turn-mem-4',
      stateRoot,
      worktreePath: worktree,
    });
    expect(none.servers).toEqual({});
    expect(none.claudeConfigPath).toBeNull();
  });

  it('builds the memory system prompt with and without a loaded block', () => {
    const withBlock = buildMemorySystemPrompt({
      promptBlock: '[AgentMesh Memory]\n- (mem-1) [global · pinned] Rule: x\n[/AgentMesh Memory]',
      hasProject: true,
    });
    expect(withBlock).toContain('[AgentMesh Memory Enabled]');
    expect(withBlock).toContain('memory_search');
    expect(withBlock).toContain('memory_save');
    expect(withBlock).toContain('memory_delete');
    expect(withBlock).toContain('Never save secrets');
    expect(withBlock).toContain('- (mem-1)');

    const withoutBlock = buildMemorySystemPrompt({ promptBlock: null, hasProject: false });
    expect(withoutBlock).toContain('No pinned or recent memories are loaded yet');
    expect(withoutBlock).not.toContain('Project-scoped memories');
  });
});

describe('Plan Mode MCP allowlist for agentmesh-memory & agentmesh-skills', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await fs.rm(dir, { recursive: true, force: true });
      }
    }
  });

  async function makeTempDir(): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentmesh-plan-mcp-'));
    tempDirs.push(dir);
    return dir;
  }

  it('filters only staged agentmesh-memory and agentmesh-skills servers', () => {
    expect(getPlanModeAllowedMcpServers(undefined)).toEqual([]);
    expect(getPlanModeAllowedMcpServers(null)).toEqual([]);
    expect(
      getPlanModeAllowedMcpServers({
        servers: {
          playwright: { command: 'npx', args: [] },
          'agentmesh-desktop': { command: 'node', args: [] },
        },
      }),
    ).toEqual([]);
    expect(
      getPlanModeAllowedMcpServers({
        servers: {
          'agentmesh-desktop': { command: 'node', args: [] },
          playwright: { command: 'npx', args: [] },
          'agentmesh-memory': { command: 'node', args: ['--memory-mcp-server'] },
          'agentmesh-skills': { command: 'node', args: ['--skills-mcp-server'] },
        },
      }),
    ).toEqual(['agentmesh-memory', 'agentmesh-skills']);
  });

  it('allows agentmesh-memory & agentmesh-skills in Copilot Plan Mode without computer-use tools', async () => {
    const stateRoot = await makeTempDir();
    const worktree = await makeTempDir();
    const staged = await stageMcpConfigForTurn({
      computerUse: true,
      harness: 'copilot',
      sessionId: 'sess-plan-cop',
      turnId: 'turn-1',
      stateRoot,
      worktreePath: worktree,
      platform: 'win32',
      memoryServer: { command: 'node', args: ['--memory-mcp-server'] },
      skillCatalog: [
        {
          id: 'skill-1',
          name: 'Memory Manager',
          slashCommand: '/memory',
          description: 'Manage memories',
        },
      ],
    });

    for (const mode of ['grill_me', 'interactive'] as const) {
      const inv = await new CopilotHarnessAdapter().buildInvocation({
        request: makeBaseRequest(worktree, { harness: 'copilot', mode }),
        prompt: 'Plan the change',
        stagedAttachments: [],
        stateRoot,
        baseEnv: {},
        mcpConfig: staged,
      });
      expect(inv.args).toContain('--mode');
      expect(inv.args).toContain('plan');
      // Plan Mode must open up paths/URLs (web_fetch, curl, session-state reads)
      // without ever auto-approving tools: bare `--allow-all` would smuggle in
      // `--allow-all-tools`, which Plan Mode deliberately withholds.
      expect(inv.args).toContain('--allow-all-paths');
      expect(inv.args).toContain('--allow-all-urls');
      expect(inv.args).not.toContain('--allow-all');
      expect(inv.args).not.toContain('--allow-all-tools');
      const allowedTools: string[] = [];
      for (let i = 0; i < inv.args.length - 1; i++) {
        if (inv.args[i] === '--allow-tool') {
          allowedTools.push(inv.args[i + 1]);
        }
      }
      expect(allowedTools).toEqual(['shell', 'agentmesh-memory', 'agentmesh-skills']);
      expect(inv.args).not.toContain('playwright');
      expect(inv.args).not.toContain('agentmesh-desktop');
    }

    const autopilotInv = await new CopilotHarnessAdapter().buildInvocation({
      request: makeBaseRequest(worktree, { harness: 'copilot', mode: 'autopilot' }),
      prompt: 'Implement',
      stagedAttachments: [],
      stateRoot,
      baseEnv: {},
      mcpConfig: staged,
    });
    expect(autopilotInv.args).toContain('--allow-all');
    expect(autopilotInv.args).toContain('--autopilot');
    expect(autopilotInv.args).not.toContain('--allow-tool');
    expect(autopilotInv.args).not.toContain('--allow-all-tools');

    await staged.cleanup();
  });

  it('allows agentmesh-memory & agentmesh-skills in Claude Plan Mode with -- option terminator', async () => {
    const stateRoot = await makeTempDir();
    const worktree = await makeTempDir();
    const staged = await stageMcpConfigForTurn({
      computerUse: true,
      harness: 'claude',
      sessionId: 'sess-plan-claude',
      turnId: 'turn-1',
      stateRoot,
      worktreePath: worktree,
      platform: 'linux',
      memoryServer: { command: 'node', args: ['--memory-mcp-server'] },
      skillCatalog: [
        {
          id: 'skill-1',
          name: 'Memory Manager',
          slashCommand: '/memory',
          description: 'Manage memories',
        },
      ],
    });

    for (const mode of ['grill_me', 'interactive'] as const) {
      const inv = await new ClaudeHarnessAdapter().buildInvocation({
        request: makeBaseRequest(worktree, { harness: 'claude', mode }),
        prompt: 'Plan the change',
        stagedAttachments: [],
        stateRoot,
        baseEnv: {},
        mcpConfig: staged,
      });
      expect(inv.args).toContain('--permission-mode');
      expect(inv.args).toContain('plan');
      expect(inv.args).not.toContain('--dangerously-skip-permissions');
      const allowedIdx = inv.args.indexOf('--allowedTools');
      expect(allowedIdx).toBeGreaterThan(-1);
      // Web research tools are always pre-approved in headless Plan Mode, followed
      // by wildcard patterns for the staged plan-safe MCP servers only.
      expect(inv.args.slice(allowedIdx + 1, allowedIdx + 5)).toEqual([
        'WebFetch',
        'WebSearch',
        'mcp__agentmesh-memory__*',
        'mcp__agentmesh-skills__*',
      ]);
      expect(inv.args).not.toContain('mcp__playwright__*');
      expect(inv.args).not.toContain('mcp__agentmesh-desktop__*');
      expect(inv.args.slice(-2)).toEqual(['--', 'Plan the change']);
    }

    const noMcpPlanInv = await new ClaudeHarnessAdapter().buildInvocation({
      request: makeBaseRequest(worktree, { harness: 'claude', mode: 'grill_me', computerUse: false }),
      prompt: 'Plan without MCP',
      stagedAttachments: [],
      stateRoot,
      baseEnv: {},
    });
    // Even with no MCP servers staged, Plan Mode always allows web tools and
    // terminates options with `--` before the positional prompt.
    const noMcpAllowedIdx = noMcpPlanInv.args.indexOf('--allowedTools');
    expect(noMcpAllowedIdx).toBeGreaterThan(-1);
    expect(noMcpPlanInv.args.slice(noMcpAllowedIdx + 1, noMcpAllowedIdx + 3)).toEqual([
      'WebFetch',
      'WebSearch',
    ]);
    expect(noMcpPlanInv.args.slice(-2)).toEqual(['--', 'Plan without MCP']);

    const autopilotInv = await new ClaudeHarnessAdapter().buildInvocation({
      request: makeBaseRequest(worktree, { harness: 'claude', mode: 'autopilot' }),
      prompt: 'Implement',
      stagedAttachments: [],
      stateRoot,
      baseEnv: {},
      mcpConfig: staged,
    });
    expect(autopilotInv.args).toContain('--dangerously-skip-permissions');
    expect(autopilotInv.args).not.toContain('--allowedTools');

    await staged.cleanup();
  });
});
