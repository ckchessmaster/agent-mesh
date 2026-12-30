import { useState } from 'react';
import {
  RESERVED_MCP_SERVER_NAMES,
  validateMcpServerName,
  type DelegatedAllowedTool,
  type DelegatedToolAccess,
  type DiscoveredMcpServerTool,
  type McpApprovalMode,
  type McpServerEntryDto,
  type McpToolPolicy,
  type McpToolPolicyEntry,
  type McpTransport,
} from '@agentmesh/shared';
import { AlertTriangle, Eye, EyeOff, Loader2, Plus, Puzzle, Search, Trash2, X } from 'lucide-react';
import { apiClient } from '../api/client';
import type { McpServerDto, ProjectDto } from '../api/types';

export interface McpServerModalProps {
  projects: ProjectDto[];
  /** Default project for the scope selector when creating (project embedding sets this). */
  defaultProjectId?: string | null;
  /** When set, the server is created/edited strictly within this project (scope locked). */
  lockProjectId?: string | null;
  editing?: McpServerDto | null;
  onClose: () => void;
  onSaved: (server: McpServerDto) => void;
}

interface EntryRow {
  /** Local-only row id (stable across re-renders). */
  rowId: string;
  key: string;
  value: string;
  isSecret: boolean;
  /** True when editing an existing secret entry (value is write-only). */
  storedSecret: boolean;
}

interface ToolPolicyRow {
  /** Local-only stable row id so editing a name doesn't remount the input. */
  rowId: string;
  name: string;
  policy: McpToolPolicy;
}

interface ServerFormState {
  scope: 'global' | 'project';
  projectId: string;
  name: string;
  description: string;
  transport: McpTransport;
  command: string;
  args: string[];
  url: string;
  enabled: boolean;
  allowInPlanMode: boolean;
  approvalMode: McpApprovalMode;
  toolPolicies: ToolPolicyRow[];
  allowDelegation: boolean;
  delegatedToolPrefix: string;
  delegatedAllowedTools: DelegatedAllowedTool[];
  envRows: EntryRow[];
  headerRows: EntryRow[];
}

let rowCounter = 0;
function nextRowId(): string {
  rowCounter += 1;
  return `row-${rowCounter}`;
}

function entryToRow(entry: McpServerEntryDto): EntryRow {
  const storedSecret = entry.isSecret && entry.value === null;
  return {
    rowId: nextRowId(),
    key: entry.key,
    // Non-secret values come back in plaintext and are editable; secret
    // values are write-only (the row shows a stored placeholder instead).
    value: storedSecret ? '' : entry.value ?? '',
    isSecret: entry.isSecret,
    storedSecret,
  };
}

function buildInitialState(
  projects: ProjectDto[],
  defaultProjectId: string | null,
  lockProjectId: string | null | undefined,
  editing: McpServerDto | null,
): ServerFormState {
  if (editing) {
    return {
      scope: editing.scope,
      projectId: editing.projectId ?? lockProjectId ?? '',
      name: editing.name,
      description: editing.description,
      transport: editing.transport,
      command: editing.command ?? '',
      args: [...(editing.args ?? [])],
      url: editing.url ?? '',
      enabled: editing.enabled,
      allowInPlanMode: editing.allowInPlanMode,
      approvalMode: editing.approvalMode ?? 'off',
      toolPolicies: (editing.toolPolicies ?? []).map((t) => ({
        rowId: nextRowId(),
        name: t.name,
        policy: t.policy,
      })),
      allowDelegation: editing.allowDelegation ?? false,
      delegatedToolPrefix: editing.delegatedToolPrefix ?? '',
      delegatedAllowedTools: (editing.delegatedAllowedTools ?? []).map((t) => ({ ...t })),
      envRows: (editing.env ?? []).map(entryToRow),
      headerRows: (editing.headers ?? []).map(entryToRow),
    };
  }
  const projectId = lockProjectId ?? defaultProjectId ?? '';
  return {
    scope: lockProjectId ? 'project' : 'global',
    projectId: lockProjectId ?? (projectId && projects.some((p) => p.id === projectId) ? projectId : ''),
    name: '',
    description: '',
    transport: 'stdio',
    command: '',
    args: [],
    url: '',
    enabled: true,
    allowInPlanMode: false,
    approvalMode: 'off',
    toolPolicies: [],
    allowDelegation: false,
    delegatedToolPrefix: '',
    delegatedAllowedTools: [],
    envRows: [],
    headerRows: [],
  };
}

