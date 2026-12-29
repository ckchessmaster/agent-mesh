import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import type {
  TrayCommand,
  TrayEvent,
  TrayTransport,
  TrayTransportHandlers,
} from './types.js';

const TRAY_SCRIPT_PREFIX = 'agentmesh-tray-';
const STALE_SCRIPT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Self-contained Windows PowerShell 5.1 (-STA) script that displays a native
 * WinForms NotifyIcon with dynamic GDI+ AgentMesh logo icons, a live context
 * menu (runner status, Web UI, Strata controls, Clear RAM, Logs, Autostart,
 * Restart, Quit), balloon notifications, and topmost confirmation dialogs.
 *
 * Communication with Node/Bun is strictly UTF-8 JSON-lines over stdin/stdout.
 */
export const WINDOWS_TRAY_WORKER_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'

try {
  [Console]::InputEncoding = [System.Text.Encoding]::UTF8
  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
} catch {}

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

Add-Type -TypeDefinition @'
using System;
using System.Collections.Concurrent;
using System.IO;
using System.Text;
using System.Threading;

namespace AgentMeshTray
{
    public static class NativeMethods
    {
        [System.Runtime.InteropServices.DllImport("user32.dll", SetLastError = true)]
        public static extern bool DestroyIcon(System.IntPtr hIcon);
        [System.Runtime.InteropServices.DllImport("user32.dll", SetLastError = true)]
        public static extern bool SetForegroundWindow(System.IntPtr hWnd);
    }

    // Dedicated background stdin reader. In Windows PowerShell 5.1
    // (.NET Framework 4.x), Console.In is a SyncTextReader whose async read
    // method blocks the calling thread synchronously inside NtReadFile until
    // a line arrives or EOF occurs. Invoking that on the WinForms STA UI
    // thread froze the entire message pump between stdin lines, so Windows
    // could not deliver WM_RBUTTONUP / WM_LBUTTONDBLCLK and right-click /
    // double-click on the tray icon did nothing. This reader blocks on a
    // dedicated background thread instead and hands lines to the UI thread
    // through a lock-free queue that the WinForms timer drains without ever
    // blocking. C# 5 compatible (PS 5.1 Add-Type compiler): no string
    // interpolation, no null-conditional operator, no expression-bodied
    // members.
    public class StdinReader
    {
        private readonly ConcurrentQueue<string> _queue = new ConcurrentQueue<string>();
        private readonly StreamReader _reader;
        private volatile bool _eof;
        private volatile string _error;

        public StdinReader()
        {
            // Bypass Console.In (SyncTextReader) and decode stdin as UTF-8.
            _reader = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));
        }

        public bool Eof
        {
            get { return _eof; }
        }

        public string Error
        {
            get { return _error; }
        }

        public void Start()
        {
            Thread thread = new Thread(RunLoop);
            thread.IsBackground = true;
            thread.Start();
        }

        public bool TryDequeue(out string line)
        {
            return _queue.TryDequeue(out line);
        }

        private void RunLoop()
        {
            try
            {
                string line;
                while ((line = _reader.ReadLine()) != null)
                {
                    _queue.Enqueue(line);
                }
                _eof = true;
            }
            catch (Exception ex)
            {
                _error = ex.Message;
                _eof = true;
            }
        }
    }
}
'@

[System.Windows.Forms.Application]::EnableVisualStyles()

$script:writeLock = New-Object System.Object
function Send-TrayEvent {
  param([hashtable]$Payload)
  try {
    $json = $Payload | ConvertTo-Json -Compress -Depth 6
    [System.Threading.Monitor]::Enter($script:writeLock)
    try {
      [Console]::Out.WriteLine($json)
      [Console]::Out.Flush()
    } finally {
      [System.Threading.Monitor]::Exit($script:writeLock)
    }
  } catch {}
}

