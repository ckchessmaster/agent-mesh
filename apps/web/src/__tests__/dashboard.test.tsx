import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { MobileBottomNav } from '../components/MobileBottomNav';
import { DashboardView } from '../components/dashboard/DashboardView';
import {
  DashboardAnalyticsContent,
  DashboardAnalyticsTab,
} from '../components/dashboard/DashboardAnalyticsTab';
import { ReadyToShipSection } from '../components/dashboard/ReadyToShipSection';
import { ActiveSessionsSection } from '../components/dashboard/ActiveSessionsSection';
import type {
  DashboardActiveSession,
  DashboardActiveShip,
  DashboardAnalyticsResponse,
  DashboardReadyToShipSession,
} from '../api/types';

describe('Dashboard & MobileBottomNav SSR', () => {
  it('renders mobile bottom navigation with all 4 items and needs-input badge', () => {
    const html = renderToStaticMarkup(
      <MobileBottomNav
        activeView="dashboard"
        dashboardTab="overview"
        needsInputCount={3}
        onSelectOverview={vi.fn()}
        onSelectAnalytics={vi.fn()}
        onSelectChats={vi.fn()}
        onOpenMore={vi.fn()}
      />,
    );
    expect(html).toContain('Overview');
    expect(html).toContain('Analytics');
    expect(html).toContain('Chats');
    expect(html).toContain('More');
    expect(html).toContain('>3<');
  });

  it('renders DashboardView tabs (Overview | Analytics)', () => {
    const html = renderToStaticMarkup(
      <DashboardView
        tab="overview"
        onChangeTab={vi.fn()}
        projects={[]}
        onNewSession={vi.fn()}
        onOpenSession={vi.fn()}
      />,
    );
    expect(html).toContain('Overview');
    expect(html).toContain('Analytics');
  });

  it('renders DashboardAnalyticsTab filters and loading state', () => {
    const html = renderToStaticMarkup(<DashboardAnalyticsTab projects={[]} />);
    expect(html).toContain('7d');
    expect(html).toContain('30d');
    expect(html).toContain('90d');
    expect(html).toContain('All Projects');
  });
});

function makeReadySession(
  overrides: Partial<DashboardReadyToShipSession> = {},
): DashboardReadyToShipSession {
  return {
    id: 'sess-1',
    title: 'Finished coding task',
    projectId: 'proj-1',
    projectName: 'AgentMesh',
    repoId: 'repo-1',
    branchName: 'agentmesh/finished-coding',
    phase: 'implement',
    shipPolicyMode: 'auto_merge',
    providerId: 'prov-1',
    providerName: 'Local Strata',
    costTier: 'local',
    harnessType: 'codex',
    lastActivityAt: '2026-12-27T18:30:00.000Z',
    ...overrides,
  };
}

