import { afterEach, describe, expect, it, vi } from 'vitest';
import { InMemoryGitHubPatStore } from '../repos/github-pat-store.js';
import { InMemoryRepoStore } from '../repos/repo-service.js';
import { InMemoryProjectStore } from '../projects/project-store.js';
import { SecurityAuditService } from './security-audit-service.js';
import { InMemorySecurityAuditStore } from './security-audit-store.js';

const TEST_KEY = '0123456789abcdef0123456789abcdef';

/**
 * Shared fixture for scheduler tests: one opted-in project with a single
 * linked repo and an always-online Trivy runner. Scans triggered through the
 * service complete immediately (empty SARIF), so tests can assert on scan
 * counts and trigger types without waiting on real scan work.
 */
async function makeSchedulerFixture() {
  const patStore = new InMemoryGitHubPatStore(TEST_KEY);
  const repoStore = new InMemoryRepoStore(TEST_KEY, patStore);
  const projectStore = new InMemoryProjectStore(TEST_KEY);
  const securityStore = new InMemorySecurityAuditStore();

  const repo = await repoStore.create({
    slug: 'org/scheduled',
    name: 'scheduled',
    cloneUrl: 'https://github.com/org/scheduled.git',
  });
  const project = await projectStore.create({
    name: 'Scheduled Project',
    securityScanEnabled: true,
    repoIds: [repo.id],
  });

  const runnerHub = {
    hasTrivyRunner: vi.fn(() => true),
    requestSecurityScan: vi.fn(async (req: { scanId: string }) => ({
      type: 'security_scan_result' as const,
      scanId: req.scanId,
      runnerId: 'runner-1',
      status: 'completed' as const,
      sarifJson: JSON.stringify({ version: '2.1.0', runs: [] }),
    })),
  };

  const service = new SecurityAuditService({
    securityStore,
    projectStore,
    repoStore,
    runnerHub: runnerHub as never,
    orchestrator: { createSession: vi.fn() } as never,
  });

  return { securityStore, project, repo, service };
}

function makeSarif(rules: Array<{ id: string; severity: string; pkg?: string }>) {
  return JSON.stringify({
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'Trivy',
            semanticVersion: '0.69.3',
            rules: rules.map((r) => ({
              id: r.id,
              shortDescription: { text: `Issue ${r.id}` },
              properties: {
                severity: r.severity,
                ...(r.pkg ? { pkgName: r.pkg, installedVersion: '1.0.0', fixedVersion: '1.0.1' } : {}),
              },
            })),
          },
        },
        results: rules.map((r, idx) => ({
          ruleId: r.id,
          ruleIndex: idx,
          message: { text: `Found ${r.id}` },
          locations: [
            {
              physicalLocation: {
                artifactLocation: { uri: 'package-lock.json' },
                region: { startLine: 10 + idx },
              },
            },
          ],
        })),
      },
    ],
  });
}

