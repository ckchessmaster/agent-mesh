import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  formatAuthVaultBundleKey,
  validateAipSessionJson,
  validateAuthVaultBundleFiles,
  type AuthVaultBundleFile,
  type AuthVaultBundlePayload,
  type AuthVaultScopeType,
  type HarnessType,
} from '@agentmesh/shared';
import { stripWindowsExecutableExtension } from '../process/path-resolver.js';
import { tightenWin32DirAcl, type Win32AclExecFn } from '../process/win32-acls.js';
import { isSupportedCopilotToken, readCopilotActiveAccount } from './copilot-adapter.js';
import { sanitizeProfileSegment } from './types.js';

export const MAX_VAULT_FILE_BYTES = 256 * 1024;
export const MAX_VAULT_BUNDLE_BYTES = 512 * 1024;

const SAFE_STATE_DIR_RE = /^\.[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const SKIP_DIR_NAMES = new Set([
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
  'node_modules',
  '.git',
]);
const SKIP_FILE_EXTS = new Set([
  '.db',
  '.sqlite',
  '.sqlite3',
  '.log',
  '.lock',
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.wasm',
]);

export interface StoredAuthVaultHashEntry {
  contentHash: string;
  version: number;
  accountHint?: string | null;
  updatedAt: string;
  /**
   * Vault-managed relative paths written by the last `applyAuthVaultBundle()`
   * call. Only these files are pruned when a newer bundle drops them; CLI
   * runtime state (Copilot `session-state/`, Claude `.jsonl` transcripts, Codex
   * rollouts) written directly into the vault scope dir is never deleted.
   */
  managedFiles?: string[];
  /**
   * Companion `.config/aip/*` relative paths (relative to the native mirror dir)
   * mirrored by the last `applyAuthVaultBundle()` call so stale mirrored files
   * can be pruned cleanly on both Linux (`$XDG_CONFIG_HOME/aip`) and Windows
   * (`%APPDATA%\aip`).
   */
  mirroredFiles?: string[];
}

export type ExtractAuthBundleResult =
  | {
      ok: true;
      bundle: AuthVaultBundlePayload;
    }
  | {
      ok: false;
      portable: boolean;
      detail: string;
    };

function normalizeProfile(cliProfile?: string | null): string {
  return cliProfile?.trim() ?? '';
}

export function getAuthVaultRoot(stateRoot: string): string {
  return path.join(stateRoot, 'auth-vault');
}

export function getAuthVaultScopeDir(
  stateRoot: string,
  scopeType: AuthVaultScopeType,
  scopeKey: string,
  cliProfile?: string | null,
): string {
  const profileSegment = sanitizeProfileSegment(normalizeProfile(cliProfile) || 'default');
  return path.join(
    getAuthVaultRoot(stateRoot),
    scopeType,
    sanitizeProfileSegment(scopeKey),
    profileSegment,
  );
}

function getHashesFilePath(stateRoot: string): string {
  return path.join(getAuthVaultRoot(stateRoot), '.hashes.json');
}

export function isSafeRelativeVaultPath(relativePath: string): boolean {
  if (!relativePath || relativePath.includes('\0')) return false;
  if (relativePath.startsWith('/') || relativePath.startsWith('\\')) return false;
  if (/^[a-zA-Z]:/.test(relativePath)) return false;
  const parts = relativePath.split(/[\\/]/);
  return parts.every((part) => part.length > 0 && part !== '.' && part !== '..');
}

export function computeAuthBundleHash(files: readonly AuthVaultBundleFile[]): string {
  const sorted = [...files].sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  const hash = crypto.createHash('sha256');
  for (const file of sorted) {
    hash.update(file.relativePath, 'utf8');
    hash.update('\0');
    hash.update(Buffer.from(file.contentBase64, 'base64'));
    hash.update('\0');
  }
  return hash.digest('hex');
}

async function readHashesRecord(stateRoot: string): Promise<Record<string, StoredAuthVaultHashEntry>> {
  const hashesPath = getHashesFilePath(stateRoot);
  try {
    const raw = await fs.readFile(hashesPath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, StoredAuthVaultHashEntry>;
    }
  } catch {
    // Missing or unreadable hashes file
  }
  return {};
}

async function writeHashesRecord(
  stateRoot: string,
  record: Record<string, StoredAuthVaultHashEntry>,
): Promise<void> {
  const vaultRoot = getAuthVaultRoot(stateRoot);
  await fs.mkdir(vaultRoot, { recursive: true, mode: 0o700 });
  const hashesPath = getHashesFilePath(stateRoot);
  const tmpPath = `${hashesPath}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  await fs.writeFile(tmpPath, JSON.stringify(record, null, 2), { encoding: 'utf8', mode: 0o600 });
  await fs.rename(tmpPath, hashesPath);
}

let hashesLockChain: Promise<void> = Promise.resolve();

/**
 * Serializes all `.hashes.json` read-modify-write sequences in-process so
 * concurrent `applyAuthVaultBundle`, `removeAuthVaultBundle`, and
 * `rehashAppliedVaultBundle` calls never clobber each other's updates.
 */
async function withHashesLock<T>(fn: () => Promise<T>): Promise<T> {
  const prev = hashesLockChain;
  let release!: () => void;
  hashesLockChain = new Promise<void>((resolve) => {
    release = resolve;
  });
  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
}

export async function readAuthVaultHashes(stateRoot: string): Promise<Record<string, string>> {
  const record = await readHashesRecord(stateRoot);
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(record)) {
    if (entry && typeof entry.contentHash === 'string' && entry.contentHash.length > 0) {
      out[key] = entry.contentHash;
    }
  }
  return out;
}

export async function readAuthVaultVersions(stateRoot: string): Promise<Record<string, number>> {
  const record = await readHashesRecord(stateRoot);
  const out: Record<string, number> = {};
  for (const [key, entry] of Object.entries(record)) {
    if (entry && typeof entry.version === 'number' && Number.isFinite(entry.version) && entry.version >= 0) {
      out[key] = Math.floor(entry.version);
    }
  }
  return out;
}

export function resolveVaultAuthDirSync(
  stateRoot: string,
  scopeType: AuthVaultScopeType,
  scopeKey: string,
  cliProfile?: string | null,
): string | null {
  const dir = getAuthVaultScopeDir(stateRoot, scopeType, scopeKey, cliProfile);
  try {
    const entries = fsSync.readdirSync(dir);
    return entries.length > 0 ? dir : null;
  } catch {
    return null;
  }
}

export async function resolveVaultAuthDir(
  stateRoot: string,
  scopeType: AuthVaultScopeType,
  scopeKey: string,
  cliProfile?: string | null,
): Promise<string | null> {
  const dir = getAuthVaultScopeDir(stateRoot, scopeType, scopeKey, cliProfile);
  try {
    const entries = await fs.readdir(dir);
    return entries.length > 0 ? dir : null;
  } catch {
    return null;
  }
}

export interface ApplyAuthVaultBundleOptions {
  platform?: NodeJS.Platform;
  /** Windows `%APPDATA%` directory used to mirror companion `.config/aip/*` bundles. */
  appDataDir?: string;
  /** Linux/macOS XDG config home override used to mirror companion `.config/aip/*` bundles. */
  xdgConfigHome?: string;
  /** Home directory override used when resolving the default native mirror dir. */
  homeDir?: string;
  execFn?: Win32AclExecFn;
}

function resolveCompanionAipMirrorDir(options: ApplyAuthVaultBundleOptions): string {
  const platform = options.platform ?? process.platform;
  if (platform === 'win32') {
    const appData = (options.appDataDir ?? '').trim();
    return appData ? path.join(appData, 'aip') : '';
  }
  const explicitXdg = options.xdgConfigHome?.trim();
  const explicitHome = options.homeDir?.trim();
  const nativeConfigBase = explicitXdg
    ? explicitXdg
    : explicitHome
      ? path.join(explicitHome, '.config')
      : '';
  return nativeConfigBase ? path.join(nativeConfigBase, 'aip') : '';
}

/**
 * Mirrors companion `.config/aip/*` files into the OS native directory
 * (`%APPDATA%\aip` on Windows, `$XDG_CONFIG_HOME/aip` or `~/.config/aip` on
 * POSIX), prunes previously mirrored files dropped by the new bundle, and
 * enforces strict owner-only permissions. Throws on write/rename failures so
 * callers never falsely report the bundle as applied.
 */
async function mirrorCompanionAipFiles(
  targetDir: string,
  aipFiles: readonly AuthVaultBundleFile[],
  previousMirroredFiles: readonly string[] | null,
  options: { platform: NodeJS.Platform; execFn?: Win32AclExecFn },
): Promise<string[]> {
  const { platform, execFn } = options;
  await fs.mkdir(targetDir, { recursive: true, ...(platform !== 'win32' ? { mode: 0o700 } : {}) });
  if (platform !== 'win32') {
    const parentDir = path.dirname(targetDir);
    await fs.chmod(parentDir, 0o700).catch(() => undefined);
    await fs.chmod(targetDir, 0o700);
  }
  const resolvedTarget = path.resolve(targetDir);
  const nextMirrored = new Set<string>();

  for (const file of aipFiles) {
    const rel = file.relativePath.replace(/\\/g, '/').slice('.config/aip/'.length);
    if (!isSafeRelativeVaultPath(rel)) continue;
    const targetPath = path.resolve(targetDir, rel);
    if (!targetPath.startsWith(resolvedTarget + path.sep)) continue;
    await fs.mkdir(path.dirname(targetPath), {
      recursive: true,
      ...(platform !== 'win32' ? { mode: 0o700 } : {}),
    });
    const tmpPath = `${targetPath}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    await fs.writeFile(
      tmpPath,
      Buffer.from(file.contentBase64, 'base64'),
      platform !== 'win32' ? { mode: file.mode ?? 0o600 } : undefined,
    );
    await fs.rename(tmpPath, targetPath);
    if (platform !== 'win32') {
      await fs.chmod(targetPath, file.mode ?? 0o600);
    }
    nextMirrored.add(rel);
  }

  if (previousMirroredFiles) {
    for (const rawRel of previousMirroredFiles) {
      const rel = rawRel.replace(/\\/g, '/');
      if (!isSafeRelativeVaultPath(rel) || nextMirrored.has(rel)) continue;
      const stalePath = path.resolve(targetDir, rel);
      if (!stalePath.startsWith(resolvedTarget + path.sep)) continue;
      await fs.rm(stalePath, { force: true });
    }
  }

  if (platform === 'win32') {
    const tightened = await tightenWin32DirAcl(targetDir, { platform, execFn });
    // Enforce ACL failure propagation on real Windows hosts or when an explicit
    // `execFn` is injected (tests simulating ACL denial). When win32 is merely
    // simulated on a POSIX host without `execFn`, `icacls`/USERDOMAIN are absent.
    if (!tightened && (process.platform === 'win32' || execFn !== undefined)) {
      throw new Error(`Failed to tighten NTFS ACLs on ${targetDir}`);
    }
  }

  if (platform !== 'win32') {
    // Unmanaged files (e.g. session.lock, update-check) are stripped from synced
    // bundles, so pre-existing 0660 copies must be tightened explicitly.
    await tightenAipDirFiles(targetDir);
  }

  return [...nextMirrored].sort();
}

async function tightenAipDirFiles(dirPath: string): Promise<void> {
  const entries = await fs.readdir(dirPath, { withFileTypes: true }).catch(() => null);
  if (!entries) return;
  for (const entry of entries) {
    if (!entry.isFile() || entry.isSymbolicLink()) continue;
    await fs.chmod(path.join(dirPath, entry.name), 0o600).catch(() => undefined);
  }
}

/**
 * Tightens the full directory chain from the auth-vault root down to `scopeDir`
 * (`auth-vault/<scopeType>/<scopeKey>/<profile>`) to 0700. Kubernetes mounts
 * the PVC workspaces root at 2775 and `fsGroup` + setgid inheritance creates
 * new vault directories at 2770; `aip` rejects credential storage whenever ANY
 * ancestor of `$XDG_CONFIG_HOME/aip` is group- or world-writable without the
 * sticky bit (`aip: credential unsafe or unavailable storage`). Hardening on
 * every apply means freshly synced companion directories pass `aip`'s ancestor
 * check without waiting for a pod restart (the entrypoint handles the boot-time
 * pass over pre-existing vault state). POSIX only.
 */
async function hardenVaultDirChain(stateRoot: string, scopeDir: string): Promise<void> {
  const vaultRoot = path.resolve(getAuthVaultRoot(stateRoot));
  let cur = path.resolve(scopeDir);
  while (true) {
    await fs.chmod(cur, 0o700).catch(() => undefined);
    if (cur === vaultRoot) break;
    if (!cur.startsWith(vaultRoot + path.sep)) break;
    const next = path.dirname(cur);
    if (next === cur) break;
    cur = next;
  }
}

export async function applyAuthVaultBundle(
  stateRoot: string,
  bundle: AuthVaultBundlePayload,
  options: ApplyAuthVaultBundleOptions = {},
): Promise<{ applied: boolean; dir: string }> {
  const platform = options.platform ?? process.platform;
  const scopeDir = getAuthVaultScopeDir(
    stateRoot,
    bundle.scopeType,
    bundle.scopeKey,
    bundle.cliProfile,
  );
  const resolvedScopeRoot = path.resolve(scopeDir);
  const expectedRelPaths = new Set<string>();
  const validatedFiles: Array<{
    normalizedRel: string;
    targetPath: string;
    buf: Buffer;
    mode: number;
  }> = [];
  let totalBytes = 0;

  // Validate and decode the entire bundle before touching either the native
  // mirror or the vault scope dir.
  for (const file of bundle.files) {
    const normalizedRel = file.relativePath.replace(/\\/g, '/');
    if (!isSafeRelativeVaultPath(normalizedRel)) {
      throw new Error(`Unsafe relativePath in auth bundle: ${file.relativePath}`);
    }
    const buf = Buffer.from(file.contentBase64, 'base64');
    if (buf.byteLength > MAX_VAULT_FILE_BYTES) {
      throw new Error(`Auth bundle file exceeds 256 KB limit: ${normalizedRel}`);
    }
    totalBytes += buf.byteLength;
    if (totalBytes > MAX_VAULT_BUNDLE_BYTES) {
      throw new Error('Auth bundle exceeds 512 KB total limit');
    }

    const targetPath = path.resolve(scopeDir, normalizedRel);
    if (!targetPath.startsWith(resolvedScopeRoot + path.sep)) {
      throw new Error(`Path escapes vault scope directory: ${normalizedRel}`);
    }

    expectedRelPaths.add(normalizedRel);
    validatedFiles.push({
      normalizedRel,
      targetPath,
      buf,
      mode: file.mode ?? 0o600,
    });
  }

  const validation = validateAuthVaultBundleFiles({
    scopeType: bundle.scopeType,
    scopeKey: bundle.scopeKey,
    files: bundle.files,
  });
  if (!validation.valid) {
    throw new Error(`Invalid auth bundle (${validation.file}): ${validation.detail}`);
  }

  return withHashesLock(async () => {
    const hashes = await readHashesRecord(stateRoot);
    const key = formatAuthVaultBundleKey(bundle.scopeType, bundle.scopeKey, bundle.cliProfile);
    const previousManagedFiles = Array.isArray(hashes[key]?.managedFiles)
      ? (hashes[key]!.managedFiles as string[])
      : null;
    const previousMirroredFiles = Array.isArray(hashes[key]?.mirroredFiles)
      ? (hashes[key]!.mirroredFiles as string[])
      : null;

    // Symmetric native mirroring for companion `.config/aip/*` bundles runs
    // BEFORE mutating `scopeDir` or `.hashes.json`. If mirroring or NTFS ACL
    // tightening fails, `scopeDir` stays at the previous version so a later
    // `refreshAppliedCompanionBundles()` cannot rehash the new contentHash and
    // falsely mark the runner as synced.
    let nextMirroredFiles: string[] | undefined;
    const aipFiles = bundle.files.filter((file) =>
      file.relativePath.replace(/\\/g, '/').startsWith('.config/aip/'),
    );
    if (bundle.scopeType === 'companion' && aipFiles.length > 0) {
      const mirrorDir = resolveCompanionAipMirrorDir(options);
      if (mirrorDir) {
        nextMirroredFiles = await mirrorCompanionAipFiles(
          mirrorDir,
          aipFiles,
          previousMirroredFiles,
          { platform, execFn: options.execFn },
        );
      }
    }

    await fs.mkdir(scopeDir, { recursive: true, mode: 0o700 });
    if (platform !== 'win32') {
      await hardenVaultDirChain(stateRoot, scopeDir);
    }
    for (const file of validatedFiles) {
      const parentDir = path.dirname(file.targetPath);
      await fs.mkdir(parentDir, { recursive: true, mode: 0o700 });
      if (platform !== 'win32') {
        let cur = parentDir;
        while (cur.startsWith(resolvedScopeRoot)) {
          await fs.chmod(cur, 0o700).catch(() => undefined);
          if (cur === resolvedScopeRoot) break;
          const next = path.dirname(cur);
          if (next === cur) break;
          cur = next;
        }
      }
      const tmpPath = `${file.targetPath}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
      await fs.writeFile(tmpPath, file.buf, { mode: file.mode });
      await fs.rename(tmpPath, file.targetPath);
      if (platform !== 'win32') {
        await fs.chmod(file.targetPath, file.mode).catch(() => undefined);
      }
    }

    if (platform !== 'win32' && bundle.scopeType === 'companion') {
      await tightenAipDirFiles(path.join(scopeDir, '.config', 'aip'));
      await tightenAipDirFiles(path.join(scopeDir, '.aip'));
    }

    // Prune stale files that a previous bundle managed but this bundle no longer
    // includes. Only files recorded in `managedFiles` are ever deleted: CLI
    // runtime state written directly into the vault scope dir must survive.
    if (previousManagedFiles) {
      for (const rawRel of previousManagedFiles) {
        const normalizedRel = rawRel.replace(/\\/g, '/');
        if (!isSafeRelativeVaultPath(normalizedRel) || expectedRelPaths.has(normalizedRel)) {
          continue;
        }
        const stalePath = path.resolve(scopeDir, normalizedRel);
        if (!stalePath.startsWith(resolvedScopeRoot + path.sep)) continue;
        await fs.rm(stalePath, { force: true }).catch(() => undefined);
      }
    }

    hashes[key] = {
      contentHash: bundle.contentHash,
      version: bundle.version,
      accountHint: bundle.accountHint ?? null,
      updatedAt: new Date().toISOString(),
      managedFiles: [...expectedRelPaths].sort(),
      ...(nextMirroredFiles !== undefined
        ? { mirroredFiles: nextMirroredFiles }
        : previousMirroredFiles
          ? { mirroredFiles: previousMirroredFiles }
          : {}),
    };
    await writeHashesRecord(stateRoot, hashes);

    return { applied: true, dir: scopeDir };
  });
}

export async function removeAuthVaultBundle(
  stateRoot: string,
  scopeType: AuthVaultScopeType,
  scopeKey: string,
  cliProfile?: string | null,
  options: ApplyAuthVaultBundleOptions = {},
): Promise<boolean> {
  const scopeDir = getAuthVaultScopeDir(stateRoot, scopeType, scopeKey, cliProfile);

  return withHashesLock(async () => {
    const hashes = await readHashesRecord(stateRoot);
    const key = formatAuthVaultBundleKey(scopeType, scopeKey, cliProfile);
    const previousMirroredFiles = Array.isArray(hashes[key]?.mirroredFiles)
      ? (hashes[key]!.mirroredFiles as string[])
      : null;

    // Remove mirrored native files (e.g. `%APPDATA%\aip/*` or `~/.config/aip/*`)
    // and K8s PVC state copies so clearing the vault actually logs out native
    // CLI tools and neither Capture from Runner nor entrypoint restore_runner_state
    // can resurrect cleared/corrupt credentials.
    if (scopeType === 'companion' && previousMirroredFiles && previousMirroredFiles.length > 0) {
      const platform = options.platform ?? process.platform;
      const mirrorDirs: string[] = [];
      const nativeMirrorDir = resolveCompanionAipMirrorDir(options);
      if (nativeMirrorDir) {
        mirrorDirs.push(nativeMirrorDir);
      }
      if (platform !== 'win32') {
        mirrorDirs.push(
          path.join(stateRoot, '.config', 'aip'),
          path.join(stateRoot, '.aip'),
        );
      }
      const seenDirs = new Set<string>();
      for (const mirrorDir of mirrorDirs) {
        const resolvedMirror = path.resolve(mirrorDir);
        if (seenDirs.has(resolvedMirror)) continue;
        seenDirs.add(resolvedMirror);
        for (const rawRel of previousMirroredFiles) {
          const rel = rawRel.replace(/\\/g, '/');
          if (!isSafeRelativeVaultPath(rel)) continue;
          const targetPath = path.resolve(mirrorDir, rel);
          if (!targetPath.startsWith(resolvedMirror + path.sep)) continue;
          await fs.rm(targetPath, { force: true }).catch(() => undefined);
        }
      }
    }

    await fs.rm(scopeDir, { recursive: true, force: true }).catch(() => undefined);

    const existed = key in hashes;
    if (existed) {
      delete hashes[key];
      await writeHashesRecord(stateRoot, hashes);
    }
    return existed;
  });
}

async function readFileWithinLimit(filePath: string): Promise<Buffer | null> {
  try {
    const stat = await fs.lstat(filePath);
    if (!stat.isFile() || stat.isSymbolicLink()) return null;
    if (stat.size > MAX_VAULT_FILE_BYTES) return null;
    return await fs.readFile(filePath);
  } catch {
    return null;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parseJsonSafe(buf: Buffer): Record<string, unknown> | null {
  try {
    const stripped = buf.toString('utf8').replace(/^\s*\/\/.*$/gm, '');
    return asRecord(JSON.parse(stripped));
  } catch {
    return null;
  }
}

function extractJwtEmailHint(token: string | undefined): string | null {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length < 2 || !parts[1]) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as Record<
      string,
      unknown
    >;
    if (typeof payload.email === 'string' && payload.email.trim()) {
      return payload.email.trim();
    }
  } catch {
    // ignore malformed JWT
  }
  return null;
}

function buildBundlePayload(
  scopeType: AuthVaultScopeType,
  scopeKey: string,
  cliProfile: string | null | undefined,
  files: AuthVaultBundleFile[],
  accountHint?: string | null,
): ExtractAuthBundleResult {
  if (files.length === 0) {
    return {
      ok: false,
      portable: true,
      detail: `No credential files found for ${scopeType}:${scopeKey}`,
    };
  }
  let totalBytes = 0;
  for (const file of files) {
    totalBytes += Buffer.from(file.contentBase64, 'base64').byteLength;
  }
  if (totalBytes > MAX_VAULT_BUNDLE_BYTES) {
    return {
      ok: false,
      portable: true,
      detail: `Credential bundle for ${scopeType}:${scopeKey} exceeds 512 KB limit`,
    };
  }
  return {
    ok: true,
    bundle: {
      scopeType,
      scopeKey,
      cliProfile: normalizeProfile(cliProfile),
      contentHash: computeAuthBundleHash(files),
      version: 1,
      accountHint: accountHint ?? null,
      files,
    },
  };
}

export interface ExtractHarnessAuthBundleOptions {
  harness: HarnessType;
  cliProfile?: string | null;
  stateRoot: string;
  baseEnv?: NodeJS.ProcessEnv;
  homeDir?: string;
  sourceDir?: string;
  platform?: NodeJS.Platform;
}

async function firstExistingDir(candidates: readonly (string | undefined)[]): Promise<string | null> {
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      const stat = await fs.stat(candidate);
      if (stat.isDirectory()) return candidate;
    } catch {
      // continue
    }
  }
  return null;
}

export async function extractHarnessAuthBundle(
  options: ExtractHarnessAuthBundleOptions,
): Promise<ExtractAuthBundleResult> {
  const homeDir = options.homeDir ?? os.homedir();
  const baseEnv = options.baseEnv ?? process.env;
  const profile = normalizeProfile(options.cliProfile);
  const platform = options.platform ?? process.platform;
  const vaultDir = getAuthVaultScopeDir(options.stateRoot, 'harness', options.harness, profile);

  switch (options.harness) {
    case 'claude': {
      const candidateDirs = options.sourceDir
        ? [options.sourceDir]
        : [
            await resolveVaultAuthDir(options.stateRoot, 'harness', 'claude', profile).then(
              (d) => d ?? undefined,
            ),
            profile ? path.join(options.stateRoot, 'claude', sanitizeProfileSegment(profile)) : undefined,
            baseEnv.CLAUDE_CONFIG_DIR,
            path.join(homeDir, '.claude'),
          ];
      const dir = await firstExistingDir(candidateDirs);
      const files: AuthVaultBundleFile[] = [];
      let accountHint: string | null = null;

      if (dir) {
        const credBuf = await readFileWithinLimit(path.join(dir, '.credentials.json'));
        if (credBuf) {
          files.push({
            relativePath: '.credentials.json',
            contentBase64: credBuf.toString('base64'),
            mode: 0o600,
          });
        }

        // Only sync minimal auth/account fields from .claude.json if present
        const claudeJsonCandidates = [path.join(dir, '.claude.json')];
        if (dir === path.join(homeDir, '.claude')) {
          claudeJsonCandidates.push(path.join(homeDir, '.claude.json'));
        }
        for (const cjPath of claudeJsonCandidates) {
          const cjBuf = await readFileWithinLimit(cjPath);
          const parsed = cjBuf ? parseJsonSafe(cjBuf) : null;
          if (parsed) {
            const oauthAccount = asRecord(parsed.oauthAccount);
            if (typeof oauthAccount?.emailAddress === 'string') {
              accountHint = oauthAccount.emailAddress.trim() || null;
            } else if (typeof oauthAccount?.displayName === 'string') {
              accountHint = oauthAccount.displayName.trim() || null;
            }
            const minimal: Record<string, unknown> = {};
            for (const key of ['oauthAccount', 'userID', 'hasCompletedOnboarding']) {
              if (parsed[key] !== undefined) minimal[key] = parsed[key];
            }
            if (Object.keys(minimal).length > 0) {
              files.push({
                relativePath: '.claude.json',
                contentBase64: Buffer.from(JSON.stringify(minimal, null, 2), 'utf8').toString(
                  'base64',
                ),
                mode: 0o600,
              });
            }
            break;
          }
        }
      }

      if (files.length === 0 || !files.some((f) => f.relativePath === '.credentials.json')) {
        if (platform === 'darwin' || platform === 'win32') {
          return {
            ok: false,
            portable: false,
            detail:
              'Claude credentials are stored in the OS keyring (or not present on disk) and cannot be exported from this device. Log in on a Linux/K8s runner to sync to all devices.',
          };
        }
      }

      return buildBundlePayload('harness', 'claude', profile, files, accountHint);
    }

    case 'codex': {
      const candidateDirs = options.sourceDir
        ? [options.sourceDir]
        : [
            await resolveVaultAuthDir(options.stateRoot, 'harness', 'codex', profile).then(
              (d) => d ?? undefined,
            ),
            profile ? path.join(options.stateRoot, 'codex', sanitizeProfileSegment(profile)) : undefined,
            baseEnv.CODEX_HOME,
            path.join(homeDir, '.codex'),
          ];
      const dir = await firstExistingDir(candidateDirs);
      const files: AuthVaultBundleFile[] = [];
      let accountHint: string | null = null;

      if (dir) {
        const authBuf = await readFileWithinLimit(path.join(dir, 'auth.json'));
        if (authBuf) {
          files.push({
            relativePath: 'auth.json',
            contentBase64: authBuf.toString('base64'),
            mode: 0o600,
          });
          const parsed = parseJsonSafe(authBuf);
          const tokens = asRecord(parsed?.tokens);
          const idToken = typeof tokens?.id_token === 'string' ? tokens.id_token : undefined;
          accountHint =
            extractJwtEmailHint(idToken) ??
            (typeof parsed?.email === 'string' ? parsed.email.trim() : null);
        }

        const configTomlBuf = await readFileWithinLimit(path.join(dir, 'config.toml'));
        if (configTomlBuf && configTomlBuf.byteLength <= 64 * 1024) {
          files.push({
            relativePath: 'config.toml',
            contentBase64: configTomlBuf.toString('base64'),
            mode: 0o600,
          });
        }
      }

      if (!files.some((f) => f.relativePath === 'auth.json') && (platform === 'darwin' || platform === 'win32')) {
        return {
          ok: false,
          portable: false,
          detail:
            'Codex credentials are stored in the OS keyring or missing on disk. Log in on a Linux/K8s runner to sync to all devices.',
        };
      }

      return buildBundlePayload('harness', 'codex', profile, files, accountHint);
    }

    case 'copilot': {
      const candidateDirs = options.sourceDir
        ? [options.sourceDir]
        : [
            await resolveVaultAuthDir(options.stateRoot, 'harness', 'copilot', profile).then(
              (d) => d ?? undefined,
            ),
            profile ? path.join(options.stateRoot, 'copilot', sanitizeProfileSegment(profile)) : undefined,
            baseEnv.COPILOT_HOME,
            path.join(homeDir, '.copilot'),
          ];
      const dir = await firstExistingDir(candidateDirs);
      const files: AuthVaultBundleFile[] = [];
      let accountHint: string | null = null;
      let hasPortableToken = false;

      if (dir) {
        accountHint = await readCopilotActiveAccount(dir);

        const oauthBuf = await readFileWithinLimit(path.join(dir, 'oauth.token'));
        if (oauthBuf && isSupportedCopilotToken(oauthBuf.toString('utf8'))) {
          files.push({
            relativePath: 'oauth.token',
            contentBase64: oauthBuf.toString('base64'),
            mode: 0o600,
          });
          hasPortableToken = true;
        }

        const configBuf = await readFileWithinLimit(path.join(dir, 'config.json'));
        const configParsed = configBuf ? parseJsonSafe(configBuf) : null;
        if (configParsed) {
          const filtered: Record<string, unknown> = {};
          for (const key of [
            'lastLoggedInUser',
            'loggedInUsers',
            'logged_in_users',
            'authTokens',
            'copilot_tokens',
          ]) {
            if (configParsed[key] !== undefined) filtered[key] = configParsed[key];
          }
          const authTokens = configParsed.authTokens;
          const hasCamelAuthTokens =
            (Array.isArray(authTokens) && authTokens.length > 0) ||
            (authTokens !== null &&
              typeof authTokens === 'object' &&
              !Array.isArray(authTokens) &&
              Object.keys(authTokens as Record<string, unknown>).length > 0);
          if (configParsed.copilot_tokens !== undefined || hasCamelAuthTokens) {
            hasPortableToken = true;
          }
          if (Object.keys(filtered).length > 0) {
            files.push({
              relativePath: 'config.json',
              contentBase64: Buffer.from(JSON.stringify(filtered, null, 2), 'utf8').toString(
                'base64',
              ),
              mode: 0o600,
            });
          }
        }

        for (const extraName of ['apps.json', 'hosts.json']) {
          const extraBuf = await readFileWithinLimit(path.join(dir, extraName));
          if (extraBuf) {
            files.push({
              relativePath: extraName,
              contentBase64: extraBuf.toString('base64'),
              mode: 0o600,
            });
            hasPortableToken = true;
          }
        }
      }

      if (!hasPortableToken) {
        const envTok =
          baseEnv.COPILOT_OAUTH_TOKEN?.trim() ||
          baseEnv.AGENTMESH_COPILOT_OAUTH_TOKEN?.trim() ||
          baseEnv.COPILOT_GITHUB_TOKEN?.trim();
        if (isSupportedCopilotToken(envTok)) {
          files.push({
            relativePath: 'oauth.token',
            contentBase64: Buffer.from(envTok!, 'utf8').toString('base64'),
            mode: 0o600,
          });
          hasPortableToken = true;
        }
      }

      if (!hasPortableToken && accountHint) {
        return {
          ok: false,
          portable: false,
          detail:
            'Copilot CLI token is stored in the OS keyring and cannot be exported from this device. Log in on a Linux/K8s runner to sync to all devices.',
        };
      }

      return buildBundlePayload('harness', 'copilot', profile, files, accountHint);
    }

    case 'agy': {
      const files: AuthVaultBundleFile[] = [];
      const hasVault = await resolveVaultAuthDir(options.stateRoot, 'harness', 'agy', profile);
      const tokenCandidates: string[] = [];
      const credCandidates: string[] = [];

      if (options.sourceDir) {
        tokenCandidates.push(
          path.join(options.sourceDir, 'home', '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
          path.join(options.sourceDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
        );
        credCandidates.push(
          path.join(options.sourceDir, 'config', 'antigravity', 'credential-user-scope'),
          path.join(options.sourceDir, '.config', 'antigravity', 'credential-user-scope'),
        );
      } else {
        if (hasVault) {
          tokenCandidates.push(
            path.join(vaultDir, 'home', '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
          );
          credCandidates.push(
            path.join(vaultDir, 'config', 'antigravity', 'credential-user-scope'),
          );
        }
        if (profile) {
          const agyStateDir = path.join(options.stateRoot, 'agy', sanitizeProfileSegment(profile));
          tokenCandidates.push(
            path.join(agyStateDir, 'home', '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
          );
          credCandidates.push(
            path.join(agyStateDir, 'config', 'antigravity', 'credential-user-scope'),
          );
        }
        tokenCandidates.push(
          path.join(homeDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
        );
        const xdg = baseEnv.XDG_CONFIG_HOME || path.join(homeDir, '.config');
        credCandidates.push(path.join(xdg, 'antigravity', 'credential-user-scope'));
      }

      for (const candidate of tokenCandidates) {
        const buf = await readFileWithinLimit(candidate);
        if (buf && buf.byteLength > 0) {
          files.push({
            relativePath: 'home/.gemini/antigravity-cli/antigravity-oauth-token',
            contentBase64: buf.toString('base64'),
            mode: 0o600,
          });
          break;
        }
      }

      if (
        !files.some(
          (f) => f.relativePath === 'home/.gemini/antigravity-cli/antigravity-oauth-token',
        ) &&
        baseEnv.ANTIGRAVITY_OAUTH_TOKEN?.trim()
      ) {
        files.push({
          relativePath: 'home/.gemini/antigravity-cli/antigravity-oauth-token',
          contentBase64: Buffer.from(baseEnv.ANTIGRAVITY_OAUTH_TOKEN.trim(), 'utf8').toString(
            'base64',
          ),
          mode: 0o600,
        });
      }

      for (const candidate of credCandidates) {
        const buf = await readFileWithinLimit(candidate);
        if (buf && buf.byteLength > 0) {
          files.push({
            relativePath: 'config/antigravity/credential-user-scope',
            contentBase64: buf.toString('base64'),
            mode: 0o600,
          });
          break;
        }
      }

      return buildBundlePayload('harness', 'agy', profile, files, null);
    }
  }
}

export interface ExtractCompanionAuthBundleOptions {
  scopeKey: string;
  stateDirs: readonly string[];
  stateRoot: string;
  binary?: string;
  homeDir?: string;
  sourceDir?: string;
  /** Prefer reading live native login directories (`'native'`) vs existing vault dir (`'vault'`). */
  sourcePreference?: 'native' | 'vault';
  /** Explicit XDG_CONFIG_HOME directory to check for `.config/aip/*` on POSIX. */
  xdgConfigHome?: string;
  platform?: NodeJS.Platform;
  /** Windows `%APPDATA%` directory; used to normalize `%APPDATA%\aip` into `.config/aip/*`. */
  appDataDir?: string;
}

async function walkCompanionStateDir(
  dir: string,
  relPrefix: string,
  out: AuthVaultBundleFile[],
  budget: { remainingBytes: number },
): Promise<void> {
  let entries: fsSync.Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const rel = `${relPrefix}/${entry.name}`;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIR_NAMES.has(entry.name.toLowerCase())) continue;
      await walkCompanionStateDir(full, rel, out, budget);
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (SKIP_FILE_EXTS.has(ext)) continue;
      const buf = await readFileWithinLimit(full);
      if (!buf) continue;
      if (buf.byteLength > budget.remainingBytes) continue;
      budget.remainingBytes -= buf.byteLength;
      out.push({
        relativePath: rel,
        contentBase64: buf.toString('base64'),
        mode: 0o600,
      });
    }
  }
}

