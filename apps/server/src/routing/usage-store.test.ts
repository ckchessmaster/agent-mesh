import { describe, expect, it } from 'vitest';
import type { UsageLedgerEntryDto } from './usage-store.js';
import { computeSessionContextUsage, InMemoryUsageLedgerStore } from './usage-store.js';

function makeEntry(overrides: Partial<UsageLedgerEntryDto> = {}): UsageLedgerEntryDto {
  return {
    id: overrides.id ?? 'entry-1',
    sessionId: 'sess-1',
    providerId: 'copilot',
    modelId: 'claude-sonnet-4-5',
    phase: 'implement',
    inputTokens: 100,
    outputTokens: 50,
    cacheReadTokens: 10,
    cacheWriteTokens: 5,
    contextTokens: null,
    contextWindowTokens: null,
    contextBreakdown: null,
    costUsd: 0.01,
    durationMs: 100,
    outcome: 'success',
    createdAt: '2026-12-08T00:00:00.000Z',
    ...overrides,
  };
}

describe('computeSessionContextUsage', () => {
  it('returns null when the session has no ledger rows', () => {
    expect(computeSessionContextUsage([])).toBeNull();
  });

  it('sums cumulative totals across entries regardless of input ordering', () => {
    const older = makeEntry({
      id: 'older',
      createdAt: '2026-12-08T00:00:00.000Z',
      inputTokens: 100,
      outputTokens: 40,
      cacheReadTokens: 1_000,
      cacheWriteTokens: 100,
      costUsd: 0.01,
      contextTokens: 1_100,
      contextWindowTokens: 200_000,
    });
    const newer = makeEntry({
      id: 'newer',
      createdAt: '2026-12-08T01:00:00.000Z',
      inputTokens: 200,
      outputTokens: 60,
      cacheReadTokens: 2_000,
      cacheWriteTokens: 200,
      costUsd: 0.02,
      contextTokens: 2_260,
      contextWindowTokens: 200_000,
    });

    // Input deliberately newest-first (as UsageLedgerStore.list returns)
    const usage = computeSessionContextUsage([newer, older]);
    expect(usage).not.toBeNull();
    expect(usage!.turnCount).toBe(2);
    expect(usage!.totalInputTokens).toBe(300);
    expect(usage!.totalOutputTokens).toBe(100);
    expect(usage!.totalCacheReadTokens).toBe(3_000);
    expect(usage!.totalCacheWriteTokens).toBe(300);
    expect(usage!.totalCostUsd).toBeCloseTo(0.03, 9);
    expect(usage!.currentContextTokens).toBe(2_260);
    expect(usage!.contextWindowTokens).toBe(200_000);
    expect(usage!.lastInputTokens).toBe(200);
    expect(usage!.lastOutputTokens).toBe(60);
    expect(usage!.model).toBe('claude-sonnet-4-5');
    expect(usage!.providerId).toBe('copilot');
    expect(usage!.updatedAt).toBe('2026-12-08T01:00:00.000Z');
  });

  it('uses the latest turn that reported a context fill for the current snapshot', () => {
    const withContext = makeEntry({
      id: 'ctx',
      createdAt: '2026-12-08T00:00:00.000Z',
      inputTokens: 10,
      outputTokens: 5,
      contextTokens: 5_000,
      contextWindowTokens: 200_000,
    });
    const withoutContext = makeEntry({
      id: 'no-ctx',
      createdAt: '2026-12-08T02:00:00.000Z',
      inputTokens: 20,
      outputTokens: 8,
      contextTokens: null,
      contextWindowTokens: null,
    });

    const usage = computeSessionContextUsage([withoutContext, withContext]);
    expect(usage!.currentContextTokens).toBe(5_000);
    expect(usage!.contextWindowTokens).toBe(200_000);
    // last-* breakdown reflects the newest ledger row even without a context fill
    expect(usage!.lastInputTokens).toBe(20);
    expect(usage!.lastOutputTokens).toBe(8);
  });

  it('falls back to the built-in model map when no row reports a context window', () => {
    const entry = makeEntry({
      modelId: 'gpt-4o',
      contextTokens: 12_000,
      contextWindowTokens: null,
    });
    const usage = computeSessionContextUsage([entry]);
    expect(usage!.contextWindowTokens).toBe(128_000);
  });

  it('reports zero context and null window for sessions that never reported context', () => {
    const entry = makeEntry({ modelId: 'mystery-model', contextTokens: null });
    const usage = computeSessionContextUsage([entry]);
    expect(usage!.currentContextTokens).toBe(0);
    expect(usage!.contextWindowTokens).toBeNull();
    expect(usage!.turnCount).toBe(1);
    expect(usage!.contextBreakdown).toBeNull();
  });

  it('preserves contextBreakdown from the latest turn with context', () => {
    const breakdown = {
      source: 'native' as const,
      items: [
        { key: 'system_prompt' as const, label: 'System Prompt', tokens: 3_000 },
        { key: 'messages' as const, label: 'Messages', tokens: 2_000 },
      ],
    };
    const withBreakdown = makeEntry({
      id: 'b1',
      createdAt: '2026-12-08T00:00:00.000Z',
      contextTokens: 5_000,
      contextBreakdown: breakdown,
    });
    const withoutContext = makeEntry({
      id: 'b2',
      createdAt: '2026-12-08T01:00:00.000Z',
      contextTokens: null,
      contextBreakdown: null,
    });
    const usage = computeSessionContextUsage([withoutContext, withBreakdown]);
    expect(usage!.contextBreakdown).toEqual(breakdown);
  });

  it('ignores impossible rows where contextTokens > contextWindowTokens and recovers gracefully', () => {
    const validOlder = makeEntry({
      id: 'ok-1',
      createdAt: '2026-12-08T00:00:00.000Z',
      modelId: 'gemini-3.1-pro',
      contextTokens: 42_000,
      contextWindowTokens: 1_048_576,
    });
    const inflatedNewer = makeEntry({
      id: 'bad-1',
      createdAt: '2026-12-08T01:00:00.000Z',
      modelId: 'gemini-3.1-pro',
      contextTokens: 17_010_000,
      contextWindowTokens: 1_048_576,
    });
    const recoveredFromOlder = computeSessionContextUsage([inflatedNewer, validOlder]);
    expect(recoveredFromOlder!.currentContextTokens).toBe(42_000);
    expect(recoveredFromOlder!.contextWindowTokens).toBe(1_048_576);

    // When all rows are inflated, fall back to 0 and drop oversized breakdown
    const inflatedOnly = makeEntry({
      id: 'bad-only',
      createdAt: '2026-12-08T02:00:00.000Z',
      modelId: 'gemini-3.1-pro',
      contextTokens: 17_010_000,
      contextWindowTokens: 1_048_576,
      contextBreakdown: {
        source: 'estimated',
        items: [{ key: 'system_prompt', label: 'System Prompt & Tools', tokens: 17_000_000 }],
      },
    });
    const recoveredZero = computeSessionContextUsage([inflatedOnly]);
    expect(recoveredZero!.currentContextTokens).toBe(0);
    expect(recoveredZero!.contextBreakdown).toBeNull();
  });
});