function New-AgentMeshTrayIcon {
  param([string]$DotHex)
  $size = 32
  $bmp = New-Object System.Drawing.Bitmap $size, $size
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  try {
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.Clear([System.Drawing.Color]::Transparent)

    # Dark rounded square tile (#09090b) matching apps/web/public/icon.svg
    $bgBrush = New-Object System.Drawing.SolidBrush ([System.Drawing.ColorTranslator]::FromHtml('#09090b'))
    $borderPen = New-Object System.Drawing.Pen ([System.Drawing.ColorTranslator]::FromHtml('#27272a')), 1.2
    $path = New-Object System.Drawing.Drawing2D.GraphicsPath
    $r = 6
    $d = $r * 2
    $w = $size - 2
    $h = $size - 2
    $path.AddArc(1, 1, $d, $d, 180, 90)
    $path.AddArc(1 + $w - $d, 1, $d, $d, 270, 90)
    $path.AddArc(1 + $w - $d, 1 + $h - $d, $d, $d, 0, 90)
    $path.AddArc(1, 1 + $h - $d, $d, $d, 90, 90)
    $path.CloseFigure()
    $g.FillPath($bgBrush, $path)
    $g.DrawPath($borderPen, $path)

    # Indigo A chevron (#818cf8)
    $aPen = New-Object System.Drawing.Pen ([System.Drawing.ColorTranslator]::FromHtml('#818cf8')), 3.2
    $aPen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
    $aPen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
    $aPen.LineJoin = [System.Drawing.Drawing2D.LineJoin]::Round
    $pts = [System.Drawing.PointF[]]@(
      (New-Object System.Drawing.PointF 9.0, 23.0),
      (New-Object System.Drawing.PointF 16.0, 8.0),
      (New-Object System.Drawing.PointF 23.0, 23.0)
    )
    $g.DrawLines($aPen, $pts)

    # Emerald crossbar (#34d399)
    $barPen = New-Object System.Drawing.Pen ([System.Drawing.ColorTranslator]::FromHtml('#34d399')), 2.8
    $barPen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
    $barPen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
    $g.DrawLine($barPen, 11.8, 18.2, 20.2, 18.2)

    # Status dot in bottom-right corner
    $dotBg = New-Object System.Drawing.SolidBrush ([System.Drawing.ColorTranslator]::FromHtml('#09090b'))
    $dotBrush = New-Object System.Drawing.SolidBrush ([System.Drawing.ColorTranslator]::FromHtml($DotHex))
    $g.FillEllipse($dotBg, 20.0, 20.0, 11.5, 11.5)
    $g.FillEllipse($dotBrush, 22.0, 22.0, 7.5, 7.5)

    $hIcon = $bmp.GetHicon()
    try {
      $icon = [System.Drawing.Icon]::FromHandle($hIcon).Clone()
      return $icon
    } finally {
      [void][AgentMeshTray.NativeMethods]::DestroyIcon($hIcon)
    }
  } finally {
    if ($barPen) { $barPen.Dispose() }
    if ($aPen) { $aPen.Dispose() }
    if ($dotBrush) { $dotBrush.Dispose() }
    if ($dotBg) { $dotBg.Dispose() }
    if ($path) { $path.Dispose() }
    if ($borderPen) { $borderPen.Dispose() }
    if ($bgBrush) { $bgBrush.Dispose() }
    $g.Dispose()
    $bmp.Dispose()
  }
}

$script:icons = @{
  connected    = New-AgentMeshTrayIcon '#34d399'
  busy         = New-AgentMeshTrayIcon '#60a5fa'
  reconnecting = New-AgentMeshTrayIcon '#f59e0b'
  error        = New-AgentMeshTrayIcon '#ef4444'
}

$script:invoker = New-Object System.Windows.Forms.Control
$null = $script:invoker.Handle

$script:menu = New-Object System.Windows.Forms.ContextMenuStrip
$script:notifyIcon = New-Object System.Windows.Forms.NotifyIcon
$script:notifyIcon.Icon = $script:icons.reconnecting
$script:notifyIcon.Text = 'AgentMesh Runner — Starting...'
# Do NOT assign $script:notifyIcon.ContextMenuStrip = $script:menu: WinForms'
# passive WM_CONTEXTMENU auto-show can silently fail to foreground the popup
# when the process runs hidden (-WindowStyle Hidden / windowsHide: true).
# The explicit MouseUp handler below calls SetForegroundWindow + menu.Show()
# instead, so the assignment would only risk double-showing.

$script:menuOpen = $false
$script:pendingState = $null
$script:currentState = $null
$script:disposing = $false

