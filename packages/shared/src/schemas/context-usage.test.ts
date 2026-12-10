import { describe, expect, it } from 'vitest';
import { RunnerTurnEventSchema, UsageRecordedEventSchema } from '../schemas/events.js';
import { TurnUsageSummarySchema } from '../schemas/runner-rpc.js';
import { ContextBreakdownSchema, SessionContextUsageSchema } from '../schemas/domain.js';

describe('context usage schemas', () => {
  it('carries optional contextTokens/contextWindowTokens on TurnUsageSummary with defaults intact', () => {
    const bare = TurnUsageSummarySchema.parse({});
    expect(bare.inputTokens).toBe(0);
    expect(bare.contextTokens).toBeUndefined();
    expect(bare.contextWindowTokens).toBeUndefined();

    const full = TurnUsageSummarySchema.parse({
      inputTokens: 1200,
      outputTokens: 340,
      cacheReadTokens: 40_000,
      cacheWriteTokens: 2_000,
      estimatedCostUsd: 0.12,
      contextTokens: 43_540,
      contextWindowTokens: 200_000,
    });
    expect(full.contextTokens).toBe(43_540);
    expect(full.contextWindowTokens).toBe(200_000);

    expect(() => TurnUsageSummarySchema.parse({ contextWindowTokens: 0 })).toThrow();
    expect(() => TurnUsageSummarySchema.parse({ contextTokens: -1 })).toThrow();
  });

  it('parses usage_recorded events with context fields through the discriminated union', () => {
    const event = UsageRecordedEventSchema.parse({
      type: 'usage_recorded',
      sessionId: 'sess-1',
      turnId: 'turn-1',
      timestamp: '2026-12-08T00:00:00.000Z',
      accountId: 'acct-1',
      harness: 'claude',
      tier: 'high',
      model: 'claude-sonnet-4-5',
      inputTokens: 10,
      outputTokens: 20,
      cacheReadTokens: 5_000,
      cacheWriteTokens: 500,
      contextTokens: 5_510,
      contextWindowTokens: 200_000,
    });
    expect(event.contextTokens).toBe(5_510);
    expect(event.contextWindowTokens).toBe(200_000);

    const union = RunnerTurnEventSchema.parse(event);
    expect(union.type).toBe('usage_recorded');
  });

  it('validates the SessionContextUsage DTO shape', () => {
    const usage = SessionContextUsageSchema.parse({
      currentContextTokens: 43_540,
      contextWindowTokens: 200_000,
      lastInputTokens: 1_200,
      lastOutputTokens: 340,
      lastCacheReadTokens: 40_000,
      lastCacheWriteTokens: 2_000,
      totalInputTokens: 100_000,
      totalOutputTokens: 20_000,
      totalCacheReadTokens: 500_000,
      totalCacheWriteTokens: 10_000,
      totalCostUsd: 1.23,
      turnCount: 7,
      model: 'claude-sonnet-4-5',
      providerId: 'acct-1',
      updatedAt: '2026-12-08T00:00:00.000Z',
    });
    expect(usage.contextWindowTokens).toBe(200_000);

    const unknownWindow = SessionContextUsageSchema.parse({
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
    });
    expect(unknownWindow.contextWindowTokens).toBeNull();
    expect(unknownWindow.updatedAt).toBeNull();

    expect(() => SessionContextUsageSchema.parse({ currentContextTokens: -1 })).toThrow();
  });

  it('validates ContextBreakdown on TurnUsageSummary, UsageRecordedEvent, and SessionContextUsage', () => {
    const breakdown = ContextBreakdownSchema.parse({
      source: 'native',
      items: [
        { key: 'system_prompt', label: 'System Prompt', tokens: 3_200 },
        { key: 'mcp_tools', label: 'MCP Tools', tokens: 4_800, detail: 'agentmesh-memory' },
      ],
      capturedAt: '2026-12-08T00:00:00.000Z',
    });
    expect(breakdown.items).toHaveLength(2);

    const summary = TurnUsageSummarySchema.parse({
      contextTokens: 8_000,
      contextBreakdown: breakdown,
    });
    expect(summary.contextBreakdown?.source).toBe('native');

    const event = UsageRecordedEventSchema.parse({
      type: 'usage_recorded',
      sessionId: 'sess-1',
      turnId: 'turn-1',
      timestamp: '2026-12-08T00:00:00.000Z',
      accountId: 'acct-1',
      harness: 'claude',
      tier: 'high',
      model: 'claude-sonnet-4-5',
      inputTokens: 100,
      outputTokens: 50,
      contextBreakdown: breakdown,
    });
    expect(event.contextBreakdown?.items[1]?.detail).toBe('agentmesh-memory');

    expect(() =>
      ContextBreakdownSchema.parse({
        source: 'unknown',
        items: [],
      }),
    ).toThrow();
  });
});