import { describe, expect, it, vi } from 'vitest';
import { clearRunnerMemory } from './ram-reclaim.js';

describe('clearRunnerMemory', () => {
  it('runs safe Windows working-set trim + standby purge and reports freed MB', async () => {
    let freeBytes = 10 * 1024 * 1024 * 1024; // 10 GiB
    const execImpl = vi.fn(async () => {
      freeBytes = 16 * 1024 * 1024 * 1024; // 16 GiB after reclaim
      return {
        exitCode: 0,
        signal: null,
        stdout: JSON.stringify({
          trimmedCount: 42,
          privilegeOk: true,
          modifiedFlushed: true,
          standbyPurged: true,
        }),
        stderr: '',
        timedOut: false,
        aborted: false,
      };
    });

    const result = await clearRunnerMemory({
      mode: 'safe',
      platform: 'win32',
      execImpl,
      getFreeMemBytesImpl: () => freeBytes,
      getTotalMemBytesImpl: () => 64 * 1024 * 1024 * 1024,
    });

    expect(result.ok).toBe(true);
    expect(result.mode).toBe('safe');
    expect(result.beforeFreeMb).toBe(10240);
    expect(result.afterFreeMb).toBe(16384);
    expect(result.freedMb).toBe(6144);
    expect(result.totalMemoryMb).toBe(65536);
    expect(result.strataUnloaded).toBe(false);
    expect(result.closedProcesses).toEqual([]);
    expect(result.warnings).toEqual([]);
    expect(result.actions).toContain('Trimmed working sets for 42 process(es)');
    expect(result.actions).toContain('Purged Windows Standby Page List');
    expect(execImpl).toHaveBeenCalledTimes(1);
  });

  it('records a warning when Windows standby purge lacks privilege', async () => {
    const execImpl = vi.fn(async () => ({
      exitCode: 0,
      signal: null,
      stdout: JSON.stringify({
        trimmedCount: 15,
        privilegeOk: false,
        modifiedFlushed: false,
        standbyPurged: false,
      }),
      stderr: '',
      timedOut: false,
      aborted: false,
    }));

    const result = await clearRunnerMemory({
      mode: 'safe',
      platform: 'win32',
      execImpl,
      getFreeMemBytesImpl: () => 8 * 1024 * 1024 * 1024,
      getTotalMemBytesImpl: () => 32 * 1024 * 1024 * 1024,
    });

    expect(result.ok).toBe(true);
    expect(result.actions).toContain('Trimmed working sets for 15 process(es)');
    expect(result.warnings.length).toBe(1);
    expect(result.warnings[0]).toContain('SeProfileSingleProcessPrivilege');
  });

  it('runs aggressive Windows reclaim: unloads Strata, closes idle apps, shuts down WSL, and trims', async () => {
    let freeBytes = 6 * 1024 * 1024 * 1024;
    const onUnloadStrata = vi.fn(async () => {
      freeBytes += 8 * 1024 * 1024 * 1024;
      return true;
    });
    const execImpl = vi.fn(async (cmd: string, args: readonly string[]) => {
      if (cmd === 'wsl.exe') {
        freeBytes += 4 * 1024 * 1024 * 1024;
        return { exitCode: 0, signal: null, stdout: '', stderr: '', timedOut: false, aborted: false };
      }
      const script = args[args.length - 1] ?? '';
      if (script.includes('Stop-Process')) {
        freeBytes += 2 * 1024 * 1024 * 1024;
        return {
          exitCode: 0,
          signal: null,
          stdout: JSON.stringify({ closed: ['chrome', 'discord'] }),
          stderr: '',
          timedOut: false,
          aborted: false,
        };
      }
      return {
        exitCode: 0,
        signal: null,
        stdout: JSON.stringify({
          trimmedCount: 20,
          privilegeOk: true,
          modifiedFlushed: true,
          standbyPurged: true,
        }),
        stderr: '',
        timedOut: false,
        aborted: false,
      };
    });

    const result = await clearRunnerMemory({
      mode: 'aggressive',
      platform: 'win32',
      onUnloadStrata,
      execImpl,
      getFreeMemBytesImpl: () => freeBytes,
      getTotalMemBytesImpl: () => 64 * 1024 * 1024 * 1024,
    });

    expect(result.ok).toBe(true);
    expect(result.mode).toBe('aggressive');
    expect(result.strataUnloaded).toBe(true);
    expect(result.closedProcesses).toEqual(['chrome', 'discord', 'wsl']);
    expect(result.freedMb).toBe(14336);
    expect(onUnloadStrata).toHaveBeenCalledTimes(1);
  });

  it('handles Linux drop_caches EACCES gracefully as a warning', async () => {
    const execImpl = vi.fn(async () => ({
      exitCode: 0,
      signal: null,
      stdout: '',
      stderr: '',
      timedOut: false,
      aborted: false,
    }));
    const writeFileImpl = vi.fn(async () => {
      throw new Error('EACCES: permission denied');
    });

    const result = await clearRunnerMemory({
      mode: 'safe',
      platform: 'linux',
      execImpl,
      writeFileImpl,
      getFreeMemBytesImpl: () => 4 * 1024 * 1024 * 1024,
      getTotalMemBytesImpl: () => 16 * 1024 * 1024 * 1024,
    });

    expect(result.ok).toBe(true);
    expect(result.actions).toContain('Flushed filesystem buffers (sync)');
    expect(result.warnings[0]).toContain('EACCES');
  });
});