function validateName(name: string): string | null {
  if (!name.trim()) return 'Server name is required.';
  try {
    validateMcpServerName(name);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : 'Invalid server name';
  }
}

function validateUrl(url: string): string | null {
  if (!url.trim()) return 'Remote MCP servers require a URL.';
  try {
    const parsed = new URL(url.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return 'URL must use http:// or https://.';
    }
    return null;
  } catch {
    return 'URL must be a valid absolute URL.';
  }
}

function rowsToInput(
  rows: EntryRow[],
  kind: 'env' | 'header',
  mode: 'create' | 'update',
):
  | { ok: true; entries: Array<{ kind: 'env' | 'header'; key: string; value?: string; isSecret: boolean }> }
  | { ok: false; error: string } {
  const entries: Array<{ kind: 'env' | 'header'; key: string; value?: string; isSecret: boolean }> = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const key = row.key.trim();
    if (!key) continue; // Blank keys are ignored (row treated as removed).
    if (seen.has(key)) {
      return { ok: false, error: `Duplicate entry key "${key}".` };
    }
    seen.add(key);
    if (mode === 'create') {
      if (!row.value) {
        return { ok: false, error: `Entry "${key}" requires a value.` };
      }
      entries.push({ kind, key, value: row.value, isSecret: row.isSecret });
    } else {
      const entry: { kind: 'env' | 'header'; key: string; value?: string; isSecret: boolean } = {
        kind,
        key,
        isSecret: row.isSecret,
      };
      if (row.value) {
        entry.value = row.value;
      } else if (!row.storedSecret) {
        // New (non-stored) row without a value: send an empty string.
        entry.value = '';
      }
      // Stored secret with no replacement: omit `value` so the server
      // preserves the existing ciphertext.
      entries.push(entry);
    }
  }
  return { ok: true, entries };
}

