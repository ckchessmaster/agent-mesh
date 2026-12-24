import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  Maximize2,
  Minimize2,
  RotateCcw,
  X,
} from 'lucide-react';
import type { BenchmarkConsoleEntry } from '../../api/types';

export interface ArtifactPreviewFrameProps {
  htmlContent: string;
  title?: string;
  truncatedOutputWarning?: boolean;
  heightClass?: string;
  onRuntimeErrorsChange?: (errors: BenchmarkConsoleEntry[]) => void;
}

function buildInstrumentedHtml(htmlContent: string, token: string): string {
  const shim = `<script>(function(){
  var __t = ${JSON.stringify(token)};
  function __post(level, text){
    try {
      window.parent.postMessage({
        __agentmeshBench: true,
        token: __t,
        level: level,
        text: String(text || '').slice(0, 1000)
      }, '*');
    } catch (_) {}
  }
  window.addEventListener('error', function(e){
    __post('pageerror', e && e.message ? e.message : 'Uncaught script error');
  });
  window.addEventListener('unhandledrejection', function(e){
    var r = e && e.reason;
    __post('pageerror', (r && r.message) ? r.message : String(r || 'Unhandled promise rejection'));
  });
  var origErr = console.error;
  console.error = function(){
    try {
      var parts = [];
      for (var i = 0; i < arguments.length; i++) parts.push(String(arguments[i]));
      __post('error', parts.join(' '));
    } catch (_) {}
    if (typeof origErr === 'function') return origErr.apply(console, arguments);
  };
})();</script>`;

  const headMatch = htmlContent.match(/<head[^>]*>/i);
  if (headMatch && headMatch.index !== undefined) {
    const insertAt = headMatch.index + headMatch[0].length;
    return `${htmlContent.slice(0, insertAt)}\n${shim}\n${htmlContent.slice(insertAt)}`;
  }
  return `${shim}\n${htmlContent}`;
}

