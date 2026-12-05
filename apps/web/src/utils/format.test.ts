import { describe, expect, it } from 'vitest';
import {
  formatCooldownRemaining,
  formatQuotaReset,
  formatScheduleWindow,
  formatTokens,
  formatUsd,
  parseMilestoneTasksPreview,
} from './format';
import {
  buildRoutingOptions,
  extractClipboardImageFiles,
  resolveRoutingLabel,
} from './composer';
import type { ProviderStatusItem } from '../api/types';

describe('format utils', () => {
  it('formats Mon-Fri schedule windows cleanly', () => {
    expect(
      formatScheduleWindow({
        daysOfWeek: [1, 2, 3, 4, 5],
        startHour: 8,
        startMinute: 0,
        endHour: 17,
        endMinute: 0,
        timezone: 'America/Toronto',
      }),
    ).toBe('Mon–Fri 08:00–17:00 America/Toronto');
  });

  it('formats cooldown countdown and returns null when expired', () => {
    const now = Date.parse('2026-12-01T15:00:00.000Z');
    expect(formatCooldownRemaining('2026-12-01T15:02:15.000Z', now)).toBe('2m 15s');
    expect(formatCooldownRemaining('2026-12-01T14:59:00.000Z', now)).toBeNull();
  });

  it('formats quota reset countdowns cleanly', () => {
    const now = Date.parse('2026-12-01T15:00:00.000Z');
    expect(formatQuotaReset('2026-12-01T15:25:00.000Z', now)).toBe('resets in 25m');
    expect(formatQuotaReset('2026-12-01T18:15:00.000Z', now)).toBe('resets in 3h 15m');
    expect(formatQuotaReset('2026-12-04T15:00:00.000Z', now)).toBe('resets in 3d');
    expect(formatQuotaReset('2026-12-01T14:59:00.000Z', now)).toBe('resets soon');
    expect(formatQuotaReset(null, now)).toBeNull();
  });

  it('formats tokens and USD values', () => {
    expect(formatTokens(950)).toBe('950');
    expect(formatTokens(12450)).toBe('12.4k');
    expect(formatTokens(2_500_000)).toBe('2.50M');
    expect(formatUsd(12.5)).toBe('$12.50');
    expect(formatUsd(0.0025)).toBe('$0.0025');
    expect(formatUsd(null)).toBe('—');
  });

  it('parses milestone markdown tasks for preview', () => {
    const md = `
## Task 1: Add auth
- detail
## Task 2: Add PWA manifest
`;
    expect(parseMilestoneTasksPreview(md)).toEqual([
      'Task 1: Add auth',
      'detail',
      'Task 2: Add PWA manifest',
    ]);
  });
});

describe('composer utils', () => {
  const sampleStatus: ProviderStatusItem = {
    provider: {
      id: 'spence-qwen',
      name: 'Spence Qwen',
      harnessType: 'codex',
      baseUrl: 'http://spence:11434/v1',
      modelId: 'qwen2.5-coder:32b',
      hasCredentials: false,
      scheduleJson: [],
      quotaConfigJson: {},
      healthState: 'healthy',
      cooldownUntil: null,
      lastError: null,
      enabled: true,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    },
    effectiveHealthState: 'healthy',
    inCooldown: false,
    consecutive503Count: 0,
    eligible: true,
    schedule: { eligible: true, nextChangeAt: null },
    quota: { softCapped: false, dailyTurns: 3, weeklyTurns: 14 },
    usage: {
      providerId: 'spence-qwen',
      dailyTurns: 3,
      weeklyTurns: 14,
      dailyInputTokens: 1000,
      dailyOutputTokens: 500,
      weeklyInputTokens: 5000,
      weeklyOutputTokens: 2500,
      dailyCostUsd: 0,
      weeklyCostUsd: 0,
      dailyFailovers: 0,
      weeklyFailovers: 0,
    },
    openRouterBalance: null,
  };

  it('builds tier presets plus live provider options and resolves labels', () => {
    const policy = {
      id: 'default',
      name: 'Default',
      isDefault: true,
      tiers: {
        high: [{ providerId: 'spence-qwen', modelId: 'qwen2.5-coder:32b' }],
        medium: [{ providerId: 'spence-qwen' }],
        low: [{ providerId: 'spence-qwen', modelId: 'qwen2.5-coder:7b' }],
      },
      modeDefaults: { plan: 'high' as const, chat: 'medium' as const },
      failoverConfig: { allowCrossTierFallback: true, maxFailoverHops: 3 },
      workHoursOverride: 'auto' as const,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    };

    const options = buildRoutingOptions([sampleStatus], policy);
    expect(options.some((o) => o.value === null && o.label === 'Auto (Mode)')).toBe(true);
    expect(
      options.some(
        (o) =>
          o.value === 'high' &&
          o.label === 'High' &&
          o.subtitle === 'Spence Qwen · qwen2.5-coder:32b',
      ),
    ).toBe(true);
    expect(
      options.some(
        (o) =>
          o.value === 'spence-qwen::qwen2.5-coder:32b' &&
          o.label === 'Spence Qwen · qwen2.5-coder:32b' &&
          o.eligible === true,
      ),
    ).toBe(true);

    expect(resolveRoutingLabel(null, [sampleStatus])).toBe('Auto (Mode)');
    expect(resolveRoutingLabel('high', [sampleStatus])).toBe('High');
    expect(resolveRoutingLabel('heavy', [sampleStatus])).toBe('High');
    expect(resolveRoutingLabel('workhorse', [sampleStatus])).toBe('Medium');
    expect(resolveRoutingLabel('spence-qwen', [sampleStatus])).toBe('Spence Qwen');
    expect(resolveRoutingLabel('spence-qwen::qwen2.5-coder:32b', [sampleStatus])).toBe(
      'Spence Qwen · qwen2.5-coder:32b',
    );
  });

  it('extracts only image files from clipboard items', () => {
    const fakeImg = new File(['abc'], 'shot.png', { type: 'image/png' });
    const fakeTxt = new File(['hi'], 'note.txt', { type: 'text/plain' });

    const files = extractClipboardImageFiles([
      { kind: 'string', type: 'text/plain', getAsFile: () => null },
      { kind: 'file', type: 'text/plain', getAsFile: () => fakeTxt },
      { kind: 'file', type: 'image/png', getAsFile: () => fakeImg },
    ]);

    expect(files).toEqual([fakeImg]);
  });
});
