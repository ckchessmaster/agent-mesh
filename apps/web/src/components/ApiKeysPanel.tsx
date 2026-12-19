import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Check,
  Copy,
  KeyRound,
  Loader2,
  Plus,
  RefreshCw,
  ShieldAlert,
  Trash2,
  X,
} from 'lucide-react';
import { apiClient } from '../api/client';
import type { ApiKeyDto } from '../api/types';

interface CreatedKeyState {
  name: string;
  key: string;
}

function formatDate(iso: string | null): string {
  if (!iso) return '—';
  try {
    return new Date(iso).toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return iso;
  }
}

function parseScopeList(raw: string): string[] | null {
  const parts = raw
    .split(/[,\s]+/)
    .map((part) => part.trim())
    .filter(Boolean);
  return parts.length > 0 ? parts : null;
}

function keyStatusBadge(key: ApiKeyDto): { label: string; className: string } {
  if (key.revokedAt) {
    return {
      label: 'Revoked',
      className: 'border-rose-600/35 bg-rose-500/10 text-rose-700 dark:text-rose-400',
    };
  }
  if (!key.enabled) {
    return {
      label: 'Disabled',
      className:
        'border-[var(--border-strong)] bg-[var(--bg-elevated)] text-[var(--text-muted)]',
    };
  }
  return {
    label: 'Active',
    className: 'border-emerald-600/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400',
  };
}

/**
 * Management panel for external OpenAI-compatible API keys (`am_...`).
 * Keys authenticate external apps against the `/v1/*` inference surface
 * (chat completions, model list) backed by on-prem Strata providers.
 */
