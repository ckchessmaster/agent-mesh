import { describe, expect, it } from 'vitest';
import { DashboardService } from '../dashboard/dashboard-service.js';
import { InMemoryProjectStore } from '../projects/project-store.js';
import { InMemoryProviderAccountStore } from '../routing/provider-store.js';
import { InMemoryUsageLedgerStore } from '../routing/usage-store.js';
import { InMemorySecurityAuditStore } from '../security/security-audit-store.js';
import { InMemorySessionStore } from '../sessions/session-store.js';
import { InMemoryShipRunStore } from '../ship/ship-store.js';

describe('Dashboard overview completedSessions', () => {
  it('includes unarchived completed standard sessions only and excludes pr_review children and archived sessions', async () => {
    const projectStore = new InMemoryProjectStore();
    const sessionStore = new InMemorySessionStore();
    const providerStore = new InMemoryProviderAccountStore();
    const usageStore = new InMemoryUsageLedgerStore();
    const shipStore = new InMemoryShipRunStore();
    const securityStore = new InMemorySecurityAuditStore();

    const project = await projectStore.create({ name: 'Budget App' });

    const doneSession = await sessionStore.create({
      id: 'sess-done',
      projectId: project.id,
      title: 'Merged Feature',
      mode: 'autopilot',
      phase: 'qa',
      status: 'completed',
    });
    await shipStore.create({
      sessionId: doneSession.id,
      branchName: 'agentmesh/done',
      baseBranch: 'main',
      prNumber: 42,
      prUrl: 'https://github.com/org/repo/pull/42',
      status: 'completed',
    });

    await sessionStore.create({
      id: 'sess-archived',
      projectId: project.id,
      title: 'Archived Done',
      mode: 'autopilot',
      phase: 'qa',
      status: 'completed',
    });
    await sessionStore.update('sess-archived', { archivedAt: new Date().toISOString() });

    await sessionStore.create({
      id: 'sess-pr-review-child',
      projectId: project.id,
      parentSessionId: doneSession.id,
      sessionKind: 'pr_review',
      title: 'PR Review Child',
      mode: 'autopilot',
      phase: 'pr_review',
      status: 'completed',
    });

    const svc = new DashboardService({
      sessionStore,
      projectStore,
      providerStore,
      usageStore,
      shipStore,
      securityStore,
      listRunners: () => [],
    });

    const overview = await svc.getOverview();
    expect(overview.completedSessionsTotal).toBe(1);
    expect(overview.completedSessions).toHaveLength(1);
    expect(overview.completedSessions[0]?.id).toBe('sess-done');
    expect(overview.completedSessions[0]?.prNumber).toBe(42);
    expect(overview.activeSessions.some((s) => s.id === 'sess-done')).toBe(false);
    expect(overview.readyToShip.some((s) => s.id === 'sess-done')).toBe(false);
  });
});
