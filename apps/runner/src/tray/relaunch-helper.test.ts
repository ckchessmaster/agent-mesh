import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { parseRelaunchArgs, runRelaunchHelper } from './relaunch-helper.js';

describe('relaunch-helper', () => {
  it('parses valid relaunch args including flags', () => {
    const parsed = parseRelaunchArgs([
      'node',
      'runner.exe',
      '--relaunch',
      '--parent-pid',
      '1234',
      '--target',
      '/tmp/agentmesh-runner',
      '--background',
      '--tray',
    ]);
    expect(parsed.parentPid).toBe(1234);
    expect(parsed.background).toBe(true);
    expect(parsed.trayFlag).toBe('--tray');
    expect(parsed.targetPath).toContain('agentmesh-runner');
  });

  it('rejects missing or invalid args', () => {
    expect(() => parseRelaunchArgs(['--relaunch', '--target', '/tmp/bin'])).toThrow(
      '--parent-pid',
    );
    expect(() => parseRelaunchArgs(['--relaunch', '--parent-pid', '10'])).toThrow('--target');
  });

  it('waits for parent PID exit and spawns target detached', async () => {
    let aliveChecks = 0;
    const isPidAlive = vi.fn(() => {
      aliveChecks += 1;
      return aliveChecks < 2;
    });
    const unref = vi.fn();
    const spawnImpl = vi.fn(() => ({ unref })) as never;

    const code = await runRelaunchHelper(
      [
        '--relaunch',
        '--parent-pid',
        '42',
        '--target',
        '/tmp/agentmesh-runner',
        '--background',
        '--no-tray',
      ],
      {
        isPidAlive,
        sleep: async () => {},
        spawnImpl,
      },
    );

    expect(code).toBe(0);
    expect(isPidAlive).toHaveBeenCalledTimes(2);
    expect(spawnImpl).toHaveBeenCalledWith(
      path.resolve('/tmp/agentmesh-runner'),
      ['--background', '--no-tray'],
      expect.objectContaining({
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      }),
    );
    expect(unref).toHaveBeenCalledTimes(1);
  });
});
