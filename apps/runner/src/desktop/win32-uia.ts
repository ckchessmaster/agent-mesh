import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  DesktopBounds,
  DesktopClickElementResult,
  DesktopController,
  DesktopLaunchAppResult,
  DesktopMouseButton,
  DesktopScreenshotResult,
  DesktopScrollResult,
  DesktopTypeTextResult,
  DesktopUiTreeResult,
  DesktopWindowInfo,
} from './controller.js';
import { DesktopError, type DesktopErrorCode } from './errors.js';

export interface Win32WorkerRequest {
  id: string;
  op: string;
  params: Record<string, unknown>;
}

export interface Win32WorkerResponse {
  id: string;
  ok: boolean;
  result?: unknown;
  error?: string;
  errorCode?: string;
  hint?: string;
}

export interface Win32WorkerTransport {
  send(req: Win32WorkerRequest): void;
  onResponse(handler: (res: Win32WorkerResponse) => void): () => void;
  onExit(handler: (code: number | null, signal: NodeJS.Signals | null, stderr: string) => void): () => void;
  dispose(): Promise<void>;
}

export interface Win32UiaDesktopControllerOptions {
  transportFactory?: () => Win32WorkerTransport;
  requestTimeoutMs?: number;
  powershellBinary?: string;
}

/**
 * Persistent PowerShell STA worker script that exposes Windows UI Automation
 * (`System.Windows.Automation`), Win32 `SendInput` mouse/keyboard synthesis,
 * and `System.Drawing` screen capture over line-delimited JSON stdin/stdout.
 */
