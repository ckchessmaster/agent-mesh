import {
  ANALYTICS_PHASE_BUCKET_LABELS,
  ANALYTICS_PHASE_BUCKET_ORDER,
  DASHBOARD_STALLED_THRESHOLD_MS,
  mapSessionPhaseToAnalyticsBucket,
  type AnalyticsPhaseBucket,
  type AnalyticsRange,
  type AttentionQueueItem,
  type CostTier,
  type CostTierPhaseBucket,
  type DashboardActiveSession,
  type DashboardActiveShip,
  type DashboardActiveShipReview,
  type DashboardAnalyticsResponse,
  type DashboardCompletedSession,
  type DashboardOverviewResponse,
  type DashboardRecentShip,
  type DashboardReadyToShipSession,
  type DashboardSecurityProjectSummary,
  type DashboardShippingBreakdown,
  type FallbackCauseBreakdown,
  type ModelCapabilityRow,
  type ModelLatencyRow,
  type PhaseDurationRow,
  type ProviderReliabilityRow,
  type ShipPipelineJob,
  type ShipRunStatus,
  type UsageFailureReason,
} from '@agentmesh/shared';
import type { ProjectStore } from '../projects/project-store.js';
import type { ProviderAccountDto, ProviderAccountStore } from '../routing/provider-store.js';
import { getEffectiveHealthState } from '../routing/quota-health.js';
import type { UsageLedgerEntryDto, UsageLedgerStore } from '../routing/usage-store.js';
import type { RunnerConnectionInfo } from '../runner/runner-hub.js';
import type { SecurityAuditStore } from '../security/security-audit-store.js';
import type { SessionDto, SessionPhaseEventDto, SessionStore } from '../sessions/session-store.js';
import type { ShipRunDto, ShipRunStore } from '../ship/ship-store.js';
import { isActiveShipRunStatus } from '../ship/ship-store.js';

export interface DashboardServiceDeps {
  sessionStore: SessionStore;
  projectStore: ProjectStore;
  providerStore: ProviderAccountStore;
  usageStore: UsageLedgerStore;
  shipStore: ShipRunStore;
  securityStore: SecurityAuditStore;
  listRunners: () => RunnerConnectionInfo[];
  now?: () => Date;
  stalledThresholdMs?: number;
}

/** Optional overrides for {@link DashboardService.getOverview} list sizes. */
export interface DashboardOverviewOptions {
  /** Max `security_finding` rows in the attention queue (default 25). */
  maxAttentionFindings?: number;
  /** Max recent merged ships returned (default 10). */
  maxRecentShips?: number;
}

/** Runner-attribution quality metadata for an analytics window (read-only). */
export interface RunnerAttributionCoverage {
  totalTurns: number;
  attributedTurns: number;
  nullRunnerTurns: number;
  /** 0..100 rounded to 1 decimal place, or null when totalTurns === 0. */
  coveragePct: number | null;
}

/** Analytics payload plus runner-attribution coverage, computed in one pass. */
export interface DashboardAnalyticsSnapshot {
  analytics: DashboardAnalyticsResponse;
  runnerAttributionCoverage: RunnerAttributionCoverage;
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const MAX_ATTENTION_SECURITY_FINDINGS = 25;
const MAX_READY_TO_SHIP_SESSIONS = 10;
const MAX_COMPLETED_SESSIONS = 10;

function rangeToDays(range: AnalyticsRange): number {
  if (range === '14d') return 14;
  if (range === '30d') return 30;
  if (range === '90d') return 90;
  return 7;
}

function emptyFallbackBreakdown(): FallbackCauseBreakdown {
  return {
    timeout: 0,
    rate_limit: 0,
    crash: 0,
    runner_disconnect: 0,
    auth_failure: 0,
    context_overflow: 0,
    other: 0,
  };
}

function computePercentile(values: number[], percentile: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((percentile / 100) * sorted.length) - 1),
  );
  return Math.round(sorted[idx]!);
}

function classifyEffectiveFailureReason(entry: UsageLedgerEntryDto): UsageFailureReason | null {
  if (entry.outcome === 'success' || entry.outcome === 'cancelled') {
    return null;
  }
  if (entry.failureReason) {
    return entry.failureReason;
  }
  if (entry.outcome === '429_quota') return 'rate_limit';
  if (entry.outcome === '503_failover' || entry.outcome === 'error') return 'crash';
  return 'other';
}

function isFailoverEntry(entry: UsageLedgerEntryDto): boolean {
  if (entry.outcome === 'success' || entry.outcome === 'cancelled') {
    return false;
  }
  return (
    entry.isFailover ||
    entry.outcome === '429_quota' ||
    entry.outcome === '503_failover'
  );
}

/** A ship run counts toward CI pass metrics once CI produced a verdict (or it merged). */
function isCiEvaluated(r: ShipRunDto): boolean {
  return r.mergedAt !== null || r.ciStatus === 'passing' || r.ciStatus === 'failing';
}

/** CI passed cleanly on the first attempt (no automated CI fix loops). */
function isFirstPassCi(r: ShipRunDto): boolean {
  return r.ciFixAttempts === 0 && (r.mergedAt !== null || r.ciStatus === 'passing');
}

/** Review pass metrics only count runs that actually received a PR review. */
function isReviewEvaluated(r: ShipRunDto): boolean {
  return (
    !r.pipelineDetails?.skipPrReview &&
    (r.pipelineDetails?.reviewVerdict != null || r.reviewFixAttempts > 0)
  );
}

