import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  HarnessTypeSchema,
  isAipSessionRelativePath,
  isOpenRouterBaseUrl,
  validateAipSessionJson,
  type CliHarnessAuthStatus,
  type CompanionAuthStatus,
  type CompanionProbeSpec,
  type DiscoveredModel,
  type HarnessType,
} from '@agentmesh/shared';
import { isValidCommandToken } from '../config.js';
import { execInProcessGroup, killProcessTree, spawnInProcessGroup } from '../process/kill-tree.js';
import {
  clearWindowsRegistryPathCache,
  findExecutableInPath,
  hydrateProcessPathFromWindowsRegistry,
  isBinaryInAllowSet,
  stripWindowsExecutableExtension,
} from '../process/path-resolver.js';
import { tightenWin32DirAcl, type Win32AclExecFn } from '../process/win32-acls.js';
import { classifyInstallFailure, type FindExecutableFn } from './harness-installer.js';
import { buildCompanionVaultEnv, resolveVaultAuthDir } from './auth-bundle.js';
import {
  isSupportedCopilotToken,
  isolateCopilotEnvironment,
  readCopilotActiveAccount,
} from './copilot-adapter.js';
import { sanitizeProfileSegment } from './types.js';

export interface ExecFileResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  errorCode?: string;
}

export type ExecFileFn = (
  command: string,
  args: readonly string[],
  options: { env?: NodeJS.ProcessEnv; timeoutMs?: number; cwd?: string },
) => Promise<ExecFileResult>;

export interface BuildHarnessAuthEnvOptions {
  harness: HarnessType;
  cliProfile?: string | null;
  stateRoot: string;
  baseEnv?: NodeJS.ProcessEnv;
}

export interface CliLoginLaunchSpec {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  cwd?: string;
  cleanup?: () => Promise<void>;
}

export interface CheckCliAuthStatusOptions {
  harnesses?: readonly HarnessType[];
  cliProfile?: string | null;
  stateRoot: string;
  baseEnv?: NodeJS.ProcessEnv;
  execFileImpl?: ExecFileFn;
  homeDir?: string;
  binaryOverrides?: Partial<Record<HarnessType, string>>;
}

export interface DiscoverCopilotModelsViaAcpOptions {
  /** Copilot CLI binary (harness bin or configured override). */
  harnessBin: string;
  /** Isolated harness auth environment built by `buildHarnessAuthEnv`. */
  env: NodeJS.ProcessEnv;
  /** Overall handshake timeout in milliseconds (default 15s). */
  timeoutMs?: number;
}

export interface CopilotAcpDiscoveryOutcome {
  models: DiscoveredModel[];
  requiresAuth: boolean;
  /** True when the copilot CLI binary was not found on PATH (spawn ENOENT). */
  binaryMissing?: boolean;
  detail?: string;
}

export type DiscoverCopilotModelsAcpFn = (
  options: DiscoverCopilotModelsViaAcpOptions,
) => Promise<CopilotAcpDiscoveryOutcome>;

export interface DiscoverCliModelsOptions {
  harness: HarnessType;
  cliProfile?: string | null;
  baseUrl?: string | null;
  apiKey?: string | null;
  modelsCommand?: readonly string[];
  companionName?: string | null;
  companionLinked?: boolean;
  companionVaultKeys?: readonly string[];
  allowedWrapperBinaries?: readonly string[];
  stateRoot: string;
  baseEnv?: NodeJS.ProcessEnv;
  execFileImpl?: ExecFileFn;
  fetchImpl?: typeof fetch;
  binaryOverrides?: Partial<Record<HarnessType, string>>;
  /** Injectable ACP model discovery for unit testing (defaults to `discoverCopilotModelsViaAcp`). */
  discoverCopilotModelsAcpImpl?: DiscoverCopilotModelsAcpFn;
}

export interface DiscoverCliModelsResult {
  models: DiscoveredModel[];
  requiresAuth: boolean;
  detail?: string;
}

export const CLAUDE_CLI_ALIASES: readonly DiscoveredModel[] = [
  {
    id: 'default',
    displayName: 'Default',
    description: 'Claude CLI default model',
    source: 'alias',
  },
  {
    id: 'opus',
    displayName: 'Opus',
    description: 'Latest Claude Opus alias',
    source: 'alias',
  },
  {
    id: 'sonnet',
    displayName: 'Sonnet',
    description: 'Latest Claude Sonnet alias',
    source: 'alias',
  },
  {
    id: 'haiku',
    displayName: 'Haiku',
    description: 'Latest Claude Haiku alias',
    source: 'alias',
  },
  {
    id: 'opusplan',
    displayName: 'Opus Plan',
    description: 'Opus for planning, Sonnet for execution',
    source: 'alias',
  },
];

const SYNC_AUTH_DIRS = ['.gemini', '.copilot', '.claude', '.codex', '.aip', '.config'] as const;
const SAFE_STATE_DIR_RE = /^\.[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const SYNC_SKIP_DIR_NAMES = new Set([
  'tmp',
  '.tmp',
  'logs',
  'log',
  'crashes',
  'cache',
  'corrupt-backups',
  'shell-snapshots',
  'shell_snapshots',
  'backups',
]);

export function sanitizeStateDirs(dirs?: readonly string[]): string[] {
  if (!dirs || dirs.length === 0) return [];
  const result = new Set<string>();
  for (const dir of dirs) {
    const trimmed = dir.trim();
    if (SAFE_STATE_DIR_RE.test(trimmed)) {
      result.add(trimmed);
    }
  }
  return Array.from(result);
}

// Strip ANSI escape codes from CLI stdout/stderr before parsing
const ANSI_ESCAPE_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;

function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, '');
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parsePositiveInteger(value: unknown): number | null {
  if (typeof value === 'number') {
    if (Number.isFinite(value) && value >= 1) {
      return Math.floor(value);
    }
    return null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (Number.isSafeInteger(parsed) && parsed > 0) {
        return parsed;
      }
    }
  }
  return null;
}

/**
 * Extracts a positive integer context-window token limit from common
 * OpenAI/vLLM/OpenRouter/Codex/Anthropic model metadata fields.
 */
export function extractContextWindowTokens(rec: Record<string, unknown>): number | null {
  const topProvider = asRecord(rec.top_provider);
  const candidates: unknown[] = [
    rec.context_length,
    rec.max_model_len,
    rec.context_window,
    rec.max_context_tokens,
    rec.contextWindow,
    rec.maxContextTokens,
    topProvider?.context_length,
  ];
  for (const candidate of candidates) {
    const parsed = parsePositiveInteger(candidate);
    if (parsed !== null) {
      return parsed;
    }
  }
  return null;
}

function deduplicateModels(models: readonly DiscoveredModel[]): DiscoveredModel[] {
  const byId = new Map<string, DiscoveredModel>();
  const order: string[] = [];
  for (const model of models) {
    const id = model.id.trim();
    if (!id) {
      continue;
    }
    const existing = byId.get(id);
    if (!existing) {
      order.push(id);
      byId.set(id, {
        id,
        displayName: model.displayName ?? null,
        description: model.description ?? null,
        source: model.source ?? 'cli',
        ...(model.contextWindowTokens != null
          ? { contextWindowTokens: model.contextWindowTokens }
          : {}),
      });
    } else if (existing.contextWindowTokens == null && model.contextWindowTokens != null) {
      byId.set(id, {
        ...existing,
        contextWindowTokens: model.contextWindowTokens,
      });
    }
  }
  return order.map((id) => byId.get(id)!);
}

export const defaultExecFile: ExecFileFn = async (command, args, options) => {
  try {
    const res = await execInProcessGroup(command, args, {
      env: options.env,
      timeoutMs: options.timeoutMs,
      cwd: options.cwd,
      graceMs: 1_000,
    });
    return {
      exitCode: res.exitCode,
      stdout: res.stdout,
      stderr: res.stderr,
    };
  } catch (err) {
    const errno = err as NodeJS.ErrnoException;
    return {
      exitCode: 127,
      stdout: '',
      stderr: err instanceof Error ? err.message : String(err),
      errorCode: errno?.code,
    };
  }
};

/**
 * Builds the exact process environment each CLI harness adapter uses for auth and state.
 */
