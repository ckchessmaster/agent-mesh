import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildWindowsTaskXml,
  DEFAULT_WINDOWS_AUTOSTART_TASK_NAME,
  ensureWindowsAutostart,
  getWindowsAutostartStatus,
  installWindowsAutostart,
  uninstallWindowsAutostart,
  type ExecFileLike,
} from './windows-autostart.js';

describe('windows-autostart', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
      }
    }
  });

  async function makeTempDir() {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentmesh-win-autostart-'));
    tempDirs.push(dir);
    return dir;
  }

  it('builds valid Task Scheduler XML with conhost --headless and XML escaping', () => {
    const xml = buildWindowsTaskXml({
      exePath: 'C:\\AgentMesh & Co\\runner\\agentmesh-runner-win32-x64.exe',
      workingDir: 'C:\\AgentMesh & Co\\runner',
      userId: 'DESKTOP\\chris',
      conhostPath: 'C:\\Windows\\System32\\conhost.exe',
      useConhost: true,
      background: true,
    });

    expect(xml).toContain('<?xml version="1.0" encoding="UTF-16"?>');
    expect(xml).toContain('<LogonTrigger>');
    expect(xml).toContain('<LogonType>InteractiveToken</LogonType>');
    expect(xml).toContain('<RunLevel>LeastPrivilege</RunLevel>');
    expect(xml).toContain('<UserId>DESKTOP\\chris</UserId>');
    expect(xml).toContain('<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>');
    expect(xml).toContain('<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>');
    expect(xml).toContain('<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>');
    expect(xml).toContain('<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>');
    expect(xml).toContain('<Hidden>true</Hidden>');
    expect(xml).toContain('<Interval>PT1M</Interval>');
    expect(xml).toContain('<Count>3</Count>');
    expect(xml).toContain('<Command>C:\\Windows\\System32\\conhost.exe</Command>');
    expect(xml).toContain(
      '<Arguments>--headless &quot;C:\\AgentMesh &amp; Co\\runner\\agentmesh-runner-win32-x64.exe&quot; --background</Arguments>',
    );
    expect(xml).toContain('<WorkingDirectory>C:\\AgentMesh &amp; Co\\runner</WorkingDirectory>');
  });

  it('builds direct exe Task Scheduler XML when conhost is disabled', () => {
    const xml = buildWindowsTaskXml({
      exePath: 'C:\\AgentMesh\\runner\\agentmesh-runner-win32-x64.exe',
      useConhost: false,
      background: true,
    });

    expect(xml).toContain(
      '<Command>C:\\AgentMesh\\runner\\agentmesh-runner-win32-x64.exe</Command>',
    );
    expect(xml).toContain('<Arguments>--background</Arguments>');
    expect(xml).toContain('<WorkingDirectory>C:\\AgentMesh\\runner</WorkingDirectory>');
  });

  it('installs via schtasks.exe /Create and cleans up temp XML file', async () => {
    const dir = await makeTempDir();
    let capturedXmlBytes: Buffer | undefined;
    let capturedXmlPath = '';
    const execSpy = vi.fn<ExecFileLike>(async (_file, args) => {
      const xmlFlagIdx = args.indexOf('/XML');
      capturedXmlPath = args[xmlFlagIdx + 1]!;
      capturedXmlBytes = await fs.readFile(capturedXmlPath);
      return { stdout: 'SUCCESS', stderr: '' };
    });

    const result = await installWindowsAutostart({
      platform: 'win32',
      exePath: 'C:\\AgentMesh\\runner\\agentmesh-runner-win32-x64.exe',
      userId: 'PC\\chris',
      useConhost: true,
      conhostPath: 'C:\\Windows\\System32\\conhost.exe',
      tempDir: dir,
      execFileImpl: execSpy,
    });

    expect(result.taskName).toBe(DEFAULT_WINDOWS_AUTOSTART_TASK_NAME);
    expect(execSpy).toHaveBeenCalledWith(
      'schtasks.exe',
      ['/Create', '/TN', DEFAULT_WINDOWS_AUTOSTART_TASK_NAME, '/XML', capturedXmlPath, '/F'],
      expect.objectContaining({ windowsHide: true }),
    );
    expect(capturedXmlBytes?.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xfe]));
    const capturedXml = capturedXmlBytes!.subarray(2).toString('utf16le');
    expect(capturedXml).toContain('<?xml version="1.0" encoding="UTF-16"?>');
    expect(capturedXml).toContain('agentmesh-runner-win32-x64.exe');
    await expect(fs.stat(capturedXmlPath)).rejects.toThrow();
  });

  it('queries task status and handles missing task vs installed task', async () => {
    const unsupported = await getWindowsAutostartStatus({ platform: 'linux' });
    expect(unsupported).toEqual({
      supported: false,
      installed: false,
      taskName: DEFAULT_WINDOWS_AUTOSTART_TASK_NAME,
    });

    const missing = await getWindowsAutostartStatus({
      platform: 'win32',
      execFileImpl: async () => {
        const err = new Error('ERROR: The system cannot find the file specified.');
        throw err;
      },
    });
    expect(missing).toEqual({
      supported: true,
      installed: false,
      taskName: DEFAULT_WINDOWS_AUTOSTART_TASK_NAME,
    });

    const xml = buildWindowsTaskXml({
      exePath: 'C:\\AgentMesh\\runner\\agentmesh-runner-win32-x64.exe',
      conhostPath: 'C:\\Windows\\System32\\conhost.exe',
      useConhost: true,
    });
    const installed = await getWindowsAutostartStatus({
      platform: 'win32',
      execFileImpl: async () => ({ stdout: xml, stderr: '' }),
    });
    expect(installed).toEqual({
      supported: true,
      installed: true,
      taskName: DEFAULT_WINDOWS_AUTOSTART_TASK_NAME,
      command: 'C:\\Windows\\System32\\conhost.exe',
      arguments: '--headless "C:\\AgentMesh\\runner\\agentmesh-runner-win32-x64.exe" --background',
      workingDirectory: 'C:\\AgentMesh\\runner',
    });
  });

  it('uninstalls idempotently via schtasks.exe /Delete', async () => {
    const execOk = vi.fn<ExecFileLike>(async () => ({ stdout: 'SUCCESS', stderr: '' }));
    const res1 = await uninstallWindowsAutostart({
      platform: 'win32',
      execFileImpl: execOk,
    });
    expect(res1).toEqual({ taskName: DEFAULT_WINDOWS_AUTOSTART_TASK_NAME, removed: true });

    const res2 = await uninstallWindowsAutostart({
      platform: 'win32',
      execFileImpl: async () => {
        throw new Error('ERROR: The system cannot find the file specified.');
      },
    });
    expect(res2).toEqual({ taskName: DEFAULT_WINDOWS_AUTOSTART_TASK_NAME, removed: false });
  });

  it('ensureWindowsAutostart is idempotent and non-fatal on errors', async () => {
    const dir = await makeTempDir();
    const exePath = 'C:\\AgentMesh\\runner\\agentmesh-runner-win32-x64.exe';
    const conhostPath = 'C:\\Windows\\System32\\conhost.exe';

    expect(await ensureWindowsAutostart({ platform: 'linux' })).toEqual({
      action: 'unsupported',
      taskName: DEFAULT_WINDOWS_AUTOSTART_TASK_NAME,
    });

    // Missing -> installed
    const calls1: string[][] = [];
    const resInstall = await ensureWindowsAutostart({
      platform: 'win32',
      exePath,
      conhostPath,
      useConhost: true,
      tempDir: dir,
      execFileImpl: async (_file, args) => {
        calls1.push([...args]);
        if (args[0] === '/Query') {
          throw new Error('ERROR: The system cannot find the file specified.');
        }
        return { stdout: 'SUCCESS', stderr: '' };
      },
    });
    expect(resInstall.action).toBe('installed');
    expect(calls1.map((c) => c[0])).toEqual(['/Query', '/Create']);

    // Already matching (case-insensitive on Windows) -> unchanged, no /Create
    const matchingXml = buildWindowsTaskXml({
      exePath: 'c:\\agentmesh\\runner\\agentmesh-runner-win32-x64.exe',
      conhostPath: 'c:\\windows\\system32\\conhost.exe',
      useConhost: true,
    });
    const calls2: string[][] = [];
    const resUnchanged = await ensureWindowsAutostart({
      platform: 'win32',
      exePath,
      conhostPath,
      useConhost: true,
      tempDir: dir,
      execFileImpl: async (_file, args) => {
        calls2.push([...args]);
        return { stdout: matchingXml, stderr: '' };
      },
    });
    expect(resUnchanged.action).toBe('unchanged');
    expect(calls2.map((c) => c[0])).toEqual(['/Query']);

    // Path changed -> updated
    const staleXml = buildWindowsTaskXml({
      exePath: 'C:\\OldPath\\agentmesh-runner-win32-x64.exe',
      conhostPath,
      useConhost: true,
    });
    const calls3: string[][] = [];
    const resUpdated = await ensureWindowsAutostart({
      platform: 'win32',
      exePath,
      conhostPath,
      useConhost: true,
      tempDir: dir,
      execFileImpl: async (_file, args) => {
        calls3.push([...args]);
        if (args[0] === '/Query') {
          return { stdout: staleXml, stderr: '' };
        }
        return { stdout: 'SUCCESS', stderr: '' };
      },
    });
    expect(resUpdated.action).toBe('updated');
    expect(calls3.map((c) => c[0])).toEqual(['/Query', '/Create']);

    // Error -> non-fatal failed result
    const resFailed = await ensureWindowsAutostart({
      platform: 'win32',
      exePath,
      conhostPath,
      useConhost: true,
      tempDir: dir,
      execFileImpl: async () => {
        throw new Error('Access is denied.');
      },
    });
    expect(resFailed).toEqual({
      action: 'failed',
      taskName: DEFAULT_WINDOWS_AUTOSTART_TASK_NAME,
      error: 'Access is denied.',
    });
  });
});
