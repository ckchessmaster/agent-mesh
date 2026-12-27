import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { defaultIsPidAlive, waitForPidExit } from '../updater/self-updater.js';

export interface RelaunchArgs {
  parentPid: number;
  targetPath: string;
  background: boolean;
  trayFlag: '--tray' | '--no-tray' | null;
}

export function parseRelaunchArgs(argv: readonly string[]): RelaunchArgs {
  let parentPid = 0;
  let targetPath = '';
  let background = false;
  let trayFlag: '--tray' | '--no-tray' | null = null;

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
    } else if (arg === '--background') {
      background = true;
    } else if (arg === '--tray') {
      trayFlag = '--tray';
    } else if (arg === '--no-tray') {
      trayFlag = '--no-tray';
    }
  }

  if (!Number.isInteger(parentPid) || parentPid <= 0) {
    throw new Error('--relaunch requires a valid --parent-pid');
  }
  if (!targetPath.trim()) {
    throw new Error('--relaunch requires --target');
  }

  return {
    parentPid,
    targetPath: path.resolve(targetPath),
    background,
    trayFlag,
  };
}

export interface RunRelaunchHelperDeps {
  isPidAlive?: (pid: number) => boolean;
  sleep?: (ms: number) => Promise<void>;
  spawnImpl?: typeof spawn;
  parentWaitTimeoutMs?: number;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function runRelaunchHelper(
  argv: readonly string[],
  deps: RunRelaunchHelperDeps = {},
): Promise<number> {
  const args = parseRelaunchArgs(argv);
  const isPidAlive = deps.isPidAlive ?? defaultIsPidAlive;
  const sleep = deps.sleep ?? defaultSleep;
  const spawnImpl = deps.spawnImpl ?? spawn;
  const parentWaitTimeoutMs = deps.parentWaitTimeoutMs ?? 30_000;

  await waitForPidExit(args.parentPid, parentWaitTimeoutMs, isPidAlive, sleep);

  const launchArgs: string[] = [];
  if (args.background) launchArgs.push('--background');
  if (args.trayFlag) launchArgs.push(args.trayFlag);

  const child = spawnImpl(args.targetPath, launchArgs, {
    cwd: path.dirname(args.targetPath),
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.unref();
  return 0;
}

export interface SpawnRelaunchHelperOptions {
  targetPath?: string;
  parentPid?: number;
  background?: boolean;
  trayFlag?: '--tray' | '--no-tray' | null;
  spawnImpl?: typeof spawn;
}

export function spawnDetachedRelaunchHelper(
  opts: SpawnRelaunchHelperOptions = {},
): ChildProcess {
  const targetPath = opts.targetPath ?? process.execPath;
  const parentPid = opts.parentPid ?? process.pid;
  const background = opts.background ?? process.argv.includes('--background');
  const trayFlag =
    opts.trayFlag !== undefined
      ? opts.trayFlag
      : process.argv.includes('--no-tray')
        ? '--no-tray'
        : process.argv.includes('--tray')
          ? '--tray'
          : null;

  const args = [
    '--relaunch',
    '--parent-pid',
    String(parentPid),
    '--target',
    targetPath,
    ...(background ? ['--background'] : []),
    ...(trayFlag ? [trayFlag] : []),
  ];

  const spawnFn = opts.spawnImpl ?? spawn;
  const child = spawnFn(targetPath, args, {
    cwd: path.dirname(targetPath),
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.unref();
  return child;
}
