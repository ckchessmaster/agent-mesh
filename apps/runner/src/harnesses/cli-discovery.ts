import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  HarnessTypeSchema,
  isOpenRouterBaseUrl,
  type CliHarnessAuthStatus,
  type CompanionAuthStatus,
  type CompanionProbeSpec,
  type DiscoveredModel,
  type HarnessType,
} from '@agentmesh/shared';
import { isValidCommandToken } from '../config.js';
import { execInProcessGroup } from '../process/kill-tree.js';
import {
  isSupportedCopilotToken,
  isolateCopilotEnvironment,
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
  cleanup?: () => Promise<void>;
}

export interface CheckCliAuthStatusOptions {
  harnesses?: readonly HarnessType[];
  cliProfile?: string | null;
  stateRoot: string;
  baseEnv?: NodeJS.ProcessEnv;
  execFileImpl?: ExecFileFn;
  homeDir?: string;
}

export interface DiscoverCliModelsOptions {
  harness: HarnessType;
  cliProfile?: string | null;
  baseUrl?: string | null;
  apiKey?: string | null;
  modelsCommand?: readonly string[];
  companionName?: string | null;
  companionLinked?: boolean;
  allowedWrapperBinaries?: readonly string[];
  stateRoot: string;
  baseEnv?: NodeJS.ProcessEnv;
  execFileImpl?: ExecFileFn;
  fetchImpl?: typeof fetch;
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
const AGY_SKIP_DIRS = new Set(['log', 'crashes', 'cache']);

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

function deduplicateModels(models: readonly DiscoveredModel[]): DiscoveredModel[] {
  const seen = new Set<string>();
  const out: DiscoveredModel[] = [];
  for (const model of models) {
    const id = model.id.trim();
    if (!id || seen.has(id)) {
      continue;
    }
    seen.add(id);
    out.push({
      id,
      displayName: model.displayName ?? null,
      description: model.description ?? null,
      source: model.source ?? 'cli',
    });
  }
  return out;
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
      if (profileTrimmed) {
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
      if (profileTrimmed) {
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
      if (profileTrimmed) {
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
}

export async function buildCliLoginLaunchSpec(
  options: BuildCliLoginLaunchSpecOptions,
): Promise<CliLoginLaunchSpec> {
  const env = await buildHarnessAuthEnv(options);
  const execFileImpl = options.execFileImpl ?? defaultExecFile;

  switch (options.harness) {
    case 'agy': {
      if (options.reauthenticate) {
        const home = env.HOME || os.homedir();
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
      return {
        command: 'agy',
        args: [],
        env,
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
        command: 'copilot',
        args: ['login', '--device-code'],
        env,
        cleanup: async () => {
          await fs.rm(tempGhDir, { recursive: true, force: true }).catch(() => undefined);
        },
      };
    }

    case 'claude': {
      if (options.reauthenticate) {
        await execFileImpl('claude', ['auth', 'logout'], { env, timeoutMs: 5_000 }).catch(
          () => undefined,
        );
      }
      return {
        command: 'claude',
        args: ['auth', 'login'],
        env,
      };
    }

    case 'codex': {
      if (options.reauthenticate) {
        await execFileImpl('codex', ['logout'], { env, timeoutMs: 5_000 }).catch(() => undefined);
      }
      return {
        command: 'codex',
        args: ['login', '--device-auth'],
        env,
      };
    }

    default:
      throw new Error(`Interactive CLI login is not allowlisted for harness "${String(options.harness)}"`);
  }
}

/**
 * Best-effort copy of CLI auth state from `/root/.{gemini,copilot,claude,codex,config}`
 * into `stateRoot`, skipping ephemeral `antigravity-cli/{log,crashes,cache}` directories.
 * Safely no-ops if `sourceHome` does not exist (e.g. local dev/tests).
 */
export async function syncCliAuthState(
  stateRoot: string,
  sourceHome = '/root',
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
      await fs.mkdir(dstDir, { recursive: true });
      await fs.cp(srcDir, dstDir, {
        recursive: true,
        force: true,
        filter: (srcPath) => {
          // Skip symlinks (e.g. persistent PVC conversation subdirs linked from /root into STATE_ROOT)
          try {
            if (fsSync.lstatSync(srcPath).isSymbolicLink()) {
              return false;
            }
          } catch {
            return false;
          }
          if (dir !== '.gemini') {
            return true;
          }
          const rel = path.relative(srcDir, srcPath);
          if (!rel) {
            return true;
          }
          const parts = rel.split(path.sep);
          if (
            parts.length >= 2 &&
            parts[0] === 'antigravity-cli' &&
            AGY_SKIP_DIRS.has(parts[1]!)
          ) {
            return false;
          }
          return true;
        },
      });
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
      await fs.mkdir(dstBinDir, { recursive: true });
      await fs.cp(srcBinDir, dstBinDir, { recursive: true, force: true });
    } catch {
      // Best-effort sync
    }
  }
}

/**
 * Restores dynamic companion dotdirs from `stateRoot/<dir>` into `targetHome/<dir>`.
 */
export async function restoreExtraStateDirs(
  stateRoot: string,
  extraStateDirs?: readonly string[],
  targetHome = '/root',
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
      await fs.mkdir(dstDir, { recursive: true });
      await fs.cp(srcDir, dstDir, { recursive: true, force: false });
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
  return /please\s+sign\s+in|not\s+signed\s+in|sign\s+in\s+required|not\s+logged\s+in|login\s+required|unauthorized|unauthenticated/i.test(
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
  },
): Promise<CliHarnessAuthStatus> {
  const cliProfile = options.cliProfile?.trim() || null;
  const env = await buildHarnessAuthEnv({
    harness,
    cliProfile,
    stateRoot: options.stateRoot,
    baseEnv: options.baseEnv,
  });

  if (harness === 'claude') {
    const res = await options.execFileImpl('claude', ['auth', 'status'], {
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
    const res = await options.execFileImpl('codex', ['login', 'status'], {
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
    const ver = await options.execFileImpl('copilot', ['--version'], {
      env,
      timeoutMs: 5_000,
    });
    const available = ver.errorCode !== 'ENOENT';

    if (isSupportedCopilotToken(env.COPILOT_GITHUB_TOKEN)) {
      return {
        harness,
        available,
        authenticated: true,
        authMethod: 'oauth_token',
        detail: 'Authenticated via Copilot OAuth token',
        cliProfile,
      };
    }

    const home = env.HOME || options.homeDir || os.homedir();
    const copilotHome = env.COPILOT_HOME || path.join(home, '.copilot');
    const storedAuth = await findStoredCopilotOAuth(copilotHome);
    if (storedAuth) {
      return {
        harness,
        available,
        authenticated: true,
        authMethod: 'oauth_file',
        detail: storedAuth.login
          ? `Signed in as ${storedAuth.login}`
          : `Authenticated via ${storedAuth.source}`,
        cliProfile,
      };
    }

    return {
      harness,
      available,
      authenticated: false,
      authMethod: null,
      detail: available ? 'Not signed in' : 'copilot CLI not found on PATH',
      cliProfile,
    };
  }

  // harness === 'agy'
  const home = env.HOME || options.homeDir || os.homedir();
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
    const ver = await options.execFileImpl('agy', ['--version'], {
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

  const res = await options.execFileImpl('agy', ['models'], {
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
  installCommand: string;
  stateRoot: string;
  stateDirs?: readonly string[];
  baseEnv?: NodeJS.ProcessEnv;
  homeDir?: string;
  timeoutMs?: number;
  execFileImpl?: ExecFileFn;
}

export interface InstallCompanionResult {
  ok: boolean;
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
 * shell install command, then persists `/root/.local/bin` and configured dotdirs
 * into `stateRoot`.
 */
export async function installCompanion(
  options: InstallCompanionOptions,
): Promise<InstallCompanionResult> {
  const homeDir = options.homeDir ?? options.baseEnv?.HOME ?? '/root';
  const localBin = path.join(homeDir, '.local', 'bin');
  const existingPath = options.baseEnv?.PATH ?? process.env.PATH ?? '';
  const mergedPath = existingPath.split(path.delimiter).includes(localBin)
    ? existingPath
    : `${localBin}${path.delimiter}${existingPath}`;

  const env: NodeJS.ProcessEnv = {
    ...(options.baseEnv ?? process.env),
    HOME: homeDir,
    PATH: mergedPath,
  };

  const execFileImpl = options.execFileImpl ?? defaultExecFile;
  const res = await execFileImpl('bash', ['-lc', options.installCommand], {
    env,
    timeoutMs: options.timeoutMs ?? 90_000,
  });

  const output = stripAnsi(`${res.stdout}${res.stderr ? `\n${res.stderr}` : ''}`).trim();
  const ok = res.exitCode === 0;

  if (ok) {
    await syncCliAuthState(options.stateRoot, homeDir, options.stateDirs).catch(() => undefined);
  }

  return {
    ok,
    exitCode: res.exitCode,
    output: output.length > 4000 ? output.slice(output.length - 4000) : output,
    ...(ok ? {} : { error: `Install exited with code ${res.exitCode}` }),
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
    command: command!,
    args,
    env: { ...(options.baseEnv ?? process.env) },
  };
}

async function isBinaryInPath(binary: string, baseEnv: NodeJS.ProcessEnv): Promise<boolean> {
  if (binary.includes('/') || binary.includes('\\')) {
    try {
      await fs.access(binary, fsSync.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }

  const pathEnv = baseEnv.PATH ?? '';
  const dirs = pathEnv.split(path.delimiter).filter((dir) => dir.length > 0);
  const extensions =
    process.platform === 'win32'
      ? (baseEnv.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';')
      : [''];

  for (const dir of dirs) {
    for (const ext of extensions) {
      try {
        await fs.access(path.join(dir, `${binary}${ext}`), fsSync.constants.X_OK);
        return true;
      } catch {
        // continue
      }
    }
  }
  return false;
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
    const res = await execFileImpl(authCheckCommand[0]!, authCheckCommand.slice(1), {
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
    const probe = await options.execFileImpl(primaryBin, ['--version'], {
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
  baseEnv?: NodeJS.ProcessEnv;
  execFileImpl?: ExecFileFn;
}): Promise<CompanionAuthStatus[]> {
  const results: CompanionAuthStatus[] = [];

  if (options.allowDbCompanions !== false && options.dbCompanions && options.dbCompanions.length > 0) {
    const dbStatuses = await Promise.all(
      options.dbCompanions.map((spec) =>
        checkCompanionAuthStatus({
          id: spec.id,
          source: 'db',
          binary: spec.binary,
          installConfigured: Boolean(spec.installCommand?.trim()),
          companionName: spec.name,
          loginCommand: spec.loginCommand,
          authCheckCommand: spec.authCheckCommand,
          baseEnv: options.baseEnv,
          execFileImpl: options.execFileImpl,
        }),
      ),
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
    out.push({
      id,
      displayName,
      description,
      source: 'api',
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
        out.push({
          id,
          displayName:
            asNonEmptyString(rec.display_name) ??
            asNonEmptyString(rec.displayName) ??
            asNonEmptyString(rec.name) ??
            null,
          description: asNonEmptyString(rec.description) ?? null,
          source: 'cli',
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
  return allowSet.has(binary) || allowSet.has(path.basename(binary));
}

async function discoverModelsFromCompanionCommand(
  command: readonly string[],
  companionName: string,
  allowedBinaries: readonly string[] | undefined,
  baseEnv: NodeJS.ProcessEnv,
  execFileImpl: ExecFileFn,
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

  const res = await execFileImpl(binary, command.slice(1), {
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
    out.push({
      id,
      displayName:
        asNonEmptyString(rec.display_name) ??
        asNonEmptyString(rec.displayName) ??
        null,
      description: asNonEmptyString(rec.description) ?? null,
      source: 'cli',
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

/**
 * Discovers available models for a harness (or custom `baseUrl` provider).
 */
export async function discoverCliModels(
  options: DiscoverCliModelsOptions,
): Promise<DiscoverCliModelsResult> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const execFileImpl = options.execFileImpl ?? defaultExecFile;
  const baseEnv = options.baseEnv ?? process.env;

  if (options.baseUrl?.trim()) {
    return discoverModelsFromBaseUrl(options.baseUrl.trim(), options.apiKey, fetchImpl);
  }

  if (options.modelsCommand && options.modelsCommand.length > 0) {
    return discoverModelsFromCompanionCommand(
      options.modelsCommand,
      options.companionName?.trim() || 'CLI companion',
      options.allowedWrapperBinaries,
      baseEnv,
      execFileImpl,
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

  switch (options.harness) {
    case 'agy': {
      const res = await execFileImpl('agy', ['models'], {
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
      const res = await execFileImpl('codex', ['debug', 'models'], {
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
      const res = await execFileImpl('copilot', ['help', 'config'], {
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
      return {
        models,
        requiresAuth: false,
        detail: `Discovered ${models.length} model(s) from copilot CLI`,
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
