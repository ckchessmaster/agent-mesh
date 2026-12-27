import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createHash, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { RunnerLastUpdateResultSchema, type RunnerLastUpdateResult } from '@agentmesh/shared';
import { DEFAULT_WINDOWS_AUTOSTART_TASK_NAME } from '../autostart/index.js';

export const UPDATE_STAGING_DIRNAME = '.update';
export const LAST_UPDATE_RESULT_FILENAME = 'last-update-result.json';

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
 * Computes the staged binary path inside `<dir>/.update/`, preserving the `.exe`
 * extension on Windows so spawning `--apply-update` succeeds directly without
 * exposing `.new.exe` alongside the main executable.
 */
export function buildStagedBinaryPath(execPath: string): string {
  const pathImpl = /^[a-zA-Z]:[\\/]|\\/.test(execPath) ? path.win32 : path;
  const dir = pathImpl.dirname(execPath);
  const base = pathImpl.basename(execPath);
  const stagedName = /\.exe$/i.test(base) ? `${base.slice(0, -4)}.new.exe` : `${base}.new`;
  return pathImpl.join(dir, UPDATE_STAGING_DIRNAME, stagedName);
}

/**
 * Returns `true` when `execPath` looks like a temporary staged update binary
 * (either in `<dir>/.update/` or legacy root-level `*.new.exe` / `*.exe.new`).
 */
export function isStagedUpdateBinaryPath(execPath: string): boolean {
  const lower = execPath.toLowerCase();
  const base = path.basename(lower);
  if (
    base.endsWith('.new.exe') ||
    base.endsWith('.exe.new') ||
    (base.startsWith('agentmesh-runner-') && base.endsWith('.new'))
  ) {
    return true;
  }
  const parentName = path.basename(path.dirname(lower));
  if (parentName === UPDATE_STAGING_DIRNAME && (base.endsWith('.new') || base.endsWith('.new.exe'))) {
    return true;
  }
  return false;
}

export function resolveLastUpdateResultPath(execDir: string): string {
  return path.join(execDir, UPDATE_STAGING_DIRNAME, LAST_UPDATE_RESULT_FILENAME);
}

export async function readLastUpdateResult(
  execDir: string,
): Promise<RunnerLastUpdateResult | null> {
  const filePath = resolveLastUpdateResultPath(execDir);
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const unknown = JSON.parse(raw) as unknown;
    if (typeof unknown !== 'object' || unknown === null) {
      return null;
    }
    const record = unknown as Record<string, unknown>;
    // Normalize before validating against the same schema the server applies to
    // `runner_hello`, so a malformed field (e.g. a non-datetime timestamp) is
    // ignored here instead of silently breaking runner registration there.
    const candidate = {
      status: record.status,
      ...(typeof record.targetVersion === 'string' && record.targetVersion.trim()
        ? { targetVersion: record.targetVersion.trim() }
        : {}),
      ...(typeof record.message === 'string'
        ? { message: record.message.trim().slice(0, 1000) }
        : {}),
      timestamp: record.timestamp,
    };
    const parsed = RunnerLastUpdateResultSchema.safeParse(candidate);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export async function writeLastUpdateResult(
  execDir: string,
  result: RunnerLastUpdateResult,
): Promise<void> {
  const filePath = resolveLastUpdateResultPath(execDir);
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  try {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(tmpPath, JSON.stringify(result, null, 2), 'utf8');
    await fs.rename(tmpPath, filePath);
  } catch {
    await fs.unlink(tmpPath).catch(() => {});
  }
}

export async function clearLastUpdateResult(execDir: string): Promise<void> {
  const filePath = resolveLastUpdateResultPath(execDir);
  await fs.unlink(filePath).catch((err) => {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code !== 'ENOENT') {
      // Ignore cleanup errors
    }
  });
}

