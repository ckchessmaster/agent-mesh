import type { RunnerTurnEvent, SessionContextUsage } from '@agentmesh/shared';
import { formatTokens, formatUsd } from './format';

export type UsageRecordedEvent = Extract<RunnerTurnEvent, { type: 'usage_recorded' }>;

/** Compact token count without trailing decimal zeros (e.g. `200k`, `43.5k`, `1.2M`). */
export function formatContextTokens(count: number): string {
  const formatted = formatTokens(count);
  const match = /^(\d+(?:\.\d*)?)0*([kM])$/.exec(formatted);
  if (!match) return formatted;
  let num = match[1]!;
  if (num.includes('.')) {
    num = num.replace(/0+$/, '').replace(/\.$/, '');
  }
  return `${num}${match[2]}`;
}

/** Context fill ratio (0..1, clamped) or null when the window limit is unknown. */
export function contextUsageFillRatio(usage: SessionContextUsage): number | null {
  if (!usage.contextWindowTokens || usage.contextWindowTokens <= 0) return null;
  const ratio = usage.currentContextTokens / usage.contextWindowTokens;
  return Math.max(0, Math.min(1, ratio));
}

export type ContextUsageTone = 'ok' | 'warn' | 'danger';

/**
 * Color thresholds for the context meter:
 * - `< 70%` → ok (emerald/indigo)
 * - `70%–84%` → warn (amber)
 * - `>= 85%` → danger (rose)
 * Returns null when the fill ratio is unknown (no window limit).
 */
export function contextUsageTone(usage: SessionContextUsage): ContextUsageTone | null {
  const ratio = contextUsageFillRatio(usage);
  if (ratio === null) return null;
  if (ratio >= 0.85) return 'danger';
  if (ratio >= 0.7) return 'warn';
  return 'ok';
}

/**
 * Compact pill label: `42k / 200k · 21%` when the window limit is known,
 * otherwise `42.1k ctx`.
 */
export function formatContextUsageLabel(usage: SessionContextUsage): string {
  const current = formatContextTokens(usage.currentContextTokens);
  if (usage.contextWindowTokens) {
    const ratio = contextUsageFillRatio(usage);
    const pct = ratio === null ? '' : ` · ${Math.round(ratio * 100)}%`;
    return `${current} / ${formatContextTokens(usage.contextWindowTokens)}${pct}`;
  }
  return `${current} ctx`;
}

export function formatContextUsageDetail(usage: SessionContextUsage): string {
  const parts: string[] = [];
  if (usage.contextWindowTokens) {
    const ratio = contextUsageFillRatio(usage);
    parts.push(
      `${formatContextTokens(usage.currentContextTokens)} / ${formatContextTokens(usage.contextWindowTokens)} tokens` +
        (ratio === null ? '' : ` (${Math.round(ratio * 100)}%)`),
    );
  } else {
    parts.push(`${formatContextTokens(usage.currentContextTokens)} tokens in context`);
  }
  if (usage.turnCount > 0) {
    const totalTokens =
      usage.totalInputTokens +
      usage.totalOutputTokens +
      usage.totalCacheReadTokens +
      usage.totalCacheWriteTokens;
    parts.push(`${formatContextTokens(totalTokens)} tokens across ${usage.turnCount} turn${usage.turnCount === 1 ? '' : 's'}`);
    if (usage.totalCostUsd > 0) {
      parts.push(`est. ${formatUsd(usage.totalCostUsd)}`);
    }
  }
  return parts.join(' · ');
}

function emptyContextUsage(): SessionContextUsage {
  return {
    currentContextTokens: 0,
    contextWindowTokens: null,
    lastInputTokens: 0,
    lastOutputTokens: 0,
    lastCacheReadTokens: 0,
    lastCacheWriteTokens: 0,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalCacheReadTokens: 0,
    totalCacheWriteTokens: 0,
    totalCostUsd: 0,
    turnCount: 0,
    model: null,
    providerId: null,
    updatedAt: null,
    contextBreakdown: null,
  };
}

/** True when there is anything meaningful to visualize for this session. */
export function hasContextUsage(usage: SessionContextUsage | null | undefined): usage is SessionContextUsage {
  if (!usage) return false;
  return (
    usage.currentContextTokens > 0 ||
    usage.turnCount > 0 ||
    usage.totalInputTokens > 0 ||
    usage.totalOutputTokens > 0
  );
}

/**
 * Folds a live `usage_recorded` SSE event into the session's context usage.
 * Returns a new cumulative snapshot; the input `prev` is never mutated.
 */
