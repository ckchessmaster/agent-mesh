import { BarChart3, LayoutDashboard, Menu, MessageSquare } from 'lucide-react';
import type { WorkspaceView } from './TopBar';
import type { DashboardTab } from './dashboard/DashboardView';

export interface MobileBottomNavProps {
  activeView: WorkspaceView;
  dashboardTab: DashboardTab;
  needsInputCount?: number;
  onSelectOverview: () => void;
  onSelectAnalytics: () => void;
  onSelectChats: () => void;
  onOpenMore: () => void;
}

export function MobileBottomNav({
  activeView,
  dashboardTab,
  needsInputCount = 0,
  onSelectOverview,
  onSelectAnalytics,
  onSelectChats,
  onOpenMore,
}: MobileBottomNavProps) {
  const isOverview = activeView === 'dashboard' && dashboardTab === 'overview';
  const isAnalytics = activeView === 'dashboard' && dashboardTab === 'analytics';
  const isChats = activeView === 'chat';

  const itemClass = (active: boolean) =>
    `relative flex flex-1 flex-col items-center justify-center gap-0.5 py-2 text-[10px] font-medium transition ${
      active
        ? 'text-indigo-700 dark:text-indigo-400'
        : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
    }`;

  return (
    <nav
      aria-label="Mobile navigation"
      data-testid="mobile-bottom-nav"
      className="safe-bottom fixed inset-x-0 bottom-0 z-30 flex items-stretch border-t border-[var(--border-subtle)] bg-[var(--bg-surface)]/95 backdrop-blur lg:hidden"
    >
      <button
        type="button"
        onClick={onSelectOverview}
        aria-current={isOverview ? 'page' : undefined}
        className={itemClass(isOverview)}
      >
        <span className="relative">
          <LayoutDashboard className="h-5 w-5" />
          {needsInputCount > 0 && (
            <span className="absolute -right-2 -top-1 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-amber-500 px-1 text-[9px] font-bold text-black">
              {needsInputCount > 9 ? '9+' : needsInputCount}
            </span>
          )}
        </span>
        <span>Overview</span>
      </button>

      <button
        type="button"
        onClick={onSelectAnalytics}
        aria-current={isAnalytics ? 'page' : undefined}
        className={itemClass(isAnalytics)}
      >
        <BarChart3 className="h-5 w-5" />
        <span>Analytics</span>
      </button>

      <button
        type="button"
        onClick={onSelectChats}
        aria-current={isChats ? 'page' : undefined}
        className={itemClass(isChats)}
      >
        <MessageSquare className="h-5 w-5" />
        <span>Chats</span>
      </button>

      <button
        type="button"
        onClick={onOpenMore}
        className={itemClass(false)}
        aria-label="Open more navigation"
      >
        <Menu className="h-5 w-5" />
        <span>More</span>
      </button>
    </nav>
  );
}
