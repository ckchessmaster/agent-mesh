import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { HarnessType, TurnSkillCatalogEntry } from '@agentmesh/shared';
import { sanitizeProfileSegment } from './types.js';

export interface McpServerSpec {
  command: string;
  args: string[];
  env?: Record<string, string>;
}

export interface StagedMcpConfig {
  servers: Record<string, McpServerSpec>;
  browserProfileDir: string | null;
  skillsFilePath?: string | null;
  claudeConfigPath: string | null;
  copilotConfigPath: string | null;
  codexConfigArgs: string[];
  agyMcpConfigPath: string | null;
  cleanup: () => Promise<void>;
}

export const PLAN_MODE_ALLOWED_MCP_SERVERS = [
  'agentmesh-memory',
  'agentmesh-skills',
] as const;

/**
 * Returns the subset of staged MCP server names that are safe and expected
 * to run without interactive approval in read-only Plan Mode (`grill_me` / `interactive`).
 * Intentionally excludes computer-use servers (`playwright`, `agentmesh-desktop`).
 */
export function getPlanModeAllowedMcpServers(
  mcpConfig?: Pick<StagedMcpConfig, 'servers'> | null,
): string[] {
  if (!mcpConfig?.servers) {
    return [];
  }
  return PLAN_MODE_ALLOWED_MCP_SERVERS.filter((name) =>
    Object.prototype.hasOwnProperty.call(mcpConfig.servers, name),
  );
}

export interface ResolveDesktopMcpCommandOptions {
  allowVisionFallback?: boolean;
  execPath?: string;
  argv1?: string;
  isSea?: boolean;
}

function detectIsSea(): boolean {
  try {
    const sea = createRequire(import.meta.url)('node:sea') as { isSea?: () => boolean };
    return typeof sea?.isSea === 'function' && sea.isSea();
  } catch {
    return false;
  }
}

/**
 * Resolves the command + args to launch `agentmesh-desktop` MCP server in both
 * compiled standalone executables (Bun compile / Node SEA) and Node/tsx source runs.
 */
export function resolveDesktopMcpCommand(
  worktreePath: string,
  options: ResolveDesktopMcpCommandOptions = {},
): McpServerSpec {
  const execPath = options.execPath ?? process.execPath;
  const argv1 = options.argv1 ?? process.argv[1];
  const isSea = options.isSea ?? detectIsSea();
  const baseName = path.basename(execPath).toLowerCase();
  const isCompiledRunnerBinary =
    isSea ||
    baseName.startsWith('agentmesh-runner') ||
    Boolean(argv1 && (argv1.includes('$bunfs') || argv1.includes('~BUN')));

  const mcpFlags = [
    '--desktop-mcp-server',
    '--worktree',
    worktreePath,
    ...(options.allowVisionFallback === false ? ['--no-vision-fallback'] : []),
  ];

  if (isCompiledRunnerBinary || !argv1) {
    return {
      command: execPath,
      args: mcpFlags,
      env: {
        AGENTMESH_DESKTOP_WORKTREE: worktreePath,
      },
    };
  }

  const resolvedEntry = path.resolve(argv1);
  if (resolvedEntry.endsWith('.ts') || resolvedEntry.endsWith('.mts')) {
    return {
      command: execPath,
      args: ['--import', 'tsx', resolvedEntry, ...mcpFlags],
      env: {
        AGENTMESH_DESKTOP_WORKTREE: worktreePath,
      },
    };
  }

  return {
    command: execPath,
    args: [resolvedEntry, ...mcpFlags],
    env: {
      AGENTMESH_DESKTOP_WORKTREE: worktreePath,
    },
  };
}

export interface ResolveMemoryMcpCommandOptions {
  execPath?: string;
  argv1?: string;
  isSea?: boolean;
}

/**
 * Resolves the command + args to launch the built-in `agentmesh-memory` MCP
 * server in both compiled standalone executables and Node/tsx source runs.
 * Per-turn secrets (API URL + turn token) are injected via `env` by the caller.
 */
