import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Check,
  Copy,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import {
  MCP_KEY_PRESET_SCOPES,
  mcpKeyScopesToPreset,
  type DelegatedToolAllowlist,
  type McpKeyPermissionPreset,
  type McpKeyScope,
  type McpServerDto,
  type UpdateMcpOAuthClientInput,
} from '@agentmesh/shared';
import { apiClient } from '../api/client';
import type {
  AuthentikGroup,
  McpOAuthClientDto,
  McpOAuthClientsStatus,
  ProjectDto,
} from '../api/types';
import { McpScopeFields, PRESET_LABELS, applyScopePreset } from './McpScopeFields';
import {
  DelegatedMcpAccessFields,
  normalizeDelegatedToolAllowlistForSubmit,
} from './DelegatedMcpAccessFields';

export function mergeAuthentikGroupNames(
  fetchedGroups: readonly AuthentikGroup[],
  existingGroupNames: readonly string[] | null | undefined,
): string[] {
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const g of fetchedGroups) {
    if (!seen.has(g.name)) {
      seen.add(g.name);
      merged.push(g.name);
    }
  }
  for (const name of existingGroupNames ?? []) {
    if (!seen.has(name)) {
      seen.add(name);
      merged.push(name);
    }
  }
  return merged;
}

export function buildMcpOAuthClientUpdatePayload(params: {
  name: string;
  redirectUrisText: string;
  scopes: Iterable<McpKeyScope>;
  projectIds: Iterable<string>;
  delegatedServerIds?: Iterable<string>;
  delegatedToolAllowlist?: DelegatedToolAllowlist | null;
  groups: Iterable<string>;
}): UpdateMcpOAuthClientInput {
  const redirectUris = params.redirectUrisText
    .split(/\r?\n|,/)
    .map((u) => u.trim())
    .filter(Boolean);
  const projectList = [...params.projectIds];
  const groupList = [...params.groups];
  return {
    name: params.name.trim(),
    redirectUris,
    scopes: [...params.scopes],
    allowedProjectIds: projectList.length > 0 ? projectList : null,
    ...(params.delegatedServerIds !== undefined
      ? { allowedDelegatedServerIds: [...params.delegatedServerIds] }
      : {}),
    ...(params.delegatedToolAllowlist !== undefined
      ? { delegatedToolAllowlist: params.delegatedToolAllowlist }
      : {}),
    allowedGroups: groupList.length > 0 ? groupList : null,
  };
}

