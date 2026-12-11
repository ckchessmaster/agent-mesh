import { useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft,
  Camera,
  CheckCircle2,
  Code2,
  Download,
  Eye,
  EyeOff,
  Image as ImageIcon,
  Loader2,
  Play,
  Scale,
  Star,
  StopCircle,
  Terminal,
  Trophy,
  XCircle,
} from 'lucide-react';
import { apiClient } from '../../api/client';
import { ModelSelectorDropdown } from '../ModelSelectorDropdown';
import type {
  BenchmarkCellDto,
  BenchmarkConsoleEntry,
  BenchmarkRunDto,
  BenchmarkStreamEvent,
  ProviderAccountDto,
} from '../../api/types';
import { ArtifactPreviewFrame } from './ArtifactPreviewFrame';
import { BenchmarkScreenshotGallery } from './BenchmarkScreenshotGallery';

export interface BenchmarkRunDetailProps {
  initialRun: BenchmarkRunDto;
  initialCells: BenchmarkCellDto[];
  allRuns: BenchmarkRunDto[];
  providers: ProviderAccountDto[];
  initialBlindMode?: boolean;
  onBack: () => void;
  onRerun: (run: BenchmarkRunDto) => void;
  onOpenSession?: (sessionId: string) => void;
}

type CellInspectorTab = 'preview' | 'screenshots' | 'console' | 'source';

const STATUS_BADGE: Record<string, string> = {
  queued: 'bg-[var(--bg-subtle)] text-[var(--text-secondary)] border-[var(--border-strong)]',
  preparing: 'bg-amber-50 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 border-amber-600/35 dark:border-amber-700/60',
  running: 'bg-indigo-50 dark:bg-indigo-950/70 text-indigo-700 dark:text-indigo-300 border-indigo-600/35 dark:border-indigo-600/60',
  verifying: 'bg-cyan-50 dark:bg-cyan-950/70 text-cyan-700 dark:text-cyan-300 border-cyan-600/35 dark:border-cyan-600/60',
  capturing: 'bg-sky-50 dark:bg-sky-950/70 text-sky-700 dark:text-sky-300 border-sky-600/35 dark:border-sky-600/60',
  judging: 'bg-purple-50 dark:bg-purple-950/70 text-purple-700 dark:text-purple-300 border-purple-600/35 dark:border-purple-600/60',
  completed: 'bg-emerald-50 dark:bg-emerald-950/70 text-emerald-700 dark:text-emerald-300 border-emerald-600/35 dark:border-emerald-700/60',
  failed: 'bg-rose-50 dark:bg-rose-950/70 text-rose-700 dark:text-rose-300 border-rose-600/35 dark:border-rose-700/60',
  cancelled: 'bg-[var(--bg-surface)] text-[var(--text-muted)] border-[var(--border-strong)]',
};

function hashSeed(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function buildBlindLabelMap(runId: string, cells: BenchmarkCellDto[]): Map<string, string> {
  const targetIds = Array.from(new Set(cells.map((c) => c.targetId))).sort();
  const arr = [...targetIds];
  let seed = hashSeed(runId);
  for (let i = arr.length - 1; i > 0; i -= 1) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const j = seed % (i + 1);
    const tmp = arr[i]!;
    arr[i] = arr[j]!;
    arr[j] = tmp;
  }
  const map = new Map<string, string>();
  arr.forEach((tid, idx) => {
    const suffix = idx < 26 ? String.fromCharCode(65 + idx) : `#${idx + 1}`;
    map.set(tid, `Model ${suffix}`);
  });
  return map;
}

