import { useCallback, useEffect, useRef, useState } from 'react';
import type { HarnessType } from '@agentmesh/shared';
import {
  Check,
  Copy,
  CornerDownLeft,
  ExternalLink,
  Loader2,
  RotateCcw,
  Send,
  ShieldAlert,
  Square,
  Terminal,
  X,
} from 'lucide-react';
import { apiClient } from '../api/client';

export const MAX_CLI_LOGIN_BUFFER_CHARS = 64_000;

export type CliLoginConnectionStatus = 'connecting' | 'running' | 'exited' | 'error';

export type CliLoginServerFrame =
  | { type: 'output'; data: string }
  | { type: 'exit'; exitCode?: number | null; signal?: string | null }
  | { type: 'error'; message: string };

export interface CliLoginHints {
  urls: string[];
  deviceCodes: string[];
}

export interface CliLoginModalInitialState {
  status?: CliLoginConnectionStatus;
  output?: string;
  exitCode?: number | null;
  exitSignal?: string | null;
  errorMessage?: string | null;
  detectedUrls?: string[];
  detectedCodes?: string[];
}

export interface CliLoginModalProps {
  harness: HarnessType;
  cliProfile?: string;
  onClose: () => void;
  onCompleted: () => void;
  /** Optional initial display state (primarily for SSR/tests). */
  initialState?: CliLoginModalInitialState;
}

const HARNESS_DISPLAY_NAMES: Record<HarnessType, string> = {
  agy: 'Antigravity (agy)',
  copilot: 'GitHub Copilot (copilot)',
  claude: 'Claude Code (claude)',
  codex: 'OpenAI Codex (codex)',
};