export async function buildHarnessAuthEnv(
  options: BuildHarnessAuthEnvOptions,
): Promise<NodeJS.ProcessEnv> {
  const baseEnv = options.baseEnv ?? process.env;
  const profileTrimmed = options.cliProfile?.trim() || undefined;
  const authSyncEnabled =
    (baseEnv.AGENTMESH_AUTH_SYNC ?? process.env.AGENTMESH_AUTH_SYNC) !== 'false';

  switch (options.harness) {
    case 'copilot': {
      const env = await isolateCopilotEnvironment({
        baseEnv,
        stateRoot: options.stateRoot,
        cliProfile: profileTrimmed,
      });
      const ghIsoDir = profileTrimmed
        ? path.join(
            options.stateRoot,
            'copilot',
            sanitizeProfileSegment(profileTrimmed),
            '.gh-iso',
          )
        : path.join(options.stateRoot, '.copilot-gh-iso');
      await fs.mkdir(ghIsoDir, { recursive: true });
      env.GH_CONFIG_DIR = ghIsoDir;
      return env;
    }

    case 'claude': {
      const env: NodeJS.ProcessEnv = { ...baseEnv };
      const vaultDir = authSyncEnabled
        ? await resolveVaultAuthDir(options.stateRoot, 'harness', 'claude', profileTrimmed)
        : null;
      if (vaultDir) {
        env.CLAUDE_CONFIG_DIR = vaultDir;
      } else if (profileTrimmed) {
        const profileDir = path.join(
          options.stateRoot,
          'claude',
          sanitizeProfileSegment(profileTrimmed),
        );
        await fs.mkdir(profileDir, { recursive: true });
        env.CLAUDE_CONFIG_DIR = profileDir;
      }
      return env;
    }

    case 'codex': {
      const env: NodeJS.ProcessEnv = { ...baseEnv };
      const vaultDir = authSyncEnabled
        ? await resolveVaultAuthDir(options.stateRoot, 'harness', 'codex', profileTrimmed)
        : null;
      if (vaultDir) {
        env.CODEX_HOME = vaultDir;
      } else if (profileTrimmed) {
        const profileDir = path.join(
          options.stateRoot,
          'codex',
          sanitizeProfileSegment(profileTrimmed),
        );
        await fs.mkdir(profileDir, { recursive: true });
        env.CODEX_HOME = profileDir;
      }
      return env;
    }

    case 'agy': {
      const env: NodeJS.ProcessEnv = { ...baseEnv };
      const vaultDir = authSyncEnabled
        ? await resolveVaultAuthDir(options.stateRoot, 'harness', 'agy', profileTrimmed)
        : null;
      if (vaultDir) {
        const xdgConfigHome = path.join(vaultDir, 'config');
        const isolatedHome = path.join(vaultDir, 'home');
        await fs.mkdir(xdgConfigHome, { recursive: true });
        await fs.mkdir(isolatedHome, { recursive: true });
        env.XDG_CONFIG_HOME = xdgConfigHome;
        env.HOME = isolatedHome;
        if (!env.ANTIGRAVITY_OAUTH_TOKEN) {
          try {
            const tok = (
              await fs.readFile(
                path.join(isolatedHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
                'utf8',
              )
            ).trim();
            if (tok) env.ANTIGRAVITY_OAUTH_TOKEN = tok;
          } catch {
            // ignore
          }
        }
      } else if (profileTrimmed) {
        const agyStateDir = path.join(
          options.stateRoot,
          'agy',
          sanitizeProfileSegment(profileTrimmed),
        );
        const xdgConfigHome = path.join(agyStateDir, 'config');
        const isolatedHome = path.join(agyStateDir, 'home');
        await fs.mkdir(xdgConfigHome, { recursive: true });
        await fs.mkdir(isolatedHome, { recursive: true });
        env.XDG_CONFIG_HOME = xdgConfigHome;
        env.HOME = isolatedHome;
      }
      return env;
    }

    default: {
      throw new Error(`Unsupported CLI harness: ${String(options.harness)}`);
    }
  }
}

/**
 * Returns an allowlisted interactive CLI login command + isolated environment for a harness.
 */
export interface BuildCliLoginLaunchSpecOptions extends BuildHarnessAuthEnvOptions {
  reauthenticate?: boolean;
  execFileImpl?: ExecFileFn;
  binaryOverrides?: Partial<Record<HarnessType, string>>;
}

export async function buildCliLoginLaunchSpec(
  options: BuildCliLoginLaunchSpecOptions,
): Promise<CliLoginLaunchSpec> {
  const env = await buildHarnessAuthEnv(options);
  const execFileImpl = options.execFileImpl ?? defaultExecFile;
  const binOverride = options.binaryOverrides?.[options.harness]?.trim() || undefined;

  switch (options.harness) {
    case 'agy': {
      delete env.ANTIGRAVITY_OAUTH_TOKEN;
      env.BROWSER = 'false';
      if (options.reauthenticate) {
        const home = env.HOME || env.USERPROFILE || os.homedir();
        const xdg = env.XDG_CONFIG_HOME || path.join(home, '.config');
        const pathsToClear = [
          path.join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
          path.join(xdg, 'antigravity', 'credential-user-scope'),
        ];
        if (!options.cliProfile?.trim()) {
          pathsToClear.push(
            path.join(options.stateRoot, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
            path.join(options.stateRoot, '.config', 'antigravity', 'credential-user-scope'),
          );
        }
        await Promise.all(
          pathsToClear.map((p) => fs.rm(p, { force: true }).catch(() => undefined)),
        );
      }
      const loginCwd = path.join(
        os.tmpdir(),
        `agentmesh-agy-login-${crypto.randomUUID().slice(0, 8)}`,
      );
      await fs.mkdir(loginCwd, { recursive: true });
      return {
        command: binOverride ?? 'agy',
        args: ['login', '--no-browser'],
        env,
        cwd: loginCwd,
        cleanup: async () => {
          await fs.rm(loginCwd, { recursive: true, force: true }).catch(() => undefined);
        },
      };
    }

    case 'copilot': {
      delete env.GH_TOKEN;
      delete env.GITHUB_TOKEN;
      delete env.COPILOT_GITHUB_TOKEN;
      delete env.COPILOT_OAUTH_TOKEN;
      delete env.AGENTMESH_COPILOT_OAUTH_TOKEN;

      if (options.reauthenticate && options.cliProfile?.trim() && env.COPILOT_HOME) {
        await fs
          .rm(path.join(env.COPILOT_HOME, 'oauth.token'), { force: true })
          .catch(() => undefined);
      }

      const tempGhDir = path.join(
        options.stateRoot,
        `.copilot-gh-iso-${crypto.randomUUID().slice(0, 8)}`,
      );
      await fs.mkdir(tempGhDir, { recursive: true });
      env.GH_CONFIG_DIR = tempGhDir;

      return {
        command: binOverride ?? 'copilot',
        args: ['login', '--device-code'],
        env,
        cleanup: async () => {
          await fs.rm(tempGhDir, { recursive: true, force: true }).catch(() => undefined);
        },
      };
    }

    case 'claude': {
      const claudeBin = binOverride ?? 'claude';
      if (options.reauthenticate) {
        await execFileImpl(claudeBin, ['auth', 'logout'], { env, timeoutMs: 5_000 }).catch(
          () => undefined,
        );
      }
      return {
        command: claudeBin,
        args: ['auth', 'login'],
        env,
      };
    }

    case 'codex': {
      const codexBin = binOverride ?? 'codex';
      if (options.reauthenticate) {
        await execFileImpl(codexBin, ['logout'], { env, timeoutMs: 5_000 }).catch(() => undefined);
      }
      return {
        command: codexBin,
        args: ['login', '--device-auth'],
        env,
      };
    }

    default:
      throw new Error(`Interactive CLI login is not allowlisted for harness "${String(options.harness)}"`);
  }
}

export interface TightenSensitiveDirPermissionsOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  execFn?: Win32AclExecFn;
}

async function tightenRegularFilesInDir(dirPath: string): Promise<void> {
  const entries = await fs.readdir(dirPath, { withFileTypes: true }).catch(() => null);
  if (!entries) return;
  for (const entry of entries) {
    if (!entry.isFile() || entry.isSymbolicLink()) continue;
    await fs.chmod(path.join(dirPath, entry.name), 0o600).catch(() => undefined);
  }
}

export async function tightenSensitiveDirPermissions(
  dirPath: string,
  options: TightenSensitiveDirPermissionsOptions = {},
): Promise<void> {
  const platform = options.platform ?? process.platform;
  if (platform === 'win32') {
    // `fs.chmod` is a no-op for NTFS ACLs on Windows: remove inherited ACLs
    // (SYSTEM/Administrators) with `icacls` so `aip.exe` accepts the credential
    // store instead of failing with "credential unsafe or unavailable storage".
    await tightenWin32DirAcl(dirPath, options);
    await tightenWin32DirAcl(path.join(dirPath, 'aip'), options);
    return;
  }
  await fs.chmod(dirPath, 0o700).catch(() => undefined);
  const base = path.basename(dirPath);
  if (base === 'aip' || base === '.aip') {
    await tightenRegularFilesInDir(dirPath);
  }
  const aipSub = path.join(dirPath, 'aip');
  await fs.chmod(aipSub, 0o700).catch(() => undefined);
  await tightenRegularFilesInDir(aipSub);
}

/**
 * Best-effort tightening of every directory that can hold `aip` credentials:
 * `~/.config` (with its `aip` subdirectory), `~/.aip`, `$XDG_CONFIG_HOME`
 * (when overridden to a companion vault dir), and on Windows `%APPDATA%\aip`.
 * Never throws.
 */
export async function tightenAipCredentialDirs(
  env: NodeJS.ProcessEnv = process.env,
  options: Omit<TightenSensitiveDirPermissionsOptions, 'env'> = {},
): Promise<void> {
  const homeDir = env.HOME || os.homedir();
  const defaultConfigDir = path.join(homeDir, '.config');
  await tightenSensitiveDirPermissions(defaultConfigDir, { ...options, env }).catch(
    () => undefined,
  );
  const xdgConfigHome = env.XDG_CONFIG_HOME?.trim();
  if (xdgConfigHome && path.resolve(xdgConfigHome) !== path.resolve(defaultConfigDir)) {
    await tightenSensitiveDirPermissions(xdgConfigHome, { ...options, env }).catch(
      () => undefined,
    );
  }
  await tightenSensitiveDirPermissions(path.join(homeDir, '.aip'), { ...options, env }).catch(
    () => undefined,
  );
  const appData = env.APPDATA?.trim();
  if (appData) {
    await tightenSensitiveDirPermissions(path.join(appData, 'aip'), { ...options, env }).catch(
      () => undefined,
    );
  }
}

function isTransientBinArtifact(fileName: string): boolean {
  return (
    fileName.endsWith('.old') ||
    fileName.endsWith('.new') ||
    fileName.endsWith('.tmp') ||
    fileName.includes('.tmp.')
  );
}

async function syncTreeIncremental(
  srcRoot: string,
  dstRoot: string,
  options: { topDir?: string; isExec?: boolean } = {},
): Promise<void> {
  const isExec = options.isExec === true;
  const topDir = options.topDir ?? '';

  const walk = async (curSrcDir: string, curDstDir: string, relDir: string): Promise<void> => {
    let entries: fsSync.Dirent[];
    try {
      entries = await fs.readdir(curSrcDir, { withFileTypes: true });
    } catch {
      return;
    }

    await fs
      .mkdir(curDstDir, {
        recursive: true,
        ...(process.platform !== 'win32' && !isExec ? { mode: 0o700 } : {}),
      })
      .catch(() => undefined);

    for (const entry of entries) {
      const srcPath = path.join(curSrcDir, entry.name);
      const dstPath = path.join(curDstDir, entry.name);

      let srcStat: fsSync.Stats;
      try {
        srcStat = await fs.lstat(srcPath);
      } catch {
        continue;
      }
      if (srcStat.isSymbolicLink()) {
        continue;
      }

      if (srcStat.isDirectory()) {
        if (SYNC_SKIP_DIR_NAMES.has(entry.name)) {
          continue;
        }
        const nextRelDir = relDir ? `${relDir}/${entry.name}` : entry.name;
        await walk(srcPath, dstPath, nextRelDir);
        continue;
      }

      if (!srcStat.isFile()) {
        continue;
      }
      if (entry.name.includes('.tmp.')) {
        continue;
      }
      if (isExec && isTransientBinArtifact(entry.name)) {
        continue;
      }

      try {
        const dstStat = await fs.lstat(dstPath);
        if (dstStat.isSymbolicLink()) {
          continue;
        }
        if (
          dstStat.isFile() &&
          dstStat.size === srcStat.size &&
          Math.trunc(dstStat.mtimeMs / 1000) === Math.trunc(srcStat.mtimeMs / 1000)
        ) {
          continue;
        }
      } catch {
        // Destination does not exist yet
      }

      const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
      const homeRelPath = topDir ? path.posix.join(topDir, relPath) : relPath;
      let data: Buffer | null = null;
      if (!isExec && isAipSessionRelativePath(homeRelPath)) {
        try {
          data = await fs.readFile(srcPath);
        } catch {
          continue;
        }
        if (!validateAipSessionJson(data).valid) {
          continue;
        }
      }

      const tmpPath = `${dstPath}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
      try {
        if (data !== null) {
          await fs.writeFile(
            tmpPath,
            data,
            process.platform !== 'win32' ? { mode: 0o600 } : undefined,
          );
        } else {
          await fs.copyFile(srcPath, tmpPath);
        }
        await fs.utimes(tmpPath, srcStat.atime, srcStat.mtime).catch(() => undefined);
        if (process.platform !== 'win32') {
          await fs.chmod(tmpPath, isExec ? 0o755 : 0o600).catch(() => undefined);
        }
        await fs.rename(tmpPath, dstPath);
      } catch {
        await fs.rm(tmpPath, { force: true }).catch(() => undefined);
      }
    }
  };

  await walk(srcRoot, dstRoot, '');

  if (isExec) {
    const dstEntries = await fs.readdir(dstRoot, { withFileTypes: true }).catch(() => null);
    if (dstEntries) {
      for (const entry of dstEntries) {
        if (!entry.name.endsWith('.old')) continue;
        const full = path.join(dstRoot, entry.name);
        const st = await fs.lstat(full).catch(() => null);
        if (st?.isFile() && !st.isSymbolicLink()) {
          await fs.rm(full, { force: true }).catch(() => undefined);
        }
      }
    }
  }
}

/**
 * Best-effort copy of CLI auth state from `$HOME/.{gemini,copilot,claude,codex,config}`
 * into `stateRoot`, skipping ephemeral `antigravity-cli/{log,crashes,cache}` directories.
 * `sourceHome` defaults to the current user's home directory (the runner image runs as
 * the non-root `node` user with HOME=/home/node). Safely no-ops if `sourceHome` does
 * not exist (e.g. local dev/tests).
 */
export async function syncCliAuthState(
  stateRoot: string,
  sourceHome = process.env.HOME || os.homedir(),
  extraStateDirs?: readonly string[],
): Promise<void> {
  const resolvedSource = path.resolve(sourceHome);
  const resolvedState = path.resolve(stateRoot);
  if (resolvedSource === resolvedState) {
    return;
  }

  const rootStat = await fs.stat(resolvedSource).catch(() => null);
  if (!rootStat || !rootStat.isDirectory()) {
    return;
  }

  await fs.mkdir(resolvedState, { recursive: true }).catch(() => undefined);

  const dirsToSync = new Set<string>(SYNC_AUTH_DIRS);
  for (const dir of sanitizeStateDirs(extraStateDirs)) {
    dirsToSync.add(dir);
  }

  for (const dir of dirsToSync) {
    const srcDir = path.join(resolvedSource, dir);
    const srcStat = await fs.stat(srcDir).catch(() => null);
    if (!srcStat || !srcStat.isDirectory()) {
      continue;
    }

    const dstDir = path.join(resolvedState, dir);
    try {
      await syncTreeIncremental(srcDir, dstDir, { topDir: dir, isExec: false });
      await tightenSensitiveDirPermissions(dstDir);
    } catch {
      // Best-effort sync; ignore individual permission or race errors
    }
  }

  // Also sync ~/.local/bin into stateRoot/.local/bin so DB-installed companion binaries persist
  const srcBinDir = path.join(resolvedSource, '.local', 'bin');
  const srcBinStat = await fs.stat(srcBinDir).catch(() => null);
  if (srcBinStat?.isDirectory()) {
    const dstBinDir = path.join(resolvedState, '.local', 'bin');
    try {
      await syncTreeIncremental(srcBinDir, dstBinDir, { isExec: true });
    } catch {
      // Best-effort sync
    }
  }
}

/**
 * Restores dynamic companion dotdirs from `stateRoot/<dir>` into `targetHome/<dir>`.
 * `targetHome` defaults to the current user's home directory (the runner image runs as
 * the non-root `node` user with HOME=/home/node).
 */
export async function restoreExtraStateDirs(
  stateRoot: string,
  extraStateDirs?: readonly string[],
  targetHome = process.env.HOME || os.homedir(),
): Promise<void> {
  const dirs = sanitizeStateDirs(extraStateDirs);
  if (dirs.length === 0) return;

  const resolvedState = path.resolve(stateRoot);
  const resolvedTarget = path.resolve(targetHome);
  if (resolvedState === resolvedTarget) return;

  const targetStat = await fs.stat(resolvedTarget).catch(() => null);
  if (!targetStat || !targetStat.isDirectory()) return;

  for (const dir of dirs) {
    const srcDir = path.join(resolvedState, dir);
    const srcStat = await fs.stat(srcDir).catch(() => null);
    if (!srcStat || !srcStat.isDirectory()) continue;

    const dstDir = path.join(resolvedTarget, dir);
    try {
      await fs.mkdir(dstDir, { recursive: true, mode: 0o700 });
      await fs.cp(srcDir, dstDir, { recursive: true, force: false });
      await tightenSensitiveDirPermissions(dstDir);
    } catch {
      // Best-effort restore
    }
  }
}

function tryParseJson(text: string): unknown | null {
  const trimmed = stripAnsi(text).trim();
  if (!trimmed) {
    return null;
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    // Try extracting the outermost JSON object or array
    const firstBrace = trimmed.indexOf('{');
    const lastBrace = trimmed.lastIndexOf('}');
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      try {
        return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
      } catch {
        // Fall through
      }
    }
    const firstBracket = trimmed.indexOf('[');
    const lastBracket = trimmed.lastIndexOf(']');
    if (firstBracket >= 0 && lastBracket > firstBracket) {
      try {
        return JSON.parse(trimmed.slice(firstBracket, lastBracket + 1));
      } catch {
        // Fall through
      }
    }
    return null;
  }
}

function findSupportedCopilotTokenInObject(
  value: unknown,
  insideTokenKey = false,
): string | null {
  if (typeof value === 'string') {
    return insideTokenKey && isSupportedCopilotToken(value) ? value.trim() : null;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findSupportedCopilotTokenInObject(item, insideTokenKey);
      if (found) return found;
    }
    return null;
  }
  const rec = asRecord(value);
  if (!rec) {
    return null;
  }
  for (const [key, val] of Object.entries(rec)) {
    const keyLooksLikeToken = /token/i.test(key);
    if (typeof val === 'string') {
      if ((insideTokenKey || keyLooksLikeToken) && isSupportedCopilotToken(val)) {
        return val.trim();
      }
    } else if (val && typeof val === 'object') {
      const found = findSupportedCopilotTokenInObject(val, insideTokenKey || keyLooksLikeToken);
      if (found) return found;
    }
  }
  return null;
}

function stripJsoncLineComments(raw: string): string {
  return raw.replace(/^\s*\/\/.*$/gm, '');
}

interface StoredCopilotAuthInfo {
  source: string;
  token: string;
  login?: string;
}

async function findStoredCopilotOAuth(copilotHome: string): Promise<StoredCopilotAuthInfo | null> {
  const tokenPath = path.join(copilotHome, 'oauth.token');
  try {
    const raw = (await fs.readFile(tokenPath, 'utf8')).trim();
    if (isSupportedCopilotToken(raw)) {
      return { source: 'oauth.token', token: raw };
    }
  } catch {
    // Not present
  }

  for (const filename of ['config.json', 'apps.json', 'hosts.json']) {
    const filePath = path.join(copilotHome, filename);
    try {
      const raw = await fs.readFile(filePath, 'utf8');
      const parsed = JSON.parse(stripJsoncLineComments(raw));
      const token = findSupportedCopilotTokenInObject(parsed);
      if (token) {
        const rec = asRecord(parsed);
        const lastUser = asRecord(rec?.lastLoggedInUser);
        const login = asNonEmptyString(lastUser?.login);
        return { source: filename, token, ...(login ? { login } : {}) };
      }
    } catch {
      // Missing or unparseable
    }
  }

  return null;
}

export async function findStoredCopilotToken(copilotHome: string): Promise<string | null> {
  const info = await findStoredCopilotOAuth(copilotHome);
  return info?.token ?? null;
}

function mentionsSignInRequired(text: string): boolean {
  return /please\s+sign\s+in|not\s+signed\s+in|sign\s+in\s+required|not\s+logged\s+in|login\s+required|unauthorized|unauthenticated|re-?authentication\s+required|authentication\s+required/i.test(
    stripAnsi(text),
  );
}

async function checkSingleHarnessAuth(
  harness: HarnessType,
  options: {
    cliProfile?: string | null;
    stateRoot: string;
    baseEnv: NodeJS.ProcessEnv;
    execFileImpl: ExecFileFn;
    homeDir?: string;
    binaryOverride?: string;
  },
): Promise<CliHarnessAuthStatus> {
  const cliProfile = options.cliProfile?.trim() || null;
  const env = await buildHarnessAuthEnv({
    harness,
    cliProfile,
    stateRoot: options.stateRoot,
    baseEnv: options.baseEnv,
  });
  const harnessBin = options.binaryOverride?.trim() || harness;

  if (harness === 'claude') {
    const res = await options.execFileImpl(harnessBin, ['auth', 'status'], {
      env,
      timeoutMs: 10_000,
    });
    if (res.errorCode === 'ENOENT') {
      return {
        harness,
        available: false,
        authenticated: false,
        authMethod: null,
        detail: 'claude CLI not found on PATH',
        cliProfile,
      };
    }

    const parsed = asRecord(tryParseJson(res.stdout));
    if (parsed && typeof parsed.loggedIn === 'boolean') {
      const authMethod = asNonEmptyString(parsed.authMethod) ?? null;
      const extra = [
        authMethod,
        asNonEmptyString(parsed.subscriptionType),
        asNonEmptyString(parsed.email),
      ]
        .filter(Boolean)
        .join(' · ');
      return {
        harness,
        available: true,
        authenticated: parsed.loggedIn,
        authMethod,
        detail: parsed.loggedIn ? extra || 'Authenticated' : 'Not logged in',
        cliProfile,
      };
    }

    const combined = stripAnsi(res.stdout || res.stderr).trim();
    const authenticated = res.exitCode === 0 && !mentionsSignInRequired(combined);
    return {
      harness,
      available: true,
      authenticated,
      authMethod: null,
      detail: combined || (authenticated ? 'Authenticated' : 'Not logged in'),
      cliProfile,
    };
  }

  if (harness === 'codex') {
    const res = await options.execFileImpl(harnessBin, ['login', 'status'], {
      env,
      timeoutMs: 10_000,
    });
    if (res.errorCode === 'ENOENT') {
      return {
        harness,
        available: false,
        authenticated: false,
        authMethod: null,
        detail: 'codex CLI not found on PATH',
        cliProfile,
      };
    }

    const detail = stripAnsi(res.stdout || res.stderr).trim() || null;
    const authenticated = res.exitCode === 0 && !mentionsSignInRequired(res.stdout);
    let authMethod: string | null = null;
    if (authenticated) {
      if (detail && /chatgpt/i.test(detail)) {
        authMethod = 'chatgpt';
      } else if (detail && /api[\s_-]?key/i.test(detail)) {
        authMethod = 'api_key';
      } else {
        authMethod = 'oauth';
      }
    }
    return {
      harness,
      available: true,
      authenticated,
      authMethod,
      detail,
      cliProfile,
    };
  }

  if (harness === 'copilot') {
    const ver = await options.execFileImpl(harnessBin, ['--version'], {
      env,
      timeoutMs: 5_000,
    });
    const available = ver.errorCode !== 'ENOENT';
    const versionText = available
      ? stripAnsi(ver.stdout || ver.stderr)
          .split(/\r?\n/)
          .map((l) => l.trim())
          .find((l) => l.length > 0) ?? null
      : null;
    const withVersion = (msg: string) => (versionText ? `${msg} · ${versionText}` : msg);

    if (isSupportedCopilotToken(env.COPILOT_GITHUB_TOKEN)) {
      return {
        harness,
        available,
        authenticated: true,
        authMethod: 'oauth_token',
        detail: withVersion('Authenticated via Copilot OAuth token'),
        cliProfile,
      };
    }

    const home = env.HOME || env.USERPROFILE || options.homeDir || os.homedir();
    const copilotHome = env.COPILOT_HOME || path.join(home, '.copilot');
    const storedAuth = await findStoredCopilotOAuth(copilotHome);
    if (storedAuth) {
      return {
        harness,
        available,
        authenticated: true,
        authMethod: 'oauth_file',
        detail: withVersion(
          storedAuth.login
            ? `Signed in as ${storedAuth.login}`
            : `Authenticated via ${storedAuth.source}`,
        ),
        cliProfile,
      };
    }

    // On OS-keyring platforms (e.g. Windows Credential Manager, macOS Keychain),
    // Copilot CLI writes config.json with lastLoggedInUser/logged_in_users without
    // a plaintext token on disk.
    const accountLogin = await readCopilotActiveAccount(copilotHome);
    if (accountLogin) {
      return {
        harness,
        available,
        authenticated: true,
        authMethod: 'keyring',
        detail: withVersion(`Signed in as ${accountLogin} (OS keyring)`),
        cliProfile,
      };
    }

    return {
      harness,
      available,
      authenticated: false,
      authMethod: null,
      detail: available ? withVersion('Not signed in') : 'copilot CLI not found on PATH',
      cliProfile,
    };
  }

  // harness === 'agy'
  const home = env.HOME || env.USERPROFILE || options.homeDir || os.homedir();
  const envToken = asNonEmptyString(env.ANTIGRAVITY_OAUTH_TOKEN);
  let hasTokenFile = false;
  if (!envToken) {
    const tokenPath = path.join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
    try {
      const content = (await fs.readFile(tokenPath, 'utf8')).trim();
      hasTokenFile = content.length > 0;
    } catch {
      hasTokenFile = false;
    }
  }

  if (envToken || hasTokenFile) {
    const ver = await options.execFileImpl(harnessBin, ['--version'], {
      env,
      timeoutMs: 5_000,
    });
    return {
      harness,
      available: ver.errorCode !== 'ENOENT',
      authenticated: true,
      authMethod: envToken ? 'oauth_env' : 'oauth_file',
      detail: envToken
        ? 'Authenticated via ANTIGRAVITY_OAUTH_TOKEN'
        : 'Authenticated via antigravity-oauth-token',
      cliProfile,
    };
  }

  const res = await options.execFileImpl(harnessBin, ['models'], {
    env,
    timeoutMs: 10_000,
  });
  if (res.errorCode === 'ENOENT') {
    return {
      harness,
      available: false,
      authenticated: false,
      authMethod: null,
      detail: 'agy CLI not found on PATH',
      cliProfile,
    };
  }

  const combined = `${res.stdout}\n${res.stderr}`;
  const signInNeeded = mentionsSignInRequired(combined);
  const authenticated = res.exitCode === 0 && !signInNeeded;
  return {
    harness,
    available: true,
    authenticated,
    authMethod: authenticated ? 'oauth' : null,
    detail: authenticated
      ? 'Authenticated via agy CLI'
      : stripAnsi(res.stderr || res.stdout).trim() || 'Please sign in',
    cliProfile,
  };
}

export interface BuildCompanionLoginLaunchSpecOptions {
  loginCommand?: readonly string[];
  resolvedBinary?: string;
  baseEnv?: NodeJS.ProcessEnv;
}

export interface CheckCompanionAuthStatusOptions {
  id?: string;
  source?: 'db' | 'helm';
  binary?: string;
  installConfigured?: boolean;
  companionName?: string;
  loginCommand?: readonly string[];
  authCheckCommand?: readonly string[];
  baseEnv?: NodeJS.ProcessEnv;
  execFileImpl?: ExecFileFn;
}

export interface InstallCompanionOptions {
  name: string;
  binary: string;
  installCommand?: string | null;
  installCommandWindows?: string | null;
  stateRoot: string;
  stateDirs?: readonly string[];
  baseEnv?: NodeJS.ProcessEnv;
  homeDir?: string;
  platform?: NodeJS.Platform;
  timeoutMs?: number;
  execFileImpl?: ExecFileFn;
  findExecutableImpl?: FindExecutableFn;
}

export interface InstallCompanionResult {
  ok: boolean;
  skipped?: boolean;
  unreachable?: boolean;
  exitCode: number;
  output: string;
  error?: string;
}

const MAX_COMPANION_DETAIL_CHARS = 500;

function formatCompanionDetail(stdout: string, stderr: string): string | undefined {
  const combined = stripAnsi(`${stdout}\n${stderr}`)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join('\n')
    .trim();
  if (!combined) return undefined;
  return combined.length > MAX_COMPANION_DETAIL_CHARS
    ? `${combined.slice(0, MAX_COMPANION_DETAIL_CHARS - 1)}…`
    : combined;
}

/**
 * Installs or updates a DB-managed CLI companion binary using its configured
 * platform install command (PowerShell on Windows, bash on POSIX), then persists
 * `~/.local/bin` and configured dotdirs into `stateRoot` (or refreshes Windows
 * registry PATH).
 */
export async function installCompanion(
  options: InstallCompanionOptions,
): Promise<InstallCompanionResult> {
  const platform = options.platform ?? process.platform;
  const homeDir =
    options.homeDir ??
    options.baseEnv?.HOME ??
    options.baseEnv?.USERPROFILE ??
    os.homedir();
  const pathImpl = platform === 'win32' ? path.win32 : path.posix;
  const delim = platform === 'win32' ? ';' : ':';
  const localBin = pathImpl.join(homeDir, '.local', 'bin');
  const sourceEnv = options.baseEnv ?? process.env;
  const pathKey = Object.keys(sourceEnv).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
  const existingPath = sourceEnv[pathKey] ?? '';
  const parts = existingPath.split(delim).filter(Boolean);
  const hasLocalBin = parts.some((p) =>
    platform === 'win32' ? p.toLowerCase() === localBin.toLowerCase() : p === localBin,
  );
  const mergedPath = hasLocalBin ? existingPath : [localBin, ...parts].join(delim);

  const env: NodeJS.ProcessEnv = {
    ...sourceEnv,
    ...(platform === 'win32' ? { USERPROFILE: homeDir } : { HOME: homeDir }),
    [pathKey]: mergedPath,
  };

  const execFileImpl = options.execFileImpl ?? defaultExecFile;
  const findExecutableImpl = options.findExecutableImpl ?? findExecutableInPath;
  const timeoutMs = options.timeoutMs ?? 90_000;
  const posixCmd = options.installCommand?.trim() || null;
  const winCmd = options.installCommandWindows?.trim() || null;

  let res: ExecFileResult;
  if (platform === 'win32') {
    if (winCmd) {
      res = await execFileImpl(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', winCmd],
        { env, timeoutMs },
      );
    } else if (posixCmd) {
      const bashPath = await findExecutableImpl('bash', { baseEnv: env, platform });
      if (!bashPath) {
        return {
          ok: false,
          skipped: true,
          exitCode: 0,
          output: '',
          error: 'No Windows install command configured and bash was not found on PATH',
        };
      }
      res = await execFileImpl(bashPath, ['-lc', posixCmd], { env, timeoutMs });
    } else {
      return {
        ok: false,
        skipped: true,
        exitCode: 0,
        output: '',
        error: 'No install command configured',
      };
    }
  } else {
    if (!posixCmd) {
      return {
        ok: false,
        skipped: true,
        exitCode: 0,
        output: '',
        error: 'No Linux/macOS install command configured for this companion',
      };
    }
    res = await execFileImpl('bash', ['-lc', posixCmd], { env, timeoutMs });
  }

  const output = stripAnsi(`${res.stdout}${res.stderr ? `\n${res.stderr}` : ''}`).trim();
  const ok = res.exitCode === 0;

  if (ok) {
    if (platform !== 'win32') {
      await syncCliAuthState(options.stateRoot, homeDir, options.stateDirs).catch(() => undefined);
    } else if (!options.execFileImpl) {
      clearWindowsRegistryPathCache();
      await hydrateProcessPathFromWindowsRegistry(process.env).catch(() => undefined);
    }
  }

  const classification = ok
    ? { unreachable: false }
    : classifyInstallFailure(res.exitCode, res.stdout, res.stderr, res.errorCode);

  return {
    ok,
    ...(classification.unreachable ? { unreachable: true } : {}),
    exitCode: res.exitCode,
    output: output.length > 4000 ? output.slice(output.length - 4000) : output,
    ...(ok
      ? {}
      : {
          error: classification.unreachable
            ? `${classification.reason ?? 'Host unreachable'} (exit ${res.exitCode})`
            : `Install exited with code ${res.exitCode}`,
        }),
  };
}

/**
 * Builds a PTY launch specification for a runner-configured companion login command
 * (e.g. `COMPANION_LOGIN_COMMAND="aip login"`). Never accepts client-supplied commands.
 */
export function buildCompanionLoginLaunchSpec(
  options: BuildCompanionLoginLaunchSpecOptions,
): CliLoginLaunchSpec {
  const tokens = options.loginCommand;
  if (!tokens || tokens.length === 0) {
    throw new Error('Companion login command is not configured');
  }
  for (const token of tokens) {
    if (!isValidCommandToken(token)) {
      throw new Error(`Invalid companion login command token "${token}"`);
    }
  }
  const [command, ...args] = tokens;
  return {
    command: options.resolvedBinary?.trim() || command!,
    args,
    env: { ...(options.baseEnv ?? process.env) },
  };
}

async function isBinaryInPath(binary: string, baseEnv: NodeJS.ProcessEnv): Promise<boolean> {
  return Boolean(await findExecutableInPath(binary, { baseEnv }));
}

/**
 * Checks whether the configured companion binary is available and (if
 * `COMPANION_AUTH_CHECK_COMMAND` is configured) whether it is authenticated.
 * Returns `authenticated: null` when no auth check command is configured.
 */
export async function checkCompanionAuthStatus(
  options: CheckCompanionAuthStatusOptions,
): Promise<CompanionAuthStatus | null> {
  const loginCommand = options.loginCommand;
  const authCheckCommand = options.authCheckCommand;

  if (
    !options.binary &&
    (!loginCommand || loginCommand.length === 0) &&
    (!authCheckCommand || authCheckCommand.length === 0)
  ) {
    return null;
  }

  const baseEnv = options.baseEnv ?? process.env;
  const primaryBin = options.binary ?? loginCommand?.[0] ?? authCheckCommand?.[0]!;
  const name = options.companionName?.trim() || path.basename(primaryBin);
  const meta = {
    ...(options.id ? { id: options.id } : {}),
    ...(options.source ? { source: options.source } : {}),
    binary: primaryBin,
    ...(options.installConfigured !== undefined
      ? { installConfigured: options.installConfigured }
      : {}),
  };

  if (authCheckCommand && authCheckCommand.length > 0) {
    for (const token of authCheckCommand) {
      if (!isValidCommandToken(token)) {
        return {
          ...meta,
          configured: true,
          name,
          available: false,
          authenticated: false,
          detail: `Invalid companion auth check token "${token}"`,
        };
      }
    }

    const execFileImpl = options.execFileImpl ?? defaultExecFile;
    await tightenAipCredentialDirs(baseEnv);
    const resolvedAuthBin =
      (await findExecutableInPath(authCheckCommand[0]!, { baseEnv })) ??
      authCheckCommand[0]!;
    const res = await execFileImpl(resolvedAuthBin, authCheckCommand.slice(1), {
      env: baseEnv,
      timeoutMs: 8_000,
    });
    if (res.errorCode === 'ENOENT' || res.exitCode === 127) {
      return {
        ...meta,
        configured: true,
        name,
        available: false,
        authenticated: false,
        detail: `${name} binary not found in PATH`,
      };
    }

    const combinedDetail = formatCompanionDetail(res.stdout, res.stderr);
    return {
      ...meta,
      configured: true,
      name,
      available: true,
      authenticated: res.exitCode === 0,
      detail: combinedDetail || (res.exitCode === 0 ? 'Authenticated' : 'Not authenticated'),
    };
  }

  let available = await isBinaryInPath(primaryBin, baseEnv);
  if (!available && options.execFileImpl) {
    const resolvedPrimary =
      (await findExecutableInPath(primaryBin, { baseEnv })) ?? primaryBin;
    const probe = await options.execFileImpl(resolvedPrimary, ['--version'], {
      env: baseEnv,
      timeoutMs: 3_000,
    });
    available = probe.errorCode !== 'ENOENT' && probe.exitCode !== 127;
  }

  return {
    ...meta,
    configured: true,
    name,
    available,
    authenticated: null,
    detail: available
      ? 'Companion login configured'
      : `${name} binary not found in PATH`,
  };
}

export async function isCompanionBinaryAvailable(
  binary: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  return isBinaryInPath(binary, baseEnv);
}

export async function checkCompanionsAuthStatus(options: {
  dbCompanions?: readonly CompanionProbeSpec[];
  allowDbCompanions?: boolean;
  stateRoot?: string;
  baseEnv?: NodeJS.ProcessEnv;
  execFileImpl?: ExecFileFn;
}): Promise<CompanionAuthStatus[]> {
  const results: CompanionAuthStatus[] = [];

  if (options.allowDbCompanions !== false && options.dbCompanions && options.dbCompanions.length > 0) {
    const dbStatuses = await Promise.all(
      options.dbCompanions.map(async (spec) => {
        const compEnv = options.stateRoot
          ? await buildCompanionVaultEnv(
              options.stateRoot,
              [spec.id, spec.binary, spec.name],
              options.baseEnv ?? process.env,
            )
          : options.baseEnv;
        return checkCompanionAuthStatus({
          id: spec.id,
          source: 'db',
          binary: spec.binary,
          installConfigured: Boolean(
            spec.installCommand?.trim() || spec.installCommandWindows?.trim(),
          ),
          companionName: spec.name,
          loginCommand: spec.loginCommand,
          authCheckCommand: spec.authCheckCommand,
          baseEnv: compEnv,
          execFileImpl: options.execFileImpl,
        });
      }),
    );
    for (const status of dbStatuses) {
      if (status) {
        results.push(status);
      }
    }
  }

  return results;
}

/**
 * Checks CLI installation and authentication status across the requested harnesses
 * (defaults to all 4 harnesses).
 */
export async function checkCliAuthStatus(
  options: CheckCliAuthStatusOptions,
): Promise<CliHarnessAuthStatus[]> {
  const harnesses =
    options.harnesses && options.harnesses.length > 0
      ? options.harnesses
      : HarnessTypeSchema.options;
  const baseEnv = options.baseEnv ?? process.env;
  const execFileImpl = options.execFileImpl ?? defaultExecFile;

  return Promise.all(
    harnesses.map((harness) =>
      checkSingleHarnessAuth(harness, {
        cliProfile: options.cliProfile,
        stateRoot: options.stateRoot,
        baseEnv,
        execFileImpl,
        homeDir: options.homeDir,
        binaryOverride: options.binaryOverrides?.[harness],
      }),
    ),
  );
}

/**
 * Parses OpenAI/OpenRouter/Anthropic (`{ data: [...] }`) or Ollama (`{ models: [...] }`)
 * model listing JSON payloads.
 */
export function parseApiModelsPayload(payload: unknown): DiscoveredModel[] {
  const root = asRecord(payload);
  const out: DiscoveredModel[] = [];

  const pushEntry = (item: unknown) => {
    if (typeof item === 'string') {
      const id = item.trim();
      if (id) {
        out.push({ id, displayName: null, description: null, source: 'api' });
      }
      return;
    }
    const rec = asRecord(item);
    if (!rec) {
      return;
    }
    const id =
      asNonEmptyString(rec.id) ??
      asNonEmptyString(rec.model) ??
      asNonEmptyString(rec.name) ??
      asNonEmptyString(rec.slug);
    if (!id) {
      return;
    }
    const displayName =
      asNonEmptyString(rec.display_name) ??
      asNonEmptyString(rec.displayName) ??
      asNonEmptyString(rec.name) ??
      null;
    const description = asNonEmptyString(rec.description) ?? null;
    const contextWindowTokens = extractContextWindowTokens(rec);
    out.push({
      id,
      displayName,
      description,
      source: 'api',
      ...(contextWindowTokens !== null ? { contextWindowTokens } : {}),
    });
  };

  if (Array.isArray(payload)) {
    for (const item of payload) {
      pushEntry(item);
    }
    return deduplicateModels(out);
  }

  if (!root) {
    return [];
  }

  if (Array.isArray(root.data)) {
    for (const item of root.data) {
      pushEntry(item);
    }
  }
  if (Array.isArray(root.models)) {
    for (const item of root.models) {
      pushEntry(item);
    }
  }

  return deduplicateModels(out);
}

function buildCustomBaseUrlCandidates(baseUrl: string): string[] {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  if (/\/models$/i.test(trimmed) || /\/api\/tags$/i.test(trimmed)) {
    return [trimmed];
  }
  const candidates: string[] = [];
  if (isOpenRouterBaseUrl(trimmed) && !/\/v1$/i.test(trimmed)) {
    candidates.push(`${trimmed}/v1/models`);
  }
  candidates.push(`${trimmed}/models`);
  if (!/\/v1$/i.test(trimmed)) {
    candidates.push(`${trimmed}/v1/models`);
  }
  const rootBase = trimmed.replace(/\/(v1|anthropic)$/i, '');
  candidates.push(`${rootBase}/api/tags`);
  return Array.from(new Set(candidates));
}

async function discoverModelsFromBaseUrl(
  baseUrl: string,
  apiKey: string | null | undefined,
  fetchImpl: typeof fetch,
): Promise<DiscoverCliModelsResult> {
  const candidates = buildCustomBaseUrlCandidates(baseUrl);
  const headers: Record<string, string> = {
    Accept: 'application/json',
  };
  const trimmedKey = apiKey?.trim();
  if (trimmedKey) {
    headers.Authorization = `Bearer ${trimmedKey}`;
    headers['x-api-key'] = trimmedKey;
  }

  let authFailed = false;
  let lastDetail: string | undefined;

  for (const url of candidates) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort('Model discovery timeout'), 10_000);
    try {
      const response = await fetchImpl(url, {
        method: 'GET',
        headers,
        signal: controller.signal,
      });
      clearTimeout(timer);

      if (response.status === 401 || response.status === 403) {
        authFailed = true;
        lastDetail = `Authentication failed at ${url} (HTTP ${response.status})`;
        continue;
      }

      if (!response.ok) {
        lastDetail = `Endpoint ${url} returned HTTP ${response.status}`;
        continue;
      }

      const payload = await response.json().catch(() => null);
      const models = parseApiModelsPayload(payload);
      if (models.length > 0) {
        return {
          models,
          requiresAuth: false,
          detail: `Discovered ${models.length} model(s) from ${url}`,
        };
      }
      lastDetail = `Endpoint ${url} returned no models`;
    } catch (err) {
      clearTimeout(timer);
      lastDetail = `Failed to reach ${url}: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  return {
    models: [],
    requiresAuth: authFailed,
    detail: lastDetail ?? 'Failed to discover models from base URL',
  };
}

const IGNORED_AGY_TOKENS = new Set([
  'model',
  'models',
  'id',
  'name',
  'slug',
  'available',
  'fetching',
  'loading',
  'description',
  'provider',
  'status',
  'total',
  'none',
  'error',
  'warning',
]);

/**
 * Parses `agy models` output (either JSON array/object or line-based table/list).
 */
export function parseAgyModelsOutput(stdout: string): DiscoveredModel[] {
  const clean = stripAnsi(stdout).trim();
  if (!clean) {
    return [];
  }

  const parsedJson = tryParseJson(clean);
  if (parsedJson !== null) {
    const out: DiscoveredModel[] = [];
    const items = Array.isArray(parsedJson)
      ? parsedJson
      : Array.isArray(asRecord(parsedJson)?.models)
        ? (asRecord(parsedJson)!.models as unknown[])
        : Array.isArray(asRecord(parsedJson)?.data)
          ? (asRecord(parsedJson)!.data as unknown[])
          : [];

    for (const item of items) {
      if (typeof item === 'string' && item.trim()) {
        out.push({ id: item.trim(), displayName: null, description: null, source: 'cli' });
      } else {
        const rec = asRecord(item);
        if (!rec) continue;
        const id =
          asNonEmptyString(rec.id) ??
          asNonEmptyString(rec.slug) ??
          asNonEmptyString(rec.model) ??
          asNonEmptyString(rec.name);
        if (!id) continue;
        const contextWindowTokens = extractContextWindowTokens(rec);
        out.push({
          id,
          displayName:
            asNonEmptyString(rec.display_name) ??
            asNonEmptyString(rec.displayName) ??
            asNonEmptyString(rec.name) ??
            null,
          description: asNonEmptyString(rec.description) ?? null,
          source: 'cli',
          ...(contextWindowTokens !== null ? { contextWindowTokens } : {}),
        });
      }
    }
    if (out.length > 0) {
      return deduplicateModels(out);
    }
  }

  const out: DiscoveredModel[] = [];
  for (const rawLine of clean.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line) continue;

    // Skip status/spinner/header/divider lines
    if (
      /^(fetching|loading|available\s+models|models\s*:|run\s+|use\s+|note\s*:|tip\s*:)/i.test(
        line,
      ) ||
      /^[-=─━+|:\s]+$/.test(line)
    ) {
      continue;
    }

    // Pipe-delimited markdown/table row: `| gemini-2.5-pro | Gemini 2.5 Pro | ... |`
    if (line.includes('|')) {
      const cells = line
        .split('|')
        .map((c) => c.trim())
        .filter((c) => c.length > 0);
      if (cells.length === 0) continue;
      const first = cells[0]!.replace(/^`|`$/g, '');
      if (
        !first ||
        IGNORED_AGY_TOKENS.has(first.toLowerCase()) ||
        !/^[a-z0-9][a-z0-9._:/-]{1,}$/i.test(first) ||
        !/[a-z]/i.test(first)
      ) {
        continue;
      }
      out.push({
        id: first,
        displayName: cells[1] ?? null,
        description: cells[2] ?? null,
        source: 'cli',
      });
      continue;
    }

    // Strip leading bullets or numbering (`- `, `* `, `• `, `1. `)
    line = line.replace(/^(?:[-*•▸→]|\d+[.)])\s+/, '').trim();
    if (!line) continue;

    // Multi-space or tab separated columns: `gemini-2.5-pro    Gemini 2.5 Pro    Fast reasoning`
    const columns = line.split(/\t+|\s{2,}/).map((c) => c.trim()).filter(Boolean);
    if (columns.length >= 2) {
      const candidate = columns[0]!.replace(/^`|`$/g, '');
      if (
        !IGNORED_AGY_TOKENS.has(candidate.toLowerCase()) &&
        /^[a-z0-9][a-z0-9._:/-]{1,}$/i.test(candidate) &&
        /[a-z]/i.test(candidate)
      ) {
        out.push({
          id: candidate,
          displayName: columns[1] ?? null,
          description: columns.slice(2).join(' — ') || null,
          source: 'cli',
        });
        continue;
      }
    }

    // `model-id (Display Name)` or `model-id - Description`
    const parenMatch = line.match(/^`?([a-z0-9][a-z0-9._:/-]{1,})`?\s*\(([^)]+)\)(?:\s*[-–—:]\s*(.+))?$/i);
    if (parenMatch) {
      const candidate = parenMatch[1]!;
      if (!IGNORED_AGY_TOKENS.has(candidate.toLowerCase()) && /[a-z]/i.test(candidate)) {
        out.push({
          id: candidate,
          displayName: parenMatch[2]?.trim() || null,
          description: parenMatch[3]?.trim() || null,
          source: 'cli',
        });
        continue;
      }
    }

    const dashMatch = line.match(/^`?([a-z0-9][a-z0-9._:/-]{1,})`?\s+[-–—:]\s+(.+)$/i);
    if (dashMatch) {
      const candidate = dashMatch[1]!;
      if (!IGNORED_AGY_TOKENS.has(candidate.toLowerCase()) && /[a-z]/i.test(candidate)) {
        out.push({
          id: candidate,
          displayName: null,
          description: dashMatch[2]?.trim() || null,
          source: 'cli',
        });
        continue;
      }
    }

    // Single token line (e.g. `gemini-2.5-pro`)
    const bare = line.replace(/^`|`$/g, '');
    if (
      !bare.includes(' ') &&
      !IGNORED_AGY_TOKENS.has(bare.toLowerCase()) &&
      /^[a-z0-9][a-z0-9._:/-]{1,}$/i.test(bare) &&
      /[a-z]/i.test(bare)
    ) {
      out.push({
        id: bare,
        displayName: null,
        description: null,
        source: 'cli',
      });
    }
  }

  return deduplicateModels(out);
}

