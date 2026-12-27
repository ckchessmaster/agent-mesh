import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';

declare const __AGENTMESH_STANDALONE_BINARY__: boolean | undefined;

export interface StandaloneBinaryCheckOptions {
  standaloneBinary?: boolean;
  isSea?: boolean;
  argv1?: string;
}

/**
 * Returns `true` when running inside a compiled standalone runner executable
 * (Bun `--compile` or Node SEA), rather than from source / `tsx` / `node dist/`.
 */
export function isStandaloneRunnerBinary(options: StandaloneBinaryCheckOptions = {}): boolean {
  const standalone =
    options.standaloneBinary ??
    (typeof __AGENTMESH_STANDALONE_BINARY__ === 'boolean' && __AGENTMESH_STANDALONE_BINARY__);
  if (standalone) {
    return true;
  }

  if (options.isSea === true) {
    return true;
  }
  if (options.isSea === undefined) {
    try {
      const sea = createRequire(import.meta.url)('node:sea') as { isSea?: () => boolean };
      if (typeof sea?.isSea === 'function' && sea.isSea()) {
        return true;
      }
    } catch {
      // node:sea unavailable or not running inside Node SEA
    }
  }

  const argv1 = options.argv1 ?? process.argv[1];
  if (typeof argv1 === 'string' && /(?:^|[\\/])(?:\$bunfs|~BUN)(?:[\\/]|$)/i.test(argv1)) {
    return true;
  }

  return false;
}

export const DEFAULT_ALLOWED_UPDATE_HOSTS = [
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'github-releases.githubusercontent.com',
] as const;

/**
 * Computes the staged binary path next to `execPath`, preserving the `.exe`
 * extension on Windows so spawning `--apply-update` succeeds directly.
 */
export function buildStagedBinaryPath(execPath: string): string {
  if (/\.exe$/i.test(execPath)) {
    return `${execPath.slice(0, -4)}.new.exe`;
  }
  return `${execPath}.new`;
}

export function isAllowedUpdateUrl(
  rawUrl: string,
  allowedHosts: readonly string[] = DEFAULT_ALLOWED_UPDATE_HOSTS,
): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') {
      return false;
    }
    const hostname = parsed.hostname.toLowerCase();
    return allowedHosts.some((host) => host.toLowerCase() === hostname);
  } catch {
    return false;
  }
}

export interface DownloadAndVerifyOptions {
  url: string;
  expectedSha256: string;
  stagedPath: string;
  allowedHosts?: readonly string[];
  fetchImpl?: typeof fetch;
  onProgress?: (pct: number) => void;
  onVerifying?: () => void;
}

export async function downloadAndVerifyBinary(opts: DownloadAndVerifyOptions): Promise<void> {
  const allowedHosts = opts.allowedHosts ?? DEFAULT_ALLOWED_UPDATE_HOSTS;
  if (!isAllowedUpdateUrl(opts.url, allowedHosts)) {
    throw new Error(`Refusing to download runner update from disallowed URL: ${opts.url}`);
  }

  const normalizedExpected = opts.expectedSha256.trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(normalizedExpected)) {
    throw new Error('Invalid expected SHA-256 checksum');
  }

  const fetchImpl = opts.fetchImpl ?? fetch;
  await fs.mkdir(path.dirname(opts.stagedPath), { recursive: true });

  let fileHandle: fs.FileHandle | null = null;
  try {
    const response = await fetchImpl(opts.url, {
      headers: { 'User-Agent': 'agentmesh-runner-updater' },
    });
    if (response.url && !isAllowedUpdateUrl(response.url, allowedHosts)) {
      throw new Error(`Update download redirected to disallowed URL: ${response.url}`);
    }
    if (!response.ok || !response.body) {
      throw new Error(`Failed to download update binary (HTTP ${response.status})`);
    }

    const totalBytesHeader = response.headers.get('content-length');
    const totalBytes = totalBytesHeader ? Number(totalBytesHeader) : 0;

    fileHandle = await fs.open(opts.stagedPath, 'w');
    const hash = createHash('sha256');
    const reader = response.body.getReader();
    let downloadedBytes = 0;
    let lastReportedPct = -1;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      hash.update(value);
      await fileHandle.write(value);
      downloadedBytes += value.byteLength;

      if (opts.onProgress && totalBytes > 0) {
        const pct = Math.min(100, Math.floor((downloadedBytes / totalBytes) * 100));
        if (pct >= lastReportedPct + 5 || pct === 100) {
          lastReportedPct = pct;
          opts.onProgress(pct);
        }
      }
    }

    await fileHandle.close();
    fileHandle = null;

    opts.onVerifying?.();

    const actualBuf = Buffer.from(hash.digest('hex'), 'hex');
    const expectedBuf = Buffer.from(normalizedExpected, 'hex');
    if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
      throw new Error(
        `SHA-256 verification failed for downloaded runner binary (expected ${normalizedExpected}, got ${actualBuf.toString('hex')})`,
      );
    }

    if (process.platform !== 'win32') {
      await fs.chmod(opts.stagedPath, 0o755);
    }
  } catch (err) {
    if (fileHandle) {
      await fileHandle.close().catch(() => {});
    }
    await fs.unlink(opts.stagedPath).catch(() => {});
    throw err;
  }
}

