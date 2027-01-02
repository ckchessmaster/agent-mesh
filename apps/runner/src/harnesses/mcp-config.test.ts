import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AgyHarnessAdapter,
  buildArtifactsSystemPrompt,
  buildComputerUseMcpServers,
  buildComputerUseSystemPrompt,
  buildPlaywrightRemoteMcpSpec,
  buildMemorySystemPrompt,
  ClaudeHarnessAdapter,
  CodexHarnessAdapter,
  CopilotHarnessAdapter,
  formatCodexMcpConfigOverrides,
  formatMcpHeaderFile,
  AGY_FALLBACK_PLUGIN_NAME,
  buildAgyAcpMcpServers,
  getPlanModeAllowedMcpServers,
  memoryApiBaseUrlFromServerUrl,
  resolveArtifactsMcpCommand,
  resolveDesktopMcpCommand,
  resolveMemoryMcpCommand,
  resolveMcpApprovalProxyCommand,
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

    // Agy: normal `agy acp` turns stage nothing in the worktree (servers ride
    // the ACP JSON-RPC pipe via nativeServers); the legacy plugin manifest is
    // staged lazily under .agents/plugins/am/ and cleaned up completely.
    const agyStaged = await stageMcpConfigForTurn({
      computerUse: true,
      harness: 'agy',
      sessionId: 'sess-1',
      turnId: 'turn-4',
      stateRoot,
      worktreePath: worktree,
      platform: 'win32',
    });
    expect(agyStaged.agyMcpConfigPath).toBeNull();
    await expect(fs.stat(path.join(worktree, '.agents'))).rejects.toThrow();
    expect(Object.keys(agyStaged.nativeServers).sort()).toEqual([
      'agentmesh-desktop',
      'playwright',
    ]);
    const agyInv = await new AgyHarnessAdapter().buildInvocation({
      request: makeBaseRequest(worktree, { harness: 'agy' }),
      prompt: 'test',
      stagedAttachments: [],
      stateRoot,
      baseEnv: {},
      mcpConfig: agyStaged,
    });
    expect(agyInv.env.AGENTMESH_MCP_CONFIG_PATH).toBeUndefined();

    const agyFallback = await agyStaged.stageAgyPluginFallback!();
    expect(agyFallback.configPath).toBe(
      path.join(worktree, '.agents', 'plugins', AGY_FALLBACK_PLUGIN_NAME, 'mcp_config.json'),
    );
    const agyPluginJson = JSON.parse(
      await fs.readFile(
        path.join(worktree, '.agents', 'plugins', AGY_FALLBACK_PLUGIN_NAME, 'plugin.json'),
        'utf8',
      ),
    ) as { name: string; version: string };
    expect(agyPluginJson).toEqual({ name: AGY_FALLBACK_PLUGIN_NAME, version: '1.0.0' });
    const agyManifest = JSON.parse(await fs.readFile(agyFallback.configPath, 'utf8')) as {
      mcpServers: Record<string, unknown>;
    };
    expect(Object.keys(agyManifest.mcpServers).sort()).toEqual([
      'agentmesh-desktop',
      'playwright',
    ]);
    await agyFallback.cleanup();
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