function New-MenuItem {
  param(
    [string]$Text,
    [bool]$Enabled = $true,
    [bool]$Checked = $false,
    [scriptblock]$OnClick = $null
  )
  $item = New-Object System.Windows.Forms.ToolStripMenuItem $Text
  $item.Enabled = $Enabled
  $item.Checked = $Checked
  if ($null -ne $OnClick) {
    $item.Add_Click($OnClick)
  }
  return $item
}

# Seed a minimal fallback menu before the icon becomes visible: WinForms
# refuses to open an empty ContextMenuStrip, so right-click must work even
# before the first update_state arrives over stdin.
function Initialize-DefaultMenu {
  $script:menu.SuspendLayout()
  try {
    $script:menu.Items.Clear()
    [void]$script:menu.Items.Add((New-MenuItem -Text 'AgentMesh Runner — Starting...' -Enabled $false))
    [void]$script:menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
    [void]$script:menu.Items.Add((New-MenuItem -Text 'Open Logs' -Enabled $true -OnClick {
      Send-TrayEvent @{ event = 'action'; action = @{ type = 'open_logs' } }
    }))
    [void]$script:menu.Items.Add((New-MenuItem -Text 'Open Runner Folder' -Enabled $true -OnClick {
      Send-TrayEvent @{ event = 'action'; action = @{ type = 'open_folder' } }
    }))
    [void]$script:menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
    [void]$script:menu.Items.Add((New-MenuItem -Text 'Restart Runner' -Enabled $true -OnClick {
      Send-TrayEvent @{ event = 'action'; action = @{ type = 'restart_runner' } }
    }))
    [void]$script:menu.Items.Add((New-MenuItem -Text 'Quit Runner' -Enabled $true -OnClick {
      Send-TrayEvent @{ event = 'action'; action = @{ type = 'quit_runner' } }
    }))
  } finally {
    $script:menu.ResumeLayout()
  }
}
Initialize-DefaultMenu

$script:notifyIcon.Visible = $true

function Add-StrataInstanceItems {
  param(
    [System.Windows.Forms.ToolStripItemCollection]$Target,
    $Inst
  )
  $instId = [string]$Inst.instanceId
  $state = [string]$Inst.state
  $installed = [bool]$Inst.installed
  $busy = [bool]$Inst.busy
  $isRunning = @('running', 'starting', 'switching_model', 'installing_model', 'bootstrapping', 'stopping') -contains $state

  $statusLabel = "Status: $state"
  if ($Inst.port) { $statusLabel += " (:$($Inst.port))" }
  [void]$Target.Add((New-MenuItem -Text $statusLabel -Enabled $false))

  if ($Inst.modelId) {
    [void]$Target.Add((New-MenuItem -Text "Model: $($Inst.modelId)" -Enabled $false))
  } elseif ($Inst.configuredModel) {
    [void]$Target.Add((New-MenuItem -Text "Configured: $($Inst.configuredModel)" -Enabled $false))
  }

  if ($Inst.lastError) {
    $errPreview = [string]$Inst.lastError
    if ($errPreview.Length -gt 64) { $errPreview = $errPreview.Substring(0, 63) + '...' }
    [void]$Target.Add((New-MenuItem -Text "Error: $errPreview" -Enabled $false))
  }

  [void]$Target.Add((New-Object System.Windows.Forms.ToolStripSeparator))

  $canStart = $installed -and (-not $isRunning) -and (-not $busy)
  $canStop = $isRunning -and ($state -ne 'stopping')
  $canRestart = $installed -and (-not $busy)
  $canUnload = ($state -eq 'running')

  # PS 5.1 GetNewClosure() breaks $script: scope, so we store action data in
  # the menu item's Tag property and use a single shared click handler that
  # reads from $sender.Tag instead of closing over local variables.
  [void]$Target.Add((New-StrataActionItem -Text 'Start' -Enabled $canStart -ActionType 'strata_control' -InstanceId $instId -Extra @{ action = 'start' }))
  [void]$Target.Add((New-StrataActionItem -Text 'Stop' -Enabled $canStop -ActionType 'strata_control' -InstanceId $instId -Extra @{ action = 'stop' }))
  [void]$Target.Add((New-StrataActionItem -Text 'Restart' -Enabled $canRestart -ActionType 'strata_control' -InstanceId $instId -Extra @{ action = 'restart' }))
  [void]$Target.Add((New-StrataActionItem -Text 'Unload Model' -Enabled $canUnload -ActionType 'strata_control' -InstanceId $instId -Extra @{ action = 'unload' }))

  $models = @($Inst.installedModels)
  if ($installed -and $models.Count -gt 0) {
    $switchItem = New-Object System.Windows.Forms.ToolStripMenuItem 'Switch Model'
    $switchItem.Enabled = (-not $busy)
    foreach ($m in $models) {
      $modelName = [string]$m
      $isActive = ($Inst.modelId -eq $modelName) -or ((-not $Inst.modelId) -and ($Inst.configuredModel -eq $modelName))
      [void]$switchItem.DropDownItems.Add((New-StrataActionItem -Text $modelName -Enabled (-not $busy) -Checked $isActive -ActionType 'strata_switch_model' -InstanceId $instId -Extra @{ model = $modelName }))
    }
    [void]$Target.Add($switchItem)
  }

  $autoEnabled = [bool]$Inst.autoStartEnabled
  [void]$Target.Add((New-StrataActionItem -Text 'Auto-start Strata' -Enabled $installed -Checked $autoEnabled -ActionType 'strata_toggle_autostart' -InstanceId $instId -Extra @{ enabled = (-not $autoEnabled) }))

  [void]$Target.Add((New-Object System.Windows.Forms.ToolStripSeparator))
  [void]$Target.Add((New-MenuItem -Text 'Refresh Status' -Enabled $true -OnClick {
    Send-TrayEvent @{ event = 'action'; action = @{ type = 'refresh_strata' } }
  }))
}