export interface SpawnApplyHelperOptions {
  stagedPath: string;
  targetPath: string;
  backupPath?: string;
  parentPid?: number;
  healthMs?: number;
  background?: boolean;
  spawnImpl?: typeof spawn;
}

export function spawnDetachedApplyHelper(opts: SpawnApplyHelperOptions): ChildProcess {
  const backupPath = opts.backupPath ?? `${opts.targetPath}.bak`;
  const parentPid = opts.parentPid ?? process.pid;
  const background = opts.background ?? process.argv.includes('--background');
  const args = [
    '--apply-update',
    '--parent-pid',
    String(parentPid),
    '--target',
    opts.targetPath,
    '--backup',
    backupPath,
    ...(opts.healthMs !== undefined ? ['--health-ms', String(opts.healthMs)] : []),
    ...(background ? ['--background'] : []),
  ];

  const spawnFn = opts.spawnImpl ?? spawn;
  const child = spawnFn(opts.stagedPath, args, {
    cwd: path.dirname(opts.targetPath),
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.unref();
  return child;
}

export interface ApplyUpdateArgs {
  parentPid: number;
  targetPath: string;
  backupPath: string;
  healthMs: number;
  background: boolean;
}

export function parseApplyUpdateArgs(argv: readonly string[]): ApplyUpdateArgs {
  let parentPid = 0;
  let targetPath = '';
  let backupPath = '';
  let healthMs = 5_000;
  let background = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--parent-pid' && argv[i + 1]) {
      parentPid = Number(argv[++i]);
    } else if (arg.startsWith('--parent-pid=')) {
      parentPid = Number(arg.slice('--parent-pid='.length));
    } else if (arg === '--target' && argv[i + 1]) {
      targetPath = argv[++i]!;
    } else if (arg.startsWith('--target=')) {
      targetPath = arg.slice('--target='.length);
    } else if (arg === '--backup' && argv[i + 1]) {
      backupPath = argv[++i]!;
    } else if (arg.startsWith('--backup=')) {
      backupPath = arg.slice('--backup='.length);
    } else if (arg === '--health-ms' && argv[i + 1]) {
      healthMs = Number(argv[++i]);
    } else if (arg.startsWith('--health-ms=')) {
      healthMs = Number(arg.slice('--health-ms='.length));
    } else if (arg === '--background') {
      background = true;
    }
  }

  if (!Number.isInteger(parentPid) || parentPid <= 0) {
    throw new Error('--apply-update requires a valid --parent-pid');
  }
  if (!targetPath.trim()) {
    throw new Error('--apply-update requires --target');
  }
  const resolvedTarget = path.resolve(targetPath);
  const resolvedBackup = backupPath.trim()
    ? path.resolve(backupPath)
    : `${resolvedTarget}.bak`;
  const normalizedHealthMs = Number.isFinite(healthMs) && healthMs >= 0 ? healthMs : 5_000;

  return {
    parentPid,
    targetPath: resolvedTarget,
    backupPath: resolvedBackup,
    healthMs: normalizedHealthMs,
    background,
  };
}