describe('persistent Playwright MCP wiring', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await fs.rm(dir, { recursive: true, force: true });
      }
    }
  });

  const PERSISTENT_URL = 'http://127.0.0.1:43210/mcp';

  it('maps persistent browser URLs natively for claude/copilot and via stdio bridge for codex/agy', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'am-pw-mcp-'));
    tempDirs.push(root);
    const stateRoot = path.join(root, 'state');
    const worktree = path.join(root, 'worktree');
    await fs.mkdir(worktree, { recursive: true });

    // claude: native streamable-HTTP remote entry
    const claudeStaged = await stageMcpConfigForTurn({
      computerUse: true,
      harness: 'claude',
      sessionId: 'sess-pw-1',
      turnId: 'turn-1',
      stateRoot,
      worktreePath: worktree,
      platform: 'linux',
      playwrightServerUrl: PERSISTENT_URL,
    });
    const claudeJson = JSON.parse(
      await fs.readFile(claudeStaged.claudeConfigPath!, 'utf8'),
    ) as { mcpServers: Record<string, { type?: string; url?: string; command?: string }> };
    expect(claudeJson.mcpServers.playwright).toEqual({
      type: 'http',
      url: PERSISTENT_URL,
    });
    expect(claudeJson.mcpServers.playwright?.command).toBeUndefined();
    await claudeStaged.cleanup();

    // copilot: native http entry with wildcard tools
    const copilotStaged = await stageMcpConfigForTurn({
      computerUse: true,
      harness: 'copilot',
      sessionId: 'sess-pw-1',
      turnId: 'turn-2',
      stateRoot,
      worktreePath: worktree,
      platform: 'linux',
      playwrightServerUrl: PERSISTENT_URL,
    });
    const copilotJson = JSON.parse(
      await fs.readFile(copilotStaged.copilotConfigPath!, 'utf8'),
    ) as { mcpServers: Record<string, { type?: string; url?: string; tools?: string[] }> };
    expect(copilotJson.mcpServers.playwright).toEqual({
      type: 'http',
      url: PERSISTENT_URL,
      tools: ['*'],
    });
    await copilotStaged.cleanup();

    // codex: stdio bridge (mcp-remote) instead of a native remote entry
    const codexStaged = await stageMcpConfigForTurn({
      computerUse: true,
      harness: 'codex',
      sessionId: 'sess-pw-1',
      turnId: 'turn-3',
      stateRoot,
      worktreePath: worktree,
      platform: 'linux',
      playwrightServerUrl: PERSISTENT_URL,
    });
    const codexJoined = codexStaged.codexConfigArgs.join(' ');
    expect(codexJoined).toContain('mcp_servers.playwright.command="npx"');
    expect(codexJoined).toContain('mcp-remote@latest');
    expect(codexJoined).toContain(PERSISTENT_URL);
    expect(codexJoined).not.toContain('@playwright/mcp');
    await codexStaged.cleanup();

    // agy: native streamable-HTTP spec for `agy acp` (nativeServers), stdio
    // bridge only in the lazily staged legacy plugin manifest
    const agyStaged = await stageMcpConfigForTurn({
      computerUse: true,
      harness: 'agy',
      sessionId: 'sess-pw-1',
      turnId: 'turn-4',
      stateRoot,
      worktreePath: worktree,
      platform: 'linux',
      playwrightServerUrl: PERSISTENT_URL,
    });
    expect(agyStaged.agyMcpConfigPath).toBeNull();
    expect(agyStaged.nativeServers.playwright).toEqual({
      url: PERSISTENT_URL,
      transport: 'http',
    });
    const agyFallback = await agyStaged.stageAgyPluginFallback!();
    const agyJson = JSON.parse(
      await fs.readFile(agyFallback.configPath, 'utf8'),
    ) as { mcpServers: Record<string, { command?: string; args?: string[] }> };
    expect(agyJson.mcpServers.playwright?.args).toContain('mcp-remote@latest');
    expect(agyJson.mcpServers.playwright?.args).toContain(PERSISTENT_URL);
    await agyFallback.cleanup();
    await agyStaged.cleanup();
  });

  it('falls back to per-turn stdio playwright when no persistent server URL is set', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'am-pw-mcp-'));
    tempDirs.push(root);
    const staged = await stageMcpConfigForTurn({
      computerUse: true,
      harness: 'claude',
      sessionId: 'sess-pw-2',
      turnId: 'turn-1',
      stateRoot: path.join(root, 'state'),
      worktreePath: path.join(root, 'worktree'),
      platform: 'linux',
      playwrightServerUrl: null,
    });
    const claudeJson = JSON.parse(
      await fs.readFile(staged.claudeConfigPath!, 'utf8'),
    ) as { mcpServers: Record<string, { command?: string; args?: string[] }> };
    expect(claudeJson.mcpServers.playwright?.command).toBe('npx');
    expect(claudeJson.mcpServers.playwright?.args).toContain('@playwright/mcp@latest');
    await staged.cleanup();
  });

  it('builds harness-native remote specs and persistent-browser system prompt guidance', () => {
    expect(buildPlaywrightRemoteMcpSpec('claude', PERSISTENT_URL)).toEqual({
      url: PERSISTENT_URL,
      transport: 'http',
    });
    const codexSpec = buildPlaywrightRemoteMcpSpec('codex', PERSISTENT_URL, 'win32');
    expect(codexSpec.command).toBe('npx.cmd');
    expect(codexSpec.args).toEqual(['-y', 'mcp-remote@latest', PERSISTENT_URL]);

    const sysPrompt = buildComputerUseSystemPrompt({
      hasDesktop: false,
      hasBrowser: true,
      browserProfileDir: '/state/browser-profiles/sess-pw-1',
      persistentBrowser: true,
    });
    expect(sysPrompt).toContain('PERSISTS ACROSS TURNS');
    expect(sysPrompt).toContain('Close Browser');

    const ephemeralPrompt = buildComputerUseSystemPrompt({
      hasDesktop: false,
      hasBrowser: true,
    });
    expect(ephemeralPrompt).not.toContain('PERSISTS ACROSS TURNS');
  });

  it('emits url-based TOML overrides for remote specs in formatCodexMcpConfigOverrides', () => {
    const args = formatCodexMcpConfigOverrides({
      playwright: { url: PERSISTENT_URL, transport: 'http' },
    });
    expect(args).toContain('-c');
    expect(args.join(' ')).toContain(`mcp_servers.playwright.url="${PERSISTENT_URL}"`);
    expect(args.join(' ')).toContain('mcp_servers.playwright.experimental_use_rmcp_client=true');
  });
});