const OSC_PATTERN = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;
const CSI_PATTERN = /\u001b\[[0-?]*[ -/]*[@-~]/g;
const ESC_TWO_BYTE_PATTERN = /\u001b[@-Z\\-_]/g;
const CONTROL_CHARS_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

export function stripAnsi(input: string): string {
  return input
    .replace(OSC_PATTERN, '')
    .replace(CSI_PATTERN, '')
    .replace(ESC_TWO_BYTE_PATTERN, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(CONTROL_CHARS_PATTERN, '');
}

export function appendTerminalOutput(
  current: string,
  chunk: string,
  maxChars = MAX_CLI_LOGIN_BUFFER_CHARS,
): string {
  const combined = current + chunk;
  if (combined.length <= maxChars) return combined;
  return combined.slice(-maxChars);
}

function trimUrlTrailingPunctuation(raw: string): string {
  let url = raw.replace(/[.,;:!?'"`]+$/, '');
  while (url.endsWith(')') && (url.match(/\(/g)?.length ?? 0) < (url.match(/\)/g)?.length ?? 0)) {
    url = url.slice(0, -1);
  }
  while (url.endsWith(']') && (url.match(/\[/g)?.length ?? 0) < (url.match(/\]/g)?.length ?? 0)) {
    url = url.slice(0, -1);
  }
  return url;
}

export function extractLoginHints(text: string): CliLoginHints {
  const urls: string[] = [];
  const seenUrls = new Set<string>();
  const urlRegex = /https:\/\/[^\s"'<>]+/g;

  let match: RegExpExecArray | null;
  while ((match = urlRegex.exec(text)) !== null) {
    const cleaned = trimUrlTrailingPunctuation(match[0]);
    if (cleaned.length > 'https://'.length && !seenUrls.has(cleaned)) {
      seenUrls.add(cleaned);
      urls.push(cleaned);
    }
  }

  // Remove URLs before scanning for device codes so URL path/query segments never false-match.
  const textWithoutUrls = text.replace(urlRegex, ' ');
  const deviceCodes: string[] = [];
  const seenCodes = new Set<string>();
  const codeRegex = /(?<![A-Za-z0-9-])([A-Z0-9]{4}-[A-Z0-9]{4}(?:-[A-Z0-9]{4})?)(?![A-Za-z0-9-])/g;

  while ((match = codeRegex.exec(textWithoutUrls)) !== null) {
    const code = match[1]!;
    if (!seenCodes.has(code)) {
      seenCodes.add(code);
      deviceCodes.push(code);
    }
  }

  return { urls, deviceCodes };
}

export function parseCliLoginServerFrame(raw: string): CliLoginServerFrame | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed['type'] === 'output' && typeof parsed['data'] === 'string') {
      return { type: 'output', data: parsed['data'] };
    }
    if (parsed['type'] === 'exit') {
      return {
        type: 'exit',
        exitCode: typeof parsed['exitCode'] === 'number' ? parsed['exitCode'] : null,
        signal: typeof parsed['signal'] === 'string' ? parsed['signal'] : null,
      };
    }
    if (parsed['type'] === 'error' && typeof parsed['message'] === 'string') {
      return { type: 'error', message: parsed['message'] };
    }
    return null;
  } catch {
    return null;
  }
}

export function formatCliLoginStatusLabel(
  status: CliLoginConnectionStatus,
  exitCode: number | null,
  exitSignal: string | null,
): string {
  switch (status) {
    case 'connecting':
      return 'Connecting...';
    case 'running':
      return 'Interactive session running';
    case 'exited':
      if (exitCode !== null) return `Exited (code ${exitCode})`;
      if (exitSignal) return `Exited (${exitSignal})`;
      return 'Exited (code 0)';
    case 'error':
      return 'Connection error';
  }
}

function mergeUnique(prev: string[], next: string[]): string[] {
  if (next.length === 0) return prev;
  const existing = new Set(prev);
  const additions = next.filter((item) => !existing.has(item));
  return additions.length > 0 ? [...prev, ...additions] : prev;
}

function mergeUniqueUrls(prev: string[], next: string[]): string[] {
  if (next.length === 0) return prev;
  const merged = [...prev];
  let changed = false;
  for (const url of next) {
    if (merged.some((existing) => existing === url || existing.startsWith(url))) {
      continue;
    }
    const prefixIdx = merged.findIndex((existing) => url.startsWith(existing));
    if (prefixIdx !== -1) {
      merged[prefixIdx] = url;
      changed = true;
    } else {
      merged.push(url);
      changed = true;
    }
  }
  return changed ? merged : prev;
}

export function CliLoginModal({
  harness,
  cliProfile,
  onClose,
  onCompleted,
  initialState,
}: CliLoginModalProps) {
  const initialHints = initialState?.output ? extractLoginHints(stripAnsi(initialState.output)) : null;

  const [status, setStatus] = useState<CliLoginConnectionStatus>(
    initialState?.status ?? 'connecting',
  );
  const [output, setOutput] = useState<string>(
    initialState?.output ? stripAnsi(initialState.output) : '',
  );
  const [exitCode, setExitCode] = useState<number | null>(initialState?.exitCode ?? null);
  const [exitSignal, setExitSignal] = useState<string | null>(initialState?.exitSignal ?? null);
  const [errorMessage, setErrorMessage] = useState<string | null>(
    initialState?.errorMessage ?? null,
  );
  const [detectedUrls, setDetectedUrls] = useState<string[]>(
    initialState?.detectedUrls ?? initialHints?.urls ?? [],
  );
  const [detectedCodes, setDetectedCodes] = useState<string[]>(
    initialState?.detectedCodes ?? initialHints?.deviceCodes ?? [],
  );
  const [inputText, setInputText] = useState('');
  const [copiedCode, setCopiedCode] = useState<string | null>(null);
  const [sessionNonce, setSessionNonce] = useState(0);

  const wsRef = useRef<WebSocket | null>(null);
  const terminalRef = useRef<HTMLPreElement | null>(null);
  const outputBufferRef = useRef<string>(
    initialState?.output ? stripAnsi(initialState.output) : '',
  );
  const statusRef = useRef<CliLoginConnectionStatus>(status);
  statusRef.current = status;

  const closeCurrentSocket = useCallback(() => {
    const ws = wsRef.current;
    wsRef.current = null;
    if (!ws) return;
    if (ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify({ type: 'close' }));
      } catch {
        // ignore send errors during teardown
      }
    }
    try {
      ws.close();
    } catch {
      // ignore close errors
    }
  }, []);

  useEffect(() => {
    let active = true;
    outputBufferRef.current = '';
    setStatus('connecting');
    setOutput('');
    setExitCode(null);
    setExitSignal(null);
    setErrorMessage(null);
    setDetectedUrls([]);
    setDetectedCodes([]);

    if (typeof WebSocket === 'undefined') {
      setStatus('error');
      setErrorMessage('WebSocket is not supported in this browser.');
      return;
    }

    const wsUrl = apiClient.getCliLoginWsUrl({
      harness,
      cliProfile,
      cols: 120,
      rows: 32,
    });

    const ws = new WebSocket(wsUrl);
    wsRef.current = ws;

    ws.onopen = () => {
      if (!active) return;
      setStatus('running');
    };

    ws.onmessage = (event) => {
      if (!active) return;
      const raw = typeof event.data === 'string' ? event.data : '';
      const frame = parseCliLoginServerFrame(raw);
      if (!frame) return;

      if (frame.type === 'output') {
        const cleaned = stripAnsi(frame.data);
        const next = appendTerminalOutput(outputBufferRef.current, cleaned);
        outputBufferRef.current = next;
        setOutput(next);

        const hints = extractLoginHints(next);
        if (hints.urls.length > 0) {
          setDetectedUrls((prevUrls) => mergeUniqueUrls(prevUrls, hints.urls));
        }
        if (hints.deviceCodes.length > 0) {
          setDetectedCodes((prevCodes) => mergeUnique(prevCodes, hints.deviceCodes));
        }
      } else if (frame.type === 'exit') {
        setExitCode(frame.exitCode ?? 0);
        setExitSignal(frame.signal ?? null);
        setStatus('exited');
      } else if (frame.type === 'error') {
        setErrorMessage(frame.message);
        setStatus('error');
      }
    };

    ws.onerror = () => {
      if (!active) return;
      if (statusRef.current !== 'exited') {
        setErrorMessage((prev) => prev ?? 'WebSocket connection failed');
        setStatus('error');
      }
    };

    ws.onclose = (ev) => {
      if (!active) return;
      if (wsRef.current === ws) {
        wsRef.current = null;
      }
      if (statusRef.current === 'connecting' || statusRef.current === 'running') {
        if (ev.code === 1000) {
          setStatus('exited');
        } else {
          setErrorMessage((prev) => prev ?? (ev.reason || `Connection closed (${ev.code})`));
          setStatus('error');
        }
      }
    };

    return () => {
      active = false;
      if (wsRef.current === ws) {
        wsRef.current = null;
      }
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(JSON.stringify({ type: 'close' }));
        } catch {
          // ignore
        }
      }
      try {
        ws.close();
      } catch {
        // ignore
      }
    };
  }, [harness, cliProfile, sessionNonce]);

  useEffect(() => {
    const el = terminalRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [output]);

  const sendInput = useCallback((data: string) => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({ type: 'input', data }));
  }, []);

  const handleSubmitInput = (e: React.FormEvent) => {
    e.preventDefault();
    sendInput(`${inputText}\r`);
    setInputText('');
  };

  const handleCopyCode = async (code: string) => {
    try {
      await navigator.clipboard?.writeText(code);
      setCopiedCode(code);
      window.setTimeout(() => {
        setCopiedCode((prev) => (prev === code ? null : prev));
      }, 2000);
    } catch {
      // ignore clipboard restrictions
    }
  };

  const handleRestart = () => {
    closeCurrentSocket();
    setSessionNonce((n) => n + 1);
  };

  const handleClose = () => {
    closeCurrentSocket();
    onClose();
  };

  const handleDone = () => {
    closeCurrentSocket();
    onCompleted();
  };

  const statusLabel = formatCliLoginStatusLabel(status, exitCode, exitSignal);
  const statusPillStyle =
    status === 'running'
      ? 'border-indigo-500/35 bg-indigo-500/15 text-indigo-300'
      : status === 'exited' && (exitCode === 0 || exitCode === null)
        ? 'border-emerald-500/35 bg-emerald-500/15 text-emerald-400'
        : status === 'exited' || status === 'error'
          ? 'border-rose-500/35 bg-rose-500/15 text-rose-400'
          : 'border-amber-500/35 bg-amber-500/15 text-amber-300';

  const canSendInput = status === 'running';

  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/75 p-3 backdrop-blur-xs sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label={`CLI Sign In: ${harness}`}
    >
      <div className="flex max-h-[92vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-surface)] shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-4 py-3 sm:px-5">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-indigo-500/15 text-indigo-400">
              <Terminal className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <h3 className="truncate text-sm font-semibold text-[var(--text-primary)]">
                Sign in to {HARNESS_DISPLAY_NAMES[harness]}
              </h3>
              <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
                <span
                  className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-semibold ${statusPillStyle}`}
                >
                  {status === 'connecting' && <Loader2 className="h-2.5 w-2.5 animate-spin" />}
                  {statusLabel}
                </span>
                {cliProfile?.trim() && (
                  <span className="rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                    profile: {cliProfile.trim()}
                  </span>
                )}
              </div>
            </div>
          </div>

          <button
            type="button"
            onClick={handleClose}
            aria-label="Close CLI login modal"
            className="rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body */}
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4 sm:p-5">
          {errorMessage && (
            <div className="flex items-center gap-2 rounded-xl border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-400">
              <ShieldAlert className="h-4 w-4 shrink-0" />
              <span className="break-words">{errorMessage}</span>
            </div>
          )}

          {/* Detected OAuth URLs & Device Codes Action Banner */}
          {(detectedUrls.length > 0 || detectedCodes.length > 0) && (
            <div className="space-y-2.5 rounded-xl border border-indigo-500/35 bg-indigo-500/10 p-3">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-indigo-300">
                Action Required — Sign-In Link &amp; Code Detected
              </div>

              {detectedCodes.length > 0 && (
                <div className="flex flex-wrap items-center gap-2">
                  {detectedCodes.map((code) => (
                    <div
                      key={code}
                      className="inline-flex items-center gap-2 rounded-xl border border-indigo-400/40 bg-[var(--bg-surface)] px-3 py-1.5"
                    >
                      <span className="text-[11px] text-[var(--text-secondary)]">Code:</span>
                      <span className="font-mono text-sm font-bold tracking-wider text-[var(--text-primary)]">
                        {code}
                      </span>
                      <button
                        type="button"
                        onClick={() => void handleCopyCode(code)}
                        className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-2 py-1 text-[11px] font-medium text-white transition hover:bg-indigo-500"
                      >
                        {copiedCode === code ? (
                          <>
                            <Check className="h-3 w-3" />
                            Copied
                          </>
                        ) : (
                          <>
                            <Copy className="h-3 w-3" />
                            Copy
                          </>
                        )}
                      </button>
                    </div>
                  ))}
                </div>
              )}

              {detectedUrls.length > 0 && (
                <div className="flex flex-col gap-1.5">
                  {detectedUrls.map((url) => (
                    <a
                      key={url}
                      href={url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center justify-between gap-2 rounded-xl border border-indigo-400/35 bg-[var(--bg-surface)] px-3 py-2 text-xs font-medium text-indigo-300 transition hover:bg-indigo-500/20"
                    >
                      <span className="truncate font-mono">{url}</span>
                      <span className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-indigo-600 px-2 py-1 text-[11px] font-semibold text-white">
                        Open
                        <ExternalLink className="h-3 w-3" />
                      </span>
                    </a>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Scrollable Monospace Terminal */}
          <pre
            ref={terminalRef}
            className="min-h-[220px] max-h-[42vh] flex-1 overflow-auto whitespace-pre-wrap break-words rounded-xl border border-[var(--border-subtle)] bg-zinc-950 p-3 font-mono text-[12px] leading-relaxed text-zinc-100"
          >
            {output ||
              (status === 'connecting'
                ? 'Starting interactive CLI login session on runner...'
                : 'Waiting for CLI output...')}
          </pre>

          {/* Interactive Input Bar */}
          <form onSubmit={handleSubmitInput} className="space-y-2">
            <div className="flex items-center gap-2">
              <input
                type="text"
                value={inputText}
                onChange={(e) => setInputText(e.target.value)}
                disabled={!canSendInput}
                placeholder="Paste OAuth callback URL/code or type response..."
                className="min-w-0 flex-1 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 font-mono text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] disabled:opacity-50"
              />
              <button
                type="submit"
                disabled={!canSendInput}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-indigo-600 px-3.5 py-2 text-xs font-semibold text-white transition hover:bg-indigo-500 disabled:opacity-50"
              >
                <Send className="h-3.5 w-3.5" />
                Send
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <span className="mr-1 text-[11px] text-[var(--text-muted)]">Quick keys:</span>
              <button
                type="button"
                disabled={!canSendInput}
                onClick={() => sendInput('\r')}
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-subtle)] disabled:opacity-40"
              >
                <CornerDownLeft className="h-3 w-3" />
                Enter
              </button>
              <button
                type="button"
                disabled={!canSendInput}
                onClick={() => sendInput('y\r')}
                className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-subtle)] disabled:opacity-40"
              >
                Yes (y)
              </button>
              <button
                type="button"
                disabled={!canSendInput}
                onClick={() => sendInput('\x03')}
                className="inline-flex items-center gap-1 rounded-lg border border-rose-500/35 bg-rose-500/10 px-2.5 py-1 text-[11px] font-medium text-rose-400 transition hover:bg-rose-500/20 disabled:opacity-40"
              >
                <Square className="h-2.5 w-2.5 fill-current" />
                Ctrl+C
              </button>
            </div>
          </form>
        </div>

        {/* Footer */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 px-4 py-3 sm:px-5">
          <button
            type="button"
            onClick={handleRestart}
            className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-elevated)]"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            Restart
          </button>

          <button
            type="button"
            onClick={handleDone}
            className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-600 px-4 py-1.5 text-xs font-semibold text-white transition hover:bg-emerald-500"
          >
            <Check className="h-3.5 w-3.5" />
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
