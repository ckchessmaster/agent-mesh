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
});