/** Review cleared without any automated review fix loop. */
function isFirstPassReview(r: ShipRunDto): boolean {
  return r.reviewFixAttempts === 0 && r.pipelineDetails?.reviewVerdict !== 'request_changes';
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

interface ShipQualitySubset {
  mergedPrs: number;
  ciEvaluated: number;
  firstPassCiPassed: number;
  firstPassCiRate: number | null;
  avgCiFixAttempts: number | null;
  avgCiPasses: number | null;
  reviewEvaluated: number;
  firstPassReviewPassed: number;
  firstPassReviewRate: number | null;
  avgReviewFixAttempts: number | null;
  avgReviewPasses: number | null;
}

/**
 * Shared ship-quality aggregation so the global `shipQuality` KPIs and the
 * per-model `shipQuality` rows can never drift apart. Averages divide ONLY by
 * evaluated runs — skipped / unreviewed / still-pending runs are excluded — and
 * "passes" counts `1 + fixAttempts` so `1.0` means a clean first try while
 * `1.4` means 40% of evaluated PRs needed a fix. Failed / stalled runs count
 * at the fix attempts they reached.
 *
 * Known caveat: `retryShipRun` resets `ciFixAttempts` / `reviewFixAttempts` to
 * `0` on manual retry (see ship-runner.ts), so retried runs look first-pass.
 */
function computeShipQualitySubset(runs: ShipRunDto[]): ShipQualitySubset {
  const ciEval = runs.filter(isCiEvaluated);
  const ciFirst = ciEval.filter(isFirstPassCi);
  const revEval = runs.filter(isReviewEvaluated);
  const revFirst = revEval.filter(isFirstPassReview);
  const sumCiFixes = ciEval.reduce((acc, r) => acc + r.ciFixAttempts, 0);
  const sumRevFixes = revEval.reduce((acc, r) => acc + r.reviewFixAttempts, 0);
  return {
    mergedPrs: runs.filter((r) => r.mergedAt !== null).length,
    ciEvaluated: ciEval.length,
    firstPassCiPassed: ciFirst.length,
    firstPassCiRate: ciEval.length > 0 ? round1((ciFirst.length / ciEval.length) * 100) : null,
    avgCiFixAttempts: ciEval.length > 0 ? round2(sumCiFixes / ciEval.length) : null,
    avgCiPasses: ciEval.length > 0 ? round2((ciEval.length + sumCiFixes) / ciEval.length) : null,
    reviewEvaluated: revEval.length,
    firstPassReviewPassed: revFirst.length,
    firstPassReviewRate: revEval.length > 0
      ? round1((revFirst.length / revEval.length) * 100)
      : null,
    avgReviewFixAttempts: revEval.length > 0 ? round2(sumRevFixes / revEval.length) : null,
    avgReviewPasses:
      revEval.length > 0 ? round2((revEval.length + sumRevFixes) / revEval.length) : null,
  };
}

interface ShipRunAttribution {
  providerId: string;
  modelId: string;
  /** True when more than one model ran `implement` turns for this PR. */
  isMixed: boolean;
}

/**
 * Attributes a ship run to the model that primarily implemented it. Primary =
 * the `implement` model with the most total tokens in the run's turn window;
 * ties break by turn count, then latest turn timestamp, then lexicographic
 * model key. When no `implement` entries exist, falls back to the latest
 * non-cancelled, non-`pr_review` turn before the ship run was created, and
 * returns null when nothing is attributable (the run then stays in global
 * totals but is skipped from per-model rows).
 *
 * For sessions with multiple PRs, turns in `(prevRunCreatedAtMs,
 * runCreatedAtMs]` are preferred since they belong to this PR; when that slice
 * holds no `implement` activity we fall back to all turns `<=
 * runCreatedAtMs`.
 */
function attributeShipRunModel(
  entries: UsageLedgerEntryDto[],
  runCreatedAtMs: number,
  prevRunCreatedAtMs: number | null,
): ShipRunAttribution | null {
  const eligible = entries.filter((e) => {
    if (e.outcome === 'cancelled') return false;
    const ts = Date.parse(e.createdAt);
    return Number.isFinite(ts) && ts <= runCreatedAtMs;
  });
  if (eligible.length === 0) return null;

  let candidates = eligible;
  if (prevRunCreatedAtMs !== null && Number.isFinite(prevRunCreatedAtMs)) {
    const slice = eligible.filter((e) => {
      const ts = Date.parse(e.createdAt);
      return ts > prevRunCreatedAtMs && ts <= runCreatedAtMs;
    });
    if (slice.some((e) => e.phase === 'implement')) {
      candidates = slice;
    }
  }

  const groups = new Map<string, { tokens: number; turns: number; latestTs: number }>();
  for (const e of candidates) {
    if (e.phase !== 'implement') continue;
    const key = `${e.providerId}::${e.modelId}`;
    const ts = Date.parse(e.createdAt);
    const tokens = e.inputTokens + e.outputTokens;
    const existing = groups.get(key);
    if (existing) {
      existing.tokens += tokens;
      existing.turns += 1;
      if (ts > existing.latestTs) existing.latestTs = ts;
    } else {
      groups.set(key, { tokens, turns: 1, latestTs: ts });
    }
  }

  if (groups.size > 0) {
    let winnerKey = '';
    let winner: { tokens: number; turns: number; latestTs: number } | null = null;
    for (const [key, g] of groups) {
      if (
        !winner ||
        g.tokens > winner.tokens ||
        (g.tokens === winner.tokens && g.turns > winner.turns) ||
        (g.tokens === winner.tokens &&
          g.turns === winner.turns &&
          g.latestTs > winner.latestTs) ||
        (g.tokens === winner.tokens &&
          g.turns === winner.turns &&
          g.latestTs === winner.latestTs &&
          key < winnerKey)
      ) {
        winnerKey = key;
        winner = g;
      }
    }
    if (!winner) return null;
    const sep = winnerKey.indexOf('::');
    return {
      providerId: winnerKey.slice(0, sep),
      modelId: winnerKey.slice(sep + 2),
      isMixed: groups.size > 1,
    };
  }

  // Fallback: latest non-cancelled, non-review turn before the run was created.
  const fallback = candidates
    .filter((e) => e.phase !== 'pr_review')
    .sort((a, b) => {
      const diff = Date.parse(b.createdAt) - Date.parse(a.createdAt);
      return diff !== 0 ? diff : a.id.localeCompare(b.id);
    })[0];
  if (!fallback) return null;
  return { providerId: fallback.providerId, modelId: fallback.modelId, isMixed: false };
}

function formatPhaseLabel(phase: string, status: string): string {
  if (status === 'waiting_user') return 'Waiting on User';
  switch (phase) {
    case 'grill_me':
      return 'Grill / Plan';
    case 'chat':
      return 'Chat';
    case 'triage':
      return 'Triage';
    case 'implement':
      return 'Implement';
    case 'pr_review':
      return 'PR Review';
    case 'ci_fix':
      return 'CI Fix';
    case 'ship':
      return 'Shipping / CI';
    case 'qa':
      return 'QA';
    default:
      return phase;
  }
}

/**
 * First job that is still in progress (falling back to the first non-completed
 * job) plus the step inside it that is in progress. Mirrors the chat TopBar
 * helper so the Dashboard and the chat pill agree on "what is running right
 * now".
 */
function findActiveJobAndStep(jobs: ShipPipelineJob[]): {
  job: ShipPipelineJob | null;
  stepName: string | null;
} {
  const activeJob =
    jobs.find((j) => j.status === 'in_progress') ??
    jobs.find((j) => j.status !== 'completed') ??
    null;
  if (!activeJob) return { job: null, stepName: null };
  const activeStep = activeJob.steps.find((st) => st.status === 'in_progress');
  return { job: activeJob, stepName: activeStep?.name ?? null };
}

function emptyShippingBreakdown(): DashboardShippingBreakdown {
  return { pushing: 0, ci: 0, reviewing: 0, fixing: 0, merging: 0, releasing: 0 };
}

/**
 * Buckets an active ship run into the coarse stages surfaced on the Shipping
 * KPI card. Terminal statuses (completed / failed / cancelled) contribute
 * nothing — only genuinely in-flight runs are counted.
 */
function incrementShippingBreakdown(
  breakdown: DashboardShippingBreakdown,
  status: ShipRunStatus,
): void {
  switch (status) {
    case 'pending':
    case 'pushing':
    case 'pr_open':
      breakdown.pushing += 1;
      break;
    case 'ci_running':
      breakdown.ci += 1;
      break;
    case 'pr_reviewing':
      breakdown.reviewing += 1;
      break;
    case 'ci_fixing':
    case 'pr_review_fixing':
      breakdown.fixing += 1;
      break;
    case 'merging':
      breakdown.merging += 1;
      break;
    case 'releasing':
      breakdown.releasing += 1;
      break;
    case 'completed':
    case 'failed':
    case 'cancelled':
      break;
  }
}

/**
 * Projects a ship run onto the compact `DashboardActiveShip` shape the
 * Dashboard Overview cards render. Only summary fields are carried over — never
 * the full `pipelineDetails` step arrays — so the polled overview payload stays
 * small. Job/step detail is populated only for the stages that display it
 * (`ci_running` from PR checks, `releasing` from release workflow runs).
 */
function buildDashboardActiveShip(
  run: ShipRunDto,
  allSessionById: Map<string, SessionDto>,
  providerMap: Map<string, ProviderAccountDto>,
): DashboardActiveShip {
  const prChecks = run.pipelineDetails?.prChecks ?? [];
  const releaseJobs = (run.pipelineDetails?.releaseWorkflowRuns ?? []).flatMap(
    (r) => r.jobs ?? [],
  );
  // `activeJobName` / `activeStepName` describe whichever pipeline the current
  // stage renders: PR checks while CI runs, release workflow jobs while releasing.
  const jobsForProgress =
    run.status === 'releasing' ? releaseJobs : run.status === 'ci_running' ? prChecks : [];
  const { job, stepName } = findActiveJobAndStep(jobsForProgress);

  let review: DashboardActiveShipReview | null = null;
  if (run.status === 'pr_reviewing') {
    const reviewSessionId = run.reviewSessionId ?? run.pipelineDetails?.reviewSessionId ?? null;
    const reviewSession = reviewSessionId ? allSessionById.get(reviewSessionId) : undefined;
    if (reviewSession) {
      const provider = reviewSession.activeProviderId
        ? (providerMap.get(reviewSession.activeProviderId) ?? null)
        : null;
      review = {
        sessionId: reviewSession.id,
        status: reviewSession.status,
        providerName: provider?.name ?? null,
        lastActivityAt: reviewSession.lastActivityAt || reviewSession.updatedAt,
      };
    }
  }

  return {
    id: run.id,
    status: run.status,
    branchName: run.branchName,
    prNumber: run.prNumber,
    prUrl: run.prUrl,
    ciStatus: run.ciStatus,
    ciFixAttempts: run.ciFixAttempts,
    reviewFixAttempts: run.reviewFixAttempts,
    ciChecksTotal: prChecks.length,
    ciChecksCompleted: prChecks.filter((j) => j.status === 'completed').length,
    releaseJobsTotal: releaseJobs.length,
    releaseJobsCompleted: releaseJobs.filter((j) => j.status === 'completed').length,
    activeJobName: job?.name ?? null,
    activeStepName: stepName,
    releaseTag: run.releaseTag,
    releaseWorkflowStatus: run.pipelineDetails?.releaseWorkflowStatus ?? 'none',
    releaseQueuedBehindTag: run.pipelineDetails?.releaseQueuedBehindTag ?? null,
    releaseCoalescedIntoRunId: run.pipelineDetails?.releaseCoalescedIntoRunId ?? null,
    lastError: run.lastError,
    review,
  };
}

export class DashboardService {
  private readonly getNow: () => Date;
  private readonly stalledThresholdMs: number;

  constructor(private readonly deps: DashboardServiceDeps) {
    this.getNow = deps.now ?? (() => new Date());
    this.stalledThresholdMs = deps.stalledThresholdMs ?? DASHBOARD_STALLED_THRESHOLD_MS;
  }

  async getOverview(
    nowOverride?: Date,
    options?: DashboardOverviewOptions,
  ): Promise<DashboardOverviewResponse> {
    const now = nowOverride ?? this.getNow();
    const nowMs = now.getTime();
    const sevenDaysAgo = new Date(nowMs - 7 * MS_PER_DAY);
    const maxAttentionFindings =
      options?.maxAttentionFindings ?? MAX_ATTENTION_SECURITY_FINDINGS;
    const maxRecentShips = options?.maxRecentShips ?? 10;

    const [projects, allSessions, providers, recentUsage] = await Promise.all([
      this.deps.projectStore.list(),
      this.deps.sessionStore.list({ includeArchived: false, includeChildSessions: true }),
      this.deps.providerStore.list(),
      this.deps.usageStore.list({ since: sevenDaysAgo, until: now }),
    ]);

    const activeProjects = projects.filter((p) => !p.archivedAt);
    const projectMap = new Map(projects.map((p) => [p.id, p]));
    const providerMap = new Map<string, ProviderAccountDto>(providers.map((p) => [p.id, p]));
    // Operational views (KPIs, Attention Queue, Active Sessions, ship runs) stay scoped to
    // standard top-level sessions; the 7d pulse strip additionally counts `pr_review` child
    // sessions so PR review turns are not silently dropped. Benchmark sessions remain excluded
    // because `includeBenchmarkSessions` is omitted above.
    const standardSessions = allSessions.filter((s) => s.sessionKind === 'standard');
    const standardSessionIds = standardSessions.map((s) => s.id);
    const pulseSessionSet = new Set(allSessions.map((s) => s.id));
    const sessionById = new Map<string, SessionDto>(standardSessions.map((s) => [s.id, s]));
    // Index over ALL sessions (including `pr_review` child sessions) so an actively
    // reviewing ship run can resolve its attached reviewer session without another query.
    const allSessionById = new Map<string, SessionDto>(allSessions.map((s) => [s.id, s]));

    const allShipRuns = await this.deps.shipStore.listBySessionIds(standardSessionIds);
    const latestShipBySession = new Map<string, ShipRunDto>();
    // Sessions with any merged / active / completed / failed ship run are excluded
    // from "Ready to Ship" — checked across ALL ship runs, not just the latest, so a
    // prior merged/completed PR cannot slip through behind a later cancelled run.
    const disqualifiedShipSessionIds = new Set<string>();
    for (const run of allShipRuns) {
      const prev = latestShipBySession.get(run.sessionId);
      if (!prev || run.updatedAt.localeCompare(prev.updatedAt) > 0) {
        latestShipBySession.set(run.sessionId, run);
      }
      if (
        run.mergedAt !== null ||
        isActiveShipRunStatus(run.status) ||
        run.status === 'completed' ||
        run.status === 'failed'
      ) {
        disqualifiedShipSessionIds.add(run.sessionId);
      }
    }

    // Candidates: idle autopilot coding sessions with a linked repo that have not
    // been shipped/actively shipping yet. Latest-turn outcome is resolved below so
    // never-run and cancelled/error-ended sessions are excluded. Scoped to standard
    // top-level sessions: `pr_review` child sessions are reviewers, not shippable
    // work, and their ship runs (if any) are keyed to the parent session.
    const readyToShipCandidates = standardSessions.filter(
      (session) =>
        session.status === 'idle' &&
        session.phase === 'implement' &&
        session.repoId !== null &&
        !disqualifiedShipSessionIds.has(session.id),
    );
    const latestUsageBySession =
      readyToShipCandidates.length > 0
        ? await this.deps.usageStore.listLatestBySessionIds(
            readyToShipCandidates.map((s) => s.id),
          )
        : new Map<string, UsageLedgerEntryDto>();

    const allReadyToShip: DashboardReadyToShipSession[] = [];
    for (const session of readyToShipCandidates) {
      const latestUsage = latestUsageBySession.get(session.id);
      if (latestUsage?.outcome !== 'success') continue;

      const projectName = session.projectId
        ? (projectMap.get(session.projectId)?.name ?? null)
        : null;
      const provider = session.activeProviderId
        ? providerMap.get(session.activeProviderId) ?? null
        : null;
      allReadyToShip.push({
        id: session.id,
        title: session.title,
        projectId: session.projectId,
        projectName,
        repoId: session.repoId!,
        branchName: session.branchName,
        phase: session.phase,
        shipPolicyMode: session.shipPolicy?.mode ?? null,
        providerId: provider?.id ?? null,
        providerName: provider?.name ?? null,
        costTier: provider?.costTier ?? null,
        harnessType: provider?.harnessType ?? null,
        lastActivityAt: session.lastActivityAt || session.updatedAt,
      });
    }
    allReadyToShip.sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt));
    const readyToShipTotal = allReadyToShip.length;
    const readyToShip = allReadyToShip.slice(0, MAX_READY_TO_SHIP_SESSIONS);

    // Completed (unarchived) standard top-level sessions only — `pr_review` child
    // sessions are excluded via `standardSessions`.
    const allCompletedSessions: DashboardCompletedSession[] = standardSessions
      .filter((session) => session.status === 'completed' && !session.archivedAt)
      .map((session) => {
        const latestShip = latestShipBySession.get(session.id);
        const projectName = session.projectId
          ? (projectMap.get(session.projectId)?.name ?? null)
          : null;
        return {
          id: session.id,
          title: session.title,
          projectId: session.projectId,
          projectName,
          repoId: session.repoId ?? null,
          repoName: null,
          branchName: session.branchName ?? null,
          prNumber: latestShip?.prNumber ?? null,
          prUrl: latestShip?.prUrl ?? null,
          releaseTag: latestShip?.releaseTag ?? null,
          releaseUrl: latestShip?.releaseUrl ?? null,
          updatedAt: session.updatedAt,
        };
      })
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const completedSessionsTotal = allCompletedSessions.length;
    const completedSessions = allCompletedSessions.slice(0, MAX_COMPLETED_SESSIONS);

    // Security summary & open critical/high findings only (in_progress excluded from queue)
    const securityByProject: DashboardSecurityProjectSummary[] = [];
    const attentionFindings: AttentionQueueItem[] = [];
    let criticalFindings = 0;
    let highFindings = 0;
    let openFindingsTotal = 0;

    await Promise.all(
      activeProjects.map(async (project) => {
        const [openSummary, latestScan, openFindings] = await Promise.all([
          this.deps.securityStore.countOpenSummary(project.id),
          this.deps.securityStore.getLatestScanByProject(project.id),
          this.deps.securityStore.listFindingsByProject(project.id, {
            status: 'open',
            severities: ['critical', 'high'],
          }),
        ]);

        criticalFindings += openSummary.critical;
        highFindings += openSummary.high;
        openFindingsTotal +=
          openSummary.critical +
          openSummary.high +
          openSummary.medium +
          openSummary.low +
          openSummary.unknown;

        securityByProject.push({
          projectId: project.id,
          projectName: project.name,
          projectColor: project.color,
          securityScanEnabled: project.securityScanEnabled,
          openSummary,
          lastScanStatus: latestScan?.status ?? null,
          lastScanAt: latestScan?.completedAt ?? latestScan?.createdAt ?? null,
          scanInProgress: Boolean(
            latestScan && (latestScan.status === 'queued' || latestScan.status === 'running'),
          ),
        });

        for (const f of openFindings) {
          if (f.severity !== 'critical' && f.severity !== 'high') continue;
          attentionFindings.push({
            kind: 'security_finding',
            id: `finding:${f.id}`,
            findingId: f.id,
            projectId: project.id,
            projectName: project.name,
            repoId: f.repoId ?? null,
            severity: f.severity,
            category: f.category,
            title: f.title,
            filePath: f.filePath ?? null,
            packageName: f.packageName ?? null,
            lastSeenAt: f.lastSeenAt,
          });
        }
      }),
    );

    // Sort security projects by critical+high descending, then name
    securityByProject.sort((a, b) => {
      const scoreA = a.openSummary.critical * 100 + a.openSummary.high * 10 + a.openSummary.medium;
      const scoreB = b.openSummary.critical * 100 + b.openSummary.high * 10 + b.openSummary.medium;
      if (scoreB !== scoreA) return scoreB - scoreA;
      return a.projectName.localeCompare(b.projectName);
    });

    // Classify sessions for KPIs, Attention Queue, and Active Sessions
    const waitingItems: AttentionQueueItem[] = [];
    const failedAndStalledItems: AttentionQueueItem[] = [];
    const activeSessions: DashboardActiveSession[] = [];

    let needsInput = 0;
    let running = 0;
    let shipping = 0;
    // `kpis.shipping` keeps its existing meaning (sessions whose status is
    // `shipping`) so current semantics and tests are untouched. This breakdown
    // additionally counts every in-flight ship run, including CI / review fix
    // turns that run under `status: 'running'` on the parent session.
    const shippingBreakdown = emptyShippingBreakdown();

    for (const session of standardSessions) {
      const projectName = session.projectId ? (projectMap.get(session.projectId)?.name ?? null) : null;
      const lastActivityMs = Date.parse(session.lastActivityAt || session.updatedAt);
      const elapsedMs = Number.isFinite(lastActivityMs)
        ? Math.max(0, nowMs - lastActivityMs)
        : 0;
      const isActiveStatus =
        session.status === 'running' ||
        session.status === 'queued' ||
        session.status === 'shipping';
      const isStalled = isActiveStatus && elapsedMs >= this.stalledThresholdMs;

      if (session.status === 'waiting_user') {
        needsInput += 1;
        waitingItems.push({
          kind: 'waiting_user',
          id: `waiting:${session.id}`,
          sessionId: session.id,
          projectId: session.projectId,
          projectName,
          title: session.title,
          phase: session.phase,
          waitingSince: session.phaseEnteredAt || session.updatedAt,
          durationMs: Math.max(
            0,
            nowMs - Date.parse(session.phaseEnteredAt || session.updatedAt),
          ),
        });
      } else if (session.status === 'running' || session.status === 'queued') {
        running += 1;
      } else if (session.status === 'shipping') {
        shipping += 1;
      }

      if (session.status === 'error') {
        failedAndStalledItems.push({
          kind: 'failed_session',
          id: `failed:${session.id}`,
          sessionId: session.id,
          projectId: session.projectId,
          projectName,
          title: session.title,
          phase: session.phase,
          status: session.status,
          lastActivityAt: session.lastActivityAt || session.updatedAt,
          errorSummary:
            session.consecutiveFailures > 0
              ? `${session.consecutiveFailures} consecutive failure${session.consecutiveFailures === 1 ? '' : 's'}`
              : 'Session entered error state',
        });
      } else if (isStalled) {
        failedAndStalledItems.push({
          kind: 'stalled_session',
          id: `stalled:${session.id}`,
          sessionId: session.id,
          projectId: session.projectId,
          projectName,
          title: session.title,
          phase: session.phase,
          status: session.status,
          lastActivityAt: session.lastActivityAt || session.updatedAt,
          stalledMs: elapsedMs,
          errorSummary: `No runner activity for ${Math.round(elapsedMs / 60_000)}m`,
        });
      }

      const latestShip = latestShipBySession.get(session.id);
      const shipRunActive = latestShip ? isActiveShipRunStatus(latestShip.status) : false;
      if (shipRunActive && latestShip) {
        // Counted whether the parent session is `shipping` or `running` (the latter
        // covers active `ci_fixing` / `pr_review_fixing` turns).
        incrementShippingBreakdown(shippingBreakdown, latestShip.status);
      }
      if (latestShip && latestShip.status === 'failed' && session.status !== 'shipping') {
        failedAndStalledItems.push({
          kind: 'failed_ship',
          id: `ship:${latestShip.id}`,
          sessionId: session.id,
          shipRunId: latestShip.id,
          projectId: session.projectId,
          projectName,
          title: session.title,
          prNumber: latestShip.prNumber,
          branchName: latestShip.branchName,
          lastError: latestShip.lastError,
          updatedAt: latestShip.updatedAt,
        });
      }

      if (isActiveStatus || session.status === 'waiting_user') {
        const provider = session.activeProviderId
          ? providerMap.get(session.activeProviderId) ?? null
          : null;
        // Show live ship progress while a run is in flight, plus a failed run that
        // still owns a `shipping` session (its recovery state matters on the card).
        const showShip =
          latestShip &&
          (shipRunActive || (latestShip.status === 'failed' && session.status === 'shipping'));
        activeSessions.push({
          id: session.id,
          title: session.title,
          projectId: session.projectId,
          projectName,
          phase: session.phase,
          status: session.status,
          shipPolicyMode: session.shipPolicy?.mode ?? null,
          providerId: provider?.id ?? null,
          providerName: provider?.name ?? null,
          costTier: provider?.costTier ?? null,
          harnessType: provider?.harnessType ?? null,
          phaseEnteredAt: session.phaseEnteredAt || session.updatedAt,
          lastActivityAt: session.lastActivityAt || session.updatedAt,
          elapsedMs,
          isStalled,
          activeShip: showShip
            ? buildDashboardActiveShip(latestShip, allSessionById, providerMap)
            : null,
        });
      }
    }

    // Sort Action Queue: waiting_user (oldest first) -> failed/stalled -> critical/high open findings
    waitingItems.sort((a, b) =>
      a.kind === 'waiting_user' && b.kind === 'waiting_user'
        ? b.durationMs - a.durationMs
        : 0,
    );
    attentionFindings.sort((a, b) => {
      if (a.kind !== 'security_finding' || b.kind !== 'security_finding') return 0;
      const sevOrder = (s: string) => (s === 'critical' ? 0 : s === 'high' ? 1 : 2);
      const diff = sevOrder(a.severity) - sevOrder(b.severity);
      if (diff !== 0) return diff;
      return b.lastSeenAt.localeCompare(a.lastSeenAt);
    });

    const cappedFindings = attentionFindings.slice(0, maxAttentionFindings);
    const attentionQueueTotal =
      waitingItems.length + failedAndStalledItems.length + attentionFindings.length;
    const attentionQueue: AttentionQueueItem[] = [
      ...waitingItems,
      ...failedAndStalledItems,
      ...cappedFindings,
    ];
    const attentionQueueTruncated = attentionQueue.length < attentionQueueTotal;

    activeSessions.sort((a, b) => {
      const rank = (s: DashboardActiveSession) =>
        s.isStalled ? 0 : s.status === 'running' ? 1 : s.status === 'shipping' ? 2 : s.status === 'queued' ? 3 : 4;
      const rDiff = rank(a) - rank(b);
      if (rDiff !== 0) return rDiff;
      return b.lastActivityAt.localeCompare(a.lastActivityAt);
    });

    // 7d pulse strip (include standard + pr_review child sessions; exclude benchmark sessions)
    const filteredUsage7d = recentUsage.filter(
      (u) => !u.sessionId || pulseSessionSet.has(u.sessionId),
    );
    let success7d = 0;
    let total7d = 0;
    let fallback7d = 0;
    const durations7d: number[] = [];
    for (const u of filteredUsage7d) {
      if (u.outcome === 'cancelled') continue;
      total7d += 1;
      if (u.outcome === 'success') {
        success7d += 1;
        if (u.durationMs > 0) durations7d.push(u.durationMs);
      }
      if (isFailoverEntry(u)) fallback7d += 1;
    }

    // Runners & providers summary
    const rawRunners = this.deps.listRunners();
    const runnerSummaries = rawRunners.map((r) => ({
      runnerId: r.runnerId,
      name: r.hostname || r.runnerId,
      status: (r.activeTurnIds.length > 0 ? 'online' : 'standby') as 'online' | 'standby' | 'offline',
      activeTurns: r.activeTurnIds.length,
      maxConcurrentTurns: Math.max(1, r.maxConcurrentTurns ?? 1),
      labels: r.labels ?? [],
    }));
    const providerSummaries = providers.map((p) => {
      const healthState = getEffectiveHealthState(p, now);
      return {
        id: p.id,
        name: p.name,
        harnessType: p.harnessType,
        costTier: p.costTier,
        healthState,
        enabled: p.enabled,
        cooldownUntil: p.cooldownUntil,
      };
    });
    const healthyProviderCount = providerSummaries.filter(
      (p) => p.enabled && p.healthState === 'healthy',
    ).length;
    const degradedProviderCount = providerSummaries.filter(
      (p) => p.enabled && p.healthState !== 'healthy' && p.healthState !== 'disabled',
    ).length;

    // Recent merged ships across projects
    const recentShips: DashboardRecentShip[] = allShipRuns
      .filter((r) => r.mergedAt !== null)
      .sort((a, b) => (b.mergedAt ?? '').localeCompare(a.mergedAt ?? ''))
      .slice(0, maxRecentShips)
      .map((r) => {
        const session = sessionById.get(r.sessionId);
        const project = session?.projectId ? projectMap.get(session.projectId) : null;
        return {
          id: r.id,
          sessionId: r.sessionId,
          sessionTitle: session?.title ?? 'Unknown session',
          projectId: session?.projectId ?? null,
          projectName: project?.name ?? null,
          prNumber: r.prNumber,
          prUrl: r.prUrl,
          branchName: r.branchName,
          mergedAt: r.mergedAt!,
          releaseTag: r.releaseTag,
          releaseUrl: r.releaseUrl,
        };
      });

    return {
      kpis: {
        needsInput,
        running,
        shipping,
        shippingBreakdown,
        openFindings: criticalFindings + highFindings,
        openFindingsTotal,
        criticalFindings,
        highFindings,
      },
      pulse7d: {
        totalTurns: total7d,
        successRate: total7d > 0 ? Math.round((success7d / total7d) * 1000) / 10 : null,
        fallbackCount: fallback7d,
        medianTurnMs: computePercentile(durations7d, 50),
      },
      attentionQueue,
      attentionQueueTotal,
      attentionQueueTruncated,
      activeSessions,
      readyToShip,
      readyToShipTotal,
      completedSessions,
      completedSessionsTotal,
      runnersAndProviders: {
        runners: runnerSummaries,
        providers: providerSummaries,
        onlineRunnerCount: runnerSummaries.filter((r) => r.status === 'online').length,
        standbyRunnerCount: runnerSummaries.filter((r) => r.status === 'standby').length,
        healthyProviderCount,
        degradedProviderCount,
      },
      securityByProject,
      recentShips,
      generatedAt: now.toISOString(),
    };
  }

  async getAnalytics(
    params: { range: AnalyticsRange; projectId?: string },
    nowOverride?: Date,
  ): Promise<DashboardAnalyticsResponse> {
    return (await this.getAnalyticsSnapshot(params, nowOverride)).analytics;
  }

  /**
   * Like {@link getAnalytics}, but also returns runner-attribution coverage
   * computed over the exact same non-cancelled, in-window turn slice — so MCP
   * callers get data-quality metadata with zero duplicate queries.
   */
  async getAnalyticsSnapshot(
    params: { range: AnalyticsRange; projectId?: string },
    nowOverride?: Date,
  ): Promise<DashboardAnalyticsSnapshot> {
    const now = nowOverride ?? this.getNow();
    const nowMs = now.getTime();
    const days = rangeToDays(params.range);
    const since = new Date(nowMs - days * MS_PER_DAY);
    const priorSince = new Date(nowMs - 2 * days * MS_PER_DAY);

    // Include `pr_review` child sessions so their usage_ledger entries and phase events count
    // toward Analytics; benchmark sessions stay excluded (`includeBenchmarkSessions` omitted).
    const [allSessions, providers] = await Promise.all([
      this.deps.sessionStore.list({
        includeArchived: true,
        includeChildSessions: true,
        projectId: params.projectId,
      }),
      this.deps.providerStore.list(),
    ]);

    const providerMap = new Map(providers.map((p) => [p.id, p]));
    // Ship runs are keyed to standard parent sessions only.
    const standardSessionIds = allSessions
      .filter((s) => s.sessionKind === 'standard')
      .map((s) => s.id);
    const scopedSessionIds = params.projectId ? allSessions.map((s) => s.id) : undefined;
    const allUsage = await this.deps.usageStore.list({
      since: priorSince,
      until: now,
      ...(scopedSessionIds ? { sessionIds: scopedSessionIds } : {}),
    });

    const benchmarkFilterIds = new Set(allSessions.map((s) => s.id));
    const usableEntries = params.projectId
      ? allUsage
      : allUsage.filter((u) => !u.sessionId || benchmarkFilterIds.has(u.sessionId));

    const sinceMs = since.getTime();
    const currentEntries: UsageLedgerEntryDto[] = [];
    const priorEntries: UsageLedgerEntryDto[] = [];
    for (const u of usableEntries) {
      if (u.outcome === 'cancelled') continue;
      const ts = Date.parse(u.createdAt);
      if (ts >= sinceMs) currentEntries.push(u);
      else priorEntries.push(u);
    }

    const resolveTier = (providerId: string): CostTier =>
      providerMap.get(providerId)?.costTier ?? 'metered';

    // Prior period local offload share for delta pts
    const priorLocal = priorEntries.filter((u) => resolveTier(u.providerId) === 'local').length;
    const priorLocalPct =
      priorEntries.length > 0 ? (priorLocal / priorEntries.length) * 100 : null;

    // Buckets & accumulators
    const costBucketMap = new Map<AnalyticsPhaseBucket, CostTierPhaseBucket>();
    for (const bucket of ANALYTICS_PHASE_BUCKET_ORDER) {
      costBucketMap.set(bucket, {
        bucket,
        label: ANALYTICS_PHASE_BUCKET_LABELS[bucket],
        localTurns: 0,
        subscriptionTurns: 0,
        meteredTurns: 0,
        localTokens: 0,
        subscriptionTokens: 0,
        meteredTokens: 0,
        meteredCostUsd: 0,
      });
    }

    const fallbackCauses = emptyFallbackBreakdown();
    let totalFallbackCount = 0;
    let localTurnsTotal = 0;
    let meteredCostUsd = 0;
    let meteredTurns = 0;
    const allSuccessDurations: number[] = [];

    const reliabilityAcc = new Map<
      string,
      {
        providerId: string;
        name: string;
        harnessType: ProviderAccountDto['harnessType'] | null;
        costTier: CostTier;
        turns: number;
        successTurns: number;
        failovers: number;
        timeouts: number;
        rateLimits: number;
        crashes: number;
        runnerDisconnects: number;
      }
    >();

    const modelAcc = new Map<
      string,
      {
        providerId: string;
        modelId: string;
        label: string;
        costTier: CostTier;
        turns: number;
        successTurns: number;
        failoverOut: number;
        durations: number[];
        phases: Record<AnalyticsPhaseBucket, { turns: number; success: number }>;
        shipRuns: ShipRunDto[];
        mixedShipRuns: number;
      }
    >();

    for (const u of currentEntries) {
      const provider = providerMap.get(u.providerId);
      const tier = provider?.costTier ?? 'metered';
      const tokens = u.inputTokens + u.outputTokens;
      const isSuccess = u.outcome === 'success';
      const isFailover = isFailoverEntry(u);
      const reason = classifyEffectiveFailureReason(u);

      if (tier === 'local') localTurnsTotal += 1;
      if (tier === 'metered') {
        meteredTurns += 1;
        // Strictly sum cost_usd ONLY for metered providers so legacy fake CLI $ never leaks
        meteredCostUsd += u.costUsd;
      }
      if (isSuccess && u.durationMs > 0) {
        allSuccessDurations.push(u.durationMs);
      }

      if (isFailover) {
        totalFallbackCount += 1;
        if (reason) {
          fallbackCauses[reason] += 1;
        } else {
          fallbackCauses.other += 1;
        }
      }

      // Cost tier by phase
      const bucketKey = mapSessionPhaseToAnalyticsBucket(u.phase);
      if (bucketKey) {
        const bucket = costBucketMap.get(bucketKey)!;
        if (tier === 'local') {
          bucket.localTurns += 1;
          bucket.localTokens += tokens;
        } else if (tier === 'subscription') {
          bucket.subscriptionTurns += 1;
          bucket.subscriptionTokens += tokens;
        } else {
          bucket.meteredTurns += 1;
          bucket.meteredTokens += tokens;
          bucket.meteredCostUsd += u.costUsd;
        }
      }

      // Provider reliability
      let rel = reliabilityAcc.get(u.providerId);
      if (!rel) {
        rel = {
          providerId: u.providerId,
          name: provider?.name ?? u.providerId,
          harnessType: provider?.harnessType ?? null,
          costTier: tier,
          turns: 0,
          successTurns: 0,
          failovers: 0,
          timeouts: 0,
          rateLimits: 0,
          crashes: 0,
          runnerDisconnects: 0,
        };
        reliabilityAcc.set(u.providerId, rel);
      }
      rel.turns += 1;
      if (isSuccess) rel.successTurns += 1;
      if (isFailover) rel.failovers += 1;
      if (reason === 'timeout') rel.timeouts += 1;
      else if (reason === 'rate_limit') rel.rateLimits += 1;
      else if (reason === 'runner_disconnect') rel.runnerDisconnects += 1;
      else if (reason === 'crash' || reason === 'auth_failure' || reason === 'context_overflow' || reason === 'other') {
        rel.crashes += 1;
      }

      // Model latency + capability matrix
      const modelKey = `${u.providerId}::${u.modelId}`;
      let mod = modelAcc.get(modelKey);
      if (!mod) {
        mod = {
          providerId: u.providerId,
          modelId: u.modelId,
          label: provider ? `${provider.name} (${u.modelId})` : u.modelId,
          costTier: tier,
          turns: 0,
          successTurns: 0,
          failoverOut: 0,
          durations: [],
          phases: {
            grill_plan: { turns: 0, success: 0 },
            implement: { turns: 0, success: 0 },
            review: { turns: 0, success: 0 },
            ci_fix: { turns: 0, success: 0 },
          },
          shipRuns: [],
          mixedShipRuns: 0,
        };
        modelAcc.set(modelKey, mod);
      }
      mod.turns += 1;
      if (isSuccess) mod.successTurns += 1;
      if (isFailover) mod.failoverOut += 1;
      if (isSuccess && u.durationMs > 0) mod.durations.push(u.durationMs);
      if (bucketKey) {
        mod.phases[bucketKey].turns += 1;
        if (isSuccess) mod.phases[bucketKey].success += 1;
      }
    }

    const localOffloadPct =
      currentEntries.length > 0
        ? Math.round((localTurnsTotal / currentEntries.length) * 1000) / 10
        : null;
    const localOffloadDeltaPts =
      localOffloadPct !== null && priorLocalPct !== null
        ? Math.round((localOffloadPct - priorLocalPct) * 10) / 10
        : null;

    // Phase durations from session_phase_events (distinguishes active compute vs waiting_user vs ship wait).
    // Always scope to non-benchmark sessions (standard + pr_review child sessions) matching
    // `usableEntries`, and ignore parked/terminal statuses (`idle`, `error`, `archived`) so open
    // parked rows never inflate `active_compute` across the entire query window.
    const analyticsSessionIdsForPhase = scopedSessionIds ?? allSessions.map((s) => s.id);
    const phaseEvents: SessionPhaseEventDto[] = this.deps.sessionStore.listPhaseEvents
      ? await this.deps.sessionStore.listPhaseEvents(since, analyticsSessionIdsForPhase)
      : [];

    const phaseDurationAcc = new Map<string, PhaseDurationRow>();
    for (const ev of phaseEvents) {
      if (!benchmarkFilterIds.has(ev.sessionId)) continue;
      let kind: PhaseDurationRow['kind'];
      if (ev.status === 'waiting_user') {
        kind = 'waiting_user';
      } else if (ev.status === 'shipping') {
        kind = 'ship_wait';
      } else if (ev.status === 'running' || ev.status === 'queued') {
        kind = 'active_compute';
      } else {
        continue;
      }

      const startMs = Math.max(sinceMs, Date.parse(ev.enteredAt));
      const endMs = ev.exitedAt ? Math.min(nowMs, Date.parse(ev.exitedAt)) : nowMs;
      if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) continue;
      const durMs = endMs - startMs;

      const key = `${kind}:${ev.status === 'waiting_user' ? 'waiting_user' : ev.phase}`;
      const existing = phaseDurationAcc.get(key) ?? {
        phase: ev.status === 'waiting_user' ? 'waiting_user' : ev.phase,
        label: formatPhaseLabel(ev.phase, ev.status),
        kind,
        totalMs: 0,
        eventCount: 0,
        avgMs: 0,
      };
      existing.totalMs += durMs;
      existing.eventCount += 1;
      existing.avgMs = Math.round(existing.totalMs / existing.eventCount);
      phaseDurationAcc.set(key, existing);
    }

    // Ship quality & autonomy (ship runs are keyed to standard parent sessions)
    const allShipRuns = await this.deps.shipStore.listBySessionIds(standardSessionIds);
    const windowShips = allShipRuns.filter((r) => {
      const ts = Date.parse(r.createdAt);
      return Number.isFinite(ts) && ts >= sinceMs && ts <= nowMs;
    });

    const mergedShips = windowShips.filter((r) => r.mergedAt !== null);
    const failedShips = windowShips.filter((r) => r.status === 'failed');
    const cancelledShips = windowShips.filter((r) => r.status === 'cancelled');
    const stalledShips = windowShips.filter(
      (r) =>
        isActiveShipRunStatus(r.status) &&
        nowMs - Date.parse(r.updatedAt) >= this.stalledThresholdMs,
    );
    const globalShipQuality = computeShipQualitySubset(windowShips);
    const terminalCount = mergedShips.length + failedShips.length + stalledShips.length;
    const mergeRate =
      terminalCount > 0 ? Math.round((mergedShips.length / terminalCount) * 1000) / 10 : null;

    const statusCountMap = new Map<ShipRunStatus, number>();
    for (const r of windowShips) {
      statusCountMap.set(r.status, (statusCountMap.get(r.status) ?? 0) + 1);
    }

    // Per-model PR attribution. Ledger entries for the ship sessions are fetched
    // WITHOUT the analytics window truncation so PRs whose `implement` turns
    // predate `priorSince` are still attributed accurately (only sessions with
    // ship runs in the window are queried). Unattributed runs stay in the global
    // totals but are skipped from per-model rows.
    const attributionBySession = new Map<string, UsageLedgerEntryDto[]>();
    if (windowShips.length > 0) {
      const windowShipSessionIds = Array.from(new Set(windowShips.map((r) => r.sessionId)));
      const attributionEntries = await this.deps.usageStore.list({
        sessionIds: windowShipSessionIds,
        until: now,
      });
      for (const e of attributionEntries) {
        if (!e.sessionId) continue;
        const list = attributionBySession.get(e.sessionId);
        if (list) list.push(e);
        else attributionBySession.set(e.sessionId, [e]);
      }
    }

    // Ship runs per session sorted oldest-first so each run can find the prior
    // run boundary used for multi-PR sessions.
    const shipRunsBySession = new Map<string, ShipRunDto[]>();
    for (const run of allShipRuns) {
      const list = shipRunsBySession.get(run.sessionId);
      if (list) list.push(run);
      else shipRunsBySession.set(run.sessionId, [run]);
    }
    for (const list of shipRunsBySession.values()) {
      list.sort((a, b) => {
        const diff = Date.parse(a.createdAt) - Date.parse(b.createdAt);
        return diff !== 0 ? diff : a.id.localeCompare(b.id);
      });
    }

    for (const run of windowShips) {
      const runCreatedAtMs = Date.parse(run.createdAt);
      if (!Number.isFinite(runCreatedAtMs)) continue;
      const sessionRuns = shipRunsBySession.get(run.sessionId) ?? [];
      const runIndex = sessionRuns.findIndex((r) => r.id === run.id);
      const prevRun = runIndex > 0 ? sessionRuns[runIndex - 1] : undefined;
      const attribution = attributeShipRunModel(
        attributionBySession.get(run.sessionId) ?? [],
        runCreatedAtMs,
        prevRun ? Date.parse(prevRun.createdAt) : null,
      );
      if (!attribution) continue;

      const modelKey = `${attribution.providerId}::${attribution.modelId}`;
      let mod = modelAcc.get(modelKey);
      if (!mod) {
        // Ship-only model: its `implement` turn happened before the analytics
        // window, so it has zero turns in range but its PR quality is still
        // surfaced (Reliability / Median Turn / Fallback Out render as "—").
        const provider = providerMap.get(attribution.providerId);
        mod = {
          providerId: attribution.providerId,
          modelId: attribution.modelId,
          label: provider ? `${provider.name} (${attribution.modelId})` : attribution.modelId,
          costTier: provider?.costTier ?? 'metered',
          turns: 0,
          successTurns: 0,
          failoverOut: 0,
          durations: [],
          phases: {
            grill_plan: { turns: 0, success: 0 },
            implement: { turns: 0, success: 0 },
            review: { turns: 0, success: 0 },
            ci_fix: { turns: 0, success: 0 },
          },
          shipRuns: [],
          mixedShipRuns: 0,
        };
        modelAcc.set(modelKey, mod);
      }
      mod.shipRuns.push(run);
      if (attribution.isMixed) mod.mixedShipRuns += 1;
    }

    const byProvider: ProviderReliabilityRow[] = Array.from(reliabilityAcc.values())
      .map((r) => ({
        providerId: r.providerId,
        name: r.name,
        harnessType: r.harnessType,
        costTier: r.costTier,
        turns: r.turns,
        successTurns: r.successTurns,
        successRate: r.turns > 0 ? Math.round((r.successTurns / r.turns) * 1000) / 10 : null,
        failovers: r.failovers,
        timeouts: r.timeouts,
        rateLimits: r.rateLimits,
        crashes: r.crashes,
        runnerDisconnects: r.runnerDisconnects,
      }))
      .sort((a, b) => b.turns - a.turns);

    // Ship-only models (zero turns in range) are excluded from the latency
    // table — they only carry PR-quality signal, not turn-speed samples.
    const byModel: ModelLatencyRow[] = Array.from(modelAcc.values())
      .filter((m) => m.turns > 0)
      .map((m) => ({
        providerId: m.providerId,
        modelId: m.modelId,
        label: m.label,
        costTier: m.costTier,
        turns: m.turns,
        medianMs: computePercentile(m.durations, 50),
        p95Ms: computePercentile(m.durations, 95),
      }))
      .sort((a, b) => b.turns - a.turns);

    const modelMatrix: ModelCapabilityRow[] = Array.from(modelAcc.values())
      .map((m) => {
        const cell = (b: AnalyticsPhaseBucket) => ({
          turns: m.phases[b].turns,
          successRate:
            m.phases[b].turns > 0
              ? Math.round((m.phases[b].success / m.phases[b].turns) * 1000) / 10
              : null,
          successTurns: m.phases[b].success,
        });
        const shipSubset = computeShipQualitySubset(m.shipRuns);
        return {
          providerId: m.providerId,
          modelId: m.modelId,
          label: m.label,
          costTier: m.costTier,
          totalTurns: m.turns,
          successTurns: m.successTurns,
          successRate: m.turns > 0 ? round1((m.successTurns / m.turns) * 100) : null,
          // Legacy per-phase completion cells, kept for API compatibility. Known
          // caveat: `pr_review_fixing` turns are dispatched with phase 'ship'
          // (see ship-runner.ts), which maps to no analytics bucket, so they
          // never appear in these cells.
          phases: {
            grill_plan: cell('grill_plan'),
            implement: cell('implement'),
            review: cell('review'),
            ci_fix: cell('ci_fix'),
          },
          shipQuality: {
            attributedPrs: m.shipRuns.length,
            mergedPrs: shipSubset.mergedPrs,
            mixedPrs: m.mixedShipRuns,
            ciEvaluated: shipSubset.ciEvaluated,
            firstPassCiPassed: shipSubset.firstPassCiPassed,
            firstPassCiRate: shipSubset.firstPassCiRate,
            avgCiPasses: shipSubset.avgCiPasses,
            avgCiFixAttempts: shipSubset.avgCiFixAttempts,
            reviewEvaluated: shipSubset.reviewEvaluated,
            firstPassReviewPassed: shipSubset.firstPassReviewPassed,
            firstPassReviewRate: shipSubset.firstPassReviewRate,
            avgReviewPasses: shipSubset.avgReviewPasses,
            avgReviewFixAttempts: shipSubset.avgReviewFixAttempts,
          },
          fallbackOutPct:
            m.turns > 0 ? Math.round((m.failoverOut / m.turns) * 1000) / 10 : null,
          failoverOutTurns: m.failoverOut,
          medianTurnMs: computePercentile(m.durations, 50),
        };
      })
      .sort((a, b) => {
        const turnDiff = b.totalTurns - a.totalTurns;
        if (turnDiff !== 0) return turnDiff;
        return b.shipQuality.attributedPrs - a.shipQuality.attributedPrs;
      });

    const analytics: DashboardAnalyticsResponse = {
      range: params.range,
      projectId: params.projectId ?? null,
      since: since.toISOString(),
      until: now.toISOString(),
      kpis: {
        totalTurns: currentEntries.length,
        localOffloadPct,
        localOffloadDeltaPts,
        firstPassCiRate: globalShipQuality.firstPassCiRate,
        avgCiPasses: globalShipQuality.avgCiPasses,
        firstPassReviewRate: globalShipQuality.firstPassReviewRate,
        avgReviewPasses: globalShipQuality.avgReviewPasses,
        fallbackCount: totalFallbackCount,
        fallbackBreakdown: fallbackCauses,
        medianTurnMs: computePercentile(allSuccessDurations, 50),
        meteredCostUsd: Math.round(meteredCostUsd * 10000) / 10000,
        meteredTurns,
      },
      costTierByPhase: ANALYTICS_PHASE_BUCKET_ORDER.map((b) => costBucketMap.get(b)!),
      reliability: {
        byProvider,
        fallbackCauses,
      },
      speedBottlenecks: {
        byModel,
        phaseDurations: Array.from(phaseDurationAcc.values()).sort(
          (a, b) => b.totalMs - a.totalMs,
        ),
      },
      shipQuality: {
        totalShipRuns: windowShips.length,
        mergedCount: globalShipQuality.mergedPrs,
        failedCount: failedShips.length,
        stalledCount: stalledShips.length,
        cancelledCount: cancelledShips.length,
        firstPassCiRate: globalShipQuality.firstPassCiRate,
        firstPassCiPassed: globalShipQuality.firstPassCiPassed,
        firstPassCiTotal: globalShipQuality.ciEvaluated,
        firstPassReviewRate: globalShipQuality.firstPassReviewRate,
        firstPassReviewPassed: globalShipQuality.firstPassReviewPassed,
        firstPassReviewTotal: globalShipQuality.reviewEvaluated,
        avgCiFixAttempts: globalShipQuality.avgCiFixAttempts,
        avgCiPasses: globalShipQuality.avgCiPasses,
        avgReviewFixAttempts: globalShipQuality.avgReviewFixAttempts,
        avgReviewPasses: globalShipQuality.avgReviewPasses,
        mergeRate,
        statusBreakdown: Array.from(statusCountMap.entries()).map(([status, count]) => ({
          status,
          count,
        })),
      },
      modelMatrix,
      generatedAt: now.toISOString(),
    };

    // Runner-attribution coverage over the same non-cancelled, in-window turn
    // slice the analytics KPIs use (`currentEntries`) — no extra query.
    let attributedTurns = 0;
    for (const u of currentEntries) {
      if (u.runnerId && u.runnerId.trim().length > 0) {
        attributedTurns += 1;
      }
    }
    const totalTurns = currentEntries.length;
    const runnerAttributionCoverage: RunnerAttributionCoverage = {
      totalTurns,
      attributedTurns,
      nullRunnerTurns: totalTurns - attributedTurns,
      coveragePct: totalTurns > 0 ? round1((attributedTurns / totalTurns) * 100) : null,
    };

    return { analytics, runnerAttributionCoverage };
  }
}
