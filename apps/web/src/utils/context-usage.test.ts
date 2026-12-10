import { describe, expect, it } from 'vitest';
import type { SessionContextUsage } from '@agentmesh/shared';
import {
  applyUsageEventToContextUsage,
  contextUsageFillRatio,
  contextUsageTone,
  formatContextTokens,
  formatContextUsageLabel,
  hasContextUsage,
  mergeSessionContextUsage,
} from './context-usage';

function makeUsage(overrides: Partial<SessionContextUsage> = {}): SessionContextUsage {
  return {
    currentContextTokens: 43_520,
    contextWindowTokens: 200_000,
    lastInputTokens: 1_200,
    lastOutputTokens: 340,
    lastCacheReadTokens: 40_000,
    lastCacheWriteTokens: 2_000,
    totalInputTokens: 10_000,
    totalOutputTokens: 2_400,
    totalCacheReadTokens: 120_000,
    totalCacheWriteTokens: 4_000,
    totalCostUsd: 0.42,
    turnCount: 5,
    model: 'claude-sonnet-4-5',
    providerId: 'copilot',
    updatedAt: '2026-12-08T12:00:00.000Z',
    ...overrides,
  };
}

describe('context-usage helpers', () => {
  it('computes fill ratios and tone thresholds', () => {
    expect(contextUsageFillRatio(makeUsage({ currentContextTokens: 100_000, contextWindowTokens: 200_000 }))).toBe(0.5);
    expect(contextUsageFillRatio(makeUsage({ contextWindowTokens: null }))).toBeNull();
    expect(contextUsageFillRatio(makeUsage({ currentContextTokens: 999_999 }))).toBe(1);

    expect(contextUsageTone(makeUsage({ currentContextTokens: 50_000 }))).toBe('ok');
    expect(contextUsageTone(makeUsage({ currentContextTokens: 140_000 }))).toBe('warn'); // 70%
    expect(contextUsageTone(makeUsage({ currentContextTokens: 169_999 }))).toBe('warn'); // <85%
    expect(contextUsageTone(makeUsage({ currentContextTokens: 170_000 }))).toBe('danger'); // 85%
    expect(contextUsageTone(makeUsage({ contextWindowTokens: null }))).toBeNull();
  });

  it('formats compact labels with and without a known window', () => {
    expect(formatContextTokens(200_000)).toBe('200k');
    expect(formatContextTokens(43_520)).toBe('43.5k');
    expect(formatContextTokens(1_200_000)).toBe('1.2M');
    expect(formatContextUsageLabel(makeUsage())).toBe('43.5k / 200k · 22%');
    expect(formatContextUsageLabel(makeUsage({ contextWindowTokens: null }))).toBe('43.5k ctx');
  });

  it('detects whether there is anything to visualize', () => {
    expect(hasContextUsage(null)).toBe(false);
    expect(hasContextUsage(undefined)).toBe(false);
    expect(hasContextUsage(makeUsage({ currentContextTokens: 0, turnCount: 0, totalInputTokens: 0, totalOutputTokens: 0 }))).toBe(false);
    expect(hasContextUsage(makeUsage({ currentContextTokens: 0, turnCount: 1 }))).toBe(true);
    expect(hasContextUsage(makeUsage())).toBe(true);
  });

  it('folds usage_recorded events into cumulative snapshots', () => {
    const next = applyUsageEventToContextUsage(null, {
      type: 'usage_recorded',
      sessionId: 's1',
      turnId: 't1',
      timestamp: '2026-12-08T12:00:00.000Z',
      accountId: 'copilot',
      harness: 'claude',
      tier: 'medium',
      model: 'claude-sonnet-4-5',
      inputTokens: 10,
      outputTokens: 20,
      cacheReadTokens: 30,
      cacheWriteTokens: 5,
      contextTokens: 45,
      contextWindowTokens: 200_000,
      estimatedCostUsd: 0.01,
    });
    expect(next).toMatchObject({
      currentContextTokens: 45,
      contextWindowTokens: 200_000,
      turnCount: 1,
      totalInputTokens: 10,
      totalOutputTokens: 20,
      totalCacheReadTokens: 30,
      totalCacheWriteTokens: 5,
      model: 'claude-sonnet-4-5',
      providerId: 'copilot',
    });

    // Events without context fields preserve the previous snapshot values
    const next2 = applyUsageEventToContextUsage(next, {
      type: 'usage_recorded',
      sessionId: 's1',
      turnId: 't2',
      timestamp: '2026-12-08T12:05:00.000Z',
      accountId: 'copilot',
      harness: 'claude',
      tier: 'medium',
      model: 'claude-sonnet-4-5',
      inputTokens: 1,
      outputTokens: 2,
    });
    expect(next2.currentContextTokens).toBe(45);
    expect(next2.contextWindowTokens).toBe(200_000);
    expect(next2.turnCount).toBe(2);
  });

  it('merges hydrated totals with live turns additively', () => {
    const hydrated = makeUsage();
    const live = makeUsage({
      currentContextTokens: 50_000,
      lastInputTokens: 900,
      lastOutputTokens: 100,
      lastCacheReadTokens: 0,
      lastCacheWriteTokens: 0,
      totalInputTokens: 100,
      totalOutputTokens: 50,
      totalCacheReadTokens: 0,
      totalCacheWriteTokens: 0,
      totalCostUsd: 0.02,
      turnCount: 1,
      updatedAt: '2026-12-08T12:30:00.000Z',
    });

    const merged = mergeSessionContextUsage(hydrated, live)!;
    expect(merged.currentContextTokens).toBe(50_000);
    expect(merged.contextWindowTokens).toBe(200_000);
    expect(merged.lastInputTokens).toBe(900);
    // Live wins for the latest turn, falling back to hydrated when the live
    // event omitted a zero-valued breakdown field.
    expect(merged.lastCacheReadTokens).toBe(40_000);
    expect(merged.totalInputTokens).toBe(10_100);
    expect(merged.totalOutputTokens).toBe(2_450);
    expect(merged.totalCacheReadTokens).toBe(120_000);
    expect(merged.totalCostUsd).toBeCloseTo(0.44, 9);
    expect(merged.turnCount).toBe(6);
    expect(merged.updatedAt).toBe('2026-12-08T12:30:00.000Z');

    expect(mergeSessionContextUsage(null, live)).toEqual(live);
    expect(mergeSessionContextUsage(hydrated, null)).toEqual(hydrated);
    expect(mergeSessionContextUsage(null, null)).toBeNull();
  });

  it('preserves and updates contextBreakdown across live events and merges', () => {
    const nativeBreakdown = {
      source: 'native' as const,
      items: [
        { key: 'system_prompt' as const, label: 'System Prompt', tokens: 3_200 },
        { key: 'messages' as const, label: 'Messages', tokens: 12_000 },
      ],
    };
    const next = applyUsageEventToContextUsage(null, {
      type: 'usage_recorded',
      sessionId: 's1',
      turnId: 't1',
      timestamp: '2026-12-08T12:00:00.000Z',
      accountId: 'claude',
      harness: 'claude',
      tier: 'high',
      model: 'claude-sonnet-4-5',
      inputTokens: 100,
      outputTokens: 50,
      contextTokens: 15_200,
      contextWindowTokens: 200_000,
      contextBreakdown: nativeBreakdown,
    });
    expect(next.contextBreakdown).toEqual(nativeBreakdown);

    const hydrated = makeUsage({ contextBreakdown: nativeBreakdown });
    const liveWithoutBreakdown = makeUsage({ contextBreakdown: null, turnCount: 1 });
    expect(mergeSessionContextUsage(hydrated, liveWithoutBreakdown)?.contextBreakdown).toEqual(
      nativeBreakdown,
    );
  });

  it('ignores live SSE contextTokens and oversized breakdown exceeding contextWindowTokens', () => {
    const prev = makeUsage({ currentContextTokens: 45_000, contextWindowTokens: 1_048_576 });
    const next = applyUsageEventToContextUsage(prev, {
      type: 'usage_recorded',
      sessionId: 's1',
      turnId: 't2',
      timestamp: '2026-12-08T12:05:00.000Z',
      accountId: 'agy',
      harness: 'agy',
      tier: 'high',
      model: 'gemini-3.1-pro',
      inputTokens: 17_010_000,
      outputTokens: 5_000,
      contextTokens: 17_010_000,
      contextWindowTokens: 1_048_576,
      contextBreakdown: {
        source: 'estimated',
        items: [{ key: 'system_prompt', label: 'System Prompt & Tools', tokens: 17_000_000 }],
      },
    });
    expect(next.currentContextTokens).toBe(45_000);
    expect(next.contextBreakdown).toBeNull();
  });
});