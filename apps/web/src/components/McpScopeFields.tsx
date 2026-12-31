import {
  MCP_KEY_PRESET_SCOPES,
  MCP_KEY_SCOPES,
  type McpKeyPermissionPreset,
  type McpKeyScope,
} from '@agentmesh/shared';
import type { ProjectDto } from '../api/types';

export const SCOPE_LABELS: Record<McpKeyScope, string> = {
  'memories:read': 'Read memories',
  'memories:write': 'Create / update memories',
  'memories:delete': 'Delete memories',
  'skills:read': 'Read skills',
  'skills:write': 'Manage skills',
  'projects:read': 'Read projects & repos',
  'sessions:read': 'Read sessions',
  'sessions:plan': 'Create grill_me planning sessions & spec artifacts',
  'sessions:write': 'Create & drive sessions',
  'mcp_servers:read': 'Read MCP server registry',
  'mcp_servers:write': 'Manage MCP server registry',
  'ephemeral_db:read': 'Inspect ephemeral test Postgres DBs',
  'ephemeral_db:write': 'Create, extend & drop ephemeral test Postgres DBs',
  'mcp:delegate': 'Delegate upstream MCP tools',
};

export const PRESET_LABELS: Record<McpKeyPermissionPreset, string> = {
  read_only: 'Read-only',
  planner: 'Planner',
  agent: 'Standard Agent',
  full: 'Full Control',
  custom: 'Custom',
};

const PRESET_ORDER: Array<Exclude<McpKeyPermissionPreset, 'custom'>> = [
  'read_only',
  'planner',
  'agent',
  'full',
];

export interface McpScopeFieldsProps {
  preset: McpKeyPermissionPreset;
  selectedScopes: ReadonlySet<McpKeyScope>;
  selectedProjectIds: ReadonlySet<string>;
  projects?: ProjectDto[];
  showScopeCodes?: boolean;
  onApplyPreset: (preset: Exclude<McpKeyPermissionPreset, 'custom'>) => void;
  onToggleScope: (scope: McpKeyScope) => void;
  onToggleProject: (projectId: string) => void;
  idPrefix?: string;
}

export function McpScopeFields({
  preset,
  selectedScopes,
  selectedProjectIds,
  projects = [],
  showScopeCodes = false,
  onApplyPreset,
  onToggleScope,
  onToggleProject,
  idPrefix = 'mcp',
}: McpScopeFieldsProps) {
  return (
    <div className="space-y-3">
      <div>
        <div className="mb-1.5 text-xs font-medium text-[var(--text-secondary)]">
          Permission preset
        </div>
        <div className="flex flex-wrap gap-1.5">
          {PRESET_ORDER.map((p) => {
            const active = preset === p;
            return (
              <button
                key={p}
                type="button"
                onClick={() => onApplyPreset(p)}
                data-preset={p}
                className={`rounded-md border px-2.5 py-1 text-xs font-medium transition-colors ${
                  active
                    ? 'border-[var(--accent)] bg-[var(--accent)]/15 text-[var(--accent)]'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
                }`}
              >
                {PRESET_LABELS[p]}
              </button>
            );
          })}
          {preset === 'custom' && (
            <span className="rounded-md border border-[var(--accent)] bg-[var(--accent)]/15 px-2.5 py-1 text-xs font-medium text-[var(--accent)]">
              {PRESET_LABELS.custom}
            </span>
          )}
        </div>
      </div>

      <div>
        <div className="mb-1.5 text-xs font-medium text-[var(--text-secondary)]">
          Capabilities ({selectedScopes.size}/{MCP_KEY_SCOPES.length})
        </div>
        <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
          {MCP_KEY_SCOPES.map((scope) => (
            <label
              key={`${idPrefix}-${scope}`}
              className="flex cursor-pointer items-center gap-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
            >
              <input
                type="checkbox"
                checked={selectedScopes.has(scope)}
                onChange={() => onToggleScope(scope)}
                className="shrink-0 accent-[var(--accent)]"
              />
              <span className="min-w-0 truncate text-[var(--text-primary)]">
                {SCOPE_LABELS[scope]}
              </span>
              {showScopeCodes && (
                <code className="ml-auto shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
                  {scope}
                </code>
              )}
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
          <div className="mb-1.5 text-xs font-medium text-[var(--text-secondary)]">
            Project allowlist{' '}
            <span className="font-normal text-[var(--text-muted)]">
              (leave empty for all projects + global resources)
            </span>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {projects.map((project) => (
              <label
                key={`${idPrefix}-proj-${project.id}`}
                className="flex cursor-pointer items-center gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-1 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
              >
                <input
                  type="checkbox"
                  checked={selectedProjectIds.has(project.id)}
                  onChange={() => onToggleProject(project.id)}
                  className="accent-[var(--accent)]"
                />
                <span>{project.name}</span>
              </label>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

export function applyScopePreset(
  preset: Exclude<McpKeyPermissionPreset, 'custom'>,
): Set<McpKeyScope> {
  return new Set(MCP_KEY_PRESET_SCOPES[preset]);
}
