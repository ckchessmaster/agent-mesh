import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  DEFAULT_OPENROUTER_ANTHROPIC_BASE_URL,
  DEFAULT_OPENROUTER_OPENAI_BASE_URL,
  formatAuthVaultBundleKey,
  getDefaultOpenRouterBaseUrl,
  HarnessTypeSchema,
  MAX_PROVIDER_HTTP_TIMEOUT_MS,
  MIN_PROVIDER_HTTP_TIMEOUT_MS,
  resolveProviderKind,
  RoutingTierSchema,
  THINKING_LEVELS,
  type CliHarnessAuthStatus,
  type CompanionAuthStatus,
  type DiscoveredModel,
  type HarnessType,
  type ProviderKind,
  type ProviderQuotaUnit,
  type RoutingTier,
  type RoutingTierTarget,
  type ScheduleWindow,
  type ThinkingLevel,
} from '@agentmesh/shared';
import {
  Activity,
  ArrowDown,
  ArrowUp,
  BarChart3,
  Check,
  Clock,
  Cloud,
  Coins,
  Download,
  Edit3,
  KeyRound,
  Layers,
  Loader2,
  LogIn,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldAlert,
  Sparkles,
  Star,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import { apiClient } from '../api/client';
import type {
  AuthVaultListResponse,
  CliAuthStatusResponse,
  CliCompanionDto,
  CreateCliCompanionInput,
  CreateProviderInput,
  DiscoverModelsResponse,
  GitHubPatDto,
  ProviderAccountDto,
  ProviderQuotaWindow,
  ProviderStatusItem,
  RoutingPolicyDto,
  RunnerDto,
  StrataInstanceDto,
  UpdateCliCompanionInput,
  UpdateProviderInput,
  UsageRollupResult,
  WorkHoursOverride,
} from '../api/types';
import { formatContextTokens } from '../utils/context-usage';
import {
  formatCooldownRemaining,
  formatQuotaReset,
  formatScheduleWindow,
  formatTokens,
  formatUsd,
} from '../utils/format';
import { resolveProvider } from '../utils/providers';
import { getTimezoneOptions } from '../utils/timezones';
import { ApiKeysPanel } from './ApiKeysPanel';
import { CliLoginModal } from './CliLoginModal';
import { ModelSelectorDropdown } from './ModelSelectorDropdown';

export function shouldSyncPolicyFromProp(isDirty: boolean, isSaving: boolean): boolean {
  return !isDirty && !isSaving;
}

export function prunePolicyDraftTiers(
  draft: RoutingPolicyDto,
  validProviderIds: ReadonlySet<string>,
): RoutingPolicyDto {
  if (validProviderIds.size === 0) return draft;
  return {
    ...draft,
    tiers: {
      high: (draft.tiers.high ?? []).filter((t) => validProviderIds.has(t.providerId)),
      medium: (draft.tiers.medium ?? []).filter((t) => validProviderIds.has(t.providerId)),
      low: (draft.tiers.low ?? []).filter((t) => validProviderIds.has(t.providerId)),
    },
  };
}

export interface RoutingConsoleProps {
  providerStatuses: ProviderStatusItem[];
  policy: RoutingPolicyDto | null;
  workHoursOverride: WorkHoursOverride;
  onChangeWorkHours: (override: WorkHoursOverride) => Promise<void>;
  onRefreshAll: (refreshBalance?: boolean) => Promise<void>;
  /** Immediate callback when routing policy is saved so parent state updates without waiting for full refresh. */
  onPolicySaved?: (policy: RoutingPolicyDto) => void;
  /** Configured global GitHub PATs (optional for backwards-compatible callers/tests). */
  githubPats?: GitHubPatDto[];
  /** Refresh callback invoked after creating, editing, or deleting a global PAT. */
  onRefreshGitHubPats?: () => Promise<void>;
  /** Optional initial CLI auth snapshot (useful for SSR/tests). */
  initialCliAuthStatus?: CliAuthStatusResponse | null;
  /** Optional initial DB companions list (useful for SSR/tests). */
  initialCompanions?: CliCompanionDto[];
  /** Navigate to the top-level Fleet view (Strata fleet & runners). */
  onOpenFleet?: () => void;
  /** Connected runners (for per-runner CLI authentication inspection & login). */
  runners?: RunnerDto[];
}

const HARNESS_LABELS: Record<HarnessType, string> = {
  agy: 'Antigravity',
  copilot: 'Copilot',
  claude: 'Claude',
  codex: 'Codex',
};

export interface CliAuthBadgeInfo {
  label: 'Signed in' | 'Sign in needed' | 'CLI missing' | 'Runner offline' | 'Checking...';
  badgeClass: string;
  canSignIn: boolean;
  isAuthenticated: boolean;
  detail: string | null;
}

export function resolveCliAuthBadge(
  cliAuthStatus: CliAuthStatusResponse | null,
  harness: HarnessType,
  loading = false,
): CliAuthBadgeInfo {
  if (!cliAuthStatus) {
    if (loading) {
      return {
        label: 'Checking...',
        badgeClass: 'border-zinc-500/35 bg-zinc-500/15 text-slate-700 dark:text-zinc-400',
        canSignIn: true,
        isAuthenticated: false,
        detail: null,
      };
    }
    return {
      label: 'Runner offline',
      badgeClass: 'border-amber-600/35 dark:border-amber-500/35 bg-amber-500/15 text-amber-800 dark:text-amber-400',
      canSignIn: false,
      isAuthenticated: false,
      detail: null,
    };
  }

  if (!cliAuthStatus.runnerOnline) {
    return {
      label: 'Runner offline',
      badgeClass: 'border-amber-600/35 dark:border-amber-500/35 bg-amber-500/15 text-amber-800 dark:text-amber-400',
      canSignIn: false,
      isAuthenticated: false,
      detail: cliAuthStatus.error,
    };
  }

  const entry: CliHarnessAuthStatus | undefined = cliAuthStatus.statuses.find(
    (s) => s.harness === harness,
  );
  if (!entry || !entry.available) {
    return {
      label: 'CLI missing',
      badgeClass: 'border-zinc-500/35 bg-zinc-500/15 text-slate-700 dark:text-zinc-400',
      canSignIn: false,
      isAuthenticated: false,
      detail: entry?.detail ?? null,
    };
  }

  if (entry.authenticated) {
    return {
      label: 'Signed in',
      badgeClass: 'border-emerald-600/35 dark:border-emerald-500/35 bg-emerald-500/15 text-emerald-700 dark:text-emerald-400',
      canSignIn: true,
      isAuthenticated: true,
      detail: entry.detail ?? entry.authMethod ?? null,
    };
  }

  return {
    label: 'Sign in needed',
    badgeClass: 'border-amber-600/35 dark:border-amber-500/35 bg-amber-500/15 text-amber-800 dark:text-amber-400',
    canSignIn: true,
    isAuthenticated: false,
    detail: entry.detail ?? null,
  };
}

const TIER_LABELS: Record<RoutingTier, string> = {
  high: 'High',
  medium: 'Medium',
  low: 'Low',
};

const TIER_DESCRIPTIONS: Record<RoutingTier, string> = {
  high: 'Frontier reasoning & complex tasks',
  medium: 'Balanced everyday coding & chat',
  low: 'Fast & low-cost quick turns',
};

function healthBadgeStyle(state: string): string {
  switch (state) {
    case 'healthy':
      return 'border-emerald-600/35 dark:border-emerald-500/35 bg-emerald-500/15 text-emerald-700 dark:text-emerald-400';
    case 'degraded':
      return 'border-amber-600/35 dark:border-amber-500/35 bg-amber-500/15 text-amber-800 dark:text-amber-400';
    case 'cooldown':
      return 'border-rose-600/35 dark:border-rose-500/35 bg-rose-500/15 text-rose-700 dark:text-rose-400';
    default:
      return 'border-zinc-500/35 bg-zinc-500/15 text-slate-700 dark:text-zinc-400';
  }
}

export function RoutingConsole({
  providerStatuses,
  policy,
  workHoursOverride,
  onChangeWorkHours,
  onRefreshAll,
  onPolicySaved,
  githubPats = [],
  onRefreshGitHubPats,
  initialCliAuthStatus = null,
  initialCompanions = [],
  onOpenFleet,
  runners = [],
}: RoutingConsoleProps) {
  const [usageDays, setUsageDays] = useState<number>(7);
  const [usage, setUsage] = useState<UsageRollupResult | null>(null);
  const [usageLoading, setUsageLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [resettingId, setResettingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  // CLI authentication status & interactive login modal state
  const [cliAuthStatus, setCliAuthStatus] = useState<CliAuthStatusResponse | null>(
    initialCliAuthStatus,
  );
  const [cliAuthLoading, setCliAuthLoading] = useState(initialCliAuthStatus === null);
  const [selectedAuthRunnerId, setSelectedAuthRunnerId] = useState<string | undefined>(() => {
    if (initialCliAuthStatus?.runnerId) return initialCliAuthStatus.runnerId;
    const preferredLinux =
      runners.find((r) => r.platform === 'linux' && r.role === 'pooled') ??
      runners.find((r) => r.platform === 'linux');
    return preferredLinux?.runnerId ?? runners[0]?.runnerId;
  });
  const [authVault, setAuthVault] = useState<AuthVaultListResponse | null>(null);
  const [authVaultBusy, setAuthVaultBusy] = useState<'capture' | 'sync' | string | null>(null);
  const [authVaultNotice, setAuthVaultNotice] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);
  const [cliLoginTarget, setCliLoginTarget] = useState<{
    target?: 'harness' | 'companion';
    harness?: HarnessType;
    companionId?: string;
    companionName?: string;
    cliProfile?: string;
    runnerId?: string;
    reauthenticate?: boolean;
  } | null>(null);
  const [cliAuthRevision, setCliAuthRevision] = useState(0);

  // DB-managed CLI companions state
  const [companions, setCompanions] = useState<CliCompanionDto[]>(initialCompanions);
  const [companionModalOpen, setCompanionModalOpen] = useState(false);
  const [editingCompanion, setEditingCompanion] = useState<CliCompanionDto | null>(null);
  const [installingCompanionId, setInstallingCompanionId] = useState<string | null>(null);
  const [deletingCompanionId, setDeletingCompanionId] = useState<string | null>(null);
  const [companionInstallNotice, setCompanionInstallNotice] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);

  // Editable policy draft + auto-save queue
  const [policyDraft, setPolicyDraft] = useState<RoutingPolicyDto | null>(policy);
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [policySavedNotice, setPolicySavedNotice] = useState(false);
  const [policyError, setPolicyError] = useState<string | null>(null);
  const policyDirtyRef = useRef(false);
  const savingPolicyRef = useRef(false);
  const pendingSaveRef = useRef<RoutingPolicyDto | null>(null);
  const savedNoticeTimerRef = useRef<number | null>(null);

  // Per-tier inline "+ Add Model" state + lazy discovered models cache
  const [tierAddDraft, setTierAddDraft] = useState<
    Record<RoutingTier, { open: boolean; providerId: string; modelId: string }>
  >({
    high: { open: false, providerId: '', modelId: '' },
    medium: { open: false, providerId: '', modelId: '' },
    low: { open: false, providerId: '', modelId: '' },
  });
  const [discoveredByProvider, setDiscoveredByProvider] = useState<
    Record<string, { loading: boolean; models: DiscoveredModel[] }>
  >({});

  // Add/Edit provider modal state
  const [providerModalOpen, setProviderModalOpen] = useState(false);
  const [editingProvider, setEditingProvider] = useState<ProviderAccountDto | null>(null);

  // Add/Edit global GitHub PAT modal state
  const [patModalOpen, setPatModalOpen] = useState(false);
  const [editingPat, setEditingPat] = useState<GitHubPatDto | null>(null);
  const [patBusyId, setPatBusyId] = useState<string | null>(null);

  useEffect(() => {
    // Preserve in-progress local edits or failed saves across 30s background polls
    if (!shouldSyncPolicyFromProp(policyDirtyRef.current, savingPolicyRef.current)) return;
    setPolicyDraft(policy);
  }, [policy]);

  useEffect(() => {
    return () => {
      if (savedNoticeTimerRef.current !== null) {
        window.clearTimeout(savedNoticeTimerRef.current);
      }
    };
  }, []);

  const loadCompanions = useCallback(async () => {
    try {
      const list = await apiClient.listCompanions();
      setCompanions(list);
    } catch {
      // Non-fatal; older servers may not expose /api/companions
    }
  }, []);

  const loadAuthVault = useCallback(async () => {
    try {
      const res = await apiClient.listAuthVault();
      setAuthVault(res);
    } catch {
      // Non-fatal; older servers may not expose /api/auth-vault
    }
  }, []);

  const loadCliAuthStatus = useCallback(
    async (runnerIdOverride?: string) => {
      const targetRunnerId =
        runnerIdOverride !== undefined ? runnerIdOverride : selectedAuthRunnerId;
      setCliAuthLoading(true);
      try {
        const res = await apiClient.getCliAuthStatus(undefined, targetRunnerId);
        setCliAuthStatus(res);
        if (!targetRunnerId && res.runnerId) {
          setSelectedAuthRunnerId(res.runnerId);
        }
      } catch (err) {
        setCliAuthStatus({
          runnerOnline: false,
          statuses: [],
          error: err instanceof Error ? err.message : 'Failed to check CLI auth status',
        });
      } finally {
        setCliAuthLoading(false);
      }
    },
    [selectedAuthRunnerId],
  );

  useEffect(() => {
    let active = true;
    const initCliAuth = async () => {
      setCliAuthLoading(true);
      try {
        const [authRes, compList, vaultRes] = await Promise.all([
          apiClient.getCliAuthStatus(undefined, selectedAuthRunnerId),
          apiClient.listCompanions().catch(() => null),
          apiClient.listAuthVault().catch(() => null),
        ]);
        if (active) {
          setCliAuthStatus(authRes);
          if (!selectedAuthRunnerId && authRes.runnerId) {
            setSelectedAuthRunnerId(authRes.runnerId);
          }
          if (compList) setCompanions(compList);
          if (vaultRes) setAuthVault(vaultRes);
        }
      } catch (err) {
        if (active) {
          setCliAuthStatus({
            runnerOnline: false,
            statuses: [],
            error: err instanceof Error ? err.message : 'Failed to check CLI auth status',
          });
        }
      } finally {
        if (active) setCliAuthLoading(false);
      }
    };
    void initCliAuth();
    return () => {
      active = false;
    };
  }, []);

  // Live 1s ticker for cooldown countdowns
  useEffect(() => {
    const hasCooldown = providerStatuses.some((s) => s.inCooldown);
    if (!hasCooldown) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [providerStatuses]);

  // Fetch usage ledger
  useEffect(() => {
    let active = true;
    const loadUsage = async () => {
      setUsageLoading(true);
      try {
        const res = await apiClient.getRoutingUsage(usageDays);
        if (active) setUsage(res);
      } catch (err) {
        if (active) {
          setError(err instanceof Error ? err.message : 'Failed to load usage ledger');
        }
      } finally {
        if (active) setUsageLoading(false);
      }
    };
    void loadUsage();
    return () => {
      active = false;
    };
  }, [usageDays]);

  const handleRefresh = async (refreshBalance = false) => {
    setRefreshing(true);
    setError(null);
    try {
      await Promise.all([
        onRefreshAll(refreshBalance),
        apiClient.getRoutingUsage(usageDays).then(setUsage),
        loadCliAuthStatus(),
        loadCompanions(),
        loadAuthVault(),
        onRefreshGitHubPats?.(),
      ]);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Refresh failed');
    } finally {
      setRefreshing(false);
    }
  };

  const handleInstallCompanion = async (
    companion: CliCompanionDto,
    opts: { allRunners?: boolean } = {},
  ) => {
    setInstallingCompanionId(companion.id);
    setCompanionInstallNotice(null);
    setError(null);
    try {
      const targetRunnerId =
        opts.allRunners ? undefined : (selectedAuthRunnerId ?? cliAuthStatus?.runnerId ?? undefined);
      const res = await apiClient.installCompanion(
        companion.id,
        opts.allRunners
          ? { allRunners: true }
          : targetRunnerId
            ? { runnerId: targetRunnerId }
            : {},
      );
      if (res.results && res.results.length > 0) {
        const installedCount = res.results.filter((r) => r.ok).length;
        const skippedCount = res.results.filter((r) => r.skipped).length;
        const unreachableCount = res.results.filter((r) => r.unreachable).length;
        const failed = res.results.filter((r) => !r.ok && !r.skipped && !r.unreachable);
        const parts: string[] = [];
        if (installedCount > 0) parts.push(`${installedCount} installed/updated`);
        if (skippedCount > 0) parts.push(`${skippedCount} skipped`);
        if (unreachableCount > 0) parts.push(`${unreachableCount} unreachable (network)`);
        if (failed.length > 0) {
          parts.push(
            `${failed.length} failed (${failed.map((f) => `${f.hostname}: ${f.error ?? `exit ${f.exitCode}`}`).join('; ')})`,
          );
        }
        setCompanionInstallNotice({
          ok: failed.length === 0,
          message: `${companion.name} across ${res.results.length} runner(s): ${parts.join(', ') || 'completed'}`,
        });
      } else {
        setCompanionInstallNotice({
          ok: res.ok,
          message: res.ok
            ? `Installed ${companion.name}${res.output ? `: ${res.output.trim().split('\n').slice(-1)[0]}` : ''}`
            : res.skipped
              ? `Skipped ${companion.name}: ${res.error || 'No compatible install script or labels'}`
              : res.unreachable
                ? `${companion.name} unreachable (network): ${res.error || 'Check VPN/Tailscale connectivity'}`
                : `Install failed for ${companion.name}: ${res.error || res.output || `exit code ${res.exitCode}`}`,
        });
      }
      await loadCliAuthStatus();
    } catch (err) {
      setCompanionInstallNotice({
        ok: false,
        message: `Install failed for ${companion.name}: ${err instanceof Error ? err.message : 'Unknown error'}`,
      });
    } finally {
      setInstallingCompanionId(null);
    }
  };

  const handleDeleteCompanion = async (companion: CliCompanionDto) => {
    if (!window.confirm(`Delete CLI companion "${companion.name}"?`)) return;
    setDeletingCompanionId(companion.id);
    setError(null);
    try {
      await apiClient.deleteCompanion(companion.id);
      await Promise.all([loadCompanions(), loadCliAuthStatus()]);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete companion');
    } finally {
      setDeletingCompanionId(null);
    }
  };

  const handleCliLoginCompleted = async () => {
    setCliLoginTarget(null);
    await Promise.all([loadCliAuthStatus(), loadAuthVault()]);
    setCliAuthRevision((n) => n + 1);
  };

  const handleCliLoginClosed = () => {
    setCliLoginTarget(null);
    void loadCliAuthStatus();
    void loadAuthVault();
  };

  const handleCaptureAuthVault = async () => {
    setAuthVaultBusy('capture');
    setAuthVaultNotice(null);
    try {
      const targetRunnerId =
        selectedAuthRunnerId ?? cliAuthStatus?.runnerId ?? undefined;
      const res = await apiClient.captureAuthVault(
        targetRunnerId ? { runnerId: targetRunnerId } : undefined,
      );
      await Promise.all([loadAuthVault(), loadCliAuthStatus()]);
      const nonPortableHint =
        res.nonPortable.length > 0
          ? ` (${res.nonPortable.length} OS-keyring only: ${res.nonPortable.map((n) => n.scopeKey).join(', ')})`
          : '';
      setAuthVaultNotice({
        ok: true,
        message: `Captured ${res.capturedCount} credential bundle(s) from ${res.runnerId}${nonPortableHint}.`,
      });
    } catch (err) {
      setAuthVaultNotice({
        ok: false,
        message: err instanceof Error ? err.message : 'Failed to capture credentials from runner',
      });
    } finally {
      setAuthVaultBusy(null);
    }
  };

  const handleSyncAuthVault = async () => {
    setAuthVaultBusy('sync');
    setAuthVaultNotice(null);
    try {
      const res = await apiClient.syncAuthVault();
      await loadAuthVault();
      setAuthVaultNotice({
        ok: true,
        message: `Pushed ${res.bundleCount} vault bundle(s) to ${res.runnerIds.length} online runner(s).`,
      });
    } catch (err) {
      setAuthVaultNotice({
        ok: false,
        message: err instanceof Error ? err.message : 'Failed to sync vault to runners',
      });
    } finally {
      setAuthVaultBusy(null);
    }
  };

  const handleDeleteAuthVaultBundle = async (bundleId: string, label: string) => {
    setAuthVaultBusy(bundleId);
    setAuthVaultNotice(null);
    try {
      await apiClient.deleteAuthVaultBundle(bundleId);
      await Promise.all([loadAuthVault(), loadCliAuthStatus()]);
      setAuthVaultNotice({
        ok: true,
        message: `Cleared synced auth for ${label} from vault and online runners.`,
      });
    } catch (err) {
      setAuthVaultNotice({
        ok: false,
        message: err instanceof Error ? err.message : 'Failed to clear synced auth',
      });
    } finally {
      setAuthVaultBusy(null);
    }
  };

  const handleResetHealth = async (providerId: string) => {
    setResettingId(providerId);
    setError(null);
    try {
      await apiClient.resetProviderHealth(providerId);
      await onRefreshAll(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to reset provider health');
    } finally {
      setResettingId(null);
    }
  };

  const handleToggleEnabled = async (provider: ProviderAccountDto) => {
    setError(null);
    try {
      await apiClient.updateProvider(provider.id, { enabled: !provider.enabled });
      await onRefreshAll(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update provider');
    }
  };

  const handleDeleteProvider = async (provider: ProviderAccountDto) => {
    if (!window.confirm(`Delete provider "${provider.name}" (${provider.id})?`)) return;
    setError(null);
    try {
      await apiClient.deleteProvider(provider.id);
      await onRefreshAll(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete provider');
    }
  };

  const handleSetDefaultPat = async (pat: GitHubPatDto) => {
    setPatBusyId(pat.id);
    setError(null);
    try {
      await apiClient.updateGitHubPat(pat.id, { isDefault: true });
      await onRefreshGitHubPats?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update default GitHub PAT');
    } finally {
      setPatBusyId(null);
    }
  };

  const handleDeletePat = async (pat: GitHubPatDto) => {
    if (
      !window.confirm(
        `Delete GitHub PAT "${pat.name}"? Any repositories configured to use it will lose their linked token.`,
      )
    ) {
      return;
    }
    setPatBusyId(pat.id);
    setError(null);
    try {
      await apiClient.deleteGitHubPat(pat.id);
      await onRefreshGitHubPats?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete GitHub PAT');
    } finally {
      setPatBusyId(null);
    }
  };

  const providerStatusMap = new Map(providerStatuses.map((s) => [s.provider.id, s]));
  const providerDirectory = new Map(
    providerStatuses.map((s) => [s.provider.id, s.provider]),
  );
  const validProviderIds = new Set(providerDirectory.keys());

  const persistPolicyDraft = async (nextDraft: RoutingPolicyDto) => {
    const sanitized = prunePolicyDraftTiers(nextDraft, validProviderIds);
    policyDirtyRef.current = true;
    setPolicyDraft(sanitized);
    setPolicyError(null);
    pendingSaveRef.current = sanitized;

    if (savingPolicyRef.current) {
      return;
    }

    savingPolicyRef.current = true;
    setSavingPolicy(true);
    try {
      while (pendingSaveRef.current) {
        const toSave = pendingSaveRef.current;
        pendingSaveRef.current = null;
        const saved = await apiClient.updateRoutingPolicy({
          tiers: toSave.tiers,
          modeDefaults: toSave.modeDefaults,
          failoverConfig: toSave.failoverConfig,
          workHoursOverride: toSave.workHoursOverride,
        });
        if (!pendingSaveRef.current) {
          policyDirtyRef.current = false;
          setPolicyDraft(saved);
          onPolicySaved?.(saved);
          setPolicySavedNotice(true);
          if (savedNoticeTimerRef.current !== null) {
            window.clearTimeout(savedNoticeTimerRef.current);
          }
          savedNoticeTimerRef.current = window.setTimeout(
            () => setPolicySavedNotice(false),
            2000,
          );
        }
      }
    } catch (err) {
      policyDirtyRef.current = true;
      setPolicyError(err instanceof Error ? err.message : 'Failed to save routing policy');
    } finally {
      savingPolicyRef.current = false;
      setSavingPolicy(false);
    }
  };

  const handleSavePolicy = async () => {
    if (!policyDraft) return;
    await persistPolicyDraft(policyDraft);
  };

  const ensureDiscoveredModels = useCallback(
    async (providerId: string, forceRefresh = false) => {
      if (!providerId) return;
      const existing = discoveredByProvider[providerId];
      if (!forceRefresh && existing && (existing.loading || existing.models.length > 0)) return;
      const status = providerStatuses.find((s) => s.provider.id === providerId);
      if (!status) return;
      const p = status.provider;
      setDiscoveredByProvider((prev) => ({
        ...prev,
        [providerId]: { loading: true, models: prev[providerId]?.models ?? [] },
      }));
      try {
        const res = await apiClient.discoverProviderModels({
          kind: p.kind,
          harnessType: p.harnessType,
          accountId: p.id,
          baseUrl: p.baseUrl,
          companionId: p.companionId ?? null,
          strataRunnerId: p.strataRunnerId ?? null,
          strataInstanceId: p.strataInstanceId ?? null,
        });
        setDiscoveredByProvider((prev) => ({
          ...prev,
          [providerId]: { loading: false, models: res.models ?? [] },
        }));
      } catch {
        setDiscoveredByProvider((prev) => ({
          ...prev,
          [providerId]: { loading: false, models: [] },
        }));
      }
    },
    [discoveredByProvider, providerStatuses],
  );

  const openTierAdd = (tier: RoutingTier) => {
    const firstProvider = providerStatuses[0]?.provider;
    const providerId = firstProvider?.id ?? '';
    const modelId = firstProvider?.modelId ?? '';
    setTierAddDraft((prev) => ({
      ...prev,
      [tier]: { open: true, providerId, modelId },
    }));
    if (providerId) {
      void ensureDiscoveredModels(providerId);
    }
  };

  const moveTierTarget = (tier: RoutingTier, idx: number, dir: -1 | 1) => {
    if (!policyDraft) return;
    const list = (policyDraft.tiers[tier] ?? []).filter((entry) =>
      providerDirectory.has(entry.providerId),
    );
    const target = idx + dir;
    if (target < 0 || target >= list.length) return;
    const tmp = list[idx]!;
    list[idx] = list[target]!;
    list[target] = tmp;
    void persistPolicyDraft({
      ...policyDraft,
      tiers: { ...policyDraft.tiers, [tier]: list },
    });
  };

  const removeTierTarget = (tier: RoutingTier, idx: number) => {
    if (!policyDraft) return;
    const validList = (policyDraft.tiers[tier] ?? []).filter((entry) =>
      providerDirectory.has(entry.providerId),
    );
    void persistPolicyDraft({
      ...policyDraft,
      tiers: {
        ...policyDraft.tiers,
        [tier]: validList.filter((_, i) => i !== idx),
      },
    });
  };

  const addTierTarget = (tier: RoutingTier, providerId: string, modelId: string) => {
    if (!policyDraft || !providerId) return;
    const trimmedModel = modelId.trim();
    const entry: RoutingTierTarget = trimmedModel
      ? { providerId, modelId: trimmedModel }
      : { providerId };
    const providerDefaultModel = providerDirectory.get(providerId)?.modelId?.trim() ?? '';
    const effectiveNew = trimmedModel || providerDefaultModel;
    const validList = (policyDraft.tiers[tier] ?? []).filter((t) =>
      providerDirectory.has(t.providerId),
    );
    const alreadyExists = validList.some((t) => {
      const effectiveExisting =
        t.modelId?.trim() || providerDirectory.get(t.providerId)?.modelId?.trim() || '';
      return t.providerId === providerId && effectiveExisting === effectiveNew;
    });
    if (!alreadyExists) {
      void persistPolicyDraft({
        ...policyDraft,
        tiers: {
          ...policyDraft.tiers,
          [tier]: [...validList, entry],
        },
      });
    }
    setTierAddDraft((prev) => ({
      ...prev,
      [tier]: { ...prev[tier], open: false },
    }));
  };
  const maxProviderTurns = Math.max(
    1,
    ...(usage?.byProvider.map((b) => b.turns) ?? [1]),
  );

  return (
    <div className="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain overflow-x-hidden px-3 py-4 sm:px-6 sm:py-5">
      <div className="mx-auto max-w-6xl min-w-0 space-y-6">
        {/* Console Header Actions */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold text-[var(--text-primary)]">
              Providers, Routing &amp; Quotas
            </h2>
            <p className="text-xs text-[var(--text-secondary)]">
              Live health checks, schedule windows, automatic failover chains, and usage ledger.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={refreshing}
              onClick={() => void handleRefresh(true)}
              className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 py-2 text-xs font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-elevated)] disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
              Refresh Status &amp; Quotas
            </button>
            <button
              type="button"
              onClick={() => {
                setEditingProvider(null);
                setProviderModalOpen(true);
              }}
              className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-3 py-2 text-xs font-medium text-white transition hover:bg-indigo-500"
            >
              <Plus className="h-3.5 w-3.5" />
              Add Provider
            </button>
          </div>
        </div>

        {error && (
          <div className="flex items-center gap-2 rounded-xl border border-rose-600/35 dark:border-rose-500/35 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-700 dark:text-rose-400">
            <ShieldAlert className="h-4 w-4 shrink-0" />
            <span>{error}</span>
          </div>
        )}

        {/* Section 0: CLI Authentication */}
        <section className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="flex items-center gap-2 text-sm font-semibold text-[var(--text-primary)]">
                <Terminal className="h-4 w-4 text-indigo-700 dark:text-indigo-400" />
                CLI Authentication
              </h3>
              <p className="text-xs text-[var(--text-secondary)]">
                Sign in interactively on the runner—no API keys needed for CLI harnesses.
              </p>
            </div>
            <div className="flex items-center gap-2">
              {cliAuthStatus && !cliAuthStatus.runnerOnline && (
                <span className="rounded-full border border-amber-600/35 dark:border-amber-500/35 bg-amber-500/15 px-2.5 py-0.5 text-[11px] font-semibold text-amber-800 dark:text-amber-400">
                  Runner offline
                </span>
              )}
              {cliAuthLoading && (
                <span className="inline-flex items-center gap-1 text-[11px] text-[var(--text-muted)]">
                  <Loader2 className="h-3 w-3 animate-spin" />
                  Checking…
                </span>
              )}
              <button
                type="button"
                disabled={authVaultBusy !== null || !cliAuthStatus?.runnerOnline}
                onClick={() => void handleCaptureAuthVault()}
                className="inline-flex items-center gap-1 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-subtle)] disabled:cursor-not-allowed disabled:opacity-45"
                title="Capture live CLI logins from the selected runner's native config directory into the encrypted Auth Vault"
              >
                {authVaultBusy === 'capture' ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Download className="h-3.5 w-3.5" />
                )}
                Capture from Runner
              </button>
              <button
                type="button"
                disabled={authVaultBusy !== null || (authVault?.bundles.length ?? 0) === 0}
                onClick={() => void handleSyncAuthVault()}
                className="inline-flex items-center gap-1 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-subtle)] disabled:cursor-not-allowed disabled:opacity-45"
                title="Push all Auth Vault bundles to connected runners"
              >
                {authVaultBusy === 'sync' ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Cloud className="h-3.5 w-3.5" />
                )}
                Sync All Runners
              </button>
              <button
                type="button"
                onClick={() => {
                  setEditingCompanion(null);
                  setCompanionModalOpen(true);
                }}
                className="inline-flex items-center gap-1 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-subtle)]"
              >
                <Plus className="h-3.5 w-3.5" />
                Add Companion
              </button>
            </div>
          </div>

          {authVaultNotice && (
            <div
              className={`mb-3 flex items-center justify-between gap-2 rounded-xl border px-3 py-2 text-xs ${
                authVaultNotice.ok
                  ? 'border-indigo-600/35 dark:border-indigo-500/35 bg-indigo-500/10 text-indigo-700 dark:text-indigo-300'
                  : 'border-rose-600/35 dark:border-rose-500/35 bg-rose-500/10 text-rose-700 dark:text-rose-400'
              }`}
            >
              <span className="min-w-0 break-words text-[11px]">{authVaultNotice.message}</span>
              <button
                type="button"
                onClick={() => setAuthVaultNotice(null)}
                className="shrink-0 rounded p-0.5 opacity-75 hover:opacity-100"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          {runners.length > 1 && (
            <div
              className="mb-3 flex flex-wrap items-center gap-1.5"
              role="group"
              aria-label="Target runner for CLI authentication"
            >
              <span className="text-[11px] font-medium text-[var(--text-muted)]">
                Runner:
              </span>
              {runners.map((runner) => {
                const activeRunnerId =
                  selectedAuthRunnerId ?? cliAuthStatus?.runnerId ?? runners[0]?.runnerId;
                const isSelected = runner.runnerId === activeRunnerId;
                return (
                  <button
                    key={runner.runnerId}
                    type="button"
                    onClick={() => {
                      setSelectedAuthRunnerId(runner.runnerId);
                      void loadCliAuthStatus(runner.runnerId);
                    }}
                    className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11px] font-medium transition ${
                      isSelected
                        ? 'border-indigo-600/45 dark:border-indigo-500/45 bg-indigo-500/15 text-indigo-700 dark:text-indigo-300'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    <span>{runner.runnerId}</span>
                    <span className="rounded bg-[var(--bg-surface)] px-1 py-0.5 font-mono text-[9px] text-[var(--text-muted)]">
                      {runner.platform}
                    </span>
                  </button>
                );
              })}
            </div>
          )}

          {companionInstallNotice && (
            <div
              className={`mb-3 flex items-center justify-between gap-2 rounded-xl border px-3 py-2 text-xs ${
                companionInstallNotice.ok
                  ? 'border-emerald-600/35 dark:border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                  : 'border-rose-600/35 dark:border-rose-500/35 bg-rose-500/10 text-rose-700 dark:text-rose-400'
              }`}
            >
              <span className="min-w-0 break-words font-mono text-[11px]">
                {companionInstallNotice.message}
              </span>
              <button
                type="button"
                onClick={() => setCompanionInstallNotice(null)}
                className="shrink-0 rounded p-0.5 opacity-75 hover:opacity-100"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
            {HarnessTypeSchema.options.map((harness) => {
              const info = resolveCliAuthBadge(cliAuthStatus, harness, cliAuthLoading);
              const vaultBundle = authVault?.bundles.find(
                (b) => b.scopeType === 'harness' && b.scopeKey === harness && b.cliProfile === '',
              );
              const bundleKey = formatAuthVaultBundleKey('harness', harness, '');
              const syncCapableRunners =
                authVault?.runners.filter((r) => r.authSyncEnabled) ?? [];
              const syncedCount = syncCapableRunners.filter((r) =>
                r.syncedKeys.includes(bundleKey),
              ).length;
              return (
                <div
                  key={harness}
                  className="flex min-w-0 flex-col justify-between gap-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 p-3"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="text-xs font-semibold text-[var(--text-primary)]">
                          {HARNESS_LABELS[harness]}
                        </span>
                        <span className="rounded bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                          {harness}
                        </span>
                      </div>
                      {info.detail && (
                        <div className="mt-1 truncate text-[10px] text-[var(--text-muted)]" title={info.detail}>
                          {info.detail}
                        </div>
                      )}
                      {vaultBundle && (
                        <div
                          className="mt-1 flex flex-wrap items-center gap-1 text-[10px] text-indigo-700 dark:text-indigo-300"
                          title={`Source: ${vaultBundle.sourceRunnerId ?? 'unknown'} (${vaultBundle.sourcePlatform ?? '?'})`}
                        >
                          <span className="inline-flex items-center gap-0.5 rounded bg-indigo-500/15 px-1.5 py-0.5 font-medium">
                            <Cloud className="h-2.5 w-2.5" />
                            Vault v{vaultBundle.version}
                          </span>
                          {vaultBundle.accountHint && (
                            <span className="truncate font-mono text-[9px] text-[var(--text-secondary)]">
                              {vaultBundle.accountHint}
                            </span>
                          )}
                          {syncCapableRunners.length > 0 && (
                            <span className="text-[9px] text-[var(--text-muted)]">
                              {syncedCount}/{syncCapableRunners.length} runners
                            </span>
                          )}
                        </div>
                      )}
                    </div>
                    <span
                      className={`shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-semibold ${info.badgeClass}`}
                    >
                      {info.label}
                    </span>
                  </div>

                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      disabled={!info.canSignIn}
                      onClick={() =>
                        setCliLoginTarget({
                          target: 'harness',
                          harness,
                          runnerId: selectedAuthRunnerId ?? cliAuthStatus?.runnerId ?? undefined,
                          reauthenticate: info.isAuthenticated,
                        })
                      }
                      className={`inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[11px] font-medium transition disabled:cursor-not-allowed disabled:opacity-45 ${
                        info.isAuthenticated
                          ? 'border border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                          : 'bg-indigo-600 text-white hover:bg-indigo-500'
                      }`}
                    >
                      <LogIn className="h-3 w-3" />
                      {info.isAuthenticated ? 'Re-authenticate' : 'Sign In'}
                    </button>
                    {vaultBundle && (
                      <button
                        type="button"
                        disabled={authVaultBusy !== null}
                        onClick={() =>
                          void handleDeleteAuthVaultBundle(
                            vaultBundle.id,
                            HARNESS_LABELS[harness],
                          )
                        }
                        title="Clear Synced Auth from Vault"
                        aria-label={`Clear Synced Auth for ${HARNESS_LABELS[harness]}`}
                        className="inline-flex items-center justify-center rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] p-1.5 text-[var(--text-muted)] transition hover:border-rose-500/40 hover:text-rose-600 dark:hover:text-rose-400 disabled:opacity-45"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>
                </div>
              );
            })}

            {(() => {
              const statusList: CompanionAuthStatus[] =
                cliAuthStatus?.companions && cliAuthStatus.companions.length > 0
                  ? cliAuthStatus.companions
                  : cliAuthStatus?.companion?.configured
                    ? [cliAuthStatus.companion]
                    : [];

              const dbMap = new Map(companions.map((c) => [c.id, c]));
              const seenIds = new Set<string>();
              const entries: Array<{
                key: string;
                status: CompanionAuthStatus | null;
                db: CliCompanionDto | null;
              }> = [];

              for (const st of statusList) {
                if (!st.configured) continue;
                const matchedDb = st.id ? dbMap.get(st.id) ?? null : null;
                if (matchedDb) seenIds.add(matchedDb.id);
                entries.push({
                  key: st.id ? `companion-${st.id}` : `companion-${st.name}`,
                  status: st,
                  db: matchedDb,
                });
              }

              for (const c of companions) {
                if (!seenIds.has(c.id)) {
                  entries.push({
                    key: `companion-${c.id}`,
                    status: null,
                    db: c,
                  });
                }
              }

              return entries.map(({ key, status: st, db }) => {
                const displayName = db?.name ?? st?.name ?? 'Companion';
                const isAuthed = st?.authenticated === true;
                const isUnauthed = st?.authenticated === false;
                const runnerOnline = Boolean(cliAuthStatus?.runnerOnline);
                const available = st?.available ?? false;
                const isDb = Boolean(db);
                const hasInstall = Boolean(
                  db?.installCommand?.trim() ||
                    db?.installCommandWindows?.trim() ||
                    st?.installConfigured,
                );
                const hasLogin = Boolean(
                  db ? db.loginCommand?.trim() : st?.configured,
                );
                const requiredLabels = db?.requiredRunnerLabels ?? [];
                const isInstalling = Boolean(db && installingCompanionId === db.id);
                const isDeleting = Boolean(db && deletingCompanionId === db.id);

                const badgeLabel = !runnerOnline
                  ? 'Runner offline'
                  : !available
                    ? 'Not installed'
                    : isAuthed
                      ? 'Signed in'
                      : isUnauthed
                        ? 'Sign in needed'
                        : 'Configured';
                const badgeClass = !runnerOnline || !available
                  ? 'border-rose-600/35 dark:border-rose-500/35 bg-rose-500/15 text-rose-700 dark:text-rose-400'
                  : isAuthed
                    ? 'border-emerald-600/35 dark:border-emerald-500/35 bg-emerald-500/15 text-emerald-700 dark:text-emerald-400'
                    : isUnauthed
                      ? 'border-amber-600/35 dark:border-amber-500/35 bg-amber-500/15 text-amber-800 dark:text-amber-400'
                      : 'border-indigo-600/35 dark:border-indigo-500/35 bg-indigo-500/15 text-indigo-700 dark:text-indigo-300';
                const canSignIn = Boolean(runnerOnline && available && hasLogin);

                return (
                  <div
                    key={key}
                    className="flex min-w-0 flex-col justify-between gap-2.5 rounded-xl border border-indigo-600/35 dark:border-indigo-500/30 bg-[var(--bg-elevated)]/60 p-3"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
                            {displayName}
                          </span>
                          <span className="rounded bg-indigo-500/15 px-1.5 py-0.5 font-mono text-[10px] text-indigo-700 dark:text-indigo-300">
                            {db?.binary ?? st?.binary ?? 'companion'}
                          </span>
                          {st?.source === 'helm' && (
                            <span className="rounded bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[9px] text-[var(--text-muted)]">
                              helm
                            </span>
                          )}
                          {requiredLabels.map((label) => (
                            <span
                              key={label}
                              className="rounded border border-sky-600/30 dark:border-sky-500/30 bg-sky-500/10 px-1.5 py-0.5 font-mono text-[9px] text-sky-700 dark:text-sky-300"
                              title={`Restricted to runners with label "${label}"`}
                            >
                              {label}
                            </span>
                          ))}
                        </div>
                        {st?.detail && (
                          <div
                            className="mt-1 whitespace-pre-line break-words text-[10px] leading-relaxed text-[var(--text-muted)]"
                            title={st.detail}
                          >
                            {st.detail}
                          </div>
                        )}
                        {(() => {
                          const companionId = db?.id ?? st?.id;
                          const vaultBundle = companionId
                            ? authVault?.bundles.find(
                                (b) =>
                                  b.scopeType === 'companion' &&
                                  b.scopeKey === companionId &&
                                  b.cliProfile === '',
                              )
                            : undefined;
                          if (!vaultBundle) return null;
                          const bundleKey = formatAuthVaultBundleKey(
                            'companion',
                            vaultBundle.scopeKey,
                            '',
                          );
                          const syncCapableRunners =
                            authVault?.runners.filter((r) => r.authSyncEnabled) ?? [];
                          const syncedCount = syncCapableRunners.filter((r) =>
                            r.syncedKeys.includes(bundleKey),
                          ).length;
                          const authorityRunnerId =
                            authVault?.authoritativeRunnerByKey?.[bundleKey] ?? null;
                          const runnerErrors = syncCapableRunners
                            .map((r) => ({
                              runnerId: r.runnerId,
                              error: r.syncErrors?.[bundleKey],
                            }))
                            .filter((e): e is { runnerId: string; error: string } =>
                              Boolean(e.error),
                            );
                          const staleRunners = syncCapableRunners.filter(
                            (r) => !r.syncedKeys.includes(bundleKey),
                          );
                          return (
                            <div
                              className="mt-1.5 flex flex-wrap items-center gap-1 text-[10px] text-indigo-700 dark:text-indigo-300"
                              title={`Source: ${vaultBundle.sourceRunnerId ?? 'unknown'} (${vaultBundle.sourcePlatform ?? '?'})`}
                            >
                              <span className="inline-flex items-center gap-0.5 rounded bg-indigo-500/15 px-1.5 py-0.5 font-medium">
                                <Cloud className="h-2.5 w-2.5" />
                                Vault v{vaultBundle.version}
                              </span>
                              {syncCapableRunners.length > 0 && (
                                <span
                                  className={`text-[9px] ${
                                    staleRunners.length > 0
                                      ? 'font-medium text-amber-700 dark:text-amber-400'
                                      : 'text-[var(--text-muted)]'
                                  }`}
                                  title={
                                    staleRunners.length > 0
                                      ? `Out of sync: ${staleRunners.map((r) => `${r.runnerId} (v${r.appliedVersions?.[bundleKey] ?? 0})`).join(', ')}`
                                      : 'All sync-enabled runners match current vault version'
                                  }
                                >
                                  {syncedCount}/{syncCapableRunners.length} runners
                                </span>
                              )}
                              {authorityRunnerId && (
                                <span
                                  className="rounded bg-[var(--bg-surface)] px-1 py-0.5 font-mono text-[9px] text-[var(--text-secondary)]"
                                  title="Single runner elected to run periodic token-refreshing health probes"
                                >
                                  Refresher: {authorityRunnerId}
                                </span>
                              )}
                              {runnerErrors.map((entry) => (
                                <span
                                  key={entry.runnerId}
                                  className="rounded border border-rose-600/35 dark:border-rose-500/35 bg-rose-500/10 px-1.5 py-0.5 font-mono text-[9px] text-rose-700 dark:text-rose-400"
                                  title={entry.error}
                                >
                                  {entry.runnerId}: {entry.error.slice(0, 48)}
                                </span>
                              ))}
                              <button
                                type="button"
                                disabled={authVaultBusy !== null}
                                onClick={() =>
                                  void handleDeleteAuthVaultBundle(
                                    vaultBundle.id,
                                    displayName,
                                  )
                                }
                                title={`Clear Synced Auth for ${displayName}`}
                                aria-label={`Clear Synced Auth for ${displayName}`}
                                className="inline-flex items-center gap-0.5 rounded px-1 py-0.5 text-[9px] text-[var(--text-muted)] hover:bg-rose-500/15 hover:text-rose-700 dark:hover:text-rose-400 disabled:opacity-45"
                              >
                                <Trash2 className="h-2.5 w-2.5" />
                                Clear Vault
                              </button>
                            </div>
                          );
                        })()}
                      </div>
                      <span
                        className={`shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-semibold ${badgeClass}`}
                      >
                        {badgeLabel}
                      </span>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      {hasLogin && (
                        <button
                          type="button"
                          disabled={!canSignIn}
                          onClick={() =>
                            setCliLoginTarget({
                              target: 'companion',
                              companionId: db?.id ?? st?.id,
                              companionName: displayName,
                              runnerId: selectedAuthRunnerId ?? cliAuthStatus?.runnerId ?? undefined,
                              reauthenticate: isAuthed,
                            })
                          }
                          className={`inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[11px] font-medium transition disabled:cursor-not-allowed disabled:opacity-45 ${
                            isAuthed
                              ? 'border border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                              : 'bg-indigo-600 text-white hover:bg-indigo-500'
                          }`}
                        >
                          <LogIn className="h-3 w-3" />
                          {isAuthed ? 'Re-authenticate' : `Sign in to ${displayName}`}
                        </button>
                      )}

                      {isDb && db && hasInstall && (
                        <>
                          <button
                            type="button"
                            disabled={!runnerOnline || isInstalling}
                            onClick={() => void handleInstallCompanion(db)}
                            title={
                              available
                                ? `Update ${displayName} on selected runner`
                                : `Install ${displayName} on selected runner`
                            }
                            className="inline-flex items-center justify-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-1.5 text-[11px] font-medium text-[var(--text-secondary)] transition hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-45"
                          >
                            {isInstalling ? (
                              <Loader2 className="h-3 w-3 animate-spin" />
                            ) : (
                              <Download className="h-3 w-3" />
                            )}
                            {available ? 'Update' : 'Install'}
                          </button>
                          <button
                            type="button"
                            disabled={!runnerOnline || isInstalling}
                            onClick={() => void handleInstallCompanion(db, { allRunners: true })}
                            title={`Install or update ${displayName} across all eligible online runners`}
                            className="inline-flex items-center justify-center gap-1 rounded-lg border border-indigo-600/35 dark:border-indigo-500/35 bg-indigo-500/10 px-2 py-1.5 text-[11px] font-medium text-indigo-700 dark:text-indigo-300 transition hover:bg-indigo-500/20 disabled:cursor-not-allowed disabled:opacity-45"
                          >
                            Install / Update All
                          </button>
                        </>
                      )}

                      {isDb && db && (
                        <>
                          <button
                            type="button"
                            onClick={() => {
                              setEditingCompanion(db);
                              setCompanionModalOpen(true);
                            }}
                            title={`Edit ${displayName}`}
                            className="rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]"
                          >
                            <Edit3 className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            disabled={isDeleting}
                            onClick={() => void handleDeleteCompanion(db)}
                            title={`Delete ${displayName}`}
                            className="rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-rose-500/15 hover:text-rose-700 dark:hover:text-rose-400 disabled:opacity-45"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                );
              });
            })()}
          </div>
        </section>

        {/* Section 0.5: Global GitHub PATs */}
        <section className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="flex items-center gap-2 text-sm font-semibold text-[var(--text-primary)]">
                <KeyRound className="h-4 w-4 text-indigo-700 dark:text-indigo-400" />
                GitHub PATs ({githubPats.length})
              </h3>
              <p className="text-xs text-[var(--text-secondary)]">
                Configure personal access tokens globally once, then select which token each
                repository uses for PRs, CI checks, and Issues.
              </p>
            </div>
            <button
              type="button"
              onClick={() => {
                setEditingPat(null);
                setPatModalOpen(true);
              }}
              className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-indigo-500"
            >
              <Plus className="h-3.5 w-3.5" />
              Add GitHub PAT
            </button>
          </div>

          {githubPats.length === 0 ? (
            <div className="rounded-xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 p-5 text-center text-xs text-[var(--text-muted)]">
              No global GitHub PATs configured yet. Add a token to enable Ship PRs.
            </div>
          ) : (
            <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
              {githubPats.map((pat) => {
                const busy = patBusyId === pat.id;
                return (
                  <div
                    key={pat.id}
                    className={`flex min-w-0 flex-col justify-between gap-2.5 rounded-xl border bg-[var(--bg-elevated)]/60 p-3 ${
                      pat.isDefault
                        ? 'border-indigo-600/40 dark:border-indigo-500/40'
                        : 'border-[var(--border-subtle)]'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
                            {pat.name}
                          </span>
                          {pat.isDefault && (
                            <span className="inline-flex items-center gap-1 rounded-full border border-indigo-600/40 dark:border-indigo-500/40 bg-indigo-500/15 px-2 py-0.5 text-[10px] font-semibold text-indigo-700 dark:text-indigo-300">
                              <Star className="h-2.5 w-2.5 fill-current" />
                              Default
                            </span>
                          )}
                        </div>
                        <div className="mt-1 font-mono text-[10px] text-[var(--text-muted)]">
                          Encrypted token saved
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-2">
                      {pat.isDefault ? (
                        <span className="text-[11px] font-medium text-indigo-700 dark:text-indigo-400">
                          Used by repos set to Default
                        </span>
                      ) : (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleSetDefaultPat(pat)}
                          className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] transition hover:text-[var(--text-primary)] disabled:opacity-50"
                        >
                          <Star className="h-3 w-3" />
                          Set Default
                        </button>
                      )}

                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => {
                            setEditingPat(pat);
                            setPatModalOpen(true);
                          }}
                          className="rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)] disabled:opacity-50"
                          title="Edit GitHub PAT"
                        >
                          <Edit3 className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleDeletePat(pat)}
                          className="rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-rose-500/15 hover:text-rose-700 dark:hover:text-rose-400 disabled:opacity-50"
                          title="Delete GitHub PAT"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Section 1: Live Provider Cards */}
        <section>
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <h3 className="flex items-center gap-2 text-sm font-semibold text-[var(--text-primary)]">
              <Activity className="h-4 w-4 text-indigo-700 dark:text-indigo-400" />
              Provider Accounts ({providerStatuses.length})
            </h3>
            <div className="flex flex-wrap items-center gap-1.5 text-xs text-[var(--text-secondary)]">
              <span>Work Hours Override:</span>
              {(['auto', 'force_on', 'force_off'] as const).map((ov) => (
                <button
                  key={ov}
                  type="button"
                  onClick={() => void onChangeWorkHours(ov)}
                  className={`rounded-lg px-2 py-1 text-[11px] font-medium transition ${
                    workHoursOverride === ov
                      ? 'bg-indigo-600 text-white'
                      : 'bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  {ov === 'auto' ? 'Auto' : ov === 'force_on' ? 'Force On' : 'Force Off'}
                </button>
              ))}
            </div>
          </div>

          {providerStatuses.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface)] p-8 text-center text-xs text-[var(--text-muted)]">
              No providers configured yet. Click <strong>Add Provider</strong> to connect an AI CLI
              or OpenAI-compatible endpoint.
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
              {providerStatuses.map((item) => {
                const p = item.provider;
                const cooldownText = formatCooldownRemaining(p.cooldownUntil, nowMs);
                const dailyCap = item.quota.dailyTurnSoftCap;
                const weeklyCap = item.quota.weeklyTurnSoftCap;
                const dailyPct = dailyCap
                  ? Math.min(100, Math.round((item.usage.dailyTurns / dailyCap) * 100))
                  : null;
                const weeklyPct = weeklyCap
                  ? Math.min(100, Math.round((item.usage.weeklyTurns / weeklyCap) * 100))
                  : null;
                const assignedTiers = policyDraft
                  ? RoutingTierSchema.options.filter((t) =>
                      (policyDraft.tiers[t] ?? []).some((target) => target.providerId === p.id),
                    )
                  : [];
                return (
                  <div
                    key={p.id}
                    className={`flex min-w-0 flex-col justify-between rounded-2xl border bg-[var(--bg-surface)] p-3.5 transition sm:p-4 ${
                      item.eligible
                        ? 'border-[var(--border-subtle)]'
                        : 'border-amber-600/35 dark:border-amber-500/30 opacity-90'
                    }`}
                  >
                    <div className="min-w-0 space-y-2.5">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0 flex-1">
                          <div className="flex min-w-0 items-center gap-2">
                            <span className="truncate text-sm font-semibold text-[var(--text-primary)]">
                              {p.name}
                            </span>
                            <span className="shrink-0 rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono text-[10px] uppercase text-[var(--text-secondary)]">
                              {p.harnessType}
                            </span>
                            {resolveProviderKind(p) === 'openrouter' && (
                              <span className="shrink-0 rounded border border-violet-600/35 dark:border-violet-500/35 bg-violet-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-violet-700 dark:text-violet-300">
                                OpenRouter
                              </span>
                            )}
                            {resolveProviderKind(p) === 'custom' && (
                              <span className="shrink-0 rounded border border-sky-600/35 dark:border-sky-500/30 bg-sky-500/10 px-1.5 py-0.5 text-[10px] font-medium text-sky-700 dark:text-sky-300">
                                Custom URL
                              </span>
                            )}
                            {resolveProviderKind(p) === 'strata' && (
                              <span className="shrink-0 rounded border border-cyan-600/35 dark:border-cyan-500/35 bg-cyan-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-cyan-700 dark:text-cyan-300">
                                Strata
                              </span>
                            )}
                            {resolveProviderKind(p) === 'strata' && onOpenFleet && (
                              <button
                                type="button"
                                onClick={onOpenFleet}
                                className="shrink-0 rounded border border-cyan-600/35 dark:border-cyan-500/35 bg-cyan-500/10 px-1.5 py-0.5 text-[10px] font-medium text-cyan-700 dark:text-cyan-300 transition hover:bg-cyan-500/20"
                              >
                                Open in Fleet
                              </button>
                            )}
                          </div>
                          {resolveProviderKind(p) === 'strata' && p.strataRunnerId && (
                            <div className="mt-0.5 truncate font-mono text-[11px] text-cyan-700 dark:text-cyan-300/80">
                              {`runner: ${p.strataRunnerId}${p.strataInstanceId ? ` · instance: ${p.strataInstanceId}` : ''}`}
                            </div>
                          )}
                          <div className="mt-0.5 truncate font-mono text-[11px] text-[var(--text-muted)]">
                            {p.modelId || 'CLI default'}
                            {p.harnessType === 'copilot' && p.maxAutopilotContinues != null
                              ? ` · max continues: ${p.maxAutopilotContinues}`
                              : ''}
                            {p.httpTimeoutMs != null
                              ? ` · timeout: ${Math.round(p.httpTimeoutMs / 1000)}s`
                              : ''}
                            {p.thinkingLevel ? ` · thinking: ${p.thinkingLevel}` : ''}
                          </div>
                          {p.fallbackProviderId && (
                            <div className="mt-1">
                              <span className="rounded-md border border-amber-600/35 dark:border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-800 dark:text-amber-300">
                                {`Fallback → ${
                                  providerStatuses.find(
                                    (s) => s.provider.id === p.fallbackProviderId,
                                  )?.provider.name ?? p.fallbackProviderId
                                }`}
                              </span>
                            </div>
                          )}
                          {item.concurrency &&
                            (item.concurrency.maxConcurrentTurns != null ||
                              item.concurrency.activeTurns > 0) && (
                              <div className="mt-1">
                                <span className="rounded-md border border-cyan-600/35 dark:border-cyan-500/30 bg-cyan-500/10 px-1.5 py-0.5 text-[10px] font-medium text-cyan-700 dark:text-cyan-300">
                                  {`${item.concurrency.activeTurns}${
                                    item.concurrency.maxConcurrentTurns != null
                                      ? ` / ${item.concurrency.maxConcurrentTurns}`
                                      : ''
                                  } active${
                                    item.concurrency.queuedTurns > 0
                                      ? ` · ${item.concurrency.queuedTurns} queued`
                                      : ''
                                  }`}
                                </span>
                              </div>
                            )}
                          {assignedTiers.length > 0 && (
                            <div className="mt-1 flex flex-wrap gap-1">
                              {assignedTiers.map((t) => (
                                <span
                                  key={t}
                                  className="rounded-md border border-indigo-600/35 dark:border-indigo-500/30 bg-indigo-500/10 px-1.5 py-0.5 text-[10px] font-medium text-indigo-700 dark:text-indigo-300"
                                >
                                  {TIER_LABELS[t]}
                                </span>
                              ))}
                            </div>
                          )}
                        </div>

                        <span
                          className={`shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider ${healthBadgeStyle(
                            item.effectiveHealthState,
                          )}`}
                        >
                          {item.effectiveHealthState}
                        </span>
                      </div>

                      {/* Cooldown & Error */}
                      {(cooldownText || p.lastError || item.consecutive503Count > 0) && (
                        <div className="rounded-xl border border-amber-600/35 dark:border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-800 dark:text-amber-400">
                          {cooldownText && (
                            <div className="font-semibold">Cooldown: {cooldownText} left</div>
                          )}
                          {item.consecutive503Count > 0 && (
                            <div>Consecutive 503s: {item.consecutive503Count}</div>
                          )}
                          {p.lastError && <div className="truncate opacity-90">{p.lastError}</div>}
                        </div>
                      )}

                      {/* Schedule Windows */}
                      {p.scheduleJson.length > 0 && (
                        <div className="flex flex-wrap items-center gap-1.5">
                          {p.scheduleJson.map((win, idx) => (
                            <span
                              key={idx}
                              className={`inline-flex items-center gap-1 rounded-lg border px-2 py-0.5 text-[10px] font-medium ${
                                item.schedule.eligible
                                  ? 'border-emerald-600/35 dark:border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400'
                                  : 'border-amber-600/35 dark:border-amber-500/30 bg-amber-500/10 text-amber-800 dark:text-amber-400'
                              }`}
                            >
                              <Clock className="h-3 w-3" />
                              {formatScheduleWindow(win)}
                            </span>
                          ))}
                        </div>
                      )}

                      {/* Remaining Quota (unified for agy, Copilot, Claude, Codex, OpenRouter, manual) */}
                      {item.providerQuota && item.providerQuota.supported ? (
                        <div className="space-y-1.5 rounded-xl border border-indigo-600/35 dark:border-indigo-500/25 bg-indigo-500/10 px-2.5 py-2 text-[11px]">
                          <div className="flex items-center justify-between gap-2">
                            <span className="inline-flex items-center gap-1.5 font-medium text-indigo-700 dark:text-indigo-400">
                              {item.providerQuota.source === 'openrouter' ? (
                                <Coins className="h-3.5 w-3.5" />
                              ) : (
                                <BarChart3 className="h-3.5 w-3.5" />
                              )}
                              Remaining Quota
                            </span>
                            {item.providerQuota.plan && (
                              <span className="truncate rounded bg-indigo-500/15 px-1.5 py-0.5 text-[10px] font-medium text-indigo-700 dark:text-indigo-300">
                                {item.providerQuota.plan}
                              </span>
                            )}
                          </div>

                          {item.providerQuota.error && item.providerQuota.windows.length === 0 ? (
                            <div
                              className="truncate text-[10px] text-amber-800 dark:text-amber-400"
                              title={item.providerQuota.error}
                            >
                              Quota check failed: {item.providerQuota.error}
                            </div>
                          ) : (
                            <div className="space-y-1.5">
                              {item.providerQuota.windows.map((win: ProviderQuotaWindow) => {
                                const resetLabel = formatQuotaReset(win.resetsAt, nowMs);
                                let valueLabel: string;
                                if (win.unlimited && win.unit === 'usd' && win.used != null) {
                                  valueLabel = `${formatUsd(win.used)} used`;
                                } else if (win.unlimited) {
                                  valueLabel = 'Unlimited';
                                } else if (win.unit === 'usd') {
                                  valueLabel =
                                    win.remaining != null
                                      ? `${formatUsd(win.remaining)} left${win.limit != null ? ` / ${formatUsd(win.limit)}` : ''}`
                                      : win.used != null
                                        ? `${formatUsd(win.used)} used`
                                        : win.remainingPct != null
                                          ? `${Math.round(win.remainingPct)}% left`
                                          : '—';
                                } else if (win.unit === 'tokens') {
                                  valueLabel =
                                    win.used != null && win.limit != null
                                      ? `${formatTokens(win.used)} / ${formatTokens(win.limit)}`
                                      : win.remaining != null && win.limit != null
                                        ? `${formatTokens(win.remaining)} / ${formatTokens(win.limit)} left`
                                        : win.remainingPct != null
                                          ? `${Math.round(win.remainingPct)}% left`
                                          : '—';
                                } else if (win.unit === 'requests') {
                                  valueLabel =
                                    win.remaining != null && win.limit != null
                                      ? `${win.remaining}/${win.limit} left`
                                      : win.remainingPct != null
                                        ? `${Math.round(win.remainingPct)}% left`
                                        : '—';
                                } else if (win.unit === 'credits') {
                                  valueLabel =
                                    win.remaining != null
                                      ? `${win.remaining} credits left`
                                      : win.remainingPct != null
                                        ? `${Math.round(win.remainingPct)}% left`
                                        : '—';
                                } else {
                                  valueLabel =
                                    win.remainingPct != null
                                      ? `${Math.round(win.remainingPct)}% left`
                                      : '—';
                                }

                                const barPct =
                                  !win.unlimited && typeof win.remainingPct === 'number'
                                    ? Math.max(0, Math.min(100, win.remainingPct))
                                    : null;
                                const barColor =
                                  barPct === null
                                    ? 'bg-emerald-500'
                                    : barPct <= 10
                                      ? 'bg-rose-500'
                                      : barPct <= 25
                                        ? 'bg-amber-500'
                                        : 'bg-emerald-500';

                                return (
                                  <div key={win.id} className="space-y-1">
                                    <div className="flex items-center justify-between gap-2 text-[11px]">
                                      <span className="truncate text-[var(--text-secondary)]">
                                        {win.label}
                                      </span>
                                      <span className="shrink-0 font-mono font-semibold text-[var(--text-primary)]">
                                        {valueLabel}
                                      </span>
                                    </div>
                                    {barPct !== null && (
                                      <div className="h-1.5 overflow-hidden rounded-full bg-[var(--bg-subtle)]">
                                        <div
                                          className={`h-full rounded-full ${barColor}`}
                                          style={{ width: `${barPct}%` }}
                                        />
                                      </div>
                                    )}
                                    {resetLabel && (
                                      <div className="text-[10px] text-[var(--text-muted)]">
                                        {resetLabel}
                                      </div>
                                    )}
                                  </div>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      ) : (
                        item.openRouterBalance && (
                          <div className="flex items-center justify-between rounded-xl border border-indigo-600/35 dark:border-indigo-500/25 bg-indigo-500/10 px-2.5 py-1.5 text-[11px]">
                            <span className="inline-flex items-center gap-1.5 font-medium text-indigo-700 dark:text-indigo-400">
                              <Coins className="h-3.5 w-3.5" />
                              OpenRouter Balance
                            </span>
                            <span className="font-mono font-semibold text-[var(--text-primary)]">
                              {item.openRouterBalance.error
                                ? 'Check failed'
                                : item.openRouterBalance.remainingUsd != null
                                  ? `${formatUsd(item.openRouterBalance.remainingUsd)} left`
                                  : `${formatUsd(item.openRouterBalance.usageUsd)} used`}
                            </span>
                          </div>
                        )
                      )}

                      {/* Daily & Weekly Quota Stats */}
                      <div className="grid grid-cols-2 gap-2 pt-1 text-[11px]">
                        <div className="min-w-0 rounded-xl bg-[var(--bg-elevated)] p-2">
                          <div className="truncate text-[10px] text-[var(--text-muted)]">24h Turns</div>
                          <div className="truncate font-semibold text-[var(--text-primary)]">
                            {item.usage.dailyTurns}
                            {dailyCap ? ` / ${dailyCap}` : ''}
                          </div>
                          {dailyPct !== null && (
                            <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-[var(--bg-subtle)]">
                              <div
                                className={`h-full rounded-full ${
                                  dailyPct >= 90 ? 'bg-rose-500' : 'bg-indigo-500'
                                }`}
                                style={{ width: `${dailyPct}%` }}
                              />
                            </div>
                          )}
                        </div>
                        <div className="min-w-0 rounded-xl bg-[var(--bg-elevated)] p-2">
                          <div className="truncate text-[10px] text-[var(--text-muted)]">7d Turns / Cost</div>
                          <div className="truncate font-semibold text-[var(--text-primary)]">
                            {item.usage.weeklyTurns}
                            {weeklyCap ? ` / ${weeklyCap}` : ''} ·{' '}
                            <span className="text-emerald-700 dark:text-emerald-400">
                              {formatUsd(item.usage.weeklyCostUsd)}
                            </span>
                          </div>
                          {weeklyPct !== null && (
                            <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-[var(--bg-subtle)]">
                              <div
                                className={`h-full rounded-full ${
                                  weeklyPct >= 90 ? 'bg-rose-500' : 'bg-emerald-500'
                                }`}
                                style={{ width: `${weeklyPct}%` }}
                              />
                            </div>
                          )}
                        </div>
                      </div>
                    </div>

                    {/* Card Action Bar */}
                    <div className="mt-3.5 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-3">
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          disabled={resettingId === p.id}
                          onClick={() => void handleResetHealth(p.id)}
                          className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2 py-1 text-[11px] font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-subtle)] disabled:opacity-50"
                        >
                          <RotateCcw
                            className={`h-3 w-3 ${resettingId === p.id ? 'animate-spin' : ''}`}
                          />
                          Reset Health
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleToggleEnabled(p)}
                          className={`rounded-lg px-2 py-1 text-[11px] font-medium transition ${
                            p.enabled
                              ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-400 hover:bg-emerald-500/25'
                              : 'bg-zinc-500/15 text-slate-700 dark:text-zinc-400 hover:bg-zinc-500/25'
                          }`}
                        >
                          {p.enabled ? 'Enabled' : 'Disabled'}
                        </button>
                      </div>

                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => {
                            setEditingProvider(p);
                            setProviderModalOpen(true);
                          }}
                          className="rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
                          title="Edit provider"
                        >
                          <Edit3 className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleDeleteProvider(p)}
                          className="rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-rose-500/15 hover:text-rose-700 dark:hover:text-rose-400"
                          title="Delete provider"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Section 2: Simplified 3-Tier Routing & Failover */}
        {policyDraft && (
          <section className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 sm:p-5">
            <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="flex items-center gap-2 text-sm font-semibold text-[var(--text-primary)]">
                  <Layers className="h-4 w-4 text-indigo-700 dark:text-indigo-400" />
                  Routing Tiers &amp; Failover
                </h3>
                <p className="text-xs text-[var(--text-secondary)]">
                  Assign (Provider + Model) pairs to High, Medium, and Low tiers, and choose mode
                  defaults.
                </p>
              </div>
              <button
                type="button"
                disabled={savingPolicy}
                onClick={() => void handleSavePolicy()}
                className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-3.5 py-2 text-xs font-semibold text-white transition hover:bg-indigo-500 disabled:opacity-50"
              >
                {savingPolicy ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Save className="h-3.5 w-3.5" />
                )}
                <span>
                  {savingPolicy ? 'Saving…' : policySavedNotice ? 'Saved!' : 'Save Policy'}
                </span>
              </button>
            </div>

            {policyError && (
              <div className="mb-4 flex items-center gap-2 rounded-xl border border-rose-600/35 dark:border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-700 dark:text-rose-400">
                <ShieldAlert className="h-4 w-4 shrink-0" />
                <span>{policyError}</span>
              </div>
            )}

            <div className="grid gap-5 lg:grid-cols-12">
              {/* Left Column: Mode Defaults & Failover */}
              <div className="space-y-4 lg:col-span-5">
                <div className="space-y-2.5">
                  <div className="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                    Mode Defaults
                  </div>
                  <div className="flex items-center justify-between gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 px-3 py-2.5">
                    <div>
                      <div className="text-xs font-medium text-[var(--text-primary)]">
                        Plan Mode
                      </div>
                      <div className="text-[10px] text-[var(--text-muted)]">
                        /plan and /grill-me discovery
                      </div>
                    </div>
                    <select
                      aria-label="Plan Mode default tier"
                      value={policyDraft.modeDefaults.plan}
                      onChange={(e) =>
                        void persistPolicyDraft({
                          ...policyDraft,
                          modeDefaults: {
                            ...policyDraft.modeDefaults,
                            plan: e.target.value as RoutingTier,
                          },
                        })
                      }
                      className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1 text-xs text-[var(--text-primary)]"
                    >
                      {RoutingTierSchema.options.map((t) => (
                        <option key={t} value={t}>
                          {TIER_LABELS[t]}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="flex items-center justify-between gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 px-3 py-2.5">
                    <div>
                      <div className="text-xs font-medium text-[var(--text-primary)]">
                        Chat / Build
                      </div>
                      <div className="text-[10px] text-[var(--text-muted)]">
                        Chat, Autopilot execution &amp; CI Auto-Fix
                      </div>
                    </div>
                    <select
                      aria-label="Chat Mode default tier"
                      value={policyDraft.modeDefaults.chat}
                      onChange={(e) =>
                        void persistPolicyDraft({
                          ...policyDraft,
                          modeDefaults: {
                            ...policyDraft.modeDefaults,
                            chat: e.target.value as RoutingTier,
                          },
                        })
                      }
                      className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1 text-xs text-[var(--text-primary)]"
                    >
                      {RoutingTierSchema.options.map((t) => (
                        <option key={t} value={t}>
                          {TIER_LABELS[t]}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="flex items-center justify-between gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 px-3 py-2.5">
                    <div>
                      <div className="text-xs font-medium text-[var(--text-primary)]">
                        PR Review
                      </div>
                      <div className="text-[10px] text-[var(--text-muted)]">
                        Attached reviewer session in the Ship loop
                      </div>
                    </div>
                    <select
                      aria-label="PR Review default tier"
                      value={policyDraft.modeDefaults.prReview}
                      onChange={(e) =>
                        void persistPolicyDraft({
                          ...policyDraft,
                          modeDefaults: {
                            ...policyDraft.modeDefaults,
                            prReview: e.target.value as RoutingTier,
                          },
                        })
                      }
                      className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1 text-xs text-[var(--text-primary)]"
                    >
                      {RoutingTierSchema.options.map((t) => (
                        <option key={t} value={t}>
                          {TIER_LABELS[t]}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                {/* Failover Settings */}
                <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 p-3">
                  <div className="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                    Failover
                  </div>
                  <label className="mt-2.5 flex cursor-pointer items-start gap-2.5 text-xs">
                    <input
                      type="checkbox"
                      checked={policyDraft.failoverConfig.allowCrossTierFallback}
                      onChange={(e) =>
                        void persistPolicyDraft({
                          ...policyDraft,
                          failoverConfig: {
                            ...policyDraft.failoverConfig,
                            allowCrossTierFallback: e.target.checked,
                          },
                        })
                      }
                      className="mt-0.5 rounded border-[var(--border-strong)] accent-indigo-600"
                    />
                    <div>
                      <div className="font-medium text-[var(--text-primary)]">
                        Cross-tier fallback
                      </div>
                      <div className="mt-0.5 text-[11px] leading-relaxed text-[var(--text-muted)]">
                        If every model in the selected tier is unavailable, cooling down, or outside
                        work hours, automatically fall back to the next available tier.
                      </div>
                    </div>
                  </label>
                </div>
              </div>

              {/* Right Column: High / Medium / Low Tier Chains */}
              <div className="space-y-3 lg:col-span-7">
                <div className="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                  Tier Models &amp; Failover Order
                </div>
                <div className="space-y-3">
                  {RoutingTierSchema.options.map((tier) => {
                    const chain = (policyDraft.tiers[tier] ?? []).filter((entry) =>
                      providerDirectory.has(entry.providerId),
                    );
                    const addState = tierAddDraft[tier];
                    const cachedDiscovery = addState.providerId
                      ? discoveredByProvider[addState.providerId]
                      : undefined;
                    const selectedTierProvider = addState.providerId
                      ? (providerDirectory.get(addState.providerId) ?? null)
                      : null;

                    return (
                      <div
                        key={tier}
                        className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 p-3"
                      >
                        <div className="mb-2 flex items-center justify-between gap-2">
                          <div>
                            <span className="text-xs font-semibold text-[var(--text-primary)]">
                              {TIER_LABELS[tier]}
                            </span>
                            <span className="ml-2 text-[11px] text-[var(--text-muted)]">
                              {TIER_DESCRIPTIONS[tier]}
                            </span>
                          </div>
                          {providerStatuses.length > 0 && !addState.open && (
                            <button
                              type="button"
                              onClick={() => openTierAdd(tier)}
                              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] transition hover:text-[var(--text-primary)]"
                            >
                              <Plus className="h-3 w-3" />
                              Add Model
                            </button>
                          )}
                        </div>

                        <div className="space-y-1.5">
                          {chain.map((target, idx) => {
                            const provider = providerDirectory.get(target.providerId)!;
                            const status = providerStatusMap.get(target.providerId);
                            const effectiveModel = (
                              target.modelId ?? provider.modelId
                            ).trim();
                            const dotClass = !status
                              ? 'bg-zinc-500'
                              : status.eligible
                                ? 'bg-emerald-400'
                                : status.inCooldown
                                  ? 'bg-rose-500'
                                  : 'bg-amber-400';

                            return (
                              <div
                                key={`${target.providerId}::${target.modelId ?? ''}::${idx}`}
                                className="flex min-w-0 items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs"
                              >
                                <div className="flex min-w-0 flex-1 items-center gap-2">
                                  <span className="text-[11px] text-[var(--text-muted)]">
                                    {idx + 1}.
                                  </span>
                                  <span
                                    className={`h-2 w-2 shrink-0 rounded-full ${dotClass}`}
                                    title={
                                      status?.eligible
                                        ? 'Eligible'
                                        : status?.inCooldown
                                          ? 'In cooldown'
                                          : status?.schedule.eligible === false
                                            ? 'Outside work hours'
                                            : status?.effectiveHealthState ?? 'Unavailable'
                                    }
                                  />
                                  <span className="truncate text-[11px] font-medium text-[var(--text-primary)]">
                                    {provider.name}
                                  </span>
                                  <span className="shrink-0 rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                                    {effectiveModel || 'CLI default'}
                                  </span>
                                  <span className="hidden shrink-0 rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono text-[9px] uppercase text-[var(--text-muted)] sm:inline">
                                    {provider.harnessType}
                                  </span>
                                </div>
                                <div className="flex shrink-0 items-center gap-0.5">
                                  <button
                                    type="button"
                                    disabled={idx === 0}
                                    onClick={() => moveTierTarget(tier, idx, -1)}
                                    className="rounded p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] disabled:opacity-30 sm:p-1"
                                    aria-label={`Move ${provider.name} up`}
                                  >
                                    <ArrowUp className="h-3 w-3" />
                                  </button>
                                  <button
                                    type="button"
                                    disabled={idx === chain.length - 1}
                                    onClick={() => moveTierTarget(tier, idx, 1)}
                                    className="rounded p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] disabled:opacity-30 sm:p-1"
                                    aria-label={`Move ${provider.name} down`}
                                  >
                                    <ArrowDown className="h-3 w-3" />
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => removeTierTarget(tier, idx)}
                                    className="rounded p-1.5 text-[var(--text-muted)] hover:bg-rose-500/15 hover:text-rose-700 dark:hover:text-rose-400 sm:p-1"
                                    aria-label={`Remove ${provider.name}`}
                                  >
                                    <X className="h-3 w-3" />
                                  </button>
                                </div>
                              </div>
                            );
                          })}
                          {chain.length === 0 && !addState.open && (
                            <div className="text-[11px] text-[var(--text-muted)]">
                              {providerStatuses.length === 0
                                ? 'Add a Provider Account above, then assign models here.'
                                : 'No models assigned — falls back to any eligible provider.'}
                            </div>
                          )}
                        </div>

                        {addState.open && (
                          <div className="mt-2 space-y-2 rounded-lg border border-indigo-600/35 dark:border-indigo-500/35 bg-[var(--bg-surface)] p-2.5">
                            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                              <select
                                aria-label={`Select provider for ${TIER_LABELS[tier]}`}
                                value={addState.providerId}
                                onChange={(e) => {
                                  const pid = e.target.value;
                                  const prov = providerDirectory.get(pid);
                                  setTierAddDraft((prev) => ({
                                    ...prev,
                                    [tier]: {
                                      ...prev[tier],
                                      providerId: pid,
                                      modelId: prov?.modelId ?? '',
                                    },
                                  }));
                                  if (pid) void ensureDiscoveredModels(pid);
                                }}
                                className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
                              >
                                {providerStatuses.map((s) => (
                                  <option key={s.provider.id} value={s.provider.id}>
                                    {s.provider.name} ({s.provider.harnessType})
                                  </option>
                                ))}
                              </select>

                              <ModelSelectorDropdown
                                ariaLabel={`Model ID for ${TIER_LABELS[tier]}`}
                                value={addState.modelId}
                                onChange={(nextModelId) =>
                                  setTierAddDraft((prev) => ({
                                    ...prev,
                                    [tier]: { ...prev[tier], modelId: nextModelId },
                                  }))
                                }
                                provider={selectedTierProvider}
                                models={cachedDiscovery?.models}
                                loading={cachedDiscovery?.loading ?? false}
                                onRefreshDiscovery={() =>
                                  void ensureDiscoveredModels(addState.providerId, true)
                                }
                                allowEmpty={true}
                                emptyLabel={
                                  selectedTierProvider?.modelId
                                    ? `Default (${selectedTierProvider.modelId})`
                                    : 'Provider default'
                                }
                                placeholder="Select model…"
                              />
                            </div>

                            <div className="flex justify-end gap-1.5">
                              <button
                                type="button"
                                onClick={() =>
                                  setTierAddDraft((prev) => ({
                                    ...prev,
                                    [tier]: { ...prev[tier], open: false },
                                  }))
                                }
                                className="rounded-lg border border-[var(--border-strong)] px-2.5 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]"
                              >
                                Cancel
                              </button>
                              <button
                                type="button"
                                disabled={!addState.providerId}
                                onClick={() =>
                                  addTierTarget(tier, addState.providerId, addState.modelId)
                                }
                                className="rounded-lg bg-indigo-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
                              >
                                Add
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          </section>
        )}

        {/* Section 3: Usage Ledger */}
        <section className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 sm:p-5">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
            <h3 className="flex items-center gap-2 text-sm font-semibold text-[var(--text-primary)]">
              <BarChart3 className="h-4 w-4 text-indigo-700 dark:text-indigo-400" />
              Usage Ledger
            </h3>
            <div className="inline-flex rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-0.5">
              {[
                { days: 1, label: '24h' },
                { days: 7, label: '7d' },
                { days: 30, label: '30d' },
              ].map((opt) => (
                <button
                  key={opt.days}
                  type="button"
                  onClick={() => setUsageDays(opt.days)}
                  className={`rounded-lg px-2.5 py-1 text-xs font-medium ${
                    usageDays === opt.days
                      ? 'bg-indigo-600 text-white'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          {usageLoading && !usage ? (
            <div className="flex items-center justify-center py-8 text-xs text-[var(--text-muted)]">
              <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              Loading usage…
            </div>
          ) : usage ? (
            <div className="space-y-4">
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                <div className="rounded-xl bg-[var(--bg-elevated)] p-3">
                  <div className="text-[11px] text-[var(--text-muted)]">Total Turns</div>
                  <div className="mt-0.5 text-lg font-semibold text-[var(--text-primary)]">
                    {usage.totals.turns}
                  </div>
                </div>
                <div className="rounded-xl bg-[var(--bg-elevated)] p-3">
                  <div className="text-[11px] text-[var(--text-muted)]">Tokens (In / Out)</div>
                  <div className="mt-0.5 text-lg font-semibold text-[var(--text-primary)]">
                    {formatTokens(usage.totals.inputTokens + usage.totals.outputTokens)}
                  </div>
                </div>
                <div className="rounded-xl bg-[var(--bg-elevated)] p-3">
                  <div className="text-[11px] text-[var(--text-muted)]">Est. Spend</div>
                  <div className="mt-0.5 text-lg font-semibold text-emerald-700 dark:text-emerald-400">
                    {formatUsd(usage.totals.costUsd)}
                  </div>
                </div>
                <div className="rounded-xl bg-[var(--bg-elevated)] p-3">
                  <div className="text-[11px] text-[var(--text-muted)]">Failovers</div>
                  <div className="mt-0.5 text-lg font-semibold text-amber-800 dark:text-amber-400">
                    {usage.totals.failoverTurns}
                  </div>
                </div>
              </div>

              {usage.byProvider.length > 0 ? (
                <>
                  {/* Mobile Usage Cards */}
                  <div className="space-y-2 sm:hidden">
                    {usage.byProvider.map((row) => {
                      const pct = Math.round((row.turns / maxProviderTurns) * 100);
                      const { label: providerLabel } = resolveProvider(
                        providerDirectory,
                        row.key,
                      );
                      return (
                        <div
                          key={row.key}
                          className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 p-3 text-xs"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span
                              className="min-w-0 truncate font-medium text-[var(--text-primary)]"
                              title={row.key}
                            >
                              {providerLabel}
                            </span>
                            <span className="shrink-0 font-mono text-emerald-700 dark:text-emerald-400">
                              {formatUsd(row.costUsd)}
                            </span>
                          </div>
                          <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-[var(--bg-surface)]">
                            <div
                              className="h-full rounded-full bg-indigo-500"
                              style={{ width: `${pct}%` }}
                            />
                          </div>
                          <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--text-secondary)]">
                            <span>
                              <strong className="text-[var(--text-primary)]">{row.turns}</strong> turns
                            </span>
                            <span className="text-amber-800 dark:text-amber-400">{row.failoverTurns} failovers</span>
                            <span className="font-mono">
                              {formatTokens(row.inputTokens + row.outputTokens)} tok
                            </span>
                          </div>
                        </div>
                      );
                    })}
                  </div>

                  {/* Desktop Usage Table */}
                  <div className="hidden overflow-x-auto sm:block">
                    <table className="w-full text-left text-xs">
                      <thead>
                        <tr className="border-b border-[var(--border-subtle)] text-[11px] text-[var(--text-muted)]">
                          <th className="py-2 pr-3 font-medium">Provider</th>
                          <th className="py-2 pr-3 font-medium">Share</th>
                          <th className="py-2 pr-3 font-medium text-right">Turns</th>
                          <th className="py-2 pr-3 font-medium text-right">Failovers</th>
                          <th className="py-2 pr-3 font-medium text-right">Tokens</th>
                          <th className="py-2 font-medium text-right">Cost</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[var(--border-subtle)]">
                        {usage.byProvider.map((row) => {
                          const pct = Math.round((row.turns / maxProviderTurns) * 100);
                          const { label: providerLabel } = resolveProvider(
                            providerDirectory,
                            row.key,
                          );
                          return (
                            <tr key={row.key}>
                              <td
                                className="py-2.5 pr-3 font-medium text-[var(--text-primary)]"
                                title={row.key}
                              >
                                {providerLabel}
                              </td>
                              <td className="w-36 py-2.5 pr-3">
                                <div className="h-2 overflow-hidden rounded-full bg-[var(--bg-elevated)]">
                                  <div
                                    className="h-full rounded-full bg-indigo-500"
                                    style={{ width: `${pct}%` }}
                                  />
                                </div>
                              </td>
                              <td className="py-2.5 pr-3 text-right">{row.turns}</td>
                              <td className="py-2.5 pr-3 text-right text-amber-800 dark:text-amber-400">
                                {row.failoverTurns}
                              </td>
                              <td className="py-2.5 pr-3 text-right font-mono text-[var(--text-secondary)]">
                                {formatTokens(row.inputTokens + row.outputTokens)}
                              </td>
                              <td className="py-2.5 text-right font-mono text-emerald-700 dark:text-emerald-400">
                                {formatUsd(row.costUsd)}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </>
              ) : (
                <div className="rounded-xl border border-dashed border-[var(--border-subtle)] p-6 text-center text-xs text-[var(--text-muted)]">
                  No turns recorded in the last {usageDays} day{usageDays === 1 ? '' : 's'}.
                </div>
              )}
            </div>
          ) : null}
        </section>

        {/* External OpenAI-compatible API keys (am_...) for /v1/* access */}
        <ApiKeysPanel />
      </div>

      {/* Add / Edit Provider Modal */}
      {providerModalOpen && (
        <ProviderFormModal
          provider={editingProvider}
          allProviders={providerStatuses.map((s) => s.provider)}
          companions={companions}
          cliAuthStatus={cliAuthStatus}
          cliAuthLoading={cliAuthLoading}
          cliAuthRevision={cliAuthRevision}
          onOpenCliLogin={(harness, cliProfile) =>
            setCliLoginTarget({
              harness,
              cliProfile,
              runnerId: selectedAuthRunnerId ?? cliAuthStatus?.runnerId ?? undefined,
            })
          }
          onOpenCompanionLogin={(id, name) =>
            setCliLoginTarget({
              target: 'companion',
              companionId: id,
              companionName: name,
              runnerId: selectedAuthRunnerId ?? cliAuthStatus?.runnerId ?? undefined,
            })
          }
          onClose={() => setProviderModalOpen(false)}
          onSaved={async () => {
            setProviderModalOpen(false);
            await onRefreshAll(true);
          }}
        />
      )}

      {/* Add / Edit CLI Companion Modal */}
      {companionModalOpen && (
        <CompanionFormModal
          companion={editingCompanion}
          onClose={() => setCompanionModalOpen(false)}
          onSaved={async () => {
            setCompanionModalOpen(false);
            await Promise.all([loadCompanions(), loadCliAuthStatus()]);
          }}
        />
      )}

      {/* Interactive CLI Login Modal */}
      {cliLoginTarget && (
        <CliLoginModal
          target={cliLoginTarget.target ?? 'harness'}
          harness={cliLoginTarget.harness}
          companionId={cliLoginTarget.companionId}
          companionName={cliLoginTarget.companionName}
          cliProfile={cliLoginTarget.cliProfile}
          runnerId={cliLoginTarget.runnerId}
          reauthenticate={cliLoginTarget.reauthenticate}
          onClose={handleCliLoginClosed}
          onCompleted={() => void handleCliLoginCompleted()}
        />
      )}

      {/* Add / Edit Global GitHub PAT Modal */}
      {patModalOpen && (
        <GitHubPatFormModal
          pat={editingPat}
          onClose={() => setPatModalOpen(false)}
          onSaved={async () => {
            setPatModalOpen(false);
            await onRefreshGitHubPats?.();
          }}
        />
      )}
    </div>
  );
}

function sourceBadgeStyle(source: DiscoveredModel['source']): string {
  switch (source) {
    case 'cli':
      return 'border-indigo-600/35 dark:border-indigo-500/35 bg-indigo-500/15 text-indigo-700 dark:text-indigo-300';
    case 'api':
      return 'border-emerald-600/35 dark:border-emerald-500/35 bg-emerald-500/15 text-emerald-700 dark:text-emerald-400';
    case 'alias':
      return 'border-amber-600/35 dark:border-amber-500/35 bg-amber-500/15 text-amber-800 dark:text-amber-300';
  }
}

export interface ProviderFormModalProps {
  provider: ProviderAccountDto | null;
  allProviders?: ProviderAccountDto[];
  companions?: CliCompanionDto[];
  cliAuthStatus: CliAuthStatusResponse | null;
  cliAuthLoading?: boolean;
  cliAuthRevision?: number;
  onOpenCliLogin: (harness: HarnessType, cliProfile?: string) => void;
  onOpenCompanionLogin?: (companionId: string, companionName: string) => void;
  onClose: () => void;
  onSaved: () => Promise<void>;
  /** Optional initial discovery result (useful for SSR/tests). */
  initialDiscovery?: DiscoverModelsResponse | null;
}

export function ProviderFormModal({
  provider,
  allProviders = [],
  companions = [],
  cliAuthStatus,
  cliAuthLoading = false,
  cliAuthRevision = 0,
  onOpenCliLogin,
  onOpenCompanionLogin,
  onClose,
  onSaved,
  initialDiscovery = null,
}: ProviderFormModalProps) {
  const isEdit = Boolean(provider);
  const initialKind: ProviderKind = provider ? resolveProviderKind(provider) : 'cli';
  const [id, setId] = useState(provider?.id ?? '');
  const [name, setName] = useState(provider?.name ?? '');
  const [providerKind, setProviderKind] = useState<ProviderKind>(initialKind);
  const [harnessType, setHarnessType] = useState<HarnessType>(provider?.harnessType ?? 'copilot');
  const [modelId, setModelId] = useState(provider?.modelId ?? '');
  const [companionId, setCompanionId] = useState<string>(provider?.companionId ?? '');
  const [commandPrefixText, setCommandPrefixText] = useState(
    (provider?.commandPrefix ?? []).join(' '),
  );
  const [maxAutopilotContinues, setMaxAutopilotContinues] = useState(
    provider?.maxAutopilotContinues != null ? String(provider.maxAutopilotContinues) : '',
  );
  const [maxConcurrentTurns, setMaxConcurrentTurns] = useState(
    provider?.maxConcurrentTurns != null ? String(provider.maxConcurrentTurns) : '',
  );
  const [contextWindowTokens, setContextWindowTokens] = useState(
    provider?.contextWindowTokens != null ? String(provider.contextWindowTokens) : '',
  );
  const [httpTimeoutMs, setHttpTimeoutMs] = useState(
    provider?.httpTimeoutMs != null ? String(provider.httpTimeoutMs) : '',
  );
  const [thinkingLevel, setThinkingLevel] = useState<'' | ThinkingLevel>(
    provider?.thinkingLevel ?? '',
  );
  const [fallbackProviderId, setFallbackProviderId] = useState(
    provider?.fallbackProviderId ?? '',
  );
  const [quotaCommand, setQuotaCommand] = useState(provider?.quotaConfigJson?.quotaCommand ?? '');
  const [quotaRegex, setQuotaRegex] = useState(provider?.quotaConfigJson?.quotaRegex ?? '');
  const [baseUrl, setBaseUrl] = useState(
    provider?.baseUrl ??
      (initialKind === 'openrouter'
        ? getDefaultOpenRouterBaseUrl(provider?.harnessType ?? 'claude')
        : ''),
  );
  const [apiKey, setApiKey] = useState('');
  const [cliProfile, setCliProfile] = useState('');
  const [strataRunnerId, setStrataRunnerId] = useState(provider?.strataRunnerId ?? '');
  const [strataInstanceId, setStrataInstanceId] = useState(provider?.strataInstanceId ?? '');
  const [strataInstances, setStrataInstances] = useState<StrataInstanceDto[]>([]);
  const [strataInstancesError, setStrataInstancesError] = useState<string | null>(null);
  const existingEnvKeys = provider?.envKeys ?? [];
  const [removedEnvKeys, setRemovedEnvKeys] = useState<string[]>([]);
  const [existingEnvOverrides, setExistingEnvOverrides] = useState<Record<string, string>>({});
  const [newEnvRows, setNewEnvRows] = useState<Array<{ key: string; value: string }>>([]);
  const [dailyCap, setDailyCap] = useState(
    provider?.quotaConfigJson?.dailyTurnSoftCap
      ? String(provider.quotaConfigJson.dailyTurnSoftCap)
      : '',
  );
  const [weeklyCap, setWeeklyCap] = useState(
    provider?.quotaConfigJson?.weeklyTurnSoftCap
      ? String(provider.quotaConfigJson.weeklyTurnSoftCap)
      : '',
  );
  const [openRouterKeyCheck, setOpenRouterKeyCheck] = useState(
    initialKind === 'openrouter'
      ? provider?.quotaConfigJson?.openRouterKeyCheck !== false
      : Boolean(provider?.quotaConfigJson?.openRouterKeyCheck),
  );
  const [workHoursOnly, setWorkHoursOnly] = useState(
    Boolean(provider && provider.scheduleJson.length > 0),
  );
  const [timezone, setTimezone] = useState(
    provider?.scheduleJson[0]?.timezone ?? 'America/Toronto',
  );
  const savedTimezone = provider?.scheduleJson[0]?.timezone ?? null;
  const timezoneOptions = useMemo(() => getTimezoneOptions(savedTimezone), [savedTimezone]);
  const [startHour, setStartHour] = useState(provider?.scheduleJson[0]?.startHour ?? 8);
  const [endHour, setEndHour] = useState(provider?.scheduleJson[0]?.endHour ?? 17);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Discoverable models state
  const [discovery, setDiscovery] = useState<DiscoverModelsResponse | null>(initialDiscovery);
  const [discovering, setDiscovering] = useState(false);
  const [discoverError, setDiscoverError] = useState<string | null>(null);
  const discoverSeqRef = useRef(0);
  const latestInputsRef = useRef({
    kind: providerKind,
    baseUrl,
    apiKey,
    cliProfile,
    companionId,
    strataRunnerId,
    strataInstanceId,
  });
  latestInputsRef.current = {
    kind: providerKind,
    baseUrl,
    apiKey,
    cliProfile,
    companionId,
    strataRunnerId,
    strataInstanceId,
  };

  const runDiscoverModels = useCallback(
    async (
      targetHarness: HarnessType,
      overrides?: { kind?: ProviderKind; baseUrl?: string | null; companionId?: string | null },
    ) => {
      const seq = ++discoverSeqRef.current;
      setDiscovering(true);
      setDiscoverError(null);
      const {
        kind: currentKind,
        baseUrl: currentBaseUrl,
        apiKey: currentApiKey,
        cliProfile: currentCliProfile,
        companionId: currentCompanionId,
        strataRunnerId: currentStrataRunnerId,
        strataInstanceId: currentStrataInstanceId,
      } = latestInputsRef.current;
      const effectiveKind = overrides?.kind ?? currentKind;
      const effectiveBaseUrl =
        overrides?.baseUrl !== undefined
          ? overrides.baseUrl
          : effectiveKind === 'cli' || effectiveKind === 'strata'
            ? null
            : currentBaseUrl.trim() ||
              (effectiveKind === 'openrouter' ? getDefaultOpenRouterBaseUrl(targetHarness) : null);
      const effectiveCompanionId =
        overrides?.companionId !== undefined
          ? overrides.companionId
          : effectiveKind === 'openrouter' || effectiveKind === 'strata'
            ? null
            : currentCompanionId.trim() || null;

      try {
        const res = await apiClient.discoverProviderModels({
          kind: effectiveKind,
          harnessType: targetHarness,
          baseUrl: effectiveBaseUrl,
          apiKey: currentApiKey.trim() || undefined,
          cliProfile: currentCliProfile.trim() || undefined,
          accountId: provider?.id,
          companionId: effectiveCompanionId,
          ...(effectiveKind === 'strata'
            ? {
                strataRunnerId: currentStrataRunnerId.trim() || null,
                strataInstanceId: currentStrataInstanceId.trim() || null,
              }
            : {}),
        });
        if (discoverSeqRef.current !== seq) return;
        setDiscovery(res);
        if (res.error) {
          setDiscoverError(res.error);
        }
      } catch (err) {
        if (discoverSeqRef.current !== seq) return;
        setDiscoverError(err instanceof Error ? err.message : 'Failed to discover models');
      } finally {
        if (discoverSeqRef.current === seq) {
          setDiscovering(false);
        }
      }
    },
    [provider?.id],
  );

  useEffect(() => {
    void runDiscoverModels(harnessType);
  }, [harnessType, companionId, cliAuthRevision, strataRunnerId, strataInstanceId, runDiscoverModels]);

  useEffect(() => {
    if (providerKind !== 'strata') return;
    let cancelled = false;
    void (async () => {
      try {
        const next = await apiClient.listStrataInstances();
        if (cancelled) return;
        setStrataInstances(next);
        setStrataInstancesError(null);
      } catch (err) {
        if (cancelled) return;
        setStrataInstancesError(
          err instanceof Error ? err.message : 'Failed to load Strata instances',
        );
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [providerKind]);

  const isDefaultOpenRouterUrl = (url: string): boolean => {
    const trimmed = url.trim().replace(/\/+$/, '');
    return (
      trimmed === '' ||
      trimmed === DEFAULT_OPENROUTER_OPENAI_BASE_URL ||
      trimmed === DEFAULT_OPENROUTER_ANTHROPIC_BASE_URL
    );
  };

  const handleSelectKind = (nextKind: ProviderKind) => {
    setProviderKind(nextKind);
    if (nextKind === 'openrouter') {
      const nextHarness: HarnessType =
        harnessType === 'claude' || harnessType === 'codex' ? harnessType : 'claude';
      const nextBaseUrl = isDefaultOpenRouterUrl(baseUrl)
        ? getDefaultOpenRouterBaseUrl(nextHarness)
        : baseUrl.trim();
      setHarnessType(nextHarness);
      setBaseUrl(nextBaseUrl);
      setOpenRouterKeyCheck(true);
      if (nextHarness === harnessType) {
        void runDiscoverModels(nextHarness, {
          kind: 'openrouter',
          baseUrl: nextBaseUrl,
          companionId: null,
        });
      }
    } else if (nextKind === 'custom') {
      const nextBaseUrl = isDefaultOpenRouterUrl(baseUrl) ? '' : baseUrl;
      setBaseUrl(nextBaseUrl);
      setOpenRouterKeyCheck(false);
      void runDiscoverModels(harnessType, {
        kind: 'custom',
        baseUrl: nextBaseUrl.trim() || null,
      });
    } else if (nextKind === 'strata') {
      setOpenRouterKeyCheck(false);
      void runDiscoverModels(harnessType, {
        kind: 'strata',
        baseUrl: null,
        companionId: null,
      });
    } else {
      setOpenRouterKeyCheck(false);
      void runDiscoverModels(harnessType, {
        kind: 'cli',
        baseUrl: null,
      });
    }
  };

  const handleChangeHarness = (nextHarness: HarnessType) => {
    setHarnessType(nextHarness);
    if (providerKind === 'openrouter' && isDefaultOpenRouterUrl(baseUrl)) {
      const nextBaseUrl = getDefaultOpenRouterBaseUrl(nextHarness);
      setBaseUrl(nextBaseUrl);
      latestInputsRef.current = {
        ...latestInputsRef.current,
        baseUrl: nextBaseUrl,
      };
    }
  };

  const harnessOptions: HarnessType[] =
    providerKind === 'openrouter'
      ? Array.from(
          new Set<HarnessType>([
            'claude',
            'codex',
            ...(provider && provider.harnessType !== 'claude' && provider.harnessType !== 'codex'
              ? [provider.harnessType]
              : []),
          ]),
        )
      : [...HarnessTypeSchema.options];

  const harnessAuthBadge = resolveCliAuthBadge(cliAuthStatus, harnessType, cliAuthLoading);
  const selectedCompanion = companions.find((c) => c.id === companionId) ?? null;
  const parsedCommandPrefix = commandPrefixText
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 0);
  const effectiveWrapperLabel = parsedCommandPrefix[0] ?? selectedCompanion?.binary ?? null;
  const discoveredModels = discovery?.models ?? [];
  const requiresAuth = Boolean(discovery?.requiresAuth);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError(null);

    const scheduleJson: ScheduleWindow[] = workHoursOnly
      ? [
          {
            daysOfWeek: [1, 2, 3, 4, 5],
            startHour,
            startMinute: 0,
            endHour,
            endMinute: 0,
            timezone: timezone.trim() || 'UTC',
          },
        ]
      : [];

    const quotaConfigJson = {
      ...(provider?.quotaConfigJson?.manualRemainingPct !== undefined
        ? { manualRemainingPct: provider.quotaConfigJson.manualRemainingPct }
        : {}),
      ...(provider?.quotaConfigJson?.cooldownSecondsOn429 !== undefined
        ? { cooldownSecondsOn429: provider.quotaConfigJson.cooldownSecondsOn429 }
        : {}),
      ...(provider?.quotaConfigJson?.cooldownSecondsOn503 !== undefined
        ? { cooldownSecondsOn503: provider.quotaConfigJson.cooldownSecondsOn503 }
        : {}),
      ...(dailyCap ? { dailyTurnSoftCap: Number(dailyCap) } : {}),
      ...(weeklyCap ? { weeklyTurnSoftCap: Number(weeklyCap) } : {}),
      ...(providerKind === 'openrouter'
        ? { openRouterKeyCheck }
        : openRouterKeyCheck
          ? { openRouterKeyCheck: true }
          : {}),
      ...(providerKind !== 'openrouter' && quotaCommand.trim()
        ? { quotaCommand: quotaCommand.trim() }
        : {}),
      ...(providerKind !== 'openrouter' && quotaRegex.trim()
        ? { quotaRegex: quotaRegex.trim() }
        : {}),
    };

    const effectiveBaseUrl =
      providerKind === 'cli' || providerKind === 'strata'
        ? null
        : providerKind === 'openrouter'
          ? baseUrl.trim() || getDefaultOpenRouterBaseUrl(harnessType)
          : baseUrl.trim() || null;

    const effectiveCompanionId = providerKind === 'openrouter' ? '' : companionId.trim();
    const effectiveCommandPrefix = providerKind === 'openrouter' ? [] : parsedCommandPrefix;

    const createEnv: Record<string, string> = {};
    const updateEnv: Record<string, string | null> = {};

    for (const key of removedEnvKeys) {
      updateEnv[key] = null;
    }
    for (const [key, value] of Object.entries(existingEnvOverrides)) {
      if (!removedEnvKeys.includes(key) && value !== '') {
        updateEnv[key] = value;
      }
    }
    for (const row of newEnvRows) {
      const trimmedKey = row.key.trim();
      if (trimmedKey && row.value !== '') {
        createEnv[trimmedKey] = row.value;
        updateEnv[trimmedKey] = row.value;
      }
    }

    const hasCreateEnv = Object.keys(createEnv).length > 0;
    const hasUpdateEnv = Object.keys(updateEnv).length > 0;

    const parsedMaxAutopilotContinues =
      providerKind === 'cli' && harnessType === 'copilot' && maxAutopilotContinues.trim() !== ''
        ? Number(maxAutopilotContinues.trim())
        : null;

    const parsedMaxConcurrentTurns =
      maxConcurrentTurns.trim() !== '' ? Number(maxConcurrentTurns.trim()) : null;

    const parsedContextWindowTokens =
      contextWindowTokens.trim() !== '' ? Math.round(Number(contextWindowTokens.trim())) : null;

    const parsedHttpTimeoutMs =
      httpTimeoutMs.trim() !== '' ? Math.round(Number(httpTimeoutMs.trim())) : null;
    if (
      parsedHttpTimeoutMs !== null &&
      (!Number.isFinite(parsedHttpTimeoutMs) ||
        parsedHttpTimeoutMs < MIN_PROVIDER_HTTP_TIMEOUT_MS ||
        parsedHttpTimeoutMs > MAX_PROVIDER_HTTP_TIMEOUT_MS)
    ) {
      setError(
        `HTTP timeout must be between ${MIN_PROVIDER_HTTP_TIMEOUT_MS.toLocaleString()} and ${MAX_PROVIDER_HTTP_TIMEOUT_MS.toLocaleString()} ms.`,
      );
      setSaving(false);
      return;
    }

    const effectiveFallbackProviderId = fallbackProviderId.trim() || null;

    if (providerKind === 'strata' && (!strataRunnerId || !strataInstanceId)) {
      setError('Select both a Strata runner and instance for this provider.');
      setSaving(false);
      return;
    }

    try {
      if (isEdit && provider) {
        const updateCredentials =
          apiKey.trim() || (providerKind === 'cli' && cliProfile.trim()) || hasUpdateEnv
            ? {
                ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
                ...(providerKind === 'cli' && cliProfile.trim()
                  ? { cliProfile: cliProfile.trim() }
                  : {}),
                ...(hasUpdateEnv ? { env: updateEnv } : {}),
              }
            : undefined;
        const patch: UpdateProviderInput = {
          name: name.trim(),
          kind: providerKind,
          harnessType,
          modelId: modelId.trim(),
          companionId: effectiveCompanionId || null,
          commandPrefix: effectiveCommandPrefix,
          maxAutopilotContinues: parsedMaxAutopilotContinues,
          maxConcurrentTurns: parsedMaxConcurrentTurns,
          contextWindowTokens: parsedContextWindowTokens,
          httpTimeoutMs: parsedHttpTimeoutMs,
          thinkingLevel: thinkingLevel || null,
          fallbackProviderId: effectiveFallbackProviderId,
          strataRunnerId: providerKind === 'strata' ? strataRunnerId : null,
          strataInstanceId: providerKind === 'strata' ? strataInstanceId : null,
          baseUrl: effectiveBaseUrl,
          scheduleJson,
          quotaConfigJson,
          ...(updateCredentials ? { credentials: updateCredentials } : {}),
        };
        await apiClient.updateProvider(provider.id, patch);
      } else {
        const createCredentials =
          apiKey.trim() || (providerKind === 'cli' && cliProfile.trim()) || hasCreateEnv
            ? {
                ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
                ...(providerKind === 'cli' && cliProfile.trim()
                  ? { cliProfile: cliProfile.trim() }
                  : {}),
                ...(hasCreateEnv ? { env: createEnv } : {}),
              }
            : undefined;
        const payload: CreateProviderInput = {
          ...(id.trim() ? { id: id.trim() } : {}),
          name: name.trim(),
          kind: providerKind,
          harnessType,
          modelId: modelId.trim(),
          ...(effectiveCompanionId ? { companionId: effectiveCompanionId } : {}),
          ...(effectiveCommandPrefix.length > 0 ? { commandPrefix: effectiveCommandPrefix } : {}),
          ...(parsedMaxAutopilotContinues != null
            ? { maxAutopilotContinues: parsedMaxAutopilotContinues }
            : {}),
          ...(parsedMaxConcurrentTurns != null
            ? { maxConcurrentTurns: parsedMaxConcurrentTurns }
            : {}),
          ...(parsedContextWindowTokens != null
            ? { contextWindowTokens: parsedContextWindowTokens }
            : {}),
          ...(parsedHttpTimeoutMs != null ? { httpTimeoutMs: parsedHttpTimeoutMs } : {}),
          ...(thinkingLevel ? { thinkingLevel } : {}),
          ...(effectiveFallbackProviderId
            ? { fallbackProviderId: effectiveFallbackProviderId }
            : {}),
          ...(providerKind === 'strata'
            ? { strataRunnerId, strataInstanceId }
            : {}),
          baseUrl: effectiveBaseUrl,
          scheduleJson,
          quotaConfigJson,
          ...(createCredentials ? { credentials: createCredentials } : {}),
        };
        await apiClient.createProvider(payload);
      }
      await onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save provider');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/70 p-0 backdrop-blur-xs sm:items-center sm:p-4">
      <div className="safe-bottom max-h-[92dvh] w-full max-w-lg overflow-y-auto rounded-t-2xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-4 shadow-2xl sm:rounded-2xl sm:p-5">
        <div className="mb-4 flex items-center justify-between">
          <h3 className="text-base font-semibold text-[var(--text-primary)]">
            {isEdit ? `Edit Provider: ${provider?.name}` : 'Add Provider Account'}
          </h3>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-elevated)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {error && (
          <div className="mb-3 rounded-xl border border-rose-600/35 dark:border-rose-500/35 bg-rose-500/10 p-2.5 text-xs text-rose-700 dark:text-rose-400">
            {error}
          </div>
        )}

        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3 text-xs">
          {/* Provider Kind Selector */}
          <div>
            <span className="mb-1.5 block font-medium text-[var(--text-secondary)]">
              Provider Type
            </span>
            <div
              role="radiogroup"
              aria-label="Provider Type"
              className="grid grid-cols-2 gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-1 sm:grid-cols-4"
            >
              {(
                [
                  {
                    value: 'cli',
                    label: 'CLI / Companion',
                    hint: 'OAuth or local wrapper',
                  },
                  {
                    value: 'openrouter',
                    label: 'OpenRouter',
                    hint: 'API key & balance',
                  },
                  {
                    value: 'custom',
                    label: 'Custom Endpoint',
                    hint: 'Self-hosted / LAN',
                  },
                  {
                    value: 'strata',
                    label: 'Strata',
                    hint: 'Private fleet instance',
                  },
                ] as const
              ).map((opt) => {
                const active = providerKind === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    onClick={() => handleSelectKind(opt.value)}
                    className={`rounded-lg px-2 py-1.5 text-left transition ${
                      active
                        ? 'bg-indigo-600 text-white shadow-xs'
                        : 'text-[var(--text-secondary)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    <div className="text-[11px] font-semibold leading-tight">{opt.label}</div>
                    <div
                      className={`mt-0.5 text-[10px] leading-tight ${
                        active ? 'text-indigo-100' : 'text-[var(--text-muted)]'
                      }`}
                    >
                      {opt.hint}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {!isEdit && (
              <label className="block">
                <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                  Provider ID
                </span>
                <input
                  type="text"
                  value={id}
                  onChange={(e) => setId(e.target.value)}
                  placeholder={
                    providerKind === 'openrouter'
                      ? 'e.g. openrouter-fallback (optional)'
                      : providerKind === 'custom'
                        ? 'e.g. spence-qwen (optional)'
                        : 'e.g. my-copilot'
                  }
                  className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-base text-[var(--text-primary)] sm:text-xs"
                />
              </label>
            )}
            <label className={`block ${isEdit ? 'sm:col-span-2' : ''}`}>
              <span className="mb-1 block font-medium text-[var(--text-secondary)]">Name *</span>
              <input
                type="text"
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={
                  providerKind === 'openrouter'
                    ? 'e.g. OpenRouter Fallback'
                    : providerKind === 'custom'
                      ? 'e.g. Spence AI'
                      : 'e.g. GitHub Copilot'
                }
                className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-base text-[var(--text-primary)] sm:text-xs"
              />
            </label>
          </div>

          {providerKind === 'openrouter' && (
            <div className="flex items-start gap-2 rounded-xl border border-violet-600/35 dark:border-violet-500/30 bg-violet-500/10 px-3 py-2 text-[11px] text-violet-700 dark:text-violet-200">
              <Coins className="mt-0.5 h-3.5 w-3.5 shrink-0 text-violet-700 dark:text-violet-300" />
              <span>
                First-class OpenRouter provider: routes requests with your{' '}
                <code className="font-mono">OPENROUTER_API_KEY</code> and automatically tracks key
                credits — no special Provider ID required.
              </span>
            </div>
          )}

          {providerKind === 'strata' && (
            <div className="space-y-2.5 rounded-xl border border-cyan-600/35 dark:border-cyan-500/25 bg-cyan-500/10 dark:bg-cyan-500/5 p-3">
              <p className="text-[11px] text-cyan-700 dark:text-cyan-200">
                Route turns through a private Strata fleet instance. Inference is proxied over the
                runner&apos;s outbound WebSocket tunnel — Strata stays bound to{' '}
                <code className="font-mono">127.0.0.1</code> and no API key is needed here.
              </p>
              {strataInstancesError && (
                <p className="text-[11px] text-rose-700 dark:text-rose-400">{strataInstancesError}</p>
              )}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label className="block">
                  <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                    Strata Runner *
                  </span>
                  <select
                    required
                    value={strataRunnerId}
                    onChange={(e) => {
                      setStrataRunnerId(e.target.value);
                      setStrataInstanceId('');
                    }}
                    className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-base text-[var(--text-primary)] sm:text-xs"
                  >
                    <option value="">Select a runner…</option>
                    {Array.from(new Set(strataInstances.map((i) => i.runnerId))).map((rid) => (
                      <option key={rid} value={rid}>
                        {strataInstances.find((i) => i.runnerId === rid)?.hostname ?? rid} (
                        {rid})
                      </option>
                    ))}
                  </select>
                </label>
                <label className="block">
                  <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                    Instance *
                  </span>
                  <select
                    required
                    value={strataInstanceId}
                    onChange={(e) => setStrataInstanceId(e.target.value)}
                    disabled={!strataRunnerId}
                    className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-base text-[var(--text-primary)] sm:text-xs disabled:opacity-50"
                  >
                    <option value="">Select an instance…</option>
                    {strataInstances
                      .filter((i) => i.runnerId === strataRunnerId)
                      .map((i) => (
                        <option key={`${i.runnerId}/${i.instanceId}`} value={i.instanceId}>
                          {i.displayName || i.instanceId} · {i.state}
                          {i.modelId ? ` · ${i.modelId}` : ''}
                        </option>
                      ))}
                  </select>
                </label>
              </div>
              {strataRunnerId &&
                strataInstances.filter((i) => i.runnerId === strataRunnerId).length === 0 && (
                  <p className="text-[11px] text-amber-800 dark:text-amber-400">
                    No Strata instances are reporting from this runner yet.
                  </p>
                )}
            </div>
          )}

          {/* Harness & Inline CLI Auth Status */}
          <div className="space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/50 p-3">
            <label className="block">
              <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                {providerKind === 'openrouter' ? 'CLI Runner Harness *' : 'Harness *'}
              </span>
              <select
                value={harnessType}
                onChange={(e) => handleChangeHarness(e.target.value as HarnessType)}
                className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 py-2 text-base text-[var(--text-primary)] sm:text-xs"
              >
                {harnessOptions.map((h) => (
                  <option key={h} value={h}>
                    {providerKind === 'openrouter'
                      ? h === 'claude'
                        ? 'claude (Anthropic API — recommended for OpenRouter)'
                        : h === 'codex'
                          ? 'codex (OpenAI Responses API)'
                          : h
                      : h}
                  </option>
                ))}
              </select>
            </label>

            {providerKind === 'cli' && (
              <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                {effectiveWrapperLabel ? (
                  <div className="flex items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
                    <span>CLI Auth:</span>
                    <span className="rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[10px] font-medium text-[var(--text-secondary)]">
                      Handled by wrapper ({effectiveWrapperLabel})
                    </span>
                  </div>
                ) : (
                  <div className="flex items-center gap-1.5">
                    <span className="text-[11px] text-[var(--text-secondary)]">CLI Auth:</span>
                    <span
                      className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold ${harnessAuthBadge.badgeClass}`}
                    >
                      {harnessAuthBadge.label}
                    </span>
                  </div>
                )}

                <button
                  type="button"
                  disabled={!harnessAuthBadge.canSignIn}
                  onClick={() => onOpenCliLogin(harnessType, cliProfile.trim() || undefined)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-600/40 dark:border-indigo-500/40 bg-indigo-500/15 px-2.5 py-1 text-[11px] font-medium text-indigo-700 dark:text-indigo-300 transition hover:bg-indigo-500/25 disabled:cursor-not-allowed disabled:opacity-45"
                >
                  <LogIn className="h-3 w-3" />
                  Sign in to {harnessType}
                </button>
              </div>
            )}
          </div>

          {/* Discoverable Model ID Picker + Freeform Input */}
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <label
                htmlFor="provider-model-id"
                className="font-medium text-[var(--text-secondary)]"
              >
                Default Model (optional)
              </label>
              <button
                type="button"
                disabled={discovering}
                onClick={() => void runDiscoverModels(harnessType)}
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2 py-1 text-[11px] font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-subtle)] disabled:opacity-50"
              >
                {discovering ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <Sparkles className="h-3 w-3 text-indigo-700 dark:text-indigo-400" />
                )}
                Discover Models
              </button>
            </div>

            <ModelSelectorDropdown
              id="provider-model-id"
              ariaLabel="Default Model (optional)"
              value={modelId}
              onChange={setModelId}
              models={discoveredModels}
              loading={discovering}
              discoveryDetail={discovery?.detail ?? null}
              onRefreshDiscovery={() => void runDiscoverModels(harnessType)}
              allowEmpty={true}
              emptyLabel="Optional default (e.g. claude-sonnet-4.5) — or pick per tier"
              customPlaceholder="e.g. claude-sonnet-4.5"
              size="md"
            />

            {requiresAuth && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-600/35 dark:border-amber-500/35 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-800 dark:text-amber-300">
                <div className="min-w-0 flex-1">
                  <div className="font-semibold">Authentication required to list models</div>
                  {discovery?.detail && (
                    <div className="mt-0.5 text-[10px] opacity-90">{discovery.detail}</div>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => {
                    if (selectedCompanion && !baseUrl.trim() && onOpenCompanionLogin) {
                      onOpenCompanionLogin(selectedCompanion.id, selectedCompanion.name);
                    } else {
                      onOpenCliLogin(harnessType, cliProfile.trim() || undefined);
                    }
                  }}
                  className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-amber-500 px-2.5 py-1 text-[11px] font-semibold text-zinc-950 transition hover:bg-amber-400"
                >
                  <LogIn className="h-3 w-3" />
                  Sign in to discover models
                </button>
              </div>
            )}

            {!requiresAuth && discovery && !discovery.runnerOnline && (
              <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 px-3 py-2 text-[11px] text-[var(--text-muted)]">
                Runner offline — enter any custom Model ID or alias manually.
              </div>
            )}

            {!requiresAuth &&
              !discoverError &&
              discovery?.runnerOnline &&
              discoveredModels.length === 0 &&
              discovery.detail && (
                <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 px-3 py-2 text-[11px] text-[var(--text-muted)]">
                  {discovery.detail}
                </div>
              )}

            {discoverError && (
              <div className="rounded-xl border border-rose-600/35 dark:border-rose-500/30 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-700 dark:text-rose-400">
                {discoverError}
              </div>
            )}

            {discoveredModels.length > 0 && (
              <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 p-2">
                <div className="mb-1.5 flex items-center justify-between px-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                  <span>Discovered Models ({discoveredModels.length})</span>
                  <span>Click to select or type above</span>
                </div>
                <div className="max-h-44 space-y-1 overflow-y-auto pr-0.5">
                  {discoveredModels.map((m) => {
                    const selected = modelId.trim() === m.id;
                    return (
                      <button
                        key={m.id}
                        type="button"
                        onClick={() => setModelId(m.id)}
                        className={`flex w-full items-start justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-left transition ${
                          selected
                            ? 'border-indigo-500 bg-indigo-500/15 text-[var(--text-primary)]'
                            : 'border-transparent bg-[var(--bg-surface)] text-[var(--text-primary)] hover:border-[var(--border-strong)]'
                        }`}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="truncate font-mono text-[11px] font-semibold">
                              {m.id}
                            </span>
                            {m.displayName && m.displayName !== m.id && (
                              <span className="truncate text-[11px] text-[var(--text-secondary)]">
                                {m.displayName}
                              </span>
                            )}
                          </div>
                          {m.description && (
                            <div className="mt-0.5 line-clamp-2 text-[10px] text-[var(--text-muted)]">
                              {m.description}
                            </div>
                          )}
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5">
                          {m.contextWindowTokens != null && m.contextWindowTokens > 0 && (
                            <span
                              className="rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono text-[9px] font-semibold text-[var(--text-secondary)]"
                              title={`Context window: ${m.contextWindowTokens.toLocaleString()} tokens`}
                            >
                              {formatContextTokens(m.contextWindowTokens)} ctx
                            </span>
                          )}
                          <span
                            className={`rounded-full border px-1.5 py-0.5 font-mono text-[9px] font-semibold uppercase ${sourceBadgeStyle(
                              m.source,
                            )}`}
                          >
                            {m.source}
                          </span>
                          {selected && <Check className="h-3.5 w-3.5 text-indigo-700 dark:text-indigo-400" />}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          {providerKind !== 'openrouter' && (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="block">
                <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                  CLI Companion (optional)
                </span>
                <select
                  value={companionId}
                  onChange={(e) => setCompanionId(e.target.value)}
                  className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-base text-[var(--text-primary)] sm:text-xs"
                >
                  <option value="">None</option>
                  {companions.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name} ({c.binary})
                    </option>
                  ))}
                </select>
                <span className="mt-1 block text-[11px] text-[var(--text-muted)]">
                  Auto-wraps CLI &amp; inherits quota command.
                </span>
              </label>

              <label className="block">
                <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                  CLI Wrapper Override (optional)
                </span>
                <input
                  type="text"
                  value={commandPrefixText}
                  onChange={(e) => setCommandPrefixText(e.target.value)}
                  placeholder={selectedCompanion ? selectedCompanion.binary : 'e.g. aip'}
                  className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 font-mono text-[var(--text-primary)]"
                />
                <span className="mt-1 block text-[11px] text-[var(--text-muted)]">
                  Overrides companion binary (e.g. <code className="font-mono">aip --profile work</code>).
                </span>
              </label>
            </div>
          )}

          {providerKind === 'cli' && harnessType === 'copilot' && (
            <label className="block">
              <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                Max Autopilot Continues (optional)
              </span>
              <input
                type="number"
                min={1}
                max={200}
                value={maxAutopilotContinues}
                onChange={(e) => setMaxAutopilotContinues(e.target.value)}
                placeholder="5 (Copilot CLI default)"
                className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-base text-[var(--text-primary)] sm:text-xs"
              />
              <span className="mt-1 block text-[11px] text-[var(--text-muted)]">
                Passed as <code className="font-mono">--max-autopilot-continues</code> in Autopilot
                mode. Leave blank to use Copilot CLI&apos;s default (5).
              </span>
            </label>
          )}

          <label className="block">
            <span className="mb-1 block font-medium text-[var(--text-secondary)]">
              Max Concurrent Turns (optional)
            </span>
            <input
              type="number"
              min={1}
              max={1000}
              value={maxConcurrentTurns}
              onChange={(e) => setMaxConcurrentTurns(e.target.value)}
              placeholder="Unlimited"
              className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-base text-[var(--text-primary)] sm:text-xs"
            />
            <span className="mt-1 block text-[11px] text-[var(--text-muted)]">
              Caps simultaneous turns against this provider account. Extra turns queue until a slot
              frees up. Leave blank for unlimited.
            </span>
          </label>

          <label className="block">
            <span className="mb-1 block font-medium text-[var(--text-secondary)]">
              Context Window (tokens, optional)
            </span>
            <input
              type="number"
              min={1024}
              max={10_000_000}
              step={1}
              value={contextWindowTokens}
              onChange={(e) => setContextWindowTokens(e.target.value)}
              placeholder="Auto (by model)"
              className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-base text-[var(--text-primary)] sm:text-xs"
            />
            <span className="mt-1 block text-[11px] text-[var(--text-muted)]">
              Overrides the context-window limit used by the session context meter. Leave blank to
              resolve automatically from the model (or the value reported by the CLI harness).
            </span>
          </label>

          <label className="block">
            <span className="mb-1 block font-medium text-[var(--text-secondary)]">
              Thinking / Reasoning Level (optional)
            </span>
            <select
              value={thinkingLevel}
              onChange={(e) => setThinkingLevel(e.target.value as '' | ThinkingLevel)}
              className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-base text-[var(--text-primary)] sm:text-xs"
            >
              <option value="">Model default</option>
              {THINKING_LEVELS.map((level) => (
                <option key={level} value={level}>
                  {level === 'xhigh'
                    ? 'Extra high (xhigh)'
                    : level === 'max'
                      ? 'Max'
                      : level.charAt(0).toUpperCase() + level.slice(1)}
                </option>
              ))}
            </select>
            <span className="mt-1 block text-[11px] text-[var(--text-muted)]">
              Overrides the reasoning/thinking effort for turns on this provider. Claude maps this
              to <code>--effort</code> (Off omits the flag), Codex to{' '}
              <code>model_reasoning_effort</code>, Copilot to <code>--reasoning-effort</code>, and
              Antigravity to <code>--effort</code>. Strata providers also normalize effort in the
              inference proxy — Off disables thinking for local models.
            </span>
          </label>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="block">
              <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                HTTP Request Timeout (ms, optional)
              </span>
              <input
                type="number"
                min={MIN_PROVIDER_HTTP_TIMEOUT_MS}
                max={MAX_PROVIDER_HTTP_TIMEOUT_MS}
                step={1000}
                value={httpTimeoutMs}
                onChange={(e) => setHttpTimeoutMs(e.target.value)}
                placeholder="Harness default (e.g. 120000)"
                className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-base text-[var(--text-primary)] sm:text-xs"
              />
              <span className="mt-1 block text-[11px] text-[var(--text-muted)]">
                Per-request/stream idle timeout ({MIN_PROVIDER_HTTP_TIMEOUT_MS.toLocaleString()}–
                {MAX_PROVIDER_HTTP_TIMEOUT_MS.toLocaleString()} ms). Raise to 120000–180000 for local
                partial-offload endpoints.
              </span>
            </label>

            <label className="block">
              <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                Fallback Provider (optional)
              </span>
              <select
                value={fallbackProviderId}
                onChange={(e) => setFallbackProviderId(e.target.value)}
                className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-base text-[var(--text-primary)] sm:text-xs"
              >
                <option value="">None (no dedicated fallback)</option>
                {allProviders
                  .filter((candidate) => candidate.id !== provider?.id)
                  .map((candidate) => (
                    <option key={candidate.id} value={candidate.id}>
                      {candidate.name} ({candidate.harnessType})
                    </option>
                  ))}
                {fallbackProviderId &&
                  !allProviders.some(
                    (candidate) =>
                      candidate.id === fallbackProviderId && candidate.id !== provider?.id,
                  ) && (
                    <option value={fallbackProviderId}>{fallbackProviderId}</option>
                  )}
              </select>
              <span className="mt-1 block text-[11px] text-[var(--text-muted)]">
                Automatically fails over here (before tier fallbacks) when pre-flight readiness
                fails or this endpoint is unreachable.
              </span>
            </label>
          </div>

          {providerKind !== 'cli' && providerKind !== 'strata' && (
            <label className="block">
              <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                {providerKind === 'openrouter' ? 'OpenRouter Base URL' : 'Base URL *'}
              </span>
              <input
                type="url"
                required={providerKind === 'custom'}
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
                placeholder={
                  providerKind === 'openrouter'
                    ? getDefaultOpenRouterBaseUrl(harnessType)
                    : 'http://spence:11434/v1'
                }
                className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-[var(--text-primary)]"
              />
              {providerKind === 'openrouter' && (
                <span className="mt-1 block text-[11px] text-[var(--text-muted)]">
                  Defaults to{' '}
                  <code className="font-mono">{getDefaultOpenRouterBaseUrl(harnessType)}</code>{' '}
                  for <code className="font-mono">{harnessType}</code>.
                </span>
              )}
            </label>
          )}

          {/* Credentials Hint & Inputs */}
          <div className="space-y-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 p-3">
            <div className="flex items-start gap-2 text-[11px] text-[var(--text-secondary)]">
              <KeyRound className="mt-0.5 h-3.5 w-3.5 shrink-0 text-indigo-700 dark:text-indigo-400" />
              <span>
                {providerKind === 'openrouter' ? (
                  <>
                    Enter your OpenRouter API key (<code className="font-mono">sk-or-...</code>).
                    AgentMesh injects <code className="font-mono">OPENROUTER_API_KEY</code> and
                    harness credentials automatically.
                  </>
                ) : providerKind === 'custom' ? (
                  <>
                    Optional API key for your self-hosted or custom endpoint (leave blank if your
                    LAN/Tailscale endpoint requires no auth).
                  </>
                ) : providerKind === 'strata' ? (
                  <>
                    No API key needed — the runner injects the local Strata key when proxying
                    requests, and AgentMesh issues a short-lived scoped proxy token per turn.
                  </>
                ) : (
                  <>
                    Interactive CLI login (<code className="font-mono">agy</code>,{' '}
                    <code className="font-mono">copilot</code>,{' '}
                    <code className="font-mono">claude</code>,{' '}
                    <code className="font-mono">codex</code>) requires no API key. Switch Provider
                    Type to <strong>OpenRouter</strong> or <strong>Custom Endpoint</strong> for
                    API-key endpoints.
                  </>
                )}
              </span>
            </div>

            <div className={`grid grid-cols-1 gap-3 ${providerKind === 'cli' ? 'sm:grid-cols-2' : ''}`}>
              <label className="block">
                <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                  {providerKind === 'openrouter' ? 'OpenRouter API Key' : 'API Key'}{' '}
                  {provider?.hasCredentials
                    ? '(leave blank to keep)'
                    : providerKind === 'openrouter'
                      ? '*'
                      : '(optional)'}
                </span>
                <input
                  type="password"
                  required={providerKind === 'openrouter' && !provider?.hasCredentials}
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                  placeholder={providerKind === 'openrouter' ? 'sk-or-v1-...' : 'sk-...'}
                  className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 py-2 text-base text-[var(--text-primary)] sm:text-xs"
                />
              </label>
              {providerKind === 'cli' && (
                <label className="block">
                  <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                    CLI Profile (optional)
                  </span>
                  <input
                    type="text"
                    value={cliProfile}
                    onChange={(e) => setCliProfile(e.target.value)}
                    placeholder="default"
                    className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 py-2 text-base text-[var(--text-primary)] sm:text-xs"
                  />
                </label>
              )}
            </div>

            {/* Custom Environment Variables */}
            <div className="space-y-2 border-t border-[var(--border-subtle)] pt-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-[var(--text-secondary)]">
                  Custom Environment Variables (optional)
                </span>
                <button
                  type="button"
                  onClick={() => setNewEnvRows((rows) => [...rows, { key: '', value: '' }])}
                  className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] transition hover:text-[var(--text-primary)]"
                >
                  <Plus className="h-3 w-3" />
                  Add Variable
                </button>
              </div>

              {existingEnvKeys.filter((k) => !removedEnvKeys.includes(k)).length > 0 && (
                <div className="space-y-1.5">
                  {existingEnvKeys
                    .filter((k) => !removedEnvKeys.includes(k))
                    .map((envKey) => (
                      <div key={envKey} className="grid grid-cols-[1fr_1fr_auto] items-center gap-2">
                        <input
                          type="text"
                          readOnly
                          value={envKey}
                          aria-label={`Saved env key ${envKey}`}
                          className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--text-secondary)]"
                        />
                        <input
                          type="password"
                          value={existingEnvOverrides[envKey] ?? ''}
                          onChange={(e) =>
                            setExistingEnvOverrides((prev) => ({
                              ...prev,
                              [envKey]: e.target.value,
                            }))
                          }
                          placeholder="•••••• (leave blank to keep)"
                          aria-label={`New value for ${envKey}`}
                          className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11px] text-[var(--text-primary)]"
                        />
                        <button
                          type="button"
                          onClick={() => setRemovedEnvKeys((prev) => [...prev, envKey])}
                          className="rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-rose-500/15 hover:text-rose-700 dark:hover:text-rose-400"
                          title={`Remove ${envKey}`}
                          aria-label={`Remove ${envKey}`}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    ))}
                </div>
              )}

              {newEnvRows.length > 0 && (
                <div className="space-y-1.5">
                  {newEnvRows.map((row, idx) => (
                    <div key={idx} className="grid grid-cols-[1fr_1fr_auto] items-center gap-2">
                      <input
                        type="text"
                        value={row.key}
                        onChange={(e) =>
                          setNewEnvRows((prev) =>
                            prev.map((item, i) =>
                              i === idx ? { ...item, key: e.target.value } : item,
                            ),
                          )
                        }
                        placeholder="ENV_VAR_NAME"
                        aria-label={`Env variable name ${idx + 1}`}
                        className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--text-primary)]"
                      />
                      <input
                        type="password"
                        value={row.value}
                        onChange={(e) =>
                          setNewEnvRows((prev) =>
                            prev.map((item, i) =>
                              i === idx ? { ...item, value: e.target.value } : item,
                            ),
                          )
                        }
                        placeholder="value"
                        aria-label={`Env variable value ${idx + 1}`}
                        className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11px] text-[var(--text-primary)]"
                      />
                      <button
                        type="button"
                        onClick={() =>
                          setNewEnvRows((prev) => prev.filter((_, i) => i !== idx))
                        }
                        className="rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-rose-500/15 hover:text-rose-700 dark:hover:text-rose-400"
                        title="Remove variable row"
                        aria-label={`Remove variable row ${idx + 1}`}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>

          {providerKind !== 'openrouter' && (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="block">
                <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                  Quota Command Override (optional)
                </span>
                <input
                  type="text"
                  value={quotaCommand}
                  onChange={(e) => setQuotaCommand(e.target.value)}
                  placeholder={
                    selectedCompanion?.quotaCommand ??
                    selectedCompanion?.authCheckCommand ??
                    'e.g. aip status'
                  }
                  className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 font-mono text-base text-[var(--text-primary)] sm:text-xs"
                />
              </label>
              <label className="block">
                <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                  Quota Regex Override (optional)
                </span>
                <input
                  type="text"
                  value={quotaRegex}
                  onChange={(e) => setQuotaRegex(e.target.value)}
                  placeholder="(?<used>\d+) of (?<limit>\d+)"
                  className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 font-mono text-base text-[var(--text-primary)] sm:text-xs"
                />
              </label>
            </div>
          )}

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="block">
              <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                Daily Turn Soft Cap
              </span>
              <input
                type="number"
                min={1}
                value={dailyCap}
                onChange={(e) => setDailyCap(e.target.value)}
                placeholder="e.g. 100"
                className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-base text-[var(--text-primary)] sm:text-xs"
              />
            </label>
            <label className="block">
              <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                Weekly Turn Soft Cap
              </span>
              <input
                type="number"
                min={1}
                value={weeklyCap}
                onChange={(e) => setWeeklyCap(e.target.value)}
                placeholder="e.g. 500"
                className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-base text-[var(--text-primary)] sm:text-xs"
              />
            </label>
          </div>

          <div className="space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 p-3">
            <label className="flex items-center gap-2 font-medium text-[var(--text-primary)]">
              <input
                type="checkbox"
                checked={workHoursOnly}
                onChange={(e) => setWorkHoursOnly(e.target.checked)}
                className="accent-indigo-600"
              />
              Restrict to Work-Hours Schedule Window (Mon–Fri)
            </label>
            {workHoursOnly && (
              <div className="grid grid-cols-1 gap-2 pt-1 sm:grid-cols-3">
                <label>
                  <span className="mb-1 block text-[10px] text-[var(--text-muted)]">Start Hr</span>
                  <input
                    type="number"
                    min={0}
                    max={23}
                    value={startHour}
                    onChange={(e) => setStartHour(Number(e.target.value))}
                    className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-1.5 text-base sm:py-1 sm:text-xs"
                  />
                </label>
                <label>
                  <span className="mb-1 block text-[10px] text-[var(--text-muted)]">End Hr</span>
                  <input
                    type="number"
                    min={0}
                    max={23}
                    value={endHour}
                    onChange={(e) => setEndHour(Number(e.target.value))}
                    className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-1.5 text-base sm:py-1 sm:text-xs"
                  />
                </label>
                <label>
                  <span className="mb-1 block text-[10px] text-[var(--text-muted)]">Timezone</span>
                  <select
                    value={timezone}
                    onChange={(e) => setTimezone(e.target.value)}
                    aria-label="Business hours timezone"
                    className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-1.5 text-base sm:py-1 sm:text-xs"
                  >
                    <optgroup label="Common">
                      {timezoneOptions.common.map((option) => (
                        <option key={option.value} value={option.value}>
                          {option.label}
                        </option>
                      ))}
                    </optgroup>
                    <optgroup label="All Timezones">
                      {timezoneOptions.all.map((option) => (
                        <option key={option.value} value={option.value}>
                          {option.label}
                        </option>
                      ))}
                    </optgroup>
                  </select>
                </label>
              </div>
            )}

            {providerKind === 'openrouter' && (
              <label className="flex items-center gap-2 font-medium text-[var(--text-primary)]">
                <input
                  type="checkbox"
                  checked={openRouterKeyCheck}
                  onChange={(e) => setOpenRouterKeyCheck(e.target.checked)}
                  className="accent-indigo-600"
                />
                Poll OpenRouter API Balance
              </label>
            )}
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-xl border border-[var(--border-strong)] px-3.5 py-2 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving}
              className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
            >
              {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              {isEdit ? 'Save Changes' : 'Add Provider'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

export interface GitHubPatFormModalProps {
  pat: GitHubPatDto | null;
  onClose: () => void;
  onSaved: () => Promise<void>;
}

export function GitHubPatFormModal({ pat, onClose, onSaved }: GitHubPatFormModalProps) {
  const isEdit = Boolean(pat);
  const [name, setName] = useState(pat?.name ?? '');
  const [token, setToken] = useState('');
  const [isDefault, setIsDefault] = useState(pat?.isDefault ?? false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError(null);

    try {
      if (isEdit && pat) {
        await apiClient.updateGitHubPat(pat.id, {
          name: name.trim(),
          ...(token.trim() ? { token: token.trim() } : {}),
          isDefault,
        });
      } else {
        await apiClient.createGitHubPat({
          name: name.trim(),
          token: token.trim(),
          isDefault,
        });
      }
      await onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save GitHub PAT');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/70 p-0 backdrop-blur-xs sm:items-center sm:p-4">
      <div className="safe-bottom max-h-[92dvh] w-full max-w-md overflow-y-auto rounded-t-2xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-4 shadow-2xl sm:rounded-2xl sm:p-5">
        <div className="mb-4 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <KeyRound className="h-5 w-5 text-indigo-700 dark:text-indigo-400" />
            <h3 className="text-base font-semibold text-[var(--text-primary)]">
              {isEdit ? `Edit GitHub PAT: ${pat?.name}` : 'Add GitHub PAT'}
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-elevated)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {error && (
          <div className="mb-3 rounded-xl border border-rose-600/35 dark:border-rose-500/35 bg-rose-500/10 p-2.5 text-xs text-rose-700 dark:text-rose-400">
            {error}
          </div>
        )}

        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3 text-xs">
          <label className="block">
            <span className="mb-1 block font-medium text-[var(--text-secondary)]">
              Label / Name *
            </span>
            <input
              type="text"
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Personal GitHub or Work Org"
              className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-base text-[var(--text-primary)] sm:text-xs"
            />
          </label>

          <label className="block">
            <span className="mb-1 block font-medium text-[var(--text-secondary)]">
              GitHub PAT {isEdit ? '(leave blank to keep existing token)' : '*'}
            </span>
            <input
              type="password"
              required={!isEdit}
              value={token}
              onChange={(e) => setToken(e.target.value)}
              placeholder="ghp_... or github_pat_..."
              className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 font-mono text-base text-[var(--text-primary)] sm:text-xs"
            />
          </label>

          <label className="flex items-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 p-3 font-medium text-[var(--text-primary)]">
            <input
              type="checkbox"
              checked={isDefault}
              onChange={(e) => setIsDefault(e.target.checked)}
              className="accent-indigo-600"
            />
            <span>Set as default PAT for repositories</span>
          </label>

          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-xl border border-[var(--border-strong)] px-3.5 py-2 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving}
              className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
            >
              {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              {isEdit ? 'Save PAT' : 'Add PAT'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

export interface CompanionFormModalProps {
  companion: CliCompanionDto | null;
  onClose: () => void;
  onSaved: () => Promise<void>;
}

export function CompanionFormModal({
  companion,
  onClose,
  onSaved,
}: CompanionFormModalProps) {
  const isEdit = Boolean(companion);
  const [name, setName] = useState(companion?.name ?? '');
  const [binary, setBinary] = useState(companion?.binary ?? '');
  const [installCommand, setInstallCommand] = useState(companion?.installCommand ?? '');
  const [installCommandWindows, setInstallCommandWindows] = useState(
    companion?.installCommandWindows ?? '',
  );
  const [requiredRunnerLabels, setRequiredRunnerLabels] = useState<string[]>(
    companion?.requiredRunnerLabels ?? [],
  );
  const [labelInput, setLabelInput] = useState('');
  const [loginCommand, setLoginCommand] = useState(companion?.loginCommand ?? '');
  const [authCheckCommand, setAuthCheckCommand] = useState(companion?.authCheckCommand ?? '');
  const [modelsCommand, setModelsCommand] = useState(companion?.modelsCommand ?? '');
  const [healthCheckCommand, setHealthCheckCommand] = useState(companion?.healthCheckCommand ?? '');
  const [quotaCommand, setQuotaCommand] = useState(companion?.quotaCommand ?? '');
  const [quotaRegex, setQuotaRegex] = useState(companion?.quotaRegex ?? '');
  const [quotaLabel, setQuotaLabel] = useState(companion?.quotaLabel ?? '');
  const [quotaUnit, setQuotaUnit] = useState<ProviderQuotaUnit | ''>(companion?.quotaUnit ?? '');
  const [stateDirsText, setStateDirsText] = useState((companion?.stateDirs ?? []).join(', '));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError(null);

    const stateDirs = stateDirsText
      .split(/[,\s]+/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    const pendingLabels = labelInput
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const mergedLabels = Array.from(new Set([...requiredRunnerLabels, ...pendingLabels]));

    try {
      if (isEdit && companion) {
        const patch: UpdateCliCompanionInput = {
          name: name.trim(),
          binary: binary.trim(),
          installCommand: installCommand.trim() || null,
          installCommandWindows: installCommandWindows.trim() || null,
          requiredRunnerLabels: mergedLabels,
          loginCommand: loginCommand.trim() || null,
          authCheckCommand: authCheckCommand.trim() || null,
          modelsCommand: modelsCommand.trim() || null,
          healthCheckCommand: healthCheckCommand.trim() || null,
          quotaCommand: quotaCommand.trim() || null,
          quotaRegex: quotaRegex.trim() || null,
          quotaLabel: quotaLabel.trim() || null,
          quotaUnit: quotaUnit || null,
          stateDirs,
        };
        await apiClient.updateCompanion(companion.id, patch);
      } else {
        const payload: CreateCliCompanionInput = {
          name: name.trim(),
          binary: binary.trim(),
          installCommand: installCommand.trim() || null,
          installCommandWindows: installCommandWindows.trim() || null,
          requiredRunnerLabels: mergedLabels,
          loginCommand: loginCommand.trim() || null,
          authCheckCommand: authCheckCommand.trim() || null,
          modelsCommand: modelsCommand.trim() || null,
          healthCheckCommand: healthCheckCommand.trim() || null,
          quotaCommand: quotaCommand.trim() || null,
          quotaRegex: quotaRegex.trim() || null,
          quotaLabel: quotaLabel.trim() || null,
          quotaUnit: quotaUnit || null,
          stateDirs,
        };
        await apiClient.createCompanion(payload);
      }
      await onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save CLI companion');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/70 p-0 backdrop-blur-xs sm:items-center sm:p-4">
      <div className="safe-bottom max-h-[92dvh] w-full max-w-lg overflow-y-auto rounded-t-2xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-4 shadow-2xl sm:rounded-2xl sm:p-5">
        <div className="mb-4 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Terminal className="h-5 w-5 text-indigo-700 dark:text-indigo-400" />
            <h3 className="text-base font-semibold text-[var(--text-primary)]">
              {isEdit ? `Edit CLI Companion: ${companion?.name}` : 'Add CLI Companion'}
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-elevated)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {error && (
          <div className="mb-3 rounded-xl border border-rose-600/35 dark:border-rose-500/35 bg-rose-500/10 p-2.5 text-xs text-rose-700 dark:text-rose-400">
            {error}
          </div>
        )}

        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3 text-xs">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="block">
              <span className="mb-1 block font-medium text-[var(--text-secondary)]">Name *</span>
              <input
                type="text"
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. aip"
                className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-base text-[var(--text-primary)] sm:text-xs"
              />
            </label>
            <label className="block">
              <span className="mb-1 block font-medium text-[var(--text-secondary)]">Binary *</span>
              <input
                type="text"
                required
                value={binary}
                onChange={(e) => setBinary(e.target.value)}
                placeholder="e.g. aip"
                className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 font-mono text-base text-[var(--text-primary)] sm:text-xs"
              />
            </label>
          </div>

          <label className="block">
            <span className="mb-1 block font-medium text-[var(--text-secondary)]">
              Linux / macOS Install / Update Command (bash, optional)
            </span>
            <input
              type="text"
              value={installCommand}
              onChange={(e) => setInstallCommand(e.target.value)}
              placeholder="e.g. curl -fsSL https://... | sh"
              className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 font-mono text-base text-[var(--text-primary)] sm:text-xs"
            />
            <span className="mt-1 block text-[11px] text-[var(--text-muted)]">
              Auto-runs when the binary is missing on POSIX runners, or on-demand via Install / Update.
            </span>
          </label>

          <label className="block">
            <span className="mb-1 block font-medium text-[var(--text-secondary)]">
              Windows Install / Update Command (PowerShell, optional)
            </span>
            <input
              type="text"
              value={installCommandWindows}
              onChange={(e) => setInstallCommandWindows(e.target.value)}
              placeholder="e.g. irm https://.../install.ps1 | iex"
              className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 font-mono text-base text-[var(--text-primary)] sm:text-xs"
            />
            <span className="mt-1 block text-[11px] text-[var(--text-muted)]">
              Runs via PowerShell on Windows runners. Leave blank if this companion only runs on Linux/macOS.
            </span>
          </label>

          <div className="block">
            <span className="mb-1 block font-medium text-[var(--text-secondary)]">
              Required Runner Labels (optional)
            </span>
            <div className="flex items-center gap-2">
              <input
                type="text"
                value={labelInput}
                onChange={(e) => setLabelInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ',') {
                    e.preventDefault();
                    const parts = labelInput
                      .split(',')
                      .map((s) => s.trim())
                      .filter(Boolean);
                    if (parts.length > 0) {
                      setRequiredRunnerLabels((prev) => Array.from(new Set([...prev, ...parts])));
                      setLabelInput('');
                    }
                  }
                }}
                placeholder="e.g. tailscale, corp-vpn (comma-separated)"
                className="flex-1 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 font-mono text-base text-[var(--text-primary)] sm:text-xs"
              />
              <button
                type="button"
                onClick={() => {
                  const parts = labelInput
                    .split(',')
                    .map((s) => s.trim())
                    .filter(Boolean);
                  if (parts.length > 0) {
                    setRequiredRunnerLabels((prev) => Array.from(new Set([...prev, ...parts])));
                    setLabelInput('');
                  }
                }}
                className="rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-surface)]"
              >
                Add
              </button>
            </div>
            {requiredRunnerLabels.length > 0 && (
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                {requiredRunnerLabels.map((label) => (
                  <span
                    key={label}
                    className="inline-flex items-center gap-1 rounded-md border border-sky-600/35 dark:border-sky-500/30 bg-sky-500/10 px-2 py-0.5 font-mono text-[10px] text-sky-700 dark:text-sky-300"
                  >
                    {label}
                    <button
                      type="button"
                      aria-label={`Remove label ${label}`}
                      onClick={() =>
                        setRequiredRunnerLabels((prev) => prev.filter((l) => l !== label))
                      }
                      className="opacity-75 hover:opacity-100"
                    >
                      <X className="h-2.5 w-2.5" />
                    </button>
                  </span>
                ))}
              </div>
            )}
            <span className="mt-1 block text-[11px] text-[var(--text-muted)]">
              Only install/update on runners carrying all specified labels (e.g. for private-network tools).
            </span>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="block">
              <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                Login Command (optional)
              </span>
              <input
                type="text"
                value={loginCommand}
                onChange={(e) => setLoginCommand(e.target.value)}
                placeholder="e.g. aip login"
                className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 font-mono text-base text-[var(--text-primary)] sm:text-xs"
              />
            </label>
            <label className="block">
              <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                Auth Check Command (optional)
              </span>
              <input
                type="text"
                value={authCheckCommand}
                onChange={(e) => setAuthCheckCommand(e.target.value)}
                placeholder="e.g. aip status"
                className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 font-mono text-base text-[var(--text-primary)] sm:text-xs"
              />
            </label>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="block">
              <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                Models Command (optional)
              </span>
              <input
                type="text"
                value={modelsCommand}
                onChange={(e) => setModelsCommand(e.target.value)}
                placeholder="e.g. aip models"
                className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 font-mono text-base text-[var(--text-primary)] sm:text-xs"
              />
              <span className="mt-1 block text-[11px] text-[var(--text-muted)]">
                Lists custom models for linked providers instead of built-in CLI models.
              </span>
            </label>
            <label className="block">
              <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                Health Check Command (optional)
              </span>
              <input
                type="text"
                value={healthCheckCommand}
                onChange={(e) => setHealthCheckCommand(e.target.value)}
                placeholder="Defaults to Auth Check / Models Command"
                className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 font-mono text-base text-[var(--text-primary)] sm:text-xs"
              />
              <span className="mt-1 block text-[11px] text-[var(--text-muted)]">
                Used for 30s health probes &amp; fast turn pre-flight checks.
              </span>
            </label>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="block">
              <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                Quota Command (optional)
              </span>
              <input
                type="text"
                value={quotaCommand}
                onChange={(e) => setQuotaCommand(e.target.value)}
                placeholder="Defaults to Auth Check Command"
                className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 font-mono text-base text-[var(--text-primary)] sm:text-xs"
              />
            </label>
            <label className="block">
              <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                Quota Regex (optional)
              </span>
              <input
                type="text"
                value={quotaRegex}
                onChange={(e) => setQuotaRegex(e.target.value)}
                placeholder="(?<used>\d+) of (?<limit>\d+)"
                className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 font-mono text-base text-[var(--text-primary)] sm:text-xs"
              />
            </label>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <label className="block">
              <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                Quota Label
              </span>
              <input
                type="text"
                value={quotaLabel}
                onChange={(e) => setQuotaLabel(e.target.value)}
                placeholder="e.g. Daily tokens"
                className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-base text-[var(--text-primary)] sm:text-xs"
              />
            </label>
            <label className="block">
              <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                Quota Unit
              </span>
              <select
                value={quotaUnit}
                onChange={(e) => setQuotaUnit(e.target.value as ProviderQuotaUnit | '')}
                className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-base text-[var(--text-primary)] sm:text-xs"
              >
                <option value="">Auto-detect</option>
                <option value="tokens">tokens</option>
                <option value="requests">requests</option>
                <option value="credits">credits</option>
                <option value="usd">usd</option>
                <option value="percent">percent</option>
              </select>
            </label>
            <label className="block">
              <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                State Dotdirs
              </span>
              <input
                type="text"
                value={stateDirsText}
                onChange={(e) => setStateDirsText(e.target.value)}
                placeholder=".aip"
                className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 font-mono text-base text-[var(--text-primary)] sm:text-xs"
              />
            </label>
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-xl border border-[var(--border-strong)] px-3.5 py-2 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving}
              className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
            >
              {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              {isEdit ? 'Save Companion' : 'Add Companion'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