export function McpServerModal({
  projects,
  defaultProjectId = null,
  lockProjectId = null,
  editing = null,
  onClose,
  onSaved,
}: McpServerModalProps) {
  const isEditing = Boolean(editing);
  const [form, setForm] = useState<ServerFormState>(() =>
    buildInitialState(projects, defaultProjectId, lockProjectId, editing),
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [revealedRows, setRevealedRows] = useState<Set<string>>(new Set());
  const [discovering, setDiscovering] = useState(false);
  const [discoverError, setDiscoverError] = useState<string | null>(null);
  const [discoveredTools, setDiscoveredTools] = useState<DiscoveredMcpServerTool[] | null>(null);

  const isRemote = form.transport !== 'stdio';
  const isStreamableHttp = form.transport === 'http';
  const nameError = validateName(form.name);

  const handleDiscoverTools = async () => {
    if (!editing || !isStreamableHttp) return;
    setDiscovering(true);
    setDiscoverError(null);
    try {
      const result = await apiClient.discoverMcpServerTools(editing.id);
      if (!result.ok) {
        setDiscoverError(result.error || 'Failed to discover upstream tools.');
        return;
      }
      setDiscoveredTools(result.tools);
    } catch (err) {
      setDiscoverError(err instanceof Error ? err.message : 'Failed to discover upstream tools.');
    } finally {
      setDiscovering(false);
    }
  };

  const toggleDelegatedTool = (toolName: string) => {
    setForm((prev) => {
      const exists = prev.delegatedAllowedTools.some((t) => t.name === toolName);
      if (exists) {
        return {
          ...prev,
          delegatedAllowedTools: prev.delegatedAllowedTools.filter((t) => t.name !== toolName),
        };
      }
      return {
        ...prev,
        delegatedAllowedTools: [...prev.delegatedAllowedTools, { name: toolName, access: 'write' }],
      };
    });
  };

  const setDelegatedToolAccess = (toolName: string, access: DelegatedToolAccess) => {
    setForm((prev) => ({
      ...prev,
      delegatedAllowedTools: prev.delegatedAllowedTools.map((t) =>
        t.name === toolName ? { ...t, access } : t,
      ),
    }));
  };

  const patch = (partial: Partial<ServerFormState>) => {
    setForm((prev) => ({ ...prev, ...partial }));
  };

  const patchRow = (listKey: 'envRows' | 'headerRows', rowId: string, partial: Partial<EntryRow>) => {
    setForm((prev) => ({
      ...prev,
      [listKey]: prev[listKey].map((row) => (row.rowId === rowId ? { ...row, ...partial } : row)),
    }));
  };

  const addRow = (listKey: 'envRows' | 'headerRows') => {
    setForm((prev) => ({
      ...prev,
      [listKey]: [
        ...prev[listKey],
        { rowId: nextRowId(), key: '', value: '', isSecret: true, storedSecret: false },
      ],
    }));
  };

  const removeRow = (listKey: 'envRows' | 'headerRows', rowId: string) => {
    setForm((prev) => ({
      ...prev,
      [listKey]: prev[listKey].filter((row) => row.rowId !== rowId),
    }));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (nameError) {
      setError(nameError);
      return;
    }
    if (!isRemote && !form.command.trim()) {
      setError('stdio servers require a command.');
      return;
    }
    if (isRemote) {
      const urlError = validateUrl(form.url);
      if (urlError) {
        setError(urlError);
        return;
      }
    }
    if (form.scope === 'project' && !form.projectId) {
      setError('Select a project for this server.');
      return;
    }

    const envResult = rowsToInput(form.envRows, 'env', isEditing ? 'update' : 'create');
    if (!envResult.ok) {
      setError(envResult.error);
      return;
    }
    const headerResult = rowsToInput(form.headerRows, 'header', isEditing ? 'update' : 'create');
    if (!headerResult.ok) {
      setError(headerResult.error);
      return;
    }

    const envEntries = envResult.entries;
    const headerEntries = headerResult.entries;
    // Create mode validated that every entry carries a value; the `?? ''`
    // fallback only exists to satisfy the input type union.
    const createEntries = (entries: typeof envEntries) =>
      entries.map((entry) => ({ ...entry, value: entry.value ?? '' }));

    setSaving(true);
    try {
      if (isEditing && editing) {
        const server = await apiClient.updateMcpServer(editing.id, {
          name: form.name.trim(),
          description: form.description.trim(),
          transport: form.transport,
          command: isRemote ? null : form.command.trim(),
          args: isRemote ? [] : form.args.map((a) => a.trim()).filter(Boolean),
          url: isRemote ? form.url.trim() : null,
          enabled: form.enabled,
          allowInPlanMode: form.allowInPlanMode,
          approvalMode: form.approvalMode,
          toolPolicies: form.toolPolicies
            .filter((t) => t.name.trim())
            .map(({ name, policy }) => ({ name, policy })),
          ...(isStreamableHttp
            ? {
                allowDelegation: form.allowDelegation,
                delegatedToolPrefix: form.delegatedToolPrefix.trim() || null,
                delegatedAllowedTools: form.delegatedAllowedTools,
              }
            : {
                allowDelegation: false,
                delegatedToolPrefix: null,
                delegatedAllowedTools: [],
              }),
          ...(isRemote ? { headers: headerEntries } : { env: envEntries }),
        });
        onSaved(server);
        return;
      }
      const server = await apiClient.createMcpServer({
        scope: form.scope,
        projectId: form.scope === 'global' ? null : form.projectId,
        name: form.name.trim(),
        description: form.description.trim(),
        transport: form.transport,
        ...(isRemote
          ? { url: form.url.trim(), headers: createEntries(headerEntries) }
          : {
              command: form.command.trim(),
              args: form.args.map((a) => a.trim()).filter(Boolean),
              env: createEntries(envEntries),
            }),
        enabled: form.enabled,
        allowInPlanMode: form.allowInPlanMode,
        approvalMode: form.approvalMode,
        toolPolicies: form.toolPolicies
          .filter((t) => t.name.trim())
          .map(({ name, policy }) => ({ name, policy })),
        ...(isStreamableHttp
          ? {
              allowDelegation: form.allowDelegation,
              delegatedToolPrefix: form.delegatedToolPrefix.trim() || null,
              delegatedAllowedTools: form.delegatedAllowedTools,
            }
          : {}),
      });
      onSaved(server);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save MCP server');
    } finally {
      setSaving(false);
    }
  };

  const renderEntryRows = (listKey: 'envRows' | 'headerRows', label: string, helper: string) => {
    const rows = form[listKey];
    return (
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <span className="font-medium text-[var(--text-secondary)]">{label}</span>
          <button
            type="button"
            onClick={() => addRow(listKey)}
            className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]"
          >
            <Plus className="h-3 w-3" />
            Add
          </button>
        </div>
        <p className="text-[10px] text-[var(--text-muted)]">{helper}</p>
        {rows.map((row) => (
          <div
            key={row.rowId}
            className="grid grid-cols-[1fr_1.4fr_auto_auto] items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-1.5"
          >
            <input
              type="text"
              value={row.key}
              onChange={(e) => patchRow(listKey, row.rowId, { key: e.target.value })}
              placeholder={listKey === 'envRows' ? 'API_KEY' : 'Authorization'}
              className="min-w-0 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-1.5 font-mono text-[11px] text-[var(--text-primary)] focus:border-indigo-500 focus:outline-none"
            />
            {row.storedSecret ? (
              <div className="flex items-center gap-1.5">
                <span className="flex-1 truncate rounded-lg border border-dashed border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-1.5 font-mono text-[11px] text-[var(--text-muted)]">
                  {revealedRows.has(row.rowId) ? row.value || '(new value)' : '•••••••• stored'}
                </span>
                <input
                  type="text"
                  value={row.value}
                  onChange={(e) => patchRow(listKey, row.rowId, { value: e.target.value })}
                  placeholder="Replace…"
                  className="min-w-0 flex-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-1.5 font-mono text-[11px] text-[var(--text-primary)] focus:border-indigo-500 focus:outline-none"
                />
              </div>
            ) : (
              <div className="relative">
                <input
                  type={row.isSecret && !revealedRows.has(row.rowId) ? 'password' : 'text'}
                  value={row.value}
                  onChange={(e) => patchRow(listKey, row.rowId, { value: e.target.value })}
                  placeholder="value"
                  className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-1.5 pr-7 font-mono text-[11px] text-[var(--text-primary)] focus:border-indigo-500 focus:outline-none"
                />
                {row.isSecret && (
                  <button
                    type="button"
                    onClick={() =>
                      setRevealedRows((prev) => {
                        const next = new Set(prev);
                        if (next.has(row.rowId)) next.delete(row.rowId);
                        else next.add(row.rowId);
                        return next;
                      })
                    }
                    className="absolute right-1.5 top-1/2 -translate-y-1/2 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    aria-label={revealedRows.has(row.rowId) ? 'Hide value' : 'Reveal value'}
                  >
                    {revealedRows.has(row.rowId) ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                  </button>
                )}
              </div>
            )}
            <label className="inline-flex cursor-pointer items-center gap-1 whitespace-nowrap px-1 text-[10px] text-[var(--text-secondary)]">
              <input
                type="checkbox"
                checked={row.isSecret}
                onChange={(e) => patchRow(listKey, row.rowId, { isSecret: e.target.checked })}
                className="h-3.5 w-3.5 rounded border-[var(--border-strong)] accent-indigo-600"
              />
              secret
            </label>
            <button
              type="button"
              onClick={() => removeRow(listKey, row.rowId)}
              className="rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-rose-500/10 hover:text-rose-600"
              aria-label={`Remove ${label} entry`}
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          </div>
        ))}
        {rows.length === 0 && (
          <p className="text-[11px] text-[var(--text-muted)]">No entries. Click Add to register one.</p>
        )}
      </div>
    );
  };

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/75 p-0 sm:items-center sm:p-4">
      <div className="safe-bottom max-h-[92dvh] w-full max-w-2xl overflow-y-auto rounded-t-2xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-4 shadow-2xl sm:rounded-2xl sm:p-5">
        <div className="mb-4 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <div className="flex h-8 w-8 items-center justify-center rounded-xl border border-indigo-600/35 dark:border-indigo-500/35 bg-indigo-500/15 text-indigo-700 dark:text-indigo-400">
              <Puzzle className="h-4 w-4" />
            </div>
            <div>
              <h3 className="text-base font-semibold text-[var(--text-primary)]">
                {isEditing ? 'Edit MCP Server' : 'New MCP Server'}
              </h3>
              <p className="text-[11px] text-[var(--text-secondary)]">
                Available to agent turns as MCP tools across all harnesses.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--bg-elevated)]"
            aria-label="Close modal"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3.5 text-xs">
          {error && (
            <div className="rounded-xl border border-rose-600/35 dark:border-rose-500/35 bg-rose-500/10 p-2.5 text-rose-700 dark:text-rose-400">
              {error}
            </div>
          )}

          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block">
              <span className="mb-1 block font-medium text-[var(--text-secondary)]">Name *</span>
              <input
                type="text"
                required
                value={form.name}
                onChange={(e) => patch({ name: e.target.value })}
                placeholder="e.g. github-mcp"
                className={`w-full rounded-xl border bg-[var(--bg-elevated)] px-3 py-2 font-mono text-base text-[var(--text-primary)] focus:outline-none sm:text-xs ${
                  form.name && nameError
                    ? 'border-rose-500 focus:border-rose-500'
                    : 'border-[var(--border-strong)] focus:border-indigo-500'
                }`}
              />
              {form.name && nameError ? (
                <span className="mt-1 block text-[11px] text-rose-700 dark:text-rose-400">{nameError}</span>
              ) : (
                <span className="mt-1 block text-[10px] text-[var(--text-muted)]">
                  Reserved: {RESERVED_MCP_SERVER_NAMES.join(', ')}
                </span>
              )}
            </label>

            {!lockProjectId && (
              <label className="block">
                <span className="mb-1 block font-medium text-[var(--text-secondary)]">Scope</span>
                <select
                  value={form.scope}
                  onChange={(e) =>
                    patch({
                      scope: e.target.value as 'global' | 'project',
                      projectId: e.target.value === 'global' ? '' : form.projectId,
                    })
                  }
                  className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-base text-[var(--text-primary)] focus:border-indigo-500 focus:outline-none sm:text-xs"
                >
                  <option value="global">Global (all projects)</option>
                  <option value="project">Project</option>
                </select>
              </label>
            )}
          </div>

          {form.scope === 'project' && (
            <label className="block">
              <span className="mb-1 block font-medium text-[var(--text-secondary)]">Project *</span>
              <select
                value={form.projectId}
                onChange={(e) => patch({ projectId: e.target.value })}
                disabled={Boolean(lockProjectId)}
                className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-base text-[var(--text-primary)] focus:border-indigo-500 focus:outline-none disabled:opacity-60 sm:text-xs"
              >
                <option value="">Select a project…</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
          )}

          <label className="block">
            <span className="mb-1 block font-medium text-[var(--text-secondary)]">Description (optional)</span>
            <input
              type="text"
              value={form.description}
              onChange={(e) => patch({ description: e.target.value })}
              placeholder="What this server provides…"
              className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-base text-[var(--text-primary)] focus:border-indigo-500 focus:outline-none sm:text-xs"
            />
          </label>

          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block">
              <span className="mb-1 block font-medium text-[var(--text-secondary)]">Transport</span>
              <select
                value={form.transport}
                onChange={(e) => patch({ transport: e.target.value as McpTransport })}
                className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-base text-[var(--text-primary)] focus:border-indigo-500 focus:outline-none sm:text-xs"
              >
                <option value="stdio">Local command (stdio)</option>
                <option value="http">Remote URL (streamable HTTP)</option>
                <option value="sse">Remote URL (SSE)</option>
              </select>
              <span className="mt-1 block text-[10px] text-[var(--text-muted)]">
                {isRemote
                  ? 'Connects to an already-running MCP server over the network.'
                  : 'The runner spawns this command on the runner machine.'}
              </span>
            </label>

            {!isRemote && (
              <label className="block">
                <span className="mb-1 block font-medium text-[var(--text-secondary)]">Command *</span>
                <input
                  type="text"
                  value={form.command}
                  onChange={(e) => patch({ command: e.target.value })}
                  placeholder="npx"
                  className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 font-mono text-base text-[var(--text-primary)] focus:border-indigo-500 focus:outline-none sm:text-xs"
                />
              </label>
            )}
          </div>

          {!isRemote && (
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <span className="font-medium text-[var(--text-secondary)]">Arguments</span>
                <button
                  type="button"
                  onClick={() => patch({ args: [...form.args, ''] })}
                  className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]"
                >
                  <Plus className="h-3 w-3" />
                  Add
                </button>
              </div>
              {form.args.map((arg, index) => (
                <div key={index} className="flex items-center gap-1.5">
                  <input
                    type="text"
                    value={arg}
                    onChange={(e) =>
                      patch({ args: form.args.map((a, i) => (i === index ? e.target.value : a)) })
                    }
                    placeholder="-y @modelcontextprotocol/server-github"
                    className="min-w-0 flex-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2 py-1.5 font-mono text-[11px] text-[var(--text-primary)] focus:border-indigo-500 focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => patch({ args: form.args.filter((_, i) => i !== index) })}
                    className="rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-rose-500/10 hover:text-rose-600"
                    aria-label="Remove argument"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              ))}
            </div>
          )}

          {isRemote && (
            <label className="block">
              <span className="mb-1 block font-medium text-[var(--text-secondary)]">URL *</span>
              <input
                type="text"
                value={form.url}
                onChange={(e) => patch({ url: e.target.value })}
                placeholder="https://mcp.example.com/mcp"
                className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 font-mono text-base text-[var(--text-primary)] focus:border-indigo-500 focus:outline-none sm:text-xs"
              />
            </label>
          )}

          {isRemote
            ? renderEntryRows('headerRows', 'HTTP Headers', 'Sent with every request to the remote server. Mark sensitive headers as secret.')
            : renderEntryRows('envRows', 'Environment Variables', 'Passed to the spawned subprocess. Mark sensitive values as secret (encrypted, write-only).')}

          <div className="flex flex-wrap items-center gap-4 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2.5">
            <label className="inline-flex cursor-pointer items-center gap-2">
              <input
                type="checkbox"
                checked={form.enabled}
                onChange={(e) => patch({ enabled: e.target.checked })}
                className="h-4 w-4 rounded border-[var(--border-strong)] accent-indigo-600"
              />
              <span className="font-medium text-[var(--text-primary)]">Enabled</span>
            </label>
            <label className="inline-flex cursor-pointer items-center gap-2">
              <input
                type="checkbox"
                checked={form.allowInPlanMode}
                onChange={(e) => patch({ allowInPlanMode: e.target.checked })}
                className="h-4 w-4 rounded border-[var(--border-strong)] accent-indigo-600"
              />
              <span className="font-medium text-[var(--text-primary)]">Allow in Plan Mode</span>
            </label>
            <span className="text-[10px] text-[var(--text-muted)]">
              Plan Mode is read-only; off by default so executing servers stay out of planning turns.
            </span>
          </div>

          <div className="space-y-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium text-[var(--text-primary)]">
                Approval gates (agent turns)
              </span>
              <label className="flex items-center gap-2">
                <span className="text-[11px] text-[var(--text-secondary)]">Mode</span>
                <select
                  value={form.approvalMode}
                  onChange={(e) => patch({ approvalMode: e.target.value as McpApprovalMode })}
                  className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] font-medium text-[var(--text-primary)] focus:border-indigo-500 focus:outline-none"
                  aria-label="Approval mode"
                >
                  <option value="off">Off (no gating)</option>
                  <option value="gate_writes">Gate writes</option>
                  <option value="gate_all">Gate all tools</option>
                </select>
              </label>
            </div>
            <p className="text-[10px] text-[var(--text-muted)]">
              {form.approvalMode === 'off'
                ? 'Tool calls run immediately. Choose "Gate writes" to pause mutating (or unclassified) calls for your approval in the session chat.'
                : form.approvalMode === 'gate_all'
                  ? 'Every tool call pauses for your approval in the session chat (except tools marked deny). Unclassified tools fail closed.'
                  : 'Read tools run immediately; write and unclassified tools pause for your approval. Deny-listed tools are hidden and blocked.'}
            </p>

            {form.approvalMode !== 'off' && (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-medium text-[var(--text-secondary)]">
                    Tool policies
                  </span>
                  <button
                    type="button"
                    onClick={() =>
                      patch({
                        toolPolicies: [
                          ...form.toolPolicies,
                          { rowId: nextRowId(), name: '', policy: 'write' as McpToolPolicy },
                        ],
                      })
                    }
                    className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]"
                  >
                    <Plus className="h-3 w-3" />
                    Add tool
                  </button>
                </div>
                {form.toolPolicies.length === 0 ? (
                  <p className="text-[10px] text-[var(--text-muted)]">
                    No per-tool policies yet — every tool is treated as a write (gated). Mark
                    known-safe tools as <span className="font-medium">read</span> to auto-run
                    them, <span className="font-medium">always</span> for a standing approval
                    that auto-runs under both gate modes (Plan Mode still blocks it), or{' '}
                    <span className="font-medium">deny</span> to block them.
                  </p>
                ) : (
                  <div className="max-h-44 space-y-1 overflow-y-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2">
                    {form.toolPolicies.map((entry, idx) => (
                      <div key={entry.rowId} className="flex items-center gap-1.5">
                        <input
                          type="text"
                          value={entry.name}
                          onChange={(e) =>
                            patch({
                              toolPolicies: form.toolPolicies.map((t, i) =>
                                i === idx ? { ...t, name: e.target.value } : t,
                              ),
                            })
                          }
                          placeholder="tool name"
                          className="min-w-0 flex-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2 py-1 font-mono text-[11px] text-[var(--text-primary)] focus:border-indigo-500 focus:outline-none"
                        />
                        <select
                          value={entry.policy}
                          onChange={(e) =>
                            patch({
                              toolPolicies: form.toolPolicies.map((t, i) =>
                                i === idx
                                  ? { ...t, policy: e.target.value as McpToolPolicy }
                                  : t,
                              ),
                            })
                          }
                          className="shrink-0 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-1.5 py-1 text-[11px] font-medium text-[var(--text-primary)] focus:border-indigo-500 focus:outline-none"
                          aria-label={`Policy for ${entry.name || `tool ${idx + 1}`}`}
                        >
                          <option value="read">read</option>
                          <option value="write">write</option>
                          <option value="deny">deny</option>
                          <option value="always">always</option>
                        </select>
                        <button
                          type="button"
                          onClick={() =>
                            patch({
                              toolPolicies: form.toolPolicies.filter((_, i) => i !== idx),
                            })
                          }
                          className="shrink-0 rounded-lg p-1 text-[var(--text-muted)] hover:bg-rose-500/10 hover:text-rose-600"
                          aria-label="Remove tool policy"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="space-y-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium text-[var(--text-primary)]">Delegation (via /mcp)</span>
              {!isStreamableHttp && (
                <span className="text-[10px] text-[var(--text-muted)]">
                  Only supported for Streamable HTTP (http) servers.
                </span>
              )}
            </div>

            {isStreamableHttp && (
              <>
                <div className="flex flex-wrap items-center gap-4">
                  <label className="inline-flex cursor-pointer items-center gap-2">
                    <input
                      type="checkbox"
                      checked={form.allowDelegation}
                      onChange={(e) => patch({ allowDelegation: e.target.checked })}
                      className="h-4 w-4 rounded border-[var(--border-strong)] accent-indigo-600"
                    />
                    <span className="text-[var(--text-primary)]">Allow delegation</span>
                  </label>
                  <label className="flex items-center gap-2">
                    <span className="text-[var(--text-secondary)]">Tool prefix</span>
                    <input
                      type="text"
                      value={form.delegatedToolPrefix}
                      onChange={(e) => patch({ delegatedToolPrefix: e.target.value })}
                      placeholder="optional slug"
                      className="w-36 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-1 font-mono text-[11px] text-[var(--text-primary)] focus:border-indigo-500 focus:outline-none"
                    />
                  </label>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void handleDiscoverTools()}
                    disabled={!isEditing || discovering}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-subtle)] disabled:opacity-50"
                  >
                    {discovering ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Search className="h-3.5 w-3.5" />
                    )}
                    Discover tools
                  </button>
                  {!isEditing && (
                    <span className="text-[10px] text-[var(--text-muted)]">
                      Save the server first to discover tools from the API server pod.
                    </span>
                  )}
                </div>

                {discoverError && (
                  <div className="rounded-lg border border-rose-600/35 bg-rose-500/10 p-2 text-[11px] text-rose-700 dark:text-rose-400">
                    {discoverError}
                  </div>
                )}

                {(() => {
                  const allowedByName = new Map(
                    form.delegatedAllowedTools.map((t) => [t.name, t] as const),
                  );
                  const discoveredSet = new Set((discoveredTools ?? []).map((t) => t.name));
                  const staleTools =
                    discoveredTools !== null
                      ? form.delegatedAllowedTools.filter((t) => !discoveredSet.has(t.name))
                      : [];
                  const rowsToRender: Array<{
                    name: string;
                    description: string;
                    stale: boolean;
                  }> = [
                    ...staleTools.map((t) => ({
                      name: t.name,
                      description: 'Not returned by latest discovery.',
                      stale: true,
                    })),
                    ...(discoveredTools !== null
                      ? discoveredTools.map((t) => ({
                          name: t.name,
                          description: t.description,
                          stale: false,
                        }))
                      : form.delegatedAllowedTools.map((t) => ({
                          name: t.name,
                          description: '',
                          stale: false,
                        }))),
                  ];

                  if (rowsToRender.length === 0) {
                    return (
                      <p className="text-[10px] text-[var(--text-muted)]">
                        No tools allowlisted yet. Discover tools to select which upstream tools may
                        be delegated.
                      </p>
                    );
                  }

                  return (
                    <div className="max-h-56 space-y-1 overflow-y-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2">
                      {rowsToRender.map((row) => {
                        const allowed = allowedByName.get(row.name);
                        const checked = Boolean(allowed);
                        return (
                          <div
                            key={row.name}
                            className="flex items-start justify-between gap-2 rounded-md border border-[var(--border-subtle)] px-2 py-1.5"
                          >
                            <label className="flex min-w-0 flex-1 cursor-pointer items-start gap-2">
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() => toggleDelegatedTool(row.name)}
                                className="mt-0.5 shrink-0 accent-indigo-600"
                              />
                              <div className="min-w-0">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="truncate font-mono text-[11px] font-medium text-[var(--text-primary)]">
                                    {row.name}
                                  </span>
                                  {row.stale && (
                                    <span className="inline-flex items-center gap-0.5 rounded bg-amber-500/15 px-1.5 py-0.5 text-[9px] font-semibold text-amber-700 dark:text-amber-400">
                                      <AlertTriangle className="h-2.5 w-2.5" />
                                      Stale
                                    </span>
                                  )}
                                </div>
                                {row.description && (
                                  <p className="line-clamp-1 text-[10px] text-[var(--text-muted)]">
                                    {row.description}
                                  </p>
                                )}
                              </div>
                            </label>
                            {checked && allowed && (
                              <div className="flex shrink-0 overflow-hidden rounded border border-[var(--border-strong)] text-[10px] font-medium">
                                <button
                                  type="button"
                                  onClick={() => setDelegatedToolAccess(row.name, 'read')}
                                  className={`px-1.5 py-0.5 ${
                                    allowed.access === 'read'
                                      ? 'bg-emerald-600 text-white'
                                      : 'bg-[var(--bg-elevated)] text-[var(--text-secondary)]'
                                  }`}
                                >
                                  read
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setDelegatedToolAccess(row.name, 'write')}
                                  className={`px-1.5 py-0.5 ${
                                    allowed.access === 'write'
                                      ? 'bg-amber-600 text-white'
                                      : 'bg-[var(--bg-elevated)] text-[var(--text-secondary)]'
                                  }`}
                                >
                                  write
                                </button>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  );
                })()}
              </>
            )}
          </div>

          <div className="flex items-center justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3.5 py-2 font-medium text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving || Boolean(nameError) || (!isRemote && !form.command.trim())}
              className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
            >
              {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              {isEditing ? 'Save Changes' : 'Create Server'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}