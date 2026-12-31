import { useCallback, useEffect, useState } from 'react';
import {
  AlertCircle,
  BarChart3,
  Clock,
  Cpu,
  GitMerge,
  Loader2,
  RefreshCw,
  ShieldAlert,
  TrendingDown,
  TrendingUp,
} from 'lucide-react';
import { apiClient } from '../../api/client';
import type {
  AnalyticsRange,
  CostTier,
  DashboardAnalyticsResponse,
  ModelShipQuality,
  ProjectDto,
} from '../../api/types';
import { formatDurationMs, formatTokens, formatUsd } from '../../utils/format';

export interface DashboardAnalyticsTabProps {
  projects: ProjectDto[];
}

const RANGE_OPTIONS: Array<{ value: AnalyticsRange; label: string }> = [
  { value: '7d', label: '7d' },
  { value: '30d', label: '30d' },
  { value: '90d', label: '90d' },
];

function tierBadge(tier: CostTier): { label: string; className: string } {
  if (tier === 'local') {
    return {
      label: 'Local',
      className: 'border-emerald-600/35 bg-emerald-500/15 text-emerald-700 dark:text-emerald-400',
    };
  }
  if (tier === 'subscription') {
    return {
      label: 'Subscription',
      className: 'border-sky-600/35 bg-sky-500/15 text-sky-700 dark:text-sky-400',
    };
  }
  return {
    label: 'Metered API',
    className: 'border-amber-600/35 bg-amber-500/15 text-amber-800 dark:text-amber-300',
  };
}

function formatCellRate(rate: number | null, turns: number): string {
  if (turns === 0 || rate === null) return '—';
  return `${rate}%`;
}

/** `1.00` = clean first try; `1.25` = a quarter of evaluated PRs needed a fix. */
function formatAvgPasses(value: number | null): string {
  return value === null ? '—' : value.toFixed(2);
}

function prsCellTitle(sq: ModelShipQuality): string {
  const mixed = sq.mixedPrs > 0 ? ` · ${sq.mixedPrs} mixed-model` : '';
  return `${sq.mergedPrs} merged · ${sq.attributedPrs} attributed${mixed}`;
}

export interface DashboardAnalyticsContentProps {
  data: DashboardAnalyticsResponse;
  range: AnalyticsRange;
  metric: 'turns' | 'tokens';
  onMetricChange: (metric: 'turns' | 'tokens') => void;
}

/**
 * Presentational analytics body (KPI strip, reliability, speed, ship quality,
 * and model capability matrix). Split out of {@link DashboardAnalyticsTab} so
 * it can be rendered with fixture data in SSR tests.
 */
