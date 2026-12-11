import { useCallback, useEffect, useState } from 'react';
import { BarChart3, Play, Plus, RefreshCw, Trash2, Trophy } from 'lucide-react';
import { apiClient } from '../../api/client';
import type {
  BenchmarkCellDto,
  BenchmarkRunDto,
  BenchmarkSuiteDto,
  CreateBenchmarkRunInput,
  CreateBenchmarkSuiteInput,
  ProviderAccountDto,
  RepoDto,
  RunnerDto,
} from '../../api/types';
import { BenchmarkConfigEditor } from './BenchmarkConfigEditor';
import { BenchmarkRunDetail } from './BenchmarkRunDetail';

export interface BenchmarksViewProps {
  providers: ProviderAccountDto[];
  repos: RepoDto[];
  runners: RunnerDto[];
  onOpenSession?: (sessionId: string) => void;
}

type BenchmarkTab = 'runs' | 'suites' | 'new';

export function BenchmarksView({
  providers,
  repos,
  runners,
  onOpenSession,
}: BenchmarksViewProps) {
  const [tab, setTab] = useState<BenchmarkTab>('runs');
  const [suites, setSuites] = useState<BenchmarkSuiteDto[]>([]);
  const [runs, setRuns] = useState<BenchmarkRunDto[]>([]);
  const [activeRun, setActiveRun] = useState<{
    run: BenchmarkRunDto;
    cells: BenchmarkCellDto[];
  } | null>(null);
  const [editingSuite, setEditingSuite] = useState<BenchmarkSuiteDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const [s, r] = await Promise.all([
        apiClient.listBenchmarkSuites(),
        apiClient.listBenchmarkRuns(),
      ]);
      setSuites(s);
      setRuns(r);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const openRun = async (runId: string) => {
    setBusy(true);
    try {
      const detail = await apiClient.getBenchmarkRun(runId);
      setActiveRun(detail);
    } finally {
      setBusy(false);
    }
  };

  const handleRunNow = async (input: CreateBenchmarkRunInput) => {
    setBusy(true);
    try {
      const created = await apiClient.startBenchmarkRun(input);
      setRuns((prev) => [created.run, ...prev]);
      setActiveRun(created);
      setEditingSuite(null);
      setTab('runs');
    } finally {
      setBusy(false);
    }
  };

  const handleRunSuite = async (suiteId: string) => {
    setBusy(true);
    try {
      const created = await apiClient.startBenchmarkRun({ suiteId });
      setRuns((prev) => [created.run, ...prev]);
      setActiveRun(created);
      setTab('runs');
    } finally {
      setBusy(false);
    }
  };

  const handleSaveSuite = async (input: CreateBenchmarkSuiteInput, existingSuiteId?: string) => {
    setBusy(true);
    try {
      if (existingSuiteId) {
        const updated = await apiClient.updateBenchmarkSuite(existingSuiteId, input);
        setSuites((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
      } else {
        const created = await apiClient.createBenchmarkSuite(input);
        setSuites((prev) => [created, ...prev]);
      }
      setEditingSuite(null);
      setTab('suites');
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteSuite = async (id: string) => {
    await apiClient.deleteBenchmarkSuite(id);
    setSuites((prev) => prev.filter((s) => s.id !== id));
  };

  const handleDeleteRun = async (id: string) => {
    await apiClient.deleteBenchmarkRun(id);
    setRuns((prev) => prev.filter((r) => r.id !== id));
  };

  const handleRerun = async (run: BenchmarkRunDto) => {
    await handleRunNow({
      name: `${run.name} (re-run)`,
      mode: run.mode,
      targets: run.configSnapshot.targets,
      ...(run.configSnapshot.inferenceConfig
        ? { inferenceConfig: run.configSnapshot.inferenceConfig }
        : {}),
      ...(run.configSnapshot.agenticConfig
        ? { agenticConfig: run.configSnapshot.agenticConfig }
        : {}),
      ...(run.configSnapshot.judgeConfig ? { judgeConfig: run.configSnapshot.judgeConfig } : {}),
    });
  };

  if (activeRun) {
    return (
      <div className="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain">
        <div className="mx-auto max-w-7xl p-4 sm:p-6">
          <BenchmarkRunDetail
            initialRun={activeRun.run}
            initialCells={activeRun.cells}
            allRuns={runs}
            providers={providers}
            onBack={() => {
              setActiveRun(null);
              void loadAll();
            }}
            onRerun={(r) => void handleRerun(r)}
            onOpenSession={onOpenSession}
          />
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain">
      <div className="mx-auto max-w-6xl space-y-6 p-4 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-indigo-500/20 dark:bg-indigo-600/20 text-indigo-700 dark:text-indigo-400">
            <BarChart3 className="h-5 w-5" />
          </div>
          <div>
            <h1 className="text-lg font-semibold text-[var(--text-primary)]">Benchmarks</h1>
            <p className="text-xs text-[var(--text-muted)]">
              Inference throughput & TTFT matrices and isolated Agentic harness evaluations.
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void loadAll()}
            className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] p-2 text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)]"
            title="Refresh"
          >
            <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
          </button>
          <button
            type="button"
            onClick={() => {
              setEditingSuite(null);
              setTab('new');
            }}
            className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-indigo-500"
          >
            <Plus className="h-4 w-4" /> New Benchmark
          </button>
        </div>
      </div>

      {/* Tabs */}
      <div className="flex gap-1 border-b border-[var(--border-subtle)] text-xs font-medium">
        {(
          [
            { id: 'runs', label: `Run History (${runs.length})` },
            { id: 'suites', label: `Saved Suites (${suites.length})` },
            { id: 'new', label: editingSuite ? 'Edit Suite' : 'Quick Compare / New Suite' },
          ] as const
        ).map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={() => setTab(item.id)}
            className={`border-b-2 px-3 py-2 transition ${
              tab === item.id
                ? 'border-indigo-500 text-indigo-700 dark:text-indigo-300'
                : 'border-transparent text-[var(--text-muted)] hover:text-[var(--text-primary)]'
            }`}
          >
            {item.label}
          </button>
        ))}
      </div>

      {tab === 'new' && (
        <BenchmarkConfigEditor
          providers={providers}
          repos={repos}
          runners={runners}
          initialSuite={editingSuite}
          busy={busy}
          onRunNow={handleRunNow}
          onSaveSuite={handleSaveSuite}
          onCancelEdit={editingSuite ? () => { setEditingSuite(null); setTab('suites'); } : undefined}
        />
      )}

      {tab === 'suites' && (
        <div className="grid gap-4 sm:grid-cols-2">
          {suites.map((suite) => (
            <div
              key={suite.id}
              className="flex flex-col justify-between space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4"
            >
              <div>
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold text-[var(--text-primary)]">{suite.name}</h3>
                  <span className="rounded-full border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-2 py-0.5 text-[10px] uppercase text-[var(--text-secondary)]">
                    {suite.mode}
                  </span>
                </div>
                {suite.description && (
                  <p className="mt-1 text-xs text-[var(--text-muted)]">{suite.description}</p>
                )}
                <p className="mt-2 text-[11px] text-[var(--text-muted)]">
                  {suite.targets.length} target(s) · Updated{' '}
                  {new Date(suite.updatedAt).toLocaleDateString()}
                </p>
              </div>
              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => {
                    setEditingSuite(suite);
                    setTab('new');
                  }}
                  className="rounded-md border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-2.5 py-1 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)]"
                >
                  Edit
                </button>
                <button
                  type="button"
                  onClick={() => void handleDeleteSuite(suite.id)}
                  className="rounded-md border border-[var(--border-strong)] bg-[var(--bg-subtle)] p-1.5 text-[var(--text-muted)] hover:text-rose-700 dark:hover:text-rose-400"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleRunSuite(suite.id)}
                  className="inline-flex items-center gap-1 rounded-md bg-indigo-600 px-3 py-1 text-xs font-semibold text-white hover:bg-indigo-500"
                >
                  <Play className="h-3 w-3" /> Run
                </button>
              </div>
            </div>
          ))}
          {suites.length === 0 && !loading && (
            <div className="col-span-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-8 text-center text-xs text-[var(--text-muted)]">
              No saved benchmark suites yet. Create one in &ldquo;Quick Compare / New Suite&rdquo;.
            </div>
          )}
        </div>
      )}

      {tab === 'runs' && (
        <div className="space-y-2">
          {runs.map((run) => (
            <div
              key={run.id}
              className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 hover:border-[var(--border-strong)]"
            >
              <button
                type="button"
                onClick={() => void openRun(run.id)}
                className="flex-1 text-left"
              >
                <div className="flex items-center gap-2">
                  <span className="text-sm font-semibold text-[var(--text-primary)]">{run.name}</span>
                  <span className="rounded-full border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-2 py-0.5 text-[10px] uppercase text-[var(--text-secondary)]">
                    {run.mode}
                  </span>
                  <span className="rounded-full border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2 py-0.5 text-[10px] text-[var(--text-secondary)]">
                    {run.status}
                  </span>
                  {run.winnerCellId && (
                    <span className="inline-flex items-center gap-1 text-[11px] text-amber-800 dark:text-amber-400">
                      <Trophy className="h-3 w-3" /> Winner picked
                    </span>
                  )}
                </div>
                <div className="mt-1 text-xs text-[var(--text-muted)]">
                  {run.configSnapshot.targets.length} targets ·{' '}
                  {run.summary
                    ? `${run.summary.completedCells}/${run.summary.totalCells} completed · $${run.summary.totalCostUsd.toFixed(4)}`
                    : 'Pending'}{' '}
                  · {new Date(run.createdAt).toLocaleString()}
                </div>
              </button>
              <button
                type="button"
                onClick={() => void handleDeleteRun(run.id)}
                className="rounded-md border border-[var(--border-subtle)] p-1.5 text-[var(--text-muted)] hover:border-[var(--border-strong)] hover:text-rose-700 dark:hover:text-rose-400"
                title="Delete run"
              >
                <Trash2 className="h-4 w-4" />
              </button>
            </div>
          ))}
          {runs.length === 0 && !loading && (
            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-8 text-center text-xs text-[var(--text-muted)]">
              No benchmark runs yet. Click &ldquo;New Benchmark&rdquo; to start a Quick Compare or Suite run.
            </div>
          )}
        </div>
      )}
      </div>
    </div>
  );
}
