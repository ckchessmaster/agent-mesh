import fs from 'node:fs';
import path from 'node:path';
import { defaultIsPidAlive } from '../updater/self-updater.js';

export const RUNNER_LOCK_FILENAME = 'runner.lock';

export interface InstanceLockInfo {
  pid: number;
  runnerId: string;
  startedAt: string;
  execPath: string;
}

export interface AcquireInstanceLockOptions {
  lockPath: string;
  runnerId: string;
  execPath?: string;
  pid?: number;
  isPidAlive?: (pid: number) => boolean;
}

export type AcquireInstanceLockResult =
  | {
      acquired: true;
      lockPath: string;
      release: () => void;
    }
  | {
      acquired: false;
      lockPath: string;
      existing: InstanceLockInfo;
    };

function readLockInfo(lockPath: string): InstanceLockInfo | null {
  try {
    const raw = fs.readFileSync(lockPath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<InstanceLockInfo>;
    if (
      parsed &&
      typeof parsed === 'object' &&
      typeof parsed.pid === 'number' &&
      Number.isInteger(parsed.pid) &&
      parsed.pid > 0
    ) {
      return {
        pid: parsed.pid,
        runnerId: typeof parsed.runnerId === 'string' ? parsed.runnerId : 'unknown',
        startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : '',
        execPath: typeof parsed.execPath === 'string' ? parsed.execPath : '',
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function acquireInstanceLock(
  opts: AcquireInstanceLockOptions,
): AcquireInstanceLockResult {
  const pid = opts.pid ?? process.pid;
  const execPath = opts.execPath ?? process.execPath;
  const isPidAlive = opts.isPidAlive ?? defaultIsPidAlive;
  const payload: InstanceLockInfo = {
    pid,
    runnerId: opts.runnerId,
    startedAt: new Date().toISOString(),
    execPath,
  };

  fs.mkdirSync(path.dirname(opts.lockPath), { recursive: true });

  const makeRelease = () => {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      try {
        const current = readLockInfo(opts.lockPath);
        if (current === null || current.pid === pid) {
          fs.unlinkSync(opts.lockPath);
        }
      } catch {
        // Best effort cleanup
      }
    };
  };

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(opts.lockPath, 'wx');
      try {
        fs.writeFileSync(fd, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      return {
        acquired: true,
        lockPath: opts.lockPath,
        release: makeRelease(),
      };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code !== 'EEXIST') {
        throw err;
      }

      const existing = readLockInfo(opts.lockPath);
      if (existing && existing.pid !== pid && isPidAlive(existing.pid)) {
        return {
          acquired: false,
          lockPath: opts.lockPath,
          existing,
        };
      }

      // Stale or corrupt lock (or same PID); unlink and retry once
      try {
        fs.unlinkSync(opts.lockPath);
      } catch (unlinkErr) {
        const unlinkCode = (unlinkErr as NodeJS.ErrnoException | null)?.code;
        if (unlinkCode !== 'ENOENT') {
          throw unlinkErr;
        }
      }
    }
  }

  const existing = readLockInfo(opts.lockPath) ?? {
    pid: 0,
    runnerId: 'unknown',
    startedAt: '',
    execPath: '',
  };
  return {
    acquired: false,
    lockPath: opts.lockPath,
    existing,
  };
}