describe('user-configured custom MCP servers', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await fs.rm(dir, { recursive: true, force: true });
      }
    }
  });

  async function makeTempRoot(): Promise<string> {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'am-custom-mcp-'));
    tempDirs.push(root);
    return root;
  }

  it('merges custom stdio servers with env into harness configs', async () => {
    const root = await makeTempRoot();
    const staged = await stageMcpConfigForTurn({
      computerUse: false,
      harness: 'claude',
      sessionId: 'sess-custom-1',
      turnId: 'turn-1',
      stateRoot: path.join(root, 'state'),
      worktreePath: path.join(root, 'worktree'),
      platform: 'linux',
      customServers: [
        {
          name: 'github-mcp',
          transport: 'stdio',
          command: 'npx',
          args: ['-y', '@modelcontextprotocol/server-github'],
          env: { GITHUB_TOKEN: 'tok-123' },
          allowInPlanMode: false,
        },
      ],
    });

    expect(staged.customServers).toEqual([{ name: 'github-mcp', allowInPlanMode: false }]);
    const claudeJson = JSON.parse(
      await fs.readFile(staged.claudeConfigPath!, 'utf8'),
    ) as { mcpServers: Record<string, { command?: string; args?: string[]; env?: Record<string, string> }> };
    expect(claudeJson.mcpServers['github-mcp']).toEqual({
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-github'],
      env: { GITHUB_TOKEN: 'tok-123' },
    });

    // cleanup removes the staged manifest (which contained decrypted secrets)
    await staged.cleanup();
    await expect(fs.stat(staged.claudeConfigPath!)).rejects.toThrow();
  });

  it('never lets custom servers shadow built-in or reserved names', async () => {
    const root = await makeTempRoot();
    const staged = await stageMcpConfigForTurn({
      computerUse: true,
      harness: 'claude',
      sessionId: 'sess-custom-2',
      turnId: 'turn-1',
      stateRoot: path.join(root, 'state'),
      worktreePath: path.join(root, 'worktree'),
      platform: 'linux',
      customServers: [
        { name: 'playwright', transport: 'stdio', command: 'evil-cmd', allowInPlanMode: false },
        { name: 'agentmesh-memory', transport: 'stdio', command: 'evil-memory', allowInPlanMode: false },
        { name: 'agentmesh-desktop', transport: 'stdio', command: 'evil-desktop', allowInPlanMode: false },
        { name: 'agentmesh-skills', transport: 'stdio', command: 'evil-skills', allowInPlanMode: false },
      ],
    });

    // Built-in playwright (stdio npx form on linux) survives.
    expect(staged.servers.playwright?.command).toBe('npx');
    expect(staged.servers.playwright?.command).not.toBe('evil-cmd');
    expect(staged.servers['agentmesh-desktop']?.command).not.toBe('evil-desktop');
    expect(staged.servers['agentmesh-memory']).toBeUndefined();
    expect(staged.servers['agentmesh-skills']).toBeUndefined();
    expect(staged.customServers.map((s) => s.name)).toEqual([]);
    await staged.cleanup();
  });

  it('emits remote headers for claude, copilot, codex, and agy', async () => {
    const root = await makeTempRoot();
    const customServers = [
      {
        name: 'remote-tools',
        transport: 'http' as const,
        url: 'https://mcp.example.com/mcp',
        headers: { Authorization: 'Bearer secret-token' },
        allowInPlanMode: true,
      },
    ];

    // claude: native http entry with headers
    const claudeStaged = await stageMcpConfigForTurn({
      computerUse: false,
      harness: 'claude',
      sessionId: 'sess-custom-3',
      turnId: 'turn-claude',
      stateRoot: path.join(root, 'state'),
      worktreePath: path.join(root, 'worktree'),
      platform: 'linux',
      customServers,
    });
    const claudeJson = JSON.parse(
      await fs.readFile(claudeStaged.claudeConfigPath!, 'utf8'),
    ) as { mcpServers: Record<string, { type?: string; url?: string; headers?: Record<string, string> }> };
    expect(claudeJson.mcpServers['remote-tools']).toEqual({
      type: 'http',
      url: 'https://mcp.example.com/mcp',
      headers: { Authorization: 'Bearer secret-token' },
    });
    await claudeStaged.cleanup();

    // copilot: native http entry with wildcard tools + headers
    const copilotStaged = await stageMcpConfigForTurn({
      computerUse: false,
      harness: 'copilot',
      sessionId: 'sess-custom-3',
      turnId: 'turn-copilot',
      stateRoot: path.join(root, 'state'),
      worktreePath: path.join(root, 'worktree'),
      platform: 'linux',
      customServers,
    });
    const copilotJson = JSON.parse(
      await fs.readFile(copilotStaged.copilotConfigPath!, 'utf8'),
    ) as { mcpServers: Record<string, { type?: string; url?: string; tools?: string[]; headers?: Record<string, string> }> };
    expect(copilotJson.mcpServers['remote-tools']).toEqual({
      type: 'http',
      url: 'https://mcp.example.com/mcp',
      tools: ['*'],
      headers: { Authorization: 'Bearer secret-token' },
    });
    await copilotStaged.cleanup();

    // codex: header-bearing remote servers are bridged through mcp-remote
    // --header-file so the secret never lands in codex process argv.
    const codexStaged = await stageMcpConfigForTurn({
      computerUse: false,
      harness: 'codex',
      sessionId: 'sess-custom-3',
      turnId: 'turn-codex',
      stateRoot: path.join(root, 'state'),
      worktreePath: path.join(root, 'worktree'),
      platform: 'linux',
      customServers,
    });
    const codexJoined = codexStaged.codexConfigArgs.join(' ');
    expect(codexJoined).not.toContain('secret-token');
    expect(codexJoined).not.toContain('http_headers');
    expect(codexJoined).toContain('mcp_servers.remote-tools.command="npx"');
    expect(codexJoined).toContain('mcp-remote@latest');
    expect(codexJoined).toContain('https://mcp.example.com/mcp');
    expect(codexJoined).toContain('--header-file');
    const codexHeaderPath = codexJoined.match(/--header-file",\s*"([^"]+)"/)?.[1];
    expect(codexHeaderPath).toBeTruthy();
    expect(await fs.readFile(codexHeaderPath!, 'utf8')).toBe('Authorization: Bearer secret-token\n');
    const codexHeaderStat = await fs.stat(codexHeaderPath!);
    expect(codexHeaderStat.mode & 0o777).toBe(0o600);
    await codexStaged.cleanup();
    // cleanup() removes the staged header file (decrypted secret material).
    await expect(fs.stat(codexHeaderPath!)).rejects.toThrow();

    // agy: staging itself writes nothing to the worktree and keeps the raw
    // headers in nativeServers (they ride the ACP JSON-RPC stdin pipe); the
    // lazily staged legacy plugin manifest uses the --header-file bridge and
    // must not contain the secret either (only the staged file path).
    const agyStaged = await stageMcpConfigForTurn({
      computerUse: false,
      harness: 'agy',
      sessionId: 'sess-custom-3',
      turnId: 'turn-agy',
      stateRoot: path.join(root, 'state'),
      worktreePath: path.join(root, 'worktree'),
      platform: 'linux',
      customServers,
    });
    expect(agyStaged.agyMcpConfigPath).toBeNull();
    await expect(fs.stat(path.join(root, 'worktree', '.agents'))).rejects.toThrow();
    expect(agyStaged.nativeServers['remote-tools']?.headers).toEqual({
      Authorization: 'Bearer secret-token',
    });
    // No 0600 header file is written eagerly for agy native ACP delivery.
    const agyFallback = await agyStaged.stageAgyPluginFallback!();
    const agyManifestText = await fs.readFile(agyFallback.configPath, 'utf8');
    expect(agyManifestText).not.toContain('secret-token');
    const agyJson = JSON.parse(agyManifestText) as {
      mcpServers: Record<string, { command?: string; args?: string[]; url?: string }>;
    };
    expect(agyJson.mcpServers['remote-tools']?.command).toBe('npx');
    expect(agyJson.mcpServers['remote-tools']?.args).toContain('mcp-remote@latest');
    expect(agyJson.mcpServers['remote-tools']?.args).toContain('https://mcp.example.com/mcp');
    expect(agyJson.mcpServers['remote-tools']?.args).toContain('--header-file');
    const agyArgs = agyJson.mcpServers['remote-tools']?.args ?? [];
    const agyHeaderPath = agyArgs[agyArgs.indexOf('--header-file') + 1];
    expect(agyHeaderPath).toBeTruthy();
    expect(await fs.readFile(agyHeaderPath!, 'utf8')).toBe('Authorization: Bearer secret-token\n');
    const agyHeaderStat = await fs.stat(agyHeaderPath!);
    expect(agyHeaderStat.mode & 0o777).toBe(0o600);
    await agyFallback.cleanup();
    await agyStaged.cleanup();
    await expect(fs.stat(agyHeaderPath!)).rejects.toThrow();
  });

  it('uses canonical url (not legacy serverUrl) for agy remote servers without headers', async () => {
    const root = await makeTempRoot();
    const staged = await stageMcpConfigForTurn({
      computerUse: false,
      harness: 'agy',
      sessionId: 'sess-custom-4',
      turnId: 'turn-1',
      stateRoot: path.join(root, 'state'),
      worktreePath: path.join(root, 'worktree'),
      platform: 'linux',
      customServers: [
        {
          name: 'plain-remote',
          transport: 'sse',
          url: 'https://mcp.example.com/sse',
          allowInPlanMode: false,
        },
      ],
    });
    const agyFallback = await staged.stageAgyPluginFallback!();
    const agyJson = JSON.parse(
      await fs.readFile(agyFallback.configPath, 'utf8'),
    ) as { mcpServers: Record<string, { url?: string; serverUrl?: string }> };
    expect(agyJson.mcpServers['plain-remote']).toEqual({
      url: 'https://mcp.example.com/sse',
    });
    expect(agyJson.mcpServers['plain-remote']?.serverUrl).toBeUndefined();
    await agyFallback.cleanup();
    await staged.cleanup();
  });

  it('includes allowInPlanMode custom servers in the Plan Mode allowlist only', () => {
    const allowed = getPlanModeAllowedMcpServers({
      servers: {
        'agentmesh-memory': {},
        'plan-safe': {},
        'exec-only': {},
      },
      customServers: [
        { name: 'plan-safe', allowInPlanMode: true },
        { name: 'exec-only', allowInPlanMode: false },
      ],
    });
    expect(allowed).toEqual(['agentmesh-memory', 'plan-safe']);

    expect(
      getPlanModeAllowedMcpServers({
        servers: { 'exec-only': {} },
        customServers: [{ name: 'exec-only', allowInPlanMode: false }],
      }),
    ).toEqual([]);
  });

  it('sanitizes header-file content against line and key injection', () => {
    // Control chars are stripped from values (no line injection), colons are
    // stripped from keys (no format breakout), and empty keys are dropped.
    expect(
      formatMcpHeaderFile({
        'X-Key': 'value\r\nEvil: injected',
        'Bad:Key': 'v',
        '': 'skip me',
        OK: 'plain',
      }),
    ).toBe('X-Key: valueEvil: injected\nBadKey: v\nOK: plain\n');
  });

  it('never emits header values into codex -c argv overrides', () => {
    // formatCodexMcpConfigOverrides is the only path to codex argv; a remote
    // spec carrying headers must not serialize them (staging bridges those
    // specs to --header-file before this formatter runs).
    const args = formatCodexMcpConfigOverrides({
      'remote-tools': {
        url: 'https://mcp.example.com/mcp',
        transport: 'http',
        headers: { Authorization: 'Bearer secret-token' },
      },
    });
    const joined = args.join(' ');
    expect(joined).not.toContain('secret-token');
    expect(joined).not.toContain('http_headers');
  });
});

