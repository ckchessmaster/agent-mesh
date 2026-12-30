import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  normalizeSessionMode,
  type Attachment,
  type ProjectContextSelection,
  type RoutingTier,
  type RunnerTurnEvent,
  type SessionContextUsage,
  type SessionMode,
  type ShipPolicyMode,
} from '@agentmesh/shared';
import { AlertCircle, X } from 'lucide-react';
import { apiClient } from './api/client';
import type {
  CreateSessionInput,
  DiffResultDto,
  GitHubPatDto,
  MessageDto,
  ProjectDetailResponse,
  ProjectDto,
  ProviderAccountDto,
  ProviderStatusItem,
  RepoDto,
  RoutingPolicyDto,
  RunnerDto,
  RunnerReleaseInfo,
  RunnerStartupStatus,
  RunnerTokenDto,
  RetryShipInput,
  SessionArtifactDto,
  SessionDto,
  ShipRunDto,
  ShipStatusResponse,
  SkillInfo,
  StartShipInput,
  StrataControlInput,
  TriggerRunnerUpdateInput,
  UpdateProjectInput,
  UpdateRunnerStrataConfigInput,
  WorkHoursOverride,
} from './api/types';
import { AuthProvider, useAuth } from './auth/AuthProvider';
import { ChatView } from './components/ChatView';
import { Composer } from './components/Composer';
import { DashboardView, type DashboardTab } from './components/dashboard/DashboardView';
import { MemoriesView } from './components/MemoriesView';
import { MobileBottomNav } from './components/MobileBottomNav';
import { NewSessionModal } from './components/NewSessionModal';
import { ProjectDashboard, type ProjectDashboardTab } from './components/ProjectDashboard';
import { ProjectModal } from './components/ProjectModal';
import { RepoModal } from './components/RepoModal';
import { ReposView } from './components/ReposView';
import { FleetView } from './components/FleetView';
import { RoutingConsole } from './components/RoutingConsole';
import { SideDrawer, type DrawerTab } from './components/SideDrawer';
import { Sidebar } from './components/Sidebar';
import { SkillsAndMcpView } from './components/SkillsAndMcpView';
import { TopBar, type WorkspaceView } from './components/TopBar';
import { UpdateToast } from './components/UpdateToast';
import { BenchmarksView } from './components/benchmarks/BenchmarksView';
import { SettingsView } from './components/SettingsView';
import { useAppUpdate } from './hooks/useAppUpdate';
import { usePushNotifications } from './hooks/usePushNotifications';
import { useSessionStream } from './hooks/useSessionStream';
import { useTheme } from './hooks/useTheme';
import { mergeSessionContextUsage } from './utils/context-usage';

export function providerToFallbackStatus(provider: ProviderAccountDto): ProviderStatusItem {
  const effectiveHealthState = !provider.enabled
    ? 'disabled'
    : provider.healthState === 'cooldown' &&
        provider.cooldownUntil &&
        new Date(provider.cooldownUntil).getTime() <= Date.now()
      ? 'healthy'
      : provider.healthState;

  return {
    provider,
    effectiveHealthState,
    inCooldown:
      provider.healthState === 'cooldown' &&
      Boolean(provider.cooldownUntil && new Date(provider.cooldownUntil).getTime() > Date.now()),
    consecutive503Count: 0,
    eligible: provider.enabled && effectiveHealthState !== 'disabled',
    schedule: {
      eligible: true,
      reason: 'Status check unavailable; showing saved provider record',
      nextChangeAt: null,
    },
    quota: {
      softCapped: false,
      dailyTurns: 0,
      weeklyTurns: 0,
      dailyTurnSoftCap: provider.quotaConfigJson?.dailyTurnSoftCap,
      weeklyTurnSoftCap: provider.quotaConfigJson?.weeklyTurnSoftCap,
      manualRemainingPct: provider.quotaConfigJson?.manualRemainingPct,
    },
    usage: {
      providerId: provider.id,
      dailyTurns: 0,
      weeklyTurns: 0,
      dailyInputTokens: 0,
      dailyOutputTokens: 0,
      weeklyInputTokens: 0,
      weeklyOutputTokens: 0,
      dailyCostUsd: 0,
      weeklyCostUsd: 0,
      dailyFailovers: 0,
      weeklyFailovers: 0,
    },
    openRouterBalance: null,
    providerQuota: null,
  };
}

/**
 * Rebuilds ship status state from a live `ship_updated` SSE event. The
 * server-resolved `effectivePolicy` (global retry limits from GET /ship) is
 * preserved so in-progress transitions never drop it and fall back to the
 * hardcoded SideDrawer defaults.
 */
export function applyShipUpdatedEvent(
  prev: ShipStatusResponse | null,
  ev: Extract<RunnerTurnEvent, { type: 'ship_updated' }>,
): ShipStatusResponse {
  const baseRun = prev?.shipRun;
  const nextRun = {
    id: ev.shipRunId,
    sessionId: ev.sessionId,
    branchName: baseRun?.branchName ?? '',
    status: ev.status,
    prNumber: ev.prNumber ?? baseRun?.prNumber ?? null,
    prUrl: ev.prUrl ?? baseRun?.prUrl ?? null,
    ciStatus: ev.ciStatus ?? baseRun?.ciStatus ?? 'unknown',
    ciFixAttempts: ev.ciFixAttempts ?? baseRun?.ciFixAttempts ?? 0,
    reviewFixAttempts: ev.reviewFixAttempts ?? baseRun?.reviewFixAttempts ?? 0,
    releaseTag: ev.releaseTag ?? baseRun?.releaseTag ?? null,
    releaseUrl: ev.releaseUrl ?? baseRun?.releaseUrl ?? null,
    pipelineDetails:
      ev.pipelineDetails !== undefined ? ev.pipelineDetails : (baseRun?.pipelineDetails ?? null),
    lastError: ev.error ?? null,
    mergedAt: baseRun?.mergedAt ?? null,
    updatedAt: ev.timestamp,
  };
  return {
    shipRun: nextRun,
    history: prev?.history ?? [],
    effectivePolicy: prev?.effectivePolicy,
  };
}

/**
 * Decides whether a `ship_updated` SSE event should trigger the coalesced
 * refetch pair (`GET /ship` + `GET /sessions/:id`). Refetches only when the
 * event transitions `(shipRunId, status)` into a milestone status
 * (`releasing` / `completed` / `failed` / `cancelled`); repeated progress-only
 * events with the same status never re-trigger it, so a burst of `releasing`
 * updates during a release workflow produces at most one refetch pair.
 */
export function shouldRefetchOnShipUpdated(
  prev: { shipRunId: string; status: string } | null,
  ev: { shipRunId: string; status: string },
): boolean {
  if (
    ev.status !== 'releasing' &&
    ev.status !== 'completed' &&
    ev.status !== 'failed' &&
    ev.status !== 'cancelled'
  ) {
    return false;
  }
  if (!prev) return true;
  return prev.shipRunId !== ev.shipRunId || prev.status !== ev.status;
}

/**
 * Splices a freshly returned ship run into ship status state (start / retry /
 * skip-review mutations), deduplicating history and preserving the
 * server-resolved `effectivePolicy` so retry limits stay live.
 */
export function withUpdatedShipRun(
  prev: ShipStatusResponse | null,
  run: ShipRunDto,
): ShipStatusResponse {
  return {
    shipRun: run,
    history: [run, ...(prev?.history.filter((h) => h.id !== run.id) ?? [])],
    effectivePolicy: prev?.effectivePolicy,
  };
}

function readInitialUrlState(): {
  sessionId: string | null;
  projectId: string | null;
  view: WorkspaceView;
  dashboardTab: DashboardTab;
} {
  if (typeof window === 'undefined') {
    return { sessionId: null, projectId: null, view: 'dashboard', dashboardTab: 'overview' };
  }
  const params = new URLSearchParams(window.location.search);
  const rawView = params.get('view');
  const rawTab = params.get('tab');
  const dashboardTab: DashboardTab = rawTab === 'analytics' ? 'analytics' : 'overview';
  const sessionId = params.get('session');
  const projectId = params.get('project');
  const view: WorkspaceView =
    rawView === 'dashboard' ||
    rawView === 'chat' ||
    rawView === 'routing' ||
    rawView === 'project' ||
    rawView === 'repos' ||
    rawView === 'skills' ||
    rawView === 'memories' ||
    rawView === 'fleet' ||
    rawView === 'benchmarks' ||
    rawView === 'settings'
      ? rawView
      : sessionId
        ? 'chat'
        : 'dashboard';
  return { sessionId, projectId, view, dashboardTab };
}

