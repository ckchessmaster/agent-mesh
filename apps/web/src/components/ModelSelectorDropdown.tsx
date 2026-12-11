import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  Loader2,
  Pencil,
  RefreshCw,
  Search,
  X,
} from 'lucide-react';
import { apiClient } from '../api/client';
import type { DiscoveredModel, ProviderAccountDto } from '../api/types';

export interface ModelSelectorDropdownProps {
  value: string;
  onChange: (value: string) => void;
  /** Optional provider account to auto-discover models for and pin provider default */
  provider?: ProviderAccountDto | null;
  /** Pre-supplied models; when provided, skips automatic API discovery */
  models?: DiscoveredModel[];
  /** Controlled loading state (when parent manages discovery) */
  loading?: boolean;
  /** Controlled discovery detail/status note */
  discoveryDetail?: string | null;
  /** Custom refresh callback; falls back to auto-discovery when `provider` is set */
  onRefreshDiscovery?: () => void;
  /** Whether empty string `""` is a valid selectable option */
  allowEmpty?: boolean;
  /** Label shown for the empty option (e.g. "Provider default", "Preset default") */
  emptyLabel?: string;
  /** Placeholder when value is empty and `allowEmpty` is false */
  placeholder?: string;
  /** Placeholder for inline custom model text input */
  customPlaceholder?: string;
  disabled?: boolean;
  id?: string;
  ariaLabel?: string;
  className?: string;
  /** Auto-discover models on mount / provider change when `models` is undefined (default true) */
  autoDiscover?: boolean;
  size?: 'sm' | 'md';
  /** Primarily for testing open dropdown markup */
  initialOpen?: boolean;
}

interface DiscoveryCacheEntry {
  models: DiscoveredModel[];
  detail?: string | null;
  error?: string | null;
  fetchedAt: number;
}

const discoveryCache = new Map<string, DiscoveryCacheEntry>();
const inflightDiscovery = new Map<string, Promise<DiscoveryCacheEntry>>();
const MAX_VISIBLE_MODELS = 150;

export function clearModelDiscoveryCache(providerId?: string): void {
  if (!providerId) {
    discoveryCache.clear();
    inflightDiscovery.clear();
    return;
  }
  for (const key of discoveryCache.keys()) {
    if (key.startsWith(`${providerId}:`)) {
      discoveryCache.delete(key);
    }
  }
  for (const key of inflightDiscovery.keys()) {
    if (key.startsWith(`${providerId}:`)) {
      inflightDiscovery.delete(key);
    }
  }
}

function buildCacheKey(provider: ProviderAccountDto): string {
  return [
    provider.id,
    provider.kind,
    provider.harnessType,
    provider.baseUrl ?? '',
    provider.strataRunnerId ?? '',
    provider.strataInstanceId ?? '',
    provider.companionId ?? '',
  ].join(':');
}

function formatContextTokens(tokens: number): string {
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
  }
  if (tokens >= 1000) {
    return `${Math.round(tokens / 1000)}k`;
  }
  return String(tokens);
}

async function fetchProviderModelsCached(
  provider: ProviderAccountDto,
  forceRefresh = false,
): Promise<DiscoveryCacheEntry> {
  const key = buildCacheKey(provider);
  if (!forceRefresh) {
    const cached = discoveryCache.get(key);
    if (cached) return cached;
    const inflight = inflightDiscovery.get(key);
    if (inflight) return inflight;
  }

  const req = apiClient
    .discoverProviderModels({
      kind: provider.kind,
      harnessType: provider.harnessType,
      accountId: provider.id,
      baseUrl: provider.baseUrl,
      companionId: provider.companionId ?? null,
      strataRunnerId: provider.strataRunnerId ?? null,
      strataInstanceId: provider.strataInstanceId ?? null,
    })
    .then((res) => {
      const entry: DiscoveryCacheEntry = {
        models: res.models ?? [],
        detail: res.detail ?? null,
        error: res.error ?? null,
        fetchedAt: Date.now(),
      };
      discoveryCache.set(key, entry);
      inflightDiscovery.delete(key);
      return entry;
    })
    .catch((err) => {
      inflightDiscovery.delete(key);
      return {
        models: [],
        detail: null,
        error: err instanceof Error ? err.message : 'Failed to discover models',
        fetchedAt: Date.now(),
      };
    });

  inflightDiscovery.set(key, req);
  return req;
}