export function ApiKeysPanel() {
  const [apiKeys, setApiKeys] = useState<ApiKeyDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [showCreate, setShowCreate] = useState(false);
  const [createdKey, setCreatedKey] = useState<CreatedKeyState | null>(null);
  const [copied, setCopied] = useState<'key' | 'url' | null>(null);
  const [pendingActionId, setPendingActionId] = useState<string | null>(null);

  // Create form state
  const [newName, setNewName] = useState('');
  const [newProviders, setNewProviders] = useState('');
  const [newModels, setNewModels] = useState('');
  const [creating, setCreating] = useState(false);

  const baseUrl = useMemo(() => {
    if (typeof window === 'undefined') return '/v1';
    return `${window.location.origin}/v1`;
  }, []);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setApiKeys(await apiClient.listApiKeys());
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load API keys');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const copyText = async (which: 'key' | 'url', value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(which);
      setTimeout(() => setCopied(null), 1500);
    } catch {
      // Clipboard unavailable (insecure context); user can copy manually.
    }
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newName.trim()) return;
    setCreating(true);
    setError(null);
    try {
      const res = await apiClient.createApiKey({
        name: newName.trim(),
        allowedProviderIds: parseScopeList(newProviders),
        allowedModels: parseScopeList(newModels),
      });
      setCreatedKey({ name: res.apiKey.name, key: res.key });
      setNewName('');
      setNewProviders('');
      setNewModels('');
      setShowCreate(false);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create API key');
    } finally {
      setCreating(false);
    }
  };

  const runKeyAction = async (id: string, action: () => Promise<unknown>) => {
    setPendingActionId(id);
    setError(null);
    try {
      await action();
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update API key');
    } finally {
      setPendingActionId(null);
    }
  };

  return (
    <section className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 sm:p-5">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <KeyRound className="h-4 w-4 text-indigo-700 dark:text-indigo-400" />
          <h3 className="text-sm font-semibold text-[var(--text-primary)]">
            OpenAI-Compatible API Keys
          </h3>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void refresh()}
            className="inline-flex items-center gap-1 rounded-xl border border-[var(--border-strong)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
          <button
            type="button"
            onClick={() => setShowCreate((v) => !v)}
            className="inline-flex items-center gap-1 rounded-xl bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-500"
          >
            <Plus className="h-3.5 w-3.5" />
            New Key
          </button>
        </div>
      </div>

      <p className="mb-3 text-xs text-[var(--text-muted)]">
        Point any OpenAI-compatible app at{' '}
        <button
          type="button"
          onClick={() => void copyText('url', baseUrl)}
          className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--text-secondary)] hover:border-indigo-500/50"
          title="Copy base URL"
        >
          {baseUrl}
          {copied === 'url' ? (
            <Check className="h-3 w-3 text-emerald-500" />
          ) : (
            <Copy className="h-3 w-3" />
          )}
        </button>{' '}
        with an <code className="font-mono">am_...</code> key below. Only on-prem Strata
        providers are exposed; requests share GPU scheduling with AgentMesh agent turns.
      </p>

      {error && (
        <div className="mb-3 rounded-xl border border-rose-600/35 dark:border-rose-500/35 bg-rose-500/10 p-2.5 text-xs text-rose-700 dark:text-rose-400">
          {error}
        </div>
      )}

      {createdKey && (
        <div className="mb-3 rounded-xl border border-emerald-600/35 bg-emerald-500/10 p-3">
          <div className="mb-1 flex items-center justify-between gap-2">
            <span className="text-xs font-semibold text-emerald-700 dark:text-emerald-400">
              Key created for “{createdKey.name}” — copy it now
            </span>
            <button
              type="button"
              onClick={() => setCreatedKey(null)}
              className="rounded-lg p-1 text-emerald-700 hover:bg-emerald-500/15 dark:text-emerald-400"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
          <div className="flex items-center gap-2">
            <code className="flex-1 truncate rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-1.5 font-mono text-[11px] text-[var(--text-primary)]">
              {createdKey.key}
            </code>
            <button
              type="button"
              onClick={() => void copyText('key', createdKey.key)}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-strong)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]"
            >
              {copied === 'key' ? (
                <Check className="h-3.5 w-3.5 text-emerald-500" />
              ) : (
                <Copy className="h-3.5 w-3.5" />
              )}
              Copy
            </button>
          </div>
          <p className="mt-1.5 flex items-center gap-1 text-[11px] text-emerald-700/80 dark:text-emerald-400/80">
            <ShieldAlert className="h-3 w-3" />
            This key is shown only once. It is stored hashed and cannot be retrieved later.
          </p>
        </div>
      )}

      {showCreate && (
        <form
          onSubmit={(e) => void handleCreate(e)}
          className="mb-3 space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 p-3 text-xs"
        >
          <label className="block">
            <span className="mb-1 block font-medium text-[var(--text-secondary)]">
              Key name *
            </span>
            <input
              type="text"
              required
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="e.g. Home Lab Script"
              className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-base text-[var(--text-primary)] sm:text-xs"
            />
          </label>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block">
              <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                Allowed provider IDs (optional)
              </span>
              <input
                type="text"
                value={newProviders}
                onChange={(e) => setNewProviders(e.target.value)}
                placeholder="Blank = all Strata providers"
                className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 font-mono text-base text-[var(--text-primary)] sm:text-xs"
              />
            </label>
            <label className="block">
              <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                Allowed models (optional)
              </span>
              <input
                type="text"
                value={newModels}
                onChange={(e) => setNewModels(e.target.value)}
                placeholder="Blank = all models, e.g. qwen4-35b"
                className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 font-mono text-base text-[var(--text-primary)] sm:text-xs"
              />
            </label>
          </div>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setShowCreate(false)}
              className="rounded-xl border border-[var(--border-strong)] px-3.5 py-2 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={creating || !newName.trim()}
              className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
            >
              {creating && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              Create Key
            </button>
          </div>
        </form>
      )}

      {loading && apiKeys.length === 0 ? (
        <div className="flex items-center gap-2 p-4 text-xs text-[var(--text-muted)]">
          <Loader2 className="h-4 w-4 animate-spin" />
          Loading API keys…
        </div>
      ) : apiKeys.length === 0 ? (
        <div className="rounded-xl border border-dashed border-[var(--border-strong)] p-4 text-center text-xs text-[var(--text-muted)]">
          No API keys yet. Create one to expose on-prem Strata models to external apps.
        </div>
      ) : (
        <ul className="space-y-2">
          {apiKeys.map((key) => {
            const badge = keyStatusBadge(key);
            const busy = pendingActionId === key.id;
            return (
              <li
                key={key.id}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 p-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
                        {key.name}
                      </span>
                      <span
                        className={`rounded-full border px-1.5 py-0.5 text-[10px] font-medium ${badge.className}`}
                      >
                        {badge.label}
                      </span>
                    </div>
                    <div className="mt-0.5 font-mono text-[11px] text-[var(--text-muted)]">
                      {key.keyPrefix}
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    {!key.revokedAt && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() =>
                          void runKeyAction(key.id, () =>
                            apiClient.updateApiKey(key.id, { enabled: !key.enabled }),
                          )
                        }
                        className="rounded-lg border border-[var(--border-strong)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] disabled:opacity-50"
                      >
                        {key.enabled ? 'Disable' : 'Enable'}
                      </button>
                    )}
                    {!key.revokedAt && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => {
                          if (window.confirm(`Revoke API key "${key.name}"? Apps using it will stop working immediately.`)) {
                            void runKeyAction(key.id, () =>
                              apiClient.updateApiKey(key.id, { revoked: true }),
                            );
                          }
                        }}
                        className="rounded-lg border border-amber-600/40 px-2.5 py-1.5 text-[11px] font-medium text-amber-700 hover:bg-amber-500/10 dark:text-amber-400 disabled:opacity-50"
                      >
                        Revoke
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        if (window.confirm(`Permanently delete API key "${key.name}"?`)) {
                          void runKeyAction(key.id, () => apiClient.deleteApiKey(key.id));
                        }
                      }}
                      className="rounded-lg border border-rose-600/40 p-1.5 text-rose-700 hover:bg-rose-500/10 dark:text-rose-400 disabled:opacity-50"
                      title="Delete key"
                    >
                      {busy ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Trash2 className="h-3.5 w-3.5" />
                      )}
                    </button>
                  </div>
                </div>
                <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-[var(--text-muted)]">
                  <span>
                    Providers:{' '}
                    {key.allowedProviderIds && key.allowedProviderIds.length > 0
                      ? key.allowedProviderIds.join(', ')
                      : 'All'}
                  </span>
                  <span>
                    Models:{' '}
                    {key.allowedModels && key.allowedModels.length > 0
                      ? key.allowedModels.join(', ')
                      : 'All'}
                  </span>
                  <span>Last used: {formatDate(key.lastUsedAt)}</span>
                  <span>Created: {formatDate(key.createdAt)}</span>
                  {key.revokedAt && <span>Revoked: {formatDate(key.revokedAt)}</span>}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}