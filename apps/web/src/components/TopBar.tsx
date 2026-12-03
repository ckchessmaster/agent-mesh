import {
  Activity,
  Bell,
  BellOff,
  BookOpen,
  Clock,
  GitBranch,
  Menu,
  Moon,
  PanelRight,
  SlidersHorizontal,
  Sun,
} from 'lucide-react';
import type { ProjectDto, RepoDto, SessionDto, WorkHoursOverride } from '../api/types';
import type { PushState } from '../hooks/usePushNotifications';
import type { StreamConnectionState } from '../hooks/useSessionStream';
import type { ThemeMode } from '../hooks/useTheme';
import { ProjectIcon } from './ProjectIcon';

export type WorkspaceView = 'chat' | 'project' | 'repos' | 'routing' | 'skills';

export interface TopBarProps {
  activeView: WorkspaceView;
  onChangeView: (view: WorkspaceView) => void;
  session: SessionDto | null;
  project?: ProjectDto | null;
  onOpenProject?: (projectId: string) => void;
  repo: RepoDto | null;
  serverHealthy: boolean;
  streamConnection: StreamConnectionState;
  workHoursOverride: WorkHoursOverride;
  workHoursBusy: boolean;
  onChangeWorkHours: (override: WorkHoursOverride) => void;
  degradedProviderCount: number;
  pushState: PushState;
  pushBusy: boolean;
  onTogglePush: () => void;
  theme: ThemeMode;
  onToggleTheme: () => void;
  onToggleSidebar: () => void;
  rightDrawerOpen: boolean;
  onToggleRightDrawer: () => void;
}

const WORK_HOURS_OPTIONS: Array<{ value: WorkHoursOverride; label: string; title: string }> = [
  { value: 'auto', label: 'Auto', title: 'Use scheduled work-hours windows' },
  { value: 'force_on', label: 'On', title: 'Force work-hours providers ON now' },
  { value: 'force_off', label: 'Off', title: 'Force work-hours providers OFF now' },
];