export function ModelSelectorDropdown({
  value,
  onChange,
  provider = null,
  models: controlledModels,
  loading: controlledLoading,
  discoveryDetail: controlledDetail,
  onRefreshDiscovery,
  allowEmpty = true,
  emptyLabel,
  placeholder = 'Select model…',
  customPlaceholder = 'Enter custom model ID…',
  disabled = false,
  id,
  ariaLabel,
  className = '',
  autoDiscover = true,
  size = 'sm',
  initialOpen = false,
}: ModelSelectorDropdownProps) {
  const isControlledModels = controlledModels !== undefined;
  const providerCacheKey = provider ? buildCacheKey(provider) : '';

  const [autoState, setAutoState] = useState<{
    key: string;
    loading: boolean;
    models: DiscoveredModel[];
    detail?: string | null;
    error?: string | null;
  }>(() => {
    const cached = providerCacheKey ? discoveryCache.get(providerCacheKey) : undefined;
    return {
      key: providerCacheKey,
      loading: false,
      models: cached?.models ?? [],
      detail: cached?.detail ?? null,
      error: cached?.error ?? null,
    };
  });

  const [open, setOpen] = useState(initialOpen);
  const [search, setSearch] = useState('');
  const [customMode, setCustomMode] = useState(false);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const customInputRef = useRef<HTMLInputElement | null>(null);
  const seqRef = useRef(0);

  const runAutoDiscover = useCallback(
    async (forceRefresh = false) => {
      if (!provider || isControlledModels) return;
      const key = buildCacheKey(provider);
      const seq = ++seqRef.current;
      if (!forceRefresh) {
        const cached = discoveryCache.get(key);
        if (cached) {
          setAutoState({
            key,
            loading: false,
            models: cached.models,
            detail: cached.detail ?? null,
            error: cached.error ?? null,
          });
          return;
        }
      }
      setAutoState((prev) => ({
        key,
        loading: true,
        models: prev.key === key ? prev.models : [],
        detail: null,
        error: null,
      }));
      const entry = await fetchProviderModelsCached(provider, forceRefresh);
      if (seqRef.current !== seq) return;
      setAutoState({
        key,
        loading: false,
        models: entry.models,
        detail: entry.detail ?? null,
        error: entry.error ?? null,
      });
    },
    [provider, isControlledModels],
  );

  useEffect(() => {
    if (!isControlledModels && autoDiscover && provider) {
      void runAutoDiscover(false);
    }
  }, [isControlledModels, autoDiscover, provider, runAutoDiscover]);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

  useEffect(() => {
    if (open) {
      setSearch('');
      const timer = setTimeout(() => {
        searchInputRef.current?.focus();
      }, 0);
      return () => clearTimeout(timer);
    }
  }, [open]);

  useEffect(() => {
    if (customMode) {
      const timer = setTimeout(() => {
        customInputRef.current?.focus();
      }, 0);
      return () => clearTimeout(timer);
    }
  }, [customMode]);

  const rawModels = isControlledModels
    ? controlledModels
    : autoState.key === providerCacheKey
      ? autoState.models
      : [];
  const loading = controlledLoading ?? (!isControlledModels && autoState.loading);
  const effectiveDetail = controlledDetail ?? (!isControlledModels ? autoState.detail : null);
  const effectiveError = !isControlledModels ? autoState.error : null;

  const providerDefaultModel = provider?.modelId?.trim() ?? '';

  // Deduplicate and pin provider default model to the top
  const orderedModels = useMemo(() => {
    const seen = new Set<string>();
    const list: Array<DiscoveredModel & { isDefault?: boolean }> = [];

    if (providerDefaultModel) {
      const matched = rawModels.find((m) => m.id === providerDefaultModel);
      seen.add(providerDefaultModel);
      list.push({
        ...(matched ?? {
          id: providerDefaultModel,
          displayName: null,
          description: null,
          source: provider?.kind === 'cli' ? 'cli' : 'api',
        }),
        isDefault: true,
      });
    }

    for (const m of rawModels) {
      if (!m.id || seen.has(m.id)) continue;
      seen.add(m.id);
      list.push(m);
    }

    return list;
  }, [rawModels, providerDefaultModel, provider?.kind]);

  const filteredModels = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return orderedModels;
    const tokens = q.split(/\s+/).filter(Boolean);
    return orderedModels.filter((m) => {
      const hay = `${m.id} ${m.displayName ?? ''} ${m.description ?? ''}`.toLowerCase();
      return tokens.every((t) => hay.includes(t));
    });
  }, [orderedModels, search]);

  const visibleModels = filteredModels.slice(0, MAX_VISIBLE_MODELS);
  const hasTruncated = filteredModels.length > MAX_VISIBLE_MODELS;
  const trimmedSearch = search.trim();
  const hasExactMatch = trimmedSearch
    ? orderedModels.some((m) => m.id.toLowerCase() === trimmedSearch.toLowerCase())
    : true;

  const resolvedEmptyLabel =
    emptyLabel ??
    (providerDefaultModel ? `Default (${providerDefaultModel})` : 'Provider default');

  const trimmedValue = value.trim();
  const isKnownModel =
    trimmedValue === '' || orderedModels.some((m) => m.id === trimmedValue);

  const selectedModelMeta = trimmedValue
    ? orderedModels.find((m) => m.id === trimmedValue)
    : undefined;

  const handleSelectModel = (nextValue: string) => {
    setCustomMode(false);
    setOpen(false);
    onChange(nextValue);
  };

  const handleRefresh = () => {
    if (onRefreshDiscovery) {
      onRefreshDiscovery();
    } else if (provider) {
      void runAutoDiscover(true);
    }
  };

  const triggerSizing =
    size === 'md'
      ? 'px-3 py-2 text-base sm:text-xs rounded-xl'
      : 'px-2.5 py-1.5 text-xs rounded-md';

  if (customMode) {
    return (
      <div ref={containerRef} className={`flex items-center gap-1.5 ${className}`}>
        <input
          ref={customInputRef}
          id={id}
          aria-label={ariaLabel}
          type="text"
          value={value}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              setCustomMode(false);
            }
          }}
          placeholder={customPlaceholder}
          className={`min-w-0 flex-1 border border-[var(--border-strong)] bg-[var(--bg-elevated)] font-mono text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-indigo-500 focus:outline-none disabled:opacity-50 ${triggerSizing}`}
        />
        <button
          type="button"
          disabled={disabled}
          onClick={() => {
            setCustomMode(false);
            setOpen(true);
          }}
          title="Choose from model list"
          className="shrink-0 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-1.5 text-[11px] font-medium text-[var(--text-secondary)] transition hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] disabled:opacity-40"
        >
          List
        </button>
      </div>
    );
  }

  return (
    <div ref={containerRef} className={`relative ${className}`}>
      <button
        id={id}
        type="button"
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen((prev) => !prev)}
        className={`flex w-full items-center justify-between gap-2 border border-[var(--border-strong)] bg-[var(--bg-elevated)] text-left text-[var(--text-primary)] transition hover:border-indigo-500/60 focus:border-indigo-500 focus:outline-none disabled:cursor-not-allowed disabled:opacity-45 ${triggerSizing}`}
      >
        <span className="flex min-w-0 flex-1 items-center gap-1.5">
          {trimmedValue ? (
            <>
              <span className="truncate font-mono text-[var(--text-primary)]">
                {trimmedValue}
              </span>
              {selectedModelMeta?.isDefault && (
                <span className="shrink-0 rounded bg-indigo-500/20 px-1 py-0.5 text-[9px] font-semibold uppercase text-indigo-700 dark:text-indigo-300">
                  Default
                </span>
              )}
              {!isKnownModel && orderedModels.length > 0 && (
                <span className="shrink-0 rounded bg-slate-200 px-1 py-0.5 text-[9px] font-medium text-slate-700 dark:bg-zinc-700/70 dark:text-zinc-300">
                  Custom
                </span>
              )}
            </>
          ) : allowEmpty ? (
            <span className="truncate text-[var(--text-secondary)]">{resolvedEmptyLabel}</span>
          ) : (
            <span className="truncate text-[var(--text-muted)]">{placeholder}</span>
          )}
        </span>

        <span className="flex shrink-0 items-center gap-1">
          {loading && <Loader2 className="h-3.5 w-3.5 animate-spin text-indigo-700 dark:text-indigo-400" />}
          <ChevronDown
            className={`h-3.5 w-3.5 text-[var(--text-muted)] transition-transform ${
              open ? 'rotate-180' : ''
            }`}
          />
        </span>
      </button>

      {open && (
        <div
          role="listbox"
          className="absolute left-0 top-full z-50 mt-1 flex max-h-80 w-full min-w-[260px] max-w-[90vw] flex-col overflow-hidden rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] shadow-2xl"
        >
          {/* Search + Refresh Header */}
          <div className="flex items-center gap-1.5 border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)]/70 p-2">
            <div className="relative flex min-w-0 flex-1 items-center">
              <Search className="pointer-events-none absolute left-2 h-3.5 w-3.5 text-[var(--text-muted)]" />
              <input
                ref={searchInputRef}
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && trimmedSearch) {
                    e.preventDefault();
                    if (filteredModels.length === 1) {
                      handleSelectModel(filteredModels[0]!.id);
                    } else if (!hasExactMatch) {
                      handleSelectModel(trimmedSearch);
                    }
                  }
                }}
                placeholder="Search models…"
                className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] py-1 pl-7 pr-6 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-indigo-500 focus:outline-none"
              />
              {search && (
                <button
                  type="button"
                  onClick={() => setSearch('')}
                  aria-label="Clear search"
                  className="absolute right-1.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  <X className="h-3 w-3" />
                </button>
              )}
            </div>

            {(onRefreshDiscovery || provider) && (
              <button
                type="button"
                disabled={loading}
                onClick={handleRefresh}
                title="Refresh discovered models"
                className="shrink-0 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] p-1.5 text-[var(--text-secondary)] transition hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] disabled:opacity-40"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
              </button>
            )}
          </div>

          {/* Options List */}
          <div className="flex-1 overflow-y-auto p-1">
            {allowEmpty && !trimmedSearch && (
              <button
                type="button"
                role="option"
                aria-selected={trimmedValue === ''}
                onClick={() => handleSelectModel('')}
                className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition ${
                  trimmedValue === ''
                    ? 'bg-indigo-500/15 text-[var(--text-primary)]'
                    : 'text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]'
                }`}
              >
                <span className="truncate font-medium">{resolvedEmptyLabel}</span>
                {trimmedValue === '' && <Check className="h-3.5 w-3.5 shrink-0 text-indigo-700 dark:text-indigo-400" />}
              </button>
            )}

            {visibleModels.map((m) => {
              const selected = trimmedValue === m.id;
              return (
                <button
                  key={m.id}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  onClick={() => handleSelectModel(m.id)}
                  className={`flex w-full items-start justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left transition ${
                    selected
                      ? 'bg-indigo-500/15 text-[var(--text-primary)]'
                      : 'text-[var(--text-primary)] hover:bg-[var(--bg-elevated)]'
                  }`}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate font-mono text-[11px] font-medium">{m.id}</span>
                      {m.isDefault && (
                        <span className="rounded bg-indigo-500/20 px-1 py-0.5 text-[9px] font-semibold uppercase text-indigo-700 dark:text-indigo-300">
                          Default
                        </span>
                      )}
                    </div>
                    {m.displayName && m.displayName !== m.id && (
                      <div className="truncate text-[10px] text-[var(--text-secondary)]">
                        {m.displayName}
                      </div>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    {m.contextWindowTokens != null && m.contextWindowTokens > 0 && (
                      <span className="rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1 py-0.5 font-mono text-[9px] text-[var(--text-secondary)]">
                        {formatContextTokens(m.contextWindowTokens)}
                      </span>
                    )}
                    {selected && <Check className="h-3.5 w-3.5 text-indigo-700 dark:text-indigo-400" />}
                  </div>
                </button>
              );
            })}

            {trimmedSearch && !hasExactMatch && (
              <button
                type="button"
                onClick={() => handleSelectModel(trimmedSearch)}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-indigo-700 dark:text-indigo-300 hover:bg-indigo-500/15"
              >
                <Pencil className="h-3 w-3 shrink-0" />
                <span className="truncate">
                  Use custom <span className="font-mono font-semibold">{trimmedSearch}</span>
                </span>
              </button>
            )}

            {visibleModels.length === 0 && !trimmedSearch && (
              <div className="px-2.5 py-3 text-center text-[11px] text-[var(--text-muted)]">
                {loading
                  ? 'Discovering models…'
                  : effectiveError
                    ? effectiveError
                    : effectiveDetail || 'No discovered models — enter a custom model below.'}
              </div>
            )}

            {hasTruncated && (
              <div className="px-2.5 py-1 text-center text-[10px] text-[var(--text-muted)]">
                Showing {MAX_VISIBLE_MODELS} of {filteredModels.length} models — refine search to filter
              </div>
            )}
          </div>

          {/* Custom… Footer */}
          <div className="border-t border-[var(--border-subtle)] bg-[var(--bg-elevated)]/50 p-1">
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                setCustomMode(true);
              }}
              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs font-medium text-[var(--text-secondary)] transition hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]"
            >
              <Pencil className="h-3 w-3 shrink-0 text-indigo-700 dark:text-indigo-400" />
              <span>Custom…</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