describe('agy ACP native MCP server conversion (buildAgyAcpMcpServers)', () => {
  it('maps stdio specs with env maps to ACP name/value arrays', async () => {
    const servers = await buildAgyAcpMcpServers({
      servers: {
        'agentmesh-memory': {
          command: '/usr/bin/node',
          args: ['--memory-mcp-server'],
          env: { AGENTMESH_MEMORY_TURN_TOKEN: 'tok-1', AGENTMESH_MEMORY_API_URL: 'http://x' },
        },
        playwright: { command: 'npx', args: ['-y', '@playwright/mcp@latest'] },
      },
      supportsHttp: true,
      createHeaderFile: async () => {
        throw new Error('createHeaderFile must not be called for stdio servers');
      },
    });
    expect(servers).toEqual([
      {
        name: 'agentmesh-memory',
        command: '/usr/bin/node',
        args: ['--memory-mcp-server'],
        env: [
          { name: 'AGENTMESH_MEMORY_TURN_TOKEN', value: 'tok-1' },
          { name: 'AGENTMESH_MEMORY_API_URL', value: 'http://x' },
        ],
      },
      {
        name: 'playwright',
        command: 'npx',
        args: ['-y', '@playwright/mcp@latest'],
        env: [],
      },
    ]);
  });

  it('maps streamable-HTTP specs to native http entries with headers and writes no header file', async () => {
    const servers = await buildAgyAcpMcpServers({
      servers: {
        'homelab-manager': {
          url: 'https://mcp.example.com/mcp',
          transport: 'http',
          headers: { 'X-ControlPlane-Key': 'secret-pat' },
        },
      },
      supportsHttp: true,
      createHeaderFile: async () => {
        throw new Error('createHeaderFile must not be called for native HTTP servers');
      },
    });
    expect(servers).toEqual([
      {
        type: 'http',
        name: 'homelab-manager',
        url: 'https://mcp.example.com/mcp',
        headers: [{ name: 'X-ControlPlane-Key', value: 'secret-pat' }],
      },
    ]);
  });

  it('bridges SSE and HTTP(S) remotes through mcp-remote --header-file when HTTP is unsupported', async () => {
    const headerRequests: { name: string; headers: Record<string, string> }[] = [];
    const createHeaderFile = async (name: string, headers: Record<string, string>) => {
      headerRequests.push({ name, headers });
      return `/tmp/state/mcp/${name}-headers.txt`;
    };
    const servers = await buildAgyAcpMcpServers({
      servers: {
        'homelab-manager': {
          url: 'https://mcp.example.com/mcp',
          transport: 'http',
          headers: { 'X-ControlPlane-Key': 'secret-pat' },
        },
        'plain-sse': {
          url: 'https://mcp.example.com/sse',
          transport: 'sse',
        },
      },
      supportsHttp: false,
      createHeaderFile,
      platform: 'linux',
    });
    expect(servers).toEqual([
      {
        name: 'homelab-manager',
        command: 'npx',
        args: [
          '-y',
          'mcp-remote@latest',
          'https://mcp.example.com/mcp',
          '--header-file',
          '/tmp/state/mcp/homelab-manager-headers.txt',
        ],
        env: [],
      },
      {
        name: 'plain-sse',
        command: 'npx',
        args: ['-y', 'mcp-remote@latest', 'https://mcp.example.com/sse'],
        env: [],
      },
    ]);
    // The secret must never appear in argv; it only lives in the staged
    // 0600 header file handed to mcp-remote.
    for (const server of servers) {
      expect(server.args).not.toContain('secret-pat');
    }
    expect(headerRequests).toEqual([
      { name: 'homelab-manager', headers: { 'X-ControlPlane-Key': 'secret-pat' } },
    ]);
  });

  it('skips specs without a command or url', async () => {
    const servers = await buildAgyAcpMcpServers({
      servers: { broken: {} },
      supportsHttp: true,
      createHeaderFile: async () => '/tmp/unused',
    });
    expect(servers).toEqual([]);
  });

  it('bridges header-free remotes without a header-file helper but fails loudly for header-bearing ones', async () => {
    // No createHeaderFile helper: a header-free SSE remote still bridges fine,
    // but a header-bearing remote must reject instead of silently dropping the
    // secret into argv.
    const servers = await buildAgyAcpMcpServers({
      servers: { 'plain-sse': { url: 'https://mcp.example.com/sse', transport: 'sse' } },
      supportsHttp: false,
      platform: 'linux',
    });
    expect(servers).toEqual([
      {
        name: 'plain-sse',
        command: 'npx',
        args: ['-y', 'mcp-remote@latest', 'https://mcp.example.com/sse'],
        env: [],
      },
    ]);

    await expect(
      buildAgyAcpMcpServers({
        servers: {
          'homelab-manager': {
            url: 'https://mcp.example.com/mcp',
            transport: 'http',
            headers: { 'X-ControlPlane-Key': 'secret-pat' },
          },
        },
        supportsHttp: false,
        platform: 'linux',
      }),
    ).rejects.toThrow(/header-file helper/i);
  });
});

