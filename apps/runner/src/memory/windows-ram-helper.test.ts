import os from 'node:os';
import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_WINDOWS_RAM_HELPER_TASK_NAME,
  RAM_HELPER_PURGE_FLAG,
  buildRamHelperAclScript,
  buildWindowsRamHelperTaskXml,
  buildWindowsRamPurgeScript,
  getRamHelperStatus,
  installRamHelper,
  runWindowsRamPurge,
  triggerRamHelper,
  uninstallRamHelper,
} from './windows-ram-helper.js';

describe('windows-ram-helper', () => {
  it('builds SYSTEM Task Scheduler XML running --purge-standby-ram on demand only', () => {
    const xml = buildWindowsRamHelperTaskXml({
      exePath: 'C:\\AgentMesh\\runner\\agentmesh-runner-win32-x64.exe',
    });

    expect(xml).toContain('<?xml version="1.0" encoding="UTF-16"?>');
    expect(xml).toContain('<UserId>S-1-5-18</UserId>');
    expect(xml).toContain('<RunLevel>HighestAvailable</RunLevel>');
    expect(xml).toContain('<AllowStartOnDemand>true</AllowStartOnDemand>');
    expect(xml).not.toContain('<Triggers>');
    expect(xml).toContain('<Command>C:\\AgentMesh\\runner\\agentmesh-runner-win32-x64.exe</Command>');
    expect(xml).toContain(`<Arguments>${RAM_HELPER_PURGE_FLAG}</Arguments>`);
    expect(xml).toContain('<WorkingDirectory>C:\\AgentMesh\\runner</WorkingDirectory>');
  });

  it('builds canonicalizing ACL script using RawSecurityDescriptor, RawAcl, and AuthenticatedUserSid', () => {
    const script = buildRamHelperAclScript("AgentMesh'Helper");
    expect(script).toContain('New-Object -ComObject Schedule.Service');
    expect(script).toContain("GetTask('AgentMesh''Helper')");
    expect(script).toContain('GetSecurityDescriptor(4)');
    expect(script).toContain('RawSecurityDescriptor');
    expect(script).toContain('RawAcl');
    expect(script).toContain('CommonAce');
    expect(script).toContain('AuthenticatedUserSid');
    expect(script).toContain('0x1200A9');
    expect(script).toContain('Inherited');
    expect(script).toContain('AccessDenied');
    expect(script).toContain('InsertAce');
    expect(script).toContain('SetSecurityDescriptor');
    expect(script).not.toContain('CommonSecurityDescriptor');
    expect(script).not.toContain('DiscretionaryAcl.SetAccess');
  });

  it('builds standby purge script with 4-byte-aligned LUID and TOKEN_PRIVILEGES structs', () => {
    const script = buildWindowsRamPurgeScript();
    expect(script).toContain('public struct LUID');
    expect(script).toContain('public uint LowPart;');
    expect(script).toContain('public int HighPart;');
    expect(script).toContain('public LUID Luid;');
    expect(script).toContain('out LUID lpLuid');
    expect(script).not.toContain('public long Luid;');
  });

  it('reports unsupported on non-win32 and parses installed/missing status on win32', async () => {
    const nonWin = await getRamHelperStatus({ platform: 'linux' });
    expect(nonWin).toEqual({
      supported: false,
      installed: false,
      taskName: DEFAULT_WINDOWS_RAM_HELPER_TASK_NAME,
    });

    const installed = await getRamHelperStatus({
      platform: 'win32',
      execFileImpl: async () => ({
        stdout: `<Task><Actions><Exec><Command>C:\\Runner\\runner.exe</Command><Arguments>${RAM_HELPER_PURGE_FLAG}</Arguments></Exec></Actions></Task>`,
        stderr: '',
      }),
    });
    expect(installed.installed).toBe(true);
    expect(installed.command).toBe('C:\\Runner\\runner.exe');
    expect(installed.arguments).toBe(RAM_HELPER_PURGE_FLAG);

    const missing = await getRamHelperStatus({
      platform: 'win32',
      execFileImpl: async () => {
        throw new Error('ERROR: The system cannot find the file specified.');
      },
    });
    expect(missing.installed).toBe(false);
    expect(missing.error).toBeUndefined();
  });

  it('requires elevation when installing and registers task + grants ACL when elevated', async () => {
    await expect(
      installRamHelper({
        platform: 'win32',
        exePath: 'C:\\Runner\\runner.exe',
        execFileImpl: async () => {
          throw new Error('System error 5 has occurred. Access is denied.');
        },
      }),
    ).rejects.toThrow(/Administrator/i);

    const calls: Array<{ file: string; args: readonly string[] }> = [];
    let capturedXmlBytes: Buffer | undefined;
    const fsPromises = await import('node:fs/promises');
    const result = await installRamHelper({
      platform: 'win32',
      exePath: 'C:\\Runner\\runner.exe',
      tempDir: os.tmpdir(),
      execFileImpl: async (file, args) => {
        calls.push({ file, args });
        if (file === 'schtasks.exe') {
          const xmlFlagIdx = args.indexOf('/XML');
          capturedXmlBytes = await fsPromises.readFile(args[xmlFlagIdx + 1]!);
        }
        return { stdout: '', stderr: '' };
      },
    });

    expect(result).toEqual({
      taskName: DEFAULT_WINDOWS_RAM_HELPER_TASK_NAME,
      exePath: 'C:\\Runner\\runner.exe',
    });
    expect(calls[0]?.file).toBe('net.exe');
    expect(calls[0]?.args).toEqual(['session']);
    expect(calls[1]?.file).toBe('schtasks.exe');
    expect(calls[1]?.args.slice(0, 4)).toEqual([
      '/Create',
      '/TN',
      DEFAULT_WINDOWS_RAM_HELPER_TASK_NAME,
      '/XML',
    ]);
    expect(capturedXmlBytes?.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xfe]));
    const decodedXml = capturedXmlBytes!.subarray(2).toString('utf16le');
    expect(decodedXml).toContain('<?xml version="1.0" encoding="UTF-16"?>');
    expect(decodedXml).toContain('<Command>C:\\Runner\\runner.exe</Command>');
    expect(calls[2]?.file).toBe('powershell.exe');
    expect(calls[2]?.args.at(-1)).toContain('Schedule.Service');
  });

  it('throws and cleans up task if granting non-elevated execute ACL fails', async () => {
    const calls: Array<{ file: string; args: readonly string[] }> = [];
    await expect(
      installRamHelper({
        platform: 'win32',
        exePath: 'C:\\Runner\\runner.exe',
        tempDir: os.tmpdir(),
        execFileImpl: async (file, args) => {
          calls.push({ file, args });
          if (file === 'powershell.exe') {
            throw new Error('This access control list is not in canonical form');
          }
          return { stdout: '', stderr: '' };
        },
      }),
    ).rejects.toThrow(/failed to grant non-elevated execute ACL/i);

    expect(calls.map((c) => [c.file, c.args[0]])).toEqual([
      ['net.exe', 'session'],
      ['schtasks.exe', '/Create'],
      ['powershell.exe', '-NoProfile'],
      ['schtasks.exe', '/Delete'],
    ]);
    expect(calls[3]?.args).toEqual(['/Delete', '/TN', DEFAULT_WINDOWS_RAM_HELPER_TASK_NAME, '/F']);
  });

  it('uninstalls helper task gracefully whether present or absent', async () => {
    const removed = await uninstallRamHelper({
      platform: 'win32',
      execFileImpl: async () => ({ stdout: 'SUCCESS', stderr: '' }),
    });
    expect(removed).toEqual({
      taskName: DEFAULT_WINDOWS_RAM_HELPER_TASK_NAME,
      removed: true,
    });

    const absent = await uninstallRamHelper({
      platform: 'win32',
      execFileImpl: async () => {
        throw new Error('ERROR: The system cannot find the file specified.');
      },
    });
    expect(absent).toEqual({
      taskName: DEFAULT_WINDOWS_RAM_HELPER_TASK_NAME,
      removed: false,
    });
  });

  it('triggers helper task and polls across Running and Queued states until Ready with Last Result 0', async () => {
    let queryCount = 0;
    const execFileImpl = vi.fn(async (_file: string, args: readonly string[]) => {
      if (args[0] === '/Run') {
        return { stdout: 'SUCCESS: Attempted to run the scheduled task', stderr: '' };
      }
      queryCount += 1;
      if (queryCount === 1) {
        return { stdout: 'Status: Queued\nLast Result: 267045\n', stderr: '' };
      }
      if (queryCount === 2) {
        return { stdout: 'Status: Running\nLast Result: 267009\n', stderr: '' };
      }
      if (queryCount === 3) {
        return { stdout: 'Status: Ready\nLast Result: 0x41325\n', stderr: '' };
      }
      return { stdout: 'Status: Ready\nLast Result: 0\n', stderr: '' };
    });

    const ok = await triggerRamHelper({
      platform: 'win32',
      pollIntervalMs: 1,
      timeoutMs: 1_000,
      execFileImpl,
    });
    expect(ok).toEqual({ ok: true });
    expect(queryCount).toBe(4);

    const failed = await triggerRamHelper({
      platform: 'win32',
      pollIntervalMs: 1,
      timeoutMs: 1_000,
      execFileImpl: async (_file, args) => {
        if (args[0] === '/Run') return { stdout: '', stderr: '' };
        return { stdout: 'Status: Ready\nLast Result: 1\n', stderr: '' };
      },
    });
    expect(failed.ok).toBe(false);
    expect(failed.error).toContain('result 1');
  });

  it('runs strictly-scoped standby purge command on win32', async () => {
    const nonWin = await runWindowsRamPurge({ platform: 'linux' });
    expect(nonWin.ok).toBe(false);

    const purged = await runWindowsRamPurge({
      platform: 'win32',
      execFileImpl: async () => ({
        stdout: JSON.stringify({ privilegeOk: true, modifiedFlushed: true, standbyPurged: true }),
        stderr: '',
      }),
    });
    expect(purged).toEqual({
      ok: true,
      privilegeOk: true,
      modifiedFlushed: true,
      standbyPurged: true,
      error: undefined,
    });
  });
});
