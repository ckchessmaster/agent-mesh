import { useCallback, useEffect, useMemo, useState } from 'react';
import type { McpServerDto, McpTransport, TestMcpServerResult } from '@agentmesh/shared';
import {
  AlertTriangle,
  CheckCircle2,
  Loader2,
  Pencil,
  PlugZap,
  Plus,
  Puzzle,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import { apiClient } from '../api/client';
import type { ProjectDto } from '../api/types';
import { McpServerModal } from './McpServerModal';

export interface McpServersViewProps {
  projects: ProjectDto[];
  /**
   * When set, the view is scoped to this project (embedded in ProjectDashboard):
   * shows the project's servers plus inherited global ones, with override badges.
   */
  projectId?: string | null;
  /**
   * When true, omit the dedicated scroll container and outer page padding so an
   * ancestor scroll container (e.g. ProjectDashboard) owns scrolling.
   */
  embedded?: boolean;
  onServersChanged?: () => void;
}

type TestState =
  | { status: 'idle' }
  | { status: 'testing' }
  | { status: 'done'; result: TestMcpServerResult };

const TRANSPORT_LABELS: Record<McpTransport, string> = {
  stdio: 'stdio',
  http: 'HTTP',
  sse: 'SSE',
};

function transportBadgeClass(transport: McpTransport): string {
  switch (transport) {
    case 'stdio':
      return 'border-emerald-600/35 dark:border-emerald-500/35 bg-emerald-500/15 text-emerald-700 dark:text-emerald-400';
    case 'http':
      return 'border-sky-600/35 dark:border-sky-500/35 bg-sky-500/15 text-sky-700 dark:text-sky-400';
    case 'sse':
      return 'border-amber-600/35 dark:border-amber-500/35 bg-amber-500/15 text-amber-700 dark:text-amber-400';
  }
}

export function serverSummary(server: McpServerDto): string {
  if (server.transport === 'stdio') {
    const args = (server.args ?? []).join(' ');
    return [server.command, args].filter(Boolean).join(' ');
  }
  return server.url ?? '';
}

/**
 * Names of global servers that a same-named project server overrides
 * (project scope wins at dispatch time). Only meaningful in project scope.
 */
export function computeOverriddenGlobalNames(
  servers: readonly McpServerDto[],
  projectId: string | null,
): Set<string> {
  if (!projectId) return new Set<string>();
  const projectNames = new Set(
    servers.filter((s) => s.scope === 'project').map((s) => s.name),
  );
  return new Set(
    servers
      .filter((s) => s.scope === 'global' && projectNames.has(s.name))
      .map((s) => s.name),
  );
}

export function McpServersView({
  projects,
  projectId = null,
  embedded = false,
  onServersChanged,
}: McpServersViewProps) {
  const [servers, setServers] = useState<McpServerDto[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [modalState, setModalState] = useState<{ open: boolean; editing: McpServerDto | null }>({
    open: false,
    editing: null,
  });
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [testStates, setTestStates] = useState<Record<string, TestState>>({});

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const list = await apiClient.listMcpServers(projectId ?? undefined);
      setServers(list);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load MCP servers');
      setServers([]);
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    void load();
  }, [load]);

  /** Project server names that shadow a same-named global server (project wins). */
  const overriddenGlobalNames = useMemo(
    () => computeOverriddenGlobalNames(servers ?? [], projectId),
    [projectId, servers],
  );

  const handleToggleEnabled = async (server: McpServerDto, enabled: boolean) => {
    setTogglingId(server.id);
    try {
      const updated = await apiClient.updateMcpServer(server.id, { enabled });
      setServers((prev) =>
        prev ? prev.map((s) => (s.id === updated.id ? updated : s)) : prev,
      );
      onServersChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update server');
    } finally {
      setTogglingId(null);
    }
  };

  const handleTogglePlanMode = async (server: McpServerDto, allowInPlanMode: boolean) => {
    setTogglingId(server.id);
    try {
      const updated = await apiClient.updateMcpServer(server.id, { allowInPlanMode });
      setServers((prev) =>
        prev ? prev.map((s) => (s.id === updated.id ? updated : s)) : prev,
      );
      onServersChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update server');
    } finally {
      setTogglingId(null);
    }
  };

  const handleDelete = async (server: McpServerDto) => {
    setDeletingId(server.id);
    try {
      await apiClient.deleteMcpServer(server.id);
      setServers((prev) => (prev ? prev.filter((s) => s.id !== server.id) : prev));
      setConfirmDeleteId(null);
      onServersChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete server');
    } finally {
      setDeletingId(null);
    }
  };

  const handleTest = async (server: McpServerDto) => {
    setTestStates((prev) => ({ ...prev, [server.id]: { status: 'testing' } }));
    try {
      const result = await apiClient.testMcpServer(server.id);
      setTestStates((prev) => ({ ...prev, [server.id]: { status: 'done', result } }));
    } catch (err) {
      setTestStates((prev) => ({
        ...prev,
        [server.id]: {
          status: 'done',
          result: {
            ok: false,
            latencyMs: 0,
            toolCount: 0,
            tools: [],
            error: err instanceof Error ? err.message : 'Test failed',
          },
        },
      }));
    }
  };

  const body = (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold text-[var(--text-primary)]">MCP Servers</h2>
          <p className="text-[11px] text-[var(--text-muted)]">
            {projectId
              ? 'Project servers plus inherited global servers. A project server with the same name overrides the global one.'
              : 'Global MCP servers available to every project and session.'}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void load()}
            className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]"
            aria-label="Refresh MCP servers"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
          <button
            type="button"
            onClick={() => setModalState({ open: true, editing: null })}
            className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-500"
          >
            <Plus className="h-3.5 w-3.5" />
            New Server
          </button>
        </div>
      </div>

      {error && (
        <div className="rounded-xl border border-rose-600/35 dark:border-rose-500/35 bg-rose-500/10 p-2.5 text-xs text-rose-700 dark:text-rose-400">
          {error}
        </div>
      )}

      {loading && !servers ? (
        <div className="flex items-center justify-center py-12 text-[var(--text-muted)]">
          <Loader2 className="h-5 w-5 animate-spin" />
        </div>
      ) : servers && servers.length === 0 ? (
        <div className="flex flex-col items-center justify-center gap-2 rounded-2xl border border-dashed border-[var(--border-strong)] py-12 text-center">
          <Puzzle className="h-6 w-6 text-[var(--text-muted)]" />
          <p className="text-xs text-[var(--text-secondary)]">No MCP servers registered yet.</p>
          <p className="max-w-sm text-[11px] text-[var(--text-muted)]">
            Register a local stdio command or a remote HTTP/SSE MCP server to expose its tools to
            agent turns.
          </p>
        </div>
      ) : (
        <div className="space-y-2.5">
          {servers?.map((server) => {
            const isOverriddenGlobal =
              projectId !== null && server.scope === 'global' && overriddenGlobalNames.has(server.name);
            const testState = testStates[server.id] ?? { status: 'idle' as const };
            const summary = serverSummary(server);
            const entryKeys = [
              ...(server.env ?? []).map((e) => e.key),
              ...(server.headers ?? []).map((e) => e.key),
            ];
            return (
              <div
                key={server.id}
                className={`rounded-2xl border p-3.5 transition ${
                  server.enabled
                    ? 'border-[var(--border-subtle)] bg-[var(--bg-surface)]'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)] opacity-70'
                }`}
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-mono text-xs font-semibold text-[var(--text-primary)]">
                        {server.name}
                      </span>
                      <span
                        className={`rounded-md border px-1.5 py-0.5 text-[10px] font-medium ${transportBadgeClass(server.transport)}`}
                      >
                        {TRANSPORT_LABELS[server.transport]}
                      </span>
                      {projectId !== null && (
                        <span
                          className={`rounded-md border px-1.5 py-0.5 text-[10px] font-medium ${
                            server.scope === 'project'
                              ? 'border-indigo-600/35 dark:border-indigo-500/35 bg-indigo-500/15 text-indigo-700 dark:text-indigo-400'
                              : isOverriddenGlobal
                                ? 'border-amber-600/35 dark:border-amber-500/35 bg-amber-500/15 text-amber-700 dark:text-amber-400'
                                : 'border-[var(--border-strong)] bg-[var(--bg-elevated)] text-[var(--text-secondary)]'
                          }`}
                        >
                          {server.scope === 'project'
                            ? 'Project'
                            : isOverriddenGlobal
                              ? 'Overridden by project'
                              : 'Global (inherited)'}
                        </span>
                      )}
                      {!server.allowInPlanMode && (
                        <span className="rounded-md border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                          Plan Mode: off
                        </span>
                      )}
                      {(server.approvalMode ?? 'off') !== 'off' && (
                        <span
                          className="rounded-md border border-amber-600/35 dark:border-amber-500/35 bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-800 dark:text-amber-400"
                          title={
                            server.approvalMode === 'gate_all'
                              ? 'Every tool call requires approval'
                              : 'Write and unclassified tool calls require approval'
                          }
                        >
                          {server.approvalMode === 'gate_all' ? 'Gate: all' : 'Gate: writes'}
                        </span>
                      )}
                      {server.allowDelegation && (
                        <span className="rounded-md border border-indigo-600/35 dark:border-indigo-500/35 bg-indigo-500/15 px-1.5 py-0.5 text-[10px] font-medium text-indigo-700 dark:text-indigo-400">
                          Delegated: {(server.delegatedAllowedTools ?? []).length}{' '}
                          {(server.delegatedAllowedTools ?? []).length === 1 ? 'tool' : 'tools'}
                        </span>
                      )}
                    </div>
                    {server.description && (
                      <p className="mt-1 text-[11px] text-[var(--text-secondary)]">
                        {server.description}
                      </p>
                    )}
                    {summary && (
                      <p className="mt-1 truncate font-mono text-[10px] text-[var(--text-muted)]" title={summary}>
                        {summary}
                      </p>
                    )}
                    {entryKeys.length > 0 && (
                      <p className="mt-1 text-[10px] text-[var(--text-muted)]">
                        {entryKeys.length} {entryKeys.length === 1 ? 'entry' : 'entries'}:{' '}
                        <span className="font-mono">{entryKeys.join(', ')}</span>
                      </p>
                    )}
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-1 text-[10px] font-medium text-[var(--text-secondary)]">
                      {togglingId === server.id ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <input
                          type="checkbox"
                          checked={server.enabled}
                          onChange={(e) => void handleToggleEnabled(server, e.target.checked)}
                          className="h-3.5 w-3.5 rounded border-[var(--border-strong)] accent-indigo-600"
                        />
                      )}
                      Enabled
                    </label>
                    <button
                      type="button"
                      onClick={() => void handleTest(server)}
                      disabled={testState.status === 'testing'}
                      className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-1 text-[10px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-subtle)] disabled:opacity-50"
                    >
                      {testState.status === 'testing' ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <PlugZap className="h-3 w-3 text-indigo-700 dark:text-indigo-400" />
                      )}
                      Test
                    </button>
                    <button
                      type="button"
                      onClick={() => setModalState({ open: true, editing: server })}
                      className="rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                      aria-label={`Edit ${server.name}`}
                    >
                      <Pencil className="h-3.5 w-3.5" />
                    </button>
                    {confirmDeleteId === server.id ? (
                      <span className="inline-flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => void handleDelete(server)}
                          disabled={deletingId === server.id}
                          className="rounded-lg bg-rose-600 px-2 py-1 text-[10px] font-semibold text-white hover:bg-rose-500 disabled:opacity-50"
                        >
                          {deletingId === server.id ? (
                            <Loader2 className="h-3 w-3 animate-spin" />
                          ) : (
                            'Confirm'
                          )}
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(null)}
                          className="rounded-lg px-1.5 py-1 text-[10px] text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)]"
                        >
                          Cancel
                        </button>
                      </span>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteId(server.id)}
                        className="rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-rose-500/10 hover:text-rose-600"
                        aria-label={`Delete ${server.name}`}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>
                </div>

                <div className="mt-2 flex flex-wrap items-center gap-3">
                  <label className="inline-flex cursor-pointer items-center gap-1.5 text-[10px] text-[var(--text-secondary)]">
                    <input
                      type="checkbox"
                      checked={server.allowInPlanMode}
                      onChange={(e) => void handleTogglePlanMode(server, e.target.checked)}
                      disabled={togglingId === server.id}
                      className="h-3.5 w-3.5 rounded border-[var(--border-strong)] accent-indigo-600"
                    />
                    Allow in Plan Mode
                  </label>
                </div>

                {testState.status === 'done' && (
                  <div
                    className={`mt-2 rounded-xl border p-2.5 text-[11px] ${
                      testState.result.ok
                        ? 'border-emerald-600/35 dark:border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400'
                        : 'border-rose-600/35 dark:border-rose-500/35 bg-rose-500/10 text-rose-700 dark:text-rose-400'
                    }`}
                  >
                    <div className="flex items-center gap-1.5 font-medium">
                      {testState.result.ok ? (
                        <CheckCircle2 className="h-3.5 w-3.5" />
                      ) : (
                        <AlertTriangle className="h-3.5 w-3.5" />
                      )}
                      {testState.result.ok
                        ? `Connected in ${testState.result.latencyMs}ms · ${testState.result.toolCount} ${testState.result.toolCount === 1 ? 'tool' : 'tools'}`
                        : testState.result.error ?? 'Connection failed'}
                    </div>
                    {testState.result.ok && testState.result.tools.length > 0 && (
                      <div className="mt-1.5 flex flex-wrap gap-1">
                        {testState.result.tools.slice(0, 12).map((tool) => (
                          <span
                            key={tool.name}
                            className="rounded-md border border-emerald-600/30 bg-emerald-500/10 px-1.5 py-0.5 font-mono text-[10px]"
                            title={tool.description || undefined}
                          >
                            {tool.name}
                          </span>
                        ))}
                        {testState.result.tools.length > 12 && (
                          <span className="px-1 py-0.5 text-[10px]">
                            +{testState.result.tools.length - 12} more
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {modalState.open && (
        <McpServerModal
          projects={projects}
          defaultProjectId={projectId}
          lockProjectId={projectId}
          editing={modalState.editing}
          onClose={() => setModalState({ open: false, editing: null })}
          onSaved={() => {
            setModalState({ open: false, editing: null });
            void load();
            onServersChanged?.();
          }}
        />
      )}
    </div>
  );

  if (embedded) {
    return body;
  }
  return (
    <div className="flex-1 overflow-y-auto">
      <div className="mx-auto max-w-4xl p-4 sm:p-6">{body}</div>
    </div>
  );
}