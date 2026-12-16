import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** Registry keys carrying the refreshed User/Machine PATH on Windows. */
export const WIN_PATH_REGISTRY_KEYS = [
  'HKCU\\Environment',
  'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment',
] as const;

const WIN_REGISTRY_PATH_CACHE_TTL_MS = 5 * 60_000;

let winRegistryPathCache: { dirs: string[]; fetchedAt: number } | null = null;

export type ReadWindowsRegistryPathDirsFn = (
  regKey: string,
  env: NodeJS.ProcessEnv,
) => Promise<string[]>;

export interface FindExecutableInPathOptions {
  baseEnv?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  refreshRegistryOnMiss?: boolean;
  readRegistryPathDirsImpl?: ReadWindowsRegistryPathDirsFn;
}

export interface HydrateProcessPathOptions {
  platform?: NodeJS.Platform;
  readRegistryPathDirsImpl?: ReadWindowsRegistryPathDirsFn;
}

export function clearWindowsRegistryPathCache(): void {
  winRegistryPathCache = null;
}

function getEnvCaseInsensitive(
  env: NodeJS.ProcessEnv,
  targetKey: string,
): string | undefined {
  const direct = env[targetKey];
  if (typeof direct === 'string') {
    return direct;
  }
  const upperTarget = targetKey.toUpperCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toUpperCase() === upperTarget && typeof v === 'string') {
      return v;
    }
  }
  return undefined;
}

function findPathEnvKey(env: NodeJS.ProcessEnv): string {
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === 'PATH') {
      return key;
    }
  }
  return 'PATH';
}

function normalizePathDir(raw: string | undefined | null): string {
  return (raw ?? '').trim().replace(/^"+|"+$/g, '');
}

/**
 * Expands `%VAR%` placeholders using a case-insensitive lookup against `env`
 * (used for Windows `REG_EXPAND_SZ` registry `Path` entries). Unknown tokens
 * are preserved unchanged.
 */
export function expandWindowsEnvVars(
  value: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (!value.includes('%')) {
    return value;
  }
  const byUpper = new Map<string, string>();
  for (const [k, v] of Object.entries(env)) {
    if (typeof v === 'string') {
      byUpper.set(k.toUpperCase(), v);
    }
  }
  return value.replace(/%([A-Za-z_][A-Za-z0-9_()]*)%/g, (full, name: string) => {
    const resolved = byUpper.get(name.toUpperCase());
    return resolved !== undefined ? resolved : full;
  });
}

/**
 * Reads the `Path` value from a Windows registry key via `reg query`.
 * Returns an empty list when unavailable (non-Windows, missing reg.exe,
 * permission errors) so callers can degrade gracefully.
 */
