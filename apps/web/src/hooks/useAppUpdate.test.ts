import { describe, expect, it, vi } from 'vitest';
import {
  applyPreloadError,
  applyVersionCheckResult,
  dismissAvailableUpdate,
  fetchVersionManifest,
  initialAppUpdateState,
  isUpdateToastVisible,
  parseVersionManifest,
  PRELOAD_ERROR_BUILD_ID,
  type AppUpdateState,
} from './useAppUpdate';

const CURRENT = '3.0.0-m1abc123-deadbeef';

function jsonResponse(body: unknown, opts?: { ok?: boolean; contentType?: string | null }) {
  return {
    ok: opts?.ok ?? true,
    headers: {
      get: (name: string) => {
        if (name.toLowerCase() !== 'content-type') return null;
        return opts?.contentType === undefined ? 'application/json' : opts.contentType;
      },
    },
    json: async () => body,
  };
}

describe('parseVersionManifest', () => {
  it('accepts a valid manifest payload', () => {
    expect(
      parseVersionManifest({
        buildId: '3.0.0-lolz1-9f3a1c2d',
        version: '3.0.0',
        builtAt: '2026-12-18T00:00:00.000Z',
      }),
    ).toEqual({
      buildId: '3.0.0-lolz1-9f3a1c2d',
      version: '3.0.0',
      builtAt: '2026-12-18T00:00:00.000Z',
    });
  });

  it('tolerates missing optional fields', () => {
    expect(parseVersionManifest({ buildId: 'b-1' })).toEqual({
      buildId: 'b-1',
      version: undefined,
      builtAt: undefined,
    });
  });

  it('rejects missing, empty, or non-string buildIds', () => {
    expect(parseVersionManifest({ version: '3.0.0' })).toBeNull();
    expect(parseVersionManifest({ buildId: '' })).toBeNull();
    expect(parseVersionManifest({ buildId: '   ' })).toBeNull();
    expect(parseVersionManifest({ buildId: 42 })).toBeNull();
  });

  it('rejects non-object payloads (HTML fallbacks, errors)', () => {
    expect(parseVersionManifest(null)).toBeNull();
    expect(parseVersionManifest(undefined)).toBeNull();
    expect(parseVersionManifest('<!doctype html>')).toBeNull();
    expect(parseVersionManifest(502)).toBeNull();
  });
});

describe('fetchVersionManifest', () => {
  it('requests /version.json with cache-busting query and no-store semantics', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ buildId: 'b-2', version: '3.0.1' }));
    const manifest = await fetchVersionManifest(fetchMock as unknown as typeof fetch);

    expect(manifest).toEqual({ buildId: 'b-2', version: '3.0.1', builtAt: undefined });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toMatch(/^\/version\.json\?_=\d+$/);
    expect(init.cache).toBe('no-store');
    expect((init.headers as Record<string, string>).Accept).toBe('application/json');
  });

  it('returns null for non-2xx responses (proxy errors)', async () => {
    const fetchMock = vi.fn(async () => jsonResponse('<html>502</html>', { ok: false }));
    await expect(fetchVersionManifest(fetchMock as unknown as typeof fetch)).resolves.toBeNull();
  });

  it('returns null for HTML fallback responses served as 200 (SPA rewrite)', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse('<!doctype html><div id="root"></div></div>', { contentType: 'text/html' }),
    );
    await expect(fetchVersionManifest(fetchMock as unknown as typeof fetch)).resolves.toBeNull();
  });

  it('returns null when the body is malformed JSON-shaped data', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ error: 'nope' }));
    await expect(fetchVersionManifest(fetchMock as unknown as typeof fetch)).resolves.toBeNull();
  });

  it('returns null when res.json() rejects', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      headers: { get: () => 'application/json' },
      json: async () => {
        throw new Error('unexpected token <');
      },
    }));
    await expect(fetchVersionManifest(fetchMock as unknown as typeof fetch)).resolves.toBeNull();
  });

  it('returns null on network rejection', async () => {
    const fetchMock = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    });
    await expect(fetchVersionManifest(fetchMock as unknown as typeof fetch)).resolves.toBeNull();
  });
});

