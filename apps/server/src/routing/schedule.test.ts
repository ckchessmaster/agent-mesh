import type { ScheduleWindow } from '@agentmesh/shared';
import { describe, expect, it } from 'vitest';
import { isWithinScheduleWindow } from './schedule.js';

const COPILOT_WORK_HOURS: ScheduleWindow[] = [
  {
    daysOfWeek: [1, 2, 3, 4, 5], // Mon-Fri
    startHour: 8,
    startMinute: 0,
    endHour: 17,
    endMinute: 0,
    timezone: 'America/New_York',
  },
];

describe('isWithinScheduleWindow', () => {
  it('treats empty schedule windows as 24/7 eligible regardless of override', () => {
    const now = new Date('2026-07-18T03:00:00Z'); // Saturday night
    expect(isWithinScheduleWindow([], now, 'auto').eligible).toBe(true);
    expect(isWithinScheduleWindow([], now, 'force_off').eligible).toBe(true);
    expect(isWithinScheduleWindow([], now, 'force_on').eligible).toBe(true);
  });

  it('allows weekday inside working hours (America/New_York EDT) and computes nextChangeAt at 17:00', () => {
    // Wednesday 2026-07-15 10:30 America/New_York (EDT = UTC-4 -> 14:30Z)
    const wedMorning = new Date('2026-07-15T14:30:00Z');
    const result = isWithinScheduleWindow(COPILOT_WORK_HOURS, wedMorning, 'auto');

    expect(result.eligible).toBe(true);
    expect(result.reason).toContain('Within schedule window');
    // Closes at 17:00 EDT = 21:00Z
    expect(result.nextChangeAt?.toISOString()).toBe('2026-07-15T21:00:00.000Z');
  });

  it('blocks weekday after 17:00 local time and points nextChangeAt to next morning 08:00', () => {
    // Wednesday 2026-07-15 17:05 America/New_York (EDT = UTC-4 -> 21:05Z)
    const wedEvening = new Date('2026-07-15T21:05:00Z');
    const result = isWithinScheduleWindow(COPILOT_WORK_HOURS, wedEvening, 'auto');

    expect(result.eligible).toBe(false);
    expect(result.reason).toContain('Outside configured schedule windows');
    // Opens Thursday 2026-07-16 08:00 EDT = 12:00Z
    expect(result.nextChangeAt?.toISOString()).toBe('2026-07-16T12:00:00.000Z');
  });

  it('blocks weekends and advances nextChangeAt to Monday 08:00 local time', () => {
    // Saturday 2026-07-18 11:00 EDT (15:00Z)
    const saturday = new Date('2026-07-18T15:00:00Z');
    const result = isWithinScheduleWindow(COPILOT_WORK_HOURS, saturday, 'auto');

    expect(result.eligible).toBe(false);
    // Opens Monday 2026-07-20 08:00 EDT = 12:00Z
    expect(result.nextChangeAt?.toISOString()).toBe('2026-07-20T12:00:00.000Z');
  });

  it('handles EST vs EDT and US DST Spring Forward transition accurately', () => {
    // Winter EST (UTC-5): Thursday 2026-01-15 08:00 EST = 13:00Z (in window)
    const winterOpen = new Date('2026-01-15T13:00:00Z');
    expect(isWithinScheduleWindow(COPILOT_WORK_HOURS, winterOpen, 'auto').eligible).toBe(true);

    // Winter EST: 12:59Z = 07:59 EST (not yet open)
    const winterBeforeOpen = new Date('2026-01-15T12:59:00Z');
    expect(isWithinScheduleWindow(COPILOT_WORK_HOURS, winterBeforeOpen, 'auto').eligible).toBe(
      false,
    );

    // US Spring Forward occurs Sunday 2026-03-08 02:00 EST -> 03:00 EDT.
    // Friday 2026-03-06 18:00 EST = 23:00Z -> next open is Monday 2026-03-09 08:00 EDT = 12:00Z!
    const friBeforeDst = new Date('2026-03-06T23:00:00Z');
    const res = isWithinScheduleWindow(COPILOT_WORK_HOURS, friBeforeDst, 'auto');
    expect(res.eligible).toBe(false);
    expect(res.nextChangeAt?.toISOString()).toBe('2026-03-09T12:00:00.000Z');
  });

  it('respects workHoursOverride force_on and force_off', () => {
    const saturday = new Date('2026-07-18T15:00:00Z');
    const forcedOn = isWithinScheduleWindow(COPILOT_WORK_HOURS, saturday, 'force_on');
    expect(forcedOn.eligible).toBe(true);
    expect(forcedOn.reason).toContain('force_on');

    const wedNoon = new Date('2026-07-15T16:00:00Z');
    const forcedOff = isWithinScheduleWindow(COPILOT_WORK_HOURS, wedNoon, 'force_off');
    expect(forcedOff.eligible).toBe(false);
    expect(forcedOff.reason).toContain('force_off');
  });

  it('supports multi-window schedules and overnight windows', () => {
    const multi: ScheduleWindow[] = [
      {
        daysOfWeek: [1, 2, 3, 4, 5],
        startHour: 8,
        startMinute: 0,
        endHour: 12,
        endMinute: 0,
        timezone: 'UTC',
      },
      {
        daysOfWeek: [1, 2, 3, 4, 5],
        startHour: 22,
        startMinute: 0,
        endHour: 2,
        endMinute: 0,
        timezone: 'UTC',
      },
    ];

    // Monday 13:00 UTC -> between windows
    expect(isWithinScheduleWindow(multi, new Date('2026-07-13T13:00:00Z')).eligible).toBe(false);
    // Monday 23:30 UTC -> inside overnight window
    expect(isWithinScheduleWindow(multi, new Date('2026-07-13T23:30:00Z')).eligible).toBe(true);
    // Tuesday 01:30 UTC -> still inside Monday's overnight window
    expect(isWithinScheduleWindow(multi, new Date('2026-07-14T01:30:00Z')).eligible).toBe(true);
    // Saturday 01:30 UTC -> still inside Friday's overnight window
    expect(isWithinScheduleWindow(multi, new Date('2026-07-18T01:30:00Z')).eligible).toBe(true);
    // Saturday 02:05 UTC -> closed
    expect(isWithinScheduleWindow(multi, new Date('2026-07-18T02:05:00Z')).eligible).toBe(false);
  });

  it('degrades gracefully when persisted schedule windows have invalid timezones or malformed entries', () => {
    const wedNoon = new Date('2026-07-15T12:00:00Z');
    const badTz: ScheduleWindow[] = [
      {
        daysOfWeek: [1, 2, 3, 4, 5],
        startHour: 8,
        startMinute: 0,
        endHour: 17,
        endMinute: 0,
        timezone: 'Invalid/Timezone',
      },
    ];
    expect(() => isWithinScheduleWindow(badTz, wedNoon, 'auto')).not.toThrow();
    expect(isWithinScheduleWindow(badTz, wedNoon, 'auto').eligible).toBe(true);

    // Malformed non-array scheduleJson from legacy/corrupt DB rows
    expect(() =>
      isWithinScheduleWindow({} as unknown as ScheduleWindow[], wedNoon, 'auto'),
    ).not.toThrow();
    expect(
      isWithinScheduleWindow({} as unknown as ScheduleWindow[], wedNoon, 'auto').eligible,
    ).toBe(true);
  });
});
