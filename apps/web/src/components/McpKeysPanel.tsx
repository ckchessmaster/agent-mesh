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
import {
  MCP_KEY_PRESET_SCOPES,
  MCP_KEY_SCOPES,
  mcpKeyScopesToPreset,
  type McpKeyPermissionPreset,
  type McpKeyScope,
} from '@agentmesh/shared';
import { apiClient } from '../api/client';
import type { McpKeyDto, ProjectDto } from '../api/types';

const SCOPE_LABELS: Record<McpKeyScope, string> = {
  'memories:read': 'Read memories',
  'memories:write': 'Create / update memories',
  'memories:delete': 'Delete memories',
  'skills:read': 'Read skills',
  'skills:write': 'Manage skills',
  'projects:read': 'Read projects & repos',
  'sessions:read': 'Read sessions',
  'sessions:write': 'Create & drive sessions',
  'mcp_servers:read': 'Read MCP server registry',
  'mcp_servers:write': 'Manage MCP server registry',
};

const PRESET_LABELS: Record<McpKeyPermissionPreset, string> = {
  read_only: 'Read-only',
  agent: 'Standard Agent',
  full: 'Full Control',
  custom: 'Custom',
};

const EXPIRATION_OPTIONS: Array<{ label: string; days: number | null }> = [
  { label: 'Never expires', days: null },
  { label: '24 hours', days: 1 },
  { label: '7 days', days: 7 },
  { label: '30 days', days: 30 },
  { label: '90 days', days: 90 },
];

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