export async function appendUpdateHelperLog(
  logPath: string | undefined,
  level: 'INFO' | 'WARN' | 'ERROR',
  message: string,
): Promise<void> {
  if (!logPath) return;
  try {
    await fs.mkdir(path.dirname(logPath), { recursive: true });
    const line = `[${new Date().toISOString()}] [${level}] [apply-update] ${message}\n`;
    await fs.appendFile(logPath, line, 'utf8');
  } catch {
    // Never throw from helper logging
  }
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
  logFile?: string;
  targetVersion?: string;
  taskName?: string;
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
    ...(opts.logFile ? ['--log-file', opts.logFile] : []),
    ...(opts.targetVersion ? ['--target-version', opts.targetVersion] : []),
    ...(opts.taskName ? ['--task-name', opts.taskName] : []),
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

/**
 * Waits for a newly spawned detached helper process to emit `'spawn'`.
 * Rejects on `'error'`, early `'exit'`, or timeout so the parent runner does
 * not exit if Defender/SmartScreen/AppLocker blocks the staged binary.
 */
export async function waitForHelperSpawn(
  child: ChildProcess,
  timeoutMs = 5_000,
): Promise<void> {
  if (typeof child?.once !== 'function') {
    return;
  }
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      child.off?.('spawn', onSpawn);
      child.off?.('error', onError);
      child.off?.('exit', onExit);
    };
    const onSpawn = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        new Error(
          `Update helper exited before spawn completed (code=${code ?? 'null'}, signal=${signal ?? 'null'})`,
        ),
      );
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`Timed out waiting for update helper to spawn (${timeoutMs}ms)`));
    }, timeoutMs);

    child.once('spawn', onSpawn);
    child.once('error', onError);
    child.once('exit', onExit);
  });
}

export interface ApplyUpdateArgs {
  parentPid: number;
  targetPath: string;
  backupPath: string;
  healthMs: number;
  background: boolean;
  logFile?: string;
  targetVersion?: string;
  taskName?: string;
}