export async function extractCompanionAuthBundle(
  options: ExtractCompanionAuthBundleOptions,
): Promise<ExtractAuthBundleResult> {
  const homeDir = options.homeDir ?? os.homedir();
  const platform = options.platform ?? process.platform;
  const preferNative = options.sourcePreference === 'native';
  const vaultDir = preferNative
    ? null
    : await resolveVaultAuthDir(options.stateRoot, 'companion', options.scopeKey, '');
  const baseDir = options.sourceDir ?? vaultDir ?? homeDir;

  const files: AuthVaultBundleFile[] = [];
  const budget = { remainingBytes: MAX_VAULT_BUNDLE_BYTES };
  const dirs = new Set<string>();

  for (const rawDir of options.stateDirs) {
    const trimmed = rawDir.trim();
    if (SAFE_STATE_DIR_RE.test(trimmed)) {
      dirs.add(trimmed);
    }
  }
  const normalizedBinary = options.binary
    ? stripWindowsExecutableExtension(path.basename(options.binary.trim())).toLowerCase()
    : '';
  const isAipScope =
    dirs.has('.aip') || options.scopeKey.toLowerCase() === 'aip' || normalizedBinary === 'aip';
  if (isAipScope) {
    dirs.add('.config/aip');
  }

  const trimmedAppData = options.appDataDir?.trim();

  // On Windows native capture, read `%APPDATA%\aip` FIRST so a stale
  // `~/.config/aip` copy never masks a fresh `aip.exe login`.
  if (isAipScope && platform === 'win32' && preferNative && trimmedAppData) {
    await walkCompanionStateDir(
      path.join(trimmedAppData, 'aip'),
      '.config/aip',
      files,
      budget,
    );
  }

  const hasAipConfigFiles = () => files.some((f) => f.relativePath.startsWith('.config/aip/'));
  const xdgConfigHome = options.xdgConfigHome?.trim();

  for (const dirRel of dirs) {
    if (dirRel === '.config/aip' && hasAipConfigFiles()) {
      continue;
    }
    if (dirRel === '.config/aip' && preferNative && xdgConfigHome) {
      await walkCompanionStateDir(
        path.join(xdgConfigHome, 'aip'),
        '.config/aip',
        files,
        budget,
      );
      if (hasAipConfigFiles()) {
        continue;
      }
    }
    await walkCompanionStateDir(path.join(baseDir, dirRel), dirRel, files, budget);
  }

  // Windows fallback: `aip.exe` stores credentials in %APPDATA%\aip instead of
  // ~/.config/aip. Normalize those files into `.config/aip/*` so the portable
  // bundle format is shared across Linux/macOS and Windows runners.
  if (isAipScope && !hasAipConfigFiles() && trimmedAppData) {
    await walkCompanionStateDir(
      path.join(trimmedAppData, 'aip'),
      '.config/aip',
      files,
      budget,
    );
  }

  // Filter out ephemeral lock/update-check files
  const filtered = files.filter(
    (f) =>
      !f.relativePath.endsWith('/update-check') &&
      !f.relativePath.endsWith('/session.lock') &&
      !f.relativePath.endsWith('.lock'),
  );

  const result = buildBundlePayload('companion', options.scopeKey, '', filtered, null);
  if (!result.ok) {
    return result;
  }
  const validation = validateAuthVaultBundleFiles(result.bundle);
  if (!validation.valid) {
    return {
      ok: false,
      portable: true,
      detail: `Refusing to capture invalid companion credential (${validation.file}): ${validation.detail}`,
    };
  }
  return result;
}