export async function readWindowsRegistryPathDirs(
  regKey: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string[]> {
  try {
    const { stdout } = await execFileAsync(
      'reg',
      ['query', regKey, '/v', 'Path'],
      { windowsHide: true, timeout: 5_000 },
    );
    const match = /REG_(?:SZ|EXPAND_SZ)\s+(.+?)\s*$/m.exec(stdout);
    if (!match?.[1]) return [];
    return match[1]
      .split(';')
      .map((dir) => expandWindowsEnvVars(normalizePathDir(dir), env))
      .filter((dir) => dir.length > 0);
  } catch {
    return [];
  }
}

/** Refreshed User+Machine PATH entries (cached briefly; rarely change). */
export async function getWindowsRegistryPathDirs(options: {
  forceRefresh?: boolean;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  readRegistryPathDirsImpl?: ReadWindowsRegistryPathDirsFn;
} = {}): Promise<string[]> {
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32') return [];

  const env = options.env ?? process.env;
  const useModuleCache = !options.readRegistryPathDirsImpl;
  if (
    useModuleCache &&
    !options.forceRefresh &&
    winRegistryPathCache &&
    Date.now() - winRegistryPathCache.fetchedAt < WIN_REGISTRY_PATH_CACHE_TTL_MS
  ) {
    return winRegistryPathCache.dirs;
  }

  const reader = options.readRegistryPathDirsImpl ?? readWindowsRegistryPathDirs;
  const results = await Promise.all(
    WIN_PATH_REGISTRY_KEYS.map((key) => reader(key, env)),
  );
  const dirs = Array.from(new Set(results.flat()));
  if (useModuleCache) {
    winRegistryPathCache = { dirs, fetchedAt: Date.now() };
  }
  return dirs;
}

/** Standard user-scoped CLI install locations on Windows. */
export function windowsUserBinDirs(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string[] {
  if (platform !== 'win32') return [];
  const userProfile = getEnvCaseInsensitive(env, 'USERPROFILE') ?? os.homedir();
  const appData = getEnvCaseInsensitive(env, 'APPDATA');
  const localAppData = getEnvCaseInsensitive(env, 'LOCALAPPDATA');
  const programFiles = getEnvCaseInsensitive(env, 'ProgramFiles');

  const dirs = [
    localAppData ? path.win32.join(localAppData, 'aip', 'bin') : '',
    appData ? path.win32.join(appData, 'npm') : '',
    localAppData
      ? path.win32.join(localAppData, 'Microsoft', 'WinGet', 'Links')
      : '',
    userProfile ? path.win32.join(userProfile, '.local', 'bin') : '',
    userProfile ? path.win32.join(userProfile, '.claude', 'local') : '',
    userProfile ? path.win32.join(userProfile, '.claude', 'bin') : '',
    localAppData ? path.win32.join(localAppData, 'antigravity', 'bin') : '',
    localAppData ? path.win32.join(localAppData, 'Programs', 'antigravity') : '',
    localAppData ? path.win32.join(localAppData, 'Programs', 'claude') : '',
    userProfile ? path.win32.join(userProfile, '.bun', 'bin') : '',
    userProfile ? path.win32.join(userProfile, '.cargo', 'bin') : '',
    userProfile ? path.win32.join(userProfile, 'scoop', 'shims') : '',
    programFiles ? path.win32.join(programFiles, 'nodejs') : '',
  ];
  return dirs.filter((dir) => dir.length > 0);
}

/**
 * Merges Windows User (`HKCU\Environment`) and Machine
 * (`HKLM\...\Environment`) registry `Path` entries plus standard user-scoped
 * bin directories into `env`'s `PATH`/`Path` variable without duplicates.
 * Preserves existing `env` entries at the front.
 */
export async function hydrateProcessPathFromWindowsRegistry(
  env: NodeJS.ProcessEnv = process.env,
  options: HydrateProcessPathOptions = {},
): Promise<string> {
  const platform = options.platform ?? process.platform;
  const pathKey = findPathEnvKey(env);
  const existingRaw = env[pathKey] ?? '';
  if (platform !== 'win32') {
    return existingRaw;
  }

  const merged: string[] = [];
  const seenLower = new Set<string>();
  const addDir = (raw: string | undefined | null): void => {
    const dir = normalizePathDir(raw);
    if (!dir) return;
    const key = dir.toLowerCase();
    if (seenLower.has(key)) return;
    seenLower.add(key);
    merged.push(dir);
  };

  for (const dir of existingRaw.split(';')) {
    addDir(dir);
  }
  for (const dir of await getWindowsRegistryPathDirs({
    forceRefresh: true,
    env,
    platform,
    readRegistryPathDirsImpl: options.readRegistryPathDirsImpl,
  })) {
    addDir(dir);
  }
  for (const dir of windowsUserBinDirs(env, platform)) {
    addDir(dir);
  }

  const nextValue = merged.join(';');
  env[pathKey] = nextValue;
  return nextValue;
}

async function isRegularFile(candidate: string): Promise<boolean> {
  try {
    const stat = await fs.stat(candidate);
    return stat.isFile();
  } catch {
    return false;
  }
}

/**
 * Resolves a CLI binary to an absolute path, searching (in order) the
 * runner's `PATH`, the refreshed User/Machine registry `PATH`, and standard
 * user-scoped install dirs on Windows. On a Windows miss, refreshes the
 * registry cache once so newly-installed CLIs/companions are found immediately.
 */
export async function findExecutableInPath(
  binaryName: string,
  options: FindExecutableInPathOptions = {},
): Promise<string | null> {
  const trimmed = binaryName.trim();
  if (!trimmed) return null;

  const baseEnv = options.baseEnv ?? process.env;
  const platform = options.platform ?? process.platform;
  const pathJoin = platform === 'win32' && process.platform !== 'win32'
    ? path.win32.join
    : path.join;
  const delimiter = platform === 'win32' ? ';' : path.delimiter;

  const rawExtensions =
    platform === 'win32'
      ? (getEnvCaseInsensitive(baseEnv, 'PATHEXT') ?? '.EXE;.CMD;.BAT;.COM')
          .split(';')
          .map((ext) => ext.trim())
          .filter(Boolean)
      : [''];
  const hasExplicitExt = platform === 'win32' && path.extname(trimmed).length > 0;
  const extensions = hasExplicitExt
    ? ['', ...rawExtensions]
    : rawExtensions;

  if (trimmed.includes('/') || trimmed.includes('\\')) {
    for (const ext of extensions) {
      const candidate = `${trimmed}${ext}`;
      if (await isRegularFile(candidate)) {
        return candidate;
      }
    }
    return null;
  }

  const dirs: string[] = [];
  const seenDirs = new Set<string>();
  const addDir = (raw: string | undefined | null): boolean => {
    const dir = normalizePathDir(raw);
    if (!dir) return false;
    const key = platform === 'win32' ? dir.toLowerCase() : dir;
    if (seenDirs.has(key)) return false;
    seenDirs.add(key);
    dirs.push(dir);
    return true;
  };

  for (const dir of (getEnvCaseInsensitive(baseEnv, 'PATH') ?? '').split(delimiter)) {
    addDir(dir);
  }

  let usedCachedRegistry = false;
  if (platform === 'win32') {
    usedCachedRegistry =
      !options.readRegistryPathDirsImpl &&
      winRegistryPathCache !== null &&
      Date.now() - winRegistryPathCache.fetchedAt < WIN_REGISTRY_PATH_CACHE_TTL_MS;
    for (const dir of await getWindowsRegistryPathDirs({
      env: baseEnv,
      platform,
      readRegistryPathDirsImpl: options.readRegistryPathDirsImpl,
    })) {
      addDir(dir);
    }
    for (const dir of windowsUserBinDirs(baseEnv, platform)) {
      addDir(dir);
    }
  }

  for (const dir of dirs) {
    for (const ext of extensions) {
      const candidate = pathJoin(dir, `${trimmed}${ext}`);
      if (await isRegularFile(candidate)) {
        return candidate;
      }
    }
  }

  if (
    platform === 'win32' &&
    options.refreshRegistryOnMiss !== false &&
    usedCachedRegistry
  ) {
    const freshDirs: string[] = [];
    for (const dir of await getWindowsRegistryPathDirs({
      forceRefresh: true,
      env: baseEnv,
      platform,
      readRegistryPathDirsImpl: options.readRegistryPathDirsImpl,
    })) {
      if (addDir(dir)) {
        freshDirs.push(dir);
      }
    }
    for (const dir of freshDirs) {
      for (const ext of extensions) {
        const candidate = pathJoin(dir, `${trimmed}${ext}`);
        if (await isRegularFile(candidate)) {
          return candidate;
        }
      }
    }
  }

  return null;
}

const WINDOWS_EXECUTABLE_EXT_RE = /\.(exe|cmd|bat|com)$/i;

/**
 * Strips common Windows executable extensions (`.exe`, `.cmd`, `.bat`, `.com`)
 * so allowlists configured with bare names like `aip` match `aip.exe`.
 */
export function stripWindowsExecutableExtension(binary: string): string {
  return binary.replace(WINDOWS_EXECUTABLE_EXT_RE, '');
}

/**
 * Checks whether `binary` matches an allowlist set, normalizing path basenames
 * and Windows executable extensions (`.exe`/`.cmd`/`.bat`/`.com`).
 */
export function isBinaryInAllowSet(
  binary: string,
  allowSet: ReadonlySet<string>,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const trimmed = binary.trim();
  if (!trimmed) return false;
  const pathBasename = platform === 'win32' ? path.win32.basename : path.basename;
  const base = pathBasename(trimmed);
  const stripped = stripWindowsExecutableExtension(trimmed);
  const strippedBase = stripWindowsExecutableExtension(base);

  if (
    allowSet.has(trimmed) ||
    allowSet.has(base) ||
    allowSet.has(stripped) ||
    allowSet.has(strippedBase)
  ) {
    return true;
  }

  if (platform === 'win32' || WINDOWS_EXECUTABLE_EXT_RE.test(base)) {
    const lowerBase = base.toLowerCase();
    const lowerStrippedBase = strippedBase.toLowerCase();
    for (const entry of allowSet) {
      const entryBase = pathBasename(entry.trim());
      const entryStripped = stripWindowsExecutableExtension(entryBase).toLowerCase();
      if (entryBase.toLowerCase() === lowerBase || entryStripped === lowerStrippedBase) {
        return true;
      }
    }
  }

  return false;
}