/**
 * Parses output from a CLI companion's custom models command (e.g. `aip models`).
 * Supports JSON arrays/objects, table formats, and newline-separated model IDs.
 */
export function parseCompanionModelsOutput(stdout: string): DiscoveredModel[] {
  return parseAgyModelsOutput(stdout);
}

function isCompanionBinaryAllowed(
  binary: string,
  allowedBinaries?: readonly string[],
): boolean {
  if (!allowedBinaries || allowedBinaries.length === 0) {
    return true;
  }
  const allowSet = new Set<string>();
  for (const entry of allowedBinaries) {
    const trimmed = entry.trim();
    if (trimmed && trimmed !== '*') {
      allowSet.add(trimmed);
    }
  }
  if (allowSet.size === 0) {
    return true;
  }
  return isBinaryInAllowSet(binary, allowSet);
}

const AIP_CONTEXT_WINDOW_TTL_MS = 5 * 60 * 1_000;
const AIP_CONTEXT_WINDOW_ERROR_TTL_MS = 30 * 1_000;
const DISCOVERED_CONTEXT_WINDOW_TTL_MS = 15 * 60 * 1_000;

interface DiscoveredContextWindowCacheEntry {
  tokens: number;
  expiresAt: number;
}

const discoveredModelContextWindowCache = new Map<string, DiscoveredContextWindowCacheEntry>();

