import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { MobileBottomNav } from '../components/MobileBottomNav';
import { DashboardView } from '../components/dashboard/DashboardView';
import { DashboardAnalyticsTab } from '../components/dashboard/DashboardAnalyticsTab';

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