describe('InMemoryUsageLedgerStore.listLatestBySessionIds', () => {
  it('returns the newest row per session, ignores unrelated ids, and short-circuits on empty input', async () => {
    const store = new InMemoryUsageLedgerStore();
    await store.record({
      sessionId: 's1',
      providerId: 'p1',
      modelId: 'm1',
      phase: 'implement',
      outcome: 'error',
      createdAt: new Date('2026-12-01T00:00:00.000Z'),
    });
    await store.record({
      sessionId: 's1',
      providerId: 'p1',
      modelId: 'm1',
      phase: 'implement',
      outcome: 'success',
      createdAt: new Date('2026-12-02T00:00:00.000Z'),
    });
    await store.record({
      sessionId: 's2',
      providerId: 'p1',
      modelId: 'm1',
      phase: 'implement',
      outcome: 'cancelled',
      createdAt: new Date('2026-12-03T00:00:00.000Z'),
    });
    // Unrelated session and null-session rows must never leak into results.
    await store.record({
      sessionId: 'other',
      providerId: 'p1',
      modelId: 'm1',
      phase: 'implement',
      outcome: 'success',
      createdAt: new Date('2026-12-04T00:00:00.000Z'),
    });
    await store.record({
      sessionId: null,
      providerId: 'p1',
      modelId: 'm1',
      phase: 'implement',
      outcome: 'success',
      createdAt: new Date('2026-12-05T00:00:00.000Z'),
    });

    const map = await store.listLatestBySessionIds(['s1', 's2', 'missing']);
    expect(map.size).toBe(2);
    expect(map.get('s1')!.outcome).toBe('success');
    expect(map.get('s1')!.createdAt).toBe('2026-12-02T00:00:00.000Z');
    expect(map.get('s2')!.outcome).toBe('cancelled');
    expect(map.has('missing')).toBe(false);
    expect(map.has('other')).toBe(false);

    const empty = await store.listLatestBySessionIds([]);
    expect(empty.size).toBe(0);
  });
});