function discoveredContextWindowKey(harness: HarnessType, modelId: string): string {
  return `${harness}\0${modelId.trim().toLowerCase()}`;
}

export function clearDiscoveredModelContextWindowCache(): void {
  discoveredModelContextWindowCache.clear();
}

export function recordDiscoveredModelContextWindows(
  harness: HarnessType,
  models: readonly DiscoveredModel[],
  nowMs = Date.now(),
): void {
  const expiresAt = nowMs + DISCOVERED_CONTEXT_WINDOW_TTL_MS;
  for (const model of models) {
    const id = model.id.trim();
    const tokens = model.contextWindowTokens;
    if (!id || typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens <= 0) {
      continue;
    }
    discoveredModelContextWindowCache.set(discoveredContextWindowKey(harness, id), {
      tokens: Math.floor(tokens),
      expiresAt,
    });
  }
}

export function getDiscoveredModelContextWindow(
  harness: HarnessType,
  modelId: string,
  nowMs = Date.now(),
): number | null {
  const trimmed = modelId.trim();
  if (!trimmed) {
    return null;
  }
  const key = discoveredContextWindowKey(harness, trimmed);
  const entry = discoveredModelContextWindowCache.get(key);
  if (!entry) {
    return null;
  }
  if (nowMs >= entry.expiresAt) {
    discoveredModelContextWindowCache.delete(key);
    return null;
  }
  return entry.tokens;
}