export function TopBar({
  activeView,
  onChangeView,
  session,
  project = null,
  onOpenProject,
  repo,
  serverHealthy,
  streamConnection,
  workHoursOverride,
  workHoursBusy,
  onChangeWorkHours,
  degradedProviderCount,
  pushState,
  pushBusy,
  onTogglePush,
  theme,
  onToggleTheme,
  onToggleSidebar,
  rightDrawerOpen,
  onToggleRightDrawer,
}: TopBarProps) {
  const isLive =
    streamConnection === 'connected' || (activeView !== 'chat' && serverHealthy);

  const headerTitle =
    activeView === 'routing'
      ? 'Routing & Quota Console'
      : activeView === 'skills'
        ? 'Skills & Workflows'
        : activeView === 'repos'
          ? 'Shared Repository Registry'
          : activeView === 'project' && project
            ? project.name
            : session
              ? session.title
              : 'AgentMesh v3';

  return (
    <header className="safe-top sticky top-0 z-20 flex h-14 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]/95 px-2.5 backdrop-blur sm:px-4">
      {/* Left: Menu + Context Title */}
      <div className="flex min-w-0 items-center gap-2">
        <button
          type="button"
          onClick={onToggleSidebar}
          className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl text-[var(--text-secondary)] transition hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
          aria-label="Toggle sessions sidebar"
          title="Projects & Sessions"
        >
          <Menu className="h-5 w-5" />
        </button>

        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span
              className={`h-2 w-2 shrink-0 rounded-full ${
                !serverHealthy
                  ? 'bg-rose-500'
                  : session?.status === 'running'
                    ? 'animate-pulse bg-emerald-400'
                    : isLive
                      ? 'bg-emerald-500'
                      : 'bg-amber-400'
              }`}
              title={
                !serverHealthy
                  ? 'Server offline'
                  : session?.status === 'running'
                    ? 'Runner executing turn'
                    : `Stream: ${streamConnection}`
              }
            />
            <h1 className="truncate text-sm font-semibold text-[var(--text-primary)]">
              {headerTitle}
            </h1>
          </div>

          {activeView === 'chat' && session && (
            <div className="flex items-center gap-2 text-[11px] text-[var(--text-muted)]">
              {project && onOpenProject && (
                <button
                  type="button"
                  onClick={() => onOpenProject(project.id)}
                  className="inline-flex items-center gap-1 rounded px-1 py-0.2 font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
                >
                  <ProjectIcon icon={project.icon} color={project.color} className="h-3 w-3" />
                  <span className="max-w-[110px] truncate">{project.name}</span>
                </button>
              )}
              {repo ? (
                <span className="truncate font-medium">{repo.name}</span>
              ) : (
                <span className="truncate italic">Scratch workspace</span>
              )}
              {session.branchName && (
                <span className="hidden items-center gap-1 truncate font-mono sm:inline-flex">
                  <GitBranch className="h-3 w-3" />
                  {session.branchName}
                </span>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Right: Work Hours Quick Toggle + Routing Console + Push + Theme + Right Drawer */}
      <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
        {/* Work Hours Quick Toggle */}
        <div
          className="inline-flex items-center rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-0.5"
          role="group"
          aria-label="Work Hours Override"
        >
          <span
            className="hidden items-center gap-1 px-1.5 text-[11px] font-medium text-[var(--text-muted)] md:inline-flex"
            title="Work-hours schedule override (e.g. Copilot Mon–Fri)"
          >
            <Clock className="h-3 w-3" />
            Work
          </span>
          {WORK_HOURS_OPTIONS.map((opt) => {
            const active = workHoursOverride === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                disabled={workHoursBusy}
                onClick={() => onChangeWorkHours(opt.value)}
                title={opt.title}
                className={`rounded-lg px-2 py-1 text-[11px] font-medium transition ${
                  active
                    ? opt.value === 'force_on'
                      ? 'bg-emerald-500/20 text-emerald-400'
                      : opt.value === 'force_off'
                        ? 'bg-amber-500/20 text-amber-400'
                        : 'bg-indigo-500/20 text-indigo-400'
                    : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                }`}
              >
                {opt.label}
              </button>
            );
          })}
        </div>

        {/* Skills Viewer Toggle */}
        <button
          type="button"
          onClick={() => onChangeView(activeView === 'skills' ? 'chat' : 'skills')}
          className={`inline-flex h-9 items-center gap-1.5 rounded-xl border px-2.5 text-xs font-medium transition ${
            activeView === 'skills'
              ? 'border-indigo-500/50 bg-indigo-500/15 text-indigo-400'
              : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
          }`}
          title="Skills & Workflows"
        >
          <BookOpen className="h-3.5 w-3.5" />
          <span className="hidden sm:inline">Skills</span>
        </button>

        {/* Routing & Quota Console Toggle */}
        <button
          type="button"
          onClick={() => onChangeView(activeView === 'routing' ? 'chat' : 'routing')}
          className={`relative inline-flex h-9 items-center gap-1.5 rounded-xl border px-2.5 text-xs font-medium transition ${
            activeView === 'routing'
              ? 'border-indigo-500/50 bg-indigo-500/15 text-indigo-400'
              : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
          }`}
          title="Routing & Quota Console"
        >
          <SlidersHorizontal className="h-3.5 w-3.5" />
          <span className="hidden sm:inline">Routing</span>
          {degradedProviderCount > 0 && (
            <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-amber-500 px-1 text-[10px] font-bold text-black">
              {degradedProviderCount}
            </span>
          )}
        </button>

        {/* Push Notifications Bell */}
        <button
          type="button"
          disabled={pushBusy || pushState === 'unsupported' || pushState === 'disabled_server'}
          onClick={onTogglePush}
          className={`inline-flex h-9 w-9 items-center justify-center rounded-xl border transition ${
            pushState === 'subscribed'
              ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-400'
              : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-40'
          }`}
          title={
            pushState === 'subscribed'
              ? 'Push notifications enabled (click to disable)'
              : pushState === 'disabled_server'
                ? 'Web Push VAPID keys not configured on server'
                : pushState === 'unsupported'
                  ? 'Push notifications unsupported in this browser'
                  : pushState === 'denied'
                    ? 'Notifications blocked by browser'
                    : 'Enable push notifications'
          }
          aria-label="Toggle push notifications"
        >
          {pushState === 'subscribed' ? (
            <Bell className="h-4 w-4" />
          ) : (
            <BellOff className="h-4 w-4" />
          )}
        </button>

        {/* Theme Toggle */}
        <button
          type="button"
          onClick={onToggleTheme}
          className="inline-flex h-9 w-9 items-center justify-center rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] transition hover:text-[var(--text-primary)]"
          title={`Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`}
          aria-label="Toggle theme"
        >
          {theme === 'dark' ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
        </button>

        {/* Right Drawer Toggle (Spec / Changes / Ship) */}
        {activeView === 'chat' && session && (
          <button
            type="button"
            onClick={onToggleRightDrawer}
            className={`inline-flex h-9 items-center gap-1.5 rounded-xl border px-2.5 text-xs font-medium transition ${
              rightDrawerOpen
                ? 'border-indigo-500/50 bg-indigo-500/15 text-indigo-400'
                : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
            }`}
            title="Toggle Spec / Changes / Ship panel"
          >
            <PanelRight className="h-4 w-4" />
            <span className="hidden lg:inline">Inspect</span>
          </button>
        )}

        {activeView === 'routing' && (
          <button
            type="button"
            onClick={() => onChangeView('chat')}
            className="inline-flex h-9 items-center gap-1.5 rounded-xl bg-indigo-600 px-3 text-xs font-medium text-white transition hover:bg-indigo-500"
          >
            <Activity className="h-3.5 w-3.5" />
            <span>Back to Chat</span>
          </button>
        )}
      </div>
    </header>
  );
}
