import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  RESERVED_MCP_SERVER_NAMES,
  type HarnessType,
  type TurnMcpServerSpec,
  type TurnSkillCatalogEntry,
} from '@agentmesh/shared';
import { sanitizeProfileSegment } from './types.js';

export interface McpServerSpec {
  /** stdio transport launch command (omitted for remote `url`-based servers). */
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  /**
   * Remote MCP endpoint for persistent servers (e.g. the runner-managed
   * per-session Playwright browser). Mutually exclusive with `command`.
   */
  url?: string;
  /** Remote transport flavor; defaults to `http` (streamable HTTP) when unset. */
  transport?: 'http' | 'sse';
  /** Decrypted HTTP headers for remote servers (user-configured MCP servers). */
  headers?: Record<string, string>;
}

/** True when a spec targets a remote HTTP/SSE MCP server instead of a stdio subprocess. */
export function isRemoteMcpServerSpec(spec: McpServerSpec): boolean {
  return typeof spec.url === 'string' && spec.url.length > 0 && !spec.command;
}

/**
 * Builds the per-harness `playwright` MCP spec that points at a runner-managed
 * persistent `@playwright/mcp` server.
 *
 * - `claude` / `copilot` natively connect to remote streamable-HTTP MCP servers.
 * - `codex` and `agy` get a stdio bridge (`npx -y mcp-remote <url>`) because
 *   their remote-MCP support is experimental / version-dependent; the bridge is
 *   universally supported and keeps the browser process runner-managed.
 */
export function buildPlaywrightRemoteMcpSpec(
  harness: HarnessType,
  url: string,
  platform?: NodeJS.Platform,
): McpServerSpec {
  const trimmed = url.trim();
  if (harness === 'claude' || harness === 'copilot') {
    return { url: trimmed, transport: 'http' };
  }
  const command = (platform ?? process.platform) === 'win32' ? 'npx.cmd' : 'npx';
  return {
    command,
    args: ['-y', 'mcp-remote@latest', trimmed],
  };
}

export interface StagedMcpConfig {
  servers: Record<string, McpServerSpec>;
  /**
   * User-configured custom MCP servers merged into `servers` (name plus their
   * Plan Mode allowlist flag). Built-in servers are never listed here.
   */
  customServers: { name: string; allowInPlanMode: boolean }[];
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
 * Intentionally excludes computer-use servers (`playwright`, `agentmesh-desktop`)
 * and user-configured servers unless they opted in via `allowInPlanMode`.
 */
export function getPlanModeAllowedMcpServers(
  mcpConfig?:
    | {
        servers?: Record<string, McpServerSpec>;
        customServers?: readonly { name: string; allowInPlanMode: boolean }[];
      }
    | null,
): string[] {
  if (!mcpConfig?.servers) {
    return [];
  }
  const builtin = PLAN_MODE_ALLOWED_MCP_SERVERS.filter((name) =>
    Object.prototype.hasOwnProperty.call(mcpConfig.servers, name),
  );
  const custom = (mcpConfig.customServers ?? [])
    .filter(
      (entry) =>
        entry.allowInPlanMode &&
        Object.prototype.hasOwnProperty.call(mcpConfig.servers as Record<string, McpServerSpec>, entry.name),
    )
    .map((entry) => entry.name);
  return [...builtin, ...custom];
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
  /**
   * URL of a runner-managed persistent `@playwright/mcp` HTTP server for this
   * session. When set, `playwright` is registered as a remote MCP server
   * (instead of a per-turn stdio subprocess) so the browser survives turns.
   */
  playwrightServerUrl?: string | null;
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

  const persistentUrl = opts.playwrightServerUrl?.trim();
  if (persistentUrl) {
    servers.playwright = { url: persistentUrl, transport: 'http' };
    return { servers, browserProfileDir };
  }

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
    if (isRemoteMcpServerSpec(spec)) {
      // NOTE: remote server headers are intentionally never emitted here —
      // `-c` overrides land in the codex process argv (visible via ps /
      // /proc/<pid>/cmdline). `stageMcpConfigForTurn` rewrites header-bearing
      // remote specs into an `mcp-remote --header-file` stdio bridge for
      // codex/agy before this formatter runs, so specs reaching this point
      // are guaranteed header-free.
      args.push('-c', `mcp_servers.${serverKey}.url=${escapeTomlString(spec.url!)}`);
      args.push(
        '-c',
        `mcp_servers.${serverKey}.experimental_use_rmcp_client=${spec.transport !== 'sse'}`,
      );
      continue;
    }
    args.push('-c', `mcp_servers.${serverKey}.command=${escapeTomlString(spec.command!)}`);
    const renderedArgs = `[${(spec.args ?? []).map(escapeTomlString).join(', ')}]`;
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
  /**
   * Optional resolved user-configured MCP servers for this turn (global +
   * project scope, already Plan Mode filtered and decrypted server-side).
   * Merged into the staged server map without ever overriding built-in or
   * reserved names.
   */
  customServers?: readonly TurnMcpServerSpec[] | null;
}

const RESERVED_MCP_NAME_SET = new Set<string>(RESERVED_MCP_SERVER_NAMES);

/** Converts a resolved per-turn server spec into the runner's staging spec shape. */
export function turnMcpServerSpecToMcpServerSpec(spec: TurnMcpServerSpec): McpServerSpec {
  if (spec.transport === 'stdio') {
    return {
      command: spec.command ?? undefined,
      args: spec.args ?? [],
      ...(spec.env && Object.keys(spec.env).length > 0 ? { env: spec.env } : {}),
    };
  }
  return {
    url: spec.url ?? undefined,
    transport: spec.transport === 'sse' ? 'sse' : 'http',
    ...(spec.headers && Object.keys(spec.headers).length > 0 ? { headers: spec.headers } : {}),
  };
}

/**
 * Serializes headers into the `mcp-remote --header-file` format ("One
 * `Name: value` per line; `#` starts a comment"). Control characters and
 * colons are stripped from keys, and CR/LF/control chars from values, so a
 * crafted header can never inject extra lines into the file.
 */
export function formatMcpHeaderFile(headers: Record<string, string>): string {
  const lines: string[] = [];
  for (const [key, value] of Object.entries(headers)) {
    const safeKey = key
      .replace(/[\u0000-\u001f:]/g, '')
      .trim();
    const safeValue = value.replace(/[\u0000-\u001f]/g, '');
    if (!safeKey) continue;
    lines.push(`${safeKey}: ${safeValue}`);
  }
  return lines.length > 0 ? `${lines.join('\n')}\n` : '';
}

/**
 * Builds an `npx mcp-remote` stdio bridge spec for a remote server whose
 * headers cannot be passed through the target harness natively (codex/agy).
 *
 * Header values are NEVER placed on the command line: mcp-remote's
 * `--header-file` reads them from a staged 0600 file instead, keeping secret
 * values out of `ps` / `/proc/<pid>/cmdline`. The file is staged per turn and
 * removed by `cleanup()`.
 */
export function buildMcpRemoteBridgeSpec(
  spec: McpServerSpec,
  headerFilePath: string,
  platform?: NodeJS.Platform,
): McpServerSpec {
  const url = spec.url?.trim();
  if (!url) {
    return spec;
  }
  const command = (platform ?? process.platform) === 'win32' ? 'npx.cmd' : 'npx';
  return {
    command,
    args: ['-y', 'mcp-remote@latest', url, '--header-file', headerFilePath],
  };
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
  const persistentPlaywrightUrl = opts.playwrightServerUrl?.trim();
  if (persistentPlaywrightUrl && servers.playwright) {
    // Re-point `playwright` at the runner-managed persistent server using the
    // harness-native form (native remote for claude/copilot, stdio bridge for
    // codex/agy).
    servers.playwright = buildPlaywrightRemoteMcpSpec(
      opts.harness,
      persistentPlaywrightUrl,
      opts.platform,
    );
  }
  if (opts.memoryServer) {
    servers['agentmesh-memory'] = opts.memoryServer;
  }

  // Merge user-configured custom MCP servers. Reserved built-in names and any
  // already-staged server (playwright, agentmesh-desktop, agentmesh-memory,
  // agentmesh-skills) always win; user configs can never shadow them.
  const customServerMeta: { name: string; allowInPlanMode: boolean }[] = [];
  for (const custom of opts.customServers ?? []) {
    const name = custom.name?.trim();
    if (!name || RESERVED_MCP_NAME_SET.has(name)) continue;
    if (Object.prototype.hasOwnProperty.call(servers, name)) continue;
    if (!custom.command && !custom.url) continue;
    servers[name] = turnMcpServerSpecToMcpServerSpec(custom);
    customServerMeta.push({ name, allowInPlanMode: custom.allowInPlanMode === true });
  }

  const skillCatalog = opts.skillCatalog ?? [];
  const hasSkills = skillCatalog.length > 0;

  if (Object.keys(servers).length === 0 && !hasSkills) {
    return {
      servers: {},
      customServers: [],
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

  // codex/agy cannot carry remote MCP headers through their native config
  // without putting secret values in the process argv (`-c http_headers=...`
  // / `mcp-remote --header`). Rewrite header-bearing remote specs into an
  // `mcp-remote --header-file` stdio bridge backed by a staged 0600 file so
  // secrets never appear in `ps` / `/proc/<pid>/cmdline`. claude/copilot keep
  // native remote specs (headers live in their staged JSON config files).
  if (opts.harness === 'codex' || opts.harness === 'agy') {
    for (const [name, spec] of Object.entries(servers)) {
      if (!isRemoteMcpServerSpec(spec)) continue;
      const headers = spec.headers;
      if (!headers || Object.keys(headers).length === 0) continue;
      const headerFilePath = path.join(
        mcpRootDir,
        `${filePrefix}-headers-${sanitizeProfileSegment(name)}.txt`,
      );
      await fs.writeFile(headerFilePath, formatMcpHeaderFile(headers), {
        encoding: 'utf8',
        mode: 0o600,
      });
      createdFiles.push(headerFilePath);
      servers[name] = buildMcpRemoteBridgeSpec(spec, headerFilePath, opts.platform);
    }
  }

  let claudeConfigPath: string | null = null;
  let copilotConfigPath: string | null = null;
  let agyMcpConfigPath: string | null = null;
  const codexConfigArgs =
    opts.harness === 'codex' ? formatCodexMcpConfigOverrides(servers) : [];

  if (opts.harness === 'claude') {
    const claudeServers: Record<string, unknown> = {};
    for (const [name, spec] of Object.entries(servers)) {
      claudeServers[name] = isRemoteMcpServerSpec(spec)
        ? {
            type: spec.transport ?? 'http',
            url: spec.url,
            ...(spec.headers && Object.keys(spec.headers).length > 0
              ? { headers: spec.headers }
              : {}),
          }
        : {
            command: spec.command,
            args: spec.args ?? [],
            ...(spec.env ? { env: spec.env } : {}),
          };
    }
    claudeConfigPath = path.join(mcpRootDir, `${filePrefix}-claude.json`);
    await fs.writeFile(
      claudeConfigPath,
      JSON.stringify({ mcpServers: claudeServers }, null, 2),
      'utf8',
    );
    createdFiles.push(claudeConfigPath);
  }

  if (opts.harness === 'copilot') {
    const copilotServers: Record<string, unknown> = {};
    for (const [name, spec] of Object.entries(servers)) {
      copilotServers[name] = isRemoteMcpServerSpec(spec)
        ? {
            type: spec.transport ?? 'http',
            url: spec.url,
            tools: ['*'],
            ...(spec.headers && Object.keys(spec.headers).length > 0
              ? { headers: spec.headers }
              : {}),
          }
        : {
            type: 'local',
            command: spec.command,
            args: spec.args ?? [],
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

    const agyServers: Record<string, unknown> = {};
    for (const [name, spec] of Object.entries(servers)) {
      // Header-bearing remote specs were already rewritten into stdio bridge
      // specs (with a staged --header-file) above; only header-free remotes
      // reach the native `serverUrl` form here.
      agyServers[name] = isRemoteMcpServerSpec(spec) ? { serverUrl: spec.url } : spec;
    }
    await fs.writeFile(
      pluginJsonPath,
      JSON.stringify({ name: 'agentmesh-computer-use' }, null, 2),
      'utf8',
    );
    await fs.writeFile(
      agyMcpConfigPath,
      JSON.stringify({ mcpServers: agyServers }, null, 2),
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
    customServers: customServerMeta,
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
  /** True when the browser is runner-managed and persists across turns. */
  persistentBrowser?: boolean;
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
    if (opts.persistentBrowser) {
      lines.push(
        '- The browser session is managed by the runner and PERSISTS ACROSS TURNS: logins, cookies, and open tabs remain available on follow-up turns until the browser is closed (idle timeout, session archive/delete, or a manual "Close Browser"). Do not assume a fresh browser state at turn start; check existing tabs/sessions first.',
      );
    }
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