describe('ReadyToShipSection SSR', () => {
  it('renders header, count pill, row metadata, Ship and Archive actions', () => {
    const html = renderToStaticMarkup(
      <ReadyToShipSection
        sessions={[makeReadySession()]}
        total={1}
        busyArchiveId={null}
        onOpenSession={vi.fn()}
        onOpenShipSession={vi.fn()}
        onArchiveSession={vi.fn()}
      />,
    );
    expect(html).toContain('data-testid="ready-to-ship-section"');
    expect(html).toContain('Ready to Ship');
    expect(html).toContain('data-testid="ready-to-ship-count"');
    expect(html).toContain('>1<');
    expect(html).toContain('Finished coding task');
    expect(html).toContain('AgentMesh');
    expect(html).toContain('Implement');
    expect(html).toContain('agentmesh/finished-coding');
    expect(html).toContain('auto_merge');
    expect(html).toContain('Local Strata');
    expect(html).toContain('data-testid="ready-to-ship-row-sess-1"');
    expect(html).toContain('>Ship<');
    expect(html).toContain('aria-label="Archive session"');
    // No truncation caption when everything fits
    expect(html).not.toContain('sessions ready to ship.');
  });

  it('shows truncation caption when total exceeds rendered rows', () => {
    const sessions = [
      makeReadySession({ id: 'a' }),
      makeReadySession({ id: 'b', title: 'Second task' }),
    ];
    const html = renderToStaticMarkup(
      <ReadyToShipSection
        sessions={sessions}
        total={12}
        busyArchiveId={null}
        onOpenSession={vi.fn()}
        onOpenShipSession={vi.fn()}
        onArchiveSession={vi.fn()}
      />,
    );
    expect(html).toContain('data-testid="ready-to-ship-truncated"');
    expect(html).toContain('Showing 2 of 12 sessions ready to ship.');
  });

  it('renders the empty state when no sessions qualify', () => {
    const html = renderToStaticMarkup(
      <ReadyToShipSection
        sessions={[]}
        total={0}
        busyArchiveId={null}
        onOpenSession={vi.fn()}
        onOpenShipSession={vi.fn()}
        onArchiveSession={vi.fn()}
      />,
    );
    expect(html).toContain('data-testid="ready-to-ship-empty"');
    expect(html).toContain('No finished coding sessions waiting to ship.');
    expect(html).not.toContain('>Ship<');
  });

  it('disables row controls while the archive action is in flight', () => {
    const html = renderToStaticMarkup(
      <ReadyToShipSection
        sessions={[makeReadySession()]}
        total={1}
        busyArchiveId="sess-1"
        onOpenSession={vi.fn()}
        onOpenShipSession={vi.fn()}
        onArchiveSession={vi.fn()}
      />,
    );
    expect(html).toContain('disabled=""');
    expect(html).toContain('animate-spin');
  });
});

function makeActiveSession(
  overrides: Partial<DashboardActiveSession> = {},
): DashboardActiveSession {
  return {
    id: 'sess-active',
    title: 'Richer dashboard statuses',
    projectId: 'proj-1',
    projectName: 'AgentMesh',
    phase: 'ship',
    status: 'running',
    shipPolicyMode: 'auto_merge',
    providerId: 'prov-1',
    providerName: 'Local Strata',
    costTier: 'local',
    harnessType: 'codex',
    phaseEnteredAt: '2026-12-29T11:00:00.000Z',
    lastActivityAt: '2026-12-29T11:50:00.000Z',
    elapsedMs: 600_000,
    isStalled: false,
    activeShip: null,
    ...overrides,
  };
}

function makeActiveShip(overrides: Partial<DashboardActiveShip> = {}): DashboardActiveShip {
  return {
    id: 'ship-1',
    status: 'ci_running',
    branchName: 'agentmesh/richer-statuses',
    prNumber: null,
    prUrl: null,
    ciStatus: 'unknown',
    ciFixAttempts: 0,
    reviewFixAttempts: 0,
    ciChecksTotal: 0,
    ciChecksCompleted: 0,
    releaseJobsTotal: 0,
    releaseJobsCompleted: 0,
    activeJobName: null,
    activeStepName: null,
    releaseTag: null,
    releaseWorkflowStatus: 'none',
    releaseQueuedBehindTag: null,
    releaseCoalescedIntoRunId: null,
    lastError: null,
    review: null,
    ...overrides,
  };
}

