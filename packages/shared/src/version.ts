export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

/**
 * Parses a semantic version string (with optional leading `v` and optional
 * `-prerelease` / `+build` suffixes). Returns `null` if invalid.
 */
export function parseSemver(raw: string): ParsedSemver | null {
  const trimmed = raw.trim().replace(/^v/i, '');
  if (!trimmed) return null;

  const withoutBuild = trimmed.split('+')[0] ?? '';
  const dashIdx = withoutBuild.indexOf('-');
  const core = dashIdx === -1 ? withoutBuild : withoutBuild.slice(0, dashIdx);
  const preRaw = dashIdx === -1 ? '' : withoutBuild.slice(dashIdx + 1);

  const parts = core.split('.');
  if (parts.length !== 3) return null;

  const nums = parts.map((p) => {
    if (!/^\d+$/.test(p)) return Number.NaN;
    return Number(p);
  });

  if (nums.some((n) => !Number.isSafeInteger(n) || n < 0)) {
    return null;
  }

  const prerelease = preRaw
    ? preRaw.split('.').filter((part) => part.length > 0)
    : [];

  return {
    major: nums[0]!,
    minor: nums[1]!,
    patch: nums[2]!,
    prerelease,
  };
}

function comparePrerelease(a: string[], b: string[]): number {
  if (a.length === 0 && b.length === 0) return 0;
  // A normal version has higher precedence than a pre-release version.
  if (a.length === 0) return 1;
  if (b.length === 0) return -1;

  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const segA = a[i];
    const segB = b[i];
    if (segA === undefined) return -1;
    if (segB === undefined) return 1;
    if (segA === segB) continue;

    const isNumA = /^\d+$/.test(segA);
    const isNumB = /^\d+$/.test(segB);
    if (isNumA && isNumB) {
      return Number(segA) < Number(segB) ? -1 : 1;
    }
    if (isNumA !== isNumB) {
      // Numeric identifiers always have lower precedence than non-numeric.
      return isNumA ? -1 : 1;
    }
    return segA < segB ? -1 : 1;
  }

  return 0;
}

/**
 * Compares two semver strings. Returns `-1` if `a < b`, `0` if `a == b`,
 * `1` if `a > b`, or `null` if either version cannot be parsed.
 */
export function compareSemver(a: string, b: string): -1 | 0 | 1 | null {
  const parsedA = parseSemver(a);
  const parsedB = parseSemver(b);
  if (!parsedA || !parsedB) return null;

  if (parsedA.major !== parsedB.major) {
    return parsedA.major < parsedB.major ? -1 : 1;
  }
  if (parsedA.minor !== parsedB.minor) {
    return parsedA.minor < parsedB.minor ? -1 : 1;
  }
  if (parsedA.patch !== parsedB.patch) {
    return parsedA.patch < parsedB.patch ? -1 : 1;
  }

  const preCmp = comparePrerelease(parsedA.prerelease, parsedB.prerelease);
  if (preCmp === 0) return 0;
  return preCmp < 0 ? -1 : 1;
}

/**
 * Returns `true` if `candidate` is strictly newer than `current`.
 */
export function isNewerVersion(candidate: string, current: string): boolean {
  return compareSemver(candidate, current) === 1;
}
