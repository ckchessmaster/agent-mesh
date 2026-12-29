import { randomUUID } from 'node:crypto';
import {
  resolveModelContextWindow,
  type ContextBreakdown,
  type SessionContextUsage,
  type SessionPhase,
  type UsageFailureReason,
} from '@agentmesh/shared';
import { and, asc, desc, eq, gte, inArray, lte } from 'drizzle-orm';
import type { Database } from '../db/index.js';
import { usageLedger } from '../db/schema.js';
import type { UsageLedgerRow } from '../db/schema.js';

export type UsageOutcome = 'success' | '503_failover' | '429_quota' | 'error' | 'cancelled' | string;

export interface CreateUsageEntryInput {
  sessionId?: string | null;
  providerId: string;
  modelId: string;
  phase: SessionPhase;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  contextTokens?: number | null;
  contextWindowTokens?: number | null;
  contextBreakdown?: ContextBreakdown | null;
  costUsd?: number;
  durationMs?: number;
  outcome?: UsageOutcome;
  failureReason?: UsageFailureReason | null;
  isFailover?: boolean;
  fallbackFromProviderId?: string | null;
  runnerId?: string | null;
  createdAt?: Date;
}

export interface UsageLedgerEntryDto {
  id: string;
  sessionId: string | null;
  providerId: string;
  modelId: string;
  phase: SessionPhase;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  contextTokens: number | null;
  contextWindowTokens: number | null;
  contextBreakdown: ContextBreakdown | null;
  costUsd: number;
  durationMs: number;
  outcome: UsageOutcome;
  failureReason: UsageFailureReason | null;
  isFailover: boolean;
  fallbackFromProviderId: string | null;
  runnerId: string | null;
  createdAt: string;
}

export interface ProviderUsageStats {
  providerId: string;
  dailyTurns: number;
  weeklyTurns: number;
  dailyInputTokens: number;
  dailyOutputTokens: number;
  weeklyInputTokens: number;
  weeklyOutputTokens: number;
  dailyCostUsd: number;
  weeklyCostUsd: number;
  dailyFailovers: number;
  weeklyFailovers: number;
}

export interface UsageRollupBucket {
  key: string;
  turns: number;
  successTurns: number;
  failoverTurns: number;
  errorTurns: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  durationMs: number;
}

export interface UsageRollupFilter {
  since?: Date;
  until?: Date;
  providerId?: string;
  sessionIds?: string[];
}

export interface UsageRollupResult {
  since: string | null;
  until: string | null;
  totals: Omit<UsageRollupBucket, 'key'>;
  byProvider: UsageRollupBucket[];
  byDay: UsageRollupBucket[];
  byPhase: UsageRollupBucket[];
}

export interface UsageLedgerStore {
  record(input: CreateUsageEntryInput): Promise<UsageLedgerEntryDto>;
  list(filter?: UsageRollupFilter): Promise<UsageLedgerEntryDto[]>;
  /** Latest ledger entry per session id (newest `createdAt`, ties broken by `id`). */
  listLatestBySessionIds(sessionIds: string[]): Promise<Map<string, UsageLedgerEntryDto>>;
  getProviderRollingUsage(now?: Date): Promise<Map<string, ProviderUsageStats>>;
  getRollup(filter?: UsageRollupFilter): Promise<UsageRollupResult>;
}

/**
 * Shared dedupe helper: given ledger rows already ordered newest-first per
 * session (and any order across sessions), keep the first entry seen per
 * session id. Used by {@link UsageLedgerStore.listLatestBySessionIds}.
 */
