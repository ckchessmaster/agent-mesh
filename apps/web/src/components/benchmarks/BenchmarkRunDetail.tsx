import { useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft,
  CheckCircle2,
  Download,
  Loader2,
  Play,
  Scale,
  Star,
  StopCircle,
  Trophy,
  XCircle,
} from 'lucide-react';
import { apiClient } from '../../api/client';
import type {
  BenchmarkCellDto,
  BenchmarkRunDto,
  BenchmarkStreamEvent,
  ProviderAccountDto,
} from '../../api/types';

export interface BenchmarkRunDetailProps {
  initialRun: BenchmarkRunDto;
  initialCells: BenchmarkCellDto[];
  allRuns: BenchmarkRunDto[];
  providers: ProviderAccountDto[];
  onBack: () => void;
  onRerun: (run: BenchmarkRunDto) => void;
  onOpenSession?: (sessionId: string) => void;
}

const STATUS_BADGE: Record<string, string> = {
  queued: 'bg-zinc-800 text-zinc-300 border-zinc-700',
  preparing: 'bg-amber-950/60 text-amber-300 border-amber-700/60',
  running: 'bg-indigo-950/70 text-indigo-300 border-indigo-600/60',
  verifying: 'bg-cyan-950/70 text-cyan-300 border-cyan-600/60',
  judging: 'bg-purple-950/70 text-purple-300 border-purple-600/60',
  completed: 'bg-emerald-950/70 text-emerald-300 border-emerald-700/60',
  failed: 'bg-rose-950/70 text-rose-300 border-rose-700/60',
  cancelled: 'bg-zinc-900 text-zinc-400 border-zinc-700',
};