interface AipContextWindowCacheEntry {
  expiresAt: number;
  windows: Map<string, number>;
}

const aipContextWindowCache = new Map<string, AipContextWindowCacheEntry>();

export function clearAipContextWindowCache(): void {
  aipContextWindowCache.clear();
}

export interface ResolveAipModelContextWindowsOptions {
  binary?: string | null;
  allowedWrapperBinaries?: readonly string[];
  baseEnv?: NodeJS.ProcessEnv;
  execFileImpl?: ExecFileFn;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  nowMs?: number;
}

function isAipBinaryName(binary: string): boolean {
  const base = stripWindowsExecutableExtension(path.basename(binary.trim())).toLowerCase();
  return base === 'aip';
}

function isAipWrapperAllowed(
  binary: string,
  allowedWrapperBinaries?: readonly string[],
): boolean {
  if (allowedWrapperBinaries === undefined) {
    return true;
  }
  const allowSet = new Set<string>();
  for (const entry of allowedWrapperBinaries) {
    const trimmed = entry.trim();
    if (trimmed && trimmed !== '*') {
      allowSet.add(trimmed);
    }
  }
  return isBinaryInAllowSet(binary, allowSet);
}

/**
 * Best-effort lookup of per-model context window sizes from an `aip` companion
 * by reading `<aip> claude-settings` (`env.ANTHROPIC_BASE_URL`) and `<aip> token`
 * and querying `GET <ANTHROPIC_BASE_URL>/v1/models`.
 *
 * Results are cached in memory for 5 minutes (30s backoff on failures).
 */