function New-StrataActionItem {
  param(
    [string]$Text,
    [bool]$Enabled = $true,
    [bool]$Checked = $false,
    [string]$ActionType,
    [string]$InstanceId,
    [hashtable]$Extra = @{}
  )
  $item = New-Object System.Windows.Forms.ToolStripMenuItem $Text
  $item.Enabled = $Enabled
  $item.Checked = $Checked
  # Store all action data in Tag so the click handler doesn't need a closure.
  $tag = @{ type = $ActionType; instanceId = $InstanceId }
  foreach ($key in $Extra.Keys) { $tag[$key] = $Extra[$key] }
  $item.Tag = $tag
  $item.Add_Click({
    param($s, $e)
    Send-TrayEvent @{ event = 'action'; action = $s.Tag }
  })
  return $item
}

function Apply-TrayState {
  param($State)
  if ($null -eq $State) { return }
  $script:currentState = $State

  # .NET Framework 4.x (Windows PowerShell 5.1) NotifyIcon.Text throws
  # ArgumentOutOfRangeException for strings of 64+ characters, so clamp at
  # 63 characters (the Win32 / .NET Core 127-char limit does not apply here).
  $tooltip = [string]$State.tooltip
  if ($tooltip.Length -gt 63) {
    $tooltip = $tooltip.Substring(0, 62) + [char]0x2026
  }

  # Icon/tooltip failures must never skip menu reconstruction or exit the
  # worker: an uncaught exception here bubbles to the poll timer's catch,
  # which calls Application.Exit() and kills the tray until runner restart.
  try {
    $iconKey = [string]$State.iconState
    if ($script:icons.ContainsKey($iconKey)) {
      $script:notifyIcon.Icon = $script:icons[$iconKey]
    }
    $script:notifyIcon.Text = $tooltip
  } catch {
    Send-TrayEvent @{ event = 'error'; message = "tray icon/tooltip update failed: $($_.Exception.Message)" }
  }

  $script:menu.SuspendLayout()
  try {
    $script:menu.Items.Clear()

    $connLabel = if ($State.draining) {
      'Updating / draining'
    } elseif ($State.connected) {
      'Connected'
    } else {
      'Reconnecting...'
    }
    $header = New-MenuItem -Text "$($State.runnerId) — $connLabel" -Enabled $false
    [void]$script:menu.Items.Add($header)

    $turnCount = [int]$State.activeTurnCount
    $turnText = if ($turnCount -eq 1) { '1 active turn' } else { "$turnCount active turns" }
    $subHeader = "$turnText  ·  v$($State.version)"
    [void]$script:menu.Items.Add((New-MenuItem -Text $subHeader -Enabled $false))

    if ($State.pendingActionLabel) {
      [void]$script:menu.Items.Add((New-MenuItem -Text "Working: $($State.pendingActionLabel)" -Enabled $false))
    }

    [void]$script:menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))

    $hasWebUi = -not [string]::IsNullOrEmpty([string]$State.webUiUrl)
    [void]$script:menu.Items.Add((New-MenuItem -Text 'Open AgentMesh Web UI' -Enabled $hasWebUi -OnClick {
      Send-TrayEvent @{ event = 'action'; action = @{ type = 'open_web_ui' } }
    }))

    [void]$script:menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))

    # Strata submenu
    $instances = @($State.strataInstances)
    $strataRoot = New-Object System.Windows.Forms.ToolStripMenuItem 'Strata'
    if ($instances.Count -eq 0) {
      [void]$strataRoot.DropDownItems.Add((New-MenuItem -Text 'No Strata instances configured' -Enabled $false))
      [void]$strataRoot.DropDownItems.Add((New-MenuItem -Text 'Refresh Status' -Enabled $true -OnClick {
        Send-TrayEvent @{ event = 'action'; action = @{ type = 'refresh_strata' } }
      }))
    } elseif ($instances.Count -eq 1) {
      Add-StrataInstanceItems -Target $strataRoot.DropDownItems -Inst $instances[0]
    } else {
      foreach ($inst in $instances) {
        $label = "$($inst.displayName) ($($inst.state))"
        $sub = New-Object System.Windows.Forms.ToolStripMenuItem $label
        Add-StrataInstanceItems -Target $sub.DropDownItems -Inst $inst
        [void]$strataRoot.DropDownItems.Add($sub)
      }
      [void]$strataRoot.DropDownItems.Add((New-Object System.Windows.Forms.ToolStripSeparator))
      [void]$strataRoot.DropDownItems.Add((New-MenuItem -Text 'Refresh All' -Enabled $true -OnClick {
        Send-TrayEvent @{ event = 'action'; action = @{ type = 'refresh_strata' } }
      }))
    }
    [void]$script:menu.Items.Add($strataRoot)

    $clearing = [bool]$State.clearingRam
    $ramText = if ($clearing) { 'Clearing RAM...' } else { 'Clear RAM' }
    [void]$script:menu.Items.Add((New-MenuItem -Text $ramText -Enabled (-not $clearing) -OnClick {
      Send-TrayEvent @{ event = 'action'; action = @{ type = 'clear_ram' } }
    }))

    [void]$script:menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))

    [void]$script:menu.Items.Add((New-MenuItem -Text 'Open Logs' -Enabled $true -OnClick {
      Send-TrayEvent @{ event = 'action'; action = @{ type = 'open_logs' } }
    }))
    [void]$script:menu.Items.Add((New-MenuItem -Text 'Open Runner Folder' -Enabled $true -OnClick {
      Send-TrayEvent @{ event = 'action'; action = @{ type = 'open_folder' } }
    }))
    [void]$script:menu.Items.Add((New-MenuItem -Text 'Start at Login' -Enabled ([bool]$State.autostartSupported) -Checked ([bool]$State.autostartInstalled) -OnClick {
      Send-TrayEvent @{ event = 'action'; action = @{ type = 'toggle_autostart' } }
    }))

    [void]$script:menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))

    [void]$script:menu.Items.Add((New-MenuItem -Text 'Restart Runner' -Enabled $true -OnClick {
      Send-TrayEvent @{ event = 'action'; action = @{ type = 'restart_runner' } }
    }))
    [void]$script:menu.Items.Add((New-MenuItem -Text 'Quit Runner' -Enabled $true -OnClick {
      Send-TrayEvent @{ event = 'action'; action = @{ type = 'quit_runner' } }
    }))
    if ([bool]$State.hasRunningStrata) {
      [void]$script:menu.Items.Add((New-MenuItem -Text 'Quit Runner && Stop Strata' -Enabled $true -OnClick {
        Send-TrayEvent @{ event = 'action'; action = @{ type = 'quit_runner_and_stop_strata' } }
      }))
    }
  } catch {
    # Never swallow menu build failures: report them and restore the fallback
    # menu so right-click still works even if state reconstruction threw.
    Send-TrayEvent @{ event = 'error'; message = "tray menu rebuild failed: $($_.Exception.Message)" }
    try { Initialize-DefaultMenu } catch {}
  } finally {
    $script:menu.ResumeLayout()
  }
}