export function resolveMemoryMcpCommand(
  options: ResolveMemoryMcpCommandOptions = {},
): McpServerSpec {
  const execPath = options.execPath ?? process.execPath;
  const argv1 = options.argv1 ?? process.argv[1];
  const isSea = options.isSea ?? detectIsSea();
  const baseName = path.basename(execPath).toLowerCase();
  const isCompiledRunnerBinary =
    isSea ||
    baseName.startsWith('agentmesh-runner') ||
    Boolean(argv1 && (argv1.includes('$bunfs') || argv1.includes('~BUN')));

  const mcpFlags = ['--memory-mcp-server'];

  if (isCompiledRunnerBinary || !argv1) {
    return { command: execPath, args: mcpFlags };
  }

  const resolvedEntry = path.resolve(argv1);
  if (resolvedEntry.endsWith('.ts') || resolvedEntry.endsWith('.mts')) {
    return { command: execPath, args: ['--import', 'tsx', resolvedEntry, ...mcpFlags] };
  }

  return { command: execPath, args: [resolvedEntry, ...mcpFlags] };
}

/**
 * Resolves the command + args to launch the built-in `agentmesh-skills` MCP
 * server in both compiled standalone executables and Node/tsx source runs.
 */
export function resolveSkillsMcpCommand(
  options: ResolveMemoryMcpCommandOptions = {},
): McpServerSpec {
  const execPath = options.execPath ?? process.execPath;
  const argv1 = options.argv1 ?? process.argv[1];
  const isSea = options.isSea ?? detectIsSea();
  const baseName = path.basename(execPath).toLowerCase();
  const isCompiledRunnerBinary =
    isSea ||
    baseName.startsWith('agentmesh-runner') ||
    Boolean(argv1 && (argv1.includes('$bunfs') || argv1.includes('~BUN')));

  const mcpFlags = ['--skills-mcp-server'];

  if (isCompiledRunnerBinary || !argv1) {
    return { command: execPath, args: mcpFlags };
  }

  const resolvedEntry = path.resolve(argv1);
  if (resolvedEntry.endsWith('.ts') || resolvedEntry.endsWith('.mts')) {
    return { command: execPath, args: ['--import', 'tsx', resolvedEntry, ...mcpFlags] };
  }

  return { command: execPath, args: [resolvedEntry, ...mcpFlags] };
}

/**
 * Derives the memory API HTTP base URL from the runner's server WS URL
 * (`ws://` -> `http://`, `wss://` -> `https://`), stripping any `/ws/runner`
 * endpoint suffix, query string, or hash while preserving reverse-proxy
 * subpath prefixes.
 */
export function memoryApiBaseUrlFromServerUrl(serverUrl: string | undefined | null): string | null {
  const trimmed = serverUrl?.trim();
  if (!trimmed) return null;

  let normalized: string;
  if (/^wss:\/\//i.test(trimmed)) {
    normalized = `https://${trimmed.slice('wss://'.length)}`;
  } else if (/^ws:\/\//i.test(trimmed)) {
    normalized = `http://${trimmed.slice('ws://'.length)}`;
  } else if (/^https?:\/\//i.test(trimmed)) {
    normalized = trimmed;
  } else {
    return null;
  }

  try {
    const parsed = new URL(normalized);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    parsed.search = '';
    parsed.hash = '';
    parsed.pathname = parsed.pathname.replace(/\/ws\/runner\/?$/i, '') || '/';
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return null;
  }
}

export interface BuildComputerUseMcpServersOptions {
  computerUse: boolean;
  sessionId: string;
  stateRoot: string;
  worktreePath: string;
  platform?: NodeJS.Platform;
  playwrightHeadless?: boolean;
  playwrightMcpCommand?: string;
  allowVisionFallback?: boolean;
  desktopCommandSpec?: McpServerSpec;
}

/**
 * Builds the conditional MCP server map for a turn.
 * - Returns `{}` when `computerUse` is false.
 * - Registers `agentmesh-desktop` only on `win32`.
 * - Registers `playwright` with an isolated per-session persistent automation profile.
 */
