import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';

const spawnMock = vi.fn();
const execFileMock = vi.fn();

vi.mock('node:child_process', () => ({
  spawn: spawnMock,
  execFile: execFileMock,
}));

const { killProcessTree, spawnInProcessGroup } = await import('./kill-tree.js');

describe('win32 process tree management', () => {
  const originalPlatform = process.platform;

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform });
    vi.clearAllMocks();
  });

  it('spawns without POSIX detached group and with windowsHide=true on win32', () => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const fakeChild = new EventEmitter();
    spawnMock.mockReturnValue(fakeChild);

    spawnInProcessGroup('godot.exe', ['--headless'], { cwd: 'C:\\game' });

    expect(spawnMock).toHaveBeenCalledWith(
      'godot.exe',
      ['--headless'],
      expect.objectContaining({
        cwd: 'C:\\game',
        detached: false,
        windowsHide: true,
      }),
    );
  });

  it('routes .cmd/.bat shims through cmd.exe /d /s /c with a verbatim quoted command line', () => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const fakeChild = new EventEmitter();
    spawnMock.mockReturnValue(fakeChild);

    spawnInProcessGroup('C:\\tools\\codex.cmd', ['exec', '--model', 'gpt-5.1'], {
      cwd: 'C:\\work',
    });

    expect(spawnMock).toHaveBeenCalledWith(
      process.env.ComSpec ?? 'cmd.exe',
      ['/d', '/s', '/c', '""C:\\tools\\codex.cmd" "exec" "--model" "gpt-5.1""'],
      expect.objectContaining({
        cwd: 'C:\\work',
        windowsHide: true,
        windowsVerbatimArguments: true,
      }),
    );
  });

  it('MSVCRT-quotes arguments with spaces and embedded quotes in the shim command line', () => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const fakeChild = new EventEmitter();
    spawnMock.mockReturnValue(fakeChild);

    spawnInProcessGroup('C:\\tools\\claude.cmd', ['say "hi" there'], {});

    const call = spawnMock.mock.calls[0] as unknown as [string, string[], Record<string, unknown>];
    const commandLine = call[1][3];
    expect(commandLine).toBe('""C:\\tools\\claude.cmd" "say \\"hi\\" there""');
  });

  it('invokes taskkill /pid <pid> /T /F on win32 when process is alive', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
    execFileMock.mockImplementation(
      (
        _cmd: string,
        _args: string[],
        _opts: unknown,
        cb: (err: Error | null, stdout?: string, stderr?: string) => void,
      ) => {
        cb(null, 'SUCCESS', '');
      },
    );

    const fakeChild = Object.assign(new EventEmitter(), {
      pid: 4321,
      exitCode: null,
      signalCode: null,
      kill: vi.fn(),
    });

    try {
      const res = await killProcessTree(fakeChild as never);
      expect(res).toEqual({
        killed: true,
        escalatedToSigkill: true,
        alreadyExited: false,
      });
      expect(execFileMock).toHaveBeenCalledWith(
        'taskkill',
        ['/pid', '4321', '/T', '/F'],
        { windowsHide: true },
        expect.any(Function),
      );
    } finally {
      killSpy.mockRestore();
    }
  });

  it('falls back to child.kill("SIGKILL") if taskkill fails on win32', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    let alive = true;
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => {
      if (!alive) {
        const err = new Error('ESRCH') as NodeJS.ErrnoException;
        err.code = 'ESRCH';
        throw err;
      }
      return true;
    });
    execFileMock.mockImplementation(
      (
        _cmd: string,
        _args: string[],
        _opts: unknown,
        cb: (err: Error | null) => void,
      ) => {
        cb(new Error('taskkill failed'));
      },
    );

    const childKill = vi.fn(() => {
      alive = false;
      return true;
    });
    const fakeChild = Object.assign(new EventEmitter(), {
      pid: 9876,
      exitCode: null,
      signalCode: null,
      kill: childKill,
    });

    try {
      const res = await killProcessTree(fakeChild as never);
      expect(childKill).toHaveBeenCalledWith('SIGKILL');
      expect(res).toEqual({
        killed: true,
        escalatedToSigkill: true,
        alreadyExited: false,
      });
    } finally {
      killSpy.mockRestore();
    }
  });

  it('returns alreadyExited without calling taskkill when child already exited on win32', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const fakeChild = Object.assign(new EventEmitter(), {
      pid: 5555,
      exitCode: 0,
      signalCode: null,
      kill: vi.fn(),
    });

    const res = await killProcessTree(fakeChild as never);
    expect(res).toEqual({
      killed: false,
      escalatedToSigkill: false,
      alreadyExited: true,
    });
    expect(execFileMock).not.toHaveBeenCalled();
  });
});