$script:menu.Add_Opening({
  $script:menuOpen = $true
  Send-TrayEvent @{ event = 'diag'; message = "menu opening (items=$($script:menu.Items.Count))" }
})

$script:menu.Add_Closed({
  $script:menuOpen = $false
  if ($null -ne $script:pendingState) {
    $next = $script:pendingState
    $script:pendingState = $null
    Apply-TrayState $next
  }
})

$script:notifyIcon.Add_DoubleClick({
  Send-TrayEvent @{ event = 'diag'; message = 'double_click received' }
  Send-TrayEvent @{ event = 'action'; action = @{ type = 'open_web_ui' } }
})

# Explicit right-click handling: WinForms' passive ContextMenuStrip auto-show
# relies on WM_CONTEXTMENU foregrounding the popup, which can silently fail
# from a hidden process. Bring the invoker window to the foreground first,
# then show the menu at the cursor. Single left-click is intentionally a
# no-op (double-click opens the Web UI).
$script:notifyIcon.Add_MouseUp({
  param($s, $e)
  if ($e.Button -ne [System.Windows.Forms.MouseButtons]::Right) { return }
  try {
    Send-TrayEvent @{ event = 'diag'; message = 'right_click received' }
    [void][AgentMeshTray.NativeMethods]::SetForegroundWindow($script:invoker.Handle)
    $script:menu.Show([System.Windows.Forms.Cursor]::Position)
  } catch {
    Send-TrayEvent @{ event = 'error'; message = "right-click menu failed: $($_.Exception.Message)" }
  }
})

# PS 5.1 GetNewClosure() binds $script: variables to a new dynamic module scope,
# breaking access to $script:notifyIcon / $script:menuOpen / $script:pendingState.
# Handle-Command runs on the UI thread (WinForms Timer tick), so non-blocking
# actions execute synchronously. Only 'confirm' (modal MessageBox) needs
# BeginInvoke, and it uses a queue to handle multiple in-flight confirms.

function Invoke-UiAction {
  param([scriptblock]$Action)
  if ($script:disposing -or $script:invoker.IsDisposed) { return }
  try {
    # PS 5.1 cannot convert a bare ScriptBlock to System.Delegate, so
    # BeginInvoke($Action) always threw "Cannot find an overload" and the
    # catch below swallowed it — silently killing every deferred action
    # (confirm dialogs never appeared; dispose never exited the worker).
    # Casting to System.Action first gives the binder a concrete delegate
    # type it can bind from a ScriptBlock.
    [void]$script:invoker.BeginInvoke([System.Action]$Action)
  } catch {}
}

$script:confirmQueue = New-Object System.Collections.Queue

function Handle-Command {
  param([string]$Line)
  try {
    $cmd = $Line | ConvertFrom-Json
  } catch {
    Send-TrayEvent @{ event = 'error'; message = "Invalid JSON command: $($_.Exception.Message)" }
    return
  }

  # Per-command guard: a failing command must be reported as an error event,
  # not allowed to bubble to the poll timer's catch (which calls
  # Application.Exit() and kills the tray worker for the whole session).
  try {
    switch ([string]$cmd.op) {
      'update_state' {
        # Already on UI thread — execute synchronously.
        $state = $cmd.state
        if ($script:menuOpen) {
          $script:pendingState = $state
        } else {
          Apply-TrayState $state
        }
      }
      'show_balloon' {
        # Already on UI thread — execute synchronously.
        $title = [string]$cmd.title
        $msg = [string]$cmd.message
        $level = [string]$cmd.level
        $tipIcon = [System.Windows.Forms.ToolTipIcon]::Info
        if ($level -eq 'warning') { $tipIcon = [System.Windows.Forms.ToolTipIcon]::Warning }
        elseif ($level -eq 'error') { $tipIcon = [System.Windows.Forms.ToolTipIcon]::Error }
        $script:notifyIcon.ShowBalloonTip(4000, $title, $msg, $tipIcon)
      }
      'confirm' {
        # Modal MessageBox blocks the UI thread, so enqueue and process via
        # BeginInvoke to keep the timer responsive for subsequent commands.
        $script:confirmQueue.Enqueue(@{
          id      = [string]$cmd.id
          title   = [string]$cmd.title
          message = [string]$cmd.message
        })
        Invoke-UiAction { Process-ConfirmQueue }
      }
      'dispose' {
        Invoke-UiAction {
          $script:disposing = $true
          [System.Windows.Forms.Application]::Exit()
        }
      }
    }
  } catch {
    Send-TrayEvent @{ event = 'error'; message = "command '$($cmd.op)' failed: $($_.Exception.Message)" }
  }
}