/**
 * Builds an environment overlay pointing `XDG_CONFIG_HOME` to a synced
 * companion vault directory (e.g. `$STATE_ROOT/auth-vault/companion/<id>/default/.config`)
 * when a `.config` directory is present in that vault bundle.
 */
export async function buildCompanionVaultEnv(
  stateRoot: string,
  companionKeys: readonly (string | undefined | null)[],
  baseEnv: NodeJS.ProcessEnv = process.env,
): Promise<NodeJS.ProcessEnv> {
  if ((baseEnv.AGENTMESH_AUTH_SYNC ?? process.env.AGENTMESH_AUTH_SYNC) === 'false') {
    return baseEnv;
  }
  for (const rawKey of companionKeys) {
    const key = rawKey?.trim();
    if (!key) continue;
    const vaultDir = await resolveVaultAuthDir(stateRoot, 'companion', key, '');
    if (!vaultDir) continue;
    const xdgDir = path.join(vaultDir, '.config');
    try {
      const stat = await fs.stat(xdgDir);
      if (stat.isDirectory()) {
        return {
          ...baseEnv,
          XDG_CONFIG_HOME: xdgDir,
        };
      }
    } catch {
      // no .config in this vault dir
    }
  }
  return baseEnv;
}

export interface RehashAppliedVaultBundleOptions {
  /** Companion binary (e.g. `aip`); lets UUID-keyed scopes resolve `.config/aip/*`. */
  companionBinary?: string;
  /** Platform override so Windows read-back is deterministic in tests. */
  platform?: NodeJS.Platform;
  /** Windows `%APPDATA%` override for the `aip.exe` credential mirror read-back. */
  appDataDir?: string;
  /** Linux/macOS XDG config home override used to mirror rotated `.config/aip/*` bundles. */
  xdgConfigHome?: string;
  /** Home directory override used when mirroring rotated `.config/aip/*` bundles on POSIX. */
  homeDir?: string;
  /** Optional ACL helper override for Windows native mirroring. */
  execFn?: Win32AclExecFn;
}