export const WIN32_UIA_WORKER_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms

Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class AgentMeshWin32 {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

  [StructLayout(LayoutKind.Sequential)]
  public struct RECT {
    public int Left;
    public int Top;
    public int Right;
    public int Bottom;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct INPUT {
    public uint type;
    public INPUTUNION U;
  }

  [StructLayout(LayoutKind.Explicit)]
  public struct INPUTUNION {
    [FieldOffset(0)] public MOUSEINPUT mi;
    [FieldOffset(0)] public KEYBDINPUT ki;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct MOUSEINPUT {
    public int dx;
    public int dy;
    public int mouseData;
    public uint dwFlags;
    public uint time;
    public IntPtr dwExtraInfo;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct KEYBDINPUT {
    public ushort wVk;
    public ushort wScan;
    public uint dwFlags;
    public uint time;
    public IntPtr dwExtraInfo;
  }

  public const uint INPUT_MOUSE = 0;
  public const uint INPUT_KEYBOARD = 1;
  public const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
  public const uint MOUSEEVENTF_LEFTUP = 0x0004;
  public const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
  public const uint MOUSEEVENTF_RIGHTUP = 0x0010;
  public const uint MOUSEEVENTF_WHEEL = 0x0800;
  public const uint MOUSEEVENTF_HWHEEL = 0x01000;
  public const uint KEYEVENTF_KEYUP = 0x0002;
  public const uint KEYEVENTF_UNICODE = 0x0004;
  public const int SW_RESTORE = 9;
  public const uint DESKTOP_SWITCHDESKTOP = 0x0100;
  public const int UOI_NAME = 2;

  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextLength(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
  [DllImport("user32.dll", SetLastError = true)] public static extern IntPtr OpenInputDesktop(uint dwFlags, bool fInherit, uint dwDesiredAccess);
  [DllImport("user32.dll", SetLastError = true)] public static extern bool CloseDesktop(IntPtr hDesktop);
  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern bool GetUserObjectInformationW(IntPtr hObj, int nIndex, IntPtr pvInfo, uint nLength, out uint lpnLengthNeeded);

  public static string GetInputDesktopName() {
    IntPtr hDesk = OpenInputDesktop(0, false, DESKTOP_SWITCHDESKTOP);
    if (hDesk == IntPtr.Zero) return null;
    try {
      uint needed = 0;
      GetUserObjectInformationW(hDesk, UOI_NAME, IntPtr.Zero, 0, out needed);
      if (needed == 0) return "";
      IntPtr buf = Marshal.AllocHGlobal((int)needed);
      try {
        uint outLen = 0;
        if (!GetUserObjectInformationW(hDesk, UOI_NAME, buf, needed, out outLen)) return "";
        return Marshal.PtrToStringUni(buf) ?? "";
      } finally {
        Marshal.FreeHGlobal(buf);
      }
    } finally {
      CloseDesktop(hDesk);
    }
  }

  public static bool IsDesktopLocked() {
    string deskName = GetInputDesktopName();
    if (deskName == null || !string.Equals(deskName, "Default", StringComparison.OrdinalIgnoreCase)) {
      return true;
    }
    return false;
  }

  public static List<IntPtr> ListTopLevelWindows() {
    var handles = new List<IntPtr>();
    EnumWindows((hWnd, lParam) => {
      if (IsWindowVisible(hWnd)) {
        handles.Add(hWnd);
      }
      return true;
    }, IntPtr.Zero);
    return handles;
  }

  public static string ReadWindowTitle(IntPtr hWnd) {
    int len = GetWindowTextLength(hWnd);
    if (len <= 0) return "";
    var sb = new StringBuilder(len + 1);
    GetWindowText(hWnd, sb, sb.Capacity);
    return sb.ToString();
  }

  public static void ClickAt(int x, int y, string button) {
    SetCursorPos(x, y);
    var inputs = new List<INPUT>();
    uint down = button == "right" ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_LEFTDOWN;
    uint up = button == "right" ? MOUSEEVENTF_RIGHTUP : MOUSEEVENTF_LEFTUP;
    int count = button == "double" ? 2 : 1;
    for (int i = 0; i < count; i++) {
      inputs.Add(new INPUT { type = INPUT_MOUSE, U = new INPUTUNION { mi = new MOUSEINPUT { dwFlags = down } } });
      inputs.Add(new INPUT { type = INPUT_MOUSE, U = new INPUTUNION { mi = new MOUSEINPUT { dwFlags = up } } });
    }
    SendInput((uint)inputs.Count, inputs.ToArray(), Marshal.SizeOf(typeof(INPUT)));
  }

  public static void MouseWheel(int deltaY, int deltaX) {
    var inputs = new List<INPUT>();
    if (deltaY != 0) {
      inputs.Add(new INPUT { type = INPUT_MOUSE, U = new INPUTUNION { mi = new MOUSEINPUT { dwFlags = MOUSEEVENTF_WHEEL, mouseData = deltaY } } });
    }
    if (deltaX != 0) {
      inputs.Add(new INPUT { type = INPUT_MOUSE, U = new INPUTUNION { mi = new MOUSEINPUT { dwFlags = MOUSEEVENTF_HWHEEL, mouseData = deltaX } } });
    }
    if (inputs.Count > 0) {
      SendInput((uint)inputs.Count, inputs.ToArray(), Marshal.SizeOf(typeof(INPUT)));
    }
  }

  public static void SendUnicodeText(string text) {
    var inputs = new List<INPUT>();
    foreach (char ch in text) {
      inputs.Add(new INPUT { type = INPUT_KEYBOARD, U = new INPUTUNION { ki = new KEYBDINPUT { wScan = (ushort)ch, dwFlags = KEYEVENTF_UNICODE } } });
      inputs.Add(new INPUT { type = INPUT_KEYBOARD, U = new INPUTUNION { ki = new KEYBDINPUT { wScan = (ushort)ch, dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP } } });
    }
    if (inputs.Count > 0) {
      SendInput((uint)inputs.Count, inputs.ToArray(), Marshal.SizeOf(typeof(INPUT)));
    }
  }

  public static void SendKeyChord(ushort[] vks) {
    var inputs = new List<INPUT>();
    foreach (ushort vk in vks) {
      inputs.Add(new INPUT { type = INPUT_KEYBOARD, U = new INPUTUNION { ki = new KEYBDINPUT { wVk = vk } } });
    }
    for (int i = vks.Length - 1; i >= 0; i--) {
      inputs.Add(new INPUT { type = INPUT_KEYBOARD, U = new INPUTUNION { ki = new KEYBDINPUT { wVk = vks[i], dwFlags = KEYEVENTF_KEYUP } } });
    }
    if (inputs.Count > 0) {
      SendInput((uint)inputs.Count, inputs.ToArray(), Marshal.SizeOf(typeof(INPUT)));
    }
  }
}
"@

$script:RefMap = @{}

function New-DesktopException([string]$code, [string]$message, [string]$hint = '') {
  throw [System.Exception]::new("$code|$message|$hint")
}

function Test-DesktopLocked {
  if ([AgentMeshWin32]::IsDesktopLocked()) {
    return $true
  }
  try {
    $sessionId = [System.Diagnostics.Process]::GetCurrentProcess().SessionId
    $logonUi = Get-Process -Name 'LogonUI' -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -eq $sessionId }
    if ($null -ne $logonUi) {
      return $true
    }
  } catch {}
  return $false
}

function Assert-DesktopUnlocked {
  if (Test-DesktopLocked) {
    New-DesktopException 'DESKTOP_SESSION_LOCKED' 'The Windows desktop session is currently locked.' 'The Windows desktop session is currently locked (LogonUI/Winlogon active). Unlock Windows to take screenshots, focus windows, or send mouse/keyboard input.'
  }
}

function Format-Win32Arg([string]$arg) {
  if ([string]::IsNullOrEmpty($arg)) { return '""' }
  if ($arg -notmatch '[\s"]') { return $arg }
  $escaped = $arg -replace '(\\*)"', '$1$1\"'
  $escaped = $escaped -replace '(\\+)$', '$1$1'
  return '"' + $escaped + '"'
}

function Convert-Rect($rect) {
  if ($null -eq $rect -or [double]::IsInfinity($rect.Width) -or [double]::IsInfinity($rect.Height)) {
    return $null
  }
  return @{
    x = [int][Math]::Round($rect.X)
    y = [int][Math]::Round($rect.Y)
    width = [int][Math]::Round($rect.Width)
    height = [int][Math]::Round($rect.Height)
  }
}

function Get-WindowMetadata([IntPtr]$hWnd, [IntPtr]$fg) {
  $title = [AgentMeshWin32]::ReadWindowTitle($hWnd)
  $pidOut = [uint32]0
  [void][AgentMeshWin32]::GetWindowThreadProcessId($hWnd, [ref]$pidOut)
  $procName = ''
  try {
    $procName = (Get-Process -Id ([int]$pidOut) -ErrorAction Stop).ProcessName
  } catch {}
  $rect = New-Object AgentMeshWin32+RECT
  [void][AgentMeshWin32]::GetWindowRect($hWnd, [ref]$rect)
  return @{
    handle = ('0x{0:X}' -f $hWnd.ToInt64())
    title = $title
    processName = $procName
    pid = [int]$pidOut
    bounds = @{
      x = $rect.Left
      y = $rect.Top
      width = [Math]::Max(0, $rect.Right - $rect.Left)
      height = [Math]::Max(0, $rect.Bottom - $rect.Top)
    }
    isForeground = ($hWnd -eq $fg)
    isMinimized = [AgentMeshWin32]::IsIconic($hWnd)
  }
}

function Resolve-TargetWindow($params) {
  $fg = [AgentMeshWin32]::GetForegroundWindow()
  $handleStr = if ($params.handle) { [string]$params.handle } else { '' }
  $titleFilter = if ($params.title) { [string]$params.title } else { '' }

  if ($handleStr) {
    $parsed = [Int64]::Parse(($handleStr -replace '^0x', ''), [System.Globalization.NumberStyles]::HexNumber)
    $hWnd = [IntPtr]::new($parsed)
    return $hWnd
  }
  if ($titleFilter) {
    foreach ($hWnd in [AgentMeshWin32]::ListTopLevelWindows()) {
      $t = [AgentMeshWin32]::ReadWindowTitle($hWnd)
      if ($t -and $t.IndexOf($titleFilter, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
        return $hWnd
      }
    }
    New-DesktopException 'DESKTOP_WINDOW_NOT_FOUND' "No visible window matching title '$titleFilter'." 'Call list_windows to inspect available window handles and titles.'
  }
  if ($fg -eq [IntPtr]::Zero) {
    New-DesktopException 'DESKTOP_WINDOW_NOT_FOUND' 'No foreground window is active.' 'Pass a window handle or title.'
  }
  return $fg
}

function Get-ElementPatterns($el) {
  $patterns = @()
  $checks = @(
    @('Invoke', [System.Windows.Automation.InvokePattern]::Pattern),
    @('Toggle', [System.Windows.Automation.TogglePattern]::Pattern),
    @('SelectionItem', [System.Windows.Automation.SelectionItemPattern]::Pattern),
    @('ExpandCollapse', [System.Windows.Automation.ExpandCollapsePattern]::Pattern),
    @('Value', [System.Windows.Automation.ValuePattern]::Pattern),
    @('Scroll', [System.Windows.Automation.ScrollPattern]::Pattern)
  )
  foreach ($pair in $checks) {
    $pat = $null
    if ($el.TryGetCurrentPattern($pair[1], [ref]$pat)) {
      $patterns += $pair[0]
    }
  }
  return $patterns
}

function Resolve-TargetElement($params) {
  if ($params.ref -and $script:RefMap.ContainsKey([string]$params.ref)) {
    return $script:RefMap[[string]$params.ref]
  }
  $hWnd = Resolve-TargetWindow $params
  $root = [System.Windows.Automation.AutomationElement]::FromHandle($hWnd)
  if ($null -eq $root) {
    New-DesktopException 'DESKTOP_ELEMENT_NOT_FOUND' 'Could not obtain UIA root element for window.'
  }
  $conds = New-Object System.Collections.Generic.List[System.Windows.Automation.Condition]
  if ($params.automationId) {
    $conds.Add((New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::AutomationIdProperty, [string]$params.automationId)))
  }
  if ($params.name) {
    $conds.Add((New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty, [string]$params.name)))
  }
  if ($conds.Count -eq 0) {
    New-DesktopException 'DESKTOP_ELEMENT_NOT_FOUND' 'Provide ref (from get_ui_tree), automationId, or name.'
  }
  $finalCond = if ($conds.Count -eq 1) { $conds[0] } else { New-Object System.Windows.Automation.AndCondition($conds.ToArray()) }
  $found = $root.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $finalCond)
  if ($null -eq $found) {
    New-DesktopException 'DESKTOP_ELEMENT_NOT_FOUND' 'Target UI element was not found in window.' 'Call get_ui_tree to refresh element refs, or fall back to click_at with a fallbackReason.'
  }
  return $found
}

function Resolve-VirtualKey([string]$token) {
  switch ($token.Trim().ToLowerInvariant()) {
    'ctrl' { return [uint16]0x11 }
    'control' { return [uint16]0x11 }
    'alt' { return [uint16]0x12 }
    'shift' { return [uint16]0x10 }
    'win' { return [uint16]0x5B }
    'meta' { return [uint16]0x5B }
    'enter' { return [uint16]0x0D }
    'return' { return [uint16]0x0D }
    'tab' { return [uint16]0x09 }
    'esc' { return [uint16]0x1B }
    'escape' { return [uint16]0x1B }
    'space' { return [uint16]0x20 }
    'backspace' { return [uint16]0x08 }
    'delete' { return [uint16]0x2E }
    'up' { return [uint16]0x26 }
    'down' { return [uint16]0x28 }
    'left' { return [uint16]0x25 }
    'right' { return [uint16]0x27 }
    'home' { return [uint16]0x24 }
    'end' { return [uint16]0x23 }
    'pageup' { return [uint16]0x21 }
    'pagedown' { return [uint16]0x22 }
    default {
      if ($token -match '^f([1-9]|1[0-2])$') {
        return [uint16](0x6F + [int]$matches[1])
      }
      if ($token.Length -eq 1) {
        $ch = [char]::ToUpperInvariant($token[0])
        return [uint16][int]$ch
      }
      New-DesktopException 'DESKTOP_ACTION_FAILED' "Unknown key token '$token'."
    }
  }
}

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if ([string]::IsNullOrWhiteSpace($line)) { continue }

  $reqId = ''
  try {
    $req = $line | ConvertFrom-Json
    $reqId = [string]$req.id
    $op = [string]$req.op
    $p = $req.params
    $res = $null

    switch ($op) {
      'list_windows' {
        $fg = [AgentMeshWin32]::GetForegroundWindow()
        $filter = if ($p.filter) { [string]$p.filter } else { '' }
        $list = @()
        foreach ($hWnd in [AgentMeshWin32]::ListTopLevelWindows()) {
          $meta = Get-WindowMetadata $hWnd $fg
          if (-not $meta.title) { continue }
          if ($filter -and $meta.title.IndexOf($filter, [System.StringComparison]::OrdinalIgnoreCase) -lt 0 -and $meta.processName.IndexOf($filter, [System.StringComparison]::OrdinalIgnoreCase) -lt 0) {
            continue
          }
          $list += $meta
        }
        $res = $list
      }
      'desktop_status' {
        $res = @{ desktopLocked = [bool](Test-DesktopLocked) }
      }
      'launch_app' {
        $exe = if ($null -ne $p.executable) { [string]$p.executable } else { '' }
        if ([string]::IsNullOrWhiteSpace($exe) -or $exe.IndexOf([char]13) -ge 0 -or $exe.IndexOf([char]10) -ge 0) {
          New-DesktopException 'DESKTOP_ACTION_FAILED' 'executable must be a non-empty single-line path or command.'
        }
        $psi = New-Object System.Diagnostics.ProcessStartInfo
        $psi.FileName = $exe.Trim()
        if ($p.workingDirectory) {
          $wd = [string]$p.workingDirectory
          if ($wd.Trim()) { $psi.WorkingDirectory = $wd.Trim() }
        }
        $argList = @()
        if ($null -ne $p.args) {
          foreach ($a in $p.args) {
            $argList += [string]$a
          }
        }
        if ($argList.Count -gt 0) {
          $psi.Arguments = (($argList | ForEach-Object { Format-Win32Arg $_ }) -join ' ')
          $psi.UseShellExecute = $false
        } else {
          $psi.UseShellExecute = $true
        }
        $proc = [System.Diagnostics.Process]::Start($psi)
        $launchedPid = if ($null -ne $proc) { [int]$proc.Id } else { $null }
        $baseProcName = [System.IO.Path]::GetFileNameWithoutExtension($psi.FileName)
        $waitMs = if ($null -ne $p.waitForWindowMs) { [Math]::Min(15000, [Math]::Max(0, [int]$p.waitForWindowMs)) } else { 3000 }
        $foundWindow = $null
        if ($waitMs -gt 0) {
          $deadline = [DateTime]::UtcNow.AddMilliseconds($waitMs)
          while ([DateTime]::UtcNow -lt $deadline) {
            $fg = [AgentMeshWin32]::GetForegroundWindow()
            foreach ($hWnd in [AgentMeshWin32]::ListTopLevelWindows()) {
              $meta = Get-WindowMetadata $hWnd $fg
              if (-not $meta.title) { continue }
              if (($null -ne $launchedPid -and $meta.pid -eq $launchedPid) -or ($baseProcName -and [string]::Equals($meta.processName, $baseProcName, [System.StringComparison]::OrdinalIgnoreCase))) {
                $foundWindow = $meta
                break
              }
            }
            if ($null -ne $foundWindow) { break }
            Start-Sleep -Milliseconds 150
          }
        }
        $res = @{
          pid = $launchedPid
          executable = $psi.FileName
          window = $foundWindow
          desktopLocked = [bool](Test-DesktopLocked)
        }
      }
      'focus_window' {
        Assert-DesktopUnlocked
        $hWnd = Resolve-TargetWindow $p
        if ([AgentMeshWin32]::IsIconic($hWnd)) {
          [void][AgentMeshWin32]::ShowWindow($hWnd, [AgentMeshWin32]::SW_RESTORE)
        }
        [void][AgentMeshWin32]::SetForegroundWindow($hWnd)
        Start-Sleep -Milliseconds 60
        $res = Get-WindowMetadata $hWnd ([AgentMeshWin32]::GetForegroundWindow())
      }
      'get_ui_tree' {
        $hWnd = Resolve-TargetWindow $p
        $fg = [AgentMeshWin32]::GetForegroundWindow()
        $winMeta = Get-WindowMetadata $hWnd $fg
        $rootEl = [System.Windows.Automation.AutomationElement]::FromHandle($hWnd)
        if ($null -eq $rootEl) {
          New-DesktopException 'DESKTOP_WINDOW_NOT_FOUND' 'Unable to attach UI Automation to target window.'
        }
        $maxDepth = if ($p.maxDepth) { [int]$p.maxDepth } else { 5 }
        $maxNodes = if ($p.maxNodes) { [int]$p.maxNodes } else { 250 }
        $script:RefMap = @{}
        $state = @{ count = 0; truncated = $false; seq = 0 }
        $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker

        function Walk-Node($el, [int]$depth) {
          if ($state.count -ge $maxNodes) {
            $state.truncated = $true
            return $null
          }
          $state.seq++
          $state.count++
          $refId = "e$($state.seq)"
          $script:RefMap[$refId] = $el
          $cur = $el.Current
          $val = $null
          $valPat = $null
          if ($el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$valPat)) {
            try { $val = $valPat.Current.Value } catch {}
          }
          $children = @()
          if ($depth -lt $maxDepth) {
            $child = $walker.GetFirstChild($el)
            while ($null -ne $child) {
              if ($state.count -ge $maxNodes) {
                $state.truncated = $true
                break
              }
              $mapped = Walk-Node $child ($depth + 1)
              if ($null -ne $mapped) { $children += $mapped }
              $child = $walker.GetNextSibling($child)
            }
          }
          return @{
            ref = $refId
            name = [string]$cur.Name
            automationId = [string]$cur.AutomationId
            controlType = ([string]$cur.ControlType.ProgrammaticName -replace '^ControlType\.', '')
            className = [string]$cur.ClassName
            value = $val
            isEnabled = [bool]$cur.IsEnabled
            isOffscreen = [bool]$cur.IsOffscreen
            bounds = (Convert-Rect $cur.BoundingRectangle)
            patterns = (Get-ElementPatterns $el)
            children = $children
          }
        }

        $tree = Walk-Node $rootEl 0
        $res = @{
          window = $winMeta
          tree = $tree
          nodeCount = $state.count
          truncated = $state.truncated
        }
      }
      'click_element' {
        Assert-DesktopUnlocked
        $el = Resolve-TargetElement $p
        $btn = if ($p.button) { [string]$p.button } else { 'left' }
        $bounds = Convert-Rect $el.Current.BoundingRectangle
        $label = if ($el.Current.Name) { [string]$el.Current.Name } elseif ($el.Current.AutomationId) { [string]$el.Current.AutomationId } else { 'element' }

        $invPat = $null
        $togPat = $null
        $selPat = $null
        if ($btn -eq 'left' -and $el.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$invPat)) {
          $invPat.Invoke()
          $res = @{ clicked = $label; method = 'uia_pattern'; bounds = $bounds }
        } elseif ($btn -eq 'left' -and $el.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$togPat)) {
          $togPat.Toggle()
          $res = @{ clicked = $label; method = 'uia_pattern'; bounds = $bounds }
        } elseif ($btn -eq 'left' -and $el.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$selPat)) {
          $selPat.Select()
          $res = @{ clicked = $label; method = 'uia_pattern'; bounds = $bounds }
        } elseif ($null -ne $bounds -and $bounds.width -gt 0 -and $bounds.height -gt 0) {
          $cx = [int]($bounds.x + ($bounds.width / 2))
          $cy = [int]($bounds.y + ($bounds.height / 2))
          [AgentMeshWin32]::ClickAt($cx, $cy, $btn)
          $res = @{ clicked = $label; method = 'coordinate_center'; bounds = $bounds }
        } else {
          New-DesktopException 'DESKTOP_ACTION_FAILED' "Element '$label' has no UIA invoke pattern and no clickable bounding rectangle."
        }
      }
      'type_text' {
        Assert-DesktopUnlocked
        $text = [string]$p.text
        $clearFirst = [bool]$p.clearFirst
        $submit = [bool]$p.submit
        $usedValuePattern = $false
        if ($p.ref -or $p.automationId -or $p.name) {
          $el = Resolve-TargetElement $p
          $valPat = $null
          if ($el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$valPat) -and -not $valPat.Current.IsReadOnly) {
            $valPat.SetValue($text)
            $usedValuePattern = $true
          } else {
            try { $el.SetFocus() } catch {}
          }
        } elseif ($p.handle -or $p.title) {
          $hWnd = Resolve-TargetWindow $p
          [void][AgentMeshWin32]::SetForegroundWindow($hWnd)
          Start-Sleep -Milliseconds 40
        }

        if (-not $usedValuePattern) {
          if ($clearFirst) {
            [AgentMeshWin32]::SendKeyChord(@([uint16]0x11, [uint16]0x41))
            Start-Sleep -Milliseconds 20
            [AgentMeshWin32]::SendKeyChord(@([uint16]0x08))
            Start-Sleep -Milliseconds 20
          }
          if ($text.Length -gt 0) {
            [AgentMeshWin32]::SendUnicodeText($text)
          }
        }
        if ($submit) {
          Start-Sleep -Milliseconds 20
          [AgentMeshWin32]::SendKeyChord(@([uint16]0x0D))
        }
        $res = @{
          typedLength = $text.Length
          method = if ($usedValuePattern) { 'uia_value' } else { 'send_input' }
        }
      }
      'key_press' {
        Assert-DesktopUnlocked
        if ($p.handle -or $p.title) {
          $hWnd = Resolve-TargetWindow $p
          [void][AgentMeshWin32]::SetForegroundWindow($hWnd)
          Start-Sleep -Milliseconds 40
        }
        $tokens = ([string]$p.keys) -split '\+'
        $vks = @()
        foreach ($tok in $tokens) {
          if (-not [string]::IsNullOrWhiteSpace($tok)) {
            $vks += Resolve-VirtualKey $tok
          }
        }
        if ($vks.Length -eq 0) {
          New-DesktopException 'DESKTOP_ACTION_FAILED' 'keys string must not be empty.'
        }
        [AgentMeshWin32]::SendKeyChord([uint16[]]$vks)
        $res = @{ keys = [string]$p.keys }
      }
      'scroll' {
        Assert-DesktopUnlocked
        $dy = if ($null -ne $p.deltaY) { [int]$p.deltaY } else { 0 }
        $dx = if ($null -ne $p.deltaX) { [int]$p.deltaX } else { 0 }
        if ($p.ref) {
          $el = Resolve-TargetElement $p
          $scrPat = $null
          if ($el.TryGetCurrentPattern([System.Windows.Automation.ScrollPattern]::Pattern, [ref]$scrPat)) {
            $vAmount = if ($dy -lt 0) { [System.Windows.Automation.ScrollAmount]::SmallIncrement } elseif ($dy -gt 0) { [System.Windows.Automation.ScrollAmount]::SmallDecrement } else { [System.Windows.Automation.ScrollAmount]::NoAmount }
            $hAmount = if ($dx -gt 0) { [System.Windows.Automation.ScrollAmount]::SmallIncrement } elseif ($dx -lt 0) { [System.Windows.Automation.ScrollAmount]::SmallDecrement } else { [System.Windows.Automation.ScrollAmount]::NoAmount }
            $scrPat.Scroll($hAmount, $vAmount)
            $res = @{ scrolled = $true; method = 'uia_scroll' }
            break
          }
        }
        if ($null -ne $p.x -and $null -ne $p.y) {
          [void][AgentMeshWin32]::SetCursorPos([int]$p.x, [int]$p.y)
        }
        [AgentMeshWin32]::MouseWheel($dy * 120, $dx * 120)
        $res = @{ scrolled = $true; method = 'mouse_wheel' }
      }
      'click_at' {
        Assert-DesktopUnlocked
        $btn = if ($p.button) { [string]$p.button } else { 'left' }
        [AgentMeshWin32]::ClickAt([int]$p.x, [int]$p.y, $btn)
        $res = @{ x = [int]$p.x; y = [int]$p.y; button = $btn }
      }
      'screenshot' {
        Assert-DesktopUnlocked
        $capX = 0; $capY = 0; $capW = 0; $capH = 0
        if ($p.region) {
          $capX = [int]$p.region.x; $capY = [int]$p.region.y
          $capW = [int]$p.region.width; $capH = [int]$p.region.height
        } elseif ($p.handle -or $p.title) {
          $hWnd = Resolve-TargetWindow $p
          $rect = New-Object AgentMeshWin32+RECT
          [void][AgentMeshWin32]::GetWindowRect($hWnd, [ref]$rect)
          $capX = $rect.Left; $capY = $rect.Top
          $capW = [Math]::Max(1, $rect.Right - $rect.Left)
          $capH = [Math]::Max(1, $rect.Bottom - $rect.Top)
        } else {
          $vs = [System.Windows.Forms.SystemInformation]::VirtualScreen
          $capX = $vs.X; $capY = $vs.Y; $capW = $vs.Width; $capH = $vs.Height
        }
        if ($capW -le 0 -or $capH -le 0) {
          New-DesktopException 'DESKTOP_CAPTURE_FAILED' 'Capture region has non-positive dimensions.'
        }
        $bmp = New-Object System.Drawing.Bitmap($capW, $capH)
        $gfx = [System.Drawing.Graphics]::FromImage($bmp)
        $ms = New-Object System.IO.MemoryStream
        try {
          $gfx.CopyFromScreen($capX, $capY, 0, 0, (New-Object System.Drawing.Size($capW, $capH)))
          $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
          $b64 = [Convert]::ToBase64String($ms.ToArray())
          $res = @{
            base64Png = $b64
            width = $capW
            height = $capH
            mimeType = 'image/png'
          }
        } catch {
          if (Test-DesktopLocked) {
            New-DesktopException 'DESKTOP_SESSION_LOCKED' 'The Windows desktop session is currently locked.' 'The Windows desktop session is currently locked (LogonUI/Winlogon active). Unlock Windows to take screenshots, focus windows, or send mouse/keyboard input.'
          }
          throw
        } finally {
          $ms.Dispose()
          $gfx.Dispose()
          $bmp.Dispose()
        }
      }
      default {
        New-DesktopException 'DESKTOP_ACTION_FAILED' "Unsupported desktop worker operation '$op'."
      }
    }

    $out = @{ id = $reqId; ok = $true; result = $res } | ConvertTo-Json -Depth 16 -Compress
    [Console]::Out.WriteLine($out)
    [Console]::Out.Flush()
  } catch {
    $msg = $_.Exception.Message
    $code = 'DESKTOP_ACTION_FAILED'
    $hint = ''
    if ($msg -match '^(DESKTOP_[A-Z_]+)\|([^|]*)\|(.*)$') {
      $code = $matches[1]
      $msg = $matches[2]
      $hint = $matches[3]
    }
    $errOut = @{ id = $reqId; ok = $false; errorCode = $code; error = $msg; hint = $hint } | ConvertTo-Json -Compress
    [Console]::Out.WriteLine($errOut)
    [Console]::Out.Flush()
  }
}
`;

function createPowerShellWorkerTransport(powershellBinary = 'powershell.exe'): Win32WorkerTransport {
  const scriptPath = path.join(os.tmpdir(), `agentmesh-uia-worker-${randomUUID()}.ps1`);
  fs.writeFileSync(scriptPath, WIN32_UIA_WORKER_SCRIPT, 'utf8');

  const cleanupScriptFile = () => {
    try {
      fs.rmSync(scriptPath, { force: true });
    } catch {
      // ignore temp file cleanup errors
    }
  };

  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawn(
      powershellBinary,
      ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File', scriptPath],
      { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
    );
  } catch (err) {
    cleanupScriptFile();
    throw err;
  }

  const responseListeners = new Set<(res: Win32WorkerResponse) => void>();
  const exitListeners = new Set<
    (code: number | null, signal: NodeJS.Signals | null, stderr: string) => void
  >();
  let stdoutBuffer = '';
  let stderrTail = '';

  child.stdout.on('data', (chunk: Buffer) => {
    stdoutBuffer += chunk.toString('utf8');
    const lines = stdoutBuffer.split(/\r?\n/);
    stdoutBuffer = lines.pop() ?? '';
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as Win32WorkerResponse;
        for (const listener of responseListeners) {
          listener(parsed);
        }
      } catch {
        // Ignore non-JSON preamble
      }
    }
  });

  child.stderr.on('data', (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString('utf8')).slice(-4096);
  });

  child.once('close', (code, signal) => {
    cleanupScriptFile();
    for (const listener of exitListeners) {
      listener(code, signal, stderrTail);
    }
  });

  child.once('error', (err) => {
    cleanupScriptFile();
    stderrTail = (stderrTail + '\n' + err.message).slice(-4096);
    for (const listener of exitListeners) {
      listener(1, null, stderrTail);
    }
  });

  return {
    send(req: Win32WorkerRequest) {
      child.stdin.write(`${JSON.stringify(req)}\n`);
    },
    onResponse(handler) {
      responseListeners.add(handler);
      return () => responseListeners.delete(handler);
    },
    onExit(handler) {
      exitListeners.add(handler);
      return () => exitListeners.delete(handler);
    },
    async dispose() {
      try {
        child.stdin.end();
      } catch {
        // ignore
      }
      if (!child.killed) {
        child.kill();
      }
      cleanupScriptFile();
    },
  };
}

const KNOWN_ERROR_CODES = new Set<DesktopErrorCode>([
  'DESKTOP_UNSUPPORTED_PLATFORM',
  'DESKTOP_WINDOW_NOT_FOUND',
  'DESKTOP_ELEMENT_NOT_FOUND',
  'DESKTOP_ACTION_FAILED',
  'DESKTOP_VISION_FALLBACK_DISABLED',
  'DESKTOP_WORKER_TIMEOUT',
  'DESKTOP_CAPTURE_FAILED',
  'DESKTOP_SESSION_LOCKED',
]);

function toDesktopErrorCode(raw: string | undefined): DesktopErrorCode {
  if (raw && KNOWN_ERROR_CODES.has(raw as DesktopErrorCode)) {
    return raw as DesktopErrorCode;
  }
  return 'DESKTOP_ACTION_FAILED';
}

/**
 * Windows native UI Automation + SendInput desktop controller backed by a
 * persistent STA PowerShell worker process.
 */
export class Win32UiaDesktopController implements DesktopController {
  readonly platform = 'win32';
  private readonly transportFactory: () => Win32WorkerTransport;
  private readonly requestTimeoutMs: number;
  private transport: Win32WorkerTransport | null = null;
  private readonly pending = new Map<
    string,
    {
      resolve: (value: unknown) => void;
      reject: (err: Error) => void;
      timer: NodeJS.Timeout;
    }
  >();
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: Win32UiaDesktopControllerOptions = {}) {
    const psBin = options.powershellBinary ?? 'powershell.exe';
    this.transportFactory =
      options.transportFactory ?? (() => createPowerShellWorkerTransport(psBin));
    this.requestTimeoutMs = options.requestTimeoutMs ?? 15_000;
  }

  private ensureTransport(): Win32WorkerTransport {
    if (this.transport) {
      return this.transport;
    }
    const transport = this.transportFactory();
    this.transport = transport;

    transport.onResponse((res) => {
      const entry = this.pending.get(res.id);
      if (!entry) return;
      clearTimeout(entry.timer);
      this.pending.delete(res.id);
      if (res.ok) {
        entry.resolve(res.result);
      } else {
        const errorCode = toDesktopErrorCode(res.errorCode);
        entry.reject(
          new DesktopError(errorCode, res.error || 'Desktop action failed', {
            hint: res.hint || undefined,
            retryable: errorCode === 'DESKTOP_SESSION_LOCKED',
          }),
        );
      }
    });

    transport.onExit((code, signal, stderr) => {
      if (this.transport === transport) {
        this.transport = null;
      }
      const detail = stderr.trim() || `code=${String(code)} signal=${String(signal)}`;
      const err = new DesktopError(
        'DESKTOP_ACTION_FAILED',
        `Windows UIA worker exited unexpectedly (${detail})`,
        { retryable: true },
      );
      for (const [id, entry] of this.pending.entries()) {
        clearTimeout(entry.timer);
        this.pending.delete(id);
        entry.reject(err);
      }
    });

    return transport;
  }

  private invoke<T>(op: string, params: Record<string, unknown> = {}): Promise<T> {
    const run = () =>
      new Promise<T>((resolve, reject) => {
        const transport = this.ensureTransport();
        const id = randomUUID();
        const timer = setTimeout(() => {
          this.pending.delete(id);
          reject(
            new DesktopError(
              'DESKTOP_WORKER_TIMEOUT',
              `Desktop operation "${op}" timed out after ${this.requestTimeoutMs}ms`,
              { retryable: true },
            ),
          );
        }, this.requestTimeoutMs);

        this.pending.set(id, {
          resolve: resolve as (val: unknown) => void,
          reject,
          timer,
        });

        try {
          transport.send({ id, op, params });
        } catch (err) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(
            new DesktopError(
              'DESKTOP_ACTION_FAILED',
              err instanceof Error ? err.message : String(err),
            ),
          );
        }
      });

    const chained = this.queue.then(run, run);
    this.queue = chained.catch(() => undefined);
    return chained;
  }

  listWindows(filter?: string): Promise<DesktopWindowInfo[]> {
    return this.invoke<DesktopWindowInfo[]>('list_windows', filter ? { filter } : {});
  }

  focusWindow(target: { handle?: string; title?: string }): Promise<DesktopWindowInfo> {
    return this.invoke<DesktopWindowInfo>('focus_window', target);
  }

  getUiTree(opts: {
    handle?: string;
    title?: string;
    maxDepth?: number;
    maxNodes?: number;
  }): Promise<DesktopUiTreeResult> {
    return this.invoke<DesktopUiTreeResult>('get_ui_tree', opts);
  }

  clickElement(opts: {
    ref?: string;
    automationId?: string;
    name?: string;
    controlType?: string;
    handle?: string;
    title?: string;
    button?: DesktopMouseButton;
  }): Promise<DesktopClickElementResult> {
    return this.invoke<DesktopClickElementResult>('click_element', opts);
  }

  typeText(opts: {
    text: string;
    ref?: string;
    automationId?: string;
    name?: string;
    handle?: string;
    title?: string;
    clearFirst?: boolean;
    submit?: boolean;
  }): Promise<DesktopTypeTextResult> {
    return this.invoke<DesktopTypeTextResult>('type_text', opts);
  }

  keyPress(opts: {
    keys: string;
    handle?: string;
    title?: string;
  }): Promise<{ keys: string }> {
    return this.invoke<{ keys: string }>('key_press', opts);
  }

  scroll(opts: {
    deltaY: number;
    deltaX?: number;
    ref?: string;
    x?: number;
    y?: number;
    handle?: string;
    title?: string;
  }): Promise<DesktopScrollResult> {
    return this.invoke<DesktopScrollResult>('scroll', opts);
  }

  clickAt(opts: {
    x: number;
    y: number;
    button?: DesktopMouseButton;
  }): Promise<{ x: number; y: number; button: string }> {
    return this.invoke<{ x: number; y: number; button: string }>('click_at', opts);
  }

  screenshot(opts: {
    handle?: string;
    title?: string;
    region?: DesktopBounds;
  }): Promise<DesktopScreenshotResult> {
    return this.invoke<DesktopScreenshotResult>('screenshot', opts);
  }

  launchApp(opts: {
    executable: string;
    args?: string[];
    workingDirectory?: string;
    waitForWindowMs?: number;
  }): Promise<DesktopLaunchAppResult> {
    return this.invoke<DesktopLaunchAppResult>('launch_app', opts);
  }

  async isDesktopLocked(): Promise<boolean> {
    const res = await this.invoke<{ desktopLocked?: boolean }>('desktop_status', {});
    return Boolean(res?.desktopLocked);
  }

  async dispose(): Promise<void> {
    const active = this.transport;
    this.transport = null;
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(
        new DesktopError('DESKTOP_ACTION_FAILED', 'Desktop controller disposed'),
      );
    }
    if (active) {
      await active.dispose();
    }
  }
}
