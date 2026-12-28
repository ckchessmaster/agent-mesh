import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  ClearMemoryMode,
  ClearMemoryProtectedProcess,
  ClearMemoryResult,
} from '@agentmesh/shared';
import { execInProcessGroup, type ExecInProcessGroupResult } from '../process/kill-tree.js';
import { isRamHelperInstalled, triggerRamHelper } from './windows-ram-helper.js';

export type RamReclaimExecFn = (
  command: string,
  args: readonly string[],
  options?: { timeoutMs?: number },
) => Promise<ExecInProcessGroupResult>;

export interface ClearRunnerMemoryOptions {
  mode?: ClearMemoryMode;
  /**
   * Whether to unload/stop running Strata instances first. Always defaults to
   * `false`: Clear RAM must never kill or unload Strata, AgentMesh, or other
   * required processes. Only explicit `true` (legacy control-plane request)
   * unloads Strata.
   */
  unloadStrata?: boolean;
  /** Callback invoked to unload/stop Strata when unloadStrata is explicitly enabled. */
  onUnloadStrata?: () => Promise<boolean>;
  /** Process IDs (and their full descendant process trees) that must never be trimmed or terminated. */
  protectedPids?: readonly number[];
  /**
   * Process IDs (such as `process.ppid`) that must themselves never be trimmed
   * or terminated, without recursively protecting their unrelated sibling
   * children (e.g. if the runner's parent is `systemd` or `explorer.exe`).
   */
  protectedSelfPids?: readonly number[];
  platform?: NodeJS.Platform;
  execImpl?: RamReclaimExecFn;
  getFreeMemBytesImpl?: () => number;
  getTotalMemBytesImpl?: () => number;
  writeFileImpl?: (filePath: string, content: string) => Promise<void>;
  nowImpl?: () => number;
  /** Override for the Windows standby-purge helper install probe (tests). */
  isRamHelperInstalledImpl?: () => Promise<boolean>;
  /** Override for triggering the Windows standby-purge helper task (tests). */
  triggerRamHelperImpl?: (options?: { timeoutMs?: number }) => Promise<{ ok: boolean; error?: string }>;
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
  // Adobe Creative Cloud tray/UI helpers (excludes AdobeUpdateService & node.exe)
  'Creative Cloud',
  'Creative Cloud Helper',
  'Creative Cloud UI Helper',
  'Adobe Desktop Service',
  'CoreSync',
  'AdobeNotificationClient',
  'AdobeIPCBroker',
  // HP Omen tray/background apps (excludes OmenCap)
  'OmenCommandCenterBackground',
  'OmenInstallMonitor',
  // NVIDIA Overlay UI (excludes nvcontainer & NVDisplay.Container)
  'NVIDIA Overlay',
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

/**
 * Process names that must never be trimmed or terminated by Clear RAM,
 * regardless of mode: AgentMesh itself, PolyStrata and its inference workers,
 * and critical Windows/POSIX system processes.
 */
const CRITICAL_PROCESS_NAME_PREFIXES_WIN32 = [
  'agentmesh-runner',
  'polystrata',
  'strata',
  'llama-server',
  'llama',
  'system',
  'idle',
  'registry',
  'memory compression',
  'csrss',
  'lsass',
  'services',
  'smss',
  'wininit',
  'winlogon',
  'dwm',
  'svchost',
  'explorer',
  'conhost',
  'nvcontainer',
  'nvdisplay.container',
  'powershell',
  'pwsh',
] as const;

const CRITICAL_PROCESS_NAMES_POSIX = new Set([
  'systemd',
  'init',
  'sshd',
  'agentmesh-runner',
  'agentmesh-runne',
  'polystrata',
  'strata',
  'llama-server',
  'dockerd',
  'containerd',
]);

const STANDBY_PRIVILEGE_WARNING =
  'Standby list purge was skipped: it requires SeProfileSingleProcessPrivilege (admin/SYSTEM) and no elevated purge helper is installed. Working sets were still trimmed. Run the runner executable once in an elevated PowerShell with --install-ram-helper to enable standby RAM purging.';

function bytesToMb(bytes: number): number {
  if (!Number.isFinite(bytes) || bytes <= 0) return 0;
  return Math.floor(bytes / (1024 * 1024));
}

function normalizePidList(protectedPids: readonly number[]): number[] {
  return Array.from(
    new Set(protectedPids.filter((p) => Number.isInteger(p) && p > 0)),
  );
}

/**
 * Shared PowerShell preamble that:
 * - builds a `ParentProcessId -> [ChildProcessId]` map from Win32_Process,
 * - expands `$protected` to the full descendant tree of every protected PID,
 * - exposes `Test-ProtectedProcess` which also refuses critical/required
 *   process names (AgentMesh, PolyStrata, llama-server, core Windows).
 * Falls back to protecting only the explicit PID list if the CIM query fails.
 */
function buildWin32ProtectionPreamble(
  protectedPids: readonly number[],
  protectedSelfPids: readonly number[] = [],
): string {
  const pidList = normalizePidList(protectedPids).join(',');
  const selfPidList = normalizePidList(protectedSelfPids).join(',');
  const criticalNames = [...CRITICAL_PROCESS_NAME_PREFIXES_WIN32].map((n) => `'${n}'`).join(',');
  return `
$criticalNames = @(${criticalNames})
$protected = @(${pidList})
$protectedSelf = @(${selfPidList})
$childMap = @{}
try {
  $allProcs = @(Get-CimInstance Win32_Process -ErrorAction Stop | Select-Object ProcessId, ParentProcessId, Name)
  foreach ($p in $allProcs) {
    $parent = [int]$p.ParentProcessId
    if ($parent -gt 0) {
      if (-not $childMap.ContainsKey($parent)) { $childMap[$parent] = New-Object System.Collections.Generic.List[int] }
      $childMap[$parent].Add([int]$p.ProcessId) | Out-Null
    }
  }
} catch {
  $allProcs = @()
  $childMap = @{}
}
$protectedSet = New-Object 'System.Collections.Generic.HashSet[int]'
foreach ($seedPid in @($protected)) { [void]$protectedSet.Add([int]$seedPid) }
foreach ($selfPid in @($protectedSelf)) { [void]$protectedSet.Add([int]$selfPid) }
$queue = New-Object System.Collections.Generic.Queue[int]
foreach ($seedPid in @($protected)) { $queue.Enqueue([int]$seedPid) }
while ($queue.Count -gt 0) {
  $cur = $queue.Dequeue()
  if ($childMap.ContainsKey($cur)) {
    foreach ($child in $childMap[$cur]) {
      if ($protectedSet.Add([int]$child)) { $queue.Enqueue([int]$child) }
    }
  }
}
function Test-ProtectedProcess($proc) {
  if ($protectedSet.Contains([int]$proc.Id)) { return $true }
  $rawName = if ($proc.ProcessName) { $proc.ProcessName } else { $proc.Name }
  $name = "$rawName".ToLowerInvariant()
  foreach ($crit in $criticalNames) {
    if ($name.StartsWith($crit)) { return $true }
  }
  return $false
}
`.trim();
}

function buildWin32SafeReclaimScript(
  protectedPids: readonly number[],
  protectedSelfPids: readonly number[] = [],
): string {
  const preamble = buildWin32ProtectionPreamble(protectedPids, protectedSelfPids);
  return `
$ErrorActionPreference = 'SilentlyContinue'
${preamble}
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

$trimmed = 0
foreach ($proc in [System.Diagnostics.Process]::GetProcesses()) {
  try {
    if (Test-ProtectedProcess $proc) { continue }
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

interface Win32MemorySnapshot {
  standbyCacheMb: number | null;
  commitUsedMb: number | null;
  commitLimitMb: number | null;
  topProtectedProcess: ClearMemoryProtectedProcess | null;
}

function buildWin32MemorySnapshotScript(
  protectedPids: readonly number[],
  protectedSelfPids: readonly number[] = [],
  includeTopProtected = true,
): string {
  const perfBlock = `
$standbyMb = $null
$commitUsedMb = $null
$commitLimitMb = $null
try {
  $mem = Get-CimInstance Win32_PerfFormattedData_PerfOS_Memory -ErrorAction Stop | Select-Object -First 1 StandbyCacheCoreBytes, StandbyCacheNormalPriorityBytes, StandbyCacheReserveBytes, CommittedBytes, CommitLimit
  if ($mem) {
    $standbyBytes = [double]($mem.StandbyCacheCoreBytes + $mem.StandbyCacheNormalPriorityBytes + $mem.StandbyCacheReserveBytes)
    $standbyMb = [math]::Floor($standbyBytes / 1MB)
    $commitUsedMb = [math]::Floor([double]$mem.CommittedBytes / 1MB)
    $commitLimitMb = [math]::Floor([double]$mem.CommitLimit / 1MB)
  }
} catch {}
`.trim();

  if (!includeTopProtected) {
    return `
$ErrorActionPreference = 'SilentlyContinue'
${perfBlock}
@{
  standbyCacheMb = $standbyMb
  commitUsedMb = $commitUsedMb
  commitLimitMb = $commitLimitMb
  topProtectedProcess = $null
} | ConvertTo-Json -Compress -Depth 4
`.trim();
  }

  const preamble = buildWin32ProtectionPreamble(protectedPids, protectedSelfPids);
  return `
$ErrorActionPreference = 'SilentlyContinue'
${preamble}
${perfBlock}
$osPseudo = @('idle', 'system', 'registry', 'memory compression', 'secure system')
$inferencePrefixes = @('strata', 'polystrata', 'llama')
$byName = @{}
foreach ($p in @(Get-Process -ErrorAction SilentlyContinue)) {
  if (-not (Test-ProtectedProcess $p)) { continue }
  $rawName = "$($p.ProcessName)".Trim()
  if (-not $rawName) { continue }
  $lower = $rawName.ToLowerInvariant()
  if ($osPseudo -contains $lower) { continue }
  if (-not $byName.ContainsKey($lower)) {
    $byName[$lower] = @{ name = $rawName; ws = [double]0; priv = [double]0; isInf = $false }
    foreach ($pref in $inferencePrefixes) {
      if ($lower.StartsWith($pref)) { $byName[$lower].isInf = $true; break }
    }
  }
  $byName[$lower].ws += [double]$p.WorkingSet64
  $byName[$lower].priv += [double]$p.PrivateMemorySize64
}
$topInf = $null
$topAny = $null
foreach ($entry in $byName.Values) {
  if ($entry.isInf) {
    if ($null -eq $topInf -or $entry.ws -gt $topInf.ws) { $topInf = $entry }
  }
  if ($null -eq $topAny -or $entry.ws -gt $topAny.ws) { $topAny = $entry }
}
$picked = if ($null -ne $topInf) { $topInf } else { $topAny }
$topProtected = $null
if ($null -ne $picked -and $picked.ws -gt 0) {
  $topProtected = @{
    name = $picked.name
    memoryMb = [math]::Floor($picked.ws / 1MB)
    privateMemoryMb = [math]::Floor($picked.priv / 1MB)
  }
}
@{
  standbyCacheMb = $standbyMb
  commitUsedMb = $commitUsedMb
  commitLimitMb = $commitLimitMb
  topProtectedProcess = $topProtected
} | ConvertTo-Json -Compress -Depth 4
`.trim();
}

function parseWin32MemorySnapshot(stdout: string): Win32MemorySnapshot | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed) as {
      standbyCacheMb?: unknown;
      commitUsedMb?: unknown;
      commitLimitMb?: unknown;
      topProtectedProcess?: {
        name?: unknown;
        memoryMb?: unknown;
        privateMemoryMb?: unknown;
      } | null;
    };
    const toNumOrNull = (v: unknown): number | null =>
      typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : null;
    let topProtectedProcess: ClearMemoryProtectedProcess | null = null;
    if (
      parsed.topProtectedProcess &&
      typeof parsed.topProtectedProcess.name === 'string' &&
      parsed.topProtectedProcess.name.trim() &&
      typeof parsed.topProtectedProcess.memoryMb === 'number' &&
      Number.isFinite(parsed.topProtectedProcess.memoryMb) &&
      parsed.topProtectedProcess.memoryMb >= 0
    ) {
      topProtectedProcess = {
        name: parsed.topProtectedProcess.name.trim(),
        memoryMb: Math.floor(parsed.topProtectedProcess.memoryMb),
        privateMemoryMb: toNumOrNull(parsed.topProtectedProcess.privateMemoryMb),
      };
    }
    return {
      standbyCacheMb: toNumOrNull(parsed.standbyCacheMb),
      commitUsedMb: toNumOrNull(parsed.commitUsedMb),
      commitLimitMb: toNumOrNull(parsed.commitLimitMb),
      topProtectedProcess,
    };
  } catch {
    return null;
  }
}

async function queryWin32MemorySnapshot(
  execImpl: RamReclaimExecFn,
  protectedPids: readonly number[],
  protectedSelfPids: readonly number[],
  includeTopProtected: boolean,
): Promise<Win32MemorySnapshot | null> {
  try {
    const res = await execImpl(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        buildWin32MemorySnapshotScript(protectedPids, protectedSelfPids, includeTopProtected),
      ],
      { timeoutMs: 10_000 },
    );
    if (res.exitCode !== 0) return null;
    return parseWin32MemorySnapshot(res.stdout);
  } catch {
    return null;
  }
}

function buildWin32CloseAppsScript(
  protectedPids: readonly number[],
  protectedSelfPids: readonly number[] = [],
): string {
  const preamble = buildWin32ProtectionPreamble(protectedPids, protectedSelfPids);
  const appNames = AGGRESSIVE_APP_NAMES_WIN32.map((n) => `'${n}'`).join(',');
  return `
$ErrorActionPreference = 'SilentlyContinue'
${preamble}
$targets = @(${appNames})
$closed = New-Object System.Collections.Generic.List[string]
foreach ($name in $targets) {
  foreach ($p in @(Get-Process -Name $name -ErrorAction SilentlyContinue)) {
    if (Test-ProtectedProcess $p) { continue }
    try {
      Stop-Process -Id $p.Id -Force -ErrorAction Stop
      if (-not $closed.Contains($name)) { $closed.Add($name) }
    } catch {}
  }
}
@{ closed = @($closed) } | ConvertTo-Json -Compress
`.trim();
}

interface PosixProcessRow {
  pid: number;
  ppid: number;
  comm: string;
}

function parsePsRows(stdout: string): PosixProcessRow[] {
  const rows: PosixProcessRow[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    const pid = Number.parseInt(match[1] ?? '', 10);
    const ppid = Number.parseInt(match[2] ?? '', 10);
    const comm = (match[3] ?? '').trim();
    if (!Number.isFinite(pid) || pid <= 0 || !Number.isFinite(ppid)) continue;
    rows.push({ pid, ppid, comm });
  }
  return rows;
}

/**
 * Expands a set of protected PIDs to their full descendant trees and adds any
 * process whose name matches the critical/required denylist.
 */
export function expandProtectedPids(
  protectedPids: readonly number[],
  rows: readonly PosixProcessRow[],
  protectedSelfPids: readonly number[] = [],
): Set<number> {
  const protectedSet = new Set(normalizePidList(protectedPids));
  const childrenByParent = new Map<number, number[]>();
  for (const row of rows) {
    const list = childrenByParent.get(row.ppid);
    if (list) list.push(row.pid);
    else childrenByParent.set(row.ppid, [row.pid]);
  }
  const queue = [...protectedSet];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const child of childrenByParent.get(cur) ?? []) {
      if (!protectedSet.has(child)) {
        protectedSet.add(child);
        queue.push(child);
      }
    }
  }
  for (const selfPid of normalizePidList(protectedSelfPids)) {
    protectedSet.add(selfPid);
  }
  for (const row of rows) {
    const base = path.posix.basename(row.comm).replace(/\.(exe|bin)$/i, '').toLowerCase();
    if (CRITICAL_PROCESS_NAMES_POSIX.has(base)) protectedSet.add(row.pid);
  }
  return protectedSet;
}

export async function clearRunnerMemory(
  options: ClearRunnerMemoryOptions = {},
): Promise<ClearMemoryResult> {
  const mode: ClearMemoryMode = options.mode ?? 'aggressive';
  // Clear RAM never unloads Strata unless a legacy control plane explicitly
  // requests it; `mode` no longer implies unloading.
  const unloadStrata = options.unloadStrata ?? false;
  const platform = options.platform ?? process.platform;
  const execImpl: RamReclaimExecFn = options.execImpl ?? execInProcessGroup;
  const getFreeMemBytes = options.getFreeMemBytesImpl ?? (() => os.freemem());
  const getTotalMemBytes = options.getTotalMemBytesImpl ?? (() => os.totalmem());
  const writeFile = options.writeFileImpl ?? ((p, content) => fs.writeFile(p, content, 'utf8'));
  const now = options.nowImpl ?? (() => Date.now());
  const isRamHelperInstalled = options.isRamHelperInstalledImpl ?? defaultIsRamHelperInstalled;
  const triggerRamHelper = options.triggerRamHelperImpl ?? defaultTriggerRamHelper;

  const startedAt = now();
  const protectedPids = normalizePidList([process.pid, ...(options.protectedPids ?? [])]);
  const protectedSelfPids = normalizePidList(options.protectedSelfPids ?? []);

  const beforeFreeMb = bytesToMb(getFreeMemBytes());
  const totalMemoryMb = bytesToMb(getTotalMemBytes()) || null;
  const actions: string[] = [];
  const closedProcesses: string[] = [];
  const warnings: string[] = [];
  let strataUnloaded = false;
  let beforeSnap: Win32MemorySnapshot | null = null;
  let afterSnap: Win32MemorySnapshot | null = null;

  try {
    if (platform === 'win32') {
      beforeSnap = await queryWin32MemorySnapshot(execImpl, protectedPids, protectedSelfPids, true);
    }

    // Step 1 (legacy explicit opt-in only): unload Strata. Clear RAM never
    // stops or unloads Strata by default.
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

    // Step 2 (aggressive): close known heavy/idle desktop apps & WSL.
    // Strata, AgentMesh, and critical system processes are always protected.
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
            buildWin32CloseAppsScript(protectedPids, protectedSelfPids),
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
        const psRes = await execImpl('ps', ['-eo', 'pid=,ppid=,comm='], { timeoutMs: 10_000 }).catch(
          () => null,
        );
        if (psRes && psRes.exitCode === 0) {
          const rows = parsePsRows(psRes.stdout);
          const protectedSet = expandProtectedPids(protectedPids, rows, protectedSelfPids);
          const killedNames = new Set<string>();
          for (const row of rows) {
            if (protectedSet.has(row.pid)) continue;
            const comm = path.posix.basename(row.comm).toLowerCase();
            if (!AGGRESSIVE_APP_NAMES_POSIX.has(comm)) continue;
            try {
              process.kill(row.pid, 'SIGTERM');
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
          buildWin32SafeReclaimScript(protectedPids, protectedSelfPids),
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
          // Not privileged: fall back to the optional elevated SYSTEM helper
          // task (if installed) to purge the standby list without UAC prompts.
          let helperPurged = false;
          const helperInstalled = await isRamHelperInstalled().catch(() => false);
          if (helperInstalled) {
            const helperOutcome = await triggerRamHelper({ timeoutMs: 20_000 }).catch(() => ({
              ok: false,
              error: 'helper trigger failed',
            }));
            helperPurged = helperOutcome.ok;
            if (helperPurged) {
              actions.push('Purged Windows Standby Page List via elevated helper task');
            } else {
              warnings.push(
                `Elevated RAM purge helper ran but did not purge the standby list${helperOutcome.error ? ` (${helperOutcome.error})` : ''}. Working sets were still trimmed.`,
              );
            }
          } else {
            warnings.push(STANDBY_PRIVILEGE_WARNING);
          }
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

    if (platform === 'win32') {
      afterSnap = await queryWin32MemorySnapshot(execImpl, protectedPids, protectedSelfPids, false);
    }

    const afterFreeMb = bytesToMb(getFreeMemBytes());
    const freedMb = afterFreeMb - beforeFreeMb;
    const standbyCacheBeforeMb = beforeSnap?.standbyCacheMb ?? null;
    const standbyCacheAfterMb = afterSnap?.standbyCacheMb ?? null;
    const standbyPurgedMb =
      standbyCacheBeforeMb !== null && standbyCacheAfterMb !== null
        ? standbyCacheBeforeMb - standbyCacheAfterMb
        : null;
    const commitUsedBeforeMb = beforeSnap?.commitUsedMb ?? null;
    const commitUsedAfterMb = afterSnap?.commitUsedMb ?? null;
    const commitLimitMb = afterSnap?.commitLimitMb ?? beforeSnap?.commitLimitMb ?? null;
    const commitFreedMb =
      commitUsedBeforeMb !== null && commitUsedAfterMb !== null
        ? commitUsedBeforeMb - commitUsedAfterMb
        : null;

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
      standbyCacheBeforeMb,
      standbyCacheAfterMb,
      standbyPurgedMb,
      commitUsedBeforeMb,
      commitUsedAfterMb,
      commitLimitMb,
      commitFreedMb,
      topProtectedProcess: beforeSnap?.topProtectedProcess ?? null,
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

async function defaultIsRamHelperInstalled(): Promise<boolean> {
  const status = await isRamHelperInstalled();
  return status.installed;
}

async function defaultTriggerRamHelper(options?: { timeoutMs?: number }) {
  return triggerRamHelper({ timeoutMs: options?.timeoutMs });
}