/**
 * Windows read-back: `aip.exe` rotates OAuth tokens in `%APPDATA%\aip`, but
 * `applyAuthVaultBundle` only mirrors vault -> `%APPDATA%` one-way. Copy any
 * newer/rotated `%APPDATA%\aip` files back into `vaultDir/.config/aip/*` so the
 * next rehash picks them up and the refreshed credentials can be pushed to peer
 * runners. Vault files are only overwritten when the APPDATA copy is newer (or
 * the vault copy is missing), so a bundle freshly applied by a peer sync is
 * never regressed by a stale local mirror.
 */
async function syncWin32AipAppDataIntoVault(
  vaultDir: string,
  appDataDir: string,
): Promise<number> {
  const appDataAipDir = path.join(appDataDir, 'aip');
  const vaultAipDir = path.join(vaultDir, '.config', 'aip');
  let copied = 0;

  async function walk(srcDir: string, relPrefix: string): Promise<void> {
    let entries: fsSync.Dirent[];
    try {
      entries = await fs.readdir(srcDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const full = path.join(srcDir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIR_NAMES.has(entry.name.toLowerCase())) continue;
        await walk(full, rel);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (SKIP_FILE_EXTS.has(ext)) continue;
        const buf = await readFileWithinLimit(full);
        if (!buf || buf.byteLength > MAX_VAULT_FILE_BYTES) continue;
        if (rel.toLowerCase() === 'session.json') {
          const validation = validateAipSessionJson(buf);
          if (!validation.valid) {
            continue;
          }
        }
        const vaultPath = path.join(vaultAipDir, rel);
        let vaultBuf: Buffer | null = null;
        try {
          vaultBuf = await fs.readFile(vaultPath);
        } catch {
          vaultBuf = null;
        }
        if (vaultBuf && vaultBuf.equals(buf)) continue;
        let copyBack = false;
        if (!vaultBuf) {
          copyBack = true;
        } else {
          try {
            const [srcStat, vaultStat] = await Promise.all([
              fs.stat(full),
              fs.stat(vaultPath),
            ]);
            copyBack = srcStat.mtimeMs >= vaultStat.mtimeMs;
          } catch {
            copyBack = true;
          }
        }
        if (!copyBack) continue;
        await fs.mkdir(path.dirname(vaultPath), { recursive: true, mode: 0o700 }).catch(
          () => undefined,
        );
        const tmpPath = `${vaultPath}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
        await fs.writeFile(tmpPath, buf, { mode: 0o600 });
        await fs.rename(tmpPath, vaultPath);
        copied += 1;
      }
    }
  }

  await walk(appDataAipDir, '');
  return copied;
}

/**
 * Re-hashes an already-applied vault directory after a turn completes to detect
 * OAuth token refreshes performed by the CLI subprocess.
 */
export async function rehashAppliedVaultBundle(
  stateRoot: string,
  scopeType: AuthVaultScopeType,
  scopeKey: string,
  cliProfile?: string | null,
  companionStateDirs?: readonly string[],
  options: RehashAppliedVaultBundleOptions = {},
): Promise<AuthVaultBundlePayload | null> {
  const profile = normalizeProfile(cliProfile);
  const vaultDir = await resolveVaultAuthDir(stateRoot, scopeType, scopeKey, profile);
  if (!vaultDir) return null;

  return withHashesLock(async () => {
    const hashes = await readHashesRecord(stateRoot);
    const key = formatAuthVaultBundleKey(scopeType, scopeKey, profile);
    const previousEntry = hashes[key];
    const previousHash = previousEntry?.contentHash;
    if (!previousHash) return null;
    const baseVersion = previousEntry?.version ?? null;

    let extracted: ExtractAuthBundleResult;
    let updatedMirroredFiles: string[] | undefined;
    if (scopeType === 'harness') {
      extracted = await extractHarnessAuthBundle({
        harness: scopeKey as HarnessType,
        cliProfile: profile,
        stateRoot,
        sourceDir: vaultDir,
      });
    } else {
      // Windows: read rotated `aip.exe` credentials from %APPDATA%\aip back into
      // the vault dir before hashing, so the refresh syncs to peer runners.
      const platform = options.platform ?? process.platform;
      const appDataDir = options.appDataDir?.trim() || undefined;
      const normalizedBinary = options.companionBinary
        ? stripWindowsExecutableExtension(path.basename(options.companionBinary.trim())).toLowerCase()
        : '';
      const isAipScope =
        normalizedBinary === 'aip' || scopeKey.toLowerCase() === 'aip';
      if (platform === 'win32' && appDataDir && isAipScope) {
        await syncWin32AipAppDataIntoVault(vaultDir, appDataDir).catch(() => undefined);
      }
      extracted = await extractCompanionAuthBundle({
        scopeKey,
        stateDirs: companionStateDirs ?? [],
        stateRoot,
        sourceDir: vaultDir,
        sourcePreference: 'vault',
        binary: options.companionBinary,
        platform: options.platform,
        appDataDir: platform === 'win32' ? appDataDir : undefined,
      });
      if (
        extracted.ok &&
        extracted.bundle.contentHash !== previousHash &&
        platform !== 'win32' &&
        isAipScope &&
        (options.xdgConfigHome?.trim() || options.homeDir?.trim())
      ) {
        const aipFiles = extracted.bundle.files.filter((file) =>
          file.relativePath.replace(/\\/g, '/').startsWith('.config/aip/'),
        );
        const mirrorDir = resolveCompanionAipMirrorDir({
          platform,
          xdgConfigHome: options.xdgConfigHome,
          homeDir: options.homeDir,
        });
        if (mirrorDir && aipFiles.length > 0) {
          updatedMirroredFiles = await mirrorCompanionAipFiles(
            mirrorDir,
            aipFiles,
            previousEntry?.mirroredFiles ?? null,
            { platform, execFn: options.execFn },
          ).catch(() => undefined);
        }
      }
    }

    if (!extracted.ok) return null;
    if (extracted.bundle.contentHash === previousHash) return null;

    const nextVersion = (previousEntry?.version ?? 0) + 1;
    hashes[key] = {
      contentHash: extracted.bundle.contentHash,
      version: nextVersion,
      accountHint: extracted.bundle.accountHint ?? previousEntry?.accountHint ?? null,
      updatedAt: new Date().toISOString(),
      // Preserve the vault-managed and mirrored file sets so subsequent syncs
      // still know which auth files to prune after an in-place OAuth refresh.
      managedFiles: previousEntry?.managedFiles,
      mirroredFiles: updatedMirroredFiles ?? previousEntry?.mirroredFiles,
    };
    await writeHashesRecord(stateRoot, hashes);

    return {
      ...extracted.bundle,
      version: nextVersion,
      ...(baseVersion !== null ? { baseVersion } : {}),
    };
  });
}

export interface QuarantineCorruptAipOptions {
  stateRoot: string;
  companionKeys?: readonly string[];
  platform?: NodeJS.Platform;
  appDataDir?: string;
  xdgConfigHome?: string;
  homeDir?: string;
}

export interface QuarantineCorruptAipResult {
  quarantinedPaths: string[];
  reasons: string[];
}

/**
 * Inspects native, PVC, and applied companion vault `aip/session.json` paths
 * and moves any file that fails `aip`'s decoder (`corruptForCli: true`) into
 * `$STATE_ROOT/corrupt-backups/aip/` before launching `aip login`.
 *
 * Valid signed-in files and clean `signed_out` records are left untouched.
 */
export async function quarantineCorruptAipSessionFiles(
  options: QuarantineCorruptAipOptions,
): Promise<QuarantineCorruptAipResult> {
  const platform = options.platform ?? process.platform;
  const candidatePaths: string[] = [];
  const nativeMirrorDir = resolveCompanionAipMirrorDir({
    platform,
    appDataDir: options.appDataDir,
    xdgConfigHome: options.xdgConfigHome,
    homeDir: options.homeDir,
  });
  if (nativeMirrorDir) {
    candidatePaths.push(path.join(nativeMirrorDir, 'session.json'));
  }
  if (platform !== 'win32') {
    const homeDir = options.homeDir?.trim();
    if (homeDir) {
      candidatePaths.push(path.join(homeDir, '.config', 'aip', 'session.json'));
    }
    candidatePaths.push(
      path.join(options.stateRoot, '.config', 'aip', 'session.json'),
      path.join(options.stateRoot, '.aip', 'session.json'),
    );
  }
  for (const rawKey of options.companionKeys ?? []) {
    const key = rawKey?.trim();
    if (!key) continue;
    candidatePaths.push(
      path.join(
        getAuthVaultScopeDir(options.stateRoot, 'companion', key, ''),
        '.config',
        'aip',
        'session.json',
      ),
    );
  }

  const seen = new Set<string>();
  const quarantinedPaths: string[] = [];
  const reasons: string[] = [];
  const backupDir = path.join(options.stateRoot, 'corrupt-backups', 'aip');

  for (const candidate of candidatePaths) {
    const resolved = path.resolve(candidate);
    if (seen.has(resolved)) continue;
    seen.add(resolved);

    let stat: fsSync.Stats;
    try {
      stat = await fs.lstat(resolved);
    } catch {
      continue;
    }
    if (!stat.isFile() || stat.isSymbolicLink()) continue;

    let corruptDetail: string | null = null;
    if (stat.size > MAX_VAULT_FILE_BYTES) {
      corruptDetail = `aip session.json exceeds ${MAX_VAULT_FILE_BYTES} bytes`;
    } else {
      let buf: Buffer;
      try {
        buf = await fs.readFile(resolved);
      } catch {
        continue;
      }
      const validation = validateAipSessionJson(buf);
      if (!validation.valid && validation.corruptForCli) {
        corruptDetail = validation.detail;
      }
    }

    if (!corruptDetail) continue;

    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const rand = crypto.randomBytes(4).toString('hex');
    const backupPath = path.join(backupDir, `session.json.corrupt.${stamp}-${rand}`);
    try {
      await fs.mkdir(backupDir, { recursive: true, mode: 0o700 });
      try {
        await fs.rename(resolved, backupPath);
      } catch {
        const raw = await fs.readFile(resolved).catch(() => null);
        if (raw) {
          await fs.writeFile(backupPath, raw, { mode: 0o600 }).catch(() => undefined);
        }
        await fs.rm(resolved, { force: true });
      }
      if (platform !== 'win32') {
        await fs.chmod(backupPath, 0o600).catch(() => undefined);
      }
    } catch {
      await fs.rm(resolved, { force: true }).catch(() => undefined);
    }

    quarantinedPaths.push(resolved);
    reasons.push(corruptDetail);
  }

  return { quarantinedPaths, reasons };
}
