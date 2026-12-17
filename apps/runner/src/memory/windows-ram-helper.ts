import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const DEFAULT_WINDOWS_RAM_HELPER_TASK_NAME = 'AgentMeshRamPurgeHelper';

export const RAM_HELPER_PURGE_FLAG = '--purge-standby-ram';

export type ExecFileLike = (
  file: string,
  args: readonly string[],
  options?: { windowsHide?: boolean; timeout?: number },
) => Promise<{ stdout: string; stderr: string }>;

export interface WindowsRamHelperStatus {
  supported: boolean;
  installed: boolean;
  taskName: string;
  command?: string;
  arguments?: string;
  error?: string;
}

export interface WindowsRamHelperOptions {
  taskName?: string;
  exePath?: string;
  description?: string;
  platform?: NodeJS.Platform;
  tempDir?: string;
  execFileImpl?: ExecFileLike;
  fileExistsImpl?: (filePath: string) => boolean;
}

export interface RamPurgeResult {
  ok: boolean;
  privilegeOk: boolean;
  modifiedFlushed: boolean;
  standbyPurged: boolean;
  error?: string;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function decodeXmlEntities(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function defaultExecFile(
  file: string,
  args: readonly string[],
  options?: { windowsHide?: boolean; timeout?: number },
): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync(file, [...args], {
    windowsHide: options?.windowsHide ?? true,
    timeout: options?.timeout ?? 15_000,
    encoding: 'utf8',
  });
}

function extractXmlTag(xml: string, tagName: string): string | undefined {
  const match = new RegExp(`<${tagName}>([\\s\\S]*?)</${tagName}>`, 'i').exec(xml);
  return match?.[1] !== undefined ? decodeXmlEntities(match[1].trim()) : undefined;
}

function isTaskNotFoundError(err: unknown): boolean {
  const e = err as { stderr?: string; stdout?: string; message?: string } | null;
  const combined = `${e?.stderr ?? ''} ${e?.stdout ?? ''} ${e?.message ?? ''}`.toLowerCase();
  return (
    combined.includes('cannot find the file') ||
    combined.includes('cannot find the path') ||
    combined.includes('does not exist') ||
    combined.includes('cannot find')
  );
}

/**
 * Task Scheduler XML for the optional one-time elevated standby-purge helper.
 * Runs as NT AUTHORITY\SYSTEM with HighestAvailable so the non-elevated
 * (LeastPrivilege) runner can trigger a standby-page-list purge on demand via
 * `schtasks /Run` without any UAC prompt. It has no triggers: it only ever
 * runs on demand and executes the strictly-scoped `--purge-standby-ram` flag.
 */
export function buildWindowsRamHelperTaskXml(opts: WindowsRamHelperOptions): string {
  const exePath = opts.exePath ?? process.execPath;
  const description =
    opts.description ??
    'AgentMesh standby RAM purge helper (elevated, on-demand only; runs "--purge-standby-ram")';

  return [
    '<?xml version="1.0" encoding="UTF-16"?>',
    '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    '  <RegistrationInfo>',
    `    <Description>${escapeXml(description)}</Description>`,
    '  </RegistrationInfo>',
    '  <Principals>',
    '    <Principal id="Author">',
    '      <UserId>S-1-5-18</UserId>',
    '      <RunLevel>HighestAvailable</RunLevel>',
    '    </Principal>',
    '  </Principals>',
    '  <Settings>',
    '    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>',
    '    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>',
    '    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>',
    '    <AllowHardTerminate>true</AllowHardTerminate>',
    '    <StartWhenAvailable>false</StartWhenAvailable>',
    '    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>',
    '    <IdleSettings>',
    '      <StopOnIdleEnd>false</StopOnIdleEnd>',
    '      <RestartOnIdle>false</RestartOnIdle>',
    '    </IdleSettings>',
    '    <AllowStartOnDemand>true</AllowStartOnDemand>',
    '    <Enabled>true</Enabled>',
    '    <Hidden>true</Hidden>',
    '    <RunOnlyIfIdle>false</RunOnlyIfIdle>',
    '    <WakeToRun>false</WakeToRun>',
    '    <ExecutionTimeLimit>PT2M</ExecutionTimeLimit>',
    '    <Priority>7</Priority>',
    '  </Settings>',
    '  <Actions Context="Author">',
    '    <Exec>',
    `      <Command>${escapeXml(exePath)}</Command>`,
    `      <Arguments>${RAM_HELPER_PURGE_FLAG}</Arguments>`,
    `      <WorkingDirectory>${escapeXml(path.win32.dirname(exePath))}</WorkingDirectory>`,
    '    </Exec>',
    '  </Actions>',
    '</Task>',
    '',
  ].join('\n');
}

/**
 * PowerShell script executed by the elevated helper (and reusable for the
 * direct privileged path). Strictly scoped: it only enables
 * SeProfileSingleProcessPrivilege and flushes the Modified Page List +
 * purges the Standby Page List via NtSetSystemInformation.
 */
export function buildWindowsRamPurgeScript(): string {
  return `
$ErrorActionPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public static class AgentMeshRamPurge {
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, int dwProcessId);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool CloseHandle(IntPtr hObject);

  [DllImport("ntdll.dll")]
  public static extern int NtSetSystemInformation(int SystemInformationClass, ref int SystemInformation, int SystemInformationLength);

  [DllImport("advapi32.dll", SetLastError = true)]
  public static extern bool OpenProcessToken(IntPtr ProcessHandle, uint DesiredAccess, out IntPtr TokenHandle);

  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool LookupPrivilegeValue(string lpSystemName, string lpName, out LUID lpLuid);

  [DllImport("advapi32.dll", SetLastError = true)]
  public static extern bool AdjustTokenPrivileges(IntPtr TokenHandle, bool DisableAllPrivileges, ref TOKEN_PRIVILEGES NewState, int BufferLength, IntPtr PreviousState, IntPtr ReturnLength);

  [DllImport("kernel32.dll")]
  public static extern IntPtr GetCurrentProcess();

  [StructLayout(LayoutKind.Sequential)]
  public struct LUID {
    public uint LowPart;
    public int HighPart;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct TOKEN_PRIVILEGES {
    public uint PrivilegeCount;
    public LUID Luid;
    public uint Attributes;
  }

  public static bool EnableProfilePrivilege() {
    IntPtr token;
    if (!OpenProcessToken(GetCurrentProcess(), 0x0028, out token)) return false;
    try {
      LUID luid;
      if (!LookupPrivilegeValue(null, "SeProfileSingleProcessPrivilege", out luid)) return false;
      var tp = new TOKEN_PRIVILEGES { PrivilegeCount = 1, Luid = luid, Attributes = 0x00000002 };
      if (!AdjustTokenPrivileges(token, false, ref tp, 0, IntPtr.Zero, IntPtr.Zero)) return false;
      return Marshal.GetLastWin32Error() == 0;
    } finally {
      CloseHandle(token);
    }
  }
}
"@ | Out-Null

$privOk = [AgentMeshRamPurge]::EnableProfilePrivilege()
$modifiedFlushed = $false
$standbyPurged = $false
if ($privOk) {
  $cmdMod = 3
  $modifiedFlushed = ([AgentMeshRamPurge]::NtSetSystemInformation(80, [ref]$cmdMod, 4) -eq 0)
  $cmdStandby = 4
  $standbyPurged = ([AgentMeshRamPurge]::NtSetSystemInformation(80, [ref]$cmdStandby, 4) -eq 0)
}

@{
  privilegeOk = $privOk
  modifiedFlushed = $modifiedFlushed
  standbyPurged = $standbyPurged
} | ConvertTo-Json -Compress
`.trim();
}

/**
 * Runs the fixed standby-purge operation in the current process (invoked by
 * the elevated SYSTEM helper task via `--purge-standby-ram`). Accepts no
 * user-controlled parameters.
 */
export async function runWindowsRamPurge(
  opts: Pick<WindowsRamHelperOptions, 'platform' | 'execFileImpl'> = {},
): Promise<RamPurgeResult> {
  const platform = opts.platform ?? process.platform;
  if (platform !== 'win32') {
    return {
      ok: false,
      privilegeOk: false,
      modifiedFlushed: false,
      standbyPurged: false,
      error: 'Windows RAM purge is only supported on win32',
    };
  }
  const execFn = opts.execFileImpl ?? defaultExecFile;
  try {
    const { stdout } = await execFn(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        buildWindowsRamPurgeScript(),
      ],
      { timeout: 30_000 },
    );
    const parsed = JSON.parse(stdout.trim() || '{}') as {
      privilegeOk?: boolean;
      modifiedFlushed?: boolean;
      standbyPurged?: boolean;
    };
    const privilegeOk = Boolean(parsed.privilegeOk);
    const standbyPurged = Boolean(parsed.standbyPurged);
    return {
      ok: standbyPurged,
      privilegeOk,
      modifiedFlushed: Boolean(parsed.modifiedFlushed),
      standbyPurged,
      error: standbyPurged
        ? undefined
        : privilegeOk
          ? 'NtSetSystemInformation purge calls failed'
          : 'SeProfileSingleProcessPrivilege could not be enabled',
    };
  } catch (err) {
    return {
      ok: false,
      privilegeOk: false,
      modifiedFlushed: false,
      standbyPurged: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function getRamHelperStatus(
  opts: Pick<WindowsRamHelperOptions, 'taskName' | 'platform' | 'execFileImpl'> = {},
): Promise<WindowsRamHelperStatus> {
  const taskName = opts.taskName?.trim() || DEFAULT_WINDOWS_RAM_HELPER_TASK_NAME;
  const platform = opts.platform ?? process.platform;
  if (platform !== 'win32') {
    return { supported: false, installed: false, taskName };
  }
  const execFn = opts.execFileImpl ?? defaultExecFile;
  try {
    const { stdout } = await execFn('schtasks.exe', ['/Query', '/TN', taskName, '/XML'], {
      windowsHide: true,
      timeout: 15_000,
    });
    return {
      supported: true,
      installed: true,
      taskName,
      command: extractXmlTag(stdout, 'Command'),
      arguments: extractXmlTag(stdout, 'Arguments'),
    };
  } catch (err) {
    if (isTaskNotFoundError(err)) {
      return { supported: true, installed: false, taskName };
    }
    return {
      supported: true,
      installed: false,
      taskName,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** Quick elevation probe: `net session` only succeeds for administrators. */
export async function isWindowsElevated(
  opts: Pick<WindowsRamHelperOptions, 'platform' | 'execFileImpl'> = {},
): Promise<boolean> {
  const platform = opts.platform ?? process.platform;
  if (platform !== 'win32') return false;
  const execFn = opts.execFileImpl ?? defaultExecFile;
  try {
    await execFn('net.exe', ['session'], { windowsHide: true, timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

export async function installRamHelper(
  opts: WindowsRamHelperOptions = {},
): Promise<{ taskName: string; exePath: string }> {
  const taskName = opts.taskName?.trim() || DEFAULT_WINDOWS_RAM_HELPER_TASK_NAME;
  const platform = opts.platform ?? process.platform;
  if (platform !== 'win32') {
    throw new Error('Windows RAM helper is only supported on win32');
  }
  const elevated = await isWindowsElevated({ platform, ...(opts.execFileImpl ? { execFileImpl: opts.execFileImpl } : {}) });
  if (!elevated) {
    throw new Error(
      'Installing the RAM purge helper requires an elevated (Administrator) PowerShell. Re-run: & "<runner.exe>" --install-ram-helper',
    );
  }

  const exePath = opts.exePath ?? process.execPath;
  const xml = buildWindowsRamHelperTaskXml({ ...opts, exePath });
  const tempDir = opts.tempDir ?? os.tmpdir();
  const xmlPath = path.join(
    tempDir,
    `agentmesh-ram-helper-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.xml`,
  );
  const execFn = opts.execFileImpl ?? defaultExecFile;

  await fs.promises.mkdir(tempDir, { recursive: true });
  await fs.promises.writeFile(
    xmlPath,
    Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(xml, 'utf16le')]),
  );
  try {
    await execFn('schtasks.exe', ['/Create', '/TN', taskName, '/XML', xmlPath, '/F'], {
      windowsHide: true,
      timeout: 15_000,
    });
    // Grant non-elevated interactive users permission to query & run the
    // SYSTEM task on demand so Clear RAM never needs UAC prompts.
    try {
      await execFn(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-Command',
          buildRamHelperAclScript(taskName),
        ],
        { windowsHide: true, timeout: 15_000 },
      );
    } catch (aclErr) {
      await execFn('schtasks.exe', ['/Delete', '/TN', taskName, '/F'], {
        windowsHide: true,
        timeout: 15_000,
      }).catch(() => {});
      throw new Error(
        `Created task "${taskName}" but failed to grant non-elevated execute ACL: ${aclErr instanceof Error ? aclErr.message : String(aclErr)}`,
      );
    }
  } finally {
    await fs.promises.unlink(xmlPath).catch(() => {});
  }

  return { taskName, exePath };
}

export async function uninstallRamHelper(
  opts: Pick<WindowsRamHelperOptions, 'taskName' | 'platform' | 'execFileImpl'> = {},
): Promise<{ taskName: string; removed: boolean }> {
  const taskName = opts.taskName?.trim() || DEFAULT_WINDOWS_RAM_HELPER_TASK_NAME;
  const platform = opts.platform ?? process.platform;
  if (platform !== 'win32') {
    throw new Error('Windows RAM helper is only supported on win32');
  }
  const execFn = opts.execFileImpl ?? defaultExecFile;
  try {
    await execFn('schtasks.exe', ['/Delete', '/TN', taskName, '/F'], {
      windowsHide: true,
      timeout: 15_000,
    });
    return { taskName, removed: true };
  } catch (err) {
    if (isTaskNotFoundError(err)) {
      return { taskName, removed: false };
    }
    throw err;
  }
}

/**
 * Grants authenticated interactive users Read+Execute access (`0x1200A9`:
 * `FILE_GENERIC_READ | FILE_GENERIC_EXECUTE`) on the registered task via the
 * Task Scheduler 2.0 COM API (`Schedule.Service`), so a non-elevated runner
 * can query and trigger the task on demand without UAC prompts.
 */
export function buildRamHelperAclScript(taskName: string): string {
  const safeName = taskName.replace(/'/g, "''");
  return `
$ErrorActionPreference = 'Stop'
$svc = New-Object -ComObject Schedule.Service
$svc.Connect()
$task = $svc.GetFolder('\\').GetTask('${safeName}')
$sddl = $task.GetSecurityDescriptor(4)
$rawSd = New-Object System.Security.AccessControl.RawSecurityDescriptor($sddl)
$sid = New-Object System.Security.Principal.SecurityIdentifier([System.Security.Principal.WellKnownSidType]::AuthenticatedUserSid, $null)
$auMask = [int]0x1200A9

$explicitDeny = New-Object 'System.Collections.Generic.List[System.Security.AccessControl.GenericAce]'
$explicitDenyObj = New-Object 'System.Collections.Generic.List[System.Security.AccessControl.GenericAce]'
$explicitAllow = New-Object 'System.Collections.Generic.List[System.Security.AccessControl.GenericAce]'
$explicitAllowObj = New-Object 'System.Collections.Generic.List[System.Security.AccessControl.GenericAce]'
$inherited = New-Object 'System.Collections.Generic.List[System.Security.AccessControl.GenericAce]'

$revision = if ($rawSd.DiscretionaryAcl) { $rawSd.DiscretionaryAcl.Revision } else { [System.Security.AccessControl.GenericAcl]::AclRevision }
if ($rawSd.DiscretionaryAcl) {
  foreach ($ace in $rawSd.DiscretionaryAcl) {
    if (([int]$ace.AceFlags -band [int][System.Security.AccessControl.AceFlags]::Inherited) -ne 0) {
      $inherited.Add($ace)
    } elseif (
      $ace.AceType -eq [System.Security.AccessControl.AceType]::AccessDenied -or
      $ace.AceType -eq [System.Security.AccessControl.AceType]::AccessDeniedCallback
    ) {
      $explicitDeny.Add($ace)
    } elseif (
      $ace.AceType -eq [System.Security.AccessControl.AceType]::AccessDeniedObject -or
      $ace.AceType -eq [System.Security.AccessControl.AceType]::AccessDeniedCallbackObject
    ) {
      $explicitDenyObj.Add($ace)
    } elseif (
      $ace.AceType -eq [System.Security.AccessControl.AceType]::AccessAllowedObject -or
      $ace.AceType -eq [System.Security.AccessControl.AceType]::AccessAllowedCallbackObject
    ) {
      $explicitAllowObj.Add($ace)
    } else {
      if (
        ($ace -is [System.Security.AccessControl.CommonAce]) -and
        (-not $ace.IsCallback) -and
        ($ace.AceQualifier -eq [System.Security.AccessControl.AceQualifier]::AccessAllowed) -and
        ($ace.SecurityIdentifier -eq $sid)
      ) {
        $auMask = $auMask -bor [int]$ace.AccessMask
      } else {
        $explicitAllow.Add($ace)
      }
    }
  }
}

$auAce = New-Object System.Security.AccessControl.CommonAce(
  [System.Security.AccessControl.AceFlags]::None,
  [System.Security.AccessControl.AceQualifier]::AccessAllowed,
  [int]$auMask,
  $sid,
  $false,
  [byte[]]$null
)
$explicitAllow.Add($auAce)

$total = $explicitDeny.Count + $explicitDenyObj.Count + $explicitAllow.Count + $explicitAllowObj.Count + $inherited.Count
$canonDacl = New-Object System.Security.AccessControl.RawAcl($revision, $total)
foreach ($a in $explicitDeny) { $canonDacl.InsertAce($canonDacl.Count, $a.Copy()) }
foreach ($a in $explicitDenyObj) { $canonDacl.InsertAce($canonDacl.Count, $a.Copy()) }
foreach ($a in $explicitAllow) { $canonDacl.InsertAce($canonDacl.Count, $a.Copy()) }
foreach ($a in $explicitAllowObj) { $canonDacl.InsertAce($canonDacl.Count, $a.Copy()) }
foreach ($a in $inherited) { $canonDacl.InsertAce($canonDacl.Count, $a.Copy()) }

$rawSd.DiscretionaryAcl = $canonDacl
$newSddl = $rawSd.GetSddlForm([System.Security.AccessControl.AccessControlSections]::Access)
$task.SetSecurityDescriptor($newSddl, 0)
`.trim();
}

/**
 * Triggers the installed SYSTEM helper task and waits briefly for it to
 * finish. Returns `ok: true` only when the helper task completed successfully
 * (exit result 0), meaning the standby purge actually ran.
 */
export async function triggerRamHelper(
  opts: Pick<WindowsRamHelperOptions, 'taskName' | 'platform' | 'execFileImpl'> & {
    timeoutMs?: number;
    pollIntervalMs?: number;
  } = {},
): Promise<{ ok: boolean; error?: string }> {
  const taskName = opts.taskName?.trim() || DEFAULT_WINDOWS_RAM_HELPER_TASK_NAME;
  const platform = opts.platform ?? process.platform;
  if (platform !== 'win32') {
    return { ok: false, error: 'Windows RAM helper is only supported on win32' };
  }
  const execFn = opts.execFileImpl ?? defaultExecFile;
  const timeoutMs = opts.timeoutMs ?? 20_000;
  const pollIntervalMs = opts.pollIntervalMs ?? 1_000;
  try {
    await execFn('schtasks.exe', ['/Run', '/TN', taskName], {
      windowsHide: true,
      timeout: 10_000,
    });
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }

  const deadline = Date.now() + timeoutMs;
  // Brief settle before the first poll so we do not read a stale "Ready"
  // result from a previous run.
  await sleep(Math.min(pollIntervalMs, 1_500));
  while (Date.now() < deadline) {
    try {
      const { stdout } = await execFn(
        'schtasks.exe',
        ['/Query', '/TN', taskName, '/FO', 'LIST', '/V'],
        { windowsHide: true, timeout: 10_000 },
      );
      const statusMatch = /^Status:\s*(.+)$/im.exec(stdout);
      const resultMatch = /^Last Result:\s*(.+)$/im.exec(stdout);
      const status = (statusMatch?.[1] ?? '').trim();
      const lastResult = (resultMatch?.[1] ?? '').trim();
      const isInProgressStatus = /running|queued/i.test(status);
      const isInProgressResult = /^(267009|0x0*41301|267045|0x0*41325)$/i.test(lastResult);
      if (status && !isInProgressStatus && !isInProgressResult) {
        if (lastResult === '0' || lastResult === '0x0') {
          return { ok: true };
        }
        return { ok: false, error: `helper task finished with result ${lastResult || 'unknown'}` };
      }
    } catch {
      // Transient query failure; keep polling until the deadline.
    }
    await sleep(pollIntervalMs);
  }
  return { ok: false, error: 'helper task did not complete within the timeout' };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function isRamHelperInstalled(
  opts: Pick<WindowsRamHelperOptions, 'taskName' | 'platform' | 'execFileImpl'> = {},
): Promise<WindowsRamHelperStatus> {
  return getRamHelperStatus(opts);
}