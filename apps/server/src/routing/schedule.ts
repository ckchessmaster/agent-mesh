import type { ScheduleWindow } from '@agentmesh/shared';
import type { WorkHoursOverride } from '../db/schema.js';

export interface ScheduleEvaluationResult {
  eligible: boolean;
  reason: string;
  nextChangeAt?: Date;
}

interface LocalDateParts {
  year: number;
  month: number;
  day: number;
  dayOfWeek: number; // 0 = Sun .. 6 = Sat
  hour: number; // 0..23
  minute: number; // 0..59
  second: number; // 0..59
}

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getFormatter(timezone: string): Intl.DateTimeFormat {
  let fmt = formatterCache.get(timezone);
  if (!fmt) {
    try {
      fmt = new Intl.DateTimeFormat('en-US', {
        timeZone: timezone,
        weekday: 'short',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hourCycle: 'h23',
      });
    } catch {
      // Fall back to UTC if a persisted schedule row contains a non-IANA timezone
      fmt = getFormatter('UTC');
    }
    formatterCache.set(timezone, fmt);
  }
  return fmt;
}

function getLocalParts(date: Date, timezone: string): LocalDateParts {
  const parts = getFormatter(timezone).formatToParts(date);
  let year = 1970;
  let month = 1;
  let day = 1;
  let dayOfWeek = 0;
  let hour = 0;
  let minute = 0;
  let second = 0;

  for (const part of parts) {
    switch (part.type) {
      case 'year':
        year = Number.parseInt(part.value, 10);
        break;
      case 'month':
        month = Number.parseInt(part.value, 10);
        break;
      case 'day':
        day = Number.parseInt(part.value, 10);
        break;
      case 'weekday':
        dayOfWeek = WEEKDAY_MAP[part.value] ?? 0;
        break;
      case 'hour': {
        const parsedHour = Number.parseInt(part.value, 10);
        hour = parsedHour === 24 ? 0 : parsedHour;
        break;
      }
      case 'minute':
        minute = Number.parseInt(part.value, 10);
        break;
      case 'second':
        second = Number.parseInt(part.value, 10);
        break;
    }
  }

  return { year, month, day, dayOfWeek, hour, minute, second };
}

/**
 * Converts a local wall-clock timestamp in an IANA timezone to the corresponding
 * UTC Date. Uses iterative offset convergence to handle DST transitions accurately.
 */
function zonedWallClockToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timezone: string,
): Date {
  const targetAsUtcMs = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  let guessMs = targetAsUtcMs;

  for (let i = 0; i < 4; i++) {
    const local = getLocalParts(new Date(guessMs), timezone);
    const localAsUtcMs = Date.UTC(
      local.year,
      local.month - 1,
      local.day,
      local.hour,
      local.minute,
      local.second,
      0,
    );
    const diffMs = targetAsUtcMs - localAsUtcMs;
    if (diffMs === 0) break;
    guessMs += diffMs;
  }

  return new Date(guessMs);
}

function addCalendarDays(
  year: number,
  month: number,
  day: number,
  deltaDays: number,
): { year: number; month: number; day: number } {
  const d = new Date(Date.UTC(year, month - 1, day + deltaDays));
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
  };
}

function isPointInSingleWindow(now: Date, window: ScheduleWindow): boolean {
  if (!window || !Array.isArray(window.daysOfWeek) || window.daysOfWeek.length === 0) {
    return false;
  }
  const tz = window.timezone || 'UTC';
  const local = getLocalParts(now, tz);
  const startMinutes = window.startHour * 60 + (window.startMinute ?? 0);
  const endMinutes = window.endHour * 60 + (window.endMinute ?? 0);
  const currentMinutes = local.hour * 60 + local.minute;

  if (startMinutes === endMinutes) {
    return window.daysOfWeek.includes(local.dayOfWeek);
  }

  if (startMinutes < endMinutes) {
    return (
      window.daysOfWeek.includes(local.dayOfWeek) &&
      currentMinutes >= startMinutes &&
      currentMinutes < endMinutes
    );
  }

  // Overnight wrap-around window (e.g. 22:00 -> 06:00)
  const prevDow = (local.dayOfWeek + 6) % 7;
  return (
    (window.daysOfWeek.includes(local.dayOfWeek) && currentMinutes >= startMinutes) ||
    (window.daysOfWeek.includes(prevDow) && currentMinutes < endMinutes)
  );
}

function isPointInAnyWindow(now: Date, schedule: ScheduleWindow[]): boolean {
  return schedule.some((w) => isPointInSingleWindow(now, w));
}