function WorkspaceShell() {
  const { authenticated, config, user, token, signOut, ensureFreshToken } = useAuth();
  const { theme, toggleTheme } = useTheme();
  const { pushState, busy: pushBusy, error: pushError, togglePush } =
    usePushNotifications(authenticated);

  const initialUrl = useMemo(readInitialUrlState, []);
  const [activeView, setActiveView] = useState<WorkspaceView>(initialUrl.view);
  const [dashboardTab, setDashboardTab] = useState<DashboardTab>(initialUrl.dashboardTab);
  const [projectInitialTab, setProjectInitialTab] = useState<ProjectDashboardTab>('overview');
  const [dashboardNeedsInputCount, setDashboardNeedsInputCount] = useState(0);
  const handleOverviewLoaded = useCallback(
    (ov: { kpis: { needsInput: number } }) => {
      setDashboardNeedsInputCount(ov.kpis.needsInput);
    },
    [],
  );
  const [sidebarOpen, setSidebarOpen] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth >= 1024 : true,
  );
  const [rightDrawerOpen, setRightDrawerOpen] = useState(false);
  const [rightDrawerTab, setRightDrawerTab] = useState<DrawerTab>('ship');

  // Global server data
  const [serverHealthy, setServerHealthy] = useState(true);
  const [projects, setProjects] = useState<ProjectDto[]>([]);
  const [activeProjectId, setActiveProjectId] = useState<string | null>(initialUrl.projectId);
  const [activeProjectDetail, setActiveProjectDetail] = useState<ProjectDetailResponse | null>(
    null,
  );
  const [projectLoading, setProjectLoading] = useState(false);
  const [repos, setRepos] = useState<RepoDto[]>([]);
  const [githubPats, setGithubPats] = useState<GitHubPatDto[]>([]);
  const [sessions, setSessions] = useState<SessionDto[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(initialUrl.sessionId);
  const [activeChildSession, setActiveChildSession] = useState<SessionDto | null>(null);

  // Active session detail
  const [messages, setMessages] = useState<MessageDto[]>([]);
  const [artifacts, setArtifacts] = useState<SessionArtifactDto[]>([]);
  const [sessionLoading, setSessionLoading] = useState(false);
  // Server-hydrated context usage snapshot (all turns up to the last detail fetch);
  // merged with the live SSE accumulator from streamState.contextUsage.
  const [hydratedContextUsage, setHydratedContextUsage] = useState<SessionContextUsage | null>(null);
  // Bound after useSessionStream is initialized (below); loadSessionDetail may run first.
  const resetLiveContextUsageRef = useRef<(() => void) | null>(null);
  // Shell scroll ports that must never accumulate offsets (see guard below).
  const rootScrollRef = useRef<HTMLDivElement | null>(null);
  const columnScrollRef = useRef<HTMLDivElement | null>(null);

  // Diff & Ship state
  const [diff, setDiff] = useState<DiffResultDto | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);

  const [shipStatus, setShipStatus] = useState<ShipStatusResponse | null>(null);
  const [shipLoading, setShipLoading] = useState(false);
  const [shipError, setShipError] = useState<string | null>(null);
  // Last (shipRunId, status) applied from SSE, used to coalesce refetches so a
  // burst of same-status `ship_updated` events fires at most one refetch pair.
  const lastShipStatusRef = useRef<{ shipRunId: string; status: string } | null>(null);
  const shipRefetchTimerRef = useRef<number | null>(null);

  // Providers & Routing policy
  const [providerStatuses, setProviderStatuses] = useState<ProviderStatusItem[]>([]);
  const [runners, setRunners] = useState<RunnerDto[]>([]);
  const [bootingRunners, setBootingRunners] = useState<RunnerStartupStatus[]>([]);
  const [latestRunnerRelease, setLatestRunnerRelease] = useState<RunnerReleaseInfo | null>(null);
  const [pendingRestartRunners, setPendingRestartRunners] = useState<Record<string, number>>({});
  const [runnerTokens, setRunnerTokens] = useState<RunnerTokenDto[]>([]);
  const [routingPolicy, setRoutingPolicy] = useState<RoutingPolicyDto | null>(null);
  const [skills, setSkills] = useState<SkillInfo[]>([]);
  const [workHoursOverride, setWorkHoursOverride] = useState<WorkHoursOverride>('auto');
  const [workHoursBusy, setWorkHoursBusy] = useState(false);

  // Modals & notifications
  const [repoModalState, setRepoModalState] = useState<{
    open: boolean;
    repo: RepoDto | null;
    linkToProjectId?: string | null;
  }>({
    open: false,
    repo: null,
    linkToProjectId: null,
  });
  const [newProjectOpen, setNewProjectOpen] = useState(false);
  const [newSessionState, setNewSessionState] = useState<{
    open: boolean;
    defaultProjectId: string | null;
  }>({ open: false, defaultProjectId: null });
  const [bannerError, setBannerError] = useState<string | null>(null);

  useEffect(() => {
    if (pushError) setBannerError(pushError);
  }, [pushError]);

  // Mobile self-healing scroll guard: offsets on the document, #root, or the
  // main column push the sticky TopBar off-screen, where touch gestures cannot
  // bring it back (only a manual refresh recovers). Reset those offsets as they
  // happen; inner scrollers (message list, view bodies) are left untouched.
  useEffect(() => {
    const resetShellOffset = (event: Event) => {
      const target = event.target as HTMLElement | Document | Window;
      if (target === document || target === window) {
        window.scrollTo(0, 0);
        return;
      }
      if (target === rootScrollRef.current || target === columnScrollRef.current) {
        (target as HTMLElement).scrollTop = 0;
        (target as HTMLElement).scrollLeft = 0;
      }
    };
    // Scroll events do not bubble; a capture-phase window listener still sees
    // scrolls originating from descendant elements.
    window.addEventListener('scroll', resetShellOffset, true);
    return () => window.removeEventListener('scroll', resetShellOffset, true);
  }, []);

  // Sync URL query params
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const url = new URL(window.location.href);
    if (activeView !== 'dashboard') {
      url.searchParams.set('view', activeView);
      url.searchParams.delete('tab');
    } else {
      url.searchParams.set('view', 'dashboard');
      if (dashboardTab === 'analytics') {
        url.searchParams.set('tab', 'analytics');
      } else {
        url.searchParams.delete('tab');
      }
    }
    if (activeProjectId) {
      url.searchParams.set('project', activeProjectId);
    } else {
      url.searchParams.delete('project');
    }
    if (activeSessionId) {
      url.searchParams.set('session', activeSessionId);
    } else {
      url.searchParams.delete('session');
    }
    window.history.replaceState({}, '', url.toString());
  }, [activeView, dashboardTab, activeProjectId, activeSessionId]);

  // Listen for Service Worker notification navigation messages
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
    const handler = (event: MessageEvent) => {
      const data = event.data as { type?: string; sessionId?: string | null } | undefined;
      if (data?.type === 'agentmesh:navigate' && data.sessionId) {
        setActiveSessionId(data.sessionId);
        setActiveView('chat');
      }
    };
    navigator.serviceWorker.addEventListener('message', handler);
    return () => navigator.serviceWorker.removeEventListener('message', handler);
  }, []);

  const refreshRunners = useCallback(async () => {
    try {
      const [status, tokens, releaseRes] = await Promise.all([
        apiClient.listRunnersWithStatus(),
        apiClient.listRunnerTokens().catch(() => null),
        apiClient.getLatestRunnerRelease(true).catch(() => null),
      ]);
      setRunners(status.runners);
      setBootingRunners(status.bootingRunners);
      if (tokens) {
        setRunnerTokens(tokens);
      }
      if (releaseRes?.release !== undefined) {
        setLatestRunnerRelease(releaseRes.release);
      }
    } catch {
      // keep existing runners snapshot on transient poll errors
    }
  }, []);

  const handleUpdateRunnerConcurrency = useCallback(
    async (runnerId: string, maxConcurrentTurns: number | null) => {
      const updated = await apiClient.setRunnerConcurrency(runnerId, maxConcurrentTurns);
      setRunners((prev) =>
        prev.map((r) => (r.runnerId === updated.runnerId ? updated : r)),
      );
    },
    [],
  );

  const handleTriggerRunnerUpdate = useCallback(
    async (runnerId: string, opts?: TriggerRunnerUpdateInput) => {
      const res = await apiClient.triggerRunnerUpdate(runnerId, opts);
      setRunners((prev) =>
        prev.map((r) => (r.runnerId === res.runner.runnerId ? res.runner : r)),
      );
      setPendingRestartRunners((prev) => ({
        ...prev,
        [runnerId]: Date.now() + 120_000,
      }));
    },
    [],
  );

  const handleDismissRunnerUpdate = useCallback(async (runnerId: string) => {
    const res = await apiClient.dismissRunnerUpdateStatus(runnerId);
    setRunners((prev) =>
      prev.map((r) => (r.runnerId === res.runner.runnerId ? res.runner : r)),
    );
  }, []);

  // Track runners with active updates so polling continues across restart disconnects
  useEffect(() => {
    const activeStates = new Set([
      'downloading',
      'verifying',
      'draining',
      'applying',
      'restarting',
    ]);
    const activeIds = runners
      .filter((r) => r.updateStatus && activeStates.has(r.updateStatus.state))
      .map((r) => r.runnerId);
    if (activeIds.length === 0) return;
    setPendingRestartRunners((prev) => {
      const now = Date.now();
      let changed = false;
      const next = { ...prev };
      for (const id of activeIds) {
        if (!next[id] || next[id] - now < 60_000) {
          next[id] = now + 90_000;
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [runners]);

  const hasActiveRunnerUpdate = useMemo(() => {
    const activeStates = new Set([
      'downloading',
      'verifying',
      'draining',
      'applying',
      'restarting',
    ]);
    if (runners.some((r) => r.updateStatus && activeStates.has(r.updateStatus.state))) {
      return true;
    }
    const now = Date.now();
    return Object.values(pendingRestartRunners).some((expiresAt) => expiresAt > now);
  }, [runners, pendingRestartRunners]);

  // Auto-poll connected runners every 2s while any runner has an active update or pending restart
  useEffect(() => {
    if (!hasActiveRunnerUpdate) return;
    const activeStates = new Set([
      'downloading',
      'verifying',
      'draining',
      'applying',
      'restarting',
    ]);
    const timer = window.setInterval(() => {
      void apiClient
        .listRunnersWithStatus()
        .then((status) => {
          const list = status.runners;
          setRunners(list);
          setBootingRunners(status.bootingRunners);
          const now = Date.now();
          const byId = new Map(list.map((r) => [r.runnerId, r]));
          setPendingRestartRunners((prev) => {
            let changed = false;
            const next: Record<string, number> = {};
            for (const [id, expiresAt] of Object.entries(prev)) {
              if (expiresAt <= now) {
                changed = true;
                continue;
              }
              const current = byId.get(id);
              if (current && (!current.updateStatus || !activeStates.has(current.updateStatus.state))) {
                changed = true;
                continue;
              }
              next[id] = expiresAt;
            }
            return changed ? next : prev;
          });
        })
        .catch(() => {});
    }, 2_000);
    return () => window.clearInterval(timer);
  }, [hasActiveRunnerUpdate]);

  const shouldPollBootingRunners =
    bootingRunners.length > 0 ||
    (activeView === 'fleet' && !runners.some((r) => r.role === 'pooled'));

  // Poll /api/runners every 3s while a runner is booting or while viewing Fleet with no pooled runner online
  useEffect(() => {
    if (!shouldPollBootingRunners || hasActiveRunnerUpdate) return;
    const timer = window.setInterval(() => {
      void apiClient
        .listRunnersWithStatus()
        .then((status) => {
          setRunners(status.runners);
          setBootingRunners(status.bootingRunners);
        })
        .catch(() => {});
    }, 3_000);
    return () => window.clearInterval(timer);
  }, [shouldPollBootingRunners, hasActiveRunnerUpdate]);

  const handleCreateRunnerToken = useCallback(
    async (
      name: string,
      options?: { agentExecution?: boolean | null; gpuInference?: boolean | null },
    ) => {
      const created = await apiClient.createRunnerToken(name, options);
      setRunnerTokens((prev) =>
        [...prev, created.runnerToken].sort((a, b) => a.name.localeCompare(b.name)),
      );
      return created;
    },
    [],
  );

  const handleUpdateRunnerToken = useCallback(
    async (
      id: string,
      input: {
        labels?: string[] | null;
        priority?: number | null;
        dedicated?: boolean | null;
        agentExecution?: boolean | null;
        gpuInference?: boolean | null;
      },
    ) => {
      const updated = await apiClient.updateRunnerToken(id, input);
      setRunnerTokens((prev) => prev.map((t) => (t.id === updated.id ? updated : t)));
      const list = await apiClient.listRunners().catch(() => null);
      if (list) {
        setRunners(list);
      }
      return updated;
    },
    [],
  );

  const handleDeleteRunnerToken = useCallback(async (id: string) => {
    await apiClient.deleteRunnerToken(id);
    setRunnerTokens((prev) => prev.filter((t) => t.id !== id));
    const list = await apiClient.listRunners().catch(() => null);
    if (list) {
      setRunners(list);
    }
  }, []);

  const availableRunnerLabels = useMemo(() => {
    const set = new Set<string>();
    for (const runner of runners) {
      for (const label of runner.labels ?? []) {
        if (label.trim()) set.add(label.trim());
      }
    }
    return Array.from(set).sort();
  }, [runners]);

  const activeViewRef = useRef<WorkspaceView>(activeView);
  activeViewRef.current = activeView;

  const refreshRoutingAndProviders = useCallback(
    async (
      refreshBalance = false,
      opts?: { full?: boolean },
    ) => {
      const view = activeViewRef.current;
      const includePolicy = opts?.full || refreshBalance || view === 'routing';
      const includeFleetMeta = opts?.full || refreshBalance || view === 'fleet' || view === 'routing';

      const [statusResult, policyResult, runnersResult, tokensResult, releaseResult] =
        await Promise.allSettled([
          apiClient.getProvidersStatus({ refreshBalance }),
          includePolicy ? apiClient.getRoutingPolicy() : Promise.resolve(null),
          apiClient.listRunnersWithStatus(),
          includeFleetMeta ? apiClient.listRunnerTokens() : Promise.resolve(null),
          includeFleetMeta ? apiClient.getLatestRunnerRelease(false) : Promise.resolve(null),
        ]);

      if (runnersResult.status === 'fulfilled') {
        setRunners(runnersResult.value.runners);
        setBootingRunners(runnersResult.value.bootingRunners);
      }
      if (tokensResult.status === 'fulfilled' && tokensResult.value !== null) {
        setRunnerTokens(tokensResult.value);
      }
      if (releaseResult.status === 'fulfilled' && releaseResult.value !== null) {
        setLatestRunnerRelease(releaseResult.value.release);
      }

      if (policyResult.status === 'fulfilled' && policyResult.value !== null) {
        setRoutingPolicy(policyResult.value);
      }

    if (statusResult.status === 'fulfilled') {
      setProviderStatuses(statusResult.value.providers);
      setWorkHoursOverride(statusResult.value.workHoursOverride);
      setBannerError((prev) =>
        prev && prev.startsWith('Failed to load provider status:') ? null : prev,
      );
      if (policyResult.status === 'rejected') {
        const msg =
          policyResult.reason instanceof Error
            ? policyResult.reason.message
            : 'Failed to load routing policy';
        setBannerError(`Failed to load routing policy: ${msg}`);
      }
      return;
    }

    const statusMsg =
      statusResult.reason instanceof Error
        ? statusResult.reason.message
        : 'Failed to load provider status';

    try {
      const providers = await apiClient.listProviders();
      setProviderStatuses(providers.map(providerToFallbackStatus));
    } catch {
      // keep existing providerStatuses if fallback list also fails
    }

    setBannerError(`Failed to load provider status: ${statusMsg}`);
  }, []);

  useEffect(() => {
    if (!authenticated) return;
    if (activeView === 'fleet' || activeView === 'routing') {
      void refreshRoutingAndProviders(false, { full: true }).catch(() => {});
    }
  }, [authenticated, activeView, refreshRoutingAndProviders]);

  const handleControlRunnerStrata = useCallback(
    async (runnerId: string, input: StrataControlInput) => {
      const res = await apiClient.controlRunnerStrata(runnerId, input);
      setRunners((prev) =>
        prev.map((r) => (r.runnerId === res.runner.runnerId ? res.runner : r)),
      );
      await refreshRoutingAndProviders();
      if (!res.ok) {
        throw new Error(res.error || res.strata.lastError || `Strata ${input.action} failed`);
      }
    },
    [refreshRoutingAndProviders],
  );

  const handleUpdateRunnerStrataConfig = useCallback(
    async (runnerId: string, input: UpdateRunnerStrataConfigInput) => {
      const res = await apiClient.updateRunnerStrataConfig(runnerId, input);
      setRunners((prev) =>
        prev.map((r) => (r.runnerId === res.runner.runnerId ? res.runner : r)),
      );
    },
    [],
  );

  const handleClearRunnerMemory = useCallback(async (runnerId: string) => {
    const res = await apiClient.clearRunnerMemory(runnerId);
    setRunners((prev) =>
      prev.map((r) => (r.runnerId === res.runner.runnerId ? res.runner : r)),
    );
    return res.result;
  }, []);

  const refreshGitHubPats = useCallback(async () => {
    const [patList, repoList] = await Promise.all([
      apiClient.listGitHubPats(),
      apiClient.listRepos(),
    ]);
    setGithubPats(patList);
    setRepos(repoList);
  }, []);

  const refreshSessionsList = useCallback(async () => {
    const list = await apiClient.listSessions();
    setSessions(list);
    return list;
  }, []);

  const refreshProjectsList = useCallback(async () => {
    const list = await apiClient.listProjects();
    setProjects(list);
    return list;
  }, []);

  const refreshSkillsList = useCallback(async () => {
    try {
      const res = await apiClient.listSkills();
      setSkills(res.skills);
    } catch {
      // Best-effort refresh for composer autocomplete
    }
  }, []);

  const loadProjectDetail = useCallback(async (projectId: string) => {
    setProjectLoading(true);
    try {
      const detail = await apiClient.getProject(projectId);
      setActiveProjectDetail(detail);
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'Failed to load project');
    } finally {
      setProjectLoading(false);
    }
  }, []);

  // Bootstrap initial workspace data
  useEffect(() => {
    if (!authenticated) return;
    let active = true;

    const loadAll = async () => {
      try {
        const [healthOk, projectList, repoList, patList, sessionList] = await Promise.all([
          apiClient
            .getHealth()
            .then(() => true)
            .catch(() => false),
          apiClient.listProjects(),
          apiClient.listRepos(),
          apiClient.listGitHubPats().catch(() => [] as GitHubPatDto[]),
          apiClient.listSessions(),
        ]);
        if (!active) return;
        setServerHealthy(healthOk);
        setProjects(projectList);
        setRepos(repoList);
        setGithubPats(patList);
        setSessions(sessionList);
        setActiveSessionId((prev) => {
          if (prev && sessionList.some((s) => s.id === prev)) return prev;
          return sessionList[0]?.id ?? null;
        });
        setActiveProjectId((prev) => {
          if (prev && projectList.some((p) => p.id === prev)) return prev;
          return projectList[0]?.id ?? null;
        });

        await Promise.all([
          refreshRoutingAndProviders(false, { full: true }).catch(() => {}),
          refreshSkillsList(),
        ]);
      } catch (err) {
        if (active) {
          setServerHealthy(false);
          setBannerError(err instanceof Error ? err.message : 'Failed to load workspace');
        }
      }
    };

    void loadAll();
    const interval = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        return;
      }
      void apiClient
        .getHealth()
        .then(() => setServerHealthy(true))
        .catch(() => setServerHealthy(false));
      void refreshRoutingAndProviders(false).catch(() => {});
    }, 30_000);

    return () => {
      active = false;
      window.clearInterval(interval);
    };
  }, [authenticated, refreshRoutingAndProviders, refreshSkillsList]);

  const refreshDiff = useCallback(async (sessionId: string) => {
    setDiffLoading(true);
    setDiffError(null);
    try {
      const res = await apiClient.getDiff(sessionId);
      setDiff(res);
    } catch (err) {
      setDiffError(err instanceof Error ? err.message : 'Unable to fetch git diff');
    } finally {
      setDiffLoading(false);
    }
  }, []);

  const refreshShip = useCallback(async (sessionId: string) => {
    setShipLoading(true);
    setShipError(null);
    try {
      const res = await apiClient.getShipStatus(sessionId);
      setShipStatus(res);
    } catch (err) {
      if (err instanceof Error && !err.message.toLowerCase().includes('not found')) {
        setShipError(err.message);
      } else {
        setShipStatus({ shipRun: null, history: [] });
      }
    } finally {
      setShipLoading(false);
    }
  }, []);

  const loadSessionDetail = useCallback(
    async (sessionId: string) => {
      setSessionLoading(true);
      try {
        const detail = await apiClient.getSession(sessionId);
        setMessages(detail.messages);
        setArtifacts(detail.artifacts);
        setHydratedContextUsage(detail.contextUsage ?? null);
        // The hydrated snapshot now includes every recorded turn, so restart
        // the live SSE accumulator to avoid double-counting totals.
        resetLiveContextUsageRef.current?.();
        setSessions((prev) => {
          const exists = prev.some((s) => s.id === detail.session.id);
          if (exists) {
            setActiveChildSession(null);
            return prev.map((s) => (s.id === detail.session.id ? detail.session : s));
          }
          // Child sessions (e.g. `pr_review`) are omitted from GET /api/sessions so they
          // stay out of the sidebar list; track them separately while inspected.
          setActiveChildSession(detail.session);
          return prev;
        });
        if (detail.session.repoId) {
          void refreshShip(sessionId);
        } else {
          setShipStatus(null);
        }
      } catch (err) {
        setBannerError(err instanceof Error ? err.message : 'Failed to load session');
      } finally {
        setSessionLoading(false);
      }
    },
    [refreshShip],
  );

  // Load selected session detail
  useEffect(() => {
    if (!activeSessionId) {
      setMessages([]);
      setArtifacts([]);
      setHydratedContextUsage(null);
      setDiff(null);
      setShipStatus(null);
      return;
    }
    setDiff(null);
    setDiffError(null);
    setShipStatus(null);
    setShipError(null);
    void loadSessionDetail(activeSessionId);
  }, [activeSessionId, loadSessionDetail]);

  // Auto-load Diff or Ship tab when opened
  useEffect(() => {
    if (!rightDrawerOpen || !activeSessionId) return;
    if (rightDrawerTab === 'changes') {
      void refreshDiff(activeSessionId);
    } else if (rightDrawerTab === 'ship') {
      void refreshShip(activeSessionId);
    }
  }, [rightDrawerOpen, rightDrawerTab, activeSessionId, refreshDiff, refreshShip]);

  // Live SSE Stream
  const { streamState, connectionState, resetContextUsage } = useSessionStream(
    authenticated ? activeSessionId : null,
    token,
    {
    onOpen: ({ isReconnect }) => {
      if (isReconnect && activeSessionId) {
        void loadSessionDetail(activeSessionId);
        void refreshSessionsList();
      }
    },
    onAuthCheck: () => {
      void apiClient.getMe().catch(() => {});
    },
    onTurnStarted: (ev) => {
      setSessions((prev) =>
        prev.map((s) =>
          s.id === ev.sessionId
            ? { ...s, status: 'running', activeProviderId: ev.accountId, phase: ev.phase }
            : s,
        ),
      );
    },
    onAssistantMessage: (ev) => {
      setMessages((prev) => {
        const nextMsg: MessageDto = {
          id: ev.messageId,
          sessionId: ev.sessionId,
          role: 'assistant',
          content: ev.content,
          attachments: [],
          providerId: ev.accountId,
          modelId: ev.model,
          toolEvents: ev.toolEvents ?? [],
          activity: ev.activity ?? [],
          turnDurationMs: ev.turnDurationMs ?? null,
          createdAt: ev.timestamp,
        };
        const idx = prev.findIndex((m) => m.id === ev.messageId);
        if (idx >= 0) {
          return prev.map((m, i) => (i === idx ? { ...m, ...nextMsg } : m));
        }
        return [...prev, nextMsg];
      });
    },
    onArtifactUpdated: (ev) => {
      setArtifacts((prev) => {
        const idx = prev.findIndex((a) => a.name === ev.title || a.id === ev.artifactId);
        const updated: SessionArtifactDto = {
          id: ev.artifactId,
          sessionId: ev.sessionId,
          name: ev.title,
          kind: ev.kind,
          content: ev.content,
          version: ev.version,
          updatedAt: ev.timestamp,
        };
        if (idx >= 0) {
          return prev.map((a, i) => (i === idx ? updated : a));
        }
        return [updated, ...prev];
      });
    },
    onShipUpdated: (ev) => {
      setShipStatus((prev) => applyShipUpdatedEvent(prev, ev));
      if (activeSessionId && ev.sessionId === activeSessionId) {
        // Apply the SSE payload directly for instant UI progress. Only refetch
        // full ship history & session detail on (shipRunId, status) transitions
        // into milestone states, coalesced through one trailing debounce so a
        // release-workflow event burst never storms the API.
        if (shouldRefetchOnShipUpdated(lastShipStatusRef.current, ev)) {
          if (shipRefetchTimerRef.current !== null) {
            window.clearTimeout(shipRefetchTimerRef.current);
          }
          shipRefetchTimerRef.current = window.setTimeout(() => {
            shipRefetchTimerRef.current = null;
            void (async () => {
              // Refresh a stale token first so wake-ups don't fire doomed
              // stale-token requests (no-op for dev bypass / static keys).
              await ensureFreshToken();
              void refreshShip(activeSessionId);
              void loadSessionDetail(activeSessionId);
            })();
          }, 250);
        }
      }
      lastShipStatusRef.current = { shipRunId: ev.shipRunId, status: ev.status };
    },
    onModelSwitched: () => {
      if (activeSessionId) {
        void loadSessionDetail(activeSessionId);
      }
    },
    onSessionNotice: () => {
      void refreshSessionsList();
    },
    onTurnFinished: () => {
      if (activeSessionId) {
        void loadSessionDetail(activeSessionId);
        if (rightDrawerOpen && rightDrawerTab === 'changes') {
          void refreshDiff(activeSessionId);
        }
      }
      void refreshSessionsList();
      void refreshRoutingAndProviders(false).catch(() => {});
    },
  }, {
    // OIDC sessions: wake-up and reconnect attempts wait for a single-flight
    // token refresh instead of firing doomed stale-token connections.
    ensureFreshToken: user?.authMethod === 'oidc_jwt' ? ensureFreshToken : undefined,
  });

  resetLiveContextUsageRef.current = resetContextUsage;

  // Reset ship refetch coalescing state on session change / unmount so a
  // pending debounce timer can never refetch a session the user left.
  useEffect(() => {
    lastShipStatusRef.current = null;
    return () => {
      if (shipRefetchTimerRef.current !== null) {
        window.clearTimeout(shipRefetchTimerRef.current);
        shipRefetchTimerRef.current = null;
      }
    };
  }, [activeSessionId]);

  // Effective context usage: server-hydrated totals + live SSE turns since hydration.
  const contextUsage = useMemo(
    () => mergeSessionContextUsage(hydratedContextUsage, streamState.contextUsage),
    [hydratedContextUsage, streamState.contextUsage],
  );

  const activeSession =
    sessions.find((s) => s.id === activeSessionId) ??
    (activeChildSession?.id === activeSessionId ? activeChildSession : null);

  // Resync session detail & status when mobile tabs wake from background or reconnect online
  useEffect(() => {
    if (!authenticated || !activeSessionId) return;

    const resync = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      void (async () => {
        if (user?.authMethod === 'oidc_jwt') {
          // Refresh the (possibly expired) token first — single-flight, shared
          // with the SSE reconnect gate — and abort the resync burst when the
          // session is unrecoverable instead of firing stale-token 401s.
          const fresh = await ensureFreshToken();
          if (!fresh) return;
        }
        void loadSessionDetail(activeSessionId);
        void refreshSessionsList();
        if (rightDrawerOpen && rightDrawerTab === 'ship') {
          void refreshShip(activeSessionId);
        }
      })();
    };

    document.addEventListener('visibilitychange', resync);
    window.addEventListener('online', resync);
    return () => {
      document.removeEventListener('visibilitychange', resync);
      window.removeEventListener('online', resync);
    };
  }, [
    authenticated,
    activeSessionId,
    rightDrawerOpen,
    rightDrawerTab,
    user,
    ensureFreshToken,
    loadSessionDetail,
    refreshSessionsList,
    refreshShip,
  ]);

  // Fallback poll while a turn is active and SSE is not connected
  useEffect(() => {
    if (
      !authenticated ||
      !activeSessionId ||
      activeSession?.status !== 'running' ||
      connectionState === 'connected'
    ) {
      return;
    }
    const timer = window.setInterval(() => {
      void loadSessionDetail(activeSessionId);
    }, 5_000);
    return () => window.clearInterval(timer);
  }, [authenticated, activeSessionId, activeSession?.status, connectionState, loadSessionDetail]);
  const activeRepo =
    activeSession && activeSession.repoId
      ? repos.find((r) => r.id === activeSession.repoId) ?? null
      : null;
  const activeSessionProject =
    activeSession && activeSession.projectId
      ? projects.find((p) => p.id === activeSession.projectId) ?? null
      : null;
  const dashboardProject =
    activeProjectId ? projects.find((p) => p.id === activeProjectId) ?? null : null;

  const targetContextProjectId =
    activeView === 'project'
      ? activeProjectId
      : activeSession?.projectId ?? null;

  // Keep activeProjectDetail loaded whenever viewing a project or chatting in a project
  useEffect(() => {
    if (!authenticated || !targetContextProjectId) {
      setActiveProjectDetail(null);
      return;
    }
    void loadProjectDetail(targetContextProjectId);
  }, [authenticated, targetContextProjectId, loadProjectDetail]);

  const degradedProviderCount = providerStatuses.filter(
    (p) =>
      p.provider.enabled &&
      (p.effectiveHealthState === 'cooldown' || p.effectiveHealthState === 'degraded'),
  ).length;

  const providerNameById = useMemo<Record<string, string>>(() => {
    const map: Record<string, string> = {};
    for (const item of providerStatuses) {
      map[item.provider.id] = item.provider.name;
    }
    return map;
  }, [providerStatuses]);

  // Actions
  const handleChangeWorkHours = async (override: WorkHoursOverride) => {
    setWorkHoursBusy(true);
    try {
      const res = await apiClient.setWorkHoursOverride(override);
      setWorkHoursOverride(res.workHoursOverride);
      setRoutingPolicy(res.policy);
      await refreshRoutingAndProviders(false);
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'Failed to toggle work hours');
    } finally {
      setWorkHoursBusy(false);
    }
  };

  const handleSendMessage = async (payload: {
    content: string;
    attachments: Attachment[];
    mode: SessionMode;
    routingOverride: string | null;
    sendNow?: boolean;
  }) => {
    if (!activeSession) return;
    setBannerError(null);
    try {
      const res = await apiClient.sendMessage(activeSession.id, payload);
      setMessages((prev) => {
        if (prev.some((m) => m.id === res.message.id)) return prev;
        return [...prev, res.message];
      });
      setSessions((prev) => prev.map((s) => (s.id === res.session.id ? res.session : s)));
      if (res.slashCommand === 'ship') {
        setRightDrawerTab('ship');
        setRightDrawerOpen(true);
        void refreshShip(activeSession.id);
      }
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'Failed to send message');
      throw err;
    }
  };

  const handleChangeMode = async (mode: SessionMode) => {
    if (!activeSession) return;
    try {
      const normalized = normalizeSessionMode(mode);
      const nextPhase =
        normalized === 'autopilot'
          ? artifacts.length > 0
            ? 'implement'
            : 'chat'
          : 'grill_me';
      const updated = await apiClient.updateSession(activeSession.id, {
        mode: normalized,
        phase: nextPhase,
      });
      setSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'Failed to switch mode');
    }
  };

  const handleChangeRouting = async (routingOverride: string | null) => {
    if (!activeSession) return;
    try {
      const updated = await apiClient.switchModel(activeSession.id, { routingOverride });
      setSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'Failed to switch model');
    }
  };

  const handleToggleHomelab = async (enabled: boolean) => {
    if (!activeSession) return;
    try {
      const updated = await apiClient.updateSession(activeSession.id, {
        homelabContextEnabled: enabled,
      });
      setSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'Failed to toggle homelab context');
    }
  };

  const handleToggleComputerUse = async (enabled: boolean) => {
    if (!activeSession) return;
    try {
      const updated = await apiClient.updateSession(activeSession.id, {
        computerUse: enabled,
      });
      setSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'Failed to toggle computer use');
    }
  };

  const handleCloseBrowser = async () => {
    if (!activeSession) return;
    try {
      await apiClient.closeSessionBrowser(activeSession.id);
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'Failed to close browser');
    }
  };

  const handleUpdateSessionLabels = async (labels: string[]) => {
    if (!activeSession) return;
    try {
      const updated = await apiClient.updateSession(activeSession.id, {
        requiredLabels: labels,
      });
      setSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'Failed to update session labels');
    }
  };

  const handleChangePreferredRunner = async (preferredRunner: string | null) => {
    if (!activeSession) return;
    try {
      const updated = await apiClient.updateSession(activeSession.id, {
        preferredRunner,
      });
      setSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
    } catch (err) {
      setBannerError(
        err instanceof Error ? err.message : 'Failed to update the session runner target',
      );
    }
  };

  const handleCancelTurn = async () => {
    if (!activeSession) return;
    try {
      const res = await apiClient.cancelSession(activeSession.id, 'Cancelled by user');
      if (res.session) {
        setSessions((prev) => prev.map((s) => (s.id === res.session!.id ? res.session! : s)));
      }
      await loadSessionDetail(activeSession.id);
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'Failed to cancel active turn');
    }
  };

  const handleSendQueuedPromptNow = async (promptId: string) => {
    if (!activeSession) return;
    setBannerError(null);
    try {
      const res = await apiClient.sendQueuedPromptNow(activeSession.id, promptId);
      setSessions((prev) => prev.map((s) => (s.id === res.session.id ? res.session : s)));
      await loadSessionDetail(activeSession.id);
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'Failed to send queued prompt now');
    }
  };

  const handleRemoveQueuedPrompt = async (promptId: string) => {
    if (!activeSession) return;
    setBannerError(null);
    try {
      const res = await apiClient.removeQueuedPrompt(activeSession.id, promptId);
      if (res.session) {
        setSessions((prev) => prev.map((s) => (s.id === res.session!.id ? res.session! : s)));
      }
      await loadSessionDetail(activeSession.id);
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'Failed to remove queued prompt');
    }
  };

  const handleRetryLastTurn = async (tier?: RoutingTier, compact?: boolean) => {
    if (!activeSession) return;
    setBannerError(null);
    try {
      const res = await apiClient.retryLastTurn(activeSession.id, {
        ...(tier ? { tier } : {}),
        ...(compact ? { compact: true } : {}),
      });
      setSessions((prev) => prev.map((s) => (s.id === res.session.id ? res.session : s)));
      await loadSessionDetail(activeSession.id);
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'Failed to retry turn');
    }
  };

  const handleDeleteSession = async (sessionId: string) => {
    try {
      await apiClient.deleteSession(sessionId);
      setSessions((prev) => {
        const next = prev.filter((s) => s.id !== sessionId);
        if (activeSessionId === sessionId) {
          setActiveSessionId(next[0]?.id ?? null);
        }
        return next;
      });
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'Failed to delete session');
    }
  };

  const handleUpdateSessionFields = async (
    sessionId: string,
    patch: {
      pinned?: boolean;
      archivedAt?: string | null;
      projectId?: string | null;
      projectContextSelection?: ProjectContextSelection;
    },
  ) => {
    try {
      const updated = await apiClient.updateSession(sessionId, patch);
      setSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'Failed to update session');
    }
  };

  // Archive from the dashboard "Ready to Ship" section. Propagates errors back
  // to the caller (DashboardOverviewTab shows its inline banner) instead of
  // swallowing them like handleUpdateSessionFields.
  const handleArchiveSessionFromDashboard = async (sessionId: string) => {
    const updated = await apiClient.updateSession(sessionId, {
      archivedAt: new Date().toISOString(),
    });
    setSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
  };

  const handleCreateSessionFromDashboard = async (input: CreateSessionInput) => {
    const res = await apiClient.createSession(input);
    setSessions((prev) => [res.session, ...prev]);
    setActiveSessionId(res.session.id);
    setActiveView('chat');
  };

  const handleUpdateProject = async (projectId: string, patch: UpdateProjectInput) => {
    const updated = await apiClient.updateProject(projectId, patch);
    setProjects((prev) => prev.map((p) => (p.id === updated.id ? { ...p, ...updated } : p)));
    if (activeProjectDetail?.project.id === projectId) {
      await loadProjectDetail(projectId);
    }
  };

  const handleDeleteProject = async (projectId: string, deleteSessions: boolean) => {
    await apiClient.deleteProject(projectId, { deleteSessions });
    setProjects((prev) => prev.filter((p) => p.id !== projectId));
    if (deleteSessions) {
      setSessions((prev) => prev.filter((s) => s.projectId !== projectId));
      if (activeSession?.projectId === projectId) {
        setActiveSessionId(null);
      }
    } else {
      setSessions((prev) =>
        prev.map((s) => (s.projectId === projectId ? { ...s, projectId: null } : s)),
      );
    }
    if (activeProjectId === projectId) {
      setActiveProjectId(null);
      setActiveProjectDetail(null);
      setActiveView('chat');
    }
  };

  const handlePromoteArtifactToProject = async (artifactName: string) => {
    if (!activeSession || !activeSession.projectId) return;
    await apiClient.promoteSessionArtifactToProject(activeSession.projectId, {
      sessionId: activeSession.id,
      artifactName,
    });
    await loadProjectDetail(activeSession.projectId);
  };

  const handleSaveArtifact = async (
    name: string,
    kind: SessionArtifactDto['kind'],
    content: string,
  ) => {
    if (!activeSession) return;
    try {
      const saved = await apiClient.putArtifact(activeSession.id, name, { kind, content });
      setArtifacts((prev) => {
        const idx = prev.findIndex((a) => a.name === saved.name);
        return idx >= 0 ? prev.map((a, i) => (i === idx ? saved : a)) : [saved, ...prev];
      });
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'Failed to save artifact');
      throw err;
    }
  };

  const handleExecuteAutopilot = async (options: {
    tier?: RoutingTier;
    routingOverride?: string | null;
    shipMode: ShipPolicyMode;
  }) => {
    if (!activeSession) return;
    try {
      await apiClient.updateSession(activeSession.id, {
        shipPolicy: { ...(activeSession.shipPolicy ?? {}), mode: options.shipMode },
      });
      const res = await apiClient.executeAutopilot(activeSession.id, {
        tier: options.tier,
        routingOverride: options.routingOverride,
        shipPolicy: { mode: options.shipMode },
      });
      setSessions((prev) => prev.map((s) => (s.id === res.session.id ? res.session : s)));
      await loadSessionDetail(activeSession.id);
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'Failed to start autopilot');
    }
  };

  const handleStartShip = async (input: StartShipInput) => {
    if (!activeSession) return;
    setShipError(null);
    try {
      const run = await apiClient.startShip(activeSession.id, input);
      setShipStatus((prev) => withUpdatedShipRun(prev, run));
    } catch (err) {
      setShipError(err instanceof Error ? err.message : 'Failed to start ship loop');
    }
  };

  const handleCancelShip = async () => {
    if (!activeSession) return;
    try {
      await apiClient.cancelShip(activeSession.id);
      await refreshShip(activeSession.id);
    } catch (err) {
      setShipError(err instanceof Error ? err.message : 'Failed to cancel ship');
    }
  };

  const handleRetryShip = async (input?: RetryShipInput) => {
    if (!activeSession) return;
    setShipError(null);
    try {
      const run = await apiClient.retryShip(activeSession.id, input);
      setShipStatus((prev) => withUpdatedShipRun(prev, run));
    } catch (err) {
      setShipError(err instanceof Error ? err.message : 'Failed to retry ship');
    }
  };

  const handleSkipPrReview = async () => {
    if (!activeSession) return;
    setShipError(null);
    try {
      const run = await apiClient.skipShipReview(activeSession.id);
      setShipStatus((prev) => withUpdatedShipRun(prev, run));
    } catch (err) {
      setShipError(err instanceof Error ? err.message : 'Failed to skip PR review');
    }
  };

  const handleStartFollowUpPatch = async () => {
    if (!activeSession) return;
    setBannerError(null);
    try {
      const res = await apiClient.startFollowUpPatch(activeSession.id);
      setSessions((prev) => prev.map((s) => (s.id === res.session.id ? res.session : s)));
      await loadSessionDetail(res.session.id);
      if (rightDrawerOpen && rightDrawerTab === 'changes') {
        void refreshDiff(res.session.id);
      }
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'Failed to start follow-up patch');
    }
  };

  const handleForkSession = async () => {
    if (!activeSession) return;
    setBannerError(null);
    try {
      const res = await apiClient.forkSession(activeSession.id);
      setSessions((prev) => [res.session, ...prev]);
      setActiveSessionId(res.session.id);
      setActiveView('chat');
      setRightDrawerOpen(false);
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'Failed to fork follow-up session');
    }
  };

  const isRunning =
    activeSession?.status === 'running' ||
    // Queued turns (waiting for a provider concurrency slot) must expose the
    // Stop button so users can cancel them cleanly.
    activeSession?.status === 'queued' ||
    streamState.isStreaming;

  return (
    <div
      ref={rootScrollRef}
      className="flex h-dvh w-full overflow-hidden bg-[var(--bg-canvas)] text-[var(--text-primary)]"
    >
      {/* Left Sidebar (Desktop collapsible + Mobile slide-over) */}
      <Sidebar
        open={sidebarOpen}
        onCloseMobile={() => {
          if (typeof window !== 'undefined' && window.innerWidth < 1024) {
            setSidebarOpen(false);
          }
        }}
        projects={projects}
        activeProjectId={activeProjectId}
        repos={repos}
        sessions={sessions}
        activeSessionId={activeSessionId}
        activeView={activeView}
        onSelectSession={(id) => {
          setActiveSessionId(id);
          setActiveView('chat');
        }}
        onSelectProject={(projectId) => {
          setActiveProjectId(projectId);
          setProjectInitialTab('overview');
          setActiveView('project');
        }}
        onOpenNewProject={() => setNewProjectOpen(true)}
        onOpenNewSession={(defaultProjectId = null) =>
          setNewSessionState({ open: true, defaultProjectId })
        }
        onUpdateSession={(id, patch) => void handleUpdateSessionFields(id, patch)}
        onDeleteSession={(id) => void handleDeleteSession(id)}
        onOpenDashboardView={() => {
          setDashboardTab('overview');
          setActiveView('dashboard');
        }}
        onOpenReposView={() => setActiveView('repos')}
        onOpenSkillsView={() => setActiveView('skills')}
        onOpenMemoriesView={() => setActiveView('memories')}
        onOpenFleetView={() => setActiveView('fleet')}
        onOpenBenchmarksView={() => setActiveView('benchmarks')}
        onOpenRoutingConsole={() => setActiveView('routing')}
        onOpenSettingsView={() => setActiveView('settings')}
        showSignOut={Boolean(config?.authEnabled)}
        userName={user?.name ?? user?.email}
        onSignOut={() => void signOut()}
      />

      {/* Main Column */}
      <div
        ref={columnScrollRef}
        className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden pb-16 lg:pb-0"
      >
        <TopBar
          activeView={activeView}
          onChangeView={setActiveView}
          session={activeSession}
          project={activeView === 'project' ? dashboardProject : activeSessionProject}
          onOpenProject={(projectId) => {
            setActiveProjectId(projectId);
            setActiveView('project');
          }}
          repo={activeRepo}
          serverHealthy={serverHealthy}
          streamConnection={connectionState}
          workHoursOverride={workHoursOverride}
          workHoursBusy={workHoursBusy}
          onChangeWorkHours={(ov) => void handleChangeWorkHours(ov)}
          degradedProviderCount={degradedProviderCount}
          pushState={pushState}
          pushBusy={pushBusy}
          onTogglePush={() => void togglePush()}
          theme={theme}
          onToggleTheme={toggleTheme}
          onToggleSidebar={() => setSidebarOpen((p) => !p)}
          rightDrawerOpen={rightDrawerOpen}
          onToggleRightDrawer={() => setRightDrawerOpen((p) => !p)}
          shipRun={shipStatus?.shipRun ?? null}
          onOpenShipDrawer={() => {
            setRightDrawerTab('ship');
            setRightDrawerOpen(true);
          }}
        />

        {bannerError && (
          <div className="flex items-center justify-between gap-2 border-b border-rose-600/30 bg-rose-50 px-4 py-2 text-xs text-rose-700 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-400">
            <div className="flex items-center gap-2">
              <AlertCircle className="h-4 w-4 shrink-0" />
              <span>{bannerError}</span>
            </div>
            <button
              type="button"
              onClick={() => setBannerError(null)}
              className="rounded p-0.5 hover:bg-rose-500/20"
              aria-label="Dismiss error"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {activeView === 'dashboard' ? (
          <DashboardView
            tab={dashboardTab}
            onChangeTab={setDashboardTab}
            projects={projects}
            onNewSession={() =>
              setNewSessionState({ open: true, defaultProjectId: null })
            }
            onOpenSession={(sessionId) => {
              setActiveSessionId(sessionId);
              setActiveView('chat');
            }}
            onOpenShipSession={(sessionId) => {
              setActiveSessionId(sessionId);
              setRightDrawerTab('ship');
              setRightDrawerOpen(true);
              setActiveView('chat');
            }}
            onOpenProjectSecurity={(projectId) => {
              setActiveProjectId(projectId);
              setProjectInitialTab('security');
              setActiveView('project');
            }}
            onOpenFleet={() => setActiveView('fleet')}
            onOpenRouting={() => setActiveView('routing')}
            onOverviewLoaded={handleOverviewLoaded}
            onArchiveSession={handleArchiveSessionFromDashboard}
          />
        ) : activeView === 'fleet' ? (
          <FleetView
            runners={runners}
            bootingRunners={bootingRunners}
            latestRunnerRelease={latestRunnerRelease}
            onUpdateRunnerConcurrency={handleUpdateRunnerConcurrency}
            onTriggerRunnerUpdate={handleTriggerRunnerUpdate}
            onDismissRunnerUpdate={handleDismissRunnerUpdate}
            onControlRunnerStrata={handleControlRunnerStrata}
            onUpdateRunnerStrataConfig={handleUpdateRunnerStrataConfig}
            onRefreshRunners={refreshRunners}
            onClearRunnerMemory={handleClearRunnerMemory}
            runnerTokens={runnerTokens}
            onCreateRunnerToken={handleCreateRunnerToken}
            onUpdateRunnerToken={handleUpdateRunnerToken}
            onDeleteRunnerToken={handleDeleteRunnerToken}
          />
        ) : activeView === 'benchmarks' ? (
          <BenchmarksView
            providers={providerStatuses.map((s) => s.provider)}
            repos={repos}
            runners={runners}
            onOpenSession={(sessionId) => {
              setActiveSessionId(sessionId);
              setActiveView('chat');
            }}
          />
        ) : activeView === 'routing' ? (
          <RoutingConsole
            providerStatuses={providerStatuses}
            policy={routingPolicy}
            workHoursOverride={workHoursOverride}
            onChangeWorkHours={handleChangeWorkHours}
            onRefreshAll={refreshRoutingAndProviders}
            onPolicySaved={setRoutingPolicy}
            githubPats={githubPats}
            onRefreshGitHubPats={refreshGitHubPats}
            onOpenFleet={() => setActiveView('fleet')}
            onOpenAnalytics={() => {
              setDashboardTab('analytics');
              setActiveView('dashboard');
            }}
            runners={runners}
          />
        ) : activeView === 'skills' ? (
          <SkillsAndMcpView
            projects={projects}
            activeProjectId={activeSession?.projectId ?? activeProjectId}
            onSkillsChanged={() => void refreshSkillsList()}
            onStartWithSkill={
              activeSession
                ? (skill) => {
                    if (skill.slashCommand) {
                      setActiveView('chat');
                      void handleSendMessage({
                        content: skill.slashCommand,
                        attachments: [],
                        mode: activeSession.mode,
                        routingOverride: activeSession.routingOverride,
                      });
                      return;
                    }
                    if (skill.scope === 'custom') {
                      const targetMode =
                        skill.modeHint === 'grill_me'
                          ? 'grill_me'
                          : skill.modeHint === 'autopilot'
                            ? 'autopilot'
                            : activeSession.mode;
                      setActiveView('chat');
                      void (async () => {
                        if (targetMode !== activeSession.mode) {
                          await handleChangeMode(targetMode);
                        }
                        await handleSendMessage({
                          content: `[Custom Skill: ${skill.name}\n${skill.content}\n]\n\nFollow the skill instructions above.`,
                          attachments: [],
                          mode: targetMode,
                          routingOverride: activeSession.routingOverride,
                        });
                      })();
                    }
                  }
                : undefined
            }
          />
        ) : activeView === 'repos' ? (
          <ReposView
            repos={repos}
            projects={projects}
            onOpenNewRepo={() => setRepoModalState({ open: true, repo: null, linkToProjectId: null })}
            onOpenEditRepo={(repo) => setRepoModalState({ open: true, repo, linkToProjectId: null })}
            onOpenProject={(projectId) => {
              setActiveProjectId(projectId);
              setActiveView('project');
            }}
          />
        ) : activeView === 'memories' ? (
          <MemoriesView
            projects={projects}
            onOpenProject={(projectId) => {
              setActiveProjectId(projectId);
              setActiveView('project');
            }}
            onOpenSession={(sessionId) => {
              setActiveSessionId(sessionId);
              setActiveView('chat');
            }}
          />
        ) : activeView === 'project' && activeProjectDetail ? (
          <ProjectDashboard
            detail={activeProjectDetail}
            allRepos={repos}
            sessions={sessions}
            providerStatuses={providerStatuses}
            policy={routingPolicy}
            loading={projectLoading}
            initialTab={projectInitialTab}
            onSelectSession={(id) => {
              setActiveSessionId(id);
              setActiveView('chat');
            }}
            onCreateSession={handleCreateSessionFromDashboard}
            onUpdateSession={handleUpdateSessionFields}
            onDeleteSession={handleDeleteSession}
            onOpenNewRepoAndLink={(projectId) =>
              setRepoModalState({ open: true, repo: null, linkToProjectId: projectId })
            }
            onOpenEditRepo={(repo) =>
              setRepoModalState({ open: true, repo, linkToProjectId: null })
            }
            onUpdateProject={handleUpdateProject}
            onDeleteProject={handleDeleteProject}
            availableRunnerLabels={availableRunnerLabels}
            runners={runners}
            runnerTokens={runnerTokens}
            onRefreshDetail={async () => {
              if (activeProjectId) {
                await Promise.all([loadProjectDetail(activeProjectId), refreshProjectsList()]);
              }
            }}
          />
        ) : activeView === 'settings' ? (
          <SettingsView />
        ) : (
          <div className="flex min-h-0 flex-1">
            {/* Center Chat Column */}
            <div className="flex min-h-0 min-w-0 flex-1 flex-col">
              <ChatView
                session={activeSession}
                repo={activeRepo}
                reposCount={repos.length}
                messages={messages}
                artifacts={artifacts}
                streamState={streamState}
                loading={sessionLoading}
                isRunning={isRunning}
                providerNameById={providerNameById}
                onQuickPrompt={(prompt, mode) => {
                  if (!activeSession) return;
                  void handleSendMessage({
                    content: prompt,
                    attachments: [],
                    mode: mode ?? activeSession.mode,
                    routingOverride: activeSession.routingOverride,
                  });
                }}
                onRetryTurn={handleRetryLastTurn}
                onSendQueuedPromptNow={handleSendQueuedPromptNow}
                onRemoveQueuedPrompt={handleRemoveQueuedPrompt}
                onSelectSession={(id) => {
                  setActiveSessionId(id);
                  setActiveView('chat');
                }}
                onOpenNewSession={() =>
                  setNewSessionState({ open: true, defaultProjectId: activeSession?.projectId ?? null })
                }
                onOpenNewRepo={() =>
                  setRepoModalState({ open: true, repo: null, linkToProjectId: null })
                }
                onDecideMcpApproval={async (requestId, decision, reason) => {
                  // The SSE `mcp_approval_resolved` event updates the card;
                  // this call only records the decision server-side.
                  await apiClient.decideMcpApproval(requestId, {
                    decision,
                    ...(reason ? { reason } : {}),
                  });
                }}
              />

              <Composer
                session={activeSession}
                providerStatuses={providerStatuses}
                policy={routingPolicy}
                skills={skills}
                projects={projects}
                availableRunnerLabels={availableRunnerLabels}
                isRunning={isRunning}
                contextUsage={contextUsage}
                latestShipRun={shipStatus?.shipRun ?? null}
                canExecutePlan={
                  artifacts.length > 0 || messages.some((m) => m.role === 'assistant')
                }
                onExecutePlan={() =>
                  handleExecuteAutopilot({
                    shipMode: activeSession?.shipPolicy?.mode ?? 'pr_only',
                  })
                }
                onStartFollowUpPatch={handleStartFollowUpPatch}
                onForkSession={handleForkSession}
                onSend={handleSendMessage}
                onChangeMode={handleChangeMode}
                onChangeRouting={handleChangeRouting}
                onToggleHomelab={handleToggleHomelab}
                onToggleComputerUse={handleToggleComputerUse}
                onChangeRequiredLabels={handleUpdateSessionLabels}
                runners={runners}
                runnerTokens={runnerTokens}
                onChangePreferredRunner={handleChangePreferredRunner}
                onCancel={handleCancelTurn}
              />
            </div>

            {/* Right Inspector Drawer (Spec / Changes / Ship / Context) */}
            <SideDrawer
              open={rightDrawerOpen}
              onClose={() => setRightDrawerOpen(false)}
              activeTab={rightDrawerTab}
              onChangeTab={setRightDrawerTab}
              session={activeSession}
              projectDetail={
                activeSession?.projectId &&
                activeProjectDetail?.project.id === activeSession.projectId
                  ? activeProjectDetail
                  : null
              }
              onUpdateProjectContextSelection={async (selection) => {
                if (!activeSession) return;
                await handleUpdateSessionFields(activeSession.id, {
                  projectContextSelection: selection,
                });
              }}
              onToggleComputerUse={handleToggleComputerUse}
              onCloseBrowser={handleCloseBrowser}
              runners={runners}
              runnerTokens={runnerTokens}
              onChangePreferredRunner={handleChangePreferredRunner}
              contextUsage={contextUsage}
              onPromoteArtifactToProject={handlePromoteArtifactToProject}
              artifacts={artifacts}
              onSaveArtifact={handleSaveArtifact}
              onExecuteAutopilot={handleExecuteAutopilot}
              diff={diff}
              diffLoading={diffLoading}
              diffError={diffError}
              onRefreshDiff={async () => {
                if (activeSessionId) await refreshDiff(activeSessionId);
              }}
              shipStatus={shipStatus}
              shipLoading={shipLoading}
              shipError={shipError}
              onRefreshShip={async () => {
                if (activeSessionId) await refreshShip(activeSessionId);
              }}
              onStartShip={handleStartShip}
              onCancelShip={handleCancelShip}
              onRetryShip={handleRetryShip}
              onSkipPrReview={handleSkipPrReview}
              onSelectSession={(id) => {
                setActiveSessionId(id);
                setActiveView('chat');
              }}
              onStartFollowUpPatch={handleStartFollowUpPatch}
              onForkSession={handleForkSession}
            />
          </div>
        )}
      </div>

      {/* Mobile Bottom Navigation (< lg) */}
      <MobileBottomNav
        activeView={activeView}
        dashboardTab={dashboardTab}
        needsInputCount={dashboardNeedsInputCount}
        onSelectOverview={() => {
          setDashboardTab('overview');
          setActiveView('dashboard');
        }}
        onSelectAnalytics={() => {
          setDashboardTab('analytics');
          setActiveView('dashboard');
        }}
        onSelectChats={() => setActiveView('chat')}
        onOpenMore={() => setSidebarOpen(true)}
      />

      {/* Modals */}
      {newProjectOpen && (
        <ProjectModal
          repos={repos}
          availableRunnerLabels={availableRunnerLabels}
          runners={runners}
          runnerTokens={runnerTokens}
          onClose={() => setNewProjectOpen(false)}
          onCreated={(created) => {
            setProjects((prev) => [...prev, created]);
            setActiveProjectId(created.id);
            setActiveView('project');
            setNewProjectOpen(false);
          }}
        />
      )}

      {repoModalState.open && (
        <RepoModal
          repo={repoModalState.repo}
          githubPats={githubPats}
          onManageGitHubPats={() => {
            setRepoModalState({ open: false, repo: null, linkToProjectId: null });
            setActiveView('routing');
          }}
          onClose={() => setRepoModalState({ open: false, repo: null, linkToProjectId: null })}
          onSaved={async (saved) => {
            setRepos((prev) => {
              const exists = prev.some((r) => r.id === saved.id);
              return exists
                ? prev.map((r) => (r.id === saved.id ? saved : r))
                : [...prev, saved].sort((a, b) => a.name.localeCompare(b.name));
            });
            const linkTarget = repoModalState.linkToProjectId;
            setRepoModalState({ open: false, repo: null, linkToProjectId: null });
            if (linkTarget) {
              await apiClient.linkRepoToProject(linkTarget, saved.id).catch(() => {});
              await Promise.all([loadProjectDetail(linkTarget), refreshProjectsList()]);
            }
          }}
          onDeleted={async (repoId) => {
            setRepos((prev) => prev.filter((r) => r.id !== repoId));
            setSessions((prev) =>
              prev.map((s) => (s.repoId === repoId ? { ...s, repoId: null } : s)),
            );
            setProjects((prev) =>
              prev.map((p) => ({
                ...p,
                repoIds: p.repoIds.filter((id) => id !== repoId),
              })),
            );
            if (activeProjectId && activeView === 'project') {
              await loadProjectDetail(activeProjectId).catch(() => {});
            }
          }}
        />
      )}

      {newSessionState.open && (
        <NewSessionModal
          projects={projects}
          defaultProjectId={newSessionState.defaultProjectId}
          repos={repos}
          defaultRepoId={null}
          providerStatuses={providerStatuses}
          policy={routingPolicy}
          availableRunnerLabels={availableRunnerLabels}
          runners={runners}
          runnerTokens={runnerTokens}
          onClose={() => setNewSessionState({ open: false, defaultProjectId: null })}
          onCreated={(session) => {
            setSessions((prev) => [session, ...prev]);
            setActiveSessionId(session.id);
            setActiveView('chat');
            setNewSessionState({ open: false, defaultProjectId: null });
          }}
          onRequestAddRepo={() =>
            setRepoModalState({ open: true, repo: null, linkToProjectId: null })
          }
        />
      )}

    </div>
  );
}

export function App() {
  // Mounted at the App root so the update prompt works on every view (and the
  // sign-in screen) outside the shell's overflow-hidden scroll containers.
  const { updateAvailable, availableVersion, dismiss, reload } = useAppUpdate();

  return (
    <AuthProvider>
      <WorkspaceShell />
      {updateAvailable && (
        <UpdateToast version={availableVersion} onReload={reload} onDismiss={dismiss} />
      )}
    </AuthProvider>
  );
}