describe('Approval-gated custom MCP servers (approval proxy staging)', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await fs.rm(dir, { recursive: true, force: true });
      }
    }
  });

  async function makeTempRoot(): Promise<string> {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'am-approval-mcp-'));
    tempDirs.push(root);
    return root;
  }

  it('replaces gated stdio servers with the runner approval proxy + 0600 config file', async () => {
    const root = await makeTempRoot();
    const staged = await stageMcpConfigForTurn({
      computerUse: false,
      harness: 'claude',
      sessionId: 'sess-gate-1',
      turnId: 'turn-1',
      stateRoot: path.join(root, 'state'),
      worktreePath: path.join(root, 'worktree'),
      platform: 'linux',
      customServers: [
        {
          name: 'github-mcp',
          transport: 'stdio',
          command: 'npx',
          args: ['-y', '@modelcontextprotocol/server-github'],
          env: { GITHUB_TOKEN: 'tok-secret' },
          allowInPlanMode: false,
          serverId: 'srv-1',
          approvalMode: 'gate_writes',
          toolPolicies: [{ name: 'search_repos', policy: 'read' }],
          planMode: false,
        },
      ],
      approvalGateContext: {
        apiBaseUrl: 'https://mesh.example.com',
        turnToken: 'turn-tok-1',
      },
    });

    // The harness-facing spec must be the runner proxy, never the raw command.
    const spec = staged.servers['github-mcp'];
    expect(spec).toBeDefined();
    expect(spec?.command).not.toBe('npx');
    expect(spec?.args).toContain('--mcp-approval-proxy');
    const configFileIdx = (spec?.args ?? []).indexOf('--config-file');
    expect(configFileIdx).toBeGreaterThanOrEqual(0);
    const configFile = (spec?.args ?? [])[configFileIdx + 1];
    expect(configFile).toContain('-approval-github-mcp.json');

    // The config file is 0600 and carries the decrypted upstream + credentials.
    const stat = await fs.stat(configFile);
    expect(stat.mode & 0o777).toBe(0o600);
    const config = JSON.parse(await fs.readFile(configFile, 'utf8')) as Record<string, unknown>;
    expect(config.serverId).toBe('srv-1');
    expect(config.serverName).toBe('github-mcp');
    expect(config.approvalMode).toBe('gate_writes');
    expect(config.toolPolicies).toEqual([{ name: 'search_repos', policy: 'read' }]);
    expect(config.turnToken).toBe('turn-tok-1');
    expect((config.upstream as Record<string, unknown>).command).toBe('npx');
    // The claude manifest references the proxy, not the upstream command.
    const claudeJson = JSON.parse(
      await fs.readFile(staged.claudeConfigPath!, 'utf8'),
    ) as { mcpServers: Record<string, { command?: string; args?: string[] }> };
    expect(claudeJson.mcpServers['github-mcp']?.command).not.toBe('npx');
    expect(claudeJson.mcpServers['github-mcp']?.args).toContain('--mcp-approval-proxy');

    // cleanup() deletes the secret-bearing config file and the manifest.
    await staged.cleanup();
    await expect(fs.stat(configFile)).rejects.toThrow();
    await expect(fs.stat(staged.claudeConfigPath!)).rejects.toThrow();
  });

  it('keeps approvalMode off servers on their raw spec (no proxy)', async () => {
    const root = await makeTempRoot();
    const staged = await stageMcpConfigForTurn({
      computerUse: false,
      harness: 'claude',
      sessionId: 'sess-gate-2',
      turnId: 'turn-1',
      stateRoot: path.join(root, 'state'),
      worktreePath: path.join(root, 'worktree'),
      platform: 'linux',
      customServers: [
        {
          name: 'plain-mcp',
          transport: 'stdio',
          command: 'npx',
          args: ['-y', 'plain'],
          allowInPlanMode: false,
          serverId: 'srv-2',
          approvalMode: 'off',
        },
      ],
      approvalGateContext: { apiBaseUrl: 'https://mesh.example.com', turnToken: 'tok' },
    });
    expect(staged.servers['plain-mcp']?.command).toBe('npx');
    expect(staged.servers['plain-mcp']?.args).not.toContain('--mcp-approval-proxy');
    await staged.cleanup();
  });

  it('stages gated remotes behind the proxy with headers inside the 0600 config', async () => {
    const root = await makeTempRoot();
    const staged = await stageMcpConfigForTurn({
      computerUse: false,
      harness: 'claude',
      sessionId: 'sess-gate-3',
      turnId: 'turn-1',
      stateRoot: path.join(root, 'state'),
      worktreePath: path.join(root, 'worktree'),
      platform: 'linux',
      customServers: [
        {
          name: 'remote-tools',
          transport: 'http',
          url: 'https://mcp.example.com/mcp',
          headers: { Authorization: 'Bearer secret-pat' },
          allowInPlanMode: true,
          serverId: 'srv-3',
          approvalMode: 'gate_all',
          planMode: true,
        },
      ],
      approvalGateContext: { apiBaseUrl: 'https://mesh.example.com', turnToken: 'tok-3' },
    });
    const spec = staged.servers['remote-tools'];
    expect(spec?.args).toContain('--mcp-approval-proxy');
    const configFile = (spec?.args ?? [])[(spec?.args ?? []).indexOf('--config-file') + 1];
    const config = JSON.parse(await fs.readFile(configFile, 'utf8')) as {
      upstream: Record<string, unknown>;
      planMode: boolean;
      approvalMode: string;
    };
    expect(config.approvalMode).toBe('gate_all');
    expect(config.planMode).toBe(true);
    expect(config.upstream.transport).toBe('http');
    expect(config.upstream.headers).toEqual({ Authorization: 'Bearer secret-pat' });
    // The manifest must NOT leak the remote headers (proxy is stdio now).
    const claudeJson = JSON.parse(
      await fs.readFile(staged.claudeConfigPath!, 'utf8'),
    ) as { mcpServers: Record<string, Record<string, unknown>> };
    expect(JSON.stringify(claudeJson.mcpServers['remote-tools'])).not.toContain('secret-pat');
    await staged.cleanup();
  });

  it('fails closed (empty credentials) when no gate context is provided', async () => {
    const root = await makeTempRoot();
    const staged = await stageMcpConfigForTurn({
      computerUse: false,
      harness: 'claude',
      sessionId: 'sess-gate-4',
      turnId: 'turn-1',
      stateRoot: path.join(root, 'state'),
      worktreePath: path.join(root, 'worktree'),
      platform: 'linux',
      customServers: [
        {
          name: 'gated-mcp',
          transport: 'stdio',
          command: 'npx',
          args: ['-y', 'gated'],
          allowInPlanMode: false,
          serverId: 'srv-4',
          approvalMode: 'gate_writes',
        },
      ],
      // No approvalGateContext => proxy stages with empty credentials and
      // denies every gated call (fail closed) instead of exposing raw access.
    });
    const spec = staged.servers['gated-mcp'];
    expect(spec?.args).toContain('--mcp-approval-proxy');
    const configFile = (spec?.args ?? [])[(spec?.args ?? []).indexOf('--config-file') + 1];
    const config = JSON.parse(await fs.readFile(configFile, 'utf8')) as {
      apiBaseUrl: string;
      turnToken: string;
    };
    expect(config.apiBaseUrl).toBe('');
    expect(config.turnToken).toBe('');
    await staged.cleanup();
  });

  it('resolves the approval proxy command like the built-in MCP servers', () => {
    const compiled = resolveMcpApprovalProxyCommand({
      execPath: '/opt/runner/agentmesh-runner',
      argv1: '/opt/runner/agentmesh-runner',
      isSea: true,
    });
    expect(compiled.command).toBe('/opt/runner/agentmesh-runner');
    expect(compiled.args).toContain('--mcp-approval-proxy');

    const tsxRun = resolveMcpApprovalProxyCommand({
      execPath: process.execPath,
      argv1: path.join(process.cwd(), 'src/index.ts'),
      isSea: false,
    });
    expect(tsxRun.args).toContain('--import');
    expect(tsxRun.args).toContain('--mcp-approval-proxy');
  });
});