function Process-ConfirmQueue {
  while ($script:confirmQueue.Count -gt 0) {
    $entry = $script:confirmQueue.Dequeue()
    $res = [System.Windows.Forms.MessageBox]::Show(
      $entry.message,
      $entry.title,
      [System.Windows.Forms.MessageBoxButtons]::YesNo,
      [System.Windows.Forms.MessageBoxIcon]::Warning,
      [System.Windows.Forms.MessageBoxDefaultButton]::Button2,
      [System.Windows.Forms.MessageBoxOptions]::DefaultDesktopOnly
    )
    Send-TrayEvent @{ event = 'confirm_result'; id = $entry.id; confirmed = ($res -eq [System.Windows.Forms.DialogResult]::Yes) }
  }
}

# StdinReader blocks on a dedicated background thread and enqueues lines into
# a lock-free ConcurrentQueue; the timer tick below only drains that queue,
# so the WinForms STA message pump is never frozen between stdin lines and
# right-click / double-click keep working while idle.
$script:stdinReader = New-Object AgentMeshTray.StdinReader
$script:stdinReader.Start()
$script:pollTimer = New-Object System.Windows.Forms.Timer
$script:pollTimer.Interval = 50
$script:pollTimer.Add_Tick({
  try {
    if ($script:disposing) { return }
    $line = $null
    # Read Eof BEFORE draining: the reader sets Eof only after its final
    # Enqueue, so any line that lands between this read and the drain is
    # still picked up by the drain (or by a later tick), and the exit below
    # can never skip a queued line.
    $eof = $script:stdinReader.Eof
    while ($script:stdinReader.TryDequeue([ref]$line)) {
      $trimmed = $line.Trim()
      if ($trimmed.Length -gt 0) {
        Handle-Command $trimmed
      }
      if ($script:disposing) { return }
    }
    if ($eof) {
      $readerError = [string]$script:stdinReader.Error
      if ($readerError.Length -gt 0) {
        Send-TrayEvent @{ event = 'error'; message = "stdin reader failed: $readerError" }
      }
      $script:disposing = $true
      [System.Windows.Forms.Application]::Exit()
      return
    }
  } catch {
    Send-TrayEvent @{ event = 'error'; message = $_.Exception.Message }
    $script:disposing = $true
    [System.Windows.Forms.Application]::Exit()
  }
})
$script:pollTimer.Start()

Send-TrayEvent @{ event = 'ready' }