export function buildComputerUseMcpServers(
  opts: BuildComputerUseMcpServersOptions,
): { servers: Record<string, McpServerSpec>; browserProfileDir: string | null } {
  if (!opts.computerUse) {
    return { servers: {}, browserProfileDir: null };
  }

  const platform = opts.platform ?? process.platform;
  const servers: Record<string, McpServerSpec> = {};

  if (platform === 'win32') {
    servers['agentmesh-desktop'] =
      opts.desktopCommandSpec ??
      resolveDesktopMcpCommand(opts.worktreePath, {
        allowVisionFallback: opts.allowVisionFallback,
      });
  }

  const profileSlug = sanitizeProfileSegment(opts.sessionId);
  const browserProfileDir = path.join(opts.stateRoot, 'browser-profiles', profileSlug);
  const pwCmdRaw = opts.playwrightMcpCommand?.trim();
  const pwArgs = [
    '--user-data-dir',
    browserProfileDir,
    ...(opts.playwrightHeadless ? ['--headless'] : []),
  ];

  if (pwCmdRaw) {
    const parts = pwCmdRaw.split(/\s+/).filter(Boolean);
    const [cmd, ...prefixArgs] = parts;
    servers.playwright = {
      command: cmd || 'npx',
      args: [...prefixArgs, ...pwArgs],
    };
  } else {
    servers.playwright = {
      command: platform === 'win32' ? 'npx.cmd' : 'npx',
      args: ['-y', '@playwright/mcp@latest', ...pwArgs],
    };
  }

  return { servers, browserProfileDir };
}

function escapeTomlString(value: string): string {
  return `"${value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t')}"`;
}

function isBareTomlKey(key: string): boolean {
  return /^[A-Za-z0-9_-]+$/.test(key);
}

function formatTomlKey(key: string): string {
  return isBareTomlKey(key) ? key : escapeTomlString(key);
}

/**
 * Formats MCP server specs into repeatable Codex CLI `-c key=value` TOML overrides.
 */
export function formatCodexMcpConfigOverrides(
  servers: Record<string, McpServerSpec>,
): string[] {
  const args: string[] = [];
  for (const [name, spec] of Object.entries(servers)) {
    const serverKey = formatTomlKey(name);
    args.push('-c', `mcp_servers.${serverKey}.command=${escapeTomlString(spec.command)}`);
    const renderedArgs = `[${spec.args.map(escapeTomlString).join(', ')}]`;
    args.push('-c', `mcp_servers.${serverKey}.args=${renderedArgs}`);
    if (spec.env && Object.keys(spec.env).length > 0) {
      const pairs = Object.entries(spec.env).map(
        ([k, v]) => `${formatTomlKey(k)} = ${escapeTomlString(v)}`,
      );
      args.push('-c', `mcp_servers.${serverKey}.env={ ${pairs.join(', ')} }`);
    }
  }
  return args;
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.stat(targetPath);
    return true;
  } catch {
    return false;
  }
}

export interface StageMcpConfigOptions extends BuildComputerUseMcpServersOptions {
  harness: HarnessType;
  turnId: string;
  /**
   * Optional built-in `agentmesh-memory` MCP server spec (with per-turn env:
   * API URL + scoped turn token). Merged alongside computer-use servers when
   * the session has memory enabled.
   */
  memoryServer?: McpServerSpec | null;
  /**
   * Optional per-turn auto-trigger custom skill catalog. When non-empty, stages
   * a per-turn JSON snapshot and registers the `agentmesh-skills` MCP server.
   */
  skillCatalog?: readonly TurnSkillCatalogEntry[] | null;
  skillsServerCommand?: McpServerSpec | null;
}

/**
 * Stages per-turn MCP configuration files and returns harness-specific invocation
 * flags plus a `cleanup` callback that removes temporary manifests (and any
 * ephemeral workspace plugin directories created for `agy`).
 */
export async function stageMcpConfigForTurn(
  opts: StageMcpConfigOptions,
): Promise<StagedMcpConfig> {
  const { servers, browserProfileDir } = buildComputerUseMcpServers(opts);
  if (opts.memoryServer) {
    servers['agentmesh-memory'] = opts.memoryServer;
  }

  const skillCatalog = opts.skillCatalog ?? [];
  const hasSkills = skillCatalog.length > 0;

  if (Object.keys(servers).length === 0 && !hasSkills) {
    return {
      servers: {},
      browserProfileDir: null,
      skillsFilePath: null,
      claudeConfigPath: null,
      copilotConfigPath: null,
      codexConfigArgs: [],
      agyMcpConfigPath: null,
      cleanup: async () => {},
    };
  }

  if (browserProfileDir) {
    await fs.mkdir(browserProfileDir, { recursive: true });
  }

  const mcpRootDir = path.join(opts.stateRoot, 'mcp');
  await fs.mkdir(mcpRootDir, { recursive: true });
  const filePrefix = `${sanitizeProfileSegment(opts.sessionId)}-${sanitizeProfileSegment(opts.turnId)}`;

  const createdFiles: string[] = [];
  const createdDirsToPruneIfEmpty: string[] = [];

  let skillsFilePath: string | null = null;
  if (hasSkills) {
    skillsFilePath = path.join(mcpRootDir, `${filePrefix}-skills.json`);
    await fs.writeFile(
      skillsFilePath,
      JSON.stringify({ skills: skillCatalog }, null, 2),
      'utf8',
    );
    createdFiles.push(skillsFilePath);
    const baseSpec = opts.skillsServerCommand ?? resolveSkillsMcpCommand();
    servers['agentmesh-skills'] = {
      ...baseSpec,
      env: {
        ...(baseSpec.env ?? {}),
        AGENTMESH_SKILLS_FILE: skillsFilePath,
      },
    };
  }

  let claudeConfigPath: string | null = null;
  let copilotConfigPath: string | null = null;
  let agyMcpConfigPath: string | null = null;
  const codexConfigArgs =
    opts.harness === 'codex' ? formatCodexMcpConfigOverrides(servers) : [];

  if (opts.harness === 'claude') {
    claudeConfigPath = path.join(mcpRootDir, `${filePrefix}-claude.json`);
    await fs.writeFile(
      claudeConfigPath,
      JSON.stringify({ mcpServers: servers }, null, 2),
      'utf8',
    );
    createdFiles.push(claudeConfigPath);
  }

  if (opts.harness === 'copilot') {
    const copilotServers: Record<string, unknown> = {};
    for (const [name, spec] of Object.entries(servers)) {
      copilotServers[name] = {
        type: 'local',
        command: spec.command,
        args: spec.args,
        ...(spec.env ? { env: spec.env } : {}),
        tools: ['*'],
      };
    }
    copilotConfigPath = path.join(mcpRootDir, `${filePrefix}-copilot.json`);
    await fs.writeFile(
      copilotConfigPath,
      JSON.stringify({ mcpServers: copilotServers }, null, 2),
      'utf8',
    );
    createdFiles.push(copilotConfigPath);
  }

  if (opts.harness === 'agy') {
    const agentsDir = path.join(opts.worktreePath, '.agents');
    const pluginsDir = path.join(agentsDir, 'plugins');
    const pluginDir = path.join(pluginsDir, 'agentmesh-computer-use');

    const agentsExisted = await pathExists(agentsDir);
    const pluginsExisted = await pathExists(pluginsDir);
    const pluginExisted = await pathExists(pluginDir);

    await fs.mkdir(pluginDir, { recursive: true });
    const pluginJsonPath = path.join(pluginDir, 'plugin.json');
    agyMcpConfigPath = path.join(pluginDir, 'mcp_config.json');

    await fs.writeFile(
      pluginJsonPath,
      JSON.stringify({ name: 'agentmesh-computer-use' }, null, 2),
      'utf8',
    );
    await fs.writeFile(
      agyMcpConfigPath,
      JSON.stringify({ mcpServers: servers }, null, 2),
      'utf8',
    );

    createdFiles.push(pluginJsonPath, agyMcpConfigPath);
    if (!pluginExisted) createdDirsToPruneIfEmpty.push(pluginDir);
    if (!pluginsExisted) createdDirsToPruneIfEmpty.push(pluginsDir);
    if (!agentsExisted) createdDirsToPruneIfEmpty.push(agentsDir);
  }

  const cleanup = async () => {
    for (const file of createdFiles) {
      await fs.rm(file, { force: true }).catch(() => undefined);
    }
    for (const dir of createdDirsToPruneIfEmpty) {
      try {
        const entries = await fs.readdir(dir);
        if (entries.length === 0) {
          await fs.rmdir(dir);
        }
      } catch {
        // Ignore missing/non-empty dirs
      }
    }
  };

  return {
    servers,
    browserProfileDir,
    skillsFilePath,
    claudeConfigPath,
    copilotConfigPath,
    codexConfigArgs,
    agyMcpConfigPath,
    cleanup,
  };
}