export async function resolveAipModelContextWindows(
  options: ResolveAipModelContextWindowsOptions,
): Promise<Map<string, number>> {
  const binary = options.binary?.trim();
  if (!binary || !isAipBinaryName(binary) || !isValidCommandToken(binary)) {
    return new Map();
  }
  if (!isAipWrapperAllowed(binary, options.allowedWrapperBinaries)) {
    return new Map();
  }

  const baseEnv = options.baseEnv ?? process.env;
  const cacheKey =
    path.isAbsolute(binary) || binary.includes('/') || binary.includes('\\')
      ? binary
      : `${binary}\0${baseEnv.PATH ?? ''}`;
  const now = options.nowMs ?? Date.now();
  const cached = aipContextWindowCache.get(cacheKey);
  if (cached && now < cached.expiresAt) {
    return new Map(cached.windows);
  }

  const execFileImpl = options.execFileImpl ?? defaultExecFile;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 5_000;
  const resolvedBinary =
    (await findExecutableInPath(binary, { baseEnv })) ?? binary;

  const storeFailureBackoff = () => {
    aipContextWindowCache.set(cacheKey, {
      expiresAt: now + AIP_CONTEXT_WINDOW_ERROR_TTL_MS,
      windows: new Map(),
    });
    return new Map<string, number>();
  };

  let baseUrl: string;
  try {
    const settingsRes = await execFileImpl(resolvedBinary, ['claude-settings'], {
      env: baseEnv,
      timeoutMs,
    });
    if (settingsRes.exitCode !== 0) {
      return storeFailureBackoff();
    }
    const settingsJson = asRecord(tryParseJson(settingsRes.stdout));
    const settingsEnv = asRecord(settingsJson?.env);
    const rawUrl = asNonEmptyString(settingsEnv?.ANTHROPIC_BASE_URL);
    if (!rawUrl) {
      return storeFailureBackoff();
    }
    const parsedUrl = new URL(rawUrl);
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      return storeFailureBackoff();
    }
    baseUrl = rawUrl.replace(/\/+$/, '');
  } catch {
    return storeFailureBackoff();
  }

  let token: string;
  try {
    const tokenRes = await execFileImpl(resolvedBinary, ['token'], {
      env: baseEnv,
      timeoutMs,
    });
    if (tokenRes.exitCode !== 0) {
      return storeFailureBackoff();
    }
    token = stripAnsi(tokenRes.stdout).trim();
    if (!token) {
      return storeFailureBackoff();
    }
  } catch {
    return storeFailureBackoff();
  }

  const modelsUrl = /\/v1$/i.test(baseUrl) ? `${baseUrl}/models` : `${baseUrl}/v1/models`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort('aip models lookup timeout'), timeoutMs);
  try {
    const response = await fetchImpl(modelsUrl, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      },
      signal: controller.signal,
    });
    if (!response.ok) {
      return storeFailureBackoff();
    }
    const payload = await response.json().catch(() => null);
    const parsedModels = parseApiModelsPayload(payload);
    const windows = new Map<string, number>();
    for (const model of parsedModels) {
      if (model.contextWindowTokens != null && model.contextWindowTokens > 0) {
        windows.set(model.id, model.contextWindowTokens);
      }
    }
    aipContextWindowCache.set(cacheKey, {
      expiresAt: now + AIP_CONTEXT_WINDOW_TTL_MS,
      windows,
    });
    return new Map(windows);
  } catch {
    return storeFailureBackoff();
  } finally {
    clearTimeout(timer);
  }
}

async function discoverModelsFromCompanionCommand(
  command: readonly string[],
  companionName: string,
  allowedBinaries: readonly string[] | undefined,
  baseEnv: NodeJS.ProcessEnv,
  execFileImpl: ExecFileFn,
  fetchImpl: typeof fetch,
): Promise<DiscoverCliModelsResult> {
  if (command.length === 0 || command.length > 16) {
    return {
      models: [],
      requiresAuth: false,
      detail: `Invalid Models Command configured on companion "${companionName}"`,
    };
  }
  for (const token of command) {
    if (!isValidCommandToken(token)) {
      return {
        models: [],
        requiresAuth: false,
        detail: `Invalid token "${token}" in Models Command on companion "${companionName}"`,
      };
    }
  }
  const binary = command[0]!;
  if (!isCompanionBinaryAllowed(binary, allowedBinaries)) {
    return {
      models: [],
      requiresAuth: false,
      detail: `Models Command binary "${binary}" is not permitted by runner allowlist`,
    };
  }

  const resolvedBinary =
    (await findExecutableInPath(binary, { baseEnv })) ?? binary;

  const res = await execFileImpl(resolvedBinary, command.slice(1), {
    env: baseEnv,
    timeoutMs: 10_000,
  });

  if (res.errorCode === 'ENOENT') {
    return {
      models: [],
      requiresAuth: false,
      detail: `Companion binary "${binary}" not found on PATH`,
    };
  }

  const combined = `${res.stdout}\n${res.stderr}`;
  if (
    mentionsSignInRequired(combined) ||
    /sign\s+in|not\s+logged\s+in|login\s+required/i.test(stripAnsi(combined))
  ) {
    return {
      models: [],
      requiresAuth: true,
      detail: stripAnsi(res.stderr || res.stdout).trim() || `Please sign in to ${companionName}`,
    };
  }

  const models = parseCompanionModelsOutput(res.stdout);
  if (res.exitCode !== 0 && models.length === 0) {
    return {
      models: [],
      requiresAuth: false,
      detail:
        stripAnsi(res.stderr || res.stdout).trim() ||
        `${command.join(' ')} exited with code ${res.exitCode}`,
    };
  }

  if (isAipBinaryName(binary) && models.length > 0) {
    const windows = await resolveAipModelContextWindows({
      binary,
      allowedWrapperBinaries: allowedBinaries,
      baseEnv,
      execFileImpl,
      fetchImpl,
    }).catch(() => new Map<string, number>());
    if (windows.size > 0) {
      for (const model of models) {
        if (model.contextWindowTokens == null) {
          const limit = windows.get(model.id);
          if (limit !== undefined) {
            model.contextWindowTokens = limit;
          }
        }
      }
    }
  }

  return {
    models,
    requiresAuth: false,
    detail: `Discovered ${models.length} custom model(s) from ${companionName}`,
  };
}

