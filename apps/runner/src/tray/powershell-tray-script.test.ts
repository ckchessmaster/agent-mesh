import { describe, expect, it } from 'vitest';
import { WINDOWS_TRAY_WORKER_SCRIPT } from './powershell-tray-script.js';

/**
 * Regression tests for the PowerShell 5.1 tray worker script.
 *
 * PS 5.1 GetNewClosure() binds $script: variables to a new dynamic module
 * scope instead of the .ps1 script scope, so $script:notifyIcon / $script:menuOpen /
 * $script:pendingState become $null inside closure scriptblocks. The fixes:
 *
 * 1. Strata menu items use ToolStripMenuItem.Tag + a shared click handler
 *    (New-StrataActionItem) instead of per-item GetNewClosure() handlers.
 * 2. update_state and show_balloon execute synchronously (Handle-Command runs
 *    on the UI thread via the WinForms Timer tick), so no BeginInvoke closure
 *    is needed for those non-modal operations.
 * 3. confirm uses a $script:confirmQueue drained by Process-ConfirmQueue via
 *    BeginInvoke, keeping the timer responsive during modal MessageBox dialogs.
 */
describe('WINDOWS_TRAY_WORKER_SCRIPT', () => {
  it('does not call GetNewClosure() in executable code', () => {
    // Only comments may mention GetNewClosure; executable lines must not.
    const codeLines = WINDOWS_TRAY_WORKER_SCRIPT.split('\n').filter(
      (line) => !line.trimStart().startsWith('#'),
    );
    const offending = codeLines.filter((line) => line.includes('GetNewClosure'));
    expect(offending).toEqual([]);
  });

  it('uses Tag-based Strata action items (New-StrataActionItem) instead of closures', () => {
    expect(WINDOWS_TRAY_WORKER_SCRIPT).toContain('function New-StrataActionItem');
    expect(WINDOWS_TRAY_WORKER_SCRIPT).toContain('$item.Tag = $tag');
    expect(WINDOWS_TRAY_WORKER_SCRIPT).toContain('action = $s.Tag');
  });

  it('handles update_state synchronously on the UI thread (no BeginInvoke closure)', () => {
    // update_state must check $script:menuOpen directly and set
    // $script:pendingState without going through Invoke-UiAction/BeginInvoke.
    expect(WINDOWS_TRAY_WORKER_SCRIPT).toContain('if ($script:menuOpen)');
    expect(WINDOWS_TRAY_WORKER_SCRIPT).toContain('$script:pendingState = $state');
    // The synchronous path must NOT wrap in Invoke-UiAction.
    const updateStateBlock = WINDOWS_TRAY_WORKER_SCRIPT.split("'update_state'")[1]?.split(
      "'show_balloon'",
    )[0];
    expect(updateStateBlock).toBeDefined();
    expect(updateStateBlock).not.toContain('Invoke-UiAction');
  });

  it('handles show_balloon synchronously on the UI thread (no BeginInvoke closure)', () => {
    const showBalloonBlock = WINDOWS_TRAY_WORKER_SCRIPT.split("'show_balloon'")[1]?.split(
      "'confirm'",
    )[0];
    expect(showBalloonBlock).toBeDefined();
    expect(showBalloonBlock).toContain('$script:notifyIcon.ShowBalloonTip');
    expect(showBalloonBlock).not.toContain('Invoke-UiAction');
  });

  it('uses a confirm queue for modal MessageBox dialogs', () => {
    expect(WINDOWS_TRAY_WORKER_SCRIPT).toContain('$script:confirmQueue = New-Object System.Collections.Queue');
    expect(WINDOWS_TRAY_WORKER_SCRIPT).toContain('function Process-ConfirmQueue');
    expect(WINDOWS_TRAY_WORKER_SCRIPT).toContain('$script:confirmQueue.Enqueue');
    expect(WINDOWS_TRAY_WORKER_SCRIPT).toContain('$script:confirmQueue.Dequeue');
    // The confirm case must enqueue and drain via Invoke-UiAction, not a closure.
    // Anchor on the switch-case labels ("'confirm' {") — the word 'confirm'
    // also appears in comments earlier in the script.
    const confirmBlock = WINDOWS_TRAY_WORKER_SCRIPT.split("'confirm' {")[1]?.split("'dispose' {")[0];
    expect(confirmBlock).toBeDefined();
    expect(confirmBlock).toContain('$script:confirmQueue.Enqueue');
    expect(confirmBlock).toContain('Invoke-UiAction { Process-ConfirmQueue }');
    expect(confirmBlock).not.toContain('GetNewClosure');
  });

  it('retains Invoke-UiAction for dispose (non-modal, still needs BeginInvoke)', () => {
    expect(WINDOWS_TRAY_WORKER_SCRIPT).toContain('function Invoke-UiAction');
    expect(WINDOWS_TRAY_WORKER_SCRIPT).toContain('$script:invoker.BeginInvoke');
    const disposeBlock = WINDOWS_TRAY_WORKER_SCRIPT.split("'dispose'")[1];
    expect(disposeBlock).toBeDefined();
    expect(disposeBlock).toContain('Invoke-UiAction');
  });

  it('does not use [System.Threading.Tasks.Task]::Run for stdin reads', () => {
    // The stdin reader must use ReadLineAsync polled by a WinForms Timer,
    // not a ThreadPool Task (which has no PowerShell Runspace in PS 5.1).
    expect(WINDOWS_TRAY_WORKER_SCRIPT).not.toContain('[System.Threading.Tasks.Task]::Run');
    expect(WINDOWS_TRAY_WORKER_SCRIPT).toContain('[Console]::In.ReadLineAsync()');
    expect(WINDOWS_TRAY_WORKER_SCRIPT).toContain('System.Windows.Forms.Timer');
  });

  it('declares SetForegroundWindow in NativeMethods', () => {
    expect(WINDOWS_TRAY_WORKER_SCRIPT).toContain(
      'public static extern bool SetForegroundWindow(System.IntPtr hWnd);',
    );
  });

  it('does not rely on passive ContextMenuStrip auto-show', () => {
    // WinForms' implicit WM_CONTEXTMENU handling can silently fail to
    // foreground the popup from a hidden process on Windows 11, so the menu
    // must be shown explicitly by the MouseUp handler instead. Comments may
    // explain the removal; executable lines must not assign it.
    const codeLines = WINDOWS_TRAY_WORKER_SCRIPT.split('\n').filter(
      (line) => !line.trimStart().startsWith('#'),
    );
    const offending = codeLines.filter((line) =>
      line.includes('$script:notifyIcon.ContextMenuStrip'),
    );
    expect(offending).toEqual([]);
  });

  it('shows the context menu explicitly on right-click via SetForegroundWindow + menu.Show', () => {
    expect(WINDOWS_TRAY_WORKER_SCRIPT).toContain('$script:notifyIcon.Add_MouseUp');
    expect(WINDOWS_TRAY_WORKER_SCRIPT).toContain(
      'if ($e.Button -ne [System.Windows.Forms.MouseButtons]::Right) { return }',
    );
    expect(WINDOWS_TRAY_WORKER_SCRIPT).toContain(
      '[AgentMeshTray.NativeMethods]::SetForegroundWindow($script:invoker.Handle)',
    );
    expect(WINDOWS_TRAY_WORKER_SCRIPT).toContain(
      '$script:menu.Show([System.Windows.Forms.Cursor]::Position)',
    );
    // Failures must be reported, not swallowed.
    expect(WINDOWS_TRAY_WORKER_SCRIPT).toContain(
      "event = 'error'; message = \"right-click menu failed:",
    );
  });

  it('leaves single left-click unhandled (no menu, no Web UI)', () => {
    // Only right button is handled in MouseUp; left must early-return.
    expect(WINDOWS_TRAY_WORKER_SCRIPT).not.toContain('MouseButtons]::Left');
    expect(WINDOWS_TRAY_WORKER_SCRIPT).not.toContain('$script:notifyIcon.Add_Click');
    expect(WINDOWS_TRAY_WORKER_SCRIPT).not.toContain('$script:notifyIcon.Add_MouseClick');
    // Double-click (not single left-click) is what opens the Web UI.
    expect(WINDOWS_TRAY_WORKER_SCRIPT).toContain('$script:notifyIcon.Add_DoubleClick');
  });

  it('seeds the fallback startup menu before the tray icon becomes visible', () => {
    const script = WINDOWS_TRAY_WORKER_SCRIPT;
    expect(script).toContain('function Initialize-DefaultMenu');
    // The standalone call (not the function definition) must run before the
    // icon is shown, so right-click works even before the first update_state.
    const callIdx = script.indexOf('\nInitialize-DefaultMenu\n');
    const visibleIdx = script.indexOf('$script:notifyIcon.Visible = $true');
    expect(callIdx).toBeGreaterThan(-1);
    expect(visibleIdx).toBeGreaterThan(-1);
    expect(callIdx).toBeLessThan(visibleIdx);

    // The fallback menu must contain the agreed items.
    const initBlock = script
      .split('function Initialize-DefaultMenu')[1]
      ?.split('\nInitialize-DefaultMenu\n')[0];
    expect(initBlock).toBeDefined();
    expect(initBlock).toContain("'AgentMesh Runner — Starting...'");
    expect(initBlock).toContain("'Open Logs'");
    expect(initBlock).toContain("'Open Runner Folder'");
    expect(initBlock).toContain("'Restart Runner'");
    expect(initBlock).toContain("'Quit Runner'");
  });

  it('emits diag events for menu opening and tray clicks', () => {
    const openingBlock = WINDOWS_TRAY_WORKER_SCRIPT.split('$script:menu.Add_Opening({')[1]?.split(
      '$script:menu.Add_Closed',
    )[0];
    expect(openingBlock).toBeDefined();
    expect(openingBlock).toContain("event = 'diag'");
    expect(openingBlock).toContain('menu opening (items=$($script:menu.Items.Count))');
    expect(WINDOWS_TRAY_WORKER_SCRIPT).toContain("message = 'right_click received'");
    expect(WINDOWS_TRAY_WORKER_SCRIPT).toContain("message = 'double_click received'");
  });

  it('reports tray menu rebuild failures instead of swallowing them', () => {
    const applyBlock = WINDOWS_TRAY_WORKER_SCRIPT.split('function Apply-TrayState')[1]?.split(
      '$script:menu.Add_Opening',
    )[0];
    expect(applyBlock).toBeDefined();
    expect(applyBlock).toContain('catch');
    expect(applyBlock).toContain("event = 'error'; message = \"tray menu rebuild failed:");
    // On failure the fallback menu is restored so right-click still works.
    expect(applyBlock).toContain('Initialize-DefaultMenu');
  });

  it('clamps the tooltip at 63 characters (the .NET Framework 4.x NotifyIcon.Text limit)', () => {
    // Regression: PS 5.1 (.NET Framework 4.x) throws ArgumentOutOfRangeException
    // for NotifyIcon.Text strings >= 64 chars, which used to kill the tray
    // worker on the first active turn. The 127/126 clamp (Win32/.NET Core
    // limit) must not come back.
    expect(WINDOWS_TRAY_WORKER_SCRIPT).toContain('if ($tooltip.Length -gt 63)');
    expect(WINDOWS_TRAY_WORKER_SCRIPT).toContain('$tooltip.Substring(0, 62) + [char]0x2026');
    expect(WINDOWS_TRAY_WORKER_SCRIPT).not.toContain('-gt 127');
    expect(WINDOWS_TRAY_WORKER_SCRIPT).not.toContain('Substring(0, 126)');
  });

  it('wraps icon/tooltip updates in try/catch so a failure never exits the worker', () => {
    const applyBlock = WINDOWS_TRAY_WORKER_SCRIPT.split('function Apply-TrayState')[1]?.split(
      '$script:menu.Add_Opening',
    )[0];
    expect(applyBlock).toBeDefined();
    // Ordering: guard try -> Icon assignment -> Text assignment -> error catch.
    // An uncaught exception here used to bubble to the poll timer's catch and
    // call Application.Exit(), tearing down the tray for the whole session.
    const tryIdx = applyBlock.indexOf('try {');
    const iconIdx = applyBlock.indexOf('$script:notifyIcon.Icon = $script:icons[$iconKey]');
    const textIdx = applyBlock.indexOf('$script:notifyIcon.Text = $tooltip');
    const guardIdx = applyBlock.indexOf('tray icon/tooltip update failed:');
    expect(tryIdx).toBeGreaterThan(-1);
    expect(iconIdx).toBeGreaterThan(tryIdx);
    expect(textIdx).toBeGreaterThan(iconIdx);
    expect(guardIdx).toBeGreaterThan(textIdx);
    // The guard must emit an error event rather than rethrowing.
    const guardLine = applyBlock
      .split('\n')
      .find((line) => line.includes('tray icon/tooltip update failed:'));
    expect(guardLine).toContain("event = 'error'");
  });

  it('wraps the Handle-Command switch dispatch in a per-command try/catch', () => {
    const handleBlock = WINDOWS_TRAY_WORKER_SCRIPT.split('function Handle-Command')[1]?.split(
      'function Process-ConfirmQueue',
    )[0];
    expect(handleBlock).toBeDefined();
    const switchIdx = handleBlock.indexOf('switch ([string]$cmd.op)');
    expect(switchIdx).toBeGreaterThan(-1);
    // The nearest try before the switch must be the command-dispatch guard.
    const tryIdx = handleBlock.lastIndexOf('try {', switchIdx);
    expect(tryIdx).toBeGreaterThan(-1);
    const guardIdx = handleBlock.indexOf("command '$($cmd.op)' failed:");
    expect(guardIdx).toBeGreaterThan(switchIdx);
    // The guard must emit an error event rather than rethrowing.
    const guardLine = handleBlock
      .split('\n')
      .find((line) => line.includes("command '$($cmd.op)' failed:"));
    expect(guardLine).toContain("event = 'error'");
  });
});