try {
  [System.Windows.Forms.Application]::Run()
} finally {
  $script:disposing = $true
  try { $script:pollTimer.Stop(); $script:pollTimer.Dispose() } catch {}
  try { $script:notifyIcon.Visible = $false } catch {}
  try { $script:notifyIcon.Dispose() } catch {}
  try { $script:menu.Dispose() } catch {}
  foreach ($ic in $script:icons.Values) {
    try { $ic.Dispose() } catch {}
  }
  try { $script:invoker.Dispose() } catch {}
}
`;

async function cleanupStaleTrayScripts(tempDir: string): Promise<void> {
  try {
    const now = Date.now();
    const entries = await fs.readdir(tempDir);
    for (const entry of entries) {
      if (!entry.startsWith(TRAY_SCRIPT_PREFIX) || !entry.endsWith('.ps1')) continue;
      const fullPath = path.join(tempDir, entry);
      const stat = await fs.stat(fullPath).catch(() => null);
      if (stat && now - stat.mtimeMs > STALE_SCRIPT_MAX_AGE_MS) {
        await fs.unlink(fullPath).catch(() => {});
      }
    }
  } catch {
    // Ignore stale cleanup failures
  }
}

export interface PowerShellTrayTransportOptions {
  powershellPath?: string;
  tempDir?: string;
  spawnImpl?: typeof spawn;
}

export class PowerShellTrayTransport implements TrayTransport {
  private readonly powershellPath: string;
  private readonly tempDir: string;
  private readonly spawnImpl: typeof spawn;
  private child: ChildProcess | null = null;
  private scriptPath: string | null = null;
  private rl: readline.Interface | null = null;
  private exitPromise: Promise<void> | null = null;
  private disposed = false;

  constructor(options: PowerShellTrayTransportOptions = {}) {
    this.powershellPath = options.powershellPath ?? 'powershell.exe';
    this.tempDir = options.tempDir ?? os.tmpdir();
    this.spawnImpl = options.spawnImpl ?? spawn;
  }

  async start(handlers: TrayTransportHandlers): Promise<void> {
    if (this.child || this.disposed) return;

    await cleanupStaleTrayScripts(this.tempDir);
    const scriptPath = path.join(
      this.tempDir,
      `${TRAY_SCRIPT_PREFIX}${process.pid}-${Date.now()}.ps1`,
    );
    await fs.writeFile(scriptPath, `\uFEFF${WINDOWS_TRAY_WORKER_SCRIPT}`, 'utf8');
    this.scriptPath = scriptPath;

    const child = this.spawnImpl(
      this.powershellPath,
      [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-STA',
        '-WindowStyle',
        'Hidden',
        '-File',
        scriptPath,
      ],
      {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      },
    );
    this.child = child;

    // Defensive: when the tray worker exits mid-write the pipe can surface an
    // async EPIPE on stdin. An 'error' event on a stream with no listener is
    // rethrown as an uncaught exception (which crashed the runner daemon in
    // PR #292), so always attach a no-op listener at spawn time.
    child.stdin?.on('error', () => {});

    if (child.stdout) {
      this.rl = readline.createInterface({ input: child.stdout });
      this.rl.on('line', (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        try {
          const parsed = JSON.parse(trimmed) as TrayEvent;
          handlers.onEvent(parsed);
        } catch {
          handlers.onError?.(new Error(`Malformed tray worker event: ${trimmed}`));
        }
      });
    }

    child.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8').trim();
      if (text) {
        handlers.onError?.(new Error(`Tray worker stderr: ${text}`));
      }
    });

    child.on('error', (err) => {
      handlers.onError?.(err);
    });

    this.exitPromise = new Promise<void>((resolve) => {
      child.once('exit', (code) => {
        this.rl?.close();
        this.rl = null;
        this.child = null;
        void this.removeScriptFile();
        handlers.onExit?.(code);
        resolve();
      });
    });
  }

  send(command: TrayCommand): void {
    const stdin = this.child?.stdin;
    if (!stdin || stdin.destroyed || !stdin.writable) return;
    try {
      stdin.write(`${JSON.stringify(command)}\n`, 'utf8');
    } catch {
      // Ignore write errors during teardown
    }
  }

  async dispose(timeoutMs: number = 1_500): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;

    const child = this.child;
    if (!child) {
      await this.removeScriptFile();
      return;
    }

    this.send({ op: 'dispose' });
    try {
      child.stdin?.end();
    } catch {
      // Ignore stdin close errors
    }

    if (this.exitPromise) {
      await Promise.race([
        this.exitPromise,
        new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
      ]);
    }

    if (this.child && !this.child.killed) {
      try {
        this.child.kill();
      } catch {
        // Ignore kill failures
      }
    }

    this.rl?.close();
    this.rl = null;
    this.child = null;
    await this.removeScriptFile();
  }

  private async removeScriptFile(): Promise<void> {
    const scriptPath = this.scriptPath;
    if (!scriptPath) return;
    this.scriptPath = null;
    await fs.unlink(scriptPath).catch(() => {});
  }
}
