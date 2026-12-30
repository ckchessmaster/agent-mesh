import { useState } from 'react';
import { BookOpen, KeyRound, Puzzle, ShieldAlert, ShieldCheck } from 'lucide-react';
import type { ProjectDto, SkillInfo, SkillsListResponse } from '../api/types';
import { McpApprovalsPanel } from './McpApprovalsPanel';
import { McpKeysPanel } from './McpKeysPanel';
import { McpOAuthClientsPanel } from './McpOAuthClientsPanel';
import { McpServersView } from './McpServersView';
import { SkillsView } from './SkillsView';

export interface SkillsAndMcpViewProps {
  initialData?: SkillsListResponse | null;
  projects?: ProjectDto[];
  activeProjectId?: string | null;
  onStartWithSkill?: (skill: SkillInfo) => void;
  onSkillsChanged?: () => void;
}

type SkillsMcpTab = 'skills' | 'mcp' | 'approvals' | 'mcp-keys' | 'oauth-clients';

/**
 * Global "Skills & MCP" workspace: Skills and MCP Servers as separate tabs
 * inside a single sidebar entry (keeps the mobile nav at six footer items).
 */
export function SkillsAndMcpView({
  initialData = null,
  projects = [],
  activeProjectId = null,
  onStartWithSkill,
  onSkillsChanged,
}: SkillsAndMcpViewProps) {
  const [tab, setTab] = useState<SkillsMcpTab>('skills');

  const tabs: Array<{ id: SkillsMcpTab; label: string; icon: typeof BookOpen }> = [
    { id: 'skills', label: 'Skills', icon: BookOpen },
    { id: 'mcp', label: 'MCP Servers', icon: Puzzle },
    { id: 'approvals', label: 'Approvals', icon: ShieldAlert },
    { id: 'mcp-keys', label: 'MCP Keys', icon: KeyRound },
    { id: 'oauth-clients', label: 'OAuth Clients', icon: ShieldCheck },
  ];

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-[var(--bg-canvas)]">
      <div className="border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 pt-2 sm:px-6">
        <div
          className="mx-auto flex max-w-6xl gap-1 overflow-x-auto"
          role="tablist"
          aria-label="Skills and MCP"
        >
          {tabs.map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={tab === id}
              onClick={() => setTab(id)}
              className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-t-lg border-b-2 px-3 py-2 text-xs font-medium transition ${
                tab === id
                  ? 'border-indigo-500 text-indigo-700 dark:text-indigo-400'
                  : 'border-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
              {label}
            </button>
          ))}
        </div>
      </div>

      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {tab === 'skills' ? (
          <SkillsView
            initialData={initialData}
            projects={projects}
            activeProjectId={activeProjectId}
            onStartWithSkill={onStartWithSkill}
            onSkillsChanged={onSkillsChanged}
          />
        ) : tab === 'mcp' ? (
          <McpServersView projects={projects} />
        ) : tab === 'approvals' ? (
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
            <div className="mx-auto max-w-4xl p-4 sm:p-6">
              <McpApprovalsPanel />
            </div>
          </div>
        ) : tab === 'mcp-keys' ? (
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
            <div className="mx-auto max-w-4xl p-4 sm:p-6">
              <McpKeysPanel projects={projects} />
            </div>
          </div>
        ) : (
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
            <McpOAuthClientsPanel projects={projects} />
          </div>
        )}
      </div>
    </div>
  );
}