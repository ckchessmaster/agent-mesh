import fs from 'node:fs';
import path from 'node:path';
import util from 'node:util';

export const RUNNER_LOG_FILENAME = 'runner.log';
export const DEFAULT_MAX_LOG_BYTES = 5 * 1024 * 1024;
export const DEFAULT_MAX_LOG_FILES = 3;

export interface RotatingFileLoggerOptions {
  logPath: string;
  maxBytes?: number;
  maxFiles?: number;
  alsoConsole?: boolean;
}

export interface RotatingFileLoggerHandle {
  logPath: string;
  uninstall: () => void;
}

export interface ShouldEnableFileLoggerOptions {
  argv?: readonly string[];
  logFile?: string;
  isStandalone?: boolean;
  platform?: NodeJS.Platform;
  isStdoutTty?: boolean;
}

export function resolveShouldEnableFileLogger(
  opts: ShouldEnableFileLoggerOptions = {},
): boolean {
  const argv = opts.argv ?? process.argv;
  if (argv.includes('--background')) {
    return true;
  }
  if (opts.logFile && opts.logFile.trim().length > 0) {
    return true;
  }
  const platform = opts.platform ?? process.platform;
  const isStandalone = opts.isStandalone ?? false;
  const isStdoutTty = opts.isStdoutTty ?? process.stdout?.isTTY === true;
  return isStandalone && platform === 'win32' && !isStdoutTty;
}

function rotateLogs(logPath: string, maxFiles: number): void {
  if (maxFiles <= 0) {
    try {
      fs.unlinkSync(logPath);
    } catch {
      // ignore
    }
    return;
  }

  const oldest = `${logPath}.${maxFiles}`;
  try {
    fs.unlinkSync(oldest);
  } catch {
    // ignore ENOENT
  }

  for (let i = maxFiles - 1; i >= 1; i -= 1) {
    const src = `${logPath}.${i}`;
    const dst = `${logPath}.${i + 1}`;
    try {
      fs.renameSync(src, dst);
    } catch {
      // ignore missing backup
    }
  }

  try {
    fs.renameSync(logPath, `${logPath}.1`);
  } catch {
    // ignore missing main log
  }
}

export function installRotatingFileLogger(
  opts: RotatingFileLoggerOptions,
): RotatingFileLoggerHandle {
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_LOG_BYTES;
  const maxFiles = opts.maxFiles ?? DEFAULT_MAX_LOG_FILES;
  const alsoConsole = opts.alsoConsole ?? process.stdout?.isTTY === true;

  fs.mkdirSync(path.dirname(opts.logPath), { recursive: true });

  let currentSize = 0;
  try {
    currentSize = fs.statSync(opts.logPath).size;
  } catch {
    currentSize = 0;
  }

  const origLog = console.log.bind(console);
  const origInfo = console.info.bind(console);
  const origWarn = console.warn.bind(console);
  const origError = console.error.bind(console);

  const writeLine = (level: string, args: unknown[]) => {
    const message = util.format(...args);
    const line = `[${new Date().toISOString()}] [${level}] ${message}\n`;
    const byteLen = Buffer.byteLength(line, 'utf8');

    try {
      if (currentSize + byteLen > maxBytes && currentSize > 0) {
        rotateLogs(opts.logPath, maxFiles);
        currentSize = 0;
      }
      fs.appendFileSync(opts.logPath, line, 'utf8');
      currentSize += byteLen;
    } catch {
      // Never crash the runner if log disk write fails
    }
  };

  console.log = (...args: unknown[]) => {
    writeLine('INFO', args);
    if (alsoConsole) origLog(...args);
  };
  console.info = (...args: unknown[]) => {
    writeLine('INFO', args);
    if (alsoConsole) origInfo(...args);
  };
  console.warn = (...args: unknown[]) => {
    writeLine('WARN', args);
    if (alsoConsole) origWarn(...args);
  };
  console.error = (...args: unknown[]) => {
    writeLine('ERROR', args);
    if (alsoConsole) origError(...args);
  };

  let uninstalled = false;
  return {
    logPath: opts.logPath,
    uninstall: () => {
      if (uninstalled) return;
      uninstalled = true;
      console.log = origLog;
      console.info = origInfo;
      console.warn = origWarn;
      console.error = origError;
    },
  };
}
