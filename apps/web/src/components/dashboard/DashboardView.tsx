import { useCallback, useEffect, useRef, useState } from 'react';
import { BarChart3, LayoutDashboard } from 'lucide-react';
import type { DashboardOverviewResponse, ProjectDto } from '../../api/types';
import { DashboardAnalyticsTab } from './DashboardAnalyticsTab';
import { DashboardOverviewTab } from './DashboardOverviewTab';

export type DashboardTab = 'overview' | 'analytics';

export interface DashboardViewProps {
  tab: DashboardTab;
  onChangeTab: (tab: DashboardTab) => void;
  projects: ProjectDto[];
  onNewSession: () => void;
  onOpenSession: (sessionId: string) => void;
  onOpenShipSession?: (sessionId: string) => void;
  onOpenProjectSecurity?: (projectId: string) => void;
  onOpenFleet?: () => void;
  onOpenRouting?: () => void;
  onOverviewLoaded?: (overview: DashboardOverviewResponse) => void;
  onArchiveSession?: (sessionId: string) => Promise<void>;
}

export function DashboardView({
  tab,
  onChangeTab,
  projects,
  onNewSession,
  onOpenSession,
  onOpenShipSession,
  onOpenProjectSecurity,
  onOpenFleet,
  onOpenRouting,
  onOverviewLoaded,
  onArchiveSession,
}: DashboardViewProps) {
  const [pulseVersion, setPulseVersion] = useState(0);
  const onOverviewLoadedRef = useRef(onOverviewLoaded);
  onOverviewLoadedRef.current = onOverviewLoaded;

  const handleOverviewLoaded = useCallback((data: DashboardOverviewResponse) => {
    onOverviewLoadedRef.current?.(data);
  }, []);

  useEffect(() => {
    setPulseVersion((v) => v + 1);
  }, [tab]);

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto bg-[var(--bg-canvas)] pb-6">
      {/* Sub-navigation tabs */}
      <div className="sticky top-0 z-10 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 sm:px-6">
        <div className="mx-auto flex max-w-[1440px] items-center justify-between gap-3">
          <div
            role="tablist"
            aria-label="Dashboard tabs"
            className="inline-flex rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-0.5"
          >
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'overview'}
              onClick={() => onChangeTab('overview')}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
                tab === 'overview'
                  ? 'bg-indigo-600 text-white shadow-xs'
                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              <LayoutDashboard className="h-3.5 w-3.5" />
              Overview
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'analytics'}
              onClick={() => onChangeTab('analytics')}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
                tab === 'analytics'
                  ? 'bg-indigo-600 text-white shadow-xs'
                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              <BarChart3 className="h-3.5 w-3.5" />
              Analytics
            </button>
          </div>

          <span className="hidden text-[11px] text-[var(--text-muted)] sm:inline">
            {tab === 'overview'
              ? 'Action queue & live workspace health'
              : 'Cost tiers, reliability & model performance'}
          </span>
        </div>
      </div>

      <div className="mx-auto w-full max-w-[1440px] flex-1 px-3 py-4 sm:px-6 sm:py-5">
        {tab === 'overview' ? (
          <DashboardOverviewTab
            refreshKey={pulseVersion}
            onNewSession={onNewSession}
            onOpenSession={onOpenSession}
            onOpenShipSession={onOpenShipSession}
            onOpenAnalytics={() => onChangeTab('analytics')}
            onOpenProjectSecurity={onOpenProjectSecurity}
            onOpenFleet={onOpenFleet}
            onOpenRouting={onOpenRouting}
            onOverviewLoaded={handleOverviewLoaded}
            onArchiveSession={onArchiveSession}
          />
        ) : (
          <DashboardAnalyticsTab projects={projects} />
        )}
      </div>
    </div>
  );
}
