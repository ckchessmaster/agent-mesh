import { useState } from 'react';
import { BookOpen, KeyRound, Puzzle, ShieldCheck } from 'lucide-react';
import type { ProjectDto, SkillInfo, SkillsListResponse } from '../api/types';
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

type SkillsMcpTab = 'skills' | 'mcp' | 'mcp-keys' | 'oauth-clients';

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
    { id: 'mcp-keys', label: 'MCP Keys', icon: KeyRound },
    { id: 'oauth-clients', label: 'OAuth Clients', icon: ShieldCheck },
  ];

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-[var(--bg-canvas)]">
      <div className="border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 pt-2 sm:px-6">
        <div className="mx-auto flex max-w-6xl gap-1" role="tablist" aria-label="Skills and MCP">
          {tabs.map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={tab === id}
              onClick={() => setTab(id)}
              className={`inline-flex items-center gap-1.5 rounded-t-lg border-b-2 px-3 py-2 text-xs font-medium transition ${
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
        ) : tab === 'mcp-keys' ? (
          <McpKeysPanel projects={projects} />
        ) : (
          <McpOAuthClientsPanel projects={projects} />
        )}
      </div>
    </div>
  );
}