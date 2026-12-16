import fs from 'node:fs/promises';
import os from 'node:os';
import type { ClearMemoryMode, ClearMemoryResult } from '@agentmesh/shared';
import { execInProcessGroup, type ExecInProcessGroupResult } from '../process/kill-tree.js';

export type RamReclaimExecFn = (
  command: string,
  args: readonly string[],
  options?: { timeoutMs?: number },
) => Promise<ExecInProcessGroupResult>;

export interface ClearRunnerMemoryOptions {
  mode?: ClearMemoryMode;
  /** Whether to unload/stop running Strata instances first (defaults to true in aggressive mode, false in safe mode). */
  unloadStrata?: boolean;
  /** Callback invoked to unload/stop Strata when unloadStrata is enabled. Returns true if anything was unloaded. */
  onUnloadStrata?: () => Promise<boolean>;
  /** Process IDs that must never be terminated or trimmed aggressively. */
  protectedPids?: readonly number[];
  platform?: NodeJS.Platform;
  execImpl?: RamReclaimExecFn;
  getFreeMemBytesImpl?: () => number;
  getTotalMemBytesImpl?: () => number;
  writeFileImpl?: (filePath: string, content: string) => Promise<void>;
  nowImpl?: () => number;
}

const AGGRESSIVE_APP_NAMES_WIN32 = [
  'chrome',
  'msedge',
  'firefox',
  'brave',
  'opera',
  'discord',
  'slack',
  'spotify',
  'steam',
  'epicgameslauncher',
  'ollama',
  'lmstudio',
] as const;

const AGGRESSIVE_APP_NAMES_POSIX = new Set([
  'chrome',
  'chromium',
  'chromium-browser',
  'google-chrome',
  'msedge',
  'firefox',
  'brave',
  'discord',
  'slack',
  'spotify',
  'steam',
  'ollama',
]);

function bytesToMb(bytes: number): number {
  if (!Number.isFinite(bytes) || bytes <= 0) return 0;
  return Math.floor(bytes / (1024 * 1024));
}

function buildWin32SafeReclaimScript(protectedPids: readonly number[]): string {
  const pidList = protectedPids.filter((p) => Number.isInteger(p) && p > 0).join(',');
  return `
$ErrorActionPreference = 'SilentlyContinue'
$protected = @(${pidList})
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public static class AgentMeshMemReclaim {
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, int dwProcessId);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool CloseHandle(IntPtr hObject);

  [DllImport("psapi.dll", SetLastError = true)]
  public static extern bool EmptyWorkingSet(IntPtr hProcess);

  [DllImport("ntdll.dll")]
  public static extern int NtSetSystemInformation(int SystemInformationClass, ref int SystemInformation, int SystemInformationLength);

  [DllImport("advapi32.dll", SetLastError = true)]
  public static extern bool OpenProcessToken(IntPtr ProcessHandle, uint DesiredAccess, out IntPtr TokenHandle);

  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool LookupPrivilegeValue(string lpSystemName, string lpName, out long lpLuid);

  [DllImport("advapi32.dll", SetLastError = true)]
  public static extern bool AdjustTokenPrivileges(IntPtr TokenHandle, bool DisableAllPrivileges, ref TOKEN_PRIVILEGES NewState, int BufferLength, IntPtr PreviousState, IntPtr ReturnLength);

  [DllImport("kernel32.dll")]
  public static extern IntPtr GetCurrentProcess();

  [StructLayout(LayoutKind.Sequential)]
  public struct TOKEN_PRIVILEGES {
    public int PrivilegeCount;
    public long Luid;
    public int Attributes;
  }

  public static bool EnableProfilePrivilege() {
    IntPtr token;
    if (!OpenProcessToken(GetCurrentProcess(), 0x0028, out token)) return false;
    try {
      long luid;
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

$trimmed = 0
foreach ($proc in [System.Diagnostics.Process]::GetProcesses()) {
  try {
    if ($protected -contains $proc.Id) { continue }
    $h = [AgentMeshMemReclaim]::OpenProcess(0x1100, $false, $proc.Id)
    if ($h -ne [IntPtr]::Zero) {
      try {
        if ([AgentMeshMemReclaim]::EmptyWorkingSet($h)) { $trimmed++ }
      } finally {
        [AgentMeshMemReclaim]::CloseHandle($h) | Out-Null
      }
    }
  } catch {}
}

$privOk = [AgentMeshMemReclaim]::EnableProfilePrivilege()
$modifiedFlushed = $false
$standbyPurged = $false
if ($privOk) {
  $cmdMod = 3
  $modifiedFlushed = ([AgentMeshMemReclaim]::NtSetSystemInformation(80, [ref]$cmdMod, 4) -eq 0)
  $cmdStandby = 4
  $standbyPurged = ([AgentMeshMemReclaim]::NtSetSystemInformation(80, [ref]$cmdStandby, 4) -eq 0)
}

@{
  trimmedCount = $trimmed
  privilegeOk = $privOk
  modifiedFlushed = $modifiedFlushed
  standbyPurged = $standbyPurged
} | ConvertTo-Json -Compress
`.trim();
}

