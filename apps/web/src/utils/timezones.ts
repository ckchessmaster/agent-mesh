/**
 * IANA timezone dropdown helpers for the provider Business Hours form.
 *
 * Builds two option groups:
 * 1. **Common / Local** — the browser's resolved local timezone first, followed
 *    by a curated list of commonly used zones, plus any zone saved on an
 *    existing provider config (so old configs never break).
 * 2. **All Timezones** — the full sorted IANA list (`Intl.supportedValuesOf`
 *    with a curated fallback for older runtimes), excluding zones already shown
 *    in the Common group so the dropdown never duplicates an option.
 *
 * Labels include the zone's current UTC offset, e.g. `America/Toronto (UTC-05:00)`.
 */

export interface TimezoneOption {
  value: string;
  label: string;
}

export interface TimezoneOptionGroups {
  common: TimezoneOption[];
  all: TimezoneOption[];
}

const COMMON_TIMEZONES: readonly string[] = [
  'UTC',
  'America/New_York',
  'America/Toronto',
  'America/Chicago',
  'America/Denver',
  'America/Los_Angeles',
  'America/Sao_Paulo',
  'Europe/London',
  'Europe/Berlin',
  'Europe/Paris',
  'Asia/Tokyo',
  'Asia/Shanghai',
  'Asia/Singapore',
  'Asia/Kolkata',
  'Asia/Dubai',
  'Australia/Sydney',
];

/** Curated fallback when `Intl.supportedValuesOf` is unavailable (older runtimes). */
const FALLBACK_TIMEZONES: readonly string[] = [
  'Africa/Cairo',
  'Africa/Johannesburg',
  'Africa/Lagos',
  'Africa/Nairobi',
  'America/Anchorage',
  'America/Argentina/Buenos_Aires',
  'America/Bogota',
  'America/Chicago',
  'America/Denver',
  'America/Halifax',
  'America/Los_Angeles',
  'America/Mexico_City',
  'America/New_York',
  'America/Panama',
  'America/Sao_Paulo',
  'America/Toronto',
  'America/Vancouver',
  'Asia/Bangkok',
  'Asia/Dubai',
  'Asia/Hong_Kong',
  'Asia/Jakarta',
  'Asia/Jerusalem',
  'Asia/Kolkata',
  'Asia/Manila',
  'Asia/Seoul',
  'Asia/Shanghai',
  'Asia/Singapore',
  'Asia/Taipei',
  'Asia/Tokyo',
  'Atlantic/Reykjavik',
  'Australia/Brisbane',
  'Australia/Perth',
  'Australia/Sydney',
  'Europe/Amsterdam',
  'Europe/Athens',
  'Europe/Berlin',
  'Europe/Brussels',
  'Europe/Dublin',
  'Europe/Helsinki',
  'Europe/Lisbon',
  'Europe/London',
  'Europe/Madrid',
  'Europe/Moscow',
  'Europe/Oslo',
  'Europe/Paris',
  'Europe/Prague',
  'Europe/Stockholm',
  'Europe/Warsaw',
  'Europe/Zurich',
  'Pacific/Auckland',
  'UTC',
];

const OFFSET_LABEL_RE = /^GMT(?:([+-])(\d{1,2})(?::(\d{2}))?)?$/;

function isValidTimezone(timeZone: string): boolean {
  if (!timeZone.trim()) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

function resolveLocalTimezone(): string | null {
  try {
    const resolved = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return resolved?.trim() || null;
  } catch {
    return null;
  }
}

/**
 * Normalizes a `timeZoneName: 'shortOffset'` value (e.g. `GMT-5`, `GMT+5:30`,
 * `GMT-05:00`, `GMT`) into a stable `UTC±HH:MM` label. Returns null when the
 * zone is exactly UTC and the suffix would be redundant (`UTC (UTC+00:00)`).
 */
function normalizeOffsetLabel(shortOffsetName: string | undefined, timeZone: string): string | null {
  if (!shortOffsetName) return null;
  const match = OFFSET_LABEL_RE.exec(shortOffsetName);
  if (!match) return null;
  if (!match[1]) {
    // Plain `GMT` — only redundant for the UTC zone itself.
    return timeZone === 'UTC' ? null : 'UTC+00:00';
  }
  const hours = match[2]!.padStart(2, '0');
  const minutes = (match[3] ?? '00').padStart(2, '0');
  const offset = `UTC${match[1]}${hours}:${minutes}`;
  // Only redundant for the UTC zone itself (`UTC (UTC+00:00)`); other zones
  // sitting at +00:00 right now (e.g. Europe/London in winter) keep the suffix.
  if (timeZone === 'UTC' && offset === 'UTC+00:00') {
    return null;
  }
  return offset;
}

function toOption(timeZone: string, now: Date): TimezoneOption {
  let offsetLabel: string | null = null;
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      timeZoneName: 'shortOffset',
    }).formatToParts(now);
    offsetLabel = normalizeOffsetLabel(
      parts.find((part) => part.type === 'timeZoneName')?.value,
      timeZone,
    );
  } catch {
    offsetLabel = null;
  }
  return {
    value: timeZone,
    label: offsetLabel ? `${timeZone} (${offsetLabel})` : timeZone,
  };
}

function listAllIanaTimezones(): string[] {
  const supportedValuesOf = (
    Intl as unknown as { supportedValuesOf?: (key: string) => string[] }
  ).supportedValuesOf;
  if (typeof supportedValuesOf === 'function') {
    try {
      const zones = supportedValuesOf.call(Intl, 'timeZone');
      if (Array.isArray(zones) && zones.length > 0) {
        return [...zones].sort((a, b) => a.localeCompare(b));
      }
    } catch {
      // fall through to the curated fallback list
    }
  }
  return [...FALLBACK_TIMEZONES].sort((a, b) => a.localeCompare(b));
}

/**
 * Builds the Common / All Timezones option groups for the timezone dropdown.
 * Pass the zone currently saved on a provider so it is always selectable even
 * if it is missing from the generated lists.
 */
export function getTimezoneOptions(saved?: string | null): TimezoneOptionGroups {
  const now = new Date();
  const localTz = resolveLocalTimezone();

  const seen = new Set<string>();
  const common: TimezoneOption[] = [];
  const pushCommon = (timeZone: string | null | undefined) => {
    const trimmed = timeZone?.trim();
    if (!trimmed || seen.has(trimmed) || !isValidTimezone(trimmed)) return;
    seen.add(trimmed);
    common.push(toOption(trimmed, now));
  };

  pushCommon(localTz);
  for (const zone of COMMON_TIMEZONES) {
    pushCommon(zone);
  }
  // Preserve an existing provider's saved zone even if it is not in our lists.
  pushCommon(saved);

  const all = listAllIanaTimezones()
    .filter((zone) => !seen.has(zone))
    .map((zone) => toOption(zone, now));

  return { common, all };
}