describe('update state machine', () => {
  it('stays hidden while the deployed buildId matches the running bundle', () => {
    const state = applyVersionCheckResult(
      initialAppUpdateState(),
      CURRENT,
      parseVersionManifest({ buildId: CURRENT, version: '3.0.0' }),
    );
    expect(isUpdateToastVisible(state)).toBe(false);
    expect(state.availableBuildId).toBeNull();
  });

  it('shows the toast and captures the version for a different buildId', () => {
    const state = applyVersionCheckResult(
      initialAppUpdateState(),
      CURRENT,
      parseVersionManifest({ buildId: '3.1.0-new', version: '3.1.0' }),
    );
    expect(isUpdateToastVisible(state)).toBe(true);
    expect(state.availableBuildId).toBe('3.1.0-new');
    expect(state.availableVersion).toBe('3.1.0');
  });

  it('ignores null manifests and repeated identical checks (no state churn)', () => {
    const base = initialAppUpdateState();
    expect(applyVersionCheckResult(base, CURRENT, null)).toBe(base);

    const detected = applyVersionCheckResult(
      base,
      CURRENT,
      parseVersionManifest({ buildId: '3.1.0-new' }),
    );
    expect(applyVersionCheckResult(detected, CURRENT, parseVersionManifest({ buildId: '3.1.0-new' }))).toBe(
      detected,
    );
  });

  it('keeps the toast dismissed for the same buildId across later polls', () => {
    let state = applyVersionCheckResult(
      initialAppUpdateState(),
      CURRENT,
      parseVersionManifest({ buildId: '3.1.0-new' }),
    );
    expect(isUpdateToastVisible(state)).toBe(true);

    state = dismissAvailableUpdate(state);
    expect(isUpdateToastVisible(state)).toBe(false);

    // Further polls returning the same buildId must not resurrect the toast.
    state = applyVersionCheckResult(
      state,
      CURRENT,
      parseVersionManifest({ buildId: '3.1.0-new' }),
    );
    expect(isUpdateToastVisible(state)).toBe(false);
    expect(state.dismissedBuildId).toBe('3.1.0-new');
  });

  it('re-shows the toast automatically when an even newer buildId ships', () => {
    let state = applyVersionCheckResult(
      initialAppUpdateState(),
      CURRENT,
      parseVersionManifest({ buildId: '3.1.0-new' }),
    );
    state = dismissAvailableUpdate(state);
    expect(isUpdateToastVisible(state)).toBe(false);

    state = applyVersionCheckResult(state, CURRENT, parseVersionManifest({ buildId: '3.2.0-newer', version: '3.2.0' }));
    expect(isUpdateToastVisible(state)).toBe(true);
    expect(state.availableBuildId).toBe('3.2.0-newer');
    expect(state.availableVersion).toBe('3.2.0');
  });

  it('survives rolling deploys: a poll returning the running buildId does not flicker the toast off', () => {
    let state = applyVersionCheckResult(
      initialAppUpdateState(),
      CURRENT,
      parseVersionManifest({ buildId: '3.1.0-new' }),
    );
    // Rolling multi-replica deploy: this replica briefly serves the old build.
    state = applyVersionCheckResult(state, CURRENT, parseVersionManifest({ buildId: CURRENT }));
    expect(isUpdateToastVisible(state)).toBe(true);
    expect(state.availableBuildId).toBe('3.1.0-new');
  });

  it('surfaces the reload prompt on vite:preloadError and upgrades to the real buildId', () => {
    let state: AppUpdateState = applyPreloadError(initialAppUpdateState());
    expect(isUpdateToastVisible(state)).toBe(true);
    expect(state.availableBuildId).toBe(PRELOAD_ERROR_BUILD_ID);

    // /version.json confirms the concrete deployment; sentinel upgrades cleanly.
    state = applyVersionCheckResult(state, CURRENT, parseVersionManifest({ buildId: '3.1.0-new' }));
    expect(state.availableBuildId).toBe('3.1.0-new');
    expect(isUpdateToastVisible(state)).toBe(true);
  });

  it('dismisses the preloadError sentinel and keeps it dismissed', () => {
    let state = applyPreloadError(initialAppUpdateState());
    state = dismissAvailableUpdate(state);
    expect(isUpdateToastVisible(state)).toBe(false);

    // Repeated preload errors while dismissed must not resurrect the toast.
    state = applyPreloadError(state);
    expect(state.availableBuildId).toBe(PRELOAD_ERROR_BUILD_ID);
    expect(isUpdateToastVisible(state)).toBe(false);
  });
});