/**
 * Parses `codex debug models` JSON output, skipping hidden models (`visibility === 'hide'`).
 */
export function parseCodexModelsOutput(stdout: string): DiscoveredModel[] {
  const parsed = tryParseJson(stdout);
  if (parsed === null) {
    return [];
  }

  const root = asRecord(parsed);
  const items = Array.isArray(parsed)
    ? parsed
    : Array.isArray(root?.models)
      ? (root.models as unknown[])
      : Array.isArray(root?.data)
        ? (root.data as unknown[])
        : [];

  const out: DiscoveredModel[] = [];
  for (const item of items) {
    const rec = asRecord(item);
    if (!rec) continue;
    if (rec.visibility === 'hide') {
      continue;
    }
    const id =
      asNonEmptyString(rec.slug) ??
      asNonEmptyString(rec.id) ??
      asNonEmptyString(rec.model);
    if (!id) continue;
    const contextWindowTokens = extractContextWindowTokens(rec);
    out.push({
      id,
      displayName:
        asNonEmptyString(rec.display_name) ??
        asNonEmptyString(rec.displayName) ??
        null,
      description: asNonEmptyString(rec.description) ?? null,
      source: 'cli',
      ...(contextWindowTokens !== null ? { contextWindowTokens } : {}),
    });
  }

  return deduplicateModels(out);
}

/**
 * Parses `copilot help config` output by extracting quoted model entries `- "<model>"`
 * under the `` `model`: `` section, prepending `auto`.
 */
export function parseCopilotConfigModels(stdout: string): DiscoveredModel[] {
  const clean = stripAnsi(stdout);
  const lines = clean.split(/\r?\n/);

  const extracted: DiscoveredModel[] = [
    {
      id: 'auto',
      displayName: 'Auto',
      description: 'Let Copilot pick automatically',
      source: 'cli',
    },
  ];

  let inModelSection = false;
  for (const line of lines) {
    if (!inModelSection) {
      if (/^\s*`model`\s*:/i.test(line) || /^model\s*:/i.test(line)) {
        inModelSection = true;
      }
      continue;
    }

    // Stop when reaching the next config key header (e.g., `` `theme`: ``)
    if (
      /^\s*`[a-z0-9_.-]+`\s*:/i.test(line) ||
      (/^[a-z0-9_.-]+\s*:/i.test(line) && !/^\s*-/.test(line))
    ) {
      break;
    }

    const match = line.match(/^\s*-\s*["']([^"']+)["']/);
    if (match?.[1]?.trim()) {
      extracted.push({
        id: match[1].trim(),
        displayName: null,
        description: null,
        source: 'cli',
      });
    }
  }

  return deduplicateModels(extracted);
}

const COPILOT_ACP_DISCOVERY_TIMEOUT_MS = 15_000;

/** Generic placeholder descriptions lose to substantive ones when deduplicating. */
const GENERIC_MODEL_DESCRIPTION_RE = /^(auto|automatic|default|none)$/i;

function copilotModelDescriptionScore(description: string | null | undefined): number {
  const trimmed = description?.trim();
  if (!trimmed) return 0;
  return GENERIC_MODEL_DESCRIPTION_RE.test(trimmed) ? 1 : trimmed.length;
}

/**
 * Parses the `session/new` result of `copilot --acp` into discovered models.
 *
 * - Prefers `models.availableModels`, falling back to the `configOptions` entry
 *   with `id: "model"` when it is missing or empty.
 * - Skips entries whose `_meta.copilotEnablement` is explicitly `disabled`.
 * - Maps `modelId` -> `id`, `name` -> `displayName` (`Auto` for the `auto`
 *   model), and `description` -> `description`.
 * - Deduplicates by id preferring the entry with a substantive description
 *   (ACP emits `auto` twice), and moves `auto` to the front when present.
 */
export function parseCopilotAcpModels(sessionResult: unknown): DiscoveredModel[] {
  const rec = asRecord(sessionResult);
  if (!rec) return [];

  const modelsRec = asRecord(rec.models);
  let entries: unknown[] = Array.isArray(modelsRec?.availableModels)
    ? (modelsRec.availableModels as unknown[])
    : [];

  if (entries.length === 0 && Array.isArray(rec.configOptions)) {
    const modelConfig = rec.configOptions
      .map((option) => asRecord(option))
      .find(
        (option) =>
          asNonEmptyString(option?.id) === 'model' && Array.isArray(option?.options),
      );
    if (Array.isArray(modelConfig?.options)) {
      entries = modelConfig.options as unknown[];
    }
  }

  const byId = new Map<string, DiscoveredModel>();
  for (const item of entries) {
    const entry = asRecord(item);
    if (!entry) continue;
    const meta = asRecord(entry._meta);
    const enablement = asNonEmptyString(meta?.copilotEnablement)?.toLowerCase();
    if (enablement === 'disabled') continue;

    const id =
      asNonEmptyString(entry.modelId) ??
      asNonEmptyString(entry.id) ??
      asNonEmptyString(entry.value);
    if (!id) continue;

    const name = asNonEmptyString(entry.name);
    const description = asNonEmptyString(entry.description);
    const candidate: DiscoveredModel = {
      id,
      displayName: name ?? (id === 'auto' ? 'Auto' : null),
      description: description ?? null,
      source: 'cli',
    };

    const existing = byId.get(id);
    if (!existing) {
      byId.set(id, candidate);
      continue;
    }
    // ACP emits `auto` (and occasionally other ids) twice; keep the entry
    // carrying the more substantive description.
    if (
      copilotModelDescriptionScore(candidate.description) >
      copilotModelDescriptionScore(existing.description)
    ) {
      byId.set(id, {
        ...candidate,
        displayName: candidate.displayName ?? existing.displayName,
      });
    }
  }

  const models = deduplicateModels([...byId.values()]);
  const autoIndex = models.findIndex((model) => model.id === 'auto');
  if (autoIndex > 0) {
    const [autoModel] = models.splice(autoIndex, 1);
    models.unshift(autoModel!);
  }
  return models;
}

function isCopilotAcpAuthError(err: unknown): boolean {
  const code = (err as (Error & { code?: unknown }) | undefined)?.code;
  if (code === -32000) return true;
  const message = err instanceof Error ? err.message : String(err);
  return mentionsSignInRequired(message);
}

interface PendingCopilotAcpRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

/**
 * Discovers the live Copilot model catalog through the Agent Client Protocol
 * (`copilot --acp --no-auto-update`): `initialize` -> `session/new` -> best-effort
 * `session/close`, all over newline-delimited JSON-RPC on stdio.
 *
 * Error behavior (per discovery contract):
 * - ENOENT -> `{ models: [], requiresAuth: false, binaryMissing: true }`.
 * - JSON-RPC auth errors (e.g. `-32000 "Authentication required"`) -> `requiresAuth: true`.
 * - Other failures (timeout, CLI without `--acp`, unexpected exit, empty catalog)
 *   are returned as non-auth empty results so the caller can fall back to the
 *   static `copilot help config` parsing.
 */
export async function discoverCopilotModelsViaAcp(
  options: DiscoverCopilotModelsViaAcpOptions,
): Promise<CopilotAcpDiscoveryOutcome> {
  const timeoutMs = options.timeoutMs ?? COPILOT_ACP_DISCOVERY_TIMEOUT_MS;
  const tempCwd = await fs
    .mkdtemp(path.join(os.tmpdir(), 'agentmesh-copilot-acp-'))
    .catch(() => os.tmpdir());

  const child = spawnInProcessGroup(options.harnessBin, ['--acp', '--no-auto-update'], {
    cwd: tempCwd,
    env: options.env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stdin?.on('error', () => {
    // Ignore EPIPE when the child exits before reading stdin (e.g. old CLI without --acp)
  });

  let nextId = 1;
  let spawnError: NodeJS.ErrnoException | null = null;
  let stdoutBuffer = '';
  let stderrText = '';
  let processExited = false;
  const pending = new Map<number, PendingCopilotAcpRpc>();

  const rejectAllPending = (err: Error) => {
    for (const [id, entry] of pending) {
      if (entry.timer) clearTimeout(entry.timer);
      pending.delete(id);
      entry.reject(err);
    }
  };

  const closePromise = new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      processExited = true;
      resolve();
    };
    child.once('error', (err) => {
      spawnError = err as NodeJS.ErrnoException;
      rejectAllPending(err);
      done();
    });
    child.once('close', () => {
      rejectAllPending(new Error('copilot ACP process exited before returning its model catalog'));
      done();
    });
  });

  const sendRaw = (payload: Record<string, unknown>): boolean => {
    if (!child.stdin || child.stdin.destroyed || !child.stdin.writable) {
      return false;
    }
    try {
      child.stdin.write(`${JSON.stringify(payload)}\n`);
      return true;
    } catch {
      return false;
    }
  };

  const sendRequest = (method: string, params: Record<string, unknown>): Promise<unknown> => {
    if (processExited || spawnError) {
      return Promise.reject(
        spawnError ?? new Error(`copilot ACP process already exited before ${method}`),
      );
    }
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`copilot ACP request "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      if (!sendRaw({ jsonrpc: '2.0', id, method, params })) {
        clearTimeout(timer);
        pending.delete(id);
        reject(new Error(`failed to write "${method}" request to copilot ACP stdin`));
      }
    });
  };

  const processStdoutLine = (rawLine: string) => {
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    const msg = asRecord(parsed);
    if (!msg) return;
    if (msg.id === undefined || msg.id === null) return;
    const numericId = typeof msg.id === 'number' ? msg.id : Number(msg.id);
    if (!Number.isInteger(numericId)) return;
    const entry = pending.get(numericId);
    if (!entry) return;
    pending.delete(numericId);
    if (entry.timer) clearTimeout(entry.timer);

    const errRec = asRecord(msg.error);
    if (errRec) {
      const message = asNonEmptyString(errRec.message) ?? 'copilot ACP request failed';
      const err = new Error(message) as Error & { code?: number };
      if (typeof errRec.code === 'number') err.code = errRec.code;
      entry.reject(err);
    } else {
      entry.resolve(msg.result);
    }
  };

  child.stdout?.on('data', (chunk: Buffer) => {
    stdoutBuffer += chunk.toString('utf8');
    const lines = stdoutBuffer.split(/\r?\n/);
    stdoutBuffer = lines.pop() ?? '';
    for (const line of lines) {
      processStdoutLine(line);
    }
  });

  child.stderr?.on('data', (chunk: Buffer) => {
    if (stderrText.length < 8_192) {
      stderrText += chunk.toString('utf8');
    }
  });

  // Overall deadline: bound the whole handshake even if the process stalls
  // between requests, so callers always get a fallback-able outcome.
  const overallTimer = setTimeout(() => {
    rejectAllPending(new Error(`copilot ACP model discovery timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  let outcome: CopilotAcpDiscoveryOutcome;
  try {
    await sendRequest('initialize', {
      protocolVersion: 1,
      clientInfo: { name: 'agentmesh', version: '1.0.0' },
      clientCapabilities: {},
    });
    const sessionRaw = await sendRequest('session/new', { cwd: tempCwd, mcpServers: [] });
    const models = parseCopilotAcpModels(sessionRaw);
    const sessionId = asNonEmptyString(asRecord(sessionRaw)?.sessionId);
    if (sessionId) {
      await sendRequest('session/close', { sessionId }).catch(() => undefined);
    }
    outcome =
      models.length > 0
        ? {
            models,
            requiresAuth: false,
            detail: `Discovered ${models.length} model(s) from copilot ACP`,
          }
        : {
            models: [],
            requiresAuth: false,
            detail: 'copilot ACP returned an empty model catalog',
          };
  } catch (err) {
    const errCode = (err as NodeJS.ErrnoException | undefined)?.code;
    // `spawnError` is only assigned from the async 'error' listener, so read it
    // through an explicit cast to keep the ENOENT check robust.
    const spawnErrorCode = (spawnError as NodeJS.ErrnoException | null)?.code;
    if (errCode === 'ENOENT' || spawnErrorCode === 'ENOENT') {
      outcome = {
        models: [],
        requiresAuth: false,
        binaryMissing: true,
        detail: 'copilot CLI not found on PATH',
      };
    } else if (isCopilotAcpAuthError(err)) {
      outcome = {
        models: [],
        requiresAuth: true,
        detail: err instanceof Error ? err.message : String(err),
      };
    } else {
      outcome = {
        models: [],
        requiresAuth: false,
        detail:
          (err instanceof Error ? err.message : String(err)) || 'copilot ACP discovery failed',
      };
    }
  } finally {
    clearTimeout(overallTimer);
    if (child.stdin && !child.stdin.destroyed) {
      child.stdin.end();
    }
    if (!processExited) {
      const exitedCleanly = await Promise.race([
        closePromise.then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 750)),
      ]);
      if (!exitedCleanly) {
        await killProcessTree(child, { graceMs: 500 }).catch(() => undefined);
      }
    }
    await closePromise;
    if (stdoutBuffer.trim()) {
      processStdoutLine(stdoutBuffer);
      stdoutBuffer = '';
    }
    if (tempCwd !== os.tmpdir()) {
      await fs.rm(tempCwd, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  return outcome;
}

/**
 * Discovers available models for a harness (or custom `baseUrl` provider).
 */
export async function discoverCliModels(
  options: DiscoverCliModelsOptions,
): Promise<DiscoverCliModelsResult> {
  const result = await discoverCliModelsUncached(options);
  if (result.models.length > 0) {
    recordDiscoveredModelContextWindows(options.harness, result.models);
  }
  return result;
}

async function discoverCliModelsUncached(
  options: DiscoverCliModelsOptions,
): Promise<DiscoverCliModelsResult> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const execFileImpl = options.execFileImpl ?? defaultExecFile;
  const baseEnv = options.baseEnv ?? process.env;

  if (options.baseUrl?.trim()) {
    return discoverModelsFromBaseUrl(options.baseUrl.trim(), options.apiKey, fetchImpl);
  }

  if (options.modelsCommand && options.modelsCommand.length > 0) {
    const cmdBin = options.modelsCommand[0]?.trim();
    const binaryKey = cmdBin ? stripWindowsExecutableExtension(path.basename(cmdBin)) : '';
    const vaultKeys =
      options.companionVaultKeys && options.companionVaultKeys.length > 0
        ? options.companionVaultKeys
        : binaryKey
          ? [binaryKey]
          : [];
    // Always resolve companion vault env regardless of process.env.XDG_CONFIG_HOME
    // (K8s runner containers always set XDG_CONFIG_HOME=/home/node/.config).
    const companionEnv =
      vaultKeys.length > 0
        ? await buildCompanionVaultEnv(options.stateRoot, vaultKeys, baseEnv)
        : baseEnv;
    return discoverModelsFromCompanionCommand(
      options.modelsCommand,
      options.companionName?.trim() || 'CLI companion',
      options.allowedWrapperBinaries,
      companionEnv,
      execFileImpl,
      fetchImpl,
    );
  }

  if (options.companionLinked) {
    const label = options.companionName?.trim() || 'CLI companion';
    return {
      models: [],
      requiresAuth: false,
      detail: `No Models Command configured on companion "${label}". Add one (e.g. "aip models") in CLI Companions or enter a Model ID manually.`,
    };
  }

  const env = await buildHarnessAuthEnv({
    harness: options.harness,
    cliProfile: options.cliProfile,
    stateRoot: options.stateRoot,
    baseEnv,
  });

  const harnessBin = options.binaryOverrides?.[options.harness]?.trim() || options.harness;

  switch (options.harness) {
    case 'agy': {
      const res = await execFileImpl(harnessBin, ['models'], {
        env,
        timeoutMs: 15_000,
      });
      if (res.errorCode === 'ENOENT') {
        return {
          models: [],
          requiresAuth: false,
          detail: 'agy CLI not found on PATH',
        };
      }
      const combined = `${res.stdout}\n${res.stderr}`;
      if (mentionsSignInRequired(combined) || /sign\s+in/i.test(stripAnsi(combined))) {
        return {
          models: [],
          requiresAuth: true,
          detail: stripAnsi(res.stderr || res.stdout).trim() || 'Please sign in to agy CLI',
        };
      }
      const models = parseAgyModelsOutput(res.stdout);
      if (res.exitCode !== 0 && models.length === 0) {
        return {
          models: [],
          requiresAuth: false,
          detail:
            stripAnsi(res.stderr || res.stdout).trim() ||
            `agy models exited with code ${res.exitCode}`,
        };
      }
      return {
        models,
        requiresAuth: false,
        detail: `Discovered ${models.length} model(s) from agy CLI`,
      };
    }

    case 'codex': {
      const res = await execFileImpl(harnessBin, ['debug', 'models'], {
        env,
        timeoutMs: 15_000,
      });
      if (res.errorCode === 'ENOENT') {
        return {
          models: [],
          requiresAuth: false,
          detail: 'codex CLI not found on PATH',
        };
      }
      const models = parseCodexModelsOutput(res.stdout);
      const combined = `${res.stdout}\n${res.stderr}`;
      if (models.length === 0 && mentionsSignInRequired(combined)) {
        return {
          models: [],
          requiresAuth: true,
          detail: stripAnsi(res.stderr || res.stdout).trim() || 'Please sign in to codex CLI',
        };
      }
      if (res.exitCode !== 0 && models.length === 0) {
        return {
          models: [],
          requiresAuth: false,
          detail:
            stripAnsi(res.stderr || res.stdout).trim() ||
            `codex debug models exited with code ${res.exitCode}`,
        };
      }
      return {
        models,
        requiresAuth: false,
        detail: `Discovered ${models.length} model(s) from codex CLI`,
      };
    }

    case 'copilot': {
      // Live, account-filtered catalog via `copilot --acp` (Agent Client Protocol).
      const discoverCopilotModelsAcp =
        options.discoverCopilotModelsAcpImpl ?? discoverCopilotModelsViaAcp;
      let acpOutcome: CopilotAcpDiscoveryOutcome;
      try {
        acpOutcome = await discoverCopilotModelsAcp({
          harnessBin,
          env,
          timeoutMs: COPILOT_ACP_DISCOVERY_TIMEOUT_MS,
        });
      } catch (err) {
        acpOutcome = {
          models: [],
          requiresAuth: false,
          detail: err instanceof Error ? err.message : String(err),
        };
      }

      if (acpOutcome.requiresAuth) {
        return {
          models: [],
          requiresAuth: true,
          detail: acpOutcome.detail || 'Please sign in to copilot CLI',
        };
      }
      if (acpOutcome.binaryMissing) {
        return {
          models: [],
          requiresAuth: false,
          detail: acpOutcome.detail || 'copilot CLI not found on PATH',
        };
      }
      if (acpOutcome.models.length > 0) {
        return {
          models: acpOutcome.models,
          requiresAuth: false,
          detail:
            acpOutcome.detail ||
            `Discovered ${acpOutcome.models.length} model(s) from copilot CLI`,
        };
      }

      // Non-auth ACP failures (timeout, older CLI without `--acp`, unexpected
      // exit, empty catalog): fall back to parsing the static `copilot help config`.
      const res = await execFileImpl(harnessBin, ['help', 'config'], {
        env,
        timeoutMs: 15_000,
      });
      if (res.errorCode === 'ENOENT') {
        return {
          models: [],
          requiresAuth: false,
          detail: 'copilot CLI not found on PATH',
        };
      }
      const models = parseCopilotConfigModels(res.stdout);
      const reason = acpOutcome.detail ? `${acpOutcome.detail}; ` : '';
      return {
        models,
        requiresAuth: false,
        detail: `${reason}fell back to static copilot config: discovered ${models.length} model(s)`,
      };
    }

    case 'claude': {
      const apiKey = options.apiKey?.trim();
      const apiModels: DiscoveredModel[] = [];
      let apiDetail: string | undefined;

      if (apiKey) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort('Anthropic models timeout'), 10_000);
        try {
          const response = await fetchImpl('https://api.anthropic.com/v1/models', {
            method: 'GET',
            headers: {
              'x-api-key': apiKey,
              'anthropic-version': '2023-06-01',
              Accept: 'application/json',
            },
            signal: controller.signal,
          });
          clearTimeout(timer);
          if (response.ok) {
            const payload = await response.json().catch(() => null);
            apiModels.push(...parseApiModelsPayload(payload));
            apiDetail = `Discovered ${apiModels.length} Anthropic API model(s) + Claude CLI aliases`;
          } else {
            apiDetail = `Anthropic API returned HTTP ${response.status}; returning Claude CLI aliases`;
          }
        } catch (err) {
          clearTimeout(timer);
          apiDetail = `Anthropic API lookup failed (${err instanceof Error ? err.message : String(err)}); returning Claude CLI aliases`;
        }
      }

      const combined = deduplicateModels([...apiModels, ...CLAUDE_CLI_ALIASES]);
      return {
        models: combined,
        requiresAuth: false,
        detail: apiDetail ?? 'Returning official Claude CLI model aliases',
      };
    }
  }
}