describe('SecurityAuditService', () => {
  it('scans all linked repos, preserves ignored status, auto-resolves fixed findings, and batches remediation', async () => {
    const patStore = new InMemoryGitHubPatStore(TEST_KEY);
    const repoStore = new InMemoryRepoStore(TEST_KEY, patStore);
    const projectStore = new InMemoryProjectStore(TEST_KEY);
    const securityStore = new InMemorySecurityAuditStore();

    const repoA = await repoStore.create({
      slug: 'org/frontend',
      name: 'frontend',
      cloneUrl: 'https://github.com/org/frontend.git',
    });
    const repoB = await repoStore.create({
      slug: 'org/backend',
      name: 'backend',
      cloneUrl: 'https://github.com/org/backend.git',
    });

    const project = await projectStore.create({
      name: 'MultiRepo App',
      defaultRoutingPreset: 'high',
      securityScanEnabled: true,
      repoIds: [repoA.id, repoB.id],
    });

    let scanRound = 1;
    const runnerHub = {
      hasTrivyRunner: vi.fn(() => true),
      requestSecurityScan: vi.fn(async (req: { scanId: string; repoId: string }) => {
        const sarifJson =
          scanRound === 1
            ? makeSarif([
                { id: 'CVE-2024-0001', severity: 'CRITICAL', pkg: 'lodash' },
                { id: 'CVE-2024-0002', severity: 'HIGH', pkg: 'axios' },
              ])
            : makeSarif([{ id: 'CVE-2024-0002', severity: 'HIGH', pkg: 'axios' }]);
        return {
          type: 'security_scan_result' as const,
          scanId: req.scanId,
          runnerId: 'runner-1',
          status: 'completed' as const,
          commitSha: 'abc123',
          scannerVersion: '0.69.3',
          sarifJson,
        };
      }),
    };

    const createSession = vi.fn(async (input: { title?: string; repoId?: string | null }) => ({
      session: {
        id: 'sess-fix-1',
        projectId: project.id,
        repoId: input.repoId ?? null,
        title: input.title ?? 'Fix',
        mode: 'grill_me',
      },
    }));

    const service = new SecurityAuditService({
      securityStore,
      projectStore,
      repoStore,
      runnerHub: runnerHub as never,
      orchestrator: { createSession } as never,
    });

    // Round 1: scans both linked repos
    const scans1 = await service.triggerProjectScan(project.id, 'manual', {
      awaitCompletion: true,
    });
    expect(scans1).toHaveLength(2);
    expect(runnerHub.requestSecurityScan).toHaveBeenCalledTimes(2);

    const overview1 = await service.getProjectSecurityOverview(project.id);
    expect(overview1.findings).toHaveLength(4);
    expect(overview1.openSummary.critical).toBe(2);
    expect(overview1.openSummary.high).toBe(2);

    // Ignore one HIGH finding in repoA
    const repoAHigh = overview1.findings.find(
      (f) => f.repoId === repoA.id && f.ruleId === 'CVE-2024-0002',
    )!;
    await securityStore.updateFindingStatus(project.id, repoAHigh.id, 'ignored');

    // Round 2: CVE-2024-0001 is gone -> auto-resolved; CVE-2024-0002 in repoA stays ignored
    scanRound = 2;
    await service.triggerProjectScan(project.id, 'manual', { awaitCompletion: true });

    const overview2 = await service.getProjectSecurityOverview(project.id);
    const resolved = overview2.findings.filter((f) => f.status === 'resolved');
    expect(resolved).toHaveLength(2);

    const stillIgnored = overview2.findings.find((f) => f.id === repoAHigh.id)!;
    expect(stillIgnored.status).toBe('ignored');

    // Batch fix validation: mixed repos should throw
    const repoBHigh = overview2.findings.find(
      (f) => f.repoId === repoB.id && f.ruleId === 'CVE-2024-0002',
    )!;
    await expect(
      service.fixFindings(project.id, [repoAHigh.id, repoBHigh.id]),
    ).rejects.toThrow(/same repository/i);

    // Single/same-repo fix creates a read-only Plan (grill_me) session so the
    // agent drafts plan.md first; implementation starts only after approval.
    const fixRes = await service.fixFindings(project.id, [repoBHigh.id]);
    expect(fixRes.session.id).toBe('sess-fix-1');
    expect(fixRes.findings[0]!.status).toBe('in_progress');
    expect(fixRes.findings[0]!.sessionId).toBe('sess-fix-1');
    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: project.id,
        repoId: repoB.id,
        mode: 'grill_me',
        phase: 'grill_me',
        initialMessage: expect.stringContaining('Draft a remediation plan'),
        routingOverride: 'high',
      }),
    );
  });

  it('daily scheduler only triggers opt-in projects', async () => {
    const patStore = new InMemoryGitHubPatStore(TEST_KEY);
    const repoStore = new InMemoryRepoStore(TEST_KEY, patStore);
    const projectStore = new InMemoryProjectStore(TEST_KEY);
    const securityStore = new InMemorySecurityAuditStore();

    const repo = await repoStore.create({
      slug: 'org/app',
      name: 'app',
      cloneUrl: 'https://github.com/org/app.git',
    });

    await projectStore.create({
      name: 'Opted Out',
      securityScanEnabled: false,
      repoIds: [repo.id],
    });
    const optedIn = await projectStore.create({
      name: 'Opted In',
      securityScanEnabled: true,
      repoIds: [repo.id],
    });

    const runnerHub = {
      hasTrivyRunner: vi.fn(() => true),
      requestSecurityScan: vi.fn(async (req: { scanId: string }) => ({
        type: 'security_scan_result' as const,
        scanId: req.scanId,
        runnerId: 'runner-1',
        status: 'completed' as const,
        sarifJson: JSON.stringify({ version: '2.1.0', runs: [] }),
      })),
    };

    const service = new SecurityAuditService({
      securityStore,
      projectStore,
      repoStore,
      runnerHub: runnerHub as never,
      orchestrator: { createSession: vi.fn() } as never,
    });

    // Deterministic instant inside the 03:00 UTC daily window (Dec 27, 2026)
    // so the test never depends on the wall-clock time of day.
    const count = await service.runScheduledTick(Date.UTC(2026, 11, 27, 3, 15, 0));
    expect(count).toBe(1);
    const scans = await securityStore.listScansByProject(optedIn.id);
    expect(scans).toHaveLength(1);
    expect(scans[0]!.triggerType).toBe('scheduled');
  });

  describe('daily scheduler UTC window', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it('does not trigger before the 03:00 UTC window opens', async () => {
      const { service } = await makeSchedulerFixture();
      const count = await service.runScheduledTick(Date.UTC(2026, 11, 27, 2, 59, 0));
      expect(count).toBe(0);
    });

    it('triggers exactly at 03:00:00.000 UTC (window start is inclusive)', async () => {
      const { service, securityStore, project } = await makeSchedulerFixture();
      const count = await service.runScheduledTick(Date.UTC(2026, 11, 27, 3, 0, 0));
      expect(count).toBe(1);
      const scans = await securityStore.listScansByProject(project.id);
      expect(scans).toHaveLength(1);
      expect(scans[0]!.triggerType).toBe('scheduled');
    });

    it('skips the rest of the UTC day after a completed scheduled scan', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-27T03:15:00.000Z'));
      const { service, securityStore, project, repo } = await makeSchedulerFixture();
      await securityStore.createScan({
        projectId: project.id,
        repoId: repo.id,
        triggerType: 'scheduled',
        status: 'completed',
      });

      const count = await service.runScheduledTick(Date.UTC(2026, 11, 27, 4, 15, 0));
      expect(count).toBe(0);
    });

    it('counts a failed scheduled scan as attempted for the UTC day (no hourly retry loop)', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-27T03:15:00.000Z'));
      const { service, securityStore, project, repo } = await makeSchedulerFixture();
      await securityStore.createScan({
        projectId: project.id,
        repoId: repo.id,
        triggerType: 'scheduled',
        status: 'failed',
      });

      const count = await service.runScheduledTick(Date.UTC(2026, 11, 27, 12, 0, 0));
      expect(count).toBe(0);
    });

    it('catches up after downtime on the first tick past the window', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-26T03:15:00.000Z'));
      const { service, securityStore, project, repo } = await makeSchedulerFixture();
      await securityStore.createScan({
        projectId: project.id,
        repoId: repo.id,
        triggerType: 'scheduled',
        status: 'completed',
      });

      // Downtime spans the 03:00 UTC window; the 10:00 UTC tick is the first
      // one after restart and must still fire the missed daily scan.
      const count = await service.runScheduledTick(Date.UTC(2026, 11, 27, 10, 0, 0));
      expect(count).toBe(1);
    });

    it('attributes a scheduled scan to the UTC day of createdAt, not completedAt', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-26T23:55:00.000Z'));
      const { service, securityStore, project, repo } = await makeSchedulerFixture();
      const scan = await securityStore.createScan({
        projectId: project.id,
        repoId: repo.id,
        triggerType: 'scheduled',
        status: 'running',
      });
      // Scan started late during yesterday's catch-up and finished after
      // today's window opened; it must not consume today's daily slot.
      await securityStore.updateScan(scan.id, {
        status: 'completed',
        completedAt: new Date('2026-12-27T04:00:00.000Z'),
      });

      const count = await service.runScheduledTick(Date.UTC(2026, 11, 27, 4, 15, 0));
      expect(count).toBe(1);
    });

    it('does not let a completed manual scan consume the daily scheduled slot', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-26T03:15:00.000Z'));
      const { service, securityStore, project, repo } = await makeSchedulerFixture();
      await securityStore.createScan({
        projectId: project.id,
        repoId: repo.id,
        triggerType: 'scheduled',
        status: 'completed',
      });
      // Manual scan today, inside the daily window.
      vi.setSystemTime(new Date('2026-12-27T03:30:00.000Z'));
      await securityStore.createScan({
        projectId: project.id,
        repoId: repo.id,
        triggerType: 'manual',
        status: 'completed',
      });

      const count = await service.runScheduledTick(Date.UTC(2026, 11, 27, 4, 0, 0));
      expect(count).toBe(1);
    });

    it('blocks the scheduled tick while any scan is queued or running, then fires when it settles', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-27T03:10:00.000Z'));
      const { service, securityStore, project, repo } = await makeSchedulerFixture();
      const manual = await securityStore.createScan({
        projectId: project.id,
        repoId: repo.id,
        triggerType: 'manual',
        status: 'queued',
      });

      expect(await service.runScheduledTick(Date.UTC(2026, 11, 27, 3, 30, 0))).toBe(0);
      await securityStore.updateScan(manual.id, { status: 'running' });
      expect(await service.runScheduledTick(Date.UTC(2026, 11, 27, 3, 45, 0))).toBe(0);

      await securityStore.updateScan(manual.id, { status: 'completed' });
      expect(await service.runScheduledTick(Date.UTC(2026, 11, 27, 4, 0, 0))).toBe(1);
    });
  });

  it('auto-resolves in_progress findings on clean scan, preserves sessionId, and clears metadata on regression', async () => {
    const patStore = new InMemoryGitHubPatStore(TEST_KEY);
    const repoStore = new InMemoryRepoStore(TEST_KEY, patStore);
    const projectStore = new InMemoryProjectStore(TEST_KEY);
    const securityStore = new InMemorySecurityAuditStore();

    const repo = await repoStore.create({
      slug: 'org/app',
      name: 'app',
      cloneUrl: 'https://github.com/org/app.git',
    });
    const project = await projectStore.create({
      name: 'App',
      repoIds: [repo.id],
    });

    let round = 1;
    const runnerHub = {
      hasTrivyRunner: vi.fn(() => true),
      requestSecurityScan: vi.fn(async (req: { scanId: string }) => {
        const sarifJson =
          round === 1
            ? makeSarif([
                { id: 'CVE-2025-1001', severity: 'CRITICAL', pkg: 'pkg-a' },
                { id: 'CVE-2025-1002', severity: 'HIGH', pkg: 'pkg-b' },
              ])
            : round === 2
              ? makeSarif([{ id: 'CVE-2025-1002', severity: 'HIGH', pkg: 'pkg-b' }])
              : makeSarif([{ id: 'CVE-2025-1001', severity: 'CRITICAL', pkg: 'pkg-a' }]);
        return {
          type: 'security_scan_result' as const,
          scanId: req.scanId,
          runnerId: 'runner-1',
          status: 'completed' as const,
          sarifJson,
        };
      }),
    };

    const service = new SecurityAuditService({
      securityStore,
      projectStore,
      repoStore,
      runnerHub: runnerHub as never,
      orchestrator: {
        createSession: vi.fn(async () => ({
          session: { id: 'sess-rem-1', projectId: project.id, repoId: repo.id, title: 'Fix' },
        })),
      } as never,
    });

    // Round 1: both findings open
    await service.triggerProjectScan(project.id, 'manual', { awaitCompletion: true });
    const f1 = (await securityStore.listFindingsByProject(project.id)).find(
      (f) => f.ruleId === 'CVE-2025-1001',
    )!;
    const f2 = (await securityStore.listFindingsByProject(project.id)).find(
      (f) => f.ruleId === 'CVE-2025-1002',
    )!;

    await service.fixFindings(project.id, [f1.id, f2.id]);

    // Round 2: f1 gone -> resolved (scan) with sessionId kept; f2 still present -> stays in_progress
    round = 2;
    await service.triggerProjectScan(project.id, 'manual', { awaitCompletion: true });

    const after2 = await securityStore.listFindingsByProject(project.id);
    const f1After2 = after2.find((f) => f.id === f1.id)!;
    const f2After2 = after2.find((f) => f.id === f2.id)!;
    expect(f1After2.status).toBe('resolved');
    expect(f1After2.resolvedReason).toBe('scan');
    expect(f1After2.resolvedAt).toBeTruthy();
    expect(f1After2.sessionId).toBe('sess-rem-1');
    expect(f2After2.status).toBe('in_progress');
    expect(f2After2.resolvedAt).toBeNull();
    expect(f2After2.resolvedReason).toBeNull();

    // Round 3: f1 reappears -> reopens to open and clears resolution metadata
    round = 3;
    await service.triggerProjectScan(project.id, 'manual', { awaitCompletion: true });
    const f1After3 = (await securityStore.getFindingById(project.id, f1.id))!;
    expect(f1After3.status).toBe('open');
    expect(f1After3.resolvedAt).toBeNull();
    expect(f1After3.resolvedReason).toBeNull();
  });

  it('auto-resolves findings whose lastScanId is null', async () => {
    const securityStore = new InMemorySecurityAuditStore();
    const scan1 = await securityStore.createScan({
      projectId: 'proj-1',
      repoId: 'repo-1',
      triggerType: 'manual',
      status: 'completed',
    });
    const scan2 = await securityStore.createScan({
      projectId: 'proj-1',
      repoId: 'repo-1',
      triggerType: 'manual',
      status: 'completed',
    });
    await securityStore.upsertParsedFindings({
      projectId: 'proj-1',
      repoId: 'repo-1',
      scanId: scan1.id,
      findings: [
        {
          fingerprint: 'fp-null-scan',
          category: 'vuln',
          severity: 'high',
          ruleId: 'CVE-2025-9999',
          title: 'Null scan test',
          description: null,
          filePath: 'package.json',
          startLine: 1,
          packageName: 'demo',
          installedVer: '1.0.0',
          fixedVer: '1.0.1',
          redactedSnippet: null,
        },
      ],
    });
    const [finding] = await securityStore.listFindingsByProject('proj-1');
    // Simulate ON DELETE SET NULL on last_scan_id
    const internalFindings = (securityStore as unknown as {
      findings: Map<string, { lastScanId: string | null }>;
    }).findings;
    internalFindings.get(finding!.id)!.lastScanId = null;

    const resolvedCount = await securityStore.autoResolveMissingFindings({
      projectId: 'proj-1',
      repoId: 'repo-1',
      currentScanId: scan2.id,
    });
    expect(resolvedCount).toBe(1);
    const reloaded = await securityStore.getFindingById('proj-1', finding!.id);
    expect(reloaded?.status).toBe('resolved');
    expect(reloaded?.resolvedReason).toBe('scan');
  });

  it('supports manual resolved/reopen/ignore transitions and session-delete cleanup', async () => {
    const { buildApp } = await import('../app.js');
    const { loadConfig } = await import('../config.js');
    const securityStore = new InMemorySecurityAuditStore();
    const config = loadConfig({
      NODE_ENV: 'test',
      STATIC_API_KEY: 'test-api-key',
      MASTER_ENCRYPTION_KEY: TEST_KEY.repeat(2),
    });
    const headers = { authorization: 'Bearer test-api-key' };
    const app = await buildApp({ config, securityStore, startShipPoller: false });
    await app.ready();

    try {
      const repo = await app.ctx.repoStore.create({
        slug: 'org/sec-app',
        name: 'sec-app',
        cloneUrl: 'https://github.com/org/sec-app.git',
      });
      const project = await app.ctx.projectStore.create({
        name: 'Sec Project',
        repoIds: [repo.id],
      });

      const scan = await securityStore.createScan({
        projectId: project.id,
        repoId: repo.id,
        triggerType: 'manual',
        status: 'completed',
      });
      await securityStore.upsertParsedFindings({
        projectId: project.id,
        repoId: repo.id,
        scanId: scan.id,
        findings: [
          {
            fingerprint: 'fp-1',
            category: 'vuln',
            severity: 'high',
            ruleId: 'CVE-1',
            title: 'One',
            description: null,
            filePath: 'a.json',
            startLine: 1,
            packageName: 'a',
            installedVer: '1.0.0',
            fixedVer: '1.0.1',
            redactedSnippet: null,
          },
          {
            fingerprint: 'fp-2',
            category: 'vuln',
            severity: 'medium',
            ruleId: 'CVE-2',
            title: 'Two',
            description: null,
            filePath: 'b.json',
            startLine: 2,
            packageName: 'b',
            installedVer: '1.0.0',
            fixedVer: '1.0.1',
            redactedSnippet: null,
          },
        ],
      });
      const all = await securityStore.listFindingsByProject(project.id);
      const f1 = all.find((f) => f.ruleId === 'CVE-1')!;
      const f2 = all.find((f) => f.ruleId === 'CVE-2')!;

      const sess1 = await app.ctx.sessionStore.create({
        projectId: project.id,
        repoId: repo.id,
        title: 'Fix 1',
      });
      await securityStore.markFindingsInProgress(project.id, [f1.id, f2.id], sess1.id);

      // Manual resolve keeps sessionId and sets resolvedReason: 'manual'
      const resolveRes = await app.inject({
        method: 'PATCH',
        url: `/api/projects/${project.id}/security/findings/${f1.id}`,
        headers,
        payload: { status: 'resolved' },
      });
      expect(resolveRes.statusCode).toBe(200);
      expect(resolveRes.json().finding).toMatchObject({
        id: f1.id,
        status: 'resolved',
        resolvedReason: 'manual',
        sessionId: sess1.id,
      });
      expect(resolveRes.json().finding.resolvedAt).toBeTruthy();

      // Archiving the session must leave in_progress f2 untouched
      const archRes = await app.inject({
        method: 'PATCH',
        url: `/api/sessions/${sess1.id}`,
        headers,
        payload: { archivedAt: new Date().toISOString() },
      });
      expect(archRes.statusCode).toBe(200);
      expect((await securityStore.getFindingById(project.id, f2.id))?.status).toBe(
        'in_progress',
      );

      // Deleting the session resets in_progress f2 -> open (clears sessionId), leaves resolved f1 intact
      const delRes = await app.inject({
        method: 'DELETE',
        url: `/api/sessions/${sess1.id}`,
        headers,
      });
      expect(delRes.statusCode).toBe(204);
      const f1AfterDel = await securityStore.getFindingById(project.id, f1.id);
      const f2AfterDel = await securityStore.getFindingById(project.id, f2.id);
      expect(f1AfterDel?.status).toBe('resolved');
      expect(f1AfterDel?.resolvedReason).toBe('manual');
      expect(f2AfterDel?.status).toBe('open');
      expect(f2AfterDel?.sessionId).toBeNull();

      // Manual reopen on resolved f1 clears sessionId + resolution metadata
      const reopenRes = await app.inject({
        method: 'PATCH',
        url: `/api/projects/${project.id}/security/findings/${f1.id}`,
        headers,
        payload: { status: 'open' },
      });
      expect(reopenRes.statusCode).toBe(200);
      expect(reopenRes.json().finding).toMatchObject({
        id: f1.id,
        status: 'open',
        sessionId: null,
        resolvedAt: null,
        resolvedReason: null,
      });
    } finally {
      await app.close();
    }
  });

  it('triggerRescanForMergedSession skips unrelated/offline cases and auto-resolves linked findings when online', async () => {
    const patStore = new InMemoryGitHubPatStore(TEST_KEY);
    const repoStore = new InMemoryRepoStore(TEST_KEY, patStore);
    const projectStore = new InMemoryProjectStore(TEST_KEY);
    const securityStore = new InMemorySecurityAuditStore();

    const repo = await repoStore.create({
      slug: 'org/merged',
      name: 'merged',
      cloneUrl: 'https://github.com/org/merged.git',
    });
    const project = await projectStore.create({
      name: 'Merged Project',
      repoIds: [repo.id],
    });

    let trivyOnline = false;
    const runnerHub = {
      hasTrivyRunner: vi.fn(() => trivyOnline),
      requestSecurityScan: vi.fn(async (req: { scanId: string }) => ({
        type: 'security_scan_result' as const,
        scanId: req.scanId,
        runnerId: 'runner-1',
        status: 'completed' as const,
        sarifJson: makeSarif([]),
      })),
    };

    const service = new SecurityAuditService({
      securityStore,
      projectStore,
      repoStore,
      runnerHub: runnerHub as never,
      orchestrator: { createSession: vi.fn() } as never,
    });

    // No in_progress findings -> no-op
    expect(
      await service.triggerRescanForMergedSession('sess-none', { awaitCompletion: true }),
    ).toEqual([]);
    expect(runnerHub.requestSecurityScan).not.toHaveBeenCalled();

    const initialScan = await securityStore.createScan({
      projectId: project.id,
      repoId: repo.id,
      triggerType: 'manual',
      status: 'completed',
    });
    await securityStore.upsertParsedFindings({
      projectId: project.id,
      repoId: repo.id,
      scanId: initialScan.id,
      findings: [
        {
          fingerprint: 'fp-merge-1',
          category: 'vuln',
          severity: 'high',
          ruleId: 'CVE-MERGE-1',
          title: 'Merged finding',
          description: null,
          filePath: 'package-lock.json',
          startLine: 5,
          packageName: 'axios',
          installedVer: '1.0.0',
          fixedVer: '1.1.0',
          redactedSnippet: null,
        },
      ],
    });
    const [finding] = await securityStore.listFindingsByProject(project.id);
    await securityStore.markFindingsInProgress(project.id, [finding!.id], 'sess-merge-1');

    // No Trivy runner online -> graceful skip
    expect(
      await service.triggerRescanForMergedSession('sess-merge-1', { awaitCompletion: true }),
    ).toEqual([]);
    expect(runnerHub.requestSecurityScan).not.toHaveBeenCalled();

    // Online -> runs single-repo scan and resolves finding
    trivyOnline = true;
    const scans = await service.triggerRescanForMergedSession('sess-merge-1', {
      awaitCompletion: true,
    });
    expect(scans).toHaveLength(1);
    expect(runnerHub.requestSecurityScan).toHaveBeenCalledTimes(1);

    const updated = await securityStore.getFindingById(project.id, finding!.id);
    expect(updated?.status).toBe('resolved');
    expect(updated?.resolvedReason).toBe('scan');
    expect(updated?.sessionId).toBe('sess-merge-1');
  });
});