export function BenchmarkRunDetail({
  initialRun,
  initialCells,
  allRuns,
  providers,
  initialBlindMode = false,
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
  const [judgeModelId, setJudgeModelId] = useState<string>(
    initialRun.configSnapshot.judgeConfig?.modelId ?? '',
  );
  const [judgeBusy, setJudgeBusy] = useState(false);
  const [captureBusy, setCaptureBusy] = useState(false);
  const [blindMode, setBlindMode] = useState(initialBlindMode);
  const [cellTabs, setCellTabs] = useState<Record<string, CellInspectorTab>>({});
  const [liveIframeErrors, setLiveIframeErrors] = useState<
    Record<string, BenchmarkConsoleEntry[]>
  >({});

  useEffect(() => {
    setRun(initialRun);
    setCells(initialCells);
    setSelectedCellIds(initialCells.slice(0, 2).map((c) => c.id));
    setJudgeProviderId(initialRun.configSnapshot.judgeConfig?.providerId ?? '');
    setJudgeModelId(initialRun.configSnapshot.judgeConfig?.modelId ?? '');
    setCellTabs({});
    setLiveIframeErrors({});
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

  const blindLabelMap = useMemo(() => buildBlindLabelMap(run.id, cells), [run.id, cells]);

  const formatTargetLabel = (targetId: string, realLabel: string): string =>
    blindMode ? blindLabelMap.get(targetId) ?? 'Blind Model' : realLabel;

  const formatModelSubLabel = (targetId: string, realModel: string): string =>
    blindMode ? 'Identity hidden (Blind Arena)' : realModel;

  const comparableRuns = useMemo(
    () => allRuns.filter((r) => r.id !== run.id && r.mode === run.mode && r.status === 'completed'),
    [allRuns, run.id, run.mode],
  );

  const aggregates = run.summary?.aggregates ?? [];
  const comparativeRankings = run.summary?.comparativeRankings ?? [];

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
      const existingJudge = run.configSnapshot.judgeConfig;
      const selectedProvider = providers.find((p) => p.id === pid);
      const effectiveModelId = judgeModelId.trim() || selectedProvider?.modelId || undefined;
      const res = await apiClient.judgeBenchmarkRun(run.id, {
        judgeConfig: {
          enabled: true,
          providerId: pid,
          ...(effectiveModelId ? { modelId: effectiveModelId } : {}),
          rubric:
            existingJudge?.rubric ?? 'Evaluate correctness, completeness, and clarity.',
          scaleMax: existingJudge?.scaleMax ?? 10,
          includeScreenshots: existingJudge?.includeScreenshots ?? true,
          runComparativeRanking: existingJudge?.runComparativeRanking ?? true,
          ...(existingJudge?.criteria ? { criteria: existingJudge.criteria } : {}),
        },
      });
      setRun(res.run);
      setCells(res.cells);
    } finally {
      setJudgeBusy(false);
    }
  };

  const handleCaptureVisuals = async () => {
    setCaptureBusy(true);
    try {
      const res = await apiClient.captureBenchmarkRun(run.id);
      setRun(res.run);
      setCells(res.cells);
    } finally {
      setCaptureBusy(false);
    }
  };

  const cellById = useMemo(() => new Map(cells.map((c) => [c.id, c])), [cells]);
  const inspectedCells = cells.filter((c) => selectedCellIds.includes(c.id));

  const getActiveTab = (cell: BenchmarkCellDto): CellInspectorTab => {
    const explicit = cellTabs[cell.id];
    if (explicit) return explicit;
    return cell.artifact?.htmlContent ? 'preview' : 'source';
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={onBack}
            className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-subtle)] p-2 text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)]"
          >
            <ArrowLeft className="h-4 w-4" />
          </button>
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-base font-semibold text-[var(--text-primary)]">{run.name}</h2>
              <span
                className={`rounded-full border px-2 py-0.5 text-[11px] font-medium ${
                  STATUS_BADGE[run.status] ?? STATUS_BADGE.queued
                }`}
              >
                {run.status}
              </span>
            </div>
            <p className="text-xs text-[var(--text-muted)]">
              Mode: {run.mode} · {finishedCount}/{cells.length} cells finished
              {run.summary?.totalCostUsd ? ` · $${run.summary.totalCostUsd.toFixed(4)}` : ''}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setBlindMode((prev) => !prev)}
            className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition ${
              blindMode
                ? 'border-amber-500/60 bg-amber-500/20 text-amber-800 dark:text-amber-200 hover:bg-amber-500/30'
                : 'border-[var(--border-strong)] bg-[var(--bg-subtle)] text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]'
            }`}
          >
            {blindMode ? <Eye className="h-3.5 w-3.5" /> : <EyeOff className="h-3.5 w-3.5" />}
            {blindMode ? 'Reveal Models' : 'Blind Arena Mode'}
          </button>

          {(run.status === 'queued' || run.status === 'running') && (
            <button
              type="button"
              onClick={() => void apiClient.cancelBenchmarkRun(run.id).then(setRun)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-rose-600/35 dark:border-rose-700/60 bg-rose-50 dark:bg-rose-950/60 px-3 py-1.5 text-xs font-medium text-rose-700 dark:text-rose-200 hover:bg-rose-100 dark:hover:bg-rose-900/60"
            >
              <StopCircle className="h-3.5 w-3.5" /> Cancel
            </button>
          )}
          <a
            href={apiClient.buildBenchmarkExportUrl(run.id, 'json')}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]"
          >
            <Download className="h-3.5 w-3.5" /> JSON
          </a>
          <a
            href={apiClient.buildBenchmarkExportUrl(run.id, 'csv')}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]"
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

      {blindMode && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-600/35 dark:border-amber-600/40 bg-amber-50 dark:bg-amber-950/30 px-4 py-2.5 text-xs text-amber-800 dark:text-amber-200">
          <span>
            Blind Arena Mode is active: model identities are randomized and masked as Model A, B, C… until you reveal.
          </span>
          <button
            type="button"
            onClick={() => setBlindMode(false)}
            className="rounded-md border border-amber-500/60 bg-amber-500/20 px-2.5 py-1 text-[11px] font-semibold text-amber-900 dark:text-amber-100 hover:bg-amber-500/30"
          >
            Reveal Identities
          </button>
        </div>
      )}

      {/* Progress Bar */}
      {(run.status === 'queued' || run.status === 'running') && (
        <div className="space-y-1">
          <div className="h-2 w-full overflow-hidden rounded-full bg-[var(--bg-subtle)]">
            <div
              className="h-full bg-indigo-500 transition-all duration-300"
              style={{ width: `${progressPct}%` }}
            />
          </div>
        </div>
      )}

      {/* Judge Comparative Podium */}
      {comparativeRankings.length > 0 && (
        <div className="space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
          <h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
            <Trophy className="h-3.5 w-3.5 text-amber-800 dark:text-amber-400" />
            Judge Comparative Podium
          </h3>
          <div className="space-y-4">
            {comparativeRankings.map((ranking) => (
              <div
                key={ranking.promptId}
                className="space-y-2.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-[var(--text-primary)]">
                    {ranking.promptLabel}
                  </span>
                  <span
                    className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${
                      ranking.usedVision
                        ? 'border-purple-600/35 dark:border-purple-600/60 bg-purple-50 dark:bg-purple-950/60 text-purple-700 dark:text-purple-200'
                        : 'border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--text-muted)]'
                    }`}
                  >
                    {ranking.usedVision ? 'VLM Vision' : 'Code Only'}
                  </span>
                </div>
                {ranking.error ? (
                  <div className="text-xs text-rose-700 dark:text-rose-300">{ranking.error}</div>
                ) : (
                  <>
                    <p className="text-xs text-[var(--text-secondary)]">{ranking.verdict}</p>
                    <div className="grid gap-2 sm:grid-cols-3">
                      {ranking.rankings.map((entry) => {
                        const cell = cellById.get(entry.cellId);
                        const label = cell
                          ? formatTargetLabel(cell.targetId, entry.targetLabel)
                          : entry.targetLabel;
                        const rankAccent =
                          entry.rank === 1
                            ? 'border-amber-500/60 bg-amber-50 dark:bg-amber-950/25'
                            : entry.rank === 2
                              ? 'border-[var(--border-strong)] bg-[var(--bg-surface)]'
                              : 'border-orange-600/35 dark:border-orange-800/60 bg-orange-50 dark:bg-orange-950/20';
                        return (
                          <div
                            key={entry.cellId}
                            className={`rounded-lg border p-2.5 text-xs ${rankAccent}`}
                          >
                            <div className="flex items-center justify-between gap-1">
                              <span className="font-bold text-[var(--text-primary)]">
                                #{entry.rank} · {label}
                              </span>
                              {entry.score !== null && entry.score !== undefined && (
                                <span className="rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-purple-700 dark:text-purple-200">
                                  {entry.score}
                                </span>
                              )}
                            </div>
                            <p className="mt-1 text-[11px] text-[var(--text-muted)]">{entry.summary}</p>
                          </div>
                        );
                      })}
                    </div>
                  </>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Aggregate Comparison Matrix */}
      <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]">
            Comparison Matrix
          </h3>
          {comparableRuns.length > 0 && (
            <div className="flex items-center gap-2 text-xs">
              <span className="text-[var(--text-muted)]">Compare vs:</span>
              <select
                value={baselineRunId}
                onChange={(e) => setBaselineRunId(e.target.value)}
                className="rounded-md border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2 py-1 text-xs text-[var(--text-primary)]"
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
              <tr className="border-b border-[var(--border-subtle)] text-[var(--text-muted)]">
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
            <tbody className="divide-y divide-[var(--border-subtle)]">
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
                  <tr key={`${agg.targetId}-${agg.contextLength}`} className="text-[var(--text-primary)]">
                    <td className="py-2.5 pr-3 font-medium">
                      <div>{formatTargetLabel(agg.targetId, agg.targetLabel)}</div>
                      <div className="text-[11px] text-[var(--text-muted)]">
                        {formatModelSubLabel(agg.targetId, agg.modelId)}
                      </div>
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
                              ? 'font-semibold text-emerald-700 dark:text-emerald-400'
                              : ''
                          }`}
                        >
                          {agg.medianTtftMs !== null && agg.medianTtftMs !== undefined
                            ? `${agg.medianTtftMs} ms`
                            : '—'}
                          {ttftDelta !== null && (
                            <span
                              className={`ml-1 text-[10px] ${
                                ttftDelta <= 0 ? 'text-emerald-700 dark:text-emerald-400' : 'text-rose-700 dark:text-rose-400'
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
                              ? 'font-semibold text-emerald-700 dark:text-emerald-400'
                              : ''
                          }`}
                        >
                          {agg.medianDecodeTps !== null && agg.medianDecodeTps !== undefined
                            ? agg.medianDecodeTps.toFixed(1)
                            : '—'}
                          {tpsDelta !== null && (
                            <span
                              className={`ml-1 text-[10px] ${
                                tpsDelta >= 0 ? 'text-emerald-700 dark:text-emerald-400' : 'text-rose-700 dark:text-rose-400'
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
                  <td colSpan={10} className="py-4 text-center text-[var(--text-muted)]">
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
        <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
          <h3 className="mb-3 text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]">
            Decode Throughput (tok/s)
          </h3>
          <div className="space-y-2">
            {aggregates.map((agg) => {
              const val = agg.medianDecodeTps ?? 0;
              const pct = bestDecodeTps && bestDecodeTps > 0 ? Math.min(100, (val / bestDecodeTps) * 100) : 0;
              return (
                <div key={`bar-${agg.targetId}-${agg.contextLength}`} className="flex items-center gap-3 text-xs">
                  <div className="w-44 truncate text-[var(--text-secondary)]">
                    {formatTargetLabel(agg.targetId, agg.targetLabel)} ({agg.contextLength === 0 ? '0' : `${Math.round(agg.contextLength / 1024)}k`})
                  </div>
                  <div className="h-4 flex-1 overflow-hidden rounded bg-[var(--bg-subtle)]">
                    <div
                      className="h-full rounded bg-indigo-500 transition-all"
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                  <div className="w-20 text-right font-mono text-[var(--text-primary)]">
                    {val.toFixed(1)} tok/s
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Visual Capture & Judge Trigger Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
        <div className="flex items-center gap-2 text-xs text-[var(--text-secondary)]">
          <Scale className="h-4 w-4 text-purple-700 dark:text-purple-400" />
          <span>Capture browser screenshots or score completed cells with a VLM Judge:</span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={captureBusy || run.status === 'running' || run.status === 'queued'}
            onClick={() => void handleCaptureVisuals()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-sky-600/35 dark:border-sky-700/60 bg-sky-50 dark:bg-sky-950/60 px-3 py-1.5 text-xs font-semibold text-sky-700 dark:text-sky-200 hover:bg-sky-100 dark:hover:bg-sky-900/60 disabled:opacity-40"
          >
            {captureBusy ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Camera className="h-3.5 w-3.5" />
            )}
            Capture Visuals
          </button>

          <select
            value={judgeProviderId}
            onChange={(e) => {
              setJudgeProviderId(e.target.value);
              setJudgeModelId('');
            }}
            className="rounded-md border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
          >
            <option value="">Select judge provider...</option>
            {providers.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name} ({p.kind} · {p.harnessType}
                {p.modelId ? ` · ${p.modelId}` : ''})
              </option>
            ))}
          </select>
          <div className="min-w-[180px] flex-1 sm:flex-initial">
            <ModelSelectorDropdown
              ariaLabel="Judge Model"
              value={judgeModelId}
              onChange={setJudgeModelId}
              provider={providers.find((p) => p.id === judgeProviderId) ?? null}
              disabled={judgeBusy || !judgeProviderId}
              allowEmpty={true}
              emptyLabel={
                providers.find((p) => p.id === judgeProviderId)?.modelId
                  ? `Default (${providers.find((p) => p.id === judgeProviderId)!.modelId})`
                  : 'Provider default'
              }
              placeholder={judgeProviderId ? 'Select judge model…' : 'Select provider first'}
            />
          </div>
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
          <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]">
            Cells (select up to 4 to compare)
          </h3>
          <div className="max-h-[700px] space-y-2 overflow-y-auto pr-1">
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
                      ? 'border-indigo-500 bg-indigo-50 dark:bg-indigo-950/30'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[var(--border-strong)]'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
                      {formatTargetLabel(cell.targetId, cell.targetLabel)}
                    </span>
                    <span
                      className={`rounded-full border px-1.5 py-0.5 text-[10px] ${
                        STATUS_BADGE[cell.status] ?? STATUS_BADGE.queued
                      }`}
                    >
                      {cell.status}
                    </span>
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-[var(--text-muted)]">
                    <span>{cell.promptLabel}</span>
                    {cell.contextLength > 0 && <span>· {Math.round(cell.contextLength / 1024)}k</span>}
                    {cell.repeatIndex > 0 && <span>· #{cell.repeatIndex + 1}</span>}
                    {cell.artifact?.htmlContent && (
                      <span className="rounded bg-indigo-50 dark:bg-indigo-950/60 px-1 text-[10px] text-indigo-700 dark:text-indigo-300">
                        {cell.artifact.kind.toUpperCase()}
                      </span>
                    )}
                    {isWinner && (
                      <span className="inline-flex items-center gap-0.5 text-amber-800 dark:text-amber-400">
                        <Trophy className="h-3 w-3" /> Winner
                      </span>
                    )}
                  </div>
                  {cell.metrics && (
                    <div className="mt-1.5 flex flex-wrap gap-2 text-[11px] text-[var(--text-secondary)]">
                      {cell.metrics.decodeTokensPerSec !== undefined && (
                        <span>{cell.metrics.decodeTokensPerSec} tok/s</span>
                      )}
                      {cell.metrics.ttftMs !== undefined && <span>{cell.metrics.ttftMs}ms TTFT</span>}
                      <span>{(cell.metrics.totalDurationMs / 1000).toFixed(2)}s</span>
                      {cell.judgeResult && !cell.judgeResult.error && (
                        <span className="text-purple-700 dark:text-purple-300">
                          Judge {cell.judgeResult.score}/{cell.judgeResult.maxScore}
                        </span>
                      )}
                      {cell.verifyOutput && (
                        <span
                          className={
                            cell.verifyOutput.exitCode === 0 ? 'text-emerald-700 dark:text-emerald-400' : 'text-rose-700 dark:text-rose-400'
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
          <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]">
            Side-by-Side Interactive Arena ({inspectedCells.length})
          </h3>
          {inspectedCells.length === 0 ? (
            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-8 text-center text-xs text-[var(--text-muted)]">
              Select one or more cells on the left to play with live previews, inspect judge screenshots, and rate them.
            </div>
          ) : (
            <div className="grid gap-4 md:grid-cols-2">
              {inspectedCells.map((cell) => {
                const isWinner = run.winnerCellId === cell.id || cell.humanReview?.winner;
                const displayOutput = cell.outputText ?? livePreview[cell.id] ?? '';
                const activeTab = getActiveTab(cell);
                const capturedErrors = cell.artifact?.consoleLogs ?? [];
                const liveErrors = liveIframeErrors[cell.id] ?? [];
                const combinedErrors = [...capturedErrors, ...liveErrors];
                const screenshotCount = cell.artifact?.screenshots?.length ?? 0;

                return (
                  <div
                    key={cell.id}
                    className="flex flex-col justify-between space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4"
                  >
                    <div className="space-y-3">
                      <div className="flex items-start justify-between gap-2">
                        <div>
                          <div className="text-xs font-semibold text-[var(--text-primary)]">
                            {formatTargetLabel(cell.targetId, cell.targetLabel)}
                          </div>
                          <div className="text-[11px] text-[var(--text-muted)]">
                            {cell.promptLabel} · {formatModelSubLabel(cell.targetId, cell.modelId)}
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => void handleReview(cell.id, { winner: !isWinner })}
                          className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium ${
                            isWinner
                              ? 'border-amber-500/60 bg-amber-500/20 text-amber-800 dark:text-amber-300'
                              : 'border-[var(--border-strong)] bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)]'
                          }`}
                        >
                          <Trophy className="h-3 w-3" />
                          {isWinner ? 'Winner' : 'Pick Winner'}
                        </button>
                      </div>

                      {cell.error && (
                        <div className="rounded-md border border-rose-600/40 dark:border-rose-500/40 bg-rose-50 dark:bg-rose-950/40 p-2 text-xs text-rose-700 dark:text-rose-200">
                          {cell.error}
                        </div>
                      )}

                      {/* Cell Inspector Tabs */}
                      <div className="flex flex-wrap gap-1 border-b border-[var(--border-subtle)] pb-1.5 text-[11px]">
                        {cell.artifact?.htmlContent && (
                          <button
                            type="button"
                            onClick={() =>
                              setCellTabs((prev) => ({ ...prev, [cell.id]: 'preview' }))
                            }
                            className={`inline-flex items-center gap-1 rounded px-2 py-1 font-medium ${
                              activeTab === 'preview'
                                ? 'bg-indigo-600 text-white'
                                : 'text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]'
                            }`}
                          >
                            <Play className="h-3 w-3" /> Live Preview
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() =>
                            setCellTabs((prev) => ({ ...prev, [cell.id]: 'screenshots' }))
                          }
                          className={`inline-flex items-center gap-1 rounded px-2 py-1 font-medium ${
                            activeTab === 'screenshots'
                              ? 'bg-indigo-600 text-white'
                              : 'text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]'
                          }`}
                        >
                          <ImageIcon className="h-3 w-3" /> Screenshots ({screenshotCount})
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            setCellTabs((prev) => ({ ...prev, [cell.id]: 'console' }))
                          }
                          className={`inline-flex items-center gap-1 rounded px-2 py-1 font-medium ${
                            activeTab === 'console'
                              ? 'bg-indigo-600 text-white'
                              : 'text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]'
                          }`}
                        >
                          <Terminal className="h-3 w-3" /> Console ({combinedErrors.length})
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            setCellTabs((prev) => ({ ...prev, [cell.id]: 'source' }))
                          }
                          className={`inline-flex items-center gap-1 rounded px-2 py-1 font-medium ${
                            activeTab === 'source'
                              ? 'bg-indigo-600 text-white'
                              : 'text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]'
                          }`}
                        >
                          <Code2 className="h-3 w-3" /> Source
                        </button>
                      </div>

                      {activeTab === 'preview' && cell.artifact?.htmlContent && (
                        <ArtifactPreviewFrame
                          htmlContent={cell.artifact.htmlContent}
                          title={`${formatTargetLabel(cell.targetId, cell.targetLabel)} — ${cell.promptLabel}`}
                          truncatedOutputWarning={cell.artifact.truncatedOutputWarning}
                          onRuntimeErrorsChange={(errs) =>
                            setLiveIframeErrors((prev) => ({ ...prev, [cell.id]: errs }))
                          }
                        />
                      )}

                      {activeTab === 'screenshots' && (
                        <div className="space-y-2">
                          {cell.artifact && (
                            <div className="flex flex-wrap gap-1.5 text-[10px]">
                              <span className="rounded border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2 py-0.5 text-[var(--text-secondary)]">
                                Status: {cell.artifact.captureStatus}
                              </span>
                              {cell.artifact.nonEmptyRender !== null &&
                                cell.artifact.nonEmptyRender !== undefined && (
                                  <span
                                    className={`rounded border px-2 py-0.5 ${
                                      cell.artifact.nonEmptyRender
                                        ? 'border-emerald-600/35 dark:border-emerald-700/60 bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300'
                                        : 'border-rose-600/35 dark:border-rose-700/60 bg-rose-50 dark:bg-rose-950/50 text-rose-700 dark:text-rose-300'
                                    }`}
                                  >
                                    {cell.artifact.nonEmptyRender ? 'Non-empty render' : 'Blank render'}
                                  </span>
                                )}
                              {cell.artifact.animationDeltaPct !== null &&
                                cell.artifact.animationDeltaPct !== undefined && (
                                  <span className="rounded border border-indigo-600/35 dark:border-indigo-700/60 bg-indigo-50 dark:bg-indigo-950/50 px-2 py-0.5 text-indigo-700 dark:text-indigo-300">
                                    Motion Δ {cell.artifact.animationDeltaPct.toFixed(1)}%
                                  </span>
                                )}
                            </div>
                          )}
                          {cell.artifact?.captureError && (
                            <div className="rounded border border-amber-600/35 dark:border-amber-700/50 bg-amber-50 dark:bg-amber-950/40 px-2.5 py-1.5 text-[11px] text-amber-800 dark:text-amber-200">
                              {cell.artifact.captureError}
                            </div>
                          )}
                          <BenchmarkScreenshotGallery
                            screenshots={cell.artifact?.screenshots ?? []}
                          />
                        </div>
                      )}

                      {activeTab === 'console' && (
                        <div className="max-h-64 space-y-1.5 overflow-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-2.5 font-mono text-[11px]">
                          {combinedErrors.length === 0 ? (
                            <div className="text-emerald-700 dark:text-emerald-400">
                              No runtime console or page errors recorded.
                            </div>
                          ) : (
                            combinedErrors.map((entry, idx) => (
                              <div
                                key={`${entry.level}-${idx}`}
                                className={`rounded px-2 py-1 ${
                                  entry.level === 'warn'
                                    ? 'bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-200'
                                    : 'bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-200'
                                }`}
                              >
                                <span className="mr-1.5 uppercase opacity-75">[{entry.level}]</span>
                                <span>{entry.text}</span>
                              </div>
                            ))
                          )}
                        </div>
                      )}

                      {activeTab === 'source' && (
                        <div className="space-y-3">
                          <div>
                            <div className="mb-1 text-[11px] font-medium text-[var(--text-muted)]">
                              {cell.artifact?.htmlContent ? 'Extracted Artifact Source' : 'Output'}
                            </div>
                            <pre className="max-h-56 overflow-auto whitespace-pre-wrap rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-2.5 font-mono text-[11px] text-[var(--text-primary)]">
                              {cell.artifact?.htmlContent || displayOutput || '(no output yet)'}
                            </pre>
                          </div>

                          {cell.verifyOutput && (
                            <div>
                              <div className="mb-1 flex items-center gap-1.5 text-[11px] font-medium text-[var(--text-muted)]">
                                {cell.verifyOutput.exitCode === 0 ? (
                                  <CheckCircle2 className="h-3.5 w-3.5 text-emerald-700 dark:text-emerald-400" />
                                ) : (
                                  <XCircle className="h-3.5 w-3.5 text-rose-700 dark:text-rose-400" />
                                )}
                                Verify ({cell.verifyOutput.command}) — exit {cell.verifyOutput.exitCode}
                              </div>
                              <pre className="max-h-36 overflow-auto whitespace-pre-wrap rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-2 font-mono text-[11px] text-[var(--text-secondary)]">
                                {cell.verifyOutput.stdout || cell.verifyOutput.stderr || '(no output)'}
                              </pre>
                            </div>
                          )}

                          {cell.diffSummary && cell.diffSummary.filesChanged > 0 && (
                            <div>
                              <div className="mb-1 text-[11px] font-medium text-[var(--text-muted)]">
                                Git Diff ({cell.diffSummary.filesChanged} files, +{cell.diffSummary.additions}/-{cell.diffSummary.deletions})
                              </div>
                              <pre className="max-h-40 overflow-auto whitespace-pre-wrap rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-2 font-mono text-[11px] text-[var(--text-secondary)]">
                                {cell.diffSummary.patch || '(empty patch)'}
                              </pre>
                            </div>
                          )}
                        </div>
                      )}

                      {/* Structured Judge Scorecard */}
                      {cell.judgeResult && (
                        <div className="space-y-2 rounded-lg border border-purple-600/35 dark:border-purple-800/50 bg-purple-50 dark:bg-purple-950/30 p-3 text-xs">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="font-semibold text-purple-700 dark:text-purple-200">
                              Judge Score: {cell.judgeResult.score} / {cell.judgeResult.maxScore}
                            </div>
                            <span
                              className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${
                                cell.judgeResult.usedVision
                                  ? 'border-purple-500/60 bg-purple-100 dark:bg-purple-900/50 text-purple-900 dark:text-purple-100'
                                  : 'border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--text-secondary)]'
                              }`}
                            >
                              {cell.judgeResult.usedVision ? 'VLM Vision' : 'Code Only'}
                            </span>
                          </div>
                          {cell.judgeResult.error ? (
                            <div className="text-[11px] text-rose-700 dark:text-rose-300">{cell.judgeResult.error}</div>
                          ) : (
                            <>
                              {cell.judgeResult.visualSummary && (
                                <div className="text-[11px] text-purple-900/90 dark:text-purple-100/90">
                                  {cell.judgeResult.visualSummary}
                                </div>
                              )}
                              <div className="text-[11px] text-purple-700 dark:text-purple-200/80">
                                {cell.judgeResult.rationale}
                              </div>
                              {cell.judgeResult.criteriaScores &&
                                cell.judgeResult.criteriaScores.length > 0 && (
                                  <div className="space-y-1.5 pt-1">
                                    {cell.judgeResult.criteriaScores.map((crit) => {
                                      const pct =
                                        crit.maxScore > 0
                                          ? Math.min(100, Math.round((crit.score / crit.maxScore) * 100))
                                          : 0;
                                      return (
                                        <div key={crit.criterionId} className="space-y-0.5 text-[10px]">
                                          <div className="flex items-center justify-between text-purple-900 dark:text-purple-100">
                                            <span>{crit.name}</span>
                                            <span className="font-mono">
                                              {crit.score}/{crit.maxScore}
                                            </span>
                                          </div>
                                          <div className="h-1.5 w-full overflow-hidden rounded bg-purple-50 dark:bg-purple-950">
                                            <div
                                              className="h-full rounded bg-purple-600 dark:bg-purple-400"
                                              style={{ width: `${pct}%` }}
                                            />
                                          </div>
                                          {crit.notes && (
                                            <div className="text-purple-700 dark:text-purple-200/70">{crit.notes}</div>
                                          )}
                                        </div>
                                      );
                                    })}
                                  </div>
                                )}
                            </>
                          )}
                        </div>
                      )}
                    </div>

                    {/* Human Rating & Session Link */}
                    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-2.5">
                      <div className="flex items-center gap-1">
                        {[1, 2, 3, 4, 5].map((star) => {
                          const active = (cell.humanReview?.rating ?? 0) >= star;
                          return (
                            <button
                              key={star}
                              type="button"
                              onClick={() => void handleReview(cell.id, { rating: star })}
                              className="p-0.5 text-[var(--text-muted)] hover:text-amber-800 dark:hover:text-amber-400"
                              title={`Rate ${star}/5`}
                            >
                              <Star
                                className={`h-3.5 w-3.5 ${
                                  active ? 'fill-amber-500 dark:fill-amber-400 text-amber-800 dark:text-amber-400' : ''
                                }`}
                              />
                            </button>
                          );
                        })}
                      </div>
                      {cell.sessionId && onOpenSession && !blindMode && (
                        <button
                          type="button"
                          onClick={() => onOpenSession(cell.sessionId!)}
                          className="text-[11px] font-medium text-indigo-700 dark:text-indigo-400 hover:text-indigo-700 dark:hover:text-indigo-300"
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
