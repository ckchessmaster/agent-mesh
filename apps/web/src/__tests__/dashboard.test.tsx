import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { MobileBottomNav } from '../components/MobileBottomNav';
import { DashboardView } from '../components/dashboard/DashboardView';
import { DashboardAnalyticsTab } from '../components/dashboard/DashboardAnalyticsTab';
import { ReadyToShipSection } from '../components/dashboard/ReadyToShipSection';
import type { DashboardReadyToShipSession } from '../api/types';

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
