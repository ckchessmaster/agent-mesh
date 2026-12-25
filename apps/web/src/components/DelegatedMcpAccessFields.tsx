import type { DelegatedToolAllowlist, McpServerDto } from '@agentmesh/shared';

export interface DelegatedMcpAccessFieldsProps {
  servers: McpServerDto[];
  selectedServerIds: ReadonlySet<string>;
  toolAllowlist: DelegatedToolAllowlist;
  onToggleServer: (serverId: string) => void;
  onToggleRestrictTools: (serverId: string, restrict: boolean) => void;
  onToggleTool: (serverId: string, toolName: string) => void;
  idPrefix?: string;
}

export function normalizeDelegatedToolAllowlistForSubmit(
  selectedServerIds: ReadonlySet<string>,
  toolAllowlist: DelegatedToolAllowlist,
): DelegatedToolAllowlist | null {
  const out: DelegatedToolAllowlist = {};
  for (const serverId of selectedServerIds) {
    if (Object.prototype.hasOwnProperty.call(toolAllowlist, serverId)) {
      out[serverId] = [...(toolAllowlist[serverId] ?? [])];
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

export function DelegatedMcpAccessFields({
  servers,
  selectedServerIds,
  toolAllowlist,
  onToggleServer,
  onToggleRestrictTools,
  onToggleTool,
  idPrefix = 'delegate',
}: DelegatedMcpAccessFieldsProps) {
  const delegatableServers = servers.filter(
    (s) => s.transport === 'http' && s.allowDelegation,
  );

  return (
    <div className="space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3">
      <div>
        <div className="text-xs font-medium text-[var(--text-secondary)]">
          Allowed delegated servers{' '}
          <span className="font-normal text-[var(--text-muted)]">
            (fail-closed — none selected means zero delegated access)
          </span>
        </div>
      </div>

      {delegatableServers.length === 0 ? (
        <p className="text-[11px] text-[var(--text-muted)]">
          No HTTP MCP servers have delegation enabled yet. Enable delegation on a Streamable HTTP
          server first.
        </p>
      ) : (
        <div className="space-y-2">
          {delegatableServers.map((server) => {
            const isSelected = selectedServerIds.has(server.id);
            const hasRestriction = Object.prototype.hasOwnProperty.call(
              toolAllowlist,
              server.id,
            );
            const restrictedTools = new Set(toolAllowlist[server.id] ?? []);
            const allowedTools = server.delegatedAllowedTools ?? [];

            return (
              <div
                key={`${idPrefix}-srv-${server.id}`}
                className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label className="flex cursor-pointer items-center gap-2 text-xs text-[var(--text-primary)]">
                    <input
                      type="checkbox"
                      checked={isSelected}
                      onChange={() => onToggleServer(server.id)}
                      className="accent-[var(--accent)]"
                    />
                    <span className="font-mono font-medium">{server.name}</span>
                    <span
                      className={`rounded px-1 py-0.5 text-[9px] font-medium ${
                        server.scope === 'project'
                          ? 'bg-sky-500/15 text-sky-700 dark:text-sky-400'
                          : 'bg-[var(--bg-surface)] text-[var(--text-muted)]'
                      }`}
                      title={
                        server.scope === 'project'
                          ? 'Project-scoped server — keys must also allow this project'
                          : 'Global server'
                      }
                    >
                      {server.scope === 'project' ? 'project' : 'global'}
                    </span>
                    <span className="text-[10px] text-[var(--text-muted)]">
                      ({allowedTools.length} {allowedTools.length === 1 ? 'tool' : 'tools'})
                    </span>
                  </label>

                  {isSelected && allowedTools.length > 0 && (
                    <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-[var(--text-secondary)]">
                      <input
                        type="checkbox"
                        checked={hasRestriction}
                        onChange={(e) => onToggleRestrictTools(server.id, e.target.checked)}
                        className="accent-[var(--accent)]"
                      />
                      Restrict tools
                    </label>
                  )}
                </div>

                {isSelected && hasRestriction && (
                  <div className="mt-2 space-y-1 border-t border-[var(--border-subtle)] pt-2">
                    <p className="text-[10px] text-[var(--text-muted)]">
                      Only checked tools will be callable (none checked explicitly allows zero
                      tools).
                    </p>
                    <div className="grid grid-cols-1 gap-1 sm:grid-cols-2">
                      {allowedTools.map((tool) => (
                        <label
                          key={`${idPrefix}-${server.id}-${tool.name}`}
                          className="flex cursor-pointer items-center gap-1.5 rounded border border-[var(--border-subtle)] px-2 py-1 text-[11px]"
                        >
                          <input
                            type="checkbox"
                            checked={restrictedTools.has(tool.name)}
                            onChange={() => onToggleTool(server.id, tool.name)}
                            className="accent-[var(--accent)]"
                          />
                          <span className="truncate font-mono text-[var(--text-primary)]">
                            {tool.name}
                          </span>
                          <span
                            className={`ml-auto rounded px-1 py-0.5 text-[9px] font-medium ${
                              tool.access === 'read'
                                ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-400'
                                : 'bg-amber-500/15 text-amber-700 dark:text-amber-400'
                            }`}
                          >
                            {tool.access}
                          </span>
                        </label>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
