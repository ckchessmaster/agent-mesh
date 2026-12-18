import { useCallback, useEffect, useRef, useState } from 'react';

export interface VersionManifest {
  buildId: string;
  version?: string;
  builtAt?: string;
}

export interface AppUpdateState {
  /** buildId of the newest deployment seen that differs from the running bundle */
  availableBuildId: string | null;
  availableVersion: string | null;
  /** buildId the user dismissed with the × button (per-tab, in-memory) */
  dismissedBuildId: string | null;
}

/**
 * Sentinel used when a `vite:preloadError` fires (stale dynamic chunk) but
 * `/version.json` has not confirmed a concrete new buildId yet.
 */
export const PRELOAD_ERROR_BUILD_ID = '__preload_error__';

const CURRENT_BUILD_ID: string =
  typeof __APP_BUILD_ID__ === 'string' && __APP_BUILD_ID__ !== '' ? __APP_BUILD_ID__ : 'dev';

export function initialAppUpdateState(): AppUpdateState {
  return { availableBuildId: null, availableVersion: null, dismissedBuildId: null };
}

/** Validates an untrusted `/version.json` payload; returns null when malformed. */
export function parseVersionManifest(data: unknown): VersionManifest | null {
  if (!data || typeof data !== 'object') return null;
  const record = data as Record<string, unknown>;
  if (typeof record.buildId !== 'string' || record.buildId.trim() === '') return null;
  return {
    buildId: record.buildId,
    version: typeof record.version === 'string' ? record.version : undefined,
    builtAt: typeof record.builtAt === 'string' ? record.builtAt : undefined,
  };
}

interface MinimalResponse {
  ok: boolean;
  headers?: { get(name: string): string | null } | null;
  json(): Promise<unknown>;
}

/**
 * Fetches the deployed build manifest with cache-busting + no-store so a
 * reverse proxy or browser cache can never serve a stale `/version.json`.
 * Network errors, non-2xx responses, and HTML fallbacks (SPA rewrites, 502
 * pages) all resolve to null instead of throwing — a failed check must never
 * surface a false-positive update toast.
 */
