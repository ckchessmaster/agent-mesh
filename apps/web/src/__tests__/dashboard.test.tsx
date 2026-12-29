import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { MobileBottomNav } from '../components/MobileBottomNav';
import { DashboardView } from '../components/dashboard/DashboardView';
import { DashboardAnalyticsTab } from '../components/dashboard/DashboardAnalyticsTab';
import { ReadyToShipSection } from '../components/dashboard/ReadyToShipSection';
import { ActiveSessionsSection } from '../components/dashboard/ActiveSessionsSection';
import type {
  DashboardActiveSession,
  DashboardActiveShip,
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
