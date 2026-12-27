import { useEffect, useRef, useState } from 'react';
import {
  Activity,
  BarChart3,
  Bell,
  BellOff,
  BookOpen,
  Brain,
  Clock,
  FolderGit2,
  GitBranch,
  LayoutDashboard,
  Loader2,
  Menu,
  Moon,
  MoreHorizontal,
  PanelRight,
  Rocket,
  Server,
  SlidersHorizontal,
  Sun,
  XCircle,
} from 'lucide-react';
import type { ProjectDto, RepoDto, SessionDto, ShipRunDto, WorkHoursOverride } from '../api/types';
import type { PushState } from '../hooks/usePushNotifications';
import type { StreamConnectionState } from '../hooks/useSessionStream';
import type { ThemeMode } from '../hooks/useTheme';
import { isActiveShipRunStatus, summarizeShipStage } from '../utils/ship';
import { ProjectIcon } from './ProjectIcon';

export type WorkspaceView =
  | 'dashboard'
  | 'chat'
  | 'project'
  | 'repos'
  | 'routing'
  | 'skills'
  | 'memories'
  | 'fleet'
  | 'benchmarks'
  | 'settings';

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
  shipRun?: ShipRunDto | null;
  onOpenShipDrawer?: () => void;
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
  shipRun = null,
  onOpenShipDrawer,
}: TopBarProps) {
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const mobileMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!mobileMenuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (mobileMenuRef.current && !mobileMenuRef.current.contains(e.target as Node)) {
        setMobileMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMobileMenuOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [mobileMenuOpen]);

  const isLive =
    streamConnection === 'connected' || (activeView !== 'chat' && serverHealthy);

  const headerTitle =
    activeView === 'dashboard'
      ? 'Dashboard'
      : activeView === 'benchmarks'
      ? 'Benchmarks'
      : activeView === 'fleet'
        ? 'Fleet & Strata'
      : activeView === 'routing'
      ? 'Routing & Quota Console'
      : activeView === 'skills'
        ? 'Skills & Workflows'
        : activeView === 'memories'
          ? 'Persistent Memory'
          : activeView === 'repos'
            ? 'Shared Repository Registry'
            : activeView === 'project' && project
              ? project.name
              : session
                ? session.title
                : 'AgentMesh v3';

  const pushLabel =
    pushState === 'subscribed'
      ? 'Notifications On'
      : pushState === 'disabled_server'
        ? 'Push Unconfigured'
        : pushState === 'unsupported'
          ? 'Push Unsupported'
          : pushState === 'denied'
            ? 'Notifications Blocked'
            : 'Enable Notifications';

  return (
    <header className="safe-top sticky top-0 z-20 shrink-0 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]/95 backdrop-blur">
      <div className="flex h-14 items-center justify-between gap-2 px-2.5 sm:px-4">
        {/* Left: Menu + Context Title */}
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <button
            type="button"
            onClick={onToggleSidebar}
            className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl text-[var(--text-secondary)] transition hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] sm:h-9 sm:w-9"
            aria-label="Toggle sessions sidebar"
            title="Projects & Sessions"
          >
            <Menu className="h-5 w-5" />
          </button>

          <div className="min-w-0 flex-1">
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
              <div className="flex min-w-0 items-center gap-1.5 text-[11px] text-[var(--text-muted)] sm:gap-2">
                {project && onOpenProject && (
                  <button
                    type="button"
                    onClick={() => onOpenProject(project.id)}
                    className="inline-flex min-w-0 items-center gap-1 rounded px-1 py-0.5 font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
                  >
                    <ProjectIcon icon={project.icon} color={project.color} className="h-3 w-3 shrink-0" />
                    <span className="max-w-[96px] truncate sm:max-w-[140px]">{project.name}</span>
                  </button>
                )}
                {repo ? (
                  <span className="min-w-0 truncate font-medium">{repo.name}</span>
                ) : (
                  <span className="min-w-0 truncate italic">Scratch workspace</span>
                )}
                {session.branchName && (
                  <span className="hidden items-center gap-1 truncate font-mono sm:inline-flex">
                    <GitBranch className="h-3 w-3 shrink-0" />
                    {session.branchName}
                  </span>
                )}
              </div>
            )}
          </div>
        </div>

        {/* Right: Desktop inline controls + Mobile Quick Controls + Primary context action */}
        <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
          {/* Desktop / Tablet Inline Controls */}
          <div className="hidden items-center gap-1.5 sm:flex sm:gap-2">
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
                          ? 'bg-emerald-500/20 text-emerald-700 dark:text-emerald-400'
                          : opt.value === 'force_off'
                            ? 'bg-amber-500/20 text-amber-800 dark:text-amber-400'
                            : 'bg-indigo-500/20 text-indigo-700 dark:text-indigo-400'
                        : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>

            {/* Dashboard Toggle */}
            <button
              type="button"
              onClick={() => onChangeView('dashboard')}
              className={`inline-flex h-9 items-center gap-1.5 rounded-xl border px-2.5 text-xs font-medium transition ${
                activeView === 'dashboard'
                  ? 'border-indigo-500/50 bg-indigo-500/15 text-indigo-700 dark:text-indigo-400'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
              title="Dashboard"
            >
              <LayoutDashboard className="h-3.5 w-3.5" />
              <span className="hidden md:inline">Dashboard</span>
            </button>

            {/* Skills Viewer Toggle */}
            <button
              type="button"
              onClick={() => onChangeView(activeView === 'skills' ? 'chat' : 'skills')}
              className={`inline-flex h-9 items-center gap-1.5 rounded-xl border px-2.5 text-xs font-medium transition ${
                activeView === 'skills'
                  ? 'border-indigo-500/50 bg-indigo-500/15 text-indigo-700 dark:text-indigo-400'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
              title="Skills & Workflows"
            >
              <BookOpen className="h-3.5 w-3.5" />
              <span className="hidden md:inline">Skills</span>
            </button>

            {/* Memory Viewer Toggle */}
            <button
              type="button"
              onClick={() => onChangeView(activeView === 'memories' ? 'chat' : 'memories')}
              className={`inline-flex h-9 items-center gap-1.5 rounded-xl border px-2.5 text-xs font-medium transition ${
                activeView === 'memories'
                  ? 'border-violet-500/50 bg-violet-500/15 text-violet-700 dark:text-violet-400'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
              title="Persistent Memory"
            >
              <Brain className="h-3.5 w-3.5" />
              <span className="hidden md:inline">Memory</span>
            </button>

            {/* Fleet & Strata Toggle */}
            <button
              type="button"
              onClick={() => onChangeView(activeView === 'fleet' ? 'chat' : 'fleet')}
              className={`inline-flex h-9 items-center gap-1.5 rounded-xl border px-2.5 text-xs font-medium transition ${
                activeView === 'fleet'
                  ? 'border-cyan-500/50 bg-cyan-500/15 text-cyan-700 dark:text-cyan-400'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
              title="Fleet & Strata"
            >
              <Server className="h-3.5 w-3.5" />
              <span className="hidden md:inline">Fleet</span>
            </button>

            {/* Benchmarks Toggle */}
            <button
              type="button"
              onClick={() => onChangeView(activeView === 'benchmarks' ? 'chat' : 'benchmarks')}
              className={`relative inline-flex h-9 items-center gap-1.5 rounded-xl border px-2.5 text-xs font-medium transition ${
                activeView === 'benchmarks'
                  ? 'border-indigo-500/50 bg-indigo-500/15 text-indigo-700 dark:text-indigo-400'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
              title="Benchmarks"
            >
              <BarChart3 className="h-3.5 w-3.5" />
              <span className="hidden md:inline">Benchmarks</span>
            </button>

            {/* Routing & Quota Console Toggle */}
            <button
              type="button"
              onClick={() => onChangeView(activeView === 'routing' ? 'chat' : 'routing')}
              className={`relative inline-flex h-9 items-center gap-1.5 rounded-xl border px-2.5 text-xs font-medium transition ${
                activeView === 'routing'
                  ? 'border-indigo-500/50 bg-indigo-500/15 text-indigo-700 dark:text-indigo-400'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
              title="Routing & Quota Console"
            >
              <SlidersHorizontal className="h-3.5 w-3.5" />
              <span className="hidden md:inline">Routing</span>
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
                  ? 'border-emerald-600/40 dark:border-emerald-500/40 bg-emerald-500/15 text-emerald-700 dark:text-emerald-400'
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
          </div>

          {/* Mobile Quick Controls Popover */}
          <div className="relative sm:hidden" ref={mobileMenuRef}>
            <button
              type="button"
              onClick={() => setMobileMenuOpen((prev) => !prev)}
              aria-label="Open quick controls"
              aria-expanded={mobileMenuOpen}
              title="Quick Controls"
              className={`relative inline-flex h-9 w-9 items-center justify-center rounded-xl border transition ${
                mobileMenuOpen
                  ? 'border-indigo-500/50 bg-indigo-500/15 text-indigo-700 dark:text-indigo-400'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              <MoreHorizontal className="h-4 w-4" />
              {degradedProviderCount > 0 && (
                <span className="absolute right-1.5 top-1.5 h-2 w-2 rounded-full bg-amber-500" />
              )}
            </button>

            {mobileMenuOpen && (
              <div className="absolute right-0 top-full z-40 mt-2 w-64 max-w-[calc(100vw-1rem)] rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-2 shadow-2xl">
                <div className="space-y-1 border-b border-[var(--border-subtle)] pb-2">
                  <button
                    type="button"
                    onClick={() => {
                      setMobileMenuOpen(false);
                      onChangeView(activeView === 'skills' ? 'chat' : 'skills');
                    }}
                    className={`flex w-full items-center justify-between rounded-xl px-2.5 py-2 text-xs font-medium ${
                      activeView === 'skills'
                        ? 'bg-indigo-500/15 text-indigo-700 dark:text-indigo-400'
                        : 'text-[var(--text-primary)] hover:bg-[var(--bg-elevated)]'
                    }`}
                  >
                    <span className="flex items-center gap-2">
                      <BookOpen className="h-4 w-4 text-indigo-700 dark:text-indigo-400" />
                      <span>Skills &amp; Workflows</span>
                    </span>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setMobileMenuOpen(false);
                      onChangeView(activeView === 'memories' ? 'chat' : 'memories');
                    }}
                    className={`flex w-full items-center justify-between rounded-xl px-2.5 py-2 text-xs font-medium ${
                      activeView === 'memories'
                        ? 'bg-violet-500/15 text-violet-700 dark:text-violet-400'
                        : 'text-[var(--text-primary)] hover:bg-[var(--bg-elevated)]'
                    }`}
                  >
                    <span className="flex items-center gap-2">
                      <Brain className="h-4 w-4 text-violet-700 dark:text-violet-400" />
                      <span>Persistent Memory</span>
                    </span>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setMobileMenuOpen(false);
                      onChangeView(activeView === 'routing' ? 'chat' : 'routing');
                    }}
                    className={`flex w-full items-center justify-between rounded-xl px-2.5 py-2 text-xs font-medium ${
                      activeView === 'routing'
                        ? 'bg-indigo-500/15 text-indigo-700 dark:text-indigo-400'
                        : 'text-[var(--text-primary)] hover:bg-[var(--bg-elevated)]'
                    }`}
                  >
                    <span className="flex items-center gap-2">
                      <SlidersHorizontal className="h-4 w-4 text-indigo-700 dark:text-indigo-400" />
                      <span>Routing &amp; Quotas</span>
                    </span>
                    {degradedProviderCount > 0 && (
                      <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-amber-500 px-1 text-[10px] font-bold text-black">
                        {degradedProviderCount}
                      </span>
                    )}
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setMobileMenuOpen(false);
                      onChangeView(activeView === 'repos' ? 'chat' : 'repos');
                    }}
                    className={`flex w-full items-center justify-between rounded-xl px-2.5 py-2 text-xs font-medium ${
                      activeView === 'repos'
                        ? 'bg-indigo-500/15 text-indigo-700 dark:text-indigo-400'
                        : 'text-[var(--text-primary)] hover:bg-[var(--bg-elevated)]'
                    }`}
                  >
                    <span className="flex items-center gap-2">
                      <FolderGit2 className="h-4 w-4 text-indigo-700 dark:text-indigo-400" />
                      <span>Repositories</span>
                    </span>
                  </button>
                </div>

                <div className="border-b border-[var(--border-subtle)] px-2 py-2">
                  <div className="mb-1.5 flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                    <Clock className="h-3 w-3" />
                    <span>Work Hours Override</span>
                  </div>
                  <div className="grid grid-cols-3 gap-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-0.5">
                    {WORK_HOURS_OPTIONS.map((opt) => {
                      const active = workHoursOverride === opt.value;
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          disabled={workHoursBusy}
                          onClick={() => onChangeWorkHours(opt.value)}
                          className={`rounded-lg py-1.5 text-[11px] font-medium transition ${
                            active
                              ? opt.value === 'force_on'
                                ? 'bg-emerald-500/20 text-emerald-700 dark:text-emerald-400'
                                : opt.value === 'force_off'
                                  ? 'bg-amber-500/20 text-amber-800 dark:text-amber-400'
                                  : 'bg-indigo-500/20 text-indigo-700 dark:text-indigo-400'
                              : 'text-[var(--text-secondary)]'
                          }`}
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="space-y-1 pt-2">
                  <button
                    type="button"
                    disabled={
                      pushBusy || pushState === 'unsupported' || pushState === 'disabled_server'
                    }
                    onClick={() => {
                      onTogglePush();
                      setMobileMenuOpen(false);
                    }}
                    className="flex w-full items-center justify-between rounded-xl px-2.5 py-2 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-elevated)] disabled:opacity-45"
                  >
                    <span className="flex items-center gap-2">
                      {pushState === 'subscribed' ? (
                        <Bell className="h-4 w-4 text-emerald-700 dark:text-emerald-400" />
                      ) : (
                        <BellOff className="h-4 w-4 text-[var(--text-secondary)]" />
                      )}
                      <span>{pushLabel}</span>
                    </span>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      onToggleTheme();
                      setMobileMenuOpen(false);
                    }}
                    className="flex w-full items-center justify-between rounded-xl px-2.5 py-2 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-elevated)]"
                  >
                    <span className="flex items-center gap-2">
                      {theme === 'dark' ? (
                        <Sun className="h-4 w-4 text-amber-800 dark:text-amber-400" />
                      ) : (
                        <Moon className="h-4 w-4 text-indigo-700 dark:text-indigo-400" />
                      )}
                      <span>{theme === 'dark' ? 'Switch to Light Mode' : 'Switch to Dark Mode'}</span>
                    </span>
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* Live Ship Stage Pill */}
          {activeView === 'chat' &&
            session &&
            shipRun &&
            (isActiveShipRunStatus(shipRun.status) || shipRun.status === 'failed') &&
            (() => {
              const stage = summarizeShipStage(shipRun);
              const toneClasses =
                stage.tone === 'rose'
                  ? 'border-rose-600/45 dark:border-rose-500/45 bg-rose-500/15 text-rose-700 dark:text-rose-400 hover:bg-rose-500/25'
                  : stage.tone === 'amber'
                    ? 'border-amber-600/45 dark:border-amber-500/45 bg-amber-500/15 text-amber-800 dark:text-amber-300 hover:bg-amber-500/25'
                    : stage.tone === 'emerald'
                      ? 'border-emerald-600/45 dark:border-emerald-500/45 bg-emerald-500/15 text-emerald-700 dark:text-emerald-400 hover:bg-emerald-500/25'
                      : 'border-indigo-600/45 dark:border-indigo-500/45 bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 hover:bg-indigo-500/25';
              return (
                <button
                  type="button"
                  onClick={() => onOpenShipDrawer?.()}
                  data-testid="topbar-ship-pill"
                  title={stage.detail ? `${stage.summary} — ${stage.detail}` : stage.summary}
                  className={`inline-flex h-9 max-w-[180px] items-center gap-1.5 rounded-xl border px-2.5 text-xs font-medium transition sm:max-w-[260px] ${toneClasses}`}
                >
                  {stage.spinning ? (
                    <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                  ) : stage.tone === 'rose' ? (
                    <XCircle className="h-3.5 w-3.5 shrink-0" />
                  ) : (
                    <Rocket className="h-3.5 w-3.5 shrink-0" />
                  )}
                  <span className="truncate">{stage.summary}</span>
                  {stage.detail && (
                    <span className="hidden truncate text-[10px] opacity-80 md:inline">
                      · {stage.detail}
                    </span>
                  )}
                </button>
              );
            })()}

          {/* Right Drawer Toggle (Spec / Changes / Ship) */}
          {activeView === 'chat' && session && (
            <button
              type="button"
              onClick={onToggleRightDrawer}
              className={`inline-flex h-9 items-center gap-1.5 rounded-xl border px-2.5 text-xs font-medium transition ${
                rightDrawerOpen
                  ? 'border-indigo-500/50 bg-indigo-500/15 text-indigo-700 dark:text-indigo-400'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
              title="Toggle Spec / Changes / Ship panel"
              aria-label="Toggle Spec / Changes / Ship panel"
            >
              <PanelRight className="h-4 w-4" />
              <span className="hidden lg:inline">Inspect</span>
            </button>
          )}

          {activeView !== 'chat' && (
            <button
              type="button"
              onClick={() => onChangeView('chat')}
              className="inline-flex h-9 items-center gap-1.5 rounded-xl bg-indigo-600 px-2.5 text-xs font-medium text-white transition hover:bg-indigo-500 sm:px-3"
            >
              <Activity className="h-3.5 w-3.5 shrink-0" />
              <span>
                <span className="hidden sm:inline">Back to </span>Chat
              </span>
            </button>
          )}
        </div>
      </div>
    </header>
  );
}
