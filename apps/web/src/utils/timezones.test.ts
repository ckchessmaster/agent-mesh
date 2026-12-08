import { describe, expect, it } from 'vitest';
import { getTimezoneOptions } from './timezones';

describe('getTimezoneOptions', () => {
  it('puts the browser local timezone first in the Common group', () => {
    const { common } = getTimezoneOptions();
    expect(common.length).toBeGreaterThan(0);
    const localTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (localTz) {
      expect(common[0]!.value).toBe(localTz);
    }
  });

  it('includes the curated common zones with UTC-offset labels', () => {
    const { common } = getTimezoneOptions();
    const values = common.map((option) => option.value);
    for (const zone of ['UTC', 'America/New_York', 'America/Toronto', 'Europe/London', 'Asia/Tokyo']) {
      expect(values).toContain(zone);
    }
    // Labels carry a stable `UTC±HH:MM` suffix (except bare UTC)
    const toronto = common.find((option) => option.value === 'America/Toronto');
    expect(toronto!.label).toMatch(/^America\/Toronto \(UTC[+-]\d{2}:\d{2}\)$/);
    const utc = common.find((option) => option.value === 'UTC');
    expect(utc!.label).toBe('UTC');
    // A zone whose local timezone is UTC must still render a valid option
    const localOption = common[0]!;
    expect(localOption.label.startsWith(localOption.value)).toBe(true);
  });

  it('preserves a saved zone that is missing from the generated lists', () => {
    const { common, all } = getTimezoneOptions('America/Toronto');
    expect(common.filter((option) => option.value === 'America/Toronto')).toHaveLength(1);
    // Saved zones shown in Common are not duplicated in All
    expect(all.some((option) => option.value === 'America/Toronto')).toBe(false);

    // An invalid saved zone is dropped rather than breaking the dropdown
    const { common: invalidCommon } = getTimezoneOptions('Mars/Olympus_Mons');
    expect(invalidCommon.some((option) => option.value === 'Mars/Olympus_Mons')).toBe(false);
  });

  it('returns a sorted All list that never duplicates Common values', () => {
    const { common, all } = getTimezoneOptions();
    expect(all.length).toBeGreaterThan(50);
    const sorted = [...all].map((option) => option.value);
    expect([...sorted].sort((a, b) => a.localeCompare(b))).toEqual(sorted);

    const commonValues = new Set(common.map((option) => option.value));
    for (const option of all) {
      expect(commonValues.has(option.value)).toBe(false);
    }
  });
});