export function defaultIsPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    // EPERM means process exists but we lack signal permission
    return code === 'EPERM';
  }
}

export interface ApplyUpdateHelperDeps {
  selfExecPath?: string;
  sleep?: (ms: number) => Promise<void>;
  isPidAlive?: (pid: number) => boolean;
  spawnImpl?: typeof spawn;
  renameImpl?: (oldPath: string, newPath: string) => Promise<void>;
  copyFileImpl?: (src: string, dest: string) => Promise<void>;
  unlinkImpl?: (targetPath: string) => Promise<void>;
  chmodImpl?: (targetPath: string, mode: number) => Promise<void>;
  platform?: NodeJS.Platform;
  parentWaitTimeoutMs?: number;
  fileRetryTimeoutMs?: number;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function retryFileOp(
  op: () => Promise<void>,
  timeoutMs: number,
  sleep: (ms: number) => Promise<void>,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    try {
      await op();
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      const retryable = code === 'EBUSY' || code === 'EPERM' || code === 'EACCES';
      if (!retryable || Date.now() >= deadline) {
        throw err;
      }
      await sleep(250);
    }
  }
}

export async function waitForPidExit(
  pid: number,
  timeoutMs: number,
  isPidAlive: (pid: number) => boolean,
  sleep: (ms: number) => Promise<void>,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (isPidAlive(pid)) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for parent runner PID ${pid} to exit`);
    }
    await sleep(200);
  }
}

function launchTargetRunner(
  targetPath: string,
  stagedPath: string,
  spawnImpl: typeof spawn,
  background = false,
): ChildProcess {
  const launchArgs = background ? ['--background'] : [];
  return spawnImpl(targetPath, launchArgs, {
    cwd: path.dirname(targetPath),
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: {
      ...process.env,
      AGENTMESH_CLEANUP_STAGED_BINARY: stagedPath,
    },
  });
}

async function monitorChildHealth(child: ChildProcess, healthMs: number): Promise<boolean> {
  if (healthMs <= 0) {
    child.unref();
    return true;
  }

  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (healthy: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off('exit', onExit);
      child.off('error', onError);
      resolve(healthy);
    };

    const onExit = (code: number | null) => {
      finish(code === 0);
    };
    const onError = () => {
      finish(false);
    };

    const timer = setTimeout(() => {
      child.unref();
      finish(true);
    }, healthMs);

    child.once('exit', onExit);
    child.once('error', onError);
  });
}

export async function runApplyUpdateHelper(
  argv: readonly string[],
  deps: ApplyUpdateHelperDeps = {},
): Promise<number> {
  const args = parseApplyUpdateArgs(argv);
  const sleep = deps.sleep ?? defaultSleep;
  const isPidAlive = deps.isPidAlive ?? defaultIsPidAlive;
  const spawnImpl = deps.spawnImpl ?? spawn;
  const renameImpl = deps.renameImpl ?? fs.rename;
  const copyFileImpl = deps.copyFileImpl ?? fs.copyFile;
  const unlinkImpl = deps.unlinkImpl ?? fs.unlink;
  const chmodImpl = deps.chmodImpl ?? fs.chmod;
  const platform = deps.platform ?? process.platform;
  const selfExecPath = deps.selfExecPath ?? process.execPath;
  const parentWaitTimeoutMs = deps.parentWaitTimeoutMs ?? 30_000;
  const fileRetryTimeoutMs = deps.fileRetryTimeoutMs ?? 10_000;

  await waitForPidExit(args.parentPid, parentWaitTimeoutMs, isPidAlive, sleep);

  // Rotate current binary -> .bak (removing stale .bak first if present)
  await retryFileOp(
    async () => {
      await unlinkImpl(args.backupPath).catch((err) => {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if (code !== 'ENOENT') throw err;
      });
    },
    fileRetryTimeoutMs,
    sleep,
  );

  let rotatedBackup = false;
  await retryFileOp(
    async () => {
      try {
        await renameImpl(args.targetPath, args.backupPath);
        rotatedBackup = true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if (code === 'ENOENT') {
          rotatedBackup = false;
          return;
        }
        throw err;
      }
    },
    fileRetryTimeoutMs,
    sleep,
  );

  try {
    await retryFileOp(
      async () => {
        await copyFileImpl(selfExecPath, args.targetPath);
        if (platform !== 'win32') {
          await chmodImpl(args.targetPath, 0o755);
        }
      },
      fileRetryTimeoutMs,
      sleep,
    );
  } catch (err) {
    if (rotatedBackup) {
      await renameImpl(args.backupPath, args.targetPath).catch(() => {});
    }
    throw err;
  }

  const newChild = launchTargetRunner(args.targetPath, selfExecPath, spawnImpl, args.background);
  const healthy = await monitorChildHealth(newChild, args.healthMs);
  if (healthy) {
    return 0;
  }

  // Rollback to backup and relaunch
  if (rotatedBackup) {
    await retryFileOp(
      async () => {
        await unlinkImpl(args.targetPath).catch((err) => {
          const code = (err as NodeJS.ErrnoException | null)?.code;
          if (code !== 'ENOENT') throw err;
        });
        await renameImpl(args.backupPath, args.targetPath);
      },
      fileRetryTimeoutMs,
      sleep,
    ).catch(() => {});
  }

  const rollbackChild = launchTargetRunner(
    args.targetPath,
    selfExecPath,
    spawnImpl,
    args.background,
  );
  rollbackChild.unref();
  return 1;
}

export async function cleanupStaleUpdateArtifacts(
  execDir: string,
  stagedPathFromEnv: string | undefined = process.env.AGENTMESH_CLEANUP_STAGED_BINARY,
  deps: {
    sleep?: (ms: number) => Promise<void>;
    maxRetries?: number;
    retryDelayMs?: number;
    unlinkImpl?: (filePath: string) => Promise<void>;
  } = {},
): Promise<void> {
  const sleep = deps.sleep ?? defaultSleep;
  const maxRetries = deps.maxRetries ?? 6;
  const retryDelayMs = deps.retryDelayMs ?? 2_000;
  const unlinkImpl = deps.unlinkImpl ?? fs.unlink;

  const tryUnlinkWithRetry = async (filePath: string) => {
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      try {
        await unlinkImpl(filePath);
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if (code === 'ENOENT') return;
        const retryable = code === 'EBUSY' || code === 'EPERM' || code === 'EACCES';
        if (!retryable || attempt >= maxRetries) {
          return;
        }
        await sleep(retryDelayMs);
      }
    }
  };

  const normalizedEnvPath = stagedPathFromEnv?.trim()
    ? path.resolve(stagedPathFromEnv.trim())
    : null;
  if (normalizedEnvPath) {
    await tryUnlinkWithRetry(normalizedEnvPath);
  }

  try {
    const entries = await fs.readdir(execDir);
    for (const entry of entries) {
      if (
        entry.endsWith('.new.exe') ||
        entry.endsWith('.exe.new') ||
        entry.endsWith('.update.tmp') ||
        (entry.startsWith('agentmesh-runner-') && entry.endsWith('.new'))
      ) {
        const fullPath = path.resolve(execDir, entry);
        if (normalizedEnvPath && fullPath.toLowerCase() === normalizedEnvPath.toLowerCase()) {
          continue;
        }
        await tryUnlinkWithRetry(fullPath);
      }
    }
  } catch {
    // Ignore directory scan errors
  }
}
