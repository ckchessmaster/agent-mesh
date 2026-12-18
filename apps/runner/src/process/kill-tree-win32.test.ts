import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';

const spawnMock = vi.fn();
const execFileMock = vi.fn();

vi.mock('node:child_process', () => ({
  spawn: spawnMock,
  execFile: execFileMock,
}));

const { killProcessTree, resolveWindowsNpmCmdShim, spawnInProcessGroup } = await import(
  './kill-tree.js'
);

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

  it('unwraps npm .cmd shims to direct node <script> invocation bypassing cmd.exe limits', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentmesh-shim-'));
    try {
      const targetScript = path.join(tmpDir, 'node_modules', '@github', 'copilot', 'npm-loader.js');
      await fs.mkdir(path.dirname(targetScript), { recursive: true });
      await fs.writeFile(targetScript, 'console.log("ok");\n', 'utf8');

      const shimPath = path.join(tmpDir, 'copilot.cmd');
      await fs.writeFile(
        shimPath,
        `@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\@github\\copilot\\npm-loader.js" %*\r\n`,
        'utf8',
      );

      const resolved = resolveWindowsNpmCmdShim(shimPath);
      expect(resolved).not.toBeNull();
      expect(resolved?.argsPrefix).toEqual([targetScript]);

      const fakeChild = new EventEmitter();
      spawnMock.mockReturnValue(fakeChild);
      spawnInProcessGroup(shimPath, ['-p', 'line1\nline2'], { cwd: tmpDir });

      expect(spawnMock).toHaveBeenCalledWith(
        resolved!.command,
        [targetScript, '-p', 'line1\nline2'],
        expect.objectContaining({
          cwd: tmpDir,
          detached: false,
          windowsHide: true,
        }),
      );
      expect(spawnMock.mock.calls[0]?.[0]).not.toMatch(/cmd\.exe$/i);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('resolves modern npm cmd-shim with IF EXIST "%dp0%\\node.exe" and sibling node.exe to the JS script', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentmesh-shim-npm-'));
    try {
      const siblingNode = path.join(tmpDir, 'node.exe');
      await fs.writeFile(siblingNode, '', 'utf8');
      const targetScript = path.join(tmpDir, 'node_modules', '@github', 'copilot', 'npm-loader.js');
      await fs.mkdir(path.dirname(targetScript), { recursive: true });
      await fs.writeFile(targetScript, 'console.log("ok");\n', 'utf8');

      const shimPath = path.join(tmpDir, 'copilot.cmd');
      await fs.writeFile(
        shimPath,
        [
          '@ECHO off',
          'GOTO start',
          ':find_dp0',
          'SET dp0=%~dp0',
          'EXIT /b',
          ':start',
          'SETLOCAL',
          'CALL :find_dp0',
          '',
          'IF EXIST "%dp0%\\node.exe" (',
          '  SET "_prog=%dp0%\\node.exe"',
          ') ELSE (',
          '  SET "_prog=node"',
          '  SET PATHEXT=%PATHEXT:;.JS;=;%',
          ')',
          '',
          'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@github\\copilot\\npm-loader.js" %*',
          '',
        ].join('\r\n'),
        'utf8',
      );

      const resolved = resolveWindowsNpmCmdShim(shimPath);
      expect(resolved).toEqual({
        command: siblingNode,
        argsPrefix: [targetScript],
      });
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('resolves legacy npm/pnpm .cmd shim with @IF EXIST "%~dp0\\node.exe" and sibling node.exe', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentmesh-shim-pnpm-'));
    try {
      const siblingNode = path.join(tmpDir, 'node.exe');
      await fs.writeFile(siblingNode, '', 'utf8');
      const targetScript = path.join(tmpDir, 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js');
      await fs.mkdir(path.dirname(targetScript), { recursive: true });
      await fs.writeFile(targetScript, 'console.log("ok");\n', 'utf8');

      const shimPath = path.join(tmpDir, 'claude.cmd');
      await fs.writeFile(
        shimPath,
        [
          '@IF EXIST "%~dp0\\node.exe" (',
          '  "%~dp0\\node.exe"  "%~dp0\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*',
          ') ELSE (',
          '  @SETLOCAL',
          '  @SET PATHEXT=%PATHEXT:;.JS;=;%',
          '  node  "%~dp0\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*',
          ')',
          '',
        ].join('\r\n'),
        'utf8',
      );

      const resolved = resolveWindowsNpmCmdShim(shimPath);
      expect(resolved).toEqual({
        command: siblingNode,
        argsPrefix: [targetScript],
      });
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('resolves genuine native .exe .cmd shims directly', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentmesh-shim-exe-'));
    try {
      const toolExe = path.join(tmpDir, 'bin', 'tool.exe');
      await fs.mkdir(path.dirname(toolExe), { recursive: true });
      await fs.writeFile(toolExe, '', 'utf8');

      const shimPath = path.join(tmpDir, 'tool.cmd');
      await fs.writeFile(
        shimPath,
        `@ECHO off\r\n"%~dp0\\bin\\tool.exe" %*\r\n`,
        'utf8',
      );

      const resolved = resolveWindowsNpmCmdShim(shimPath);
      expect(resolved).toEqual({
        command: toolExe,
        argsPrefix: [],
      });
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('returns null for custom batch shims referencing node.exe without a JS target', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentmesh-shim-fallback-'));
    try {
      const siblingNode = path.join(tmpDir, 'node.exe');
      await fs.writeFile(siblingNode, '', 'utf8');

      const shimPath = path.join(tmpDir, 'custom.cmd');
      await fs.writeFile(
        shimPath,
        [
          '@ECHO off',
          'IF EXIST "%dp0%\\node.exe" (',
          '  "%dp0%\\node.exe" %*',
          ')',
          '',
        ].join('\r\n'),
        'utf8',
      );

      expect(resolveWindowsNpmCmdShim(shimPath)).toBeNull();
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