export async function fetchVersionManifest(
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<VersionManifest | null> {
  try {
    const res = (await fetchImpl(`/version.json?_=${Date.now()}`, {
      cache: 'no-store',
      headers: { Accept: 'application/json' },
    })) as unknown as MinimalResponse;
    if (!res.ok) return null;
    const contentType = res.headers?.get('content-type') ?? null;
    if (contentType && !contentType.toLowerCase().includes('application/json')) return null;
    const data: unknown = await res.json();
    return parseVersionManifest(data);
  } catch {
    return null;
  }
}

/**
 * Pure state transition for a successful manifest check.
 *
 * - Same buildId as the running bundle → no-op.
 * - A different buildId → adopt it as the available update (upgrading a
 *   `vite:preloadError` sentinel or superseding an older detected build).
 * - Sticky: if a later poll temporarily returns the running buildId (rolling
 *   multi-replica deploy), the previously detected newer buildId is kept so
 *   the toast never flickers off mid-deploy.
 * - A newer buildId superseding a dismissed one naturally re-shows the toast
 *   because `availableBuildId !== dismissedBuildId`.
 */
export function applyVersionCheckResult(
  state: AppUpdateState,
  currentBuildId: string,
  manifest: VersionManifest | null,
): AppUpdateState {
  if (!manifest) return state;
  if (manifest.buildId === currentBuildId) return state;
  if (state.availableBuildId === manifest.buildId) return state;
  return {
    ...state,
    availableBuildId: manifest.buildId,
    availableVersion: manifest.version ?? state.availableVersion,
  };
}

/** Surfaces the reload prompt when a dynamic-chunk preload fails. */
export function applyPreloadError(state: AppUpdateState): AppUpdateState {
  if (state.availableBuildId !== null) return state;
  return { ...state, availableBuildId: PRELOAD_ERROR_BUILD_ID };
}

export function dismissAvailableUpdate(state: AppUpdateState): AppUpdateState {
  if (state.availableBuildId === null) return state;
  return { ...state, dismissedBuildId: state.availableBuildId };
}

export function isUpdateToastVisible(state: AppUpdateState): boolean {
  return state.availableBuildId !== null && state.availableBuildId !== state.dismissedBuildId;
}

export interface UseAppUpdateOptions {
  currentBuildId?: string;
  pollIntervalMs?: number;
  minCheckIntervalMs?: number;
  fetchImpl?: typeof fetch;
}

export interface UseAppUpdateResult {
  updateAvailable: boolean;
  availableBuildId: string | null;
  availableVersion: string | null;
  dismiss: () => void;
  reload: () => void;
  checkNow: () => void;
}

/**
 * Detects newly deployed frontend builds by polling the build-stamped
 * `/version.json` emitted at Vite build time:
 * - on mount, every 60s while the tab is visible,
 * - on `visibilitychange` (→ visible), `focus`, and `online` (throttled),
 * - on `pageshow` from bfcache (forced),
 * - on `vite:preloadError` (stale dynamic chunks; suppresses Vite's automatic
 *   reload in favor of the user-initiated toast).
 */
export function useAppUpdate(options: UseAppUpdateOptions = {}): UseAppUpdateResult {
  const currentBuildId = options.currentBuildId ?? CURRENT_BUILD_ID;
  const pollIntervalMs = options.pollIntervalMs ?? 60_000;
  const minCheckIntervalMs = options.minCheckIntervalMs ?? 10_000;
  const fetchImpl = options.fetchImpl;

  const [state, setState] = useState<AppUpdateState>(initialAppUpdateState);
  const inFlightRef = useRef<Promise<void> | null>(null);
  const lastCheckAtRef = useRef(0);

  const checkNow = useCallback(
    (force = false) => {
      if (typeof window === 'undefined') return;
      // Skip the OIDC silent-renew callback route: its iframe/redirect cycle
      // should never be interrupted by a reload prompt.
      if (window.location.pathname === '/auth/callback') return;
      const now = Date.now();
      if (!force && now - lastCheckAtRef.current < minCheckIntervalMs) return;
      if (inFlightRef.current) return;
      lastCheckAtRef.current = now;
      inFlightRef.current = (async () => {
        const manifest = await fetchVersionManifest(fetchImpl);
        if (manifest) {
          setState((prev) => applyVersionCheckResult(prev, currentBuildId, manifest));
        }
      })().finally(() => {
        inFlightRef.current = null;
      });
    },
    [currentBuildId, minCheckIntervalMs, fetchImpl],
  );

  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (window.location.pathname === '/auth/callback') return;

    checkNow(true);

    const interval = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      checkNow();
    }, pollIntervalMs);

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') checkNow();
    };
    const onFocus = () => checkNow();
    const onOnline = () => checkNow();
    const onPageShow = (event: Event) => {
      if ((event as Event & { persisted?: boolean }).persisted) checkNow(true);
    };
    const onPreloadError = (event: Event) => {
      // Suppress Vite's automatic full-page reload in favor of the toast.
      event.preventDefault();
      setState((prev) => applyPreloadError(prev));
      // Upgrade the sentinel to the real buildId as soon as /version.json answers.
      checkNow(true);
    };

    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('focus', onFocus);
    window.addEventListener('online', onOnline);
    window.addEventListener('pageshow', onPageShow as EventListener);
    window.addEventListener('vite:preloadError', onPreloadError as EventListener);

    return () => {
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('pageshow', onPageShow as EventListener);
      window.removeEventListener('vite:preloadError', onPreloadError as EventListener);
    };
  }, [checkNow, pollIntervalMs]);

  const dismiss = useCallback(() => {
    setState((prev) => dismissAvailableUpdate(prev));
  }, []);

  const reload = useCallback(() => {
    if (typeof window !== 'undefined') window.location.reload();
  }, []);

  return {
    updateAvailable: isUpdateToastVisible(state),
    availableBuildId: state.availableBuildId,
    availableVersion: state.availableVersion,
    dismiss,
    reload,
    checkNow: useCallback(() => checkNow(true), [checkNow]),
  };
}