export function BenchmarkRunDetail({
  initialRun,
  initialCells,
  allRuns,
  providers,
  onBack,
  onRerun,
  onOpenSession,
}: BenchmarkRunDetailProps) {
  const [run, setRun] = useState<BenchmarkRunDto>(initialRun);
  const [cells, setCells] = useState<BenchmarkCellDto[]>(initialCells);
  const [livePreview, setLivePreview] = useState<Record<string, string>>({});
  const [selectedCellIds, setSelectedCellIds] = useState<string[]>(() =>
    initialCells.slice(0, 2).map((c) => c.id),
  );
  const [baselineRunId, setBaselineRunId] = useState<string>('');
  const [baselineRun, setBaselineRun] = useState<BenchmarkRunDto | null>(null);
  const [judgeProviderId, setJudgeProviderId] = useState<string>(
    initialRun.configSnapshot.judgeConfig?.providerId ?? '',
  );
  const [judgeBusy, setJudgeBusy] = useState(false);

  useEffect(() => {
    setRun(initialRun);
    setCells(initialCells);
    setSelectedCellIds(initialCells.slice(0, 2).map((c) => c.id));
  }, [initialRun.id]);

  // Live SSE subscription while run is active
  useEffect(() => {
    if (run.status !== 'queued' && run.status !== 'running') return;
    const url = apiClient.buildBenchmarkStreamUrl(run.id);
    const es = new EventSource(url);

    const handleEvent = (raw: MessageEvent) => {
      try {
        const evt = JSON.parse(raw.data) as BenchmarkStreamEvent;
        if (evt.type === 'run_updated' || evt.type === 'run_completed') {
          setRun(evt.run);
          if (evt.type === 'run_completed') {
            void apiClient.getBenchmarkRun(run.id).then((fresh) => {
              setRun(fresh.run);
              setCells(fresh.cells);
            });
          }
        } else if (evt.type === 'cell_updated') {
          setCells((prev) => {
            const idx = prev.findIndex((c) => c.id === evt.cell.id);
            if (idx === -1) return [...prev, evt.cell];
            const next = [...prev];
            next[idx] = evt.cell;
            return next;
          });
        } else if (evt.type === 'cell_progress' && evt.delta) {
          setLivePreview((prev) => ({
            ...prev,
            [evt.cellId]: ((prev[evt.cellId] ?? '') + evt.delta).slice(-4000),
          }));
        }
      } catch {
        // ignore malformed SSE event
      }
    };

    es.addEventListener('benchmark_event', handleEvent);
    return () => {
      es.removeEventListener('benchmark_event', handleEvent);
      es.close();
    };
  }, [run.id, run.status]);

  // Load baseline run for delta comparison
  useEffect(() => {
    if (!baselineRunId) {
      setBaselineRun(null);
      return;
    }
    void apiClient
      .getBenchmarkRun(baselineRunId)
      .then((res) => setBaselineRun(res.run))
      .catch(() => setBaselineRun(null));
  }, [baselineRunId]);

  const comparableRuns = useMemo(
    () => allRuns.filter((r) => r.id !== run.id && r.mode === run.mode && r.status === 'completed'),
    [allRuns, run.id, run.mode],
  );

  const aggregates = run.summary?.aggregates ?? [];
  const bestDecodeTps = useMemo(() => {
    const vals = aggregates
      .map((a) => a.medianDecodeTps)
      .filter((v): v is number => typeof v === 'number');
    return vals.length > 0 ? Math.max(...vals) : null;
  }, [aggregates]);

  const bestTtftMs = useMemo(() => {
    const vals = aggregates
      .map((a) => a.medianTtftMs)
      .filter((v): v is number => typeof v === 'number');
    return vals.length > 0 ? Math.min(...vals) : null;
  }, [aggregates]);

  const finishedCount = cells.filter(
    (c) => c.status === 'completed' || c.status === 'failed' || c.status === 'cancelled',
  ).length;
  const progressPct = cells.length > 0 ? Math.round((finishedCount / cells.length) * 100) : 0;

  const toggleCellSelection = (cellId: string) => {
    setSelectedCellIds((prev) =>
      prev.includes(cellId) ? prev.filter((id) => id !== cellId) : [...prev, cellId].slice(-4),
    );
  };

  const handleReview = async (
    cellId: string,
    patch: { rating?: number | null; winner?: boolean; notes?: string | null },
  ) => {
    const res = await apiClient.reviewBenchmarkCell(run.id, cellId, patch);
    if (res.run) setRun(res.run);
    const fresh = await apiClient.getBenchmarkRun(run.id);
    setRun(fresh.run);
    setCells(fresh.cells);
  };

  const handleTriggerJudge = async () => {
    const pid = judgeProviderId || run.configSnapshot.judgeConfig?.providerId;
    if (!pid) return;
    setJudgeBusy(true);
    try {
      const res = await apiClient.judgeBenchmarkRun(run.id, {
        judgeConfig: {
          enabled: true,
          providerId: pid,
          rubric:
            run.configSnapshot.judgeConfig?.rubric ??
            'Evaluate correctness, completeness, and clarity.',
          scaleMax: run.configSnapshot.judgeConfig?.scaleMax ?? 10,
        },
      });
      setRun(res.run);
      setCells(res.cells);
    } finally {
      setJudgeBusy(false);
    }
  };

  const inspectedCells = cells.filter((c) => selectedCellIds.includes(c.id));

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-zinc-800 bg-zinc-900/70 p-4">
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={onBack}
            className="rounded-lg border border-zinc-700 bg-zinc-800 p-2 text-zinc-300 hover:bg-zinc-700"
          >
            <ArrowLeft className="h-4 w-4" />
          </button>
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-base font-semibold text-zinc-100">{run.name}</h2>
              <span
                className={`rounded-full border px-2 py-0.5 text-[11px] font-medium ${
                  STATUS_BADGE[run.status] ?? STATUS_BADGE.queued
                }`}
              >
                {run.status}
              </span>
            </div>
            <p className="text-xs text-zinc-400">
              Mode: {run.mode} · {finishedCount}/{cells.length} cells finished
              {run.summary?.totalCostUsd ? ` · $${run.summary.totalCostUsd.toFixed(4)}` : ''}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {(run.status === 'queued' || run.status === 'running') && (
            <button
              type="button"
              onClick={() => void apiClient.cancelBenchmarkRun(run.id).then(setRun)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-rose-700/60 bg-rose-950/60 px-3 py-1.5 text-xs font-medium text-rose-200 hover:bg-rose-900/60"
            >
              <StopCircle className="h-3.5 w-3.5" /> Cancel
            </button>
          )}
          <a
            href={apiClient.buildBenchmarkExportUrl(run.id, 'json')}
            className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-700"
          >
            <Download className="h-3.5 w-3.5" /> JSON
          </a>
          <a
            href={apiClient.buildBenchmarkExportUrl(run.id, 'csv')}
            className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-700"
          >
            <Download className="h-3.5 w-3.5" /> CSV
          </a>
          <button
            type="button"
            onClick={() => onRerun(run)}
            className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-500"
          >
            <Play className="h-3.5 w-3.5" /> Re-run
          </button>
        </div>
      </div>

      {/* Progress Bar */}
      {(run.status === 'queued' || run.status === 'running') && (
        <div className="space-y-1">
          <div className="h-2 w-full overflow-hidden rounded-full bg-zinc-800">
            <div
              className="h-full bg-indigo-500 transition-all duration-300"
              style={{ width: `${progressPct}%` }}
            />
          </div>
        </div>
      )}

      {/* Aggregate Comparison Matrix */}
      <div className="rounded-xl border border-zinc-800 bg-zinc-900/70 p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
            Comparison Matrix
          </h3>
          {comparableRuns.length > 0 && (
            <div className="flex items-center gap-2 text-xs">
              <span className="text-zinc-400">Compare vs:</span>
              <select
                value={baselineRunId}
                onChange={(e) => setBaselineRunId(e.target.value)}
                className="rounded-md border border-zinc-700 bg-zinc-950 px-2 py-1 text-xs text-zinc-200"
              >
                <option value="">None</option>
                {comparableRuns.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name}
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-zinc-800 text-zinc-400">
                <th className="py-2 pr-3 font-medium">Target</th>
                {run.mode === 'inference' && <th className="px-2 py-2 font-medium">Ctx</th>}
                <th className="px-2 py-2 font-medium">Done</th>
                {run.mode === 'inference' && (
                  <>
                    <th className="px-2 py-2 font-medium">Median TTFT</th>
                    <th className="px-2 py-2 font-medium">Prefill tok/s</th>
                    <th className="px-2 py-2 font-medium">Decode tok/s</th>
                  </>
                )}
                <th className="px-2 py-2 font-medium">Duration</th>
                <th className="px-2 py-2 font-medium">Pass Rate</th>
                <th className="px-2 py-2 font-medium">Judge</th>
                <th className="px-2 py-2 font-medium">Human</th>
                <th className="pl-2 py-2 font-medium">Cost</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-800/70">
              {aggregates.map((agg) => {
                const baselineAgg = baselineRun?.summary?.aggregates.find(
                  (b) => b.targetId === agg.targetId && b.contextLength === agg.contextLength,
                );
                const tpsDelta =
                  baselineAgg?.medianDecodeTps && agg.medianDecodeTps
                    ? Math.round(
                        ((agg.medianDecodeTps - baselineAgg.medianDecodeTps) /
                          baselineAgg.medianDecodeTps) *
                          100,
                      )
                    : null;
                const ttftDelta =
                  baselineAgg?.medianTtftMs && agg.medianTtftMs
                    ? Math.round(agg.medianTtftMs - baselineAgg.medianTtftMs)
                    : null;

                return (
                  <tr key={`${agg.targetId}-${agg.contextLength}`} className="text-zinc-200">
                    <td className="py-2.5 pr-3 font-medium">
                      <div>{agg.targetLabel}</div>
                      <div className="text-[11px] text-zinc-500">{agg.modelId}</div>
                    </td>
                    {run.mode === 'inference' && (
                      <td className="px-2 py-2.5">
                        {agg.contextLength === 0 ? '0' : `${Math.round(agg.contextLength / 1024)}k`}
                      </td>
                    )}
                    <td className="px-2 py-2.5">
                      {agg.completedCells}/{agg.totalCells}
                    </td>
                    {run.mode === 'inference' && (
                      <>
                        <td
                          className={`px-2 py-2.5 ${
                            bestTtftMs !== null && agg.medianTtftMs === bestTtftMs
                              ? 'font-semibold text-emerald-400'
                              : ''
                          }`}
                        >
                          {agg.medianTtftMs !== null && agg.medianTtftMs !== undefined
                            ? `${agg.medianTtftMs} ms`
                            : '—'}
                          {ttftDelta !== null && (
                            <span
                              className={`ml-1 text-[10px] ${
                                ttftDelta <= 0 ? 'text-emerald-400' : 'text-rose-400'
                              }`}
                            >
                              ({ttftDelta > 0 ? `+${ttftDelta}` : ttftDelta}ms)
                            </span>
                          )}
                        </td>
                        <td className="px-2 py-2.5">
                          {agg.medianPrefillTps !== null && agg.medianPrefillTps !== undefined
                            ? agg.medianPrefillTps.toFixed(1)
                            : '—'}
                        </td>
                        <td
                          className={`px-2 py-2.5 ${
                            bestDecodeTps !== null && agg.medianDecodeTps === bestDecodeTps
                              ? 'font-semibold text-emerald-400'
                              : ''
                          }`}
                        >
                          {agg.medianDecodeTps !== null && agg.medianDecodeTps !== undefined
                            ? agg.medianDecodeTps.toFixed(1)
                            : '—'}
                          {tpsDelta !== null && (
                            <span
                              className={`ml-1 text-[10px] ${
                                tpsDelta >= 0 ? 'text-emerald-400' : 'text-rose-400'
                              }`}
                            >
                              ({tpsDelta >= 0 ? `+${tpsDelta}` : tpsDelta}%)
                            </span>
                          )}
                        </td>
                      </>
                    )}
                    <td className="px-2 py-2.5">
                      {agg.medianDurationMs ? `${(agg.medianDurationMs / 1000).toFixed(2)}s` : '—'}
                    </td>
                    <td className="px-2 py-2.5">
                      {agg.passRate !== null && agg.passRate !== undefined
                        ? `${Math.round(agg.passRate * 100)}%`
                        : '—'}
                    </td>
                    <td className="px-2 py-2.5">
                      {agg.avgJudgeScore !== null && agg.avgJudgeScore !== undefined
                        ? agg.avgJudgeScore.toFixed(1)
                        : '—'}
                    </td>
                    <td className="px-2 py-2.5">
                      {agg.avgHumanRating !== null && agg.avgHumanRating !== undefined
                        ? `${agg.avgHumanRating.toFixed(1)}★`
                        : '—'}
                    </td>
                    <td className="pl-2 py-2.5">${agg.totalCostUsd.toFixed(4)}</td>
                  </tr>
                );
              })}
              {aggregates.length === 0 && (
                <tr>
                  <td colSpan={10} className="py-4 text-center text-zinc-500">
                    Waiting for cell results...
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Lightweight SVG Throughput Chart for Inference */}
      {run.mode === 'inference' && aggregates.some((a) => (a.medianDecodeTps ?? 0) > 0) && (
        <div className="rounded-xl border border-zinc-800 bg-zinc-900/70 p-4">
          <h3 className="mb-3 text-xs font-semibold uppercase tracking-wider text-zinc-400">
            Decode Throughput (tok/s)
          </h3>
          <div className="space-y-2">
            {aggregates.map((agg) => {
              const val = agg.medianDecodeTps ?? 0;
              const pct = bestDecodeTps && bestDecodeTps > 0 ? Math.min(100, (val / bestDecodeTps) * 100) : 0;
              return (
                <div key={`bar-${agg.targetId}-${agg.contextLength}`} className="flex items-center gap-3 text-xs">
                  <div className="w-44 truncate text-zinc-300">
                    {agg.targetLabel} ({agg.contextLength === 0 ? '0' : `${Math.round(agg.contextLength / 1024)}k`})
                  </div>
                  <div className="h-4 flex-1 overflow-hidden rounded bg-zinc-800">
                    <div
                      className="h-full rounded bg-indigo-500 transition-all"
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                  <div className="w-20 text-right font-mono text-zinc-200">
                    {val.toFixed(1)} tok/s
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Judge Trigger Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-zinc-800 bg-zinc-900/70 p-4">
        <div className="flex items-center gap-2 text-xs text-zinc-300">
          <Scale className="h-4 w-4 text-purple-400" />
          <span>Run or re-score completed cells with an LLM Judge:</span>
        </div>
        <div className="flex items-center gap-2">
          <select
            value={judgeProviderId}
            onChange={(e) => setJudgeProviderId(e.target.value)}
            className="rounded-md border border-zinc-700 bg-zinc-950 px-2.5 py-1.5 text-xs text-zinc-200"
          >
            <option value="">Select judge provider...</option>
            {providers
              .filter((p) => p.kind !== 'cli')
              .map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} ({p.modelId})
                </option>
              ))}
          </select>
          <button
            type="button"
            disabled={judgeBusy || !judgeProviderId}
            onClick={() => void handleTriggerJudge()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-purple-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-purple-500 disabled:opacity-40"
          >
            {judgeBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Scale className="h-3.5 w-3.5" />}
            Score with Judge
          </button>
        </div>
      </div>

      {/* Cell List & Side-by-Side Inspector */}
      <div className="grid gap-4 lg:grid-cols-12">
        <div className="space-y-2 lg:col-span-4">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
            Cells (select up to 4 to compare)
          </h3>
          <div className="max-h-[600px] space-y-2 overflow-y-auto pr-1">
            {cells.map((cell) => {
              const selected = selectedCellIds.includes(cell.id);
              const isWinner = run.winnerCellId === cell.id || cell.humanReview?.winner;
              return (
                <button
                  key={cell.id}
                  type="button"
                  onClick={() => toggleCellSelection(cell.id)}
                  className={`w-full rounded-lg border p-3 text-left transition ${
                    selected
                      ? 'border-indigo-500 bg-indigo-950/30'
                      : 'border-zinc-800 bg-zinc-900/60 hover:border-zinc-700'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-xs font-semibold text-zinc-100">
                      {cell.targetLabel}
                    </span>
                    <span
                      className={`rounded-full border px-1.5 py-0.5 text-[10px] ${
                        STATUS_BADGE[cell.status] ?? STATUS_BADGE.queued
                      }`}
                    >
                      {cell.status}
                    </span>
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-zinc-400">
                    <span>{cell.promptLabel}</span>
                    {cell.contextLength > 0 && <span>· {Math.round(cell.contextLength / 1024)}k</span>}
                    {cell.repeatIndex > 0 && <span>· #{cell.repeatIndex + 1}</span>}
                    {isWinner && (
                      <span className="inline-flex items-center gap-0.5 text-amber-400">
                        <Trophy className="h-3 w-3" /> Winner
                      </span>
                    )}
                  </div>
                  {cell.metrics && (
                    <div className="mt-1.5 flex flex-wrap gap-2 text-[11px] text-zinc-300">
                      {cell.metrics.decodeTokensPerSec !== undefined && (
                        <span>{cell.metrics.decodeTokensPerSec} tok/s</span>
                      )}
                      {cell.metrics.ttftMs !== undefined && <span>{cell.metrics.ttftMs}ms TTFT</span>}
                      <span>{(cell.metrics.totalDurationMs / 1000).toFixed(2)}s</span>
                      {cell.verifyOutput && (
                        <span
                          className={
                            cell.verifyOutput.exitCode === 0 ? 'text-emerald-400' : 'text-rose-400'
                          }
                        >
                          {cell.verifyOutput.exitCode === 0 ? '✓ verify' : '✗ verify'}
                        </span>
                      )}
                    </div>
                  )}
                </button>
              );
            })}
          </div>
        </div>

        {/* Side-by-Side Comparison Panels */}
        <div className="lg:col-span-8">
          <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-zinc-400">
            Side-by-Side Inspector ({inspectedCells.length})
          </h3>
          {inspectedCells.length === 0 ? (
            <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-8 text-center text-xs text-zinc-500">
              Select one or more cells on the left to inspect outputs, diffs, verification logs, and rate them.
            </div>
          ) : (
            <div className="grid gap-4 md:grid-cols-2">
              {inspectedCells.map((cell) => {
                const isWinner = run.winnerCellId === cell.id || cell.humanReview?.winner;
                const displayOutput = cell.outputText ?? livePreview[cell.id] ?? '';
                return (
                  <div
                    key={cell.id}
                    className="flex flex-col justify-between space-y-3 rounded-xl border border-zinc-800 bg-zinc-900/70 p-4"
                  >
                    <div className="space-y-3">
                      <div className="flex items-start justify-between gap-2">
                        <div>
                          <div className="text-xs font-semibold text-zinc-100">
                            {cell.targetLabel}
                          </div>
                          <div className="text-[11px] text-zinc-400">
                            {cell.promptLabel} · {cell.modelId}
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => void handleReview(cell.id, { winner: !isWinner })}
                          className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium ${
                            isWinner
                              ? 'border-amber-500/60 bg-amber-500/20 text-amber-300'
                              : 'border-zinc-700 bg-zinc-800 text-zinc-300 hover:bg-zinc-700'
                          }`}
                        >
                          <Trophy className="h-3 w-3" />
                          {isWinner ? 'Winner' : 'Pick Winner'}
                        </button>
                      </div>

                      {cell.error && (
                        <div className="rounded-md border border-rose-500/40 bg-rose-950/40 p-2 text-xs text-rose-200">
                          {cell.error}
                        </div>
                      )}

                      <div>
                        <div className="mb-1 text-[11px] font-medium text-zinc-400">Output</div>
                        <pre className="max-h-56 overflow-auto whitespace-pre-wrap rounded-lg border border-zinc-800 bg-zinc-950 p-2.5 font-mono text-[11px] text-zinc-200">
                          {displayOutput || '(no output yet)'}
                        </pre>
                      </div>

                      {cell.verifyOutput && (
                        <div>
                          <div className="mb-1 flex items-center gap-1.5 text-[11px] font-medium text-zinc-400">
                            {cell.verifyOutput.exitCode === 0 ? (
                              <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />
                            ) : (
                              <XCircle className="h-3.5 w-3.5 text-rose-400" />
                            )}
                            Verify ({cell.verifyOutput.command}) — exit {cell.verifyOutput.exitCode}
                          </div>
                          <pre className="max-h-36 overflow-auto whitespace-pre-wrap rounded-lg border border-zinc-800 bg-zinc-950 p-2 font-mono text-[11px] text-zinc-300">
                            {cell.verifyOutput.stdout || cell.verifyOutput.stderr || '(no output)'}
                          </pre>
                        </div>
                      )}

                      {cell.diffSummary && cell.diffSummary.filesChanged > 0 && (
                        <div>
                          <div className="mb-1 text-[11px] font-medium text-zinc-400">
                            Git Diff ({cell.diffSummary.filesChanged} files, +{cell.diffSummary.additions}/-{cell.diffSummary.deletions})
                          </div>
                          <pre className="max-h-40 overflow-auto whitespace-pre-wrap rounded-lg border border-zinc-800 bg-zinc-950 p-2 font-mono text-[11px] text-zinc-300">
                            {cell.diffSummary.patch || '(empty patch)'}
                          </pre>
                        </div>
                      )}

                      {cell.judgeResult && (
                        <div className="rounded-lg border border-purple-800/50 bg-purple-950/30 p-2.5 text-xs">
                          <div className="font-semibold text-purple-200">
                            Judge Score: {cell.judgeResult.score} / {cell.judgeResult.maxScore}
                          </div>
                          <div className="mt-1 text-[11px] text-purple-200/80">
                            {cell.judgeResult.rationale}
                          </div>
                        </div>
                      )}
                    </div>

                    {/* Human Rating & Session Link */}
                    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-zinc-800 pt-2.5">
                      <div className="flex items-center gap-1">
                        {[1, 2, 3, 4, 5].map((star) => {
                          const active = (cell.humanReview?.rating ?? 0) >= star;
                          return (
                            <button
                              key={star}
                              type="button"
                              onClick={() => void handleReview(cell.id, { rating: star })}
                              className="p-0.5 text-zinc-500 hover:text-amber-400"
                              title={`Rate ${star}/5`}
                            >
                              <Star
                                className={`h-3.5 w-3.5 ${
                                  active ? 'fill-amber-400 text-amber-400' : ''
                                }`}
                              />
                            </button>
                          );
                        })}
                      </div>
                      {cell.sessionId && onOpenSession && (
                        <button
                          type="button"
                          onClick={() => onOpenSession(cell.sessionId!)}
                          className="text-[11px] font-medium text-indigo-400 hover:text-indigo-300"
                        >
                          Open Session →
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
