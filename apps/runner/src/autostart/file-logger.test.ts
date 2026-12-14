import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  installRotatingFileLogger,
  resolveShouldEnableFileLogger,
  RUNNER_LOG_FILENAME,
} from './file-logger.js';

describe('file-logger', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  function makeTempDir() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmesh-logger-test-'));
    tempDirs.push(dir);
    return dir;
  }

  it('determines when rotating file logger should be enabled', () => {
    expect(resolveShouldEnableFileLogger({ argv: ['node', 'runner', '--background'] })).toBe(true);
    expect(resolveShouldEnableFileLogger({ argv: ['node', 'runner'], logFile: 'C:\\a.log' })).toBe(
      true,
    );
    expect(
      resolveShouldEnableFileLogger({
        argv: ['node', 'runner'],
        isStandalone: true,
        platform: 'win32',
        isStdoutTty: false,
      }),
    ).toBe(true);
    expect(
      resolveShouldEnableFileLogger({
        argv: ['node', 'runner'],
        isStandalone: true,
        platform: 'win32',
        isStdoutTty: true,
      }),
    ).toBe(false);
  });

  it('writes timestamped console lines and rotates when exceeding maxBytes', () => {
    const dir = makeTempDir();
    const logPath = path.join(dir, RUNNER_LOG_FILENAME);

    const handle = installRotatingFileLogger({
      logPath,
      maxBytes: 120,
      maxFiles: 2,
      alsoConsole: false,
    });

    try {
      console.log('first line of runner output with enough characters to fill');
      console.warn('second line triggers rotation to .1');
      console.error('third line triggers second rotation to .2 and .1');
    } finally {
      handle.uninstall();
    }

    const mainLog = fs.readFileSync(logPath, 'utf8');
    expect(mainLog).toContain('[ERROR] third line triggers second rotation');
    expect(fs.existsSync(`${logPath}.1`)).toBe(true);
    expect(fs.existsSync(`${logPath}.2`)).toBe(true);
    expect(fs.existsSync(`${logPath}.3`)).toBe(false);
  });
});
