import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import {
  PowerShellTrayTransport,
  WINDOWS_TRAY_WORKER_SCRIPT,
} from './powershell-tray-script.js';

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
 * 4. stdin is read by a dedicated C# background thread (AgentMeshTray.StdinReader)
 *    feeding a ConcurrentQueue that the WinForms timer drains non-blockingly.
 *    [Console]::In.ReadLineAsync() in PS 5.1 blocks the calling thread
 *    synchronously inside NtReadFile; calling it on the STA UI thread froze
 *    the message pump between stdin lines so right-click / double-click on the
 *    tray icon did nothing (#293).
 */

const TYPE_DEF_REGEX = /Add-Type -TypeDefinition @'\r?\n([\s\S]*?)\r?\n'@/;

function extractTypeDefinition(): string {
  const match = WINDOWS_TRAY_WORKER_SCRIPT.match(TYPE_DEF_REGEX);
  if (!match) {
    throw new Error('Add-Type -TypeDefinition block not found in tray worker script');
  }
  return match[1];
}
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

  it('casts deferred UI actions to System.Action so BeginInvoke binds in PS 5.1', () => {
    // PS 5.1 cannot convert a bare ScriptBlock to System.Delegate, so
    // BeginInvoke($Action) always threw "Cannot find an overload" and the
    // swallowing catch silently killed every deferred action: confirm
    // dialogs never appeared (Quit/Restart with active turns hung forever)
    // and the dispose command never exited the worker. The cast to the
    // concrete System.Action delegate type is what makes the binder work.
    expect(WINDOWS_TRAY_WORKER_SCRIPT).toContain(
      '[void]$script:invoker.BeginInvoke([System.Action]$Action)',
    );
    // Executable lines must not pass the bare ScriptBlock (comments may
    // explain the removed call).
    const codeLines = WINDOWS_TRAY_WORKER_SCRIPT.split('\n').filter(
      (line) => !line.trimStart().startsWith('#'),
    );
    expect(codeLines.some((line) => line.includes('BeginInvoke($Action)'))).toBe(false);
  });

  it('reads stdin on a dedicated background thread, never on the STA UI thread', () => {
    // Regression (#293): in PS 5.1, [Console]::In is a SyncTextReader whose
    // async read method blocks the calling thread synchronously inside
    // NtReadFile. Invoking it on the WinForms STA UI thread froze the message
    // pump between stdin lines, so right-click / double-click on the tray
    // icon did nothing. The stdin read must live on a dedicated background
    // thread (StdinReader) feeding a lock-free queue drained by the timer.
    expect(WINDOWS_TRAY_WORKER_SCRIPT).not.toContain('[Console]::In.ReadLineAsync()');
    expect(WINDOWS_TRAY_WORKER_SCRIPT).not.toContain('[System.Threading.Tasks.Task]::Run');
    expect(WINDOWS_TRAY_WORKER_SCRIPT).not.toContain('$script:readTask');
    expect(WINDOWS_TRAY_WORKER_SCRIPT).toContain('class StdinReader');
    expect(WINDOWS_TRAY_WORKER_SCRIPT).toContain('thread.IsBackground = true;');
    expect(WINDOWS_TRAY_WORKER_SCRIPT).toContain('ConcurrentQueue<string>');
    expect(WINDOWS_TRAY_WORKER_SCRIPT).toContain('Console.OpenStandardInput()');
    expect(WINDOWS_TRAY_WORKER_SCRIPT).toContain('New-Object AgentMeshTray.StdinReader');
    expect(WINDOWS_TRAY_WORKER_SCRIPT).toContain('System.Windows.Forms.Timer');
  });

  it('drains the stdin queue non-blockingly in the timer tick and exits on EOF', () => {
    const tickBlock = WINDOWS_TRAY_WORKER_SCRIPT.split('$script:pollTimer.Add_Tick({')[1]?.split(
      '$script:pollTimer.Start()',
    )[0];
    expect(tickBlock).toBeDefined();
    // The tick must only ever poll the lock-free queue — never block.
    expect(tickBlock).toContain('while ($script:stdinReader.TryDequeue([ref]$line))');
    expect(tickBlock).toContain('Handle-Command $trimmed');
    expect(tickBlock).not.toContain('ReadLine');
    // EOF (stdin closed by the runner) tears the worker down; a reader error
    // is reported as an error event first.
    expect(tickBlock).toContain('$script:stdinReader.Eof');
    expect(tickBlock).toContain("event = 'error'; message = \"stdin reader failed:");
    expect(tickBlock).toContain('[System.Windows.Forms.Application]::Exit()');
    // The reader thread must be started before the timer begins polling.
    const startIdx = WINDOWS_TRAY_WORKER_SCRIPT.indexOf('$script:stdinReader.Start()');
    const timerStartIdx = WINDOWS_TRAY_WORKER_SCRIPT.indexOf('$script:pollTimer.Start()');
    expect(startIdx).toBeGreaterThan(-1);
    expect(timerStartIdx).toBeGreaterThan(startIdx);
  });

  it('keeps the Add-Type C# source compatible with the PS 5.1 (C# 5) compiler', () => {
    // PS 5.1 Add-Type compiles with the legacy CodeDom C# 5 provider: no
    // string interpolation ($"..."), no null-conditional (?.), and no
    // expression-bodied members.
    const csharp = extractTypeDefinition();
    expect(csharp).not.toContain('$"');
    expect(csharp).not.toContain('?.');
    expect(csharp).toContain('namespace AgentMeshTray');
    expect(csharp).toContain('public static class NativeMethods');
    expect(csharp).toContain('public class StdinReader');
    // Both classes must ship in the single TypeDefinition compilation.
    expect(WINDOWS_TRAY_WORKER_SCRIPT).not.toContain('-MemberDefinition');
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

describe('PowerShellTrayTransport', () => {
  it('attaches an error listener to child.stdin at spawn time (async EPIPE cannot crash the runner)', async () => {
    // Regression (PR #292 lesson): an 'error' event emitted on a stream with
    // no listener is rethrown as an uncaught exception. When the tray worker
    // exits mid-write, the stdin pipe can surface an async EPIPE that would
    // otherwise take down the runner daemon.
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentmesh-tray-transport-'));
    const stdin = new PassThrough();
    const child = Object.assign(new EventEmitter(), {
      stdin,
      stdout: null,
      stderr: null,
      killed: false,
      kill: () => true,
    });
    const transport = new PowerShellTrayTransport({
      tempDir,
      spawnImpl: (() => child) as unknown as typeof spawn,
    });

    await transport.start({ onEvent: () => {} });

    expect(stdin.listenerCount('error')).toBeGreaterThan(0);
    const epipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
    expect(() => stdin.emit('error', epipe)).not.toThrow();

    await transport.dispose(50);
    await fs.rm(tempDir, { recursive: true, force: true });
  });
});

describe.runIf(process.platform === 'win32')(
  'AgentMeshTray.StdinReader live PowerShell 5.1 smoke test',
  () => {
    it('compiles, dequeues a UTF-8 line without blocking the caller, and reports EOF', async () => {
      const csharp = extractTypeDefinition();

      const harness = [
        "$ErrorActionPreference = 'Stop'",
        'try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}',
        "Add-Type -TypeDefinition @'",
        csharp,
        "'@",
        '$reader = New-Object AgentMeshTray.StdinReader',
        '$startSw = [System.Diagnostics.Stopwatch]::StartNew()',
        '$reader.Start()',
        '$startSw.Stop()',
        '$dequeueSw = [System.Diagnostics.Stopwatch]::StartNew()',
        '$line = $null',
        '$immediate = $reader.TryDequeue([ref]$line)',
        '$dequeueSw.Stop()',
        "Write-Output ('start_ms=' + $startSw.ElapsedMilliseconds)",
        "Write-Output ('dequeue_ms=' + $dequeueSw.ElapsedMilliseconds + ' immediate=' + $immediate)",
        '$deadline = (Get-Date).AddSeconds(5)',
        '$received = $false',
        'while ((Get-Date) -lt $deadline) {',
        '  if ($reader.TryDequeue([ref]$line)) {',
        "    Write-Output ('line=' + $line)",
        '    $received = $true',
        '    break',
        '  }',
        '  Start-Sleep -Milliseconds 25',
        '}',
        "if (-not $received) { Write-Output 'line=TIMEOUT'; exit 1 }",
        '$deadline = (Get-Date).AddSeconds(5)',
        'while (-not $reader.Eof -and (Get-Date) -lt $deadline) {',
        '  Start-Sleep -Milliseconds 25',
        '}',
        "Write-Output ('eof=' + $reader.Eof + ' error=[' + $reader.Error + ']')",
      ].join('\n');

      const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentmesh-stdin-reader-'));
      const scriptPath = path.join(tempDir, 'stdin-reader-smoke.ps1');
      await fs.writeFile(scriptPath, harness, 'utf8');

      const child = spawn(
        'powershell.exe',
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
          // The vitest host-env sandbox relocates HOME/USERPROFILE, which can
          // make PowerShell 5.1 fall back to writing its ModuleAnalysisCache
          // relative to the working directory (apps/runner) instead of the
          // user profile. Run the child from the test's own temp dir (removed
          // in the finally block) so any such artifact lands there, not in
          // the repo tree.
          cwd: tempDir,
        },
      );
      child.stdin?.on('error', () => {});

      const payload = {
        op: 'update_state',
        state: { tooltip: 'AgentMesh — busy ✓', iconState: 'busy' },
      };
      const payloadLine = JSON.stringify(payload);

      let stdoutText = '';
      let stderrText = '';
      let stdinWritten = false;
      let stdinEnded = false;

      const exitCode = await new Promise<number | null>((resolve, reject) => {
        const timeout = setTimeout(() => {
          child.kill();
          reject(new Error('StdinReader smoke test timed out after 60s'));
        }, 60_000);
        child.stdout?.on('data', (chunk: Buffer) => {
          stdoutText += chunk.toString('utf8');
          if (!stdinWritten && stdoutText.includes('dequeue_ms=')) {
            // The worker confirmed TryDequeue returned immediately while
            // stdin was open and silent; now send a UTF-8 JSON line.
            stdinWritten = true;
            child.stdin?.write(`${payloadLine}\n`, 'utf8');
          }
          if (!stdinEnded && stdinWritten && stdoutText.includes('line={')) {
            // The worker echoed the line intact; close stdin to trigger EOF.
            stdinEnded = true;
            child.stdin?.end();
          }
        });
        child.stderr?.on('data', (chunk: Buffer) => {
          stderrText += chunk.toString('utf8');
        });
        child.once('error', (err) => {
          clearTimeout(timeout);
          reject(err);
        });
        child.once('exit', (code) => {
          clearTimeout(timeout);
          resolve(code);
        });
      });

      try {
        if (exitCode !== 0) {
          throw new Error(
            `StdinReader smoke test exited with code ${exitCode}: ${stderrText.trim()}`,
          );
        }
        const startMs = Number(/start_ms=(\d+)/.exec(stdoutText)?.[1]);
        const dequeueMs = Number(/dequeue_ms=(\d+)/.exec(stdoutText)?.[1]);
        const immediate = /immediate=(True|False)/.exec(stdoutText)?.[1];
        const echoed = /line=(\{.*\})/.exec(stdoutText)?.[1];
        const eof = /eof=(True|False)/.exec(stdoutText)?.[1];
        const readerError = /error=\[([^\]]*)\]/.exec(stdoutText)?.[1];

        // Start() must hand off to the background thread and return at once.
        expect(startMs, 'StdinReader.Start() must return immediately').toBeLessThan(100);
        // TryDequeue must never block, even while stdin is open and silent —
        // this is the exact call site that used to deadlock the STA UI thread.
        expect(dequeueMs, 'TryDequeue must not block while stdin is open and silent').toBeLessThan(
          100,
        );
        expect(immediate).toBe('False');
        // The UTF-8 JSON line (with non-ASCII characters) must survive the
        // OpenStandardInput + UTF8Encoding(false) decode path intact.
        expect(echoed, 'UTF-8 JSON line must be dequeued intact').toBeDefined();
        expect(JSON.parse(echoed!)).toEqual(payload);
        // Closing stdin must surface as Eof without a reader error.
        expect(eof).toBe('True');
        expect(readerError).toBe('');
      } finally {
        if (child.exitCode === null && !child.killed) {
          child.kill();
        }
        await fs.rm(tempDir, { recursive: true, force: true });
      }
    }, 90_000);
  },
);