function buildWin32CloseAppsScript(protectedPids: readonly number[]): string {
  const pidList = protectedPids.filter((p) => Number.isInteger(p) && p > 0).join(',');
  const appNames = AGGRESSIVE_APP_NAMES_WIN32.map((n) => `'${n}'`).join(',');
  return `
$ErrorActionPreference = 'SilentlyContinue'
$protected = @(${pidList})
$targets = @(${appNames})
$closed = New-Object System.Collections.Generic.List[string]
foreach ($name in $targets) {
  $procs = Get-Process -Name $name -ErrorAction SilentlyContinue | Where-Object { $protected -notcontains $_.Id }
  if ($procs) {
    foreach ($p in $procs) {
      try {
        Stop-Process -Id $p.Id -Force -ErrorAction Stop
        if (-not $closed.Contains($name)) { $closed.Add($name) }
      } catch {}
    }
  }
}
@{ closed = @($closed) } | ConvertTo-Json -Compress
`.trim();
}

export async function clearRunnerMemory(
  options: ClearRunnerMemoryOptions = {},
): Promise<ClearMemoryResult> {
  const mode: ClearMemoryMode = options.mode ?? 'safe';
  const unloadStrata = options.unloadStrata ?? mode === 'aggressive';
  const platform = options.platform ?? process.platform;
  const execImpl: RamReclaimExecFn = options.execImpl ?? execInProcessGroup;
  const getFreeMemBytes = options.getFreeMemBytesImpl ?? (() => os.freemem());
  const getTotalMemBytes = options.getTotalMemBytesImpl ?? (() => os.totalmem());
  const writeFile = options.writeFileImpl ?? ((p, content) => fs.writeFile(p, content, 'utf8'));
  const now = options.nowImpl ?? (() => Date.now());

  const startedAt = now();
  const protectedPids = Array.from(
    new Set([process.pid, ...(options.protectedPids ?? [])].filter((p) => Number.isInteger(p) && p > 0)),
  );

  const beforeFreeMb = bytesToMb(getFreeMemBytes());
  const totalMemoryMb = bytesToMb(getTotalMemBytes()) || null;
  const actions: string[] = [];
  const closedProcesses: string[] = [];
  const warnings: string[] = [];
  let strataUnloaded = false;

  try {
    // Step 1 (aggressive): unload Strata if requested
    if (unloadStrata && options.onUnloadStrata) {
      try {
        const unloaded = await options.onUnloadStrata();
        if (unloaded) {
          strataUnloaded = true;
          actions.push('Unloaded running Strata instance(s)');
        }
      } catch (err) {
        warnings.push(
          `Failed to unload Strata: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    // Step 2 (aggressive): close known heavy/idle desktop apps & WSL
    if (mode === 'aggressive') {
      if (platform === 'win32') {
        const closeRes = await execImpl(
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-ExecutionPolicy',
            'Bypass',
            '-Command',
            buildWin32CloseAppsScript(protectedPids),
          ],
          { timeoutMs: 20_000 },
        );
        if (closeRes.exitCode === 0 && closeRes.stdout.trim()) {
          try {
            const parsed = JSON.parse(closeRes.stdout.trim()) as { closed?: unknown };
            if (Array.isArray(parsed.closed)) {
              for (const item of parsed.closed) {
                if (typeof item === 'string' && item.trim()) {
                  closedProcesses.push(item.trim());
                }
              }
            }
          } catch {
            // ignore non-JSON output
          }
        }
        if (closedProcesses.length > 0) {
          actions.push(`Closed idle apps: ${closedProcesses.join(', ')}`);
        }

        const wslRes = await execImpl('wsl.exe', ['--shutdown'], { timeoutMs: 15_000 }).catch(
          () => null,
        );
        if (wslRes && wslRes.exitCode === 0) {
          closedProcesses.push('wsl');
          actions.push('Shut down WSL2 VM (wsl --shutdown)');
        }
      } else {
        const psRes = await execImpl('ps', ['-eo', 'pid=,comm='], { timeoutMs: 10_000 }).catch(
          () => null,
        );
        if (psRes && psRes.exitCode === 0) {
          const protectedSet = new Set(protectedPids);
          const killedNames = new Set<string>();
          for (const line of psRes.stdout.split(/\r?\n/)) {
            const match = /^\s*(\d+)\s+(.+?)\s*$/.exec(line);
            if (!match) continue;
            const pid = Number.parseInt(match[1] ?? '', 10);
            const comm = (match[2] ?? '').trim().toLowerCase();
            if (!Number.isFinite(pid) || protectedSet.has(pid)) continue;
            if (!AGGRESSIVE_APP_NAMES_POSIX.has(comm)) continue;
            try {
              process.kill(pid, 'SIGTERM');
              killedNames.add(comm);
            } catch {
              // ignore ESRCH / EPERM
            }
          }
          if (killedNames.size > 0) {
            const list = Array.from(killedNames);
            closedProcesses.push(...list);
            actions.push(`Closed idle apps: ${list.join(', ')}`);
          }
        }
      }
    }

    // Step 3 (safe + aggressive): OS working-set trim & standby/page cache reclaim
    if (platform === 'win32') {
      const res = await execImpl(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-Command',
          buildWin32SafeReclaimScript(protectedPids),
        ],
        { timeoutMs: 25_000 },
      );

      if (res.exitCode !== 0) {
        warnings.push(
          `Windows working-set trim exited with code ${res.exitCode}${res.stderr ? `: ${res.stderr.trim()}` : ''}`,
        );
      } else {
        let trimmedCount = 0;
        let standbyPurged = false;
        let modifiedFlushed = false;
        let privilegeOk = false;
        try {
          const parsed = JSON.parse(res.stdout.trim() || '{}') as {
            trimmedCount?: number;
            standbyPurged?: boolean;
            modifiedFlushed?: boolean;
            privilegeOk?: boolean;
          };
          trimmedCount = typeof parsed.trimmedCount === 'number' ? parsed.trimmedCount : 0;
          standbyPurged = Boolean(parsed.standbyPurged);
          modifiedFlushed = Boolean(parsed.modifiedFlushed);
          privilegeOk = Boolean(parsed.privilegeOk);
        } catch {
          // ignore parse failure
        }

        actions.push(`Trimmed working sets for ${trimmedCount} process(es)`);
        if (modifiedFlushed) {
          actions.push('Flushed Windows Modified Page List');
        }
        if (standbyPurged) {
          actions.push('Purged Windows Standby Page List');
        } else if (!privilegeOk) {
          warnings.push(
            'Standby list purge requires SeProfileSingleProcessPrivilege (run elevated or as SYSTEM to purge standby RAM); working sets were trimmed.',
          );
        }
      }
    } else if (platform === 'linux') {
      await execImpl('sync', [], { timeoutMs: 10_000 }).catch(() => null);
      actions.push('Flushed filesystem buffers (sync)');
      try {
        await writeFile('/proc/sys/vm/drop_caches', '3');
        actions.push('Dropped Linux page & slab caches (drop_caches=3)');
      } catch (err) {
        warnings.push(
          `Skipped /proc/sys/vm/drop_caches (${err instanceof Error ? err.message : String(err)}); sync completed.`,
        );
      }
    } else if (platform === 'darwin') {
      const purgeRes = await execImpl('purge', [], { timeoutMs: 15_000 }).catch(() => null);
      if (purgeRes && purgeRes.exitCode === 0) {
        actions.push('Purged macOS disk cache (purge)');
      } else {
        warnings.push('macOS purge command requires elevated privileges or is unavailable.');
      }
    }

    const afterFreeMb = bytesToMb(getFreeMemBytes());
    const freedMb = afterFreeMb - beforeFreeMb;

    return {
      ok: true,
      mode,
      beforeFreeMb,
      afterFreeMb,
      freedMb,
      totalMemoryMb,
      actions,
      closedProcesses,
      strataUnloaded,
      warnings,
      error: null,
      durationMs: Math.max(0, now() - startedAt),
    };
  } catch (err) {
    const afterFreeMb = bytesToMb(getFreeMemBytes());
    return {
      ok: false,
      mode,
      beforeFreeMb,
      afterFreeMb,
      freedMb: afterFreeMb - beforeFreeMb,
      totalMemoryMb,
      actions,
      closedProcesses,
      strataUnloaded,
      warnings,
      error: err instanceof Error ? err.message : String(err),
      durationMs: Math.max(0, now() - startedAt),
    };
  }
}