export function pickLatestEntryPerSession(
  entries: UsageLedgerEntryDto[],
): Map<string, UsageLedgerEntryDto> {
  const latest = new Map<string, UsageLedgerEntryDto>();
  for (const entry of entries) {
    if (!entry.sessionId) continue;
    if (!latest.has(entry.sessionId)) {
      latest.set(entry.sessionId, entry);
    }
  }
  return latest;
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const MS_PER_WEEK = 7 * MS_PER_DAY;

function rowToDto(row: UsageLedgerRow): UsageLedgerEntryDto {
  return {
    id: row.id,
    sessionId: row.sessionId ?? null,
    providerId: row.providerId,
    modelId: row.modelId,
    phase: row.phase,
    inputTokens: row.inputTokens,
    outputTokens: row.outputTokens,
    cacheReadTokens: row.cacheReadTokens,
    cacheWriteTokens: row.cacheWriteTokens,
    contextTokens: row.contextTokens ?? null,
    contextWindowTokens: row.contextWindowTokens ?? null,
    contextBreakdown: row.contextBreakdown ?? null,
    costUsd: row.costUsd,
    durationMs: row.durationMs,
    outcome: row.outcome,
    failureReason: row.failureReason ?? null,
    isFailover: Boolean(row.isFailover),
    fallbackFromProviderId: row.fallbackFromProviderId ?? null,
    runnerId: row.runnerId ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

function emptyStats(providerId: string): ProviderUsageStats {
  return {
    providerId,
    dailyTurns: 0,
    weeklyTurns: 0,
    dailyInputTokens: 0,
    dailyOutputTokens: 0,
    weeklyInputTokens: 0,
    weeklyOutputTokens: 0,
    dailyCostUsd: 0,
    weeklyCostUsd: 0,
    dailyFailovers: 0,
    weeklyFailovers: 0,
  };
}

function isFailoverOutcome(outcome: string): boolean {
  return outcome === '503_failover' || outcome === '429_quota';
}

export function computeRollingUsageFromEntries(
  entries: UsageLedgerEntryDto[],
  now: Date = new Date(),
): Map<string, ProviderUsageStats> {
  const nowMs = now.getTime();
  const dayCutoff = nowMs - MS_PER_DAY;
  const weekCutoff = nowMs - MS_PER_WEEK;
  const map = new Map<string, ProviderUsageStats>();

  for (const entry of entries) {
    const ts = new Date(entry.createdAt).getTime();
    if (ts < weekCutoff || ts > nowMs + 60_000) continue;

    let stats = map.get(entry.providerId);
    if (!stats) {
      stats = emptyStats(entry.providerId);
      map.set(entry.providerId, stats);
    }

    const failover = isFailoverOutcome(entry.outcome);
    if (failover) {
      stats.weeklyFailovers += 1;
    } else {
      stats.weeklyTurns += 1;
    }
    stats.weeklyInputTokens += entry.inputTokens;
    stats.weeklyOutputTokens += entry.outputTokens;
    stats.weeklyCostUsd += entry.costUsd;

    if (ts >= dayCutoff) {
      if (failover) {
        stats.dailyFailovers += 1;
      } else {
        stats.dailyTurns += 1;
      }
      stats.dailyInputTokens += entry.inputTokens;
      stats.dailyOutputTokens += entry.outputTokens;
      stats.dailyCostUsd += entry.costUsd;
    }
  }

  return map;
}

function accumulateBucket(
  map: Map<string, UsageRollupBucket>,
  key: string,
  entry: UsageLedgerEntryDto,
): void {
  let bucket = map.get(key);
  if (!bucket) {
    bucket = {
      key,
      turns: 0,
      successTurns: 0,
      failoverTurns: 0,
      errorTurns: 0,
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
      durationMs: 0,
    };
    map.set(key, bucket);
  }
  bucket.turns += 1;
  if (entry.outcome === 'success') bucket.successTurns += 1;
  else if (isFailoverOutcome(entry.outcome)) bucket.failoverTurns += 1;
  else if (entry.outcome === 'error') bucket.errorTurns += 1;

  bucket.inputTokens += entry.inputTokens;
  bucket.outputTokens += entry.outputTokens;
  bucket.costUsd += entry.costUsd;
  bucket.durationMs += entry.durationMs;
}

export function computeRollupFromEntries(
  entries: UsageLedgerEntryDto[],
  filter: UsageRollupFilter = {},
): UsageRollupResult {
  const byProvider = new Map<string, UsageRollupBucket>();
  const byDay = new Map<string, UsageRollupBucket>();
  const byPhase = new Map<string, UsageRollupBucket>();

  const totals: Omit<UsageRollupBucket, 'key'> = {
    turns: 0,
    successTurns: 0,
    failoverTurns: 0,
    errorTurns: 0,
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    durationMs: 0,
  };

  for (const entry of entries) {
    totals.turns += 1;
    if (entry.outcome === 'success') totals.successTurns += 1;
    else if (isFailoverOutcome(entry.outcome)) totals.failoverTurns += 1;
    else if (entry.outcome === 'error') totals.errorTurns += 1;

    totals.inputTokens += entry.inputTokens;
    totals.outputTokens += entry.outputTokens;
    totals.costUsd += entry.costUsd;
    totals.durationMs += entry.durationMs;

    accumulateBucket(byProvider, entry.providerId, entry);
    accumulateBucket(byDay, entry.createdAt.slice(0, 10), entry);
    accumulateBucket(byPhase, entry.phase, entry);
  }

  return {
    since: filter.since ? filter.since.toISOString() : null,
    until: filter.until ? filter.until.toISOString() : null,
    totals,
    byProvider: Array.from(byProvider.values()).sort((a, b) => b.turns - a.turns),
    byDay: Array.from(byDay.values()).sort((a, b) => a.key.localeCompare(b.key)),
    byPhase: Array.from(byPhase.values()).sort((a, b) => b.turns - a.turns),
  };
}

/**
 * Summarizes a session's usage-ledger rows into the `SessionContextUsage` DTO:
 * cumulative totals across all recorded turns plus the latest context-window
 * snapshot (most recent turn that reported a context fill). Returns null for
 * sessions with no ledger rows.
 */
export function computeSessionContextUsage(
  entries: UsageLedgerEntryDto[],
): SessionContextUsage | null {
  if (entries.length === 0) {
    return null;
  }

  // Normalize to chronological order regardless of input ordering.
  const sorted = [...entries].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const latest = sorted[sorted.length - 1]!;

  let latestWithContext: UsageLedgerEntryDto | null = null;
  for (let i = sorted.length - 1; i >= 0; i -= 1) {
    const entry = sorted[i]!;
    if (entry.contextTokens !== null && entry.contextTokens > 0) {
      const entryWindow =
        entry.contextWindowTokens ?? resolveModelContextWindow(entry.modelId);
      if (entryWindow !== null && entry.contextTokens > entryWindow) {
        continue;
      }
      latestWithContext = entry;
      break;
    }
  }

  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCacheReadTokens = 0;
  let totalCacheWriteTokens = 0;
  let totalCostUsd = 0;
  for (const entry of sorted) {
    totalInputTokens += entry.inputTokens;
    totalOutputTokens += entry.outputTokens;
    totalCacheReadTokens += entry.cacheReadTokens;
    totalCacheWriteTokens += entry.cacheWriteTokens;
    totalCostUsd += entry.costUsd;
  }

  const contextWindowTokens =
    latestWithContext?.contextWindowTokens ??
    latest.contextWindowTokens ??
    resolveModelContextWindow(latest.modelId);

  const fallbackBreakdown =
    latestWithContext?.contextBreakdown ?? latest.contextBreakdown ?? null;
  let currentContextTokens = latestWithContext?.contextTokens ?? 0;
  let contextBreakdown = fallbackBreakdown;

  if (latestWithContext === null && fallbackBreakdown && fallbackBreakdown.items.length > 0) {
    const breakdownSum = fallbackBreakdown.items.reduce((sum, item) => sum + item.tokens, 0);
    if (
      breakdownSum > 0 &&
      (contextWindowTokens === null || breakdownSum <= contextWindowTokens)
    ) {
      currentContextTokens = breakdownSum;
    } else if (contextWindowTokens !== null && breakdownSum > contextWindowTokens) {
      contextBreakdown = null;
    }
  }

  return {
    currentContextTokens,
    contextWindowTokens,
    lastInputTokens: latest.inputTokens,
    lastOutputTokens: latest.outputTokens,
    lastCacheReadTokens: latest.cacheReadTokens,
    lastCacheWriteTokens: latest.cacheWriteTokens,
    totalInputTokens,
    totalOutputTokens,
    totalCacheReadTokens,
    totalCacheWriteTokens,
    totalCostUsd,
    turnCount: sorted.length,
    model: latest.modelId,
    providerId: latest.providerId,
    updatedAt: latest.createdAt,
    contextBreakdown,
  };
}

export class DrizzleUsageLedgerStore implements UsageLedgerStore {
  constructor(private readonly db: Database) {}

  async record(input: CreateUsageEntryInput): Promise<UsageLedgerEntryDto> {
    const inserted = await this.db
      .insert(usageLedger)
      .values({
        id: randomUUID(),
        sessionId: input.sessionId ?? null,
        providerId: input.providerId,
        modelId: input.modelId,
        phase: input.phase,
        inputTokens: input.inputTokens ?? 0,
        outputTokens: input.outputTokens ?? 0,
        cacheReadTokens: input.cacheReadTokens ?? 0,
        cacheWriteTokens: input.cacheWriteTokens ?? 0,
        contextTokens: input.contextTokens ?? null,
        contextWindowTokens: input.contextWindowTokens ?? null,
        contextBreakdown: input.contextBreakdown ?? null,
        costUsd: input.costUsd ?? 0,
        durationMs: input.durationMs ?? 0,
        outcome: input.outcome ?? 'success',
        failureReason: input.failureReason ?? null,
        isFailover: input.isFailover ?? false,
        fallbackFromProviderId: input.fallbackFromProviderId ?? null,
        runnerId: input.runnerId ?? null,
        createdAt: input.createdAt ?? new Date(),
      })
      .returning();

    const row = inserted[0];
    if (!row) {
      throw new Error('Failed to record usage ledger entry');
    }
    return rowToDto(row);
  }

  async list(filter: UsageRollupFilter = {}): Promise<UsageLedgerEntryDto[]> {
    if (filter.sessionIds && filter.sessionIds.length === 0) {
      return [];
    }
    const conditions = [];
    if (filter.since) conditions.push(gte(usageLedger.createdAt, filter.since));
    if (filter.until) conditions.push(lte(usageLedger.createdAt, filter.until));
    if (filter.providerId) conditions.push(eq(usageLedger.providerId, filter.providerId));
    if (filter.sessionIds && filter.sessionIds.length > 0) {
      conditions.push(inArray(usageLedger.sessionId, filter.sessionIds));
    }

    const rows =
      conditions.length > 0
        ? await this.db
            .select()
            .from(usageLedger)
            .where(and(...conditions))
            .orderBy(desc(usageLedger.createdAt))
        : await this.db.select().from(usageLedger).orderBy(desc(usageLedger.createdAt));

    return rows.map(rowToDto);
  }

  async listLatestBySessionIds(sessionIds: string[]): Promise<Map<string, UsageLedgerEntryDto>> {
    if (sessionIds.length === 0) {
      return new Map();
    }
    // Drizzle has no DISTINCT ON; fetch rows for the candidate sessions ordered
    // (sessionId asc, createdAt desc, id desc) and keep the newest row per session
    // in JS. Backed by idx_usage_ledger_session_created for the sessionIds filter.
    const rows = await this.db
      .select()
      .from(usageLedger)
      .where(inArray(usageLedger.sessionId, sessionIds))
      .orderBy(
        asc(usageLedger.sessionId),
        desc(usageLedger.createdAt),
        desc(usageLedger.id),
      );
    return pickLatestEntryPerSession(rows.map(rowToDto));
  }

  async getProviderRollingUsage(now: Date = new Date()): Promise<Map<string, ProviderUsageStats>> {
    const since = new Date(now.getTime() - MS_PER_WEEK);
    const entries = await this.list({ since, until: new Date(now.getTime() + 60_000) });
    return computeRollingUsageFromEntries(entries, now);
  }

  async getRollup(filter: UsageRollupFilter = {}): Promise<UsageRollupResult> {
    const entries = await this.list(filter);
    return computeRollupFromEntries(entries, filter);
  }
}

export class InMemoryUsageLedgerStore implements UsageLedgerStore {
  private readonly entries: UsageLedgerEntryDto[] = [];

  async record(input: CreateUsageEntryInput): Promise<UsageLedgerEntryDto> {
    const entry: UsageLedgerEntryDto = {
      id: randomUUID(),
      sessionId: input.sessionId ?? null,
      providerId: input.providerId,
      modelId: input.modelId,
      phase: input.phase,
      inputTokens: input.inputTokens ?? 0,
      outputTokens: input.outputTokens ?? 0,
      cacheReadTokens: input.cacheReadTokens ?? 0,
      cacheWriteTokens: input.cacheWriteTokens ?? 0,
      contextTokens: input.contextTokens ?? null,
      contextWindowTokens: input.contextWindowTokens ?? null,
      contextBreakdown: input.contextBreakdown ?? null,
      costUsd: input.costUsd ?? 0,
      durationMs: input.durationMs ?? 0,
      outcome: input.outcome ?? 'success',
      failureReason: input.failureReason ?? null,
      isFailover: input.isFailover ?? false,
      fallbackFromProviderId: input.fallbackFromProviderId ?? null,
      runnerId: input.runnerId ?? null,
      createdAt: (input.createdAt ?? new Date()).toISOString(),
    };
    this.entries.push(entry);
    return entry;
  }

  async list(filter: UsageRollupFilter = {}): Promise<UsageLedgerEntryDto[]> {
    if (filter.sessionIds && filter.sessionIds.length === 0) {
      return [];
    }
    const sinceMs = filter.since?.getTime();
    const untilMs = filter.until?.getTime();
    const sessionSet = filter.sessionIds ? new Set(filter.sessionIds) : null;

    return this.entries
      .filter((e) => {
        const ts = new Date(e.createdAt).getTime();
        if (sinceMs !== undefined && ts < sinceMs) return false;
        if (untilMs !== undefined && ts > untilMs) return false;
        if (filter.providerId && e.providerId !== filter.providerId) return false;
        if (sessionSet && (!e.sessionId || !sessionSet.has(e.sessionId))) return false;
        return true;
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async listLatestBySessionIds(sessionIds: string[]): Promise<Map<string, UsageLedgerEntryDto>> {
    if (sessionIds.length === 0) {
      return new Map();
    }
    const sessionSet = new Set(sessionIds);
    const relevant = this.entries.filter(
      (e) => e.sessionId !== null && sessionSet.has(e.sessionId),
    );
    relevant.sort((a, b) => {
      const cmp = b.createdAt.localeCompare(a.createdAt);
      return cmp !== 0 ? cmp : b.id.localeCompare(a.id);
    });
    return pickLatestEntryPerSession(relevant);
  }

  async getProviderRollingUsage(now: Date = new Date()): Promise<Map<string, ProviderUsageStats>> {
    const since = new Date(now.getTime() - MS_PER_WEEK);
    const entries = await this.list({ since });
    return computeRollingUsageFromEntries(entries, now);
  }

  async getRollup(filter: UsageRollupFilter = {}): Promise<UsageRollupResult> {
    const entries = await this.list(filter);
    return computeRollupFromEntries(entries, filter);
  }
}
