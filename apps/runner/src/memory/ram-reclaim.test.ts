import { describe, expect, it, vi } from 'vitest';
import { clearRunnerMemory, expandProtectedPids } from './ram-reclaim.js';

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
    const reclaimCall = execImpl.mock.calls.find((call) => {
      const s = (call as unknown as [string, readonly string[]])[1].at(-1) ?? '';
      return s.includes('EmptyWorkingSet');
    });
    expect(reclaimCall).toBeDefined();
    const script = (reclaimCall as unknown as [string, readonly string[]])[1].at(-1) ?? '';
    expect(script).toContain('public struct LUID');
    expect(script).toContain('public uint LowPart;');
    expect(script).toContain('public int HighPart;');
    expect(script).toContain('public LUID Luid;');
    expect(script).toContain('out LUID lpLuid');
    expect(script).not.toContain('public long Luid;');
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
      isRamHelperInstalledImpl: async () => false,
      getFreeMemBytesImpl: () => 8 * 1024 * 1024 * 1024,
      getTotalMemBytesImpl: () => 32 * 1024 * 1024 * 1024,
    });

    expect(result.ok).toBe(true);
    expect(result.actions).toContain('Trimmed working sets for 15 process(es)');
    expect(result.warnings.length).toBe(1);
    expect(result.warnings[0]).toContain('SeProfileSingleProcessPrivilege');
    expect(result.warnings[0]).toContain('--install-ram-helper');
  });

  it('triggers the elevated Windows standby-purge helper when unprivileged and helper is installed', async () => {
    const execImpl = vi.fn(async () => ({
      exitCode: 0,
      signal: null,
      stdout: JSON.stringify({
        trimmedCount: 18,
        privilegeOk: false,
        modifiedFlushed: false,
        standbyPurged: false,
      }),
      stderr: '',
      timedOut: false,
      aborted: false,
    }));
    const triggerRamHelperImpl = vi.fn(async () => ({ ok: true }));

    const result = await clearRunnerMemory({
      mode: 'safe',
      platform: 'win32',
      execImpl,
      isRamHelperInstalledImpl: async () => true,
      triggerRamHelperImpl,
      getFreeMemBytesImpl: () => 12 * 1024 * 1024 * 1024,
      getTotalMemBytesImpl: () => 64 * 1024 * 1024 * 1024,
    });

    expect(result.ok).toBe(true);
    expect(triggerRamHelperImpl).toHaveBeenCalledTimes(1);
    expect(result.actions).toContain('Purged Windows Standby Page List via elevated helper task');
    expect(result.warnings).toEqual([]);
  });

  it('warns cleanly when the installed Windows helper task fails to purge', async () => {
    const execImpl = vi.fn(async () => ({
      exitCode: 0,
      signal: null,
      stdout: JSON.stringify({
        trimmedCount: 9,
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
      isRamHelperInstalledImpl: async () => true,
      triggerRamHelperImpl: async () => ({ ok: false, error: 'access denied' }),
      getFreeMemBytesImpl: () => 8 * 1024 * 1024 * 1024,
      getTotalMemBytesImpl: () => 32 * 1024 * 1024 * 1024,
    });

    expect(result.ok).toBe(true);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain('access denied');
  });

  it('never unloads Strata by default in aggressive mode and embeds protected PIDs + process trees', async () => {
    let freeBytes = 6 * 1024 * 1024 * 1024;
    const onUnloadStrata = vi.fn(async () => true);
    const seenScripts: string[] = [];
    const execImpl = vi.fn(async (cmd: string, args: readonly string[]) => {
      if (cmd === 'wsl.exe') {
        freeBytes += 4 * 1024 * 1024 * 1024;
        return { exitCode: 0, signal: null, stdout: '', stderr: '', timedOut: false, aborted: false };
      }
      const script = args[args.length - 1] ?? '';
      if (script.includes('Win32_PerfFormattedData_PerfOS_Memory')) {
        return {
          exitCode: 0,
          signal: null,
          stdout: JSON.stringify({
            standbyCacheMb: 3000,
            commitUsedMb: 40000,
            commitLimitMb: 42400,
            topProtectedProcess: null,
          }),
          stderr: '',
          timedOut: false,
          aborted: false,
        };
      }
      seenScripts.push(script);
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
      platform: 'win32',
      protectedPids: [4242, 9999],
      protectedSelfPids: [1111],
      onUnloadStrata,
      execImpl,
      getFreeMemBytesImpl: () => freeBytes,
      getTotalMemBytesImpl: () => 64 * 1024 * 1024 * 1024,
    });

    expect(result.ok).toBe(true);
    expect(result.mode).toBe('aggressive');
    expect(result.strataUnloaded).toBe(false);
    expect(onUnloadStrata).not.toHaveBeenCalled();
    expect(result.closedProcesses).toEqual(['chrome', 'discord', 'wsl']);
    expect(result.freedMb).toBe(6144);
    expect(seenScripts.length).toBe(2);
    const closeScript = seenScripts.find((s) => s.includes('Stop-Process')) ?? '';
    expect(closeScript).toContain("'Creative Cloud'");
    expect(closeScript).toContain("'OmenCommandCenterBackground'");
    expect(closeScript).toContain("'NVIDIA Overlay'");
    expect(closeScript).not.toContain("'AdobeUpdateService'");
    expect(closeScript).not.toContain("'OmenCap'");
    expect(closeScript).not.toContain("'node'");
    for (const script of seenScripts) {
      expect(script).toContain('4242');
      expect(script).toContain('9999');
      expect(script).toContain('$protectedSelf = @(1111)');
      expect(script).toContain("'polystrata'");
      expect(script).toContain("'llama-server'");
      expect(script).toContain("'agentmesh-runner'");
    }
  });

  it('honors explicit legacy unloadStrata: true when callback is provided', async () => {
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
      unloadStrata: true,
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

  it('expands POSIX protected PIDs to full descendant trees and critical names without expanding self-only parent PIDs', () => {
    const rows = [
      { pid: 1, ppid: 0, comm: 'systemd' },
      { pid: 50, ppid: 1, comm: 'chrome' },
      { pid: 100, ppid: 1, comm: 'python3' }, // Strata server.py
      { pid: 101, ppid: 100, comm: 'llama-server' }, // Strata child worker
      { pid: 102, ppid: 101, comm: 'cuda-worker' }, // Grandchild worker
      { pid: 200, ppid: 1, comm: '/usr/local/bin/agentmesh-runner' },
      { pid: 201, ppid: 200, comm: 'copilot' }, // Active turn child
      { pid: 300, ppid: 1, comm: 'discord' },
    ];

    const protectedSet = expandProtectedPids([100, 200], rows, [1]);
    expect(protectedSet.has(1)).toBe(true); // protectedSelfPid
    expect(protectedSet.has(100)).toBe(true);
    expect(protectedSet.has(101)).toBe(true);
    expect(protectedSet.has(102)).toBe(true); // grandchild of Strata
    expect(protectedSet.has(200)).toBe(true);
    expect(protectedSet.has(201)).toBe(true); // child of runner
    // Unrelated siblings under PID 1 must NOT be protected just because PID 1 was in protectedSelfPids
    expect(protectedSet.has(50)).toBe(false);
    expect(protectedSet.has(300)).toBe(false);
  });

  it('computes standbyPurgedMb, commitFreedMb, and topProtectedProcess from Win32 snapshots', async () => {
    let snapCall = 0;
    const execImpl = vi.fn(async (_cmd: string, args: readonly string[]) => {
      const script = args[args.length - 1] ?? '';
      if (script.includes('Win32_PerfFormattedData_PerfOS_Memory')) {
        snapCall += 1;
        if (snapCall === 1) {
          return {
            exitCode: 0,
            signal: null,
            stdout: JSON.stringify({
              standbyCacheMb: 4200,
              commitUsedMb: 41200,
              commitLimitMb: 42400,
              topProtectedProcess: {
                name: 'strata-poly',
                memoryMb: 16200,
                privateMemoryMb: 23500,
              },
            }),
            stderr: '',
            timedOut: false,
            aborted: false,
          };
        }
        return {
          exitCode: 0,
          signal: null,
          stdout: JSON.stringify({
            standbyCacheMb: 700,
            commitUsedMb: 39350,
            commitLimitMb: 42400,
            topProtectedProcess: null,
          }),
          stderr: '',
          timedOut: false,
          aborted: false,
        };
      }
      return {
        exitCode: 0,
        signal: null,
        stdout: JSON.stringify({
          trimmedCount: 12,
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
      getFreeMemBytesImpl: () => 4 * 1024 * 1024 * 1024,
      getTotalMemBytesImpl: () => 32 * 1024 * 1024 * 1024,
    });

    expect(result.ok).toBe(true);
    expect(result.standbyCacheBeforeMb).toBe(4200);
    expect(result.standbyCacheAfterMb).toBe(700);
    expect(result.standbyPurgedMb).toBe(3500);
    expect(result.commitUsedBeforeMb).toBe(41200);
    expect(result.commitUsedAfterMb).toBe(39350);
    expect(result.commitLimitMb).toBe(42400);
    expect(result.commitFreedMb).toBe(1850);
    expect(result.topProtectedProcess).toEqual({
      name: 'strata-poly',
      memoryMb: 16200,
      privateMemoryMb: 23500,
    });
  });

  it('degrades gracefully when Win32 memory snapshot query fails', async () => {
    const execImpl = vi.fn(async (_cmd: string, args: readonly string[]) => {
      const script = args[args.length - 1] ?? '';
      if (script.includes('Win32_PerfFormattedData_PerfOS_Memory')) {
        throw new Error('CIM timeout');
      }
      return {
        exitCode: 0,
        signal: null,
        stdout: JSON.stringify({
          trimmedCount: 8,
          privilegeOk: true,
          modifiedFlushed: false,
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
      getFreeMemBytesImpl: () => 8 * 1024 * 1024 * 1024,
      getTotalMemBytesImpl: () => 32 * 1024 * 1024 * 1024,
    });

    expect(result.ok).toBe(true);
    expect(result.standbyPurgedMb).toBeNull();
    expect(result.commitFreedMb).toBeNull();
    expect(result.topProtectedProcess).toBeNull();
  });
});