interface CreatedClientState {
  name: string;
  clientId: string;
  clientSecret: string;
  issuer: string;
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

function statusBadge(client: McpOAuthClientDto): { label: string; className: string } {
  if (client.revokedAt) {
    return {
      label: 'Revoked',
      className: 'border-rose-600/35 bg-rose-500/10 text-rose-700 dark:text-rose-400',
    };
  }
  if (client.expiresAt && new Date(client.expiresAt).getTime() <= Date.now()) {
    return {
      label: 'Expired',
      className: 'border-amber-600/35 bg-amber-500/10 text-amber-700 dark:text-amber-400',
    };
  }
  if (!client.enabled) {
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

export interface McpOAuthClientsPanelProps {
  projects?: ProjectDto[];
}

export function McpOAuthClientsPanel({ projects = [] }: McpOAuthClientsPanelProps) {
  const [status, setStatus] = useState<McpOAuthClientsStatus | null>(null);
  const [clients, setClients] = useState<McpOAuthClientDto[]>([]);
  const [mcpServers, setMcpServers] = useState<McpServerDto[]>([]);
  const [groups, setGroups] = useState<AuthentikGroup[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [showCreate, setShowCreate] = useState(false);
  const [createdClient, setCreatedClient] = useState<CreatedClientState | null>(null);
  const [copied, setCopied] = useState<'id' | 'secret' | 'url' | null>(null);
  const [copiedClientAction, setCopiedClientAction] = useState<{
    id: string;
    kind: 'id' | 'secret';
  } | null>(null);
  const [pendingActionId, setPendingActionId] = useState<string | null>(null);

  // Create form state
  const [newName, setNewName] = useState('');
  const [redirectUrisText, setRedirectUrisText] = useState('');
  const [preset, setPreset] = useState<McpKeyPermissionPreset>('read_only');
  const [selectedScopes, setSelectedScopes] = useState<Set<McpKeyScope>>(
    new Set(MCP_KEY_PRESET_SCOPES.read_only),
  );
  const [selectedProjectIds, setSelectedProjectIds] = useState<Set<string>>(new Set());
  const [selectedDelegatedServerIds, setSelectedDelegatedServerIds] = useState<Set<string>>(
    new Set(),
  );
  const [selectedDelegatedToolAllowlist, setSelectedDelegatedToolAllowlist] =
    useState<DelegatedToolAllowlist>({});
  const [selectedGroups, setSelectedGroups] = useState<Set<string>>(new Set());
  const [creating, setCreating] = useState(false);

  // Edit form state
  const [editingClientId, setEditingClientId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [editRedirectUrisText, setEditRedirectUrisText] = useState('');
  const [editPreset, setEditPreset] = useState<McpKeyPermissionPreset>('read_only');
  const [editScopes, setEditScopes] = useState<Set<McpKeyScope>>(new Set());
  const [editProjectIds, setEditProjectIds] = useState<Set<string>>(new Set());
  const [editDelegatedServerIds, setEditDelegatedServerIds] = useState<Set<string>>(new Set());
  const [editDelegatedToolAllowlist, setEditDelegatedToolAllowlist] =
    useState<DelegatedToolAllowlist>({});
  const [editGroups, setEditGroups] = useState<Set<string>>(new Set());
  const [editSaving, setEditSaving] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);

  const mcpUrl = useMemo(() => {
    if (typeof window === 'undefined') return '/mcp';
    return `${window.location.origin}/mcp`;
  }, []);

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [nextStatus, nextClients, nextServers] = await Promise.all([
        apiClient.getMcpOAuthStatus(),
        apiClient.listMcpOAuthClients(),
        // `all: true` so project-scoped delegated servers are visible, grantable,
        // and revocable here — not just global ones.
        apiClient.listMcpServers(undefined, { all: true }).catch(() => [] as McpServerDto[]),
      ]);
      setStatus(nextStatus);
      setClients(nextClients);
      setMcpServers(nextServers);
      if (nextStatus.authentikConfigured) {
        apiClient
          .listAuthentikGroups()
          .then(setGroups)
          .catch(() => setGroups([]));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load OAuth clients.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const handleCopy = async (kind: 'id' | 'secret' | 'url', value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(kind);
      setTimeout(() => setCopied((prev) => (prev === kind ? null : prev)), 1800);
    } catch {
      // ignore clipboard errors in restricted browsers
    }
  };

  const applyPreset = (nextPreset: Exclude<McpKeyPermissionPreset, 'custom'>) => {
    setPreset(nextPreset);
    setSelectedScopes(applyScopePreset(nextPreset));
  };

  const toggleScope = (scope: McpKeyScope) => {
    setSelectedScopes((prev) => {
      const next = new Set(prev);
      if (next.has(scope)) next.delete(scope);
      else next.add(scope);
      setPreset(mcpKeyScopesToPreset([...next]));
      return next;
    });
  };

  const toggleProject = (projectId: string) => {
    setSelectedProjectIds((prev) => {
      const next = new Set(prev);
      if (next.has(projectId)) next.delete(projectId);
      else next.add(projectId);
      return next;
    });
  };

  const openEdit = (client: McpOAuthClientDto) => {
    if (editingClientId === client.id) {
      setEditingClientId(null);
      setEditError(null);
      return;
    }
    setEditingClientId(client.id);
    setEditName(client.name);
    setEditRedirectUrisText(client.redirectUris.join('\n'));
    setEditScopes(new Set(client.scopes));
    setEditPreset(mcpKeyScopesToPreset(client.scopes));
    setEditProjectIds(new Set(client.allowedProjectIds ?? []));
    setEditDelegatedServerIds(new Set(client.allowedDelegatedServerIds ?? []));
    setEditDelegatedToolAllowlist(
      client.delegatedToolAllowlist
        ? Object.fromEntries(
            Object.entries(client.delegatedToolAllowlist).map(([id, tools]) => [id, [...tools]]),
          )
        : {},
    );
    setEditGroups(new Set(client.allowedGroups ?? []));
    setEditError(null);
  };

  const cancelEdit = () => {
    setEditingClientId(null);
    setEditError(null);
  };

  const applyEditPreset = (nextPreset: Exclude<McpKeyPermissionPreset, 'custom'>) => {
    setEditPreset(nextPreset);
    setEditScopes(applyScopePreset(nextPreset));
  };

  const toggleEditScope = (scope: McpKeyScope) => {
    setEditScopes((prev) => {
      const next = new Set(prev);
      if (next.has(scope)) next.delete(scope);
      else next.add(scope);
      setEditPreset(mcpKeyScopesToPreset([...next]));
      return next;
    });
  };

  const toggleEditProject = (projectId: string) => {
    setEditProjectIds((prev) => {
      const next = new Set(prev);
      if (next.has(projectId)) next.delete(projectId);
      else next.add(projectId);
      return next;
    });
  };

  const handleSaveEdit = async (e: React.FormEvent, client: McpOAuthClientDto) => {
    e.preventDefault();
    const payload = buildMcpOAuthClientUpdatePayload({
      name: editName,
      redirectUrisText: editRedirectUrisText,
      scopes: editScopes,
      projectIds: editProjectIds,
      delegatedServerIds: editDelegatedServerIds,
      delegatedToolAllowlist: normalizeDelegatedToolAllowlistForSubmit(
        editDelegatedServerIds,
        editDelegatedToolAllowlist,
      ),
      groups: editGroups,
    });
    if (!payload.name || !payload.redirectUris?.length || !payload.scopes?.length) {
      setEditError('Name, at least one redirect URI, and at least one scope are required.');
      return;
    }
    setEditSaving(true);
    setEditError(null);
    try {
      const updated = await apiClient.updateMcpOAuthClient(client.id, payload);
      setClients((prev) =>
        prev
          .map((c) => (c.id === updated.id ? updated : c))
          .sort((a, b) => a.name.localeCompare(b.name)),
      );
      setEditingClientId(null);
    } catch (err) {
      setEditError(err instanceof Error ? err.message : 'Failed to update OAuth client.');
    } finally {
      setEditSaving(false);
    }
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    const redirectUris = redirectUrisText
      .split(/\r?\n|,/)
      .map((u) => u.trim())
      .filter(Boolean);
    if (!newName.trim() || redirectUris.length === 0 || selectedScopes.size === 0) {
      setError('Name, at least one redirect URI, and at least one scope are required.');
      return;
    }
    setCreating(true);
    setError(null);
    try {
      const res = await apiClient.createMcpOAuthClient({
        name: newName.trim(),
        redirectUris,
        scopes: [...selectedScopes],
        allowedProjectIds: selectedProjectIds.size > 0 ? [...selectedProjectIds] : null,
        allowedDelegatedServerIds: [...selectedDelegatedServerIds],
        delegatedToolAllowlist: normalizeDelegatedToolAllowlistForSubmit(
          selectedDelegatedServerIds,
          selectedDelegatedToolAllowlist,
        ),
        allowedGroups: selectedGroups.size > 0 ? [...selectedGroups] : null,
      });
      setCreatedClient({
        name: res.client.name,
        clientId: res.client.clientId,
        clientSecret: res.clientSecret,
        issuer: res.client.issuer,
      });
      setClients((prev) => [...prev, res.client].sort((a, b) => a.name.localeCompare(b.name)));
      setShowCreate(false);
      setNewName('');
      setRedirectUrisText('');
      setSelectedProjectIds(new Set());
      setSelectedDelegatedServerIds(new Set());
      setSelectedDelegatedToolAllowlist({});
      setSelectedGroups(new Set());
      applyPreset('read_only');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create OAuth client.');
    } finally {
      setCreating(false);
    }
  };

  const handleToggleEnabled = async (client: McpOAuthClientDto) => {
    setPendingActionId(client.id);
    setError(null);
    try {
      const updated = await apiClient.updateMcpOAuthClient(client.id, {
        enabled: !client.enabled,
      });
      setClients((prev) => prev.map((c) => (c.id === updated.id ? updated : c)));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update client.');
    } finally {
      setPendingActionId(null);
    }
  };

  const handleRevoke = async (client: McpOAuthClientDto) => {
    setPendingActionId(client.id);
    setError(null);
    try {
      const updated = await apiClient.updateMcpOAuthClient(client.id, { revoked: true });
      setClients((prev) => prev.map((c) => (c.id === updated.id ? updated : c)));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to revoke client.');
    } finally {
      setPendingActionId(null);
    }
  };

  const handleCopyClientId = async (client: McpOAuthClientDto) => {
    try {
      await navigator.clipboard.writeText(client.clientId);
      setCopiedClientAction({ id: client.id, kind: 'id' });
      setTimeout(
        () => setCopiedClientAction((prev) => (prev?.id === client.id && prev.kind === 'id' ? null : prev)),
        1800,
      );
    } catch {
      // ignore clipboard errors in restricted browsers
    }
  };

  const handleCopySecret = async (client: McpOAuthClientDto) => {
    setPendingActionId(client.id);
    setError(null);
    try {
      const res = await apiClient.getMcpOAuthClientSecret(client.id);
      try {
        await navigator.clipboard.writeText(res.clientSecret);
        setCopiedClientAction({ id: client.id, kind: 'secret' });
        setTimeout(
          () =>
            setCopiedClientAction((prev) =>
              prev?.id === client.id && prev.kind === 'secret' ? null : prev,
            ),
          1800,
        );
      } catch {
        // Fallback: reveal the secret so the user can copy it manually.
        setCreatedClient({
          name: client.name,
          clientId: res.clientId,
          clientSecret: res.clientSecret,
          issuer: client.issuer,
        });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to retrieve client secret.');
    } finally {
      setPendingActionId(null);
    }
  };

  const handleRegenerateSecret = async (client: McpOAuthClientDto) => {
    if (
      !window.confirm(
        `Regenerate the Client Secret for "${client.name}"? Existing connected apps will need the new secret to re-authenticate.`,
      )
    ) {
      return;
    }
    setPendingActionId(client.id);
    setError(null);
    try {
      const res = await apiClient.regenerateMcpOAuthClientSecret(client.id);
      setCreatedClient({
        name: client.name,
        clientId: res.clientId,
        clientSecret: res.clientSecret,
        issuer: client.issuer,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to regenerate client secret.');
    } finally {
      setPendingActionId(null);
    }
  };

  const handleDelete = async (client: McpOAuthClientDto) => {
    setPendingActionId(client.id);
    setError(null);
    try {
      await apiClient.deleteMcpOAuthClient(client.id);
      setClients((prev) => prev.filter((c) => c.id !== client.id));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete client.');
    } finally {
      setPendingActionId(null);
    }
  };

  return (
    <div className="mx-auto max-w-5xl space-y-5 p-4 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="flex items-center gap-2 text-lg font-semibold text-[var(--text-primary)]">
            <ShieldCheck className="h-5 w-5 text-[var(--accent)]" />
            OAuth Clients (Authentik)
          </h2>
          <p className="mt-1 text-sm text-[var(--text-muted)]">
            Stand up dedicated Authentik OAuth2/OpenID providers for external MCP connectors
            (Gemini, Claude, ChatGPT) with per-client scopes and group bindings.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void loadData()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-sm text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]"
          >
            <RefreshCw className="h-4 w-4" />
            Refresh
          </button>
          <button
            type="button"
            disabled={!status?.authentikConfigured}
            onClick={() => setShowCreate((v) => !v)}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 py-1.5 text-sm font-medium text-white disabled:opacity-50"
          >
            <Plus className="h-4 w-4" />
            New OAuth Client
          </button>
        </div>
      </div>

      {status && !status.authentikConfigured && (
        <div className="flex items-start gap-2.5 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-sm text-amber-800 dark:text-amber-200">
          <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
          <div>
            Authentik Admin API is not configured. Set <code>AUTHENTIK_BASE_URL</code> and{' '}
            <code>AUTHENTIK_API_TOKEN</code> on the server to provision new OAuth clients on the
            fly.
          </div>
        </div>
      )}

      {error && (
        <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 p-3 text-sm text-rose-700 dark:text-rose-300">
          {error}
        </div>
      )}

      {createdClient && (
        <div className="space-y-3 rounded-xl border border-emerald-500/40 bg-emerald-500/10 p-4 text-sm">
          <div className="flex items-center justify-between">
            <div className="font-semibold text-emerald-800 dark:text-emerald-200">
              OAuth Client Created: {createdClient.name}
            </div>
            <button
              type="button"
              onClick={() => setCreatedClient(null)}
              className="text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              aria-label="Dismiss"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
          <p className="text-xs text-emerald-800/90 dark:text-emerald-200/90">
            AgentMesh does not store the Client Secret locally. You can copy it again from Authentik
            or regenerate it anytime from the client card below.
          </p>
          <div className="grid gap-2">
            {[
              { label: 'MCP Server URL', kind: 'url' as const, value: mcpUrl },
              { label: 'Client ID', kind: 'id' as const, value: createdClient.clientId },
              { label: 'Client Secret', kind: 'secret' as const, value: createdClient.clientSecret },
            ].map((item) => (
              <div
                key={item.kind}
                className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2"
              >
                <div className="min-w-0">
                  <div className="text-[11px] font-medium uppercase tracking-wide text-[var(--text-muted)]">
                    {item.label}
                  </div>
                  <code className="block truncate text-xs text-[var(--text-primary)]">
                    {item.value}
                  </code>
                </div>
                <button
                  type="button"
                  onClick={() => void handleCopy(item.kind, item.value)}
                  className="inline-flex shrink-0 items-center gap-1 rounded border border-[var(--border-subtle)] px-2 py-1 text-xs hover:bg-[var(--bg-elevated)]"
                >
                  {copied === item.kind ? (
                    <>
                      <Check className="h-3.5 w-3.5 text-emerald-600" /> Copied
                    </>
                  ) : (
                    <>
                      <Copy className="h-3.5 w-3.5" /> Copy
                    </>
                  )}
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {showCreate && (
        <form
          onSubmit={(e) => void handleCreate(e)}
          className="space-y-4 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4"
        >
          <label className="block space-y-1 text-sm">
            <span className="font-medium text-[var(--text-primary)]">Client Name</span>
            <input
              required
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="Gemini Web"
              className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 text-sm"
            />
          </label>

          <label className="block space-y-1 text-sm">
            <span className="font-medium text-[var(--text-primary)]">
              Redirect URIs (one per line)
            </span>
            <textarea
              required
              rows={2}
              value={redirectUrisText}
              onChange={(e) => setRedirectUrisText(e.target.value)}
              placeholder="https://oauth.example.com/callback"
              className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 font-mono text-xs"
            />
          </label>

          <McpScopeFields
            preset={preset}
            selectedScopes={selectedScopes}
            selectedProjectIds={selectedProjectIds}
            projects={projects}
            onApplyPreset={applyPreset}
            onToggleScope={toggleScope}
            onToggleProject={toggleProject}
            idPrefix="mcp-oauth-create"
          />

          <DelegatedMcpAccessFields
            servers={mcpServers}
            selectedServerIds={selectedDelegatedServerIds}
            toolAllowlist={selectedDelegatedToolAllowlist}
            onToggleServer={(serverId) =>
              setSelectedDelegatedServerIds((prev) => {
                const next = new Set(prev);
                if (next.has(serverId)) next.delete(serverId);
                else next.add(serverId);
                return next;
              })
            }
            onToggleRestrictTools={(serverId, restrict) =>
              setSelectedDelegatedToolAllowlist((prev) => {
                const next = { ...prev };
                if (restrict) {
                  next[serverId] = next[serverId] ?? [];
                } else {
                  delete next[serverId];
                }
                return next;
              })
            }
            onToggleTool={(serverId, toolName) =>
              setSelectedDelegatedToolAllowlist((prev) => {
                const current = new Set(prev[serverId] ?? []);
                if (current.has(toolName)) current.delete(toolName);
                else current.add(toolName);
                return { ...prev, [serverId]: [...current] };
              })
            }
            idPrefix="mcp-oauth-create-del"
          />

          {groups.length > 0 && (
            <div className="space-y-1.5">
              <div className="text-sm font-medium text-[var(--text-primary)]">
                Allowed Authentik Groups (optional)
              </div>
              <div className="flex flex-wrap gap-2">
                {groups.map((g) => (
                  <label
                    key={g.pk}
                    className="flex cursor-pointer items-center gap-1.5 rounded-full border border-[var(--border-subtle)] px-3 py-1 text-xs"
                  >
                    <input
                      type="checkbox"
                      checked={selectedGroups.has(g.name)}
                      onChange={() => {
                        const next = new Set(selectedGroups);
                        if (next.has(g.name)) next.delete(g.name);
                        else next.add(g.name);
                        setSelectedGroups(next);
                      }}
                    />
                    <span>{g.name}</span>
                  </label>
                ))}
              </div>
            </div>
          )}

          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setShowCreate(false)}
              className="rounded-lg border border-[var(--border-subtle)] px-3 py-1.5 text-sm"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={creating}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 py-1.5 text-sm font-medium text-white disabled:opacity-50"
            >
              {creating && <Loader2 className="h-4 w-4 animate-spin" />}
              Create Client
            </button>
          </div>
        </form>
      )}

      {loading ? (
        <div className="flex items-center gap-2 text-sm text-[var(--text-muted)]">
          <Loader2 className="h-4 w-4 animate-spin" /> Loading OAuth clients…
        </div>
      ) : clients.length === 0 ? (
        <div className="rounded-xl border border-dashed border-[var(--border-subtle)] p-6 text-center text-sm text-[var(--text-muted)]">
          No OAuth MCP clients provisioned yet.
        </div>
      ) : (
        <div className="space-y-3">
          {clients.map((client) => {
            const badge = statusBadge(client);
            const busy = pendingActionId === client.id;
            const availableGroups = mergeAuthentikGroupNames(groups, client.allowedGroups);
            return (
              <div
                key={client.id}
                className="space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4"
              >
                <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                <div className="min-w-0 space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-semibold text-[var(--text-primary)]">{client.name}</span>
                    <span className={`rounded-full border px-2 py-0.5 text-[11px] ${badge.className}`}>
                      {badge.label}
                    </span>
                    <span className="rounded-full border border-[var(--border-subtle)] px-2 py-0.5 text-[11px] text-[var(--text-muted)]">
                      {PRESET_LABELS[mcpKeyScopesToPreset(client.scopes)]}
                    </span>
                    {client.scopes.includes('mcp:delegate') && (
                      <span className="rounded-full border border-sky-500/35 bg-sky-500/10 px-2 py-0.5 text-[11px] font-medium text-sky-700 dark:text-sky-400">
                        mcp:delegate · {(client.allowedDelegatedServerIds ?? []).length} srv
                      </span>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 text-xs text-[var(--text-muted)]">
                    <span>Client ID:</span>
                    <code className="break-all text-[var(--text-secondary)]">{client.clientId}</code>
                    <button
                      type="button"
                      onClick={() => void handleCopyClientId(client)}
                      className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] px-1.5 py-0.5 text-[11px] hover:bg-[var(--bg-elevated)]"
                      title="Copy Client ID"
                    >
                      {copiedClientAction?.id === client.id && copiedClientAction.kind === 'id' ? (
                        <>
                          <Check className="h-3 w-3 text-emerald-600" /> Copied
                        </>
                      ) : (
                        <>
                          <Copy className="h-3 w-3" /> Copy
                        </>
                      )}
                    </button>
                  </div>
                  <div className="break-all text-xs text-[var(--text-muted)]">
                    Redirect URIs: {client.redirectUris.join(', ')}
                  </div>
                  {client.allowedGroups && client.allowedGroups.length > 0 && (
                    <div className="text-xs text-[var(--text-muted)]">
                      Groups: {client.allowedGroups.join(', ')}
                    </div>
                  )}
                  <div className="text-xs text-[var(--text-muted)]">
                    Last used: {formatDate(client.lastUsedAt)} · Expires: {formatDate(client.expiresAt)}
                  </div>
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-2">
                  {!client.revokedAt && status?.authentikConfigured && client.authentikProviderId !== null && (
                    <>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleCopySecret(client)}
                        className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] px-2.5 py-1 text-xs hover:bg-[var(--bg-elevated)] disabled:opacity-50"
                      >
                        {copiedClientAction?.id === client.id &&
                        copiedClientAction.kind === 'secret' ? (
                          <>
                            <Check className="h-3.5 w-3.5 text-emerald-600" /> Copied Secret
                          </>
                        ) : (
                          <>
                            <Copy className="h-3.5 w-3.5" /> Copy Secret
                          </>
                        )}
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleRegenerateSecret(client)}
                        className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] px-2.5 py-1 text-xs hover:bg-[var(--bg-elevated)] disabled:opacity-50"
                      >
                        <RefreshCw className="h-3.5 w-3.5" /> Regenerate Secret
                      </button>
                    </>
                  )}
                  {!client.revokedAt && (
                    <>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => openEdit(client)}
                        className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] px-2.5 py-1 text-xs hover:bg-[var(--bg-elevated)] disabled:opacity-50"
                      >
                        <Pencil className="h-3.5 w-3.5" /> Edit
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleToggleEnabled(client)}
                        className="rounded-lg border border-[var(--border-subtle)] px-2.5 py-1 text-xs hover:bg-[var(--bg-elevated)] disabled:opacity-50"
                      >
                        {client.enabled ? 'Disable' : 'Enable'}
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleRevoke(client)}
                        className="rounded-lg border border-amber-500/40 px-2.5 py-1 text-xs text-amber-700 hover:bg-amber-500/10 disabled:opacity-50 dark:text-amber-300"
                      >
                        Revoke
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleDelete(client)}
                    className="inline-flex items-center gap-1 rounded-lg border border-rose-500/40 px-2.5 py-1 text-xs text-rose-700 hover:bg-rose-500/10 disabled:opacity-50 dark:text-rose-300"
                  >
                    <Trash2 className="h-3.5 w-3.5" /> Delete
                  </button>
                </div>
                </div>
                {editingClientId === client.id && !client.revokedAt && (
                  <form
                    onSubmit={(e) => void handleSaveEdit(e, client)}
                    className="space-y-4 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5 text-xs"
                  >
                    {editError && (
                      <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 p-2 text-xs text-rose-700 dark:text-rose-300">
                        {editError}
                      </div>
                    )}
                    {status && !status.authentikConfigured && (
                      <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-2 text-[11px] text-amber-800 dark:text-amber-200">
                        Authentik Admin API is not configured. Scopes and project allowlists will
                        still update in AgentMesh; name, redirect URIs, and group bindings will
                        not sync to Authentik.
                      </div>
                    )}
                    <label className="block space-y-1 text-xs">
                      <span className="font-medium text-[var(--text-primary)]">Client Name</span>
                      <input
                        required
                        value={editName}
                        onChange={(e) => setEditName(e.target.value)}
                        className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-base text-[var(--text-primary)] sm:text-xs"
                      />
                    </label>
                    <label className="block space-y-1 text-xs">
                      <span className="font-medium text-[var(--text-primary)]">
                        Redirect URIs (one per line)
                      </span>
                      <textarea
                        required
                        rows={2}
                        value={editRedirectUrisText}
                        onChange={(e) => setEditRedirectUrisText(e.target.value)}
                        className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 font-mono text-xs text-[var(--text-primary)]"
                      />
                    </label>

                    <McpScopeFields
                      preset={editPreset}
                      selectedScopes={editScopes}
                      selectedProjectIds={editProjectIds}
                      projects={projects}
                      onApplyPreset={applyEditPreset}
                      onToggleScope={toggleEditScope}
                      onToggleProject={toggleEditProject}
                      idPrefix={`mcp-oauth-edit-${client.id}`}
                    />

                    <DelegatedMcpAccessFields
                      servers={mcpServers}
                      selectedServerIds={editDelegatedServerIds}
                      toolAllowlist={editDelegatedToolAllowlist}
                      onToggleServer={(serverId) =>
                        setEditDelegatedServerIds((prev) => {
                          const next = new Set(prev);
                          if (next.has(serverId)) next.delete(serverId);
                          else next.add(serverId);
                          return next;
                        })
                      }
                      onToggleRestrictTools={(serverId, restrict) =>
                        setEditDelegatedToolAllowlist((prev) => {
                          const next = { ...prev };
                          if (restrict) {
                            next[serverId] = next[serverId] ?? [];
                          } else {
                            delete next[serverId];
                          }
                          return next;
                        })
                      }
                      onToggleTool={(serverId, toolName) =>
                        setEditDelegatedToolAllowlist((prev) => {
                          const current = new Set(prev[serverId] ?? []);
                          if (current.has(toolName)) current.delete(toolName);
                          else current.add(toolName);
                          return { ...prev, [serverId]: [...current] };
                        })
                      }
                      idPrefix={`mcp-oauth-edit-del-${client.id}`}
                    />

                    {availableGroups.length > 0 && (
                      <div className="space-y-1.5">
                        <div className="text-xs font-medium text-[var(--text-secondary)]">
                          Allowed Authentik Groups (optional)
                        </div>
                        <div className="flex flex-wrap gap-2">
                          {availableGroups.map((groupName) => (
                            <label
                              key={`${client.id}-grp-${groupName}`}
                              className="flex cursor-pointer items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1 text-xs"
                            >
                              <input
                                type="checkbox"
                                checked={editGroups.has(groupName)}
                                onChange={() => {
                                  const next = new Set(editGroups);
                                  if (next.has(groupName)) next.delete(groupName);
                                  else next.add(groupName);
                                  setEditGroups(next);
                                }}
                              />
                              <span>{groupName}</span>
                            </label>
                          ))}
                        </div>
                      </div>
                    )}

                    <div className="flex justify-end gap-2">
                      <button
                        type="button"
                        disabled={editSaving}
                        onClick={cancelEdit}
                        className="rounded-lg border border-[var(--border-subtle)] px-3 py-1.5 text-xs hover:bg-[var(--bg-elevated)] disabled:opacity-50"
                      >
                        Cancel
                      </button>
                      <button
                        type="submit"
                        disabled={editSaving || !editName.trim() || editScopes.size === 0}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 py-1.5 text-xs font-medium text-white disabled:opacity-50"
                      >
                        {editSaving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                        Save Changes
                      </button>
                    </div>
                  </form>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