/**
 * Generates concise system guidance injected into the turn prompt when `computerUse` is enabled.
 */
export function buildComputerUseSystemPrompt(opts: {
  hasDesktop: boolean;
  hasBrowser: boolean;
  browserProfileDir?: string | null;
}): string {
  const lines = [
    '[AgentMesh Computer Use Enabled]',
    'You have opt-in computer-use capabilities for this turn:',
  ];

  if (opts.hasDesktop) {
    lines.push(
      '- Native Desktop (`agentmesh-desktop` MCP): ALWAYS prefer Windows UI Automation first (`list_windows` -> `focus_window` -> `get_ui_tree` -> `click_element` / `type_text` / `key_press` / `scroll`).',
      '- Use `launch_app` to open GUI desktop applications directly on the interactive Windows desktop instead of spawning them from shell `run_command` (which may run inside an isolated sandbox desktop).',
      '- Use `screenshot` to capture visual verification (saved automatically to `.agentmesh/screenshots/` for the user).',
      '- Only use coordinate `click_at` as a fallback when `get_ui_tree` cannot expose the control (for example canvas or game viewports), and always provide a clear `fallbackReason`.',
      '- If any desktop tool returns `DESKTOP_SESSION_LOCKED`, stop retrying input/screenshot calls and ask the user to unlock their Windows desktop.',
    );
  } else {
    lines.push(
      '- Native desktop control (`agentmesh-desktop`) is only available on Windows (`win32`) local runners; this runner has browser automation only.',
    );
  }

  if (opts.hasBrowser) {
    lines.push(
      `- Browser Automation (\`playwright\` MCP): Runs against a dedicated isolated automation browser profile${opts.browserProfileDir ? ` (${opts.browserProfileDir})` : ''}, separate from the user's personal browser profile.`,
    );
  }

  return lines.join('\n');
}

/**
 * Generates the concise `[AgentMesh Memory]` system guidance injected into the
 * turn prompt when persistent memory is enabled, optionally followed by the
 * server-rendered block of already-loaded core memories.
 */
export function buildMemorySystemPrompt(opts: {
  promptBlock: string | null;
  hasProject: boolean;
}): string {
  const lines = [
    '[AgentMesh Memory Enabled]',
    'You have persistent memory for this session via the `agentmesh-memory` MCP server:',
    '- `memory_search`: full-text search over global + project memories (use it before assuming you lack context).',
    '- `memory_get`: read one full memory by id.',
    '- `memory_save`: persist a new durable memory (title, content, scope, category, tags).',
    '- `memory_update`: refine an existing memory by id.',
    '- `memory_delete`: remove an agent-created, non-pinned memory by id.',
    'Save durable facts, user preferences, repo conventions, architecture notes, and troubleshooting lessons. Never save secrets, credentials, API keys, or tokens.',
  ];

  if (opts.hasProject) {
    lines.push(
      '- Project-scoped memories apply to this project only; use global scope for knowledge that applies everywhere.',
    );
  }
  lines.push(
    '- Pinned and user-created memories are protected: you cannot delete, unpin, or move them.',
  );

  if (opts.promptBlock) {
    lines.push('', opts.promptBlock);
  } else {
    lines.push(
      '',
      'No pinned or recent memories are loaded yet; call `memory_search` when you need background context.',
    );
  }

  return lines.join('\n');
}