export function DashboardAnalyticsContent({
  data,
  range,
  metric,
  onMetricChange,
}: DashboardAnalyticsContentProps) {
  const kpis = data.kpis;
  const maxModelP95 = Math.max(
    1,
    ...(data.speedBottlenecks.byModel.map((m) => m.p95Ms ?? m.medianMs ?? 0) ?? [1]),
  );
  const totalPhaseMs = (data.speedBottlenecks.phaseDurations ?? []).reduce(
    (acc, p) => acc + p.totalMs,
    0,
  );

  return (
    <div className="space-y-4">
      {/* Top KPI Strip */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-6">
        <div
          className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5"
          title="% of non-cancelled turns served by local providers"
        >
          <div className="text-[11px] font-medium text-[var(--text-muted)]">
            Local Offload Share
          </div>
          <div className="mt-1 flex items-baseline gap-2">
            <span className="text-xl font-bold text-emerald-700 dark:text-emerald-400">
              {kpis.localOffloadPct !== null ? `${kpis.localOffloadPct}%` : '—'}
            </span>
            {kpis.localOffloadDeltaPts !== null && (
              <span
                className={`inline-flex items-center gap-0.5 text-[11px] font-medium ${
                  kpis.localOffloadDeltaPts >= 0
                    ? 'text-emerald-700 dark:text-emerald-400'
                    : 'text-amber-700 dark:text-amber-400'
                }`}
              >
                {kpis.localOffloadDeltaPts >= 0 ? (
                  <TrendingUp className="h-3 w-3" />
                ) : (
                  <TrendingDown className="h-3 w-3" />
                )}
                {kpis.localOffloadDeltaPts > 0 ? '+' : ''}
                {kpis.localOffloadDeltaPts} pts
              </span>
            )}
          </div>
        </div>

        <div
          className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5"
          title={
            data.shipQuality.firstPassCiTotal > 0
              ? `${data.shipQuality.firstPassCiPassed} of ${data.shipQuality.firstPassCiTotal} evaluated PRs passed CI with 0 automated CI fix attempts`
              : 'No CI-evaluated PRs in this range'
          }
        >
          <div className="text-[11px] font-medium text-[var(--text-muted)]">
            First-Pass CI Rate
          </div>
          <div className="mt-1 text-xl font-bold text-indigo-700 dark:text-indigo-400">
            {kpis.firstPassCiRate !== null ? `${kpis.firstPassCiRate}%` : '—'}
          </div>
          {kpis.avgCiPasses !== null && (
            <div className="mt-0.5 text-[10px] text-[var(--text-muted)]">
              avg {formatAvgPasses(kpis.avgCiPasses)} passes
            </div>
          )}
        </div>

        <div
          className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5"
          title={
            data.shipQuality.firstPassReviewTotal > 0
              ? `${data.shipQuality.firstPassReviewPassed} of ${data.shipQuality.firstPassReviewTotal} reviewed PRs passed review (approve/comment) with 0 review fix attempts`
              : 'No PR reviews evaluated in this range'
          }
        >
          <div className="text-[11px] font-medium text-[var(--text-muted)]">
            First-Pass Review Rate
          </div>
          <div className="mt-1 text-xl font-bold text-violet-700 dark:text-violet-400">
            {kpis.firstPassReviewRate !== null ? `${kpis.firstPassReviewRate}%` : '—'}
          </div>
          {kpis.avgReviewPasses !== null && (
            <div className="mt-0.5 text-[10px] text-[var(--text-muted)]">
              avg {formatAvgPasses(kpis.avgReviewPasses)} passes
            </div>
          )}
        </div>

        <div
          className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5"
          title={`Timeouts: ${kpis.fallbackBreakdown.timeout} · 429 Quota: ${kpis.fallbackBreakdown.rate_limit} · Crashes: ${kpis.fallbackBreakdown.crash} · Disconnects: ${kpis.fallbackBreakdown.runner_disconnect}`}
        >
          <div className="text-[11px] font-medium text-[var(--text-muted)]">
            Fallback Triggers
          </div>
          <div className="mt-1 text-xl font-bold text-amber-700 dark:text-amber-400">
            {kpis.fallbackCount}
          </div>
          <div className="mt-0.5 truncate text-[10px] text-[var(--text-muted)]">
            {kpis.fallbackBreakdown.timeout} TO · {kpis.fallbackBreakdown.rate_limit} 429 ·{' '}
            {kpis.fallbackBreakdown.crash} err
          </div>
        </div>

        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5">
          <div className="text-[11px] font-medium text-[var(--text-muted)]">
            Median Turn Time
          </div>
          <div className="mt-1 text-xl font-bold text-[var(--text-primary)]">
            {kpis.medianTurnMs !== null ? formatDurationMs(kpis.medianTurnMs) : '—'}
          </div>
        </div>

        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5">
          <div className="text-[11px] font-medium text-[var(--text-muted)]">
            Metered API Spend
          </div>
          <div className="mt-1 text-xl font-bold text-amber-800 dark:text-amber-300">
            {kpis.meteredTurns > 0 ? formatUsd(kpis.meteredCostUsd) : '—'}
          </div>
          <div className="mt-0.5 text-[10px] text-[var(--text-muted)]">
            {kpis.meteredTurns > 0
              ? `${kpis.meteredTurns} metered turn${kpis.meteredTurns === 1 ? '' : 's'}`
              : 'No metered turns'}
          </div>
        </div>
      </div>

      {/* 1. Cost Tier Split by Phase */}
      <section className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 sm:p-5">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="flex items-center gap-2 text-sm font-semibold text-[var(--text-primary)]">
              <BarChart3 className="h-4 w-4 text-emerald-700 dark:text-emerald-400" />
              Cost Tier Split by Phase
            </h3>
            <p className="text-[11px] text-[var(--text-muted)]">
              Dollars shown strictly for Metered API providers (never synthetic CLI estimates).
            </p>
          </div>
          <div className="inline-flex rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-0.5">
            {(['turns', 'tokens'] as const).map((m) => (
              <button
                key={m}
                type="button"
                onClick={() => onMetricChange(m)}
                className={`rounded-lg px-2.5 py-1 text-xs font-medium capitalize ${
                  metric === m
                    ? 'bg-indigo-600 text-white'
                    : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                }`}
              >
                {m}
              </button>
            ))}
          </div>
        </div>

        <div className="mb-3 flex flex-wrap items-center gap-3 text-[11px] text-[var(--text-secondary)]">
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-sm bg-emerald-500" />
            Local (free)
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-sm bg-sky-500" />
            Subscription (flat fee)
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-sm bg-amber-500" />
            Metered API ($)
          </span>
        </div>

        <div className="space-y-3">
          {data.costTierByPhase.map((bucket) => {
            const localVal = metric === 'turns' ? bucket.localTurns : bucket.localTokens;
            const subVal =
              metric === 'turns' ? bucket.subscriptionTurns : bucket.subscriptionTokens;
            const metVal = metric === 'turns' ? bucket.meteredTurns : bucket.meteredTokens;
            const total = localVal + subVal + metVal;
            const pct = (v: number) => (total > 0 ? Math.round((v / total) * 100) : 0);

            return (
              <div key={bucket.bucket} className="space-y-1">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="font-medium text-[var(--text-primary)]">{bucket.label}</span>
                  <div className="flex flex-wrap items-center gap-3 font-mono text-[11px] text-[var(--text-muted)]">
                    {total > 0 ? (
                      <>
                        <span className="text-emerald-700 dark:text-emerald-400">
                          {pct(localVal)}% Local
                        </span>
                        <span className="text-sky-700 dark:text-sky-400">
                          {pct(subVal)}% Sub
                        </span>
                        <span className="text-amber-800 dark:text-amber-300">
                          {pct(metVal)}% API
                          {bucket.meteredTurns > 0
                            ? ` (${formatUsd(bucket.meteredCostUsd)})`
                            : ''}
                        </span>
                        <span>
                          ({metric === 'turns' ? `${total}t` : formatTokens(total)})
                        </span>
                      </>
                    ) : (
                      <span>No activity</span>
                    )}
                  </div>
                </div>
                <div className="flex h-3 overflow-hidden rounded-full bg-[var(--bg-elevated)]">
                  {total > 0 && (
                    <>
                      {localVal > 0 && (
                        <div
                          className="bg-emerald-500 transition-all"
                          style={{ width: `${(localVal / total) * 100}%` }}
                        />
                      )}
                      {subVal > 0 && (
                        <div
                          className="bg-sky-500 transition-all"
                          style={{ width: `${(subVal / total) * 100}%` }}
                        />
                      )}
                      {metVal > 0 && (
                        <div
                          className="bg-amber-500 transition-all"
                          style={{ width: `${(metVal / total) * 100}%` }}
                        />
                      )}
                    </>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </section>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {/* 2. Reliability & Fallbacks */}
        <section className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 sm:p-5">
          <div className="mb-3 flex items-center justify-between gap-2">
            <div>
              <h3 className="flex items-center gap-2 text-sm font-semibold text-[var(--text-primary)]">
                <ShieldAlert className="h-4 w-4 text-amber-600 dark:text-amber-400" />
                Reliability &amp; Fallbacks
              </h3>
              <p className="text-[11px] text-[var(--text-muted)]">
                Turn completion % per provider (excludes cancelled turns) — measures execution
                reliability, not code quality.
              </p>
            </div>
          </div>

          <div className="mb-3 grid grid-cols-2 gap-2 text-[11px] sm:grid-cols-4">
            <div className="rounded-xl bg-[var(--bg-elevated)] p-2">
              <div className="text-[var(--text-muted)]">Timeout</div>
              <div className="font-mono text-sm font-bold text-orange-600 dark:text-orange-400">
                {data.reliability.fallbackCauses.timeout}
              </div>
            </div>
            <div className="rounded-xl bg-[var(--bg-elevated)] p-2">
              <div className="text-[var(--text-muted)]">429 / Quota</div>
              <div className="font-mono text-sm font-bold text-amber-700 dark:text-amber-400">
                {data.reliability.fallbackCauses.rate_limit}
              </div>
            </div>
            <div className="rounded-xl bg-[var(--bg-elevated)] p-2">
              <div className="text-[var(--text-muted)]">Crash / Err</div>
              <div className="font-mono text-sm font-bold text-rose-700 dark:text-rose-400">
                {data.reliability.fallbackCauses.crash}
              </div>
            </div>
            <div className="rounded-xl bg-[var(--bg-elevated)] p-2">
              <div className="text-[var(--text-muted)]">Disconnect</div>
              <div className="font-mono text-sm font-bold text-sky-700 dark:text-sky-400">
                {data.reliability.fallbackCauses.runner_disconnect}
              </div>
            </div>
          </div>

          {data.reliability.byProvider.length > 0 ? (
            <div className="space-y-2.5">
              {data.reliability.byProvider.map((p) => {
                const rate = p.successRate ?? 0;
                const badge = tierBadge(p.costTier);
                return (
                  <div key={p.providerId} className="space-y-1 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span className="truncate font-medium text-[var(--text-primary)]">
                          {p.name}
                        </span>
                        <span
                          className={`shrink-0 rounded border px-1 py-0.5 text-[9px] font-semibold ${badge.className}`}
                        >
                          {badge.label}
                        </span>
                      </div>
                      <span className="shrink-0 font-mono text-[11px] text-[var(--text-secondary)]">
                        {p.successRate !== null ? `${p.successRate}%` : '—'} · {p.turns}t
                      </span>
                    </div>
                    <div className="h-2 overflow-hidden rounded-full bg-[var(--bg-elevated)]">
                      <div
                        className={`h-full rounded-full ${
                          rate >= 90
                            ? 'bg-emerald-500'
                            : rate >= 75
                              ? 'bg-amber-500'
                              : 'bg-rose-500'
                        }`}
                        style={{ width: `${rate}%` }}
                      />
                    </div>
                    {(p.timeouts > 0 || p.rateLimits > 0 || p.crashes > 0 || p.runnerDisconnects > 0) && (
                      <div className="flex flex-wrap gap-2 text-[10px] text-[var(--text-muted)]">
                        {p.timeouts > 0 && <span>{p.timeouts} timeout</span>}
                        {p.rateLimits > 0 && <span>{p.rateLimits} 429</span>}
                        {p.crashes > 0 && <span>{p.crashes} crash</span>}
                        {p.runnerDisconnects > 0 && (
                          <span>{p.runnerDisconnects} disconnect</span>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          ) : (
            <p className="py-4 text-center text-xs text-[var(--text-muted)]">
              No turns recorded in this range.
            </p>
          )}
        </section>

        {/* 3. Speed & Phase Bottlenecks */}
        <section className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 sm:p-5">
          <h3 className="mb-3 flex items-center gap-2 text-sm font-semibold text-[var(--text-primary)]">
            <Clock className="h-4 w-4 text-indigo-700 dark:text-indigo-400" />
            Speed &amp; Phase Bottlenecks
          </h3>

          {data.speedBottlenecks.byModel.length > 0 ? (
            <div className="space-y-2.5">
              {data.speedBottlenecks.byModel.slice(0, 6).map((m) => (
                <div key={`${m.providerId}::${m.modelId}`} className="space-y-1 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate font-medium text-[var(--text-primary)]">
                      {m.label}
                    </span>
                    <span className="shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
                      p50 {formatDurationMs(m.medianMs)} · p95 {formatDurationMs(m.p95Ms)}
                    </span>
                  </div>
                  <div className="relative h-2 overflow-hidden rounded-full bg-[var(--bg-elevated)]">
                    {m.p95Ms !== null && (
                      <div
                        className="h-full rounded-full bg-indigo-500/35"
                        style={{ width: `${Math.max(4, (m.p95Ms / maxModelP95) * 100)}%` }}
                      />
                    )}
                    {m.medianMs !== null && (
                      <div
                        className="absolute inset-y-0 left-0 rounded-full bg-indigo-500"
                        style={{ width: `${Math.max(3, (m.medianMs / maxModelP95) * 100)}%` }}
                      />
                    )}
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <p className="py-2 text-xs text-[var(--text-muted)]">
              No completed turn latency samples yet.
            </p>
          )}

          <div className="mt-4 border-t border-[var(--border-subtle)] pt-3">
            <div className="mb-2 text-[11px] font-semibold text-[var(--text-secondary)]">
              Time by Phase (Active Compute vs. Waiting on User)
            </div>
            {totalPhaseMs > 0 ? (
              <div className="space-y-1.5">
                {data.speedBottlenecks.phaseDurations.slice(0, 5).map((pd) => (
                  <div
                    key={`${pd.kind}:${pd.phase}`}
                    className="flex items-center justify-between gap-2 text-[11px]"
                  >
                    <span className="flex items-center gap-1.5 text-[var(--text-primary)]">
                      <span
                        className={`h-2 w-2 rounded-full ${
                          pd.kind === 'waiting_user'
                            ? 'bg-amber-400'
                            : pd.kind === 'ship_wait'
                              ? 'bg-sky-400'
                              : 'bg-emerald-400'
                        }`}
                      />
                      {pd.label}
                    </span>
                    <span className="font-mono text-[var(--text-muted)]">
                      {formatDurationMs(pd.totalMs)} ({Math.round((pd.totalMs / totalPhaseMs) * 100)}%)
                    </span>
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-[11px] text-[var(--text-muted)]">
                Phase transition timing will populate as sessions progress.
              </p>
            )}
          </div>
        </section>
      </div>

      {/* 4. Ship Quality & Autonomy */}
      <section className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 sm:p-5">
        <h3 className="flex items-center gap-2 text-sm font-semibold text-[var(--text-primary)]">
          <GitMerge className="h-4 w-4 text-emerald-700 dark:text-emerald-400" />
          Ship Quality &amp; Autonomy
        </h3>
        <p className="mt-1 text-[11px] text-[var(--text-muted)]">
          Ship runs created in this range. First-Pass CI and First-Pass Review count evaluated runs
          only (skipped/unreviewed runs excluded). Avg Passes = 1 + fix attempts; manual ship
          retries reset fix attempt counters.
        </p>
        <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
          <div className="rounded-xl bg-[var(--bg-elevated)] p-3">
            <div className="text-[11px] text-[var(--text-muted)]">Total Ship Runs</div>
            <div className="mt-0.5 text-lg font-bold text-[var(--text-primary)]">
              {data.shipQuality.totalShipRuns}
            </div>
          </div>
          <div
            className="rounded-xl bg-[var(--bg-elevated)] p-3"
            title={`${data.shipQuality.firstPassCiPassed} of ${data.shipQuality.firstPassCiTotal} evaluated PRs`}
          >
            <div className="text-[11px] text-[var(--text-muted)]">First-Pass CI</div>
            <div className="mt-0.5 text-lg font-bold text-indigo-700 dark:text-indigo-400">
              {data.shipQuality.firstPassCiRate !== null
                ? `${data.shipQuality.firstPassCiRate}%`
                : '—'}
            </div>
          </div>
          <div
            className="rounded-xl bg-[var(--bg-elevated)] p-3"
            title={`${data.shipQuality.firstPassReviewPassed} of ${data.shipQuality.firstPassReviewTotal} reviewed PRs (approve/comment with 0 fix attempts)`}
          >
            <div className="text-[11px] text-[var(--text-muted)]">First-Pass Review</div>
            <div className="mt-0.5 text-lg font-bold text-violet-700 dark:text-violet-400">
              {data.shipQuality.firstPassReviewRate !== null
                ? `${data.shipQuality.firstPassReviewRate}%`
                : '—'}
            </div>
          </div>
          <div
            className="rounded-xl bg-[var(--bg-elevated)] p-3"
            title={`${data.shipQuality.avgCiFixAttempts} avg fix attempts across ${data.shipQuality.firstPassCiTotal} CI-evaluated PRs (1.0 = passed first try)`}
          >
            <div className="text-[11px] text-[var(--text-muted)]">Avg CI Passes / PR</div>
            <div className="mt-0.5 text-lg font-bold text-[var(--text-primary)]">
              {formatAvgPasses(data.shipQuality.avgCiPasses)}
            </div>
          </div>
          <div
            className="rounded-xl bg-[var(--bg-elevated)] p-3"
            title={`${data.shipQuality.avgReviewFixAttempts} avg review fixes across ${data.shipQuality.firstPassReviewTotal} reviewed PRs (1.0 = cleared first try)`}
          >
            <div className="text-[11px] text-[var(--text-muted)]">Avg Review Passes / PR</div>
            <div className="mt-0.5 text-lg font-bold text-[var(--text-primary)]">
              {formatAvgPasses(data.shipQuality.avgReviewPasses)}
            </div>
          </div>
          <div
            className="rounded-xl bg-[var(--bg-elevated)] p-3"
            title={`${data.shipQuality.mergedCount} merged / (${data.shipQuality.mergedCount} merged + ${data.shipQuality.failedCount} failed + ${data.shipQuality.stalledCount} stalled)`}
          >
            <div className="text-[11px] text-[var(--text-muted)]">Merge Rate</div>
            <div className="mt-0.5 text-lg font-bold text-emerald-700 dark:text-emerald-400">
              {data.shipQuality.mergeRate !== null ? `${data.shipQuality.mergeRate}%` : '—'}
            </div>
            <div className="text-[10px] text-[var(--text-muted)]">
              {data.shipQuality.mergedCount} merged · {data.shipQuality.failedCount} failed ·{' '}
              {data.shipQuality.stalledCount} stalled
            </div>
          </div>
        </div>
      </section>

      {/* 5. Model Capability Matrix */}
      <section className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 sm:p-5">
        <div className="mb-3 flex items-center justify-between gap-2">
          <div>
            <h3 className="flex items-center gap-2 text-sm font-semibold text-[var(--text-primary)]">
              <Cpu className="h-4 w-4 text-indigo-700 dark:text-indigo-400" />
              Model Capability Matrix
            </h3>
            <p className="text-[11px] text-[var(--text-muted)]">
              Code quality attributed to the primary implement model of each PR (by tokens;
              fallback to latest non-review turn), plus overall turn reliability and speed. 1.0
              avg passes = clean first try; manual ship retries reset fix counters.
            </p>
          </div>
        </div>

        {data.modelMatrix.length > 0 ? (
          <>
            {/* Mobile Cards */}
            <div className="space-y-2.5 sm:hidden">
              {data.modelMatrix.map((row) => {
                const badge = tierBadge(row.costTier);
                const sq = row.shipQuality;
                return (
                  <div
                    key={`${row.providerId}::${row.modelId}`}
                    className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 p-3 text-xs"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate font-semibold text-[var(--text-primary)]">
                        {row.label}
                      </span>
                      <span
                        className={`shrink-0 rounded border px-1.5 py-0.5 text-[10px] font-semibold ${badge.className}`}
                      >
                        {badge.label}
                      </span>
                    </div>
                    <div className="mt-2 text-[10px] font-medium uppercase tracking-wide text-[var(--text-muted)]">
                      Ship quality &amp; reliability
                    </div>
                    <div className="mt-1 grid grid-cols-2 gap-1.5 text-[11px]">
                      <div title={prsCellTitle(sq)}>
                        PRs: <strong>{sq.attributedPrs > 0 ? sq.attributedPrs : '—'}</strong>
                      </div>
                      <div
                        title={
                          sq.ciEvaluated > 0
                            ? `${sq.firstPassCiPassed} of ${sq.ciEvaluated} CI-evaluated PRs passed on first try`
                            : undefined
                        }
                      >
                        1st-Pass CI:{' '}
                        <strong>
                          {sq.firstPassCiRate !== null ? `${sq.firstPassCiRate}%` : '—'}
                        </strong>
                      </div>
                      <div
                        title={
                          sq.ciEvaluated > 0
                            ? `${sq.avgCiFixAttempts} avg CI fixes across ${sq.ciEvaluated} evaluated PRs (failed/stalled counted at attempts reached)`
                            : undefined
                        }
                      >
                        Avg CI Passes: <strong>{formatAvgPasses(sq.avgCiPasses)}</strong>
                      </div>
                      <div
                        title={
                          sq.reviewEvaluated > 0
                            ? `${sq.firstPassReviewPassed} of ${sq.reviewEvaluated} reviewed PRs cleared on first try`
                            : undefined
                        }
                      >
                        1st-Pass Review:{' '}
                        <strong>
                          {sq.firstPassReviewRate !== null ? `${sq.firstPassReviewRate}%` : '—'}
                        </strong>
                      </div>
                      <div
                        title={
                          sq.reviewEvaluated > 0
                            ? `${sq.avgReviewFixAttempts} avg review fixes across ${sq.reviewEvaluated} reviewed PRs`
                            : undefined
                        }
                      >
                        Avg Rev Passes: <strong>{formatAvgPasses(sq.avgReviewPasses)}</strong>
                      </div>
                      <div
                        title={
                          row.totalTurns > 0
                            ? `${row.successTurns} of ${row.totalTurns} non-cancelled turns completed cleanly`
                            : undefined
                        }
                      >
                        Reliability:{' '}
                        <strong>{formatCellRate(row.successRate, row.totalTurns)}</strong>
                      </div>
                      <div
                        title={`${row.failoverOutTurns} of ${row.totalTurns} turns failed over to another provider`}
                      >
                        Fallback Out:{' '}
                        {row.fallbackOutPct !== null ? `${row.fallbackOutPct}%` : '—'}
                      </div>
                      <div>
                        Median:{' '}
                        {row.medianTurnMs !== null ? formatDurationMs(row.medianTurnMs) : '—'}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Desktop Table */}
            <div className="hidden overflow-x-auto sm:block">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-[var(--border-subtle)] text-[11px] text-[var(--text-muted)]">
                    <th className="py-2 pr-3 font-medium">Model</th>
                    <th className="py-2 pr-3 font-medium">Tier</th>
                    <th
                      className="py-2 pr-3 text-right font-medium"
                      title="PRs attributed to this model as the primary implement model (by tokens)"
                    >
                      PRs
                    </th>
                    <th
                      className="py-2 pr-3 text-right font-medium"
                      title="CI-evaluated PRs that passed with 0 automated CI fix attempts"
                    >
                      1st-Pass CI
                    </th>
                    <th
                      className="py-2 pr-3 text-right font-medium"
                      title="1 + avg CI fix attempts across CI-evaluated PRs (1.00 = clean first try)"
                    >
                      Avg CI Passes
                    </th>
                    <th
                      className="py-2 pr-3 text-right font-medium"
                      title="Reviewed PRs that cleared with 0 automated review fix attempts"
                    >
                      1st-Pass Review
                    </th>
                    <th
                      className="py-2 pr-3 text-right font-medium"
                      title="1 + avg review fix attempts across reviewed PRs (1.00 = clean first try)"
                    >
                      Avg Rev Passes
                    </th>
                    <th
                      className="py-2 pr-3 text-right font-medium"
                      title="Non-cancelled turns that finished without error, timeout, 429, or disconnect"
                    >
                      Reliability
                    </th>
                    <th
                      className="py-2 pr-3 text-right font-medium"
                      title="% of this model's turns that failed over to another provider"
                    >
                      Fallback Out
                    </th>
                    <th className="py-2 text-right font-medium">Median Turn</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]">
                  {data.modelMatrix.map((row) => {
                    const badge = tierBadge(row.costTier);
                    const sq = row.shipQuality;
                    return (
                      <tr key={`${row.providerId}::${row.modelId}`}>
                        <td className="py-2.5 pr-3 font-medium text-[var(--text-primary)]">
                          {row.label}
                        </td>
                        <td className="py-2.5 pr-3">
                          <span
                            className={`rounded border px-1.5 py-0.5 text-[10px] font-semibold ${badge.className}`}
                          >
                            {badge.label}
                          </span>
                        </td>
                        <td className="py-2.5 pr-3 text-right font-mono" title={prsCellTitle(sq)}>
                          {sq.attributedPrs > 0 ? sq.attributedPrs : '—'}
                        </td>
                        <td
                          className="py-2.5 pr-3 text-right font-mono"
                          title={
                            sq.ciEvaluated > 0
                              ? `${sq.firstPassCiPassed} of ${sq.ciEvaluated} CI-evaluated PRs passed on first try`
                              : undefined
                          }
                        >
                          {sq.firstPassCiRate !== null ? `${sq.firstPassCiRate}%` : '—'}
                        </td>
                        <td
                          className="py-2.5 pr-3 text-right font-mono"
                          title={
                            sq.ciEvaluated > 0
                              ? `${sq.avgCiFixAttempts} avg CI fixes across ${sq.ciEvaluated} evaluated PRs (failed/stalled counted at attempts reached)`
                              : undefined
                          }
                        >
                          {formatAvgPasses(sq.avgCiPasses)}
                        </td>
                        <td
                          className="py-2.5 pr-3 text-right font-mono"
                          title={
                            sq.reviewEvaluated > 0
                              ? `${sq.firstPassReviewPassed} of ${sq.reviewEvaluated} reviewed PRs cleared on first try`
                              : undefined
                          }
                        >
                          {sq.firstPassReviewRate !== null
                            ? `${sq.firstPassReviewRate}%`
                            : '—'}
                        </td>
                        <td
                          className="py-2.5 pr-3 text-right font-mono"
                          title={
                            sq.reviewEvaluated > 0
                              ? `${sq.avgReviewFixAttempts} avg review fixes across ${sq.reviewEvaluated} reviewed PRs`
                              : undefined
                          }
                        >
                          {formatAvgPasses(sq.avgReviewPasses)}
                        </td>
                        <td
                          className="py-2.5 pr-3 text-right font-mono"
                          title={
                            row.totalTurns > 0
                              ? `${row.successTurns} of ${row.totalTurns} non-cancelled turns completed cleanly`
                              : undefined
                          }
                        >
                          {formatCellRate(row.successRate, row.totalTurns)}
                        </td>
                        <td
                          className="py-2.5 pr-3 text-right font-mono text-amber-700 dark:text-amber-400"
                          title={`${row.failoverOutTurns} of ${row.totalTurns} turns failed over to another provider`}
                        >
                          {row.fallbackOutPct !== null ? `${row.fallbackOutPct}%` : '—'}
                        </td>
                        <td className="py-2.5 text-right font-mono text-[var(--text-secondary)]">
                          {row.medianTurnMs !== null
                            ? formatDurationMs(row.medianTurnMs)
                            : '—'}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </>
        ) : (
          <div className="rounded-xl border border-dashed border-[var(--border-subtle)] py-6 text-center text-xs text-[var(--text-muted)]">
            No model turns recorded in the selected {range} window.
          </div>
        )}
      </section>
    </div>
  );
}

export function DashboardAnalyticsTab({ projects }: DashboardAnalyticsTabProps) {
  const [range, setRange] = useState<AnalyticsRange>('7d');
  const [projectId, setProjectId] = useState<string>('');
  const [metric, setMetric] = useState<'turns' | 'tokens'>('turns');
  const [data, setData] = useState<DashboardAnalyticsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadAnalytics = useCallback(async () => {
    setRefreshing(true);
    try {
      const res = await apiClient.getDashboardAnalytics({
        range,
        projectId: projectId || null,
      });
      setData(res);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load analytics');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [range, projectId]);

  useEffect(() => {
    void loadAnalytics();
  }, [loadAnalytics]);

  return (
    <div className="space-y-4">
      {/* Header + Global Filters */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div>
          <h2 className="text-lg font-semibold text-[var(--text-primary)]">Analytics</h2>
          <p className="hidden text-xs text-[var(--text-muted)] sm:block">
            Grounded in recorded turns, real billing tiers, and phase transitions.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div
            role="group"
            aria-label="Time range"
            className="inline-flex rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-0.5"
          >
            {RANGE_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                onClick={() => setRange(opt.value)}
                className={`rounded-lg px-2.5 py-1 text-xs font-semibold transition ${
                  range === opt.value
                    ? 'bg-indigo-600 text-white'
                    : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <select
            aria-label="Filter by project"
            value={projectId}
            onChange={(e) => setProjectId(e.target.value)}
            className="h-8 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-xs text-[var(--text-primary)] focus:border-indigo-500 focus:outline-none"
          >
            <option value="">All Projects</option>
            {projects
              .filter((p) => !p.archivedAt)
              .map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
          </select>

          <button
            type="button"
            onClick={() => void loadAnalytics()}
            disabled={refreshing}
            aria-label="Refresh analytics"
            className="inline-flex h-8 w-8 items-center justify-center rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {error && (
        <div className="flex items-center gap-2 rounded-xl border border-rose-600/35 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-700 dark:text-rose-300">
          <AlertCircle className="h-4 w-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {loading && !data ? (
        <div className="flex items-center justify-center py-20 text-sm text-[var(--text-muted)]">
          <Loader2 className="mr-2 h-5 w-5 animate-spin text-indigo-500" />
          Loading analytics…
        </div>
      ) : data && data.kpis ? (
        <DashboardAnalyticsContent
          data={data}
          range={range}
          metric={metric}
          onMetricChange={setMetric}
        />
      ) : null}
    </div>
  );
}