describe('ActiveSessionsSection SSR', () => {
  it('renders the review-fix stage badge and PR detail without nesting buttons', () => {
    const html = renderToStaticMarkup(
      <ActiveSessionsSection
        sessions={[
          makeActiveSession({
            activeShip: makeActiveShip({
              status: 'pr_review_fixing',
              prNumber: 42,
              reviewFixAttempts: 1,
            }),
          }),
        ]}
        onOpenSession={vi.fn()}
        onOpenShipSession={vi.fn()}
      />,
    );

    expect(html).toContain('data-testid="active-sessions-section"');
    expect(html).toContain('data-testid="active-session-row-sess-active"');
    expect(html).toContain('Fixing review findings (1)');
    expect(html).toContain('data-testid="active-session-detail-sess-active"');
    expect(html).toContain('PR #42');
    expect(html).toContain('data-testid="active-session-ship-badge-sess-active"');
    // Amber tone matches the chat TopBar review-fix pill.
    expect(html).toContain('border-amber-600/45');
    // The phase chip is replaced by the ship-stage badge while a run is active.
    expect(html).not.toContain('>Shipping<');

    // The primary button must close before the badge button opens (no nested buttons).
    const primaryClose = html.indexOf('</button>');
    const badgeOpen = html.indexOf('data-testid="active-session-ship-badge-sess-active"');
    expect(primaryClose).toBeGreaterThan(-1);
    expect(badgeOpen).toBeGreaterThan(primaryClose);
  });

  it('renders the CI-fix stage badge', () => {
    const html = renderToStaticMarkup(
      <ActiveSessionsSection
        sessions={[
          makeActiveSession({
            activeShip: makeActiveShip({
              status: 'ci_fixing',
              prNumber: 7,
              ciFixAttempts: 2,
            }),
          }),
        ]}
        onOpenSession={vi.fn()}
        onOpenShipSession={vi.fn()}
      />,
    );
    expect(html).toContain('Fixing CI (2)');
    expect(html).toContain('PR #7');
  });

  it('renders CI check progress with the active step as detail', () => {
    const html = renderToStaticMarkup(
      <ActiveSessionsSection
        sessions={[
          makeActiveSession({
            status: 'shipping',
            activeShip: makeActiveShip({
              status: 'ci_running',
              prNumber: 42,
              ciChecksTotal: 4,
              ciChecksCompleted: 2,
              activeJobName: 'Build',
              activeStepName: 'Run vitest',
            }),
          }),
        ]}
        onOpenSession={vi.fn()}
        onOpenShipSession={vi.fn()}
      />,
    );
    expect(html).toContain('CI 2/4 · Build');
    expect(html).toContain('Run vitest');
    expect(html).toContain('border-indigo-600/45');
  });

  it('renders the reviewer snippet while pr_reviewing', () => {
    const html = renderToStaticMarkup(
      <ActiveSessionsSection
        sessions={[
          makeActiveSession({
            status: 'shipping',
            activeShip: makeActiveShip({
              status: 'pr_reviewing',
              prNumber: 42,
              review: {
                sessionId: 'sess-reviewer',
                status: 'running',
                providerName: 'Spence AI',
                lastActivityAt: '2026-12-29T11:55:00.000Z',
              },
            }),
          }),
        ]}
        onOpenSession={vi.fn()}
        onOpenShipSession={vi.fn()}
      />,
    );
    expect(html).toContain('Reviewing PR #42');
    expect(html).toContain('data-testid="active-session-reviewer-link-sess-active"');
    expect(html).toContain('Reviewer: Spence AI · running');
  });

  it('keeps the phase chip and hides ship controls for non-shipping sessions', () => {
    const html = renderToStaticMarkup(
      <ActiveSessionsSection
        sessions={[
          makeActiveSession({ phase: 'implement', status: 'running', activeShip: null }),
        ]}
        onOpenSession={vi.fn()}
        onOpenShipSession={vi.fn()}
      />,
    );
    expect(html).toContain('>Implement<');
    expect(html).not.toContain('data-testid="active-session-ship-badge-sess-active"');
    expect(html).not.toContain('data-testid="active-session-reviewer-link-sess-active"');
  });

  it('renders the empty state when there are no active sessions', () => {
    const html = renderToStaticMarkup(
      <ActiveSessionsSection sessions={[]} onOpenSession={vi.fn()} onOpenShipSession={vi.fn()} />,
    );
    expect(html).toContain('data-testid="active-sessions-empty"');
    expect(html).toContain('No active sessions right now.');
  });
});

