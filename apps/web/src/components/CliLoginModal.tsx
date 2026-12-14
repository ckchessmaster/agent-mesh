import { useCallback, useEffect, useRef, useState } from 'react';
import type { HarnessType } from '@agentmesh/shared';
import '@xterm/xterm/css/xterm.css';
import {
  AlignLeft,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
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
  harness?: HarnessType;
  target?: 'harness' | 'companion';
  companionId?: string;
  companionName?: string;
  cliProfile?: string;
  runnerId?: string;
  reauthenticate?: boolean;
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

const OSC_HYPERLINK_PATTERN = /\u001b\]8;[^;\u0007\u001b]*;(https:\/\/[^\u0007\u001b]+)(?:\u0007|\u001b\\)/g;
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

export function hasVisibleTerminalOutput(input: string): boolean {
  return stripAnsi(input).trim().length > 0;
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

function isInformationalUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    const pathname = parsed.pathname.toLowerCase();
    if (host === 'policies.google.com' || host === 'docs.github.com') {
      return true;
    }
    if (/\/(terms|privacy|legal|tos)(\/|$)/i.test(pathname) && !parsed.search) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Reassembles long URLs that a terminal UI wrapped across adjacent lines
 * (stripping leading spaces and box-drawing borders from continuation lines).
 */
function stitchWrappedUrls(strippedText: string): string {
  const lines = strippedText.split('\n');
  const out: string[] = [];
  const urlContLineRe = /^[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+$/;

  for (let i = 0; i < lines.length; i += 1) {
    let line = lines[i]!;
    if (/https:\/\/[^\s"'<>]+$/.test(line.trimEnd())) {
      line = line.trimEnd();
      while (i + 1 < lines.length) {
        const nextTrimmed = lines[i + 1]!
          .replace(/^[\s│┃║]+/, '')
          .replace(/[\s│┃║]+$/, '');
        if (
          nextTrimmed.length > 0 &&
          !nextTrimmed.startsWith('http://') &&
          !nextTrimmed.startsWith('https://') &&
          urlContLineRe.test(nextTrimmed) &&
          // Avoid stitching ordinary single words (like "Continue") onto a clean short URL
          (/[=&%_/?#]/.test(nextTrimmed) || line.length >= 60)
        ) {
          line += nextTrimmed;
          i += 1;
        } else {
          break;
        }
      }
    }
    out.push(line);
  }

  return out.join('\n');
}

export function extractLoginHints(rawText: string): CliLoginHints {
  // 1. Extract full unwrapped OSC 8 hyperlinks directly from raw PTY output first
  //    (e.g. Bubbletea / agy emits the complete Google OAuth URL in OSC 8 while visually wrapping text).
  let urls: string[] = [];
  let match: RegExpExecArray | null;
  OSC_HYPERLINK_PATTERN.lastIndex = 0;
  while ((match = OSC_HYPERLINK_PATTERN.exec(rawText)) !== null) {
    const cleaned = trimUrlTrailingPunctuation(match[1]!);
    if (cleaned.length > 'https://'.length && !isInformationalUrl(cleaned)) {
      urls = mergeUniqueUrls(urls, [cleaned]);
    }
  }

  // 2. Strip ANSI and stitch hard-wrapped plain URLs for CLIs that don't emit OSC 8.
  const stripped = stripAnsi(rawText);
  const stitched = stitchWrappedUrls(stripped);
  const urlRegex = /https:\/\/[^\s"'<>│┃║]+/g;

  while ((match = urlRegex.exec(stitched)) !== null) {
    const cleaned = trimUrlTrailingPunctuation(match[0]);
    if (cleaned.length > 'https://'.length && !isInformationalUrl(cleaned)) {
      urls = mergeUniqueUrls(urls, [cleaned]);
    }
  }

  // Remove URLs before scanning for device codes so URL path/query segments never false-match.
  const textWithoutUrls = stitched.replace(urlRegex, ' ');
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
  target = 'harness',
  companionId,
  companionName,
  cliProfile,
  runnerId,
  reauthenticate,
  onClose,
  onCompleted,
  initialState,
}: CliLoginModalProps) {
  const initialHints = initialState?.output ? extractLoginHints(initialState.output) : null;

  const [status, setStatus] = useState<CliLoginConnectionStatus>(
    initialState?.status ?? 'connecting',
  );
  const [fallbackOutput, setFallbackOutput] = useState<string>(
    initialState?.output ? stripAnsi(initialState.output) : '',
  );
  const [hasOutput, setHasOutput] = useState<boolean>(
    initialState?.output ? hasVisibleTerminalOutput(initialState.output) : false,
  );
  const [receivedBytes, setReceivedBytes] = useState<number>(initialState?.output?.length ?? 0);
  const [xtermMountPhase, setXtermMountPhase] = useState<'loading' | 'ready' | 'fallback'>(
    'loading',
  );
  const [viewMode, setViewMode] = useState<'terminal' | 'plain'>('terminal');
  const xtermReady = xtermMountPhase === 'ready';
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
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [sessionNonce, setSessionNonce] = useState(0);

  const wsRef = useRef<WebSocket | null>(null);
  const xtermHostRef = useRef<HTMLDivElement | null>(null);
  const xtermInstanceRef = useRef<{
    write: (data: string) => void;
    clear: () => void;
    reset: () => void;
    focus: () => void;
    refresh: (start: number, end: number) => void;
    dispose: () => void;
    cols: number;
    rows: number;
  } | null>(null);
  const fitAddonRef = useRef<{ fit: () => void } | null>(null);
  const pendingWritesRef = useRef<string[]>([]);
  const rawBufferRef = useRef<string>(initialState?.output ?? '');
  const fallbackPreRef = useRef<HTMLPreElement | null>(null);
  const statusRef = useRef<CliLoginConnectionStatus>(status);
  statusRef.current = status;

  const sendInput = useCallback((data: string) => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({ type: 'input', data }));
  }, []);

  const sendResize = useCallback((cols: number, rows: number) => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    if (cols > 0 && rows > 0) {
      ws.send(JSON.stringify({ type: 'resize', cols, rows }));
    }
  }, []);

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

  // Mount real xterm.js terminal in the browser so full-screen Bubbletea/Ink TUIs
  // (agy, claude, copilot, codex) render colors, alt-screen, cursor moves, and native keys.
  useEffect(() => {
    if (typeof window === 'undefined' || !xtermHostRef.current) {
      setXtermMountPhase('fallback');
      return;
    }
    let disposed = false;
    let resizeObserver: ResizeObserver | null = null;
    let rafId: number | null = null;

    void (async () => {
      try {
        const [{ Terminal: XTerm }, { FitAddon }, { WebLinksAddon }] = await Promise.all([
          import('@xterm/xterm'),
          import('@xterm/addon-fit'),
          import('@xterm/addon-web-links'),
        ]);
        if (disposed || !xtermHostRef.current) return;

        const term = new XTerm({
          cursorBlink: true,
          convertEol: false,
          fontSize: 13,
          lineHeight: 1.25,
          fontFamily:
            'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace',
          scrollback: 2000,
          theme: {
            background: '#09090b',
            foreground: '#f4f4f5',
            cursor: '#818cf8',
            selectionBackground: '#4f46e580',
          },
        });
        const fitAddon = new FitAddon();
        const webLinksAddon = new WebLinksAddon();
        term.loadAddon(fitAddon);
        term.loadAddon(webLinksAddon);
        term.open(xtermHostRef.current);

        const safeFit = () => {
          const host = xtermHostRef.current;
          if (!host || host.clientWidth === 0 || host.clientHeight === 0) return false;
          try {
            fitAddon.fit();
            if (term.rows > 0) {
              term.refresh(0, term.rows - 1);
            }
            return true;
          } catch {
            return false;
          }
        };

        safeFit();

        term.onData((data) => {
          sendInput(data);
        });

        xtermInstanceRef.current = term;
        fitAddonRef.current = fitAddon;
        setXtermMountPhase('ready');

        if (pendingWritesRef.current.length > 0) {
          for (const chunk of pendingWritesRef.current) {
            term.write(chunk);
          }
          pendingWritesRef.current = [];
        }

        sendResize(term.cols, term.rows);
        term.focus();

        if (typeof requestAnimationFrame !== 'undefined') {
          rafId = requestAnimationFrame(() => {
            if (disposed) return;
            if (safeFit()) {
              sendResize(term.cols, term.rows);
            }
          });
        }

        if (typeof ResizeObserver !== 'undefined') {
          resizeObserver = new ResizeObserver(() => {
            if (safeFit()) {
              sendResize(term.cols, term.rows);
            }
          });
          resizeObserver.observe(xtermHostRef.current);
        }
      } catch {
        // Fallback to plain <pre> in non-canvas environments
        if (!disposed) {
          setXtermMountPhase('fallback');
        }
      }
    })();

    return () => {
      disposed = true;
      if (rafId !== null && typeof cancelAnimationFrame !== 'undefined') {
        cancelAnimationFrame(rafId);
      }
      resizeObserver?.disconnect();
      if (xtermInstanceRef.current) {
        xtermInstanceRef.current.dispose();
        xtermInstanceRef.current = null;
      }
      fitAddonRef.current = null;
      setXtermMountPhase('loading');
    };
  }, [sendInput, sendResize]);

  useEffect(() => {
    // Wait until xterm.js has mounted (or fallen back) before opening the WebSocket so
    // initial PTY output and terminal capability queries aren't dropped or stalled.
    if (xtermMountPhase === 'loading') return;

    let active = true;
    let openRafId: number | null = null;
    rawBufferRef.current = '';
    pendingWritesRef.current = [];
    xtermInstanceRef.current?.reset();
    setStatus('connecting');
    setFallbackOutput('');
    setHasOutput(false);
    setReceivedBytes(0);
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

    const initialCols = xtermInstanceRef.current?.cols ?? 100;
    const initialRows = xtermInstanceRef.current?.rows ?? 30;
    const wsUrl = apiClient.getCliLoginWsUrl({
      ...(target === 'companion'
        ? { target: 'companion' as const, ...(companionId ? { companionId } : {}) }
        : { harness }),
      cliProfile,
      ...(runnerId ? { runnerId } : {}),
      reauthenticate,
      cols: initialCols,
      rows: initialRows,
    });

    const ws = new WebSocket(wsUrl);
    wsRef.current = ws;

    ws.onopen = () => {
      if (!active) return;
      setStatus('running');
      const syncTerminalSize = () => {
        if (!active || !xtermInstanceRef.current) return;
        try {
          fitAddonRef.current?.fit();
        } catch {
          // ignore
        }
        sendResize(xtermInstanceRef.current.cols, xtermInstanceRef.current.rows);
        xtermInstanceRef.current.focus();
      };
      syncTerminalSize();
      if (typeof requestAnimationFrame !== 'undefined') {
        openRafId = requestAnimationFrame(syncTerminalSize);
      }
    };

    ws.onmessage = (event) => {
      if (!active) return;
      const raw = typeof event.data === 'string' ? event.data : '';
      const frame = parseCliLoginServerFrame(raw);
      if (!frame) return;

      if (frame.type === 'output') {
        setReceivedBytes((prev) => prev + frame.data.length);
        if (hasVisibleTerminalOutput(frame.data)) {
          setHasOutput(true);
        }
        if (xtermInstanceRef.current) {
          xtermInstanceRef.current.write(frame.data);
        } else {
          pendingWritesRef.current.push(frame.data);
        }

        const nextRaw = appendTerminalOutput(rawBufferRef.current, frame.data);
        rawBufferRef.current = nextRaw;
        setFallbackOutput(stripAnsi(nextRaw));

        const hints = extractLoginHints(nextRaw);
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
      if (openRafId !== null && typeof cancelAnimationFrame !== 'undefined') {
        cancelAnimationFrame(openRafId);
      }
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
  }, [
    xtermMountPhase,
    target,
    companionId,
    harness,
    cliProfile,
    runnerId,
    reauthenticate,
    sessionNonce,
    sendResize,
  ]);

  useEffect(() => {
    const el = fallbackPreRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [fallbackOutput]);

  const handleSubmitInput = (e: React.FormEvent) => {
    e.preventDefault();
    sendInput(`${inputText}\r`);
    setInputText('');
    xtermInstanceRef.current?.focus();
  };

  const handleCopyText = async (value: string, key: string) => {
    try {
      await navigator.clipboard?.writeText(value);
      setCopiedKey(key);
      window.setTimeout(() => {
        setCopiedKey((prev) => (prev === key ? null : prev));
      }, 2000);
    } catch {
      // ignore clipboard restrictions
    }
  };

  const handleQuickKey = (seq: string) => {
    sendInput(seq);
    xtermInstanceRef.current?.focus();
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
      ? 'border-indigo-600/35 dark:border-indigo-500/35 bg-indigo-500/15 text-indigo-700 dark:text-indigo-300'
      : status === 'exited' && (exitCode === 0 || exitCode === null)
        ? 'border-emerald-600/35 dark:border-emerald-500/35 bg-emerald-500/15 text-emerald-700 dark:text-emerald-400'
        : status === 'exited' || status === 'error'
          ? 'border-rose-600/35 dark:border-rose-500/35 bg-rose-500/15 text-rose-700 dark:text-rose-400'
          : 'border-amber-600/35 dark:border-amber-500/35 bg-amber-500/15 text-amber-800 dark:text-amber-300';

  const canSendInput = status === 'running';

  return (
    <div
      className="fixed inset-0 z-[60] flex items-end justify-center bg-black/75 p-0 backdrop-blur-xs sm:items-center sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label={`CLI Sign In: ${target === 'companion' ? companionName?.trim() || 'companion' : harness ?? 'cli'}`}
    >
      <div className="flex max-h-[94dvh] w-full max-w-3xl flex-col overflow-hidden rounded-t-2xl border border-[var(--border-strong)] bg-[var(--bg-surface)] shadow-2xl sm:rounded-2xl">
        {/* Header */}
        <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-4 py-3 sm:px-5">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-indigo-500/15 text-indigo-700 dark:text-indigo-400">
              <Terminal className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <h3 className="truncate text-sm font-semibold text-[var(--text-primary)]">
                Sign in to{' '}
                {target === 'companion'
                  ? companionName?.trim() || 'Companion'
                  : harness
                    ? HARNESS_DISPLAY_NAMES[harness]
                    : 'CLI'}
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
                {runnerId?.trim() && (
                  <span className="rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                    runner: {runnerId.trim()}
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

        <div className="border-b border-[var(--border-subtle)] bg-indigo-500/8 px-4 py-1.5 text-[11px] text-indigo-700 dark:text-indigo-300 sm:px-5">
          Portable CLI credentials captured on login sync automatically via the encrypted Auth Vault to all connected runners (Linux/K8s runners produce portable tokens for every device).
        </div>

        {/* Body */}
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4 sm:p-5">
          {errorMessage && (
            <div className="flex items-center gap-2 rounded-xl border border-rose-600/35 dark:border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-700 dark:text-rose-400">
              <ShieldAlert className="h-4 w-4 shrink-0" />
              <span className="break-words">{errorMessage}</span>
            </div>
          )}

          {/* Detected OAuth URLs & Device Codes Action Banner */}
          {(detectedUrls.length > 0 || detectedCodes.length > 0) && (
            <div className="space-y-2.5 rounded-xl border border-indigo-600/35 dark:border-indigo-500/35 bg-indigo-500/10 p-3">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-indigo-700 dark:text-indigo-300">
                Action Required — Sign-In Link &amp; Code Detected
              </div>

              {detectedCodes.length > 0 && (
                <div className="flex flex-wrap items-center gap-2">
                  {detectedCodes.map((code) => {
                    const key = `code:${code}`;
                    return (
                      <div
                        key={code}
                        className="inline-flex items-center gap-2 rounded-xl border border-indigo-600/40 dark:border-indigo-400/40 bg-[var(--bg-surface)] px-3 py-1.5"
                      >
                        <span className="text-[11px] text-[var(--text-secondary)]">Code:</span>
                        <span className="font-mono text-sm font-bold tracking-wider text-[var(--text-primary)]">
                          {code}
                        </span>
                        <button
                          type="button"
                          onClick={() => void handleCopyText(code, key)}
                          className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-2 py-1 text-[11px] font-medium text-white transition hover:bg-indigo-500"
                        >
                          {copiedKey === key ? (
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
                    );
                  })}
                </div>
              )}

              {detectedUrls.length > 0 && (
                <div className="flex flex-col gap-1.5">
                  {detectedUrls.map((url) => {
                    const key = `url:${url}`;
                    return (
                      <div
                        key={url}
                        className="flex items-center justify-between gap-2 rounded-xl border border-indigo-600/35 dark:border-indigo-400/35 bg-[var(--bg-surface)] px-3 py-2 text-xs font-medium text-indigo-700 dark:text-indigo-300"
                      >
                        <span className="min-w-0 flex-1 truncate font-mono" title={url}>
                          {url}
                        </span>
                        <div className="flex shrink-0 items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => void handleCopyText(url, key)}
                            className="inline-flex items-center gap-1 rounded-lg border border-indigo-600/40 dark:border-indigo-400/40 bg-indigo-500/15 px-2 py-1 text-[11px] font-medium text-indigo-700 dark:text-indigo-200 transition hover:bg-indigo-500/25"
                          >
                            {copiedKey === key ? (
                              <>
                                <Check className="h-3 w-3" />
                                Copied
                              </>
                            ) : (
                              <>
                                <Copy className="h-3 w-3" />
                                Copy URL
                              </>
                            )}
                          </button>
                          <a
                            href={url}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-2.5 py-1 text-[11px] font-semibold text-white transition hover:bg-indigo-500"
                          >
                            Open
                            <ExternalLink className="h-3 w-3" />
                          </a>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* Terminal / Plain Text Toolbar */}
          <div className="flex items-center justify-between gap-2">
            <div className="inline-flex items-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-0.5 text-[11px]">
              <button
                type="button"
                onClick={() => {
                  setViewMode('terminal');
                  xtermInstanceRef.current?.focus();
                }}
                className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 font-medium transition ${
                  viewMode === 'terminal'
                    ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-2xs'
                    : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                }`}
              >
                <Terminal className="h-3 w-3" />
                Terminal
              </button>
              <button
                type="button"
                onClick={() => setViewMode('plain')}
                className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 font-medium transition ${
                  viewMode === 'plain'
                    ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-2xs'
                    : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                }`}
              >
                <AlignLeft className="h-3 w-3" />
                Plain Text
              </button>
            </div>
            <span className="font-mono text-[10px] text-[var(--text-muted)]">
              {receivedBytes > 0 ? `${receivedBytes} B received` : 'No output yet'}
            </span>
          </div>

          {/* Live Interactive Terminal (xterm.js in browser; plain <pre> fallback for SSR/tests or Plain Text mode) */}
          <div
            onClick={() => {
              if (viewMode === 'terminal') {
                xtermInstanceRef.current?.focus();
              }
            }}
            className="relative h-[34dvh] min-h-[200px] w-full shrink-0 overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-zinc-950 p-2 sm:h-[44vh] sm:min-h-[280px]"
          >
            <div ref={xtermHostRef} data-testid="cli-login-xterm-host" className="h-full w-full" />
            {xtermReady && viewMode === 'terminal' && status === 'running' && !hasOutput && (
              <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
                <span className="inline-flex items-center gap-2 rounded-lg bg-zinc-900/80 px-3 py-1.5 font-mono text-xs text-zinc-400">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  Waiting for CLI output...
                </span>
              </div>
            )}
            {(!xtermReady || viewMode === 'plain') && (
              <pre
                ref={fallbackPreRef}
                data-testid="cli-login-plain-output"
                className="absolute inset-0 z-10 h-full w-full overflow-auto whitespace-pre-wrap break-words bg-zinc-950 p-3 font-mono text-[12px] leading-relaxed text-zinc-100"
              >
                {fallbackOutput ||
                  (status === 'connecting'
                    ? 'Starting interactive CLI login session on runner...'
                    : 'Waiting for CLI output...')}
              </pre>
            )}
          </div>

          {/* Interactive Input Bar & TUI Quick Keys */}
          <form onSubmit={handleSubmitInput} className="space-y-2">
            <div className="flex items-center gap-2">
              <input
                type="text"
                value={inputText}
                onChange={(e) => setInputText(e.target.value)}
                disabled={!canSendInput}
                placeholder="Paste OAuth callback URL/code or type response (or click terminal above to type directly)..."
                className="min-w-0 flex-1 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 font-mono text-base text-[var(--text-primary)] placeholder:text-[var(--text-muted)] disabled:opacity-50 sm:text-xs"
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
              <span className="mr-1 text-[11px] text-[var(--text-muted)]">Keys:</span>
              <button
                type="button"
                disabled={!canSendInput}
                onClick={() => handleQuickKey('\x1b[A')}
                aria-label="Arrow Up"
                className="inline-flex items-center rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2 py-1 text-[11px] font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-subtle)] disabled:opacity-40"
              >
                <ArrowUp className="h-3 w-3" />
              </button>
              <button
                type="button"
                disabled={!canSendInput}
                onClick={() => handleQuickKey('\x1b[B')}
                aria-label="Arrow Down"
                className="inline-flex items-center rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2 py-1 text-[11px] font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-subtle)] disabled:opacity-40"
              >
                <ArrowDown className="h-3 w-3" />
              </button>
              <button
                type="button"
                disabled={!canSendInput}
                onClick={() => handleQuickKey('\x1b[D')}
                aria-label="Arrow Left"
                className="inline-flex items-center rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2 py-1 text-[11px] font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-subtle)] disabled:opacity-40"
              >
                <ArrowLeft className="h-3 w-3" />
              </button>
              <button
                type="button"
                disabled={!canSendInput}
                onClick={() => handleQuickKey('\x1b[C')}
                aria-label="Arrow Right"
                className="inline-flex items-center rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2 py-1 text-[11px] font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-subtle)] disabled:opacity-40"
              >
                <ArrowRight className="h-3 w-3" />
              </button>
              <button
                type="button"
                disabled={!canSendInput}
                onClick={() => handleQuickKey('\t')}
                className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2 py-1 text-[11px] font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-subtle)] disabled:opacity-40"
              >
                Tab
              </button>
              <button
                type="button"
                disabled={!canSendInput}
                onClick={() => handleQuickKey(' ')}
                className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2 py-1 text-[11px] font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-subtle)] disabled:opacity-40"
              >
                Space
              </button>
              <button
                type="button"
                disabled={!canSendInput}
                onClick={() => handleQuickKey('\r')}
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-subtle)] disabled:opacity-40"
              >
                <CornerDownLeft className="h-3 w-3" />
                Enter
              </button>
              <button
                type="button"
                disabled={!canSendInput}
                onClick={() => handleQuickKey('y\r')}
                className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2 py-1 text-[11px] font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-subtle)] disabled:opacity-40"
              >
                Yes (y)
              </button>
              <button
                type="button"
                disabled={!canSendInput}
                onClick={() => handleQuickKey('\x03')}
                className="inline-flex items-center gap-1 rounded-lg border border-rose-600/35 dark:border-rose-500/35 bg-rose-500/10 px-2.5 py-1 text-[11px] font-medium text-rose-700 dark:text-rose-400 transition hover:bg-rose-500/20 disabled:opacity-40"
              >
                <Square className="h-2.5 w-2.5 fill-current" />
                Ctrl+C
              </button>
            </div>
          </form>
        </div>

        {/* Footer */}
        <div className="safe-bottom flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 px-4 py-3 sm:px-5">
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