function collectBoundaryCandidates(
  schedule: ScheduleWindow[],
  from: Date,
  targetBoundary: 'start' | 'end',
): Date[] {
  const candidates: Date[] = [];
  const fromMs = from.getTime();

  for (const window of schedule) {
    if (!window || !Array.isArray(window.daysOfWeek) || window.daysOfWeek.length === 0) {
      continue;
    }
    const tz = window.timezone || 'UTC';
    const baseLocal = getLocalParts(from, tz);
    const startMinutes = window.startHour * 60 + (window.startMinute ?? 0);
    const endMinutes = window.endHour * 60 + (window.endMinute ?? 0);
    const isOvernight = startMinutes > endMinutes;

    for (let dayOffset = -1; dayOffset <= 8; dayOffset++) {
      const cal = addCalendarDays(baseLocal.year, baseLocal.month, baseLocal.day, dayOffset);
      const probeNoon = zonedWallClockToUtc(cal.year, cal.month, cal.day, 12, 0, tz);
      const probeDow = getLocalParts(probeNoon, tz).dayOfWeek;

      if (targetBoundary === 'start') {
        if (!window.daysOfWeek.includes(probeDow)) continue;
        const ts = zonedWallClockToUtc(
          cal.year,
          cal.month,
          cal.day,
          window.startHour,
          window.startMinute ?? 0,
          tz,
        );
        if (ts.getTime() > fromMs) {
          candidates.push(ts);
        }
      } else {
        const relevantDow = isOvernight ? (probeDow + 6) % 7 : probeDow;
        if (!window.daysOfWeek.includes(relevantDow)) continue;
        if (startMinutes === endMinutes) {
          const nextCal = addCalendarDays(cal.year, cal.month, cal.day, 1);
          const ts = zonedWallClockToUtc(nextCal.year, nextCal.month, nextCal.day, 0, 0, tz);
          if (ts.getTime() > fromMs) {
            candidates.push(ts);
          }
        } else {
          const ts = zonedWallClockToUtc(
            cal.year,
            cal.month,
            cal.day,
            window.endHour,
            window.endMinute ?? 0,
            tz,
          );
          if (ts.getTime() > fromMs) {
            candidates.push(ts);
          }
        }
      }
    }
  }

  candidates.sort((a, b) => a.getTime() - b.getTime());
  return candidates;
}

function findNextChangeAt(
  schedule: ScheduleWindow[],
  now: Date,
  currentlyEligible: boolean,
): Date | undefined {
  const boundaryType = currentlyEligible ? 'end' : 'start';
  const candidates = collectBoundaryCandidates(schedule, now, boundaryType);

  for (const candidate of candidates) {
    const afterEligibility = isPointInAnyWindow(new Date(candidate.getTime() + 1000), schedule);
    if (afterEligibility !== currentlyEligible) {
      return candidate;
    }
  }

  return undefined;
}

function formatTime(hour: number, minute = 0): string {
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

function describeWindow(w: ScheduleWindow): string {
  const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const days = Array.isArray(w?.daysOfWeek)
    ? w.daysOfWeek.map((d) => dayNames[d] ?? String(d)).join(',')
    : '';
  return `${days} ${formatTime(w?.startHour ?? 0, w?.startMinute)}-${formatTime(w?.endHour ?? 0, w?.endMinute)} ${w?.timezone || 'UTC'}`;
}

/**
 * Pure, timezone-aware schedule window evaluator using `Intl.DateTimeFormat`.
 *
 * - Providers with no schedule windows (`schedule.length === 0`) are 24/7 eligible.
 * - Providers with schedule windows respect `workHoursOverride`:
 *   - `'force_on'`: always eligible regardless of clock.
 *   - `'force_off'`: always ineligible regardless of clock.
 *   - `'auto'` (default): eligible if `now` falls within any configured window.
 */
export function isWithinScheduleWindow(
  schedule: ScheduleWindow[],
  now: Date = new Date(),
  workHoursOverride: WorkHoursOverride = 'auto',
): ScheduleEvaluationResult {
  if (!Array.isArray(schedule) || schedule.length === 0) {
    return {
      eligible: true,
      reason: 'Always eligible (no schedule restrictions)',
    };
  }

  if (workHoursOverride === 'force_on') {
    return {
      eligible: true,
      reason: 'Work-hours override active (force_on)',
    };
  }

  if (workHoursOverride === 'force_off') {
    return {
      eligible: false,
      reason: 'Work-hours override active (force_off)',
    };
  }

  const matchedWindow = schedule.find((w) => isPointInSingleWindow(now, w));
  if (matchedWindow) {
    const nextChangeAt = findNextChangeAt(schedule, now, true);
    return {
      eligible: true,
      reason: `Within schedule window (${describeWindow(matchedWindow)})`,
      nextChangeAt,
    };
  }

  const nextChangeAt = findNextChangeAt(schedule, now, false);
  return {
    eligible: false,
    reason: `Outside configured schedule windows (${schedule.map(describeWindow).join('; ')})`,
    nextChangeAt,
  };
}