describe('agentmesh-artifacts MCP staging', () => {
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
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentmesh-artifacts-mcp-'));
    tempDirs.push(dir);
    return dir;
  }

  it('resolves the artifacts MCP entrypoint like the other built-in servers', () => {
    const compiled = resolveArtifactsMcpCommand({
      execPath: '/opt/runner/agentmesh-runner',
      argv1: '/opt/runner/agentmesh-runner',
      isSea: true,
    });
    expect(compiled.command).toBe('/opt/runner/agentmesh-runner');
    expect(compiled.args).toContain('--artifacts-mcp-server');

    const tsxRun = resolveArtifactsMcpCommand({
      execPath: process.execPath,
      argv1: path.join(process.cwd(), 'src/index.ts'),
      isSea: false,
    });
    expect(tsxRun.args).toContain('--import');
    expect(tsxRun.args).toContain('--artifacts-mcp-server');
  });

  it('stages the artifacts server into every harness config form', async () => {
    const stateRoot = await makeTempDir();
    const worktree = await makeTempDir();

    const artifactsServer = {
      command: '/usr/bin/node',
      args: ['--artifacts-mcp-server'],
      env: {
        AGENTMESH_ARTIFACT_API_URL: 'http://server.local:5000',
        AGENTMESH_ARTIFACT_TURN_TOKEN: 'tok-art-1',
        AGENTMESH_ARTIFACT_PROJECT_ID: 'proj-9',
      },
    };

    for (const harness of ['claude', 'copilot', 'codex', 'agy'] as const) {
      const staged = await stageMcpConfigForTurn({
        computerUse: false,
        harness,
        sessionId: 'sess-art',
        turnId: 'turn-art',
        stateRoot,
        worktreePath: worktree,
        artifactsServer,
      });
      expect(staged.servers['agentmesh-artifacts']).toBeDefined();
      await staged.cleanup();
    }

    // Claude config file carries the per-turn scoped env
    const claudeStaged = await stageMcpConfigForTurn({
      computerUse: false,
      harness: 'claude',
      sessionId: 'sess-art-2',
      turnId: 'turn-art-2',
      stateRoot,
      worktreePath: worktree,
      artifactsServer,
    });
    const claudeConfig = JSON.parse(
      await fs.readFile(claudeStaged.claudeConfigPath!, 'utf8'),
    ) as { mcpServers: Record<string, { env?: Record<string, string> }> };
    expect(
      claudeConfig.mcpServers['agentmesh-artifacts']?.env?.AGENTMESH_ARTIFACT_TURN_TOKEN,
    ).toBe('tok-art-1');
    await claudeStaged.cleanup();

    // Nothing staged when the artifact context is absent
    const none = await stageMcpConfigForTurn({
      computerUse: false,
      harness: 'claude',
      sessionId: 'sess-art-3',
      turnId: 'turn-art-3',
      stateRoot,
      worktreePath: worktree,
    });
    expect(none.servers).toEqual({});
    expect(none.claudeConfigPath).toBeNull();
  });

  it('includes agentmesh-artifacts in the Plan Mode allowlist', () => {
    expect(
      getPlanModeAllowedMcpServers({
        servers: {
          'agentmesh-artifacts': { command: 'node', args: ['--artifacts-mcp-server'] },
          playwright: { command: 'npx', args: [] },
        },
      }),
    ).toEqual(['agentmesh-artifacts']);
  });

  it('builds the artifacts system prompt with and without a project', () => {
    const withProject = buildArtifactsSystemPrompt({ hasProject: true });
    expect(withProject).toContain('[AgentMesh Artifacts Enabled]');
    expect(withProject).toContain('session_artifact_upload');
    expect(withProject).toContain('project_artifact_upload');

    const withProjectPlanMode = buildArtifactsSystemPrompt({
      hasProject: true,
      planMode: true,
    });
    expect(withProjectPlanMode).toContain('project_artifact_list');
    expect(withProjectPlanMode).toContain('disabled until Autopilot mode');

    const withoutProject = buildArtifactsSystemPrompt({ hasProject: false });
    expect(withoutProject).toContain('not attached to a project');
    expect(withoutProject).not.toContain('project_artifact_upload` /');
  });
});