export function ArtifactPreviewFrame({
  htmlContent,
  title = 'Interactive Benchmark Preview',
  truncatedOutputWarning = false,
  heightClass = 'h-80',
  onRuntimeErrorsChange,
}: ArtifactPreviewFrameProps) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const fullscreenIframeRef = useRef<HTMLIFrameElement | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [fullscreen, setFullscreen] = useState(false);
  const [liveErrors, setLiveErrors] = useState<BenchmarkConsoleEntry[]>([]);
  const mountedAtRef = useRef<number>(Date.now());

  const token = useMemo(
    () => `bench-${Math.random().toString(36).slice(2)}-${reloadNonce}`,
    [reloadNonce, htmlContent],
  );

  const instrumentedHtml = useMemo(
    () => buildInstrumentedHtml(htmlContent, token),
    [htmlContent, token],
  );

  const sendInitToFrame = (frame: HTMLIFrameElement | null) => {
    frame?.contentWindow?.postMessage(
      { __agentmeshBenchInit: true, html: instrumentedHtml },
      '*',
    );
  };

  useEffect(() => {
    setLiveErrors([]);
    mountedAtRef.current = Date.now();
  }, [htmlContent, reloadNonce]);

  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      const fromMain = iframeRef.current?.contentWindow === event.source;
      const fromFull = fullscreenIframeRef.current?.contentWindow === event.source;
      if (!fromMain && !fromFull) return;

      const data = event.data as
        | {
            __agentmeshBenchReady?: boolean;
            __agentmeshBench?: boolean;
            token?: string;
            level?: string;
            text?: string;
          }
        | undefined;
      if (!data) return;

      if (data.__agentmeshBenchReady === true) {
        sendInitToFrame(fromFull ? fullscreenIframeRef.current : iframeRef.current);
        return;
      }

      if (!data.__agentmeshBench || data.token !== token) return;

      const level = data.level === 'pageerror' ? 'pageerror' : 'error';
      const entry: BenchmarkConsoleEntry = {
        level,
        text: String(data.text ?? ''),
        timestampMs: Math.max(0, Date.now() - mountedAtRef.current),
      };
      setLiveErrors((prev) => {
        if (prev.length >= 50) return prev;
        const next = [...prev, entry];
        onRuntimeErrorsChange?.(next);
        return next;
      });
    };

    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, [token, instrumentedHtml, onRuntimeErrorsChange]);

  useEffect(() => {
    if (!fullscreen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setFullscreen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [fullscreen]);

  const handleDownload = () => {
    const blob = new Blob([htmlContent], { type: 'text/html;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'benchmark'}.html`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const renderToolbar = (isModal: boolean) => (
    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-[11px]">
      <div className="flex items-center gap-2">
        <span
          className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-medium ${
            liveErrors.length === 0
              ? 'border-emerald-600/35 dark:border-emerald-700/50 bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300'
              : 'border-rose-600/35 dark:border-rose-700/60 bg-rose-50 dark:bg-rose-950/60 text-rose-700 dark:text-rose-300'
          }`}
        >
          {liveErrors.length === 0 ? (
            <CheckCircle2 className="h-3 w-3" />
          ) : (
            <AlertTriangle className="h-3 w-3" />
          )}
          {liveErrors.length === 0
            ? '0 errors'
            : `${liveErrors.length} runtime error${liveErrors.length === 1 ? '' : 's'}`}
        </span>
        {truncatedOutputWarning && (
          <span className="inline-flex items-center gap-1 rounded-full border border-amber-600/35 dark:border-amber-600/60 bg-amber-50 dark:bg-amber-950/60 px-2 py-0.5 text-amber-800 dark:text-amber-300">
            <AlertTriangle className="h-3 w-3" /> Truncated output
          </span>
        )}
      </div>
      <div className="flex items-center gap-1">
        <button
          type="button"
          onClick={() => setReloadNonce((n) => n + 1)}
          className="inline-flex items-center gap-1 rounded border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-1 text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)]"
          title="Reload / Reset preview"
        >
          <RotateCcw className="h-3 w-3" /> Reset
        </button>
        <button
          type="button"
          onClick={handleDownload}
          className="inline-flex items-center gap-1 rounded border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-1 text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)]"
          title="Download standalone HTML"
        >
          <Download className="h-3 w-3" /> .html
        </button>
        <button
          type="button"
          onClick={() => setFullscreen(!isModal)}
          className="inline-flex items-center gap-1 rounded border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-1 text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)]"
          title={isModal ? 'Exit fullscreen' : 'Open fullscreen'}
        >
          {isModal ? <Minimize2 className="h-3 w-3" /> : <Maximize2 className="h-3 w-3" />}
          {isModal ? 'Close' : 'Expand'}
        </button>
      </div>
    </div>
  );

  return (
    <>
      <div className="overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)]">
        {renderToolbar(false)}
        <iframe
          ref={iframeRef}
          key={`inline-${token}`}
          title={title}
          sandbox="allow-scripts"
          src="/artifact-sandbox.html"
          onLoad={() => sendInitToFrame(iframeRef.current)}
          className={`w-full border-0 bg-[#090d16] ${heightClass}`}
        />
      </div>

      {fullscreen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/85 p-3 backdrop-blur-sm sm:p-6"
          onClick={() => setFullscreen(false)}
        >
          <div
            className="flex h-[90vh] w-[94vw] max-w-6xl flex-col overflow-hidden rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-2.5">
              <span className="truncate text-sm font-semibold text-[var(--text-primary)]">{title}</span>
              <button
                type="button"
                onClick={() => setFullscreen(false)}
                className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                aria-label="Close fullscreen preview"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            {renderToolbar(true)}
            <iframe
              ref={fullscreenIframeRef}
              key={`full-${token}`}
              title={`${title} (Fullscreen)`}
              sandbox="allow-scripts"
              src="/artifact-sandbox.html"
              onLoad={() => sendInitToFrame(fullscreenIframeRef.current)}
              className="w-full flex-1 border-0 bg-[#090d16]"
            />
          </div>
        </div>
      )}
    </>
  );
}