function keyStatusBadge(key: McpKeyDto): { label: string; className: string } {
  if (key.revokedAt) {
    return {
      label: 'Revoked',
      className: 'border-rose-600/35 bg-rose-500/10 text-rose-700 dark:text-rose-400',
    };
  }
  if (key.expiresAt && new Date(key.expiresAt).getTime() <= Date.now()) {
    return {
      label: 'Expired',
      className: 'border-amber-600/35 bg-amber-500/10 text-amber-700 dark:text-amber-400',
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

export interface McpKeysPanelProps {
  projects?: ProjectDto[];
}

/**
 * Management panel for inbound MCP keys (`amm_...`). Keys authenticate
 * external agents against the stateless Streamable HTTP MCP endpoint
 * (`POST /mcp`) with granular capability scopes and an optional project
 * allowlist. The raw key is shown exactly once at creation.
 */
export function McpKeysPanel({ projects = [] }: McpKeysPanelProps) {
  const [mcpKeys, setMcpKeys] = useState<McpKeyDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [showCreate, setShowCreate] = useState(false);
  const [createdKey, setCreatedKey] = useState<CreatedKeyState | null>(null);
  const [copied, setCopied] = useState<'key' | 'config' | 'url' | null>(null);
  const [pendingActionId, setPendingActionId] = useState<string | null>(null);

  // Create form state
  const [newName, setNewName] = useState('');
  const [preset, setPreset] = useState<McpKeyPermissionPreset>('read_only');
  const [selectedScopes, setSelectedScopes] = useState<Set<McpKeyScope>>(
    new Set(MCP_KEY_PRESET_SCOPES.read_only),
  );
  const [selectedProjectIds, setSelectedProjectIds] = useState<Set<string>>(new Set());
  const [expirationDays, setExpirationDays] = useState<number | null>(null);
  const [creating, setCreating] = useState(false);

  const mcpUrl = useMemo(() => {
    if (typeof window === 'undefined') return '/mcp';
    return `${window.location.origin}/mcp`;
  }, []);

  const clientConfig = useMemo(() => {
    const key = createdKey?.key ?? '<your-amm-key>';
    return JSON.stringify(
      {
        mcpServers: {
          agentmesh: {
            url: mcpUrl,
            headers: { Authorization: `Bearer ${key}` },
          },
        },
      },
      null,
      2,
    );
  }, [createdKey, mcpUrl]);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setMcpKeys(await apiClient.listMcpKeys());
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load MCP keys');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const copyText = async (which: 'key' | 'config' | 'url', value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(which);
      setTimeout(() => setCopied(null), 1500);
    } catch {
      // Clipboard unavailable (insecure context); user can copy manually.
    }
  };

  const applyPreset = (next: McpKeyPermissionPreset) => {
    setPreset(next);
    if (next !== 'custom') {
      setSelectedScopes(new Set(MCP_KEY_PRESET_SCOPES[next]));
    }
  };

  const toggleScope = (scope: McpKeyScope) => {
    setSelectedScopes((prev) => {
      const next = new Set(prev);
      if (next.has(scope)) {
        next.delete(scope);
      } else {
        next.add(scope);
      }
      // Any manual edit beyond the named preset set flips the form to custom.
      const presetScopes = preset !== 'custom' ? MCP_KEY_PRESET_SCOPES[preset] : null;
      if (
        presetScopes &&
        !(presetScopes.length === next.size && presetScopes.every((s) => next.has(s)))
      ) {
        setPreset('custom');
      }
      return next;
    });
  };

  const toggleProject = (projectId: string) => {
    setSelectedProjectIds((prev) => {
      const next = new Set(prev);
      if (next.has(projectId)) {
        next.delete(projectId);
      } else {
        next.add(projectId);
      }
      return next;
    });
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newName.trim() || selectedScopes.size === 0) return;
    setCreating(true);
    setError(null);
    try {
      const expiresAt =
        expirationDays === null
          ? null
          : new Date(Date.now() + expirationDays * 24 * 60 * 60 * 1000).toISOString();
      const res = await apiClient.createMcpKey({
        name: newName.trim(),
        scopes: [...selectedScopes],
        allowedProjectIds: selectedProjectIds.size > 0 ? [...selectedProjectIds] : null,
        expiresAt,
      });
      setCreatedKey({ name: res.mcpKey.name, key: res.key });
      setNewName('');
      applyPreset('read_only');
      setSelectedProjectIds(new Set());
      setExpirationDays(null);
      setShowCreate(false);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create MCP key');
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
      setError(err instanceof Error ? err.message : 'Failed to update MCP key');
    } finally {
      setPendingActionId(null);
    }
  };

  const projectNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const project of projects) {
      map.set(project.id, project.name);
    }
    return map;
  }, [projects]);

  return (
    <section className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 sm:p-5">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <KeyRound className="h-4 w-4 text-indigo-700 dark:text-indigo-400" />
          <h3 className="text-sm font-semibold text-[var(--text-primary)]">MCP Keys</h3>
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
        Point any MCP client at{' '}
        <button
          type="button"
          onClick={() => void copyText('url', mcpUrl)}
          className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--text-secondary)] hover:border-indigo-500/50"
          title="Copy MCP endpoint URL"
        >
          {mcpUrl}
          {copied === 'url' ? (
            <Check className="h-3 w-3 text-emerald-500" />
          ) : (
            <Copy className="h-3 w-3" />
          )}
        </button>{' '}
        with an <code className="font-mono">amm_...</code> key below. Each key is
        scoped to granular capabilities and (optionally) a project allowlist.
      </p>

      {error && (
        <div className="mb-3 rounded-xl border border-rose-600/35 dark:border-rose-500/35 bg-rose-500/10 p-2.5 text-xs text-rose-700 dark:text-rose-400">
          {error}
        </div>
      )}

      {createdKey && (
        <div className="mb-3 space-y-2 rounded-xl border border-emerald-600/35 bg-emerald-500/10 p-3">
          <div className="flex items-center justify-between gap-2">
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
          <div className="flex items-start gap-2">
            <pre className="flex-1 overflow-x-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-1.5 font-mono text-[11px] text-[var(--text-secondary)]">
              {clientConfig}
            </pre>
            <button
              type="button"
              onClick={() => void copyText('config', clientConfig)}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-strong)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]"
            >
              {copied === 'config' ? (
                <Check className="h-3.5 w-3.5 text-emerald-500" />
              ) : (
                <Copy className="h-3.5 w-3.5" />
              )}
              Copy config
            </button>
          </div>
          <p className="flex items-center gap-1 text-[11px] text-emerald-700/80 dark:text-emerald-400/80">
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
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block">
              <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                Key name *
              </span>
              <input
                type="text"
                required
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder="e.g. Homelab Agent"
                className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-base text-[var(--text-primary)] sm:text-xs"
              />
            </label>
            <label className="block">
              <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                Expiration
              </span>
              <select
                value={expirationDays === null ? 'never' : String(expirationDays)}
                onChange={(e) =>
                  setExpirationDays(
                    e.target.value === 'never' ? null : Number(e.target.value),
                  )
                }
                className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-base text-[var(--text-primary)] sm:text-xs"
              >
                {EXPIRATION_OPTIONS.map((opt) => (
                  <option key={opt.label} value={opt.days === null ? 'never' : String(opt.days)}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <div>
            <span className="mb-1 block font-medium text-[var(--text-secondary)]">
              Permission level
            </span>
            <div className="flex flex-wrap gap-1.5">
              {(Object.keys(PRESET_LABELS) as McpKeyPermissionPreset[]).map((option) => (
                <button
                  key={option}
                  type="button"
                  onClick={() => applyPreset(option)}
                  className={`rounded-lg border px-2.5 py-1.5 text-[11px] font-medium ${
                    preset === option
                      ? 'border-indigo-500 bg-indigo-500/10 text-indigo-700 dark:text-indigo-400'
                      : 'border-[var(--border-strong)] text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]'
                  }`}
                >
                  {PRESET_LABELS[option]}
                </button>
              ))}
            </div>
          </div>

          <div>
            <span className="mb-1 block font-medium text-[var(--text-secondary)]">
              Capabilities ({selectedScopes.size} selected)
            </span>
            <div className="grid gap-1 sm:grid-cols-2">
              {MCP_KEY_SCOPES.map((scope) => (
                <label
                  key={scope}
                  className="flex items-center gap-2 rounded-lg px-1.5 py-1 hover:bg-[var(--bg-elevated)]"
                >
                  <input
                    type="checkbox"
                    checked={selectedScopes.has(scope)}
                    onChange={() => toggleScope(scope)}
                    className="h-3.5 w-3.5 rounded border-[var(--border-strong)]"
                  />
                  <span className="text-[var(--text-primary)]">{SCOPE_LABELS[scope]}</span>
                  <code className="ml-auto font-mono text-[10px] text-[var(--text-muted)]">
                    {scope}
                  </code>
                </label>
              ))}
            </div>
            {selectedScopes.size === 0 && (
              <p className="mt-1 text-[11px] text-rose-600 dark:text-rose-400">
                Select at least one capability.
              </p>
            )}
          </div>

          {projects.length > 0 && (
            <div>
              <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                Project access{' '}
                <span className="font-normal text-[var(--text-muted)]">
                  (none selected = all projects + global resources)
                </span>
              </span>
              <div className="grid gap-1 sm:grid-cols-2">
                {projects.map((project) => (
                  <label
                    key={project.id}
                    className="flex items-center gap-2 rounded-lg px-1.5 py-1 hover:bg-[var(--bg-elevated)]"
                  >
                    <input
                      type="checkbox"
                      checked={selectedProjectIds.has(project.id)}
                      onChange={() => toggleProject(project.id)}
                      className="h-3.5 w-3.5 rounded border-[var(--border-strong)]"
                    />
                    <span className="text-[var(--text-primary)]">{project.name}</span>
                  </label>
                ))}
              </div>
            </div>
          )}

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
              disabled={creating || !newName.trim() || selectedScopes.size === 0}
              className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
            >
              {creating && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              Create Key
            </button>
          </div>
        </form>
      )}

      {loading && mcpKeys.length === 0 ? (
        <div className="flex items-center gap-2 p-4 text-xs text-[var(--text-muted)]">
          <Loader2 className="h-4 w-4 animate-spin" />
          Loading MCP keys…
        </div>
      ) : mcpKeys.length === 0 ? (
        <div className="rounded-xl border border-dashed border-[var(--border-strong)] p-4 text-center text-xs text-[var(--text-muted)]">
          No MCP keys yet. Create one to expose AgentMesh memories, skills, projects,
          and sessions to external MCP clients.
        </div>
      ) : (
        <ul className="space-y-2">
          {mcpKeys.map((key) => {
            const badge = keyStatusBadge(key);
            const busy = pendingActionId === key.id;
            const presetLabel = PRESET_LABELS[mcpKeyScopesToPreset(key.scopes)];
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
                      <span className="rounded-full border border-indigo-500/35 bg-indigo-500/10 px-1.5 py-0.5 text-[10px] font-medium text-indigo-700 dark:text-indigo-400">
                        {presetLabel} · {key.scopes.length} scopes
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
                            apiClient.updateMcpKey(key.id, { enabled: !key.enabled }),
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
                          if (
                            window.confirm(
                              `Revoke MCP key "${key.name}"? Agents using it will stop working immediately.`,
                            )
                          ) {
                            void runKeyAction(key.id, () =>
                              apiClient.updateMcpKey(key.id, { revoked: true }),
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
                        if (window.confirm(`Permanently delete MCP key "${key.name}"?`)) {
                          void runKeyAction(key.id, () => apiClient.deleteMcpKey(key.id));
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
                    Projects:{' '}
                    {key.allowedProjectIds && key.allowedProjectIds.length > 0
                      ? key.allowedProjectIds
                          .map((id) => projectNameById.get(id) ?? id)
                          .join(', ')
                      : 'All'}
                  </span>
                  <span>Expires: {key.expiresAt ? formatDate(key.expiresAt) : 'Never'}</span>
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