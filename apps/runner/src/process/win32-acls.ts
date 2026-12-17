import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { promisify } from 'node:util';
import { resolveCurrentWindowsUserId } from '../autostart/windows-autostart.js';

const execFileAsync = promisify(execFile);

export interface Win32AclExecResult {
  exitCode: number;
  stdout?: string;
  stderr?: string;
}

export type Win32AclExecFn = (
  command: string,
  args: readonly string[],
  options: { timeoutMs?: number; env?: NodeJS.ProcessEnv },
) => Promise<Win32AclExecResult>;

export interface TightenWin32AclOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  execFn?: Win32AclExecFn;
}

const defaultWin32AclExec: Win32AclExecFn = async (command, args, options) => {
  const { stdout, stderr } = await execFileAsync(command, [...args], {
    timeout: options.timeoutMs ?? 5_000,
    windowsHide: true,
    ...(options.env ? { env: options.env } : {}),
  });
  return { exitCode: 0, stdout, stderr };
};

/**
 * Removes inherited NTFS ACLs from a sensitive directory and grants full control
 * only to the current Windows user, e.g.
 * `icacls <dir> /inheritance:r /grant:r "DOMAIN\user:(OI)(CI)F"`.
 *
 * `fs.chmod` is a no-op for NTFS ACLs on Windows, and tools like `aip.exe`
 * refuse to read credential stores whose directories allow non-owner access
 * (`aip: credential unsafe or unavailable storage`). No-ops (returning false)
 * on non-win32 platforms, missing directories, unresolvable users, or exec
 * failures so callers can treat it as best-effort.
 */
export async function tightenWin32DirAcl(
  dirPath: string,
  options: TightenWin32AclOptions = {},
): Promise<boolean> {
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32') return false;
  try {
    const stat = await fs.stat(dirPath);
    if (!stat.isDirectory()) return false;
  } catch {
    return false;
  }

  const env = options.env ?? process.env;
  const user = resolveCurrentWindowsUserId(env);
  if (!user) return false;

  const execFn = options.execFn ?? defaultWin32AclExec;
  try {
    const res = await execFn(
      'icacls',
      [dirPath, '/inheritance:r', '/grant:r', `${user}:(OI)(CI)F`],
      { timeoutMs: 5_000, env },
    );
    return res.exitCode === 0;
  } catch {
    return false;
  }
}