export function parseApplyUpdateArgs(argv: readonly string[]): ApplyUpdateArgs {
  let parentPid = 0;
  let targetPath = '';
  let backupPath = '';
  let healthMs = 5_000;
  let background = false;
  let logFile: string | undefined;
  let targetVersion: string | undefined;
  let taskName: string | undefined;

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
    } else if (arg === '--log-file' && argv[i + 1]) {
      logFile = argv[++i]!;
    } else if (arg.startsWith('--log-file=')) {
      logFile = arg.slice('--log-file='.length);
    } else if (arg === '--target-version' && argv[i + 1]) {
      targetVersion = argv[++i]!;
    } else if (arg.startsWith('--target-version=')) {
      targetVersion = arg.slice('--target-version='.length);
    } else if (arg === '--task-name' && argv[i + 1]) {
      taskName = argv[++i]!;
    } else if (arg.startsWith('--task-name=')) {
      taskName = arg.slice('--task-name='.length);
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
    ...(logFile?.trim() ? { logFile: path.resolve(logFile.trim()) } : {}),
    ...(targetVersion?.trim() ? { targetVersion: targetVersion.trim() } : {}),
    ...(taskName?.trim() ? { taskName: taskName.trim() } : {}),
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
  execFileImpl?: typeof execFile;
  renameImpl?: (oldPath: string, newPath: string) => Promise<void>;
  copyFileImpl?: (src: string, dest: string) => Promise<void>;
  unlinkImpl?: (targetPath: string) => Promise<void>;
  chmodImpl?: (targetPath: string, mode: number) => Promise<void>;
  readFileImpl?: (filePath: string, encoding: BufferEncoding) => Promise<string>;
  platform?: NodeJS.Platform;
  parentWaitTimeoutMs?: number;
  fileRetryTimeoutMs?: number;
  taskFallbackWaitMs?: number;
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

async function isLockHeldByLivePid(
  execDir: string,
  isPidAlive: (pid: number) => boolean,
  readFileImpl: (filePath: string, encoding: BufferEncoding) => Promise<string>,
): Promise<boolean> {
  try {
    const raw = await readFileImpl(path.join(execDir, 'runner.lock'), 'utf8');
    const parsed = JSON.parse(raw) as { pid?: unknown };
    const pid = typeof parsed.pid === 'number' ? parsed.pid : Number(raw.trim());
    return Number.isInteger(pid) && pid > 0 && isPidAlive(pid);
  } catch {
    return false;
  }
}

async function tryStartViaWindowsTaskScheduler(
  taskName: string,
  execDir: string,
  execFileImpl: typeof execFile,
  isPidAlive: (pid: number) => boolean,
  readFileImpl: (filePath: string, encoding: BufferEncoding) => Promise<string>,
  sleep: (ms: number) => Promise<void>,
  waitMs: number,
  logPath: string | undefined,
): Promise<boolean> {
  await appendUpdateHelperLog(
    logPath,
    'INFO',
    `Attempting Windows Task Scheduler fallback: schtasks.exe /Run /TN ${taskName}`,
  );
  const runOk = await new Promise<boolean>((resolve) => {
    execFileImpl(
      'schtasks.exe',
      ['/Run', '/TN', taskName],
      { windowsHide: true },
      (err) => {
        if (err) {
          void appendUpdateHelperLog(
            logPath,
            'WARN',
            `schtasks.exe /Run /TN ${taskName} failed: ${err.message}`,
          );
          resolve(false);
          return;
        }
        resolve(true);
      },
    );
  });
  if (!runOk) return false;

  const deadline = Date.now() + waitMs;
  while (Date.now() <= deadline) {
    if (await isLockHeldByLivePid(execDir, isPidAlive, readFileImpl)) {
      await appendUpdateHelperLog(
        logPath,
        'INFO',
        `Runner lock acquired after Task Scheduler fallback (${taskName})`,
      );
      return true;
    }
    await sleep(500);
  }
  await appendUpdateHelperLog(
    logPath,
    'WARN',
    `Timed out waiting for runner.lock after Task Scheduler fallback (${taskName})`,
  );
  return false;
}

async function monitorChildHealth(
  child: ChildProcess,
  healthMs: number,
  execDir: string,
  isPidAlive: (pid: number) => boolean,
  readFileImpl: (filePath: string, encoding: BufferEncoding) => Promise<string>,
  logPath: string | undefined,
): Promise<{ healthy: boolean; reason?: string }> {
  if (healthMs <= 0) {
    child.unref();
    return { healthy: true };
  }

  return new Promise<{ healthy: boolean; reason?: string }>((resolve) => {
    let settled = false;
    const finish = (healthy: boolean, reason?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off('exit', onExit);
      child.off('error', onError);
      resolve({ healthy, reason });
    };

    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      if (code === 0) {
        void isLockHeldByLivePid(execDir, isPidAlive, readFileImpl).then((lockLive) => {
          if (lockLive) {
            void appendUpdateHelperLog(
              logPath,
              'INFO',
              'Launched child exited 0 but a live runner.lock PID is present; treating as healthy',
            );
            finish(true);
          } else {
            finish(
              false,
              'New runner exited early with code 0 without holding runner.lock',
            );
          }
        });
        return;
      }
      finish(
        false,
        `New runner exited early (code=${code ?? 'null'}, signal=${signal ?? 'null'})`,
      );
    };
    const onError = (err: Error) => {
      finish(false, `Failed to launch new runner: ${err.message}`);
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
  const execDir = path.dirname(args.targetPath);
  const logPath = args.logFile ?? path.join(execDir, 'runner.log');
  const sleep = deps.sleep ?? defaultSleep;
  const isPidAlive = deps.isPidAlive ?? defaultIsPidAlive;
  const spawnImpl = deps.spawnImpl ?? spawn;
  const execFileImpl = deps.execFileImpl ?? execFile;
  const renameImpl = deps.renameImpl ?? fs.rename;
  const copyFileImpl = deps.copyFileImpl ?? fs.copyFile;
  const unlinkImpl = deps.unlinkImpl ?? fs.unlink;
  const chmodImpl = deps.chmodImpl ?? fs.chmod;
  const readFileImpl = deps.readFileImpl ?? fs.readFile;
  const platform = deps.platform ?? process.platform;
  const selfExecPath = deps.selfExecPath ?? process.execPath;
  const parentWaitTimeoutMs = deps.parentWaitTimeoutMs ?? 60_000;
  const fileRetryTimeoutMs = deps.fileRetryTimeoutMs ?? 30_000;
  const taskFallbackWaitMs = deps.taskFallbackWaitMs ?? 10_000;
  const taskName = args.taskName ?? DEFAULT_WINDOWS_AUTOSTART_TASK_NAME;

  await appendUpdateHelperLog(
    logPath,
    'INFO',
    `Starting apply-update helper (pid=${process.pid}, parentPid=${args.parentPid}, target=${args.targetPath}, targetVersion=${args.targetVersion ?? 'unknown'}, background=${args.background})`,
  );

  let rotatedBackup = false;
  try {
    await appendUpdateHelperLog(
      logPath,
      'INFO',
      `Waiting up to ${parentWaitTimeoutMs}ms for parent PID ${args.parentPid} to exit`,
    );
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
    await appendUpdateHelperLog(
      logPath,
      'INFO',
      rotatedBackup ? `Rotated backup to ${args.backupPath}` : 'No existing target binary to back up',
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
      await appendUpdateHelperLog(logPath, 'INFO', `Copied ${selfExecPath} -> ${args.targetPath}`);
    } catch (err) {
      if (rotatedBackup) {
        await renameImpl(args.backupPath, args.targetPath).catch((rbErr) => {
          void appendUpdateHelperLog(
            logPath,
            'ERROR',
            `Failed to restore backup after copy error: ${rbErr instanceof Error ? rbErr.message : String(rbErr)}`,
          );
        });
      }
      throw err;
    }

    await appendUpdateHelperLog(logPath, 'INFO', `Launching updated runner: ${args.targetPath}`);
    const newChild = launchTargetRunner(args.targetPath, selfExecPath, spawnImpl, args.background);
    let { healthy, reason } = await monitorChildHealth(
      newChild,
      args.healthMs,
      execDir,
      isPidAlive,
      readFileImpl,
      logPath,
    );

    if (!healthy && platform === 'win32' && args.background) {
      await appendUpdateHelperLog(
        logPath,
        'WARN',
        `Direct launch unhealthy (${reason ?? 'unknown'}); trying Task Scheduler fallback`,
      );
      const taskOk = await tryStartViaWindowsTaskScheduler(
        taskName,
        execDir,
        execFileImpl,
        isPidAlive,
        readFileImpl,
        sleep,
        taskFallbackWaitMs,
        logPath,
      );
      if (taskOk) {
        healthy = true;
      }
    }

    if (healthy) {
      await clearLastUpdateResult(execDir);
      await appendUpdateHelperLog(logPath, 'INFO', 'Update completed and new runner is healthy');
      return 0;
    }

    const rollbackReason = reason ?? 'Updated runner failed health check';
    await appendUpdateHelperLog(logPath, 'ERROR', `Rolling back update: ${rollbackReason}`);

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
      ).catch((rbErr) => {
        void appendUpdateHelperLog(
          logPath,
          'ERROR',
          `Failed to restore backup during rollback: ${rbErr instanceof Error ? rbErr.message : String(rbErr)}`,
        );
      });
    }

    await writeLastUpdateResult(execDir, {
      status: 'rolled_back',
      ...(args.targetVersion ? { targetVersion: args.targetVersion } : {}),
      message: rollbackReason.slice(0, 1000),
      timestamp: new Date().toISOString(),
    });

    const rollbackChild = launchTargetRunner(
      args.targetPath,
      selfExecPath,
      spawnImpl,
      args.background,
    );
    rollbackChild.on('error', (rbLaunchErr) => {
      void appendUpdateHelperLog(
        logPath,
        'ERROR',
        `Failed to relaunch rolled-back runner: ${rbLaunchErr.message}`,
      );
    });
    rollbackChild.unref();

    if (platform === 'win32' && args.background) {
      await sleep(1_500);
      if (!(await isLockHeldByLivePid(execDir, isPidAlive, readFileImpl))) {
        await tryStartViaWindowsTaskScheduler(
          taskName,
          execDir,
          execFileImpl,
          isPidAlive,
          readFileImpl,
          sleep,
          taskFallbackWaitMs,
          logPath,
        );
      }
    }

    return 1;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await appendUpdateHelperLog(
      logPath,
      'ERROR',
      `Apply-update failed: ${err instanceof Error ? (err.stack ?? err.message) : message}`,
    );
    await writeLastUpdateResult(execDir, {
      status: 'failed',
      ...(args.targetVersion ? { targetVersion: args.targetVersion } : {}),
      message: message.slice(0, 1000),
      timestamp: new Date().toISOString(),
    });
    throw err;
  }
}

export async function cleanupStaleUpdateArtifacts(
  execDir: string,
  stagedPathFromEnv: string | undefined = process.env.AGENTMESH_CLEANUP_STAGED_BINARY,
  deps: {
    sleep?: (ms: number) => Promise<void>;
    initialDelayMs?: number;
    maxRetries?: number;
    retryDelayMs?: number;
    unlinkImpl?: (filePath: string) => Promise<void>;
  } = {},
): Promise<void> {
  const sleep = deps.sleep ?? defaultSleep;
  const normalizedEnvPath = stagedPathFromEnv?.trim()
    ? path.resolve(stagedPathFromEnv.trim())
    : null;
  const initialDelayMs = deps.initialDelayMs ?? (normalizedEnvPath ? 6_000 : 0);
  const maxRetries = deps.maxRetries ?? 15;
  const retryDelayMs = deps.retryDelayMs ?? 2_000;
  const unlinkImpl = deps.unlinkImpl ?? fs.unlink;

  if (initialDelayMs > 0) {
    await sleep(initialDelayMs);
  }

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

  if (normalizedEnvPath) {
    await tryUnlinkWithRetry(normalizedEnvPath);
  }

  const isStaleUpdateEntry = (entry: string): boolean =>
    entry.endsWith('.new.exe') ||
    entry.endsWith('.exe.new') ||
    entry.endsWith('.update.tmp') ||
    (entry.startsWith('agentmesh-runner-') && entry.endsWith('.new'));

  const cleanDir = async (dirPath: string) => {
    try {
      const entries = await fs.readdir(dirPath);
      for (const entry of entries) {
        if (!isStaleUpdateEntry(entry)) continue;
        const fullPath = path.resolve(dirPath, entry);
        if (normalizedEnvPath && fullPath.toLowerCase() === normalizedEnvPath.toLowerCase()) {
          continue;
        }
        await tryUnlinkWithRetry(fullPath);
      }
    } catch {
      // Ignore directory scan errors
    }
  };

  // Clean both legacy root-level artifacts and the dedicated `.update/` directory.
  await cleanDir(execDir);
  const stagingDir = path.join(execDir, UPDATE_STAGING_DIRNAME);
  await cleanDir(stagingDir);

  // Remove `.update/` only when completely empty (preserves `last-update-result.json`).
  try {
    const remaining = await fs.readdir(stagingDir);
    if (remaining.length === 0) {
      await fs.rmdir(stagingDir);
    }
  } catch {
    // Ignore if missing or non-empty
  }
}