function makeAnalyticsResponse(
  overrides: Partial<DashboardAnalyticsResponse> = {},
): DashboardAnalyticsResponse {
  const emptyPhase = { turns: 0, successRate: null, successTurns: 0 };
  return {
    range: '7d',
    projectId: null,
    since: '2026-12-23T00:00:00.000Z',
    until: '2026-12-30T00:00:00.000Z',
    kpis: {
      totalTurns: 10,
      localOffloadPct: 40,
      localOffloadDeltaPts: 5,
      firstPassCiRate: 80,
      firstPassReviewRate: 50,
      fallbackCount: 1,
      fallbackBreakdown: {
        timeout: 1,
        rate_limit: 0,
        crash: 0,
        runner_disconnect: 0,
        auth_failure: 0,
        context_overflow: 0,
        other: 0,
      },
      medianTurnMs: 1200,
      meteredCostUsd: 0.25,
      meteredTurns: 2,
    },
    costTierByPhase: [
      {
        bucket: 'grill_plan',
        label: 'Grill / Plan',
        localTurns: 1,
        subscriptionTurns: 0,
        meteredTurns: 0,
        localTokens: 100,
        subscriptionTokens: 0,
        meteredTokens: 0,
        meteredCostUsd: 0,
      },
      {
        bucket: 'implement',
        label: 'Implement',
        localTurns: 3,
        subscriptionTurns: 2,
        meteredTurns: 2,
        localTokens: 300,
        subscriptionTokens: 200,
        meteredTokens: 250,
        meteredCostUsd: 0.25,
      },
      {
        bucket: 'review',
        label: 'Review',
        localTurns: 0,
        subscriptionTurns: 1,
        meteredTurns: 0,
        localTokens: 0,
        subscriptionTokens: 100,
        meteredTokens: 0,
        meteredCostUsd: 0,
      },
      {
        bucket: 'ci_fix',
        label: 'CI Fix',
        localTurns: 0,
        subscriptionTurns: 0,
        meteredTurns: 0,
        localTokens: 0,
        subscriptionTokens: 0,
        meteredTokens: 0,
        meteredCostUsd: 0,
      },
    ],
    reliability: {
      byProvider: [
        {
          providerId: 'prov-1',
          name: 'Local Strata',
          harnessType: null,
          costTier: 'local',
          turns: 4,
          successTurns: 4,
          successRate: 100,
          failovers: 0,
          timeouts: 0,
          rateLimits: 0,
          crashes: 0,
          runnerDisconnects: 0,
        },
      ],
      fallbackCauses: {
        timeout: 1,
        rate_limit: 0,
        crash: 0,
        runner_disconnect: 0,
        auth_failure: 0,
        context_overflow: 0,
        other: 0,
      },
    },
    speedBottlenecks: {
      byModel: [
        {
          providerId: 'prov-1',
          modelId: 'qwen-32b',
          label: 'Qwen 32B',
          costTier: 'local',
          turns: 4,
          medianMs: 1200,
          p95Ms: 2400,
        },
      ],
      phaseDurations: [],
    },
    shipQuality: {
      totalShipRuns: 7,
      mergedCount: 3,
      failedCount: 1,
      stalledCount: 0,
      cancelledCount: 0,
      firstPassCiRate: 80,
      firstPassCiPassed: 4,
      firstPassCiTotal: 5,
      firstPassReviewRate: 50,
      firstPassReviewPassed: 2,
      firstPassReviewTotal: 4,
      avgCiFixAttempts: 0.4,
      avgReviewFixAttempts: 0.3,
      mergeRate: 75,
      statusBreakdown: [{ status: 'completed', count: 7 }],
    },
    modelMatrix: [
      {
        providerId: 'prov-1',
        modelId: 'qwen-32b',
        label: 'Qwen 32B',
        costTier: 'local',
        totalTurns: 3,
        phases: {
          grill_plan: emptyPhase,
          implement: { turns: 2, successRate: 50, successTurns: 1 },
          review: { turns: 1, successRate: 100, successTurns: 1 },
          ci_fix: emptyPhase,
        },
        fallbackOutPct: 33.3,
        failoverOutTurns: 1,
        medianTurnMs: 1200,
      },
    ],
    generatedAt: '2026-12-30T00:00:00.000Z',
    ...overrides,
  };
}