export function applyUsageEventToContextUsage(
  prev: SessionContextUsage | null | undefined,
  event: UsageRecordedEvent,
): SessionContextUsage {
  const base = prev ?? emptyContextUsage();
  const inputTokens = event.inputTokens ?? 0;
  const outputTokens = event.outputTokens ?? 0;
  const cacheReadTokens = event.cacheReadTokens ?? 0;
  const cacheWriteTokens = event.cacheWriteTokens ?? 0;
  const costUsd = event.estimatedCostUsd ?? 0;

  const nextContextWindow = event.contextWindowTokens ?? base.contextWindowTokens;
  const rawContextTokens = event.contextTokens;
  const validEventContextTokens =
    typeof rawContextTokens === 'number' &&
    Number.isFinite(rawContextTokens) &&
    rawContextTokens >= 0 &&
    (nextContextWindow === null || nextContextWindow <= 0 || rawContextTokens <= nextContextWindow)
      ? rawContextTokens
      : undefined;
  const eventBreakdown = event.contextBreakdown;
  const validEventBreakdown =
    eventBreakdown &&
    (nextContextWindow === null ||
      nextContextWindow <= 0 ||
      eventBreakdown.items.reduce((sum, item) => sum + item.tokens, 0) <= nextContextWindow)
      ? eventBreakdown
      : undefined;

  return {
    currentContextTokens: validEventContextTokens ?? base.currentContextTokens,
    contextWindowTokens: nextContextWindow,
    lastInputTokens: inputTokens,
    lastOutputTokens: outputTokens,
    lastCacheReadTokens: cacheReadTokens,
    lastCacheWriteTokens: cacheWriteTokens,
    totalInputTokens: base.totalInputTokens + inputTokens,
    totalOutputTokens: base.totalOutputTokens + outputTokens,
    totalCacheReadTokens: base.totalCacheReadTokens + cacheReadTokens,
    totalCacheWriteTokens: base.totalCacheWriteTokens + cacheWriteTokens,
    totalCostUsd: base.totalCostUsd + costUsd,
    turnCount: base.turnCount + 1,
    model: event.model || base.model,
    providerId: event.accountId || base.providerId,
    updatedAt: event.timestamp,
    contextBreakdown: validEventBreakdown ?? base.contextBreakdown ?? null,
  };
}

/**
 * Merges the server-hydrated snapshot (all turns up to the last
 * `GET /api/sessions/:id`) with the live SSE accumulator (turns recorded
 * since that fetch). The live accumulator is reset whenever hydration is
 * refreshed, so additive totals never double-count.
 */
export function mergeSessionContextUsage(
  hydrated: SessionContextUsage | null | undefined,
  live: SessionContextUsage | null | undefined,
): SessionContextUsage | null {
  if (!hydrated) return live ?? null;
  if (!live) return hydrated;
  return {
    currentContextTokens: live.currentContextTokens || hydrated.currentContextTokens,
    contextWindowTokens: live.contextWindowTokens ?? hydrated.contextWindowTokens,
    lastInputTokens: live.lastInputTokens || hydrated.lastInputTokens,
    lastOutputTokens: live.lastOutputTokens || hydrated.lastOutputTokens,
    lastCacheReadTokens: live.lastCacheReadTokens || hydrated.lastCacheReadTokens,
    lastCacheWriteTokens: live.lastCacheWriteTokens || hydrated.lastCacheWriteTokens,
    totalInputTokens: hydrated.totalInputTokens + live.totalInputTokens,
    totalOutputTokens: hydrated.totalOutputTokens + live.totalOutputTokens,
    totalCacheReadTokens: hydrated.totalCacheReadTokens + live.totalCacheReadTokens,
    totalCacheWriteTokens: hydrated.totalCacheWriteTokens + live.totalCacheWriteTokens,
    totalCostUsd: hydrated.totalCostUsd + live.totalCostUsd,
    turnCount: hydrated.turnCount + live.turnCount,
    model: live.model ?? hydrated.model,
    providerId: live.providerId ?? hydrated.providerId,
    updatedAt:
      live.updatedAt && hydrated.updatedAt
        ? live.updatedAt > hydrated.updatedAt
          ? live.updatedAt
          : hydrated.updatedAt
        : live.updatedAt ?? hydrated.updatedAt,
    contextBreakdown: live.contextBreakdown ?? hydrated.contextBreakdown ?? null,
  };
}