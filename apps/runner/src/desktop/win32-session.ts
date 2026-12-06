import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { RunnerKeepAwakePolicy } from '../config.js';

export interface Win32SessionRequest {
  id: string;
  op: 'set_keep_awake' | 'is_locked' | 'dispose';
  params: Record<string, unknown>;
}

export interface Win32SessionResponse {
  id: string;
  ok: boolean;
  result?: unknown;
  error?: string;
}

export interface Win32SessionTransport {
  send(req: Win32SessionRequest): void;
  onResponse(handler: (res: Win32SessionResponse) => void): () => void;
  onExit(handler: (code: number | null, signal: NodeJS.Signals | null, stderr: string) => void): () => void;
  dispose(): Promise<void>;
}

/**
 * Persistent hidden PowerShell STA worker script that holds a Win32 thread for
 * `SetThreadExecutionState` (since Windows clears execution state when the
 * calling thread exits) and queries `OpenInputDesktop` + `LogonUI` lock state.
 */
export const WIN32_SESSION_WORKER_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public static class AgentMeshWin32Session {
  public const uint ES_CONTINUOUS = 0x80000000;
  public const uint ES_SYSTEM_REQUIRED = 0x00000001;
  public const uint ES_DISPLAY_REQUIRED = 0x00000002;
  public const uint DESKTOP_SWITCHDESKTOP = 0x0100;
  public const int UOI_NAME = 2;

  [DllImport("kernel32.dll")]
  public static extern uint SetThreadExecutionState(uint esFlags);

  [DllImport("user32.dll", SetLastError = true)]
  public static extern IntPtr OpenInputDesktop(uint dwFlags, bool fInherit, uint dwDesiredAccess);

  [DllImport("user32.dll", SetLastError = true)]
  public static extern bool CloseDesktop(IntPtr hDesktop);

  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool GetUserObjectInformationW(IntPtr hObj, int nIndex, IntPtr pvInfo, uint nLength, out uint lpnLengthNeeded);

  public static string GetInputDesktopName() {
    IntPtr hDesk = OpenInputDesktop(0, false, DESKTOP_SWITCHDESKTOP);
    if (hDesk == IntPtr.Zero) {
      return null;
    }
    try {
      uint needed = 0;
      GetUserObjectInformationW(hDesk, UOI_NAME, IntPtr.Zero, 0, out needed);
      if (needed == 0) return "";
      IntPtr buf = Marshal.AllocHGlobal((int)needed);
      try {
        uint outLen = 0;
        if (!GetUserObjectInformationW(hDesk, UOI_NAME, buf, needed, out outLen)) {
          return "";
        }
        return Marshal.PtrToStringUni(buf) ?? "";
      } finally {
        Marshal.FreeHGlobal(buf);
      }
    } finally {
      CloseDesktop(hDesk);
    }
  }
}
"@

function Test-DesktopLocked {
  $deskName = [AgentMeshWin32Session]::GetInputDesktopName()
  if ($null -eq $deskName -or -not [string]::Equals($deskName, 'Default', [System.StringComparison]::OrdinalIgnoreCase)) {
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

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if ([string]::IsNullOrWhiteSpace($line)) { continue }

  $reqId = ''
  try {
    $req = $line | ConvertFrom-Json
    $reqId = [string]$req.id
    $op = [string]$req.op
    $params = $req.params

    $resPayload = $null
    switch ($op) {
      'set_keep_awake' {
        $enabled = [bool]$params.enabled
        $flags = if ($enabled) {
          [AgentMeshWin32Session]::ES_CONTINUOUS -bor [AgentMeshWin32Session]::ES_SYSTEM_REQUIRED -bor [AgentMeshWin32Session]::ES_DISPLAY_REQUIRED
        } else {
          [AgentMeshWin32Session]::ES_CONTINUOUS
        }
        $prev = [AgentMeshWin32Session]::SetThreadExecutionState($flags)
        $resPayload = @{ enabled = $enabled; previousState = [uint32]$prev }
      }
      'is_locked' {
        $locked = Test-DesktopLocked
        $resPayload = @{ locked = [bool]$locked }
      }
      'dispose' {
        [void][AgentMeshWin32Session]::SetThreadExecutionState([AgentMeshWin32Session]::ES_CONTINUOUS)
        $resp = @{ id = $reqId; ok = $true; result = @{ disposed = $true } } | ConvertTo-Json -Compress
        [Console]::Out.WriteLine($resp)
        [Console]::Out.Flush()
        break
      }
      default {
        throw "Unknown session op: $op"
      }
    }

    if ($op -eq 'dispose') { break }
    $resp = @{ id = $reqId; ok = $true; result = $resPayload } | ConvertTo-Json -Compress
    [Console]::Out.WriteLine($resp)
    [Console]::Out.Flush()
  } catch {
    $errResp = @{ id = $reqId; ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress
    [Console]::Out.WriteLine($errResp)
    [Console]::Out.Flush()
  }
}

try {
  [void][AgentMeshWin32Session]::SetThreadExecutionState([AgentMeshWin32Session]::ES_CONTINUOUS)
} catch {}
`;

function encodePowerShellUtf16Base64(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

class PowerShellSessionTransport implements Win32SessionTransport {
  private readonly proc: ChildProcessWithoutNullStreams;
  private readonly responseHandlers = new Set<(res: Win32SessionResponse) => void>();
  private readonly exitHandlers = new Set<
    (code: number | null, signal: NodeJS.Signals | null, stderr: string) => void
  >();
  private stdoutBuf = '';
  private stderrBuf = '';
  private exited = false;

  constructor(powershellBinary = 'powershell.exe') {
    const encoded = encodePowerShellUtf16Base64(WIN32_SESSION_WORKER_SCRIPT);
    this.proc = spawn(
      powershellBinary,
      ['-NoProfile', '-NonInteractive', '-STA', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
      {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      },
    );

    this.proc.stdout.on('data', (chunk: Buffer | string) => {
      this.stdoutBuf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      const lines = this.stdoutBuf.split(/\r?\n/);
      this.stdoutBuf = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed) as Win32SessionResponse;
          for (const handler of this.responseHandlers) {
            handler(parsed);
          }
        } catch {
          // Ignore non-JSON preamble
        }
      }
    });

    this.proc.stderr.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      this.stderrBuf = (this.stderrBuf + text).slice(-4096);
    });

    this.proc.once('exit', (code, signal) => {
      this.exited = true;
      for (const handler of this.exitHandlers) {
        handler(code, signal, this.stderrBuf);
      }
    });
  }

  send(req: Win32SessionRequest): void {
    if (this.exited || !this.proc.stdin.writable) {
      throw new Error('Win32 session worker is not running');
    }
    this.proc.stdin.write(`${JSON.stringify(req)}\n`);
  }

  onResponse(handler: (res: Win32SessionResponse) => void): () => void {
    this.responseHandlers.add(handler);
    return () => {
      this.responseHandlers.delete(handler);
    };
  }

  onExit(
    handler: (code: number | null, signal: NodeJS.Signals | null, stderr: string) => void,
  ): () => void {
    this.exitHandlers.add(handler);
    return () => {
      this.exitHandlers.delete(handler);
    };
  }

  async dispose(): Promise<void> {
    if (this.exited) return;
    try {
      this.proc.stdin.end();
    } catch {
      // ignore
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        if (!this.exited) {
          this.proc.kill('SIGKILL');
        }
        resolve();
      }, 1_500);
      this.proc.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

export function computeShouldKeepAwake(opts: {
  policy: RunnerKeepAwakePolicy;
  acceptingWork: boolean;
  computerUseActive: boolean;
}): boolean {
  switch (opts.policy) {
    case 'always':
      return true;
    case 'accepting_work':
      return opts.acceptingWork;
    case 'computer_use':
      return opts.computerUseActive;
    case 'off':
    default:
      return false;
  }
}

export interface Win32SessionMonitorOptions {
  platform?: NodeJS.Platform;
  transportFactory?: () => Win32SessionTransport;
  requestTimeoutMs?: number;
  powershellBinary?: string;
}

interface PendingSessionReq {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export class Win32SessionMonitor {
  private readonly supported: boolean;
  private readonly transportFactory: () => Win32SessionTransport;
  private readonly requestTimeoutMs: number;
  private transport: Win32SessionTransport | null = null;
  private pending = new Map<string, PendingSessionReq>();
  private unsubs: Array<() => void> = [];
  private currentKeepAwake: boolean | null = null;

  constructor(options: Win32SessionMonitorOptions = {}) {
    const platform = options.platform ?? process.platform;
    this.supported = platform === 'win32' || Boolean(options.transportFactory);
    this.transportFactory =
      options.transportFactory ?? (() => new PowerShellSessionTransport(options.powershellBinary));
    this.requestTimeoutMs = options.requestTimeoutMs ?? 10_000;
  }

  get isSupported(): boolean {
    return this.supported;
  }

  private ensureTransport(): Win32SessionTransport {
    if (this.transport) return this.transport;
    const t = this.transportFactory();
    this.transport = t;
    this.unsubs.push(
      t.onResponse((res) => {
        const pending = this.pending.get(res.id);
        if (!pending) return;
        this.pending.delete(res.id);
        clearTimeout(pending.timer);
        if (res.ok) {
          pending.resolve(res.result);
        } else {
          pending.reject(new Error(res.error || 'Win32 session worker error'));
        }
      }),
      t.onExit((code, signal) => {
        this.cleanupTransportRefs();
        const err = new Error(
          `Win32 session worker exited unexpectedly (code=${code ?? 'null'}, signal=${signal ?? 'null'})`,
        );
        for (const [id, pending] of this.pending.entries()) {
          clearTimeout(pending.timer);
          this.pending.delete(id);
          pending.reject(err);
        }
      }),
    );
    return t;
  }

  private cleanupTransportRefs(): void {
    for (const unsub of this.unsubs) {
      unsub();
    }
    this.unsubs = [];
    this.transport = null;
    this.currentKeepAwake = null;
  }

  private async request<T>(op: Win32SessionRequest['op'], params: Record<string, unknown>): Promise<T> {
    const transport = this.ensureTransport();
    const id = randomUUID();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Win32 session op "${op}" timed out after ${this.requestTimeoutMs}ms`));
      }, this.requestTimeoutMs);

      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });

      try {
        transport.send({ id, op, params });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async setKeepAwake(enabled: boolean): Promise<void> {
    if (!this.supported) return;
    if (this.currentKeepAwake === enabled) return;
    await this.request('set_keep_awake', { enabled });
    this.currentKeepAwake = enabled;
  }

  async isDesktopLocked(): Promise<boolean> {
    if (!this.supported) return false;
    const res = await this.request<{ locked?: boolean }>('is_locked', {});
    return Boolean(res?.locked);
  }

  async dispose(): Promise<void> {
    if (!this.transport) {
      this.currentKeepAwake = null;
      return;
    }
    const t = this.transport;
    try {
      await this.request('dispose', {});
    } catch {
      // Best effort
    }
    this.cleanupTransportRefs();
    await t.dispose();
  }
}