function renderAnalyticsContent(
  data: DashboardAnalyticsResponse,
): string {
  return renderToStaticMarkup(
    <DashboardAnalyticsContent data={data} range="7d" metric="turns" onMetricChange={vi.fn()} />,
  );
}

describe('DashboardAnalyticsContent SSR', () => {
  it('renders both first-pass KPI cards with sample-size tooltips', () => {
    const html = renderAnalyticsContent(makeAnalyticsResponse());
    expect(html).toContain('First-Pass CI Rate');
    expect(html).toContain('First-Pass Review Rate');
    expect(html).toContain('>80%<');
    expect(html).toContain('>50%<');
    expect(html).toContain(
      'title="4 of 5 evaluated PRs passed CI with 0 automated CI fix attempts"',
    );
    expect(html).toContain(
      'title="2 of 4 reviewed PRs passed review (approve/comment) with 0 review fix attempts"',
    );
    expect(html).toContain('title="% of non-cancelled turns served by local providers"');
  });

  it('renders ship quality first-pass cards and merge rate tooltips with exact counts', () => {
    const html = renderAnalyticsContent(makeAnalyticsResponse());
    expect(html).toContain('Ship Quality &amp; Autonomy');
    expect(html).toContain('First-Pass CI');
    expect(html).toContain('First-Pass Review');
    expect(html).toContain('title="4 of 5 evaluated PRs"');
    expect(html).toContain(
      'title="2 of 4 reviewed PRs (approve/comment with 0 fix attempts)"',
    );
    expect(html).toContain(
      'title="3 merged / (3 merged + 1 failed + 0 stalled)"',
    );
    expect(
      html).toContain(
        'Ship runs created in this range. First-Pass CI and First-Pass Review count evaluated runs only (skipped/unreviewed runs excluded).',
      );
  });

  it('clarifies model capability matrix percentages with subtitles and cell tooltips', () => {
    const html = renderAnalyticsContent(makeAnalyticsResponse());
    expect(html).toContain('Turn completion rate by phase');
    expect(html).toContain('not PR review or code quality');
    expect(html).toContain('Turn completion by phase');
    expect(html).toContain(
      'title="Turn completion % during Implement (finished cleanly / total turns)"',
    );
    expect(html).toContain(
      'title="Turn completion % during Grill/Plan (finished cleanly / total turns)"',
    );
    expect(html).toContain('1 of 2 turns completed cleanly');
    expect(html).toContain('1 of 1 turns completed cleanly');
    expect(html).toContain('failed over to another provider');
    expect(html).toContain('1 of 3 turns failed over to another provider');
  });

  it('shows em-dash and no-data tooltips when no reviews or CI runs are evaluated', () => {
    const data = makeAnalyticsResponse({
      kpis: {
        ...makeAnalyticsResponse().kpis,
        firstPassCiRate: null,
        firstPassReviewRate: null,
      },
      shipQuality: {
        ...makeAnalyticsResponse().shipQuality,
        firstPassCiRate: null,
        firstPassCiPassed: 0,
        firstPassCiTotal: 0,
        firstPassReviewRate: null,
        firstPassReviewPassed: 0,
        firstPassReviewTotal: 0,
      },
    });
    const html = renderAnalyticsContent(data);
    expect(html).toContain('title="No CI-evaluated PRs in this range"');
    expect(html).toContain('title="No PR reviews evaluated in this range"');
    expect(html).toContain('>—<');
    expect(html).not.toContain('NaN%');
  });

  it('explains reliability percentages measure execution reliability', () => {
    const html = renderAnalyticsContent(makeAnalyticsResponse());
    expect(html).toContain(
      'Turn completion % per provider (excludes cancelled turns) — measures execution reliability, not code quality.',
    );
  });
});
