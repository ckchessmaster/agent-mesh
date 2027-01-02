import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  RESERVED_MCP_SERVER_NAMES,
  type HarnessType,
  type McpToolPolicy,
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

/**
 * Short plugin name for the legacy `agy -p --output-format stream-json` MCP
 * fallback plugin (`.agents/plugins/am/`). `agy` prefixes MCP tool names with
 * `mcp_<plugin>_<server>_` and enforces a 64-char cap on the full tool name,
 * silently dropping tools whose prefixed name exceeds it. The old
 * `agentmesh-computer-use` name produced 43-44 char prefixes; `am` keeps
 * `mcp_am_<server>_` prefixes at 23-24 chars, leaving 40+ chars for tool names.
 */
export const AGY_FALLBACK_PLUGIN_NAME = 'am';

/** Lazily staged `.agents/plugins/am/` MCP plugin for the agy stream-json fallback. */
export interface AgyPluginFallback {
  /** Absolute path to the staged `mcp_config.json` manifest. */
  configPath: string;
  /** Removes the staged plugin files, header files, and empty directories. */
  cleanup: () => Promise<void>;
}

export interface StagedMcpConfig {
  servers: Record<string, McpServerSpec>;
  /**
   * Snapshot of all staged servers (built-ins, `agentmesh-memory`,
   * `agentmesh-skills`, the raw persistent Playwright streamable-HTTP URL when
   * set, and user-configured custom servers with decrypted headers) taken
   * BEFORE any `--header-file` bridge rewriting. Transports that can carry
   * native MCP directly (e.g. `agy acp` via `session/new` `params.mcpServers`)
   * mount these instead of the bridged `servers` map.
   */
  nativeServers: Record<string, McpServerSpec>;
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
  /**
   * Always null: normal `agy acp` turns deliver MCP servers over the ACP
   * JSON-RPC pipe (`nativeServers`) and never write `.agents/plugins/` into
   * the repo worktree. The legacy plugin manifest is staged lazily by
   * `stageAgyPluginFallback()` only for the `stream-json` fallback transport.
   */
  agyMcpConfigPath: string | null;
  /**
   * Lazily stages `.agents/plugins/am/{plugin.json,mcp_config.json}` in the
   * repo worktree for the legacy `agy` stream-json fallback transport, and
   * returns its manifest path plus a cleanup callback (idempotent; safe to
   * call alongside the main `cleanup()`). Only present for `harness: 'agy'`.
   */
  stageAgyPluginFallback?: () => Promise<AgyPluginFallback>;
  /**
   * Stages a per-turn 0600 header file (deleted by `cleanup()`) for an
   * `mcp-remote --header-file` stdio bridge that cannot carry headers
   * natively (SSE remotes or agents without MCP HTTP capability).
   */
  createHeaderFile?: (name: string, headers: Record<string, string>) => Promise<string>;
  cleanup: () => Promise<void>;
}

export const PLAN_MODE_ALLOWED_MCP_SERVERS = [
  'agentmesh-memory',
  'agentmesh-skills',
  'agentmesh-artifacts',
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
 * Resolves the command + args to launch the built-in `agentmesh-ephemeral-db`
 * MCP server in both compiled standalone executables and Node/tsx source runs.
 */
export function resolveEphemeralDbMcpCommand(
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

  const mcpFlags = ['--ephemeral-db-mcp-server'];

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
  return resolveBuiltInMcpCommand('--skills-mcp-server', options);
}

/**
 * Resolves the command + args to launch the built-in `agentmesh-artifacts` MCP
 * server in both compiled standalone executables and Node/tsx source runs.
 * Per-turn secrets (API URL + turn token) are injected via `env` by the caller.
 */
export function resolveArtifactsMcpCommand(
  options: ResolveMemoryMcpCommandOptions = {},
): McpServerSpec {
  return resolveBuiltInMcpCommand('--artifacts-mcp-server', options);
}

/**
 * Resolves the command + args to launch the built-in MCP approval proxy
 * (`--mcp-approval-proxy`) in both compiled standalone executables and
 * Node/tsx source runs. The proxy receives only `--config-file <path>`; the
 * per-turn 0600 config file holds the decrypted upstream spec + scoped turn
 * credentials, so secrets never appear in the harness process argv.
 */
export function resolveMcpApprovalProxyCommand(
  options: ResolveMemoryMcpCommandOptions = {},
): McpServerSpec {
  return resolveBuiltInMcpCommand('--mcp-approval-proxy', options);
}

function resolveBuiltInMcpCommand(
  flag: string,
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

  const mcpFlags = [flag];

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
  /** Optional built-in `agentmesh-ephemeral-db` MCP server spec. */
  ephemeralDbServer?: McpServerSpec | null;
  /**
   * Optional built-in `agentmesh-artifacts` MCP server spec (with per-turn env:
   * API URL + scoped turn token). Merged alongside the other built-ins when the
   * turn has an artifact upload context.
   */
  artifactsServer?: McpServerSpec | null;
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
   * reserved names. Servers with `approvalMode !== 'off'` are staged behind
   * the built-in approval proxy instead of their raw spec.
   */
  customServers?: readonly TurnMcpServerSpec[] | null;
  /**
   * Server API base URL + scoped per-turn HMAC token used by the approval
   * proxy to raise/resolve approval requests. When absent, gated servers
   * fail closed (all gated calls are denied by the proxy).
   */
  approvalGateContext?: { apiBaseUrl: string; turnToken: string } | null;
  /** Override for the approval proxy command resolution (tests). */
  approvalProxyCommand?: McpServerSpec | null;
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

/** Shape of the per-turn 0600 config file read by `--mcp-approval-proxy`. */
export interface StagedApprovalProxyConfig {
  version: 1;
  serverId: string;
  serverName: string;
  approvalMode: 'gate_writes' | 'gate_all';
  toolPolicies: { name: string; policy: McpToolPolicy }[];
  planMode: boolean;
  allowInPlanMode: boolean;
  upstream: {
    transport: 'stdio' | 'http' | 'sse';
    command?: string;
    args?: string[];
    env?: Record<string, string>;
    url?: string;
    headers?: Record<string, string>;
  };
  apiBaseUrl: string;
  turnToken: string;
  sessionId: string;
  turnId: string;
}

/**
 * Stages the per-turn 0600 config file for the built-in MCP approval proxy
 * and returns the proxy launch spec the harness will see. The config file
 * carries the decrypted upstream spec + scoped turn credentials; it is
 * deleted by `stageMcpConfigForTurn().cleanup()` and never echoed to the
 * harness or the browser.
 */
async function stageApprovalProxySpec(
  opts: StageMcpConfigOptions,
  custom: TurnMcpServerSpec,
  name: string,
  approvalMode: 'gate_writes' | 'gate_all',
  staging: { mcpRootDir: string; filePrefix: string; createdFiles: string[] },
): Promise<McpServerSpec> {
  const gate = opts.approvalGateContext ?? null;
  const upstream: StagedApprovalProxyConfig['upstream'] =
    custom.transport === 'stdio'
      ? {
          transport: 'stdio',
          command: custom.command ?? undefined,
          args: custom.args ?? [],
          ...(custom.env && Object.keys(custom.env).length > 0 ? { env: custom.env } : {}),
        }
      : {
          transport: custom.transport === 'sse' ? 'sse' : 'http',
          url: custom.url ?? undefined,
          ...(custom.headers && Object.keys(custom.headers).length > 0
            ? { headers: custom.headers }
            : {}),
        };

  const config: StagedApprovalProxyConfig = {
    version: 1,
    serverId: custom.serverId ?? name,
    serverName: name,
    approvalMode,
    toolPolicies: (custom.toolPolicies ?? []).map((entry) => ({
      name: entry.name,
      policy: entry.policy,
    })),
    planMode: custom.planMode === true,
    allowInPlanMode: custom.allowInPlanMode === true,
    upstream,
    // Empty credentials => the proxy fails closed (denies gated calls).
    apiBaseUrl: gate?.apiBaseUrl?.trim() ?? '',
    turnToken: gate?.turnToken?.trim() ?? '',
    sessionId: opts.sessionId,
    turnId: opts.turnId,
  };

  const configPath = path.join(
    staging.mcpRootDir,
    `${staging.filePrefix}-approval-${sanitizeProfileSegment(name)}.json`,
  );
  await fs.writeFile(configPath, JSON.stringify(config, null, 2), {
    encoding: 'utf8',
    mode: 0o600,
  });
  staging.createdFiles.push(configPath);

  const baseSpec = opts.approvalProxyCommand ?? resolveMcpApprovalProxyCommand();
  return {
    ...baseSpec,
    args: [...(baseSpec.args ?? []), '--config-file', configPath],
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

/** One entry of the ACP `session/new` / `session/resume` `params.mcpServers` array. */
export interface AgyAcpMcpServer {
  name: string;
  /** stdio transport launch command (omitted for native `http` entries). */
  command?: string;
  args?: string[];
  env?: { name: string; value: string }[];
  /** Set for native streamable-HTTP entries (`type: 'http'`). */
  type?: 'http';
  url?: string;
  headers?: { name: string; value: string }[];
}

export interface BuildAgyAcpMcpServersOptions {
  servers: Record<string, McpServerSpec>;
  /** True when `agy acp` advertised `mcpCapabilities.http` on `initialize`. */
  supportsHttp: boolean;
  /**
   * Stages a 0600 header file for `mcp-remote --header-file` bridges. Only
   * needed when a header-bearing remote must be bridged; omitted helpers make
   * such bridges fail loudly instead of leaking secrets into argv.
   */
  createHeaderFile?: (name: string, headers: Record<string, string>) => Promise<string>;
  platform?: NodeJS.Platform;
}

function toAcpNameValueArray(
  map: Record<string, string> | undefined,
): { name: string; value: string }[] {
  return Object.entries(map ?? {}).map(([name, value]) => ({ name, value }));
}

/**
 * Converts staged MCP server specs into the ACP `params.mcpServers` wire shape
 * for `agy acp` `session/new` / `session/resume`:
 * - stdio specs map 1:1 (`env` becomes a `[{ name, value }]` array).
 * - streamable-HTTP remotes map to native `{ type: 'http', url, headers }`
 *   entries when the agent advertises MCP HTTP capability; headers travel over
 *   the ACP JSON-RPC stdin pipe, never argv or disk.
 * - SSE remotes (or any remote when the agent lacks HTTP capability) fall back
 *   to an `npx mcp-remote@latest <url>` stdio bridge; header values go through
 *   a staged 0600 `--header-file` so secrets never appear in `ps` /
 *   `/proc/<pid>/cmdline`.
 */
export async function buildAgyAcpMcpServers(
  opts: BuildAgyAcpMcpServersOptions,
): Promise<AgyAcpMcpServer[]> {
  const result: AgyAcpMcpServer[] = [];
  for (const [name, spec] of Object.entries(opts.servers)) {
    if (isRemoteMcpServerSpec(spec)) {
      const url = spec.url!.trim();
      if (!url) continue;
      const headers = spec.headers ?? {};
      const hasHeaders = Object.keys(headers).length > 0;
      if (spec.transport !== 'sse' && opts.supportsHttp) {
        result.push({
          type: 'http',
          name,
          url,
          headers: toAcpNameValueArray(headers),
        });
        continue;
      }
      const args = ['-y', 'mcp-remote@latest', url];
      if (hasHeaders) {
        if (!opts.createHeaderFile) {
          throw new Error(
            `MCP server "${name}" requires a header-file bridge but no header-file helper was provided`,
          );
        }
        const headerFilePath = await opts.createHeaderFile(name, headers);
        args.push('--header-file', headerFilePath);
      }
      result.push({
        name,
        command: (opts.platform ?? process.platform) === 'win32' ? 'npx.cmd' : 'npx',
        args,
        env: [],
      });
      continue;
    }
    if (!spec.command) continue;
    result.push({
      name,
      command: spec.command,
      args: spec.args ?? [],
      env: toAcpNameValueArray(spec.env),
    });
  }
  return result;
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
  if (opts.ephemeralDbServer) {
    servers['agentmesh-ephemeral-db'] = opts.ephemeralDbServer;
  }
  if (opts.artifactsServer) {
    servers['agentmesh-artifacts'] = opts.artifactsServer;
  }

  const skillCatalog = opts.skillCatalog ?? [];
  const hasSkills = skillCatalog.length > 0;

  if (browserProfileDir) {
    await fs.mkdir(browserProfileDir, { recursive: true });
  }

  const mcpRootDir = path.join(opts.stateRoot, 'mcp');
  await fs.mkdir(mcpRootDir, { recursive: true });
  const filePrefix = `${sanitizeProfileSegment(opts.sessionId)}-${sanitizeProfileSegment(opts.turnId)}`;

  const createdFiles: string[] = [];
  const createdDirsToPruneIfEmpty: string[] = [];

  // Merge user-configured custom MCP servers. Reserved built-in names and any
  // already-staged server (playwright, agentmesh-desktop, agentmesh-memory,
  // agentmesh-skills) always win; user configs can never shadow them.
  // Servers with `approvalMode !== 'off'` are staged behind the built-in
  // approval proxy: the harness receives only the runner executable + a
  // per-turn 0600 `--config-file` path, never the upstream spec or secrets,
  // so Autopilot permission-bypass flags cannot skip the gate.
  const customServerMeta: { name: string; allowInPlanMode: boolean }[] = [];
  for (const custom of opts.customServers ?? []) {
    const name = custom.name?.trim();
    if (!name || RESERVED_MCP_NAME_SET.has(name)) continue;
    if (Object.prototype.hasOwnProperty.call(servers, name)) continue;
    if (!custom.command && !custom.url) continue;
    const approvalMode = custom.approvalMode ?? 'off';
    if (approvalMode !== 'off') {
      servers[name] = await stageApprovalProxySpec(opts, custom, name, approvalMode, {
        mcpRootDir,
        filePrefix,
        createdFiles,
      });
    } else {
      servers[name] = turnMcpServerSpecToMcpServerSpec(custom);
    }
    customServerMeta.push({ name, allowInPlanMode: custom.allowInPlanMode === true });
  }

  if (Object.keys(servers).length === 0 && !hasSkills) {
    return {
      servers: {},
      nativeServers: {},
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

  // Snapshot the pre-bridge specs for transports that can carry native MCP
  // directly (`agy acp` `params.mcpServers`): header-bearing remotes keep their
  // decrypted headers (they travel over the ACP JSON-RPC stdin pipe) and the
  // persistent Playwright server keeps its raw streamable-HTTP URL even though
  // the bridged `servers` map uses the stdio mcp-remote bridge for the legacy
  // `agy` plugin / codex paths.
  const nativeServers: Record<string, McpServerSpec> = { ...servers };
  if (persistentPlaywrightUrl && servers.playwright && opts.harness === 'agy') {
    nativeServers.playwright = { url: persistentPlaywrightUrl, transport: 'http' };
  }

  const createHeaderFile = async (
    name: string,
    headers: Record<string, string>,
  ): Promise<string> => {
    const headerFilePath = path.join(
      mcpRootDir,
      `${filePrefix}-headers-${sanitizeProfileSegment(name)}.txt`,
    );
    await fs.writeFile(headerFilePath, formatMcpHeaderFile(headers), {
      encoding: 'utf8',
      mode: 0o600,
    });
    createdFiles.push(headerFilePath);
    return headerFilePath;
  };

  // codex cannot carry remote MCP headers through its native config without
  // putting secret values in the process argv (`-c http_headers=...`). Rewrite
  // header-bearing remote specs into an `mcp-remote --header-file` stdio bridge
  // backed by a staged 0600 file so secrets never appear in
  // `ps` / `/proc/<pid>/cmdline`. claude/copilot keep native remote specs
  // (headers live in their staged JSON config files). `agy` keeps native
  // remote specs here: its default ACP transport sends headers over the stdin
  // pipe (`buildAgyAcpMcpServers`), and the stream-json fallback stages header
  // files lazily via `stageAgyPluginFallback()` only when it actually runs.
  if (opts.harness === 'codex') {
    for (const [name, spec] of Object.entries(servers)) {
      if (!isRemoteMcpServerSpec(spec)) continue;
      const headers = spec.headers;
      if (!headers || Object.keys(headers).length === 0) continue;
      const headerFilePath = await createHeaderFile(name, headers);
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

  // `agy` MCP delivery: normal turns mount servers over the ACP JSON-RPC pipe
  // (`nativeServers`) and never touch the repo worktree. The legacy
  // `.agents/plugins/am/` plugin is staged lazily here, only when the
  // stream-json fallback transport actually runs, and is removed by `cleanup()`
  // (the adapter also invokes the returned cleanup in a `finally` block).
  let agyFallbackStaged = false;
  const stageAgyPluginFallback =
    opts.harness === 'agy'
      ? async (): Promise<AgyPluginFallback> => {
          const agentsDir = path.join(opts.worktreePath, '.agents');
          const pluginsDir = path.join(agentsDir, 'plugins');
          const pluginDir = path.join(pluginsDir, AGY_FALLBACK_PLUGIN_NAME);

          if (agyFallbackStaged) {
            return { configPath: agyMcpConfigPath!, cleanup: cleanup };
          }

          const agentsExisted = await pathExists(agentsDir);
          const pluginsExisted = await pathExists(pluginsDir);
          const pluginExisted = await pathExists(pluginDir);

          await fs.mkdir(pluginDir, { recursive: true });
          // Register cleanup targets as soon as they exist so a mid-staging
          // failure (header-file staging, manifest write) still leaves the
          // worktree clean.
          if (!pluginExisted) createdDirsToPruneIfEmpty.push(pluginDir);
          if (!pluginsExisted) createdDirsToPruneIfEmpty.push(pluginsDir);
          if (!agentsExisted) createdDirsToPruneIfEmpty.push(agentsDir);

          const pluginJsonPath = path.join(pluginDir, 'plugin.json');
          agyMcpConfigPath = path.join(pluginDir, 'mcp_config.json');
          createdFiles.push(pluginJsonPath, agyMcpConfigPath);

          const agyServers: Record<string, unknown> = {};
          for (const [name, spec] of Object.entries(servers)) {
            if (isRemoteMcpServerSpec(spec)) {
              const headers = spec.headers;
              if (headers && Object.keys(headers).length > 0) {
                // Secrets stay in a staged 0600 --header-file, never in the
                // manifest or the process argv.
                const headerFilePath = await createHeaderFile(name, headers);
                agyServers[name] = buildMcpRemoteBridgeSpec(
                  spec,
                  headerFilePath,
                  opts.platform,
                );
              } else {
                agyServers[name] = { url: spec.url };
              }
              continue;
            }
            agyServers[name] = spec;
          }
          await fs.writeFile(
            pluginJsonPath,
            JSON.stringify(
              { name: AGY_FALLBACK_PLUGIN_NAME, version: '1.0.0' },
              null,
              2,
            ),
            'utf8',
          );
          await fs.writeFile(
            agyMcpConfigPath,
            JSON.stringify({ mcpServers: agyServers }, null, 2),
            'utf8',
          );

          agyFallbackStaged = true;

          return { configPath: agyMcpConfigPath, cleanup: cleanup };
        }
      : undefined;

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
    // Allow a later `stageAgyPluginFallback()` call to re-stage from scratch
    // instead of handing back a deleted path.
    agyFallbackStaged = false;
  };

  return {
    servers,
    nativeServers,
    customServers: customServerMeta,
    browserProfileDir,
    skillsFilePath,
    claudeConfigPath,
    copilotConfigPath,
    codexConfigArgs,
    // Always null: the legacy plugin manifest is staged lazily by
    // `stageAgyPluginFallback()` (agy stream-json fallback) only.
    agyMcpConfigPath: null,
    ...(stageAgyPluginFallback ? { stageAgyPluginFallback } : {}),
    createHeaderFile,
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

/**
 * Generates the concise `[AgentMesh Artifacts]` system guidance injected into the
 * turn prompt when the built-in `agentmesh-artifacts` MCP server is staged,
 * explaining the session vs project scope split.
 */
export function buildArtifactsSystemPrompt(opts: {
  hasProject: boolean;
  planMode?: boolean;
}): string {
  const lines = [
    '[AgentMesh Artifacts Enabled]',
    'You can manage artifacts through the `agentmesh-artifacts` MCP server:',
    '- `session_artifact_upload` / `session_artifact_list` / `session_artifact_get`: session-scoped artifacts visible in this session UI only (reports, QA results, notes).',
  ];

  if (opts.hasProject) {
    if (opts.planMode) {
      lines.push(
        '- `project_artifact_list` / `project_artifact_get`: read project-scoped artifacts for context.',
        '- Plan Mode is read-only for durable project artifacts (`project_artifact_upload` is disabled until Autopilot mode). Use `session_artifact_upload` for this session.',
      );
    } else {
      lines.push(
        '- `project_artifact_upload` / `project_artifact_list` / `project_artifact_get`: project-scoped artifacts that persist across sessions and are readable from the project dashboard and external MCP API.',
        '- Use session scope for turn-specific outputs; use project scope for durable documentation the whole project needs.',
      );
    }
  } else {
    lines.push(
      '- This session is not attached to a project, so project-scoped artifact tools are unavailable; use session scope.',
    );
  }

  lines.push(
    'Prefer uploading a finished document via these tools over relying on passive post-turn file detection.',
  );

  return lines.join('\n');
}
