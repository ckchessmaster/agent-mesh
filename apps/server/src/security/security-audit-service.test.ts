import { describe, expect, it, vi } from 'vitest';
import { InMemoryGitHubPatStore } from '../repos/github-pat-store.js';
import { InMemoryRepoStore } from '../repos/repo-service.js';
import { InMemoryProjectStore } from '../projects/project-store.js';
import { SecurityAuditService } from './security-audit-service.js';
import { InMemorySecurityAuditStore } from './security-audit-store.js';

const TEST_KEY = '0123456789abcdef0123456789abcdef';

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

  it('weekly scheduler only triggers opt-in projects', async () => {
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

    const count = await service.runScheduledTick();
    expect(count).toBe(1);
    const scans = await securityStore.listScansByProject(optedIn.id);
    expect(scans).toHaveLength(1);
    expect(scans[0]!.triggerType).toBe('scheduled');
  });
});
