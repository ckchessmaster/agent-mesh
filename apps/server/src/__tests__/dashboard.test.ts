import { randomBytes } from 'node:crypto';
import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import {
  DASHBOARD_STALLED_THRESHOLD_MS,
  inferDefaultCostTier,
  type ShipPipelineDetails,
} from '@agentmesh/shared';
import { DashboardService } from '../dashboard/dashboard-service.js';
import { InMemoryProjectStore } from '../projects/project-store.js';
import { InMemoryProviderAccountStore } from '../routing/provider-store.js';
import {
  classifyProviderFailure,
  classifyUsageFailureReason,
} from '../routing/quota-health.js';
import { InMemoryUsageLedgerStore } from '../routing/usage-store.js';
import { registerDashboardRoutes } from '../routes/dashboard.js';
import { registerSecurityRoutes } from '../routes/security.js';
import { InMemorySecurityAuditStore } from '../security/security-audit-store.js';
import { SecurityAuditService } from '../security/security-audit-service.js';
import { InMemorySessionStore } from '../sessions/session-store.js';
import { InMemoryShipRunStore } from '../ship/ship-store.js';

const encKey = randomBytes(32);

describe('inferDefaultCostTier', () => {
  it('classifies strata and local/private endpoints as local', () => {
    expect(inferDefaultCostTier({ kind: 'strata' })).toBe('local');
    expect(
      inferDefaultCostTier({ kind: 'custom', baseUrl: 'http://192.168.50.10:8080/v1' }),
    ).toBe('local');
    expect(inferDefaultCostTier({ kind: 'custom', baseUrl: 'http://localhost:11434/v1' })).toBe(
      'local',
    );
  });

  it('classifies cli without remote endpoint as subscription and openrouter as metered', () => {
    expect(inferDefaultCostTier({ kind: 'cli', baseUrl: null })).toBe('subscription');
    expect(inferDefaultCostTier({ kind: 'openrouter' })).toBe('metered');
    expect(
      inferDefaultCostTier({ kind: 'custom', baseUrl: 'https://api.example.com/v1' }),
    ).toBe('metered');
  });

  it('respects explicit costTier override', () => {
    expect(inferDefaultCostTier({ kind: 'cli', costTier: 'metered' })).toBe('metered');
  });
});

describe('classifyUsageFailureReason', () => {
  it('separates 504 timeouts from generic crashes without altering classifyProviderFailure', () => {
    const input = {
      httpStatus: 504,
      errorCode: 'service_unavailable',
      errorMessage: 'Turn abc timed out after 120000ms (wall_clock)',
    };
    expect(classifyProviderFailure(input)).toBe('service_unavailable');
    expect(classifyUsageFailureReason(input)).toBe('timeout');
  });

  it('classifies 429, runner disconnects, auth failures, context overflow, and crashes', () => {
    expect(classifyUsageFailureReason({ httpStatus: 429, errorCode: '429' })).toBe('rate_limit');
    expect(classifyUsageFailureReason({ errorCode: 'runner_disconnected' })).toBe(
      'runner_disconnect',
    );
    expect(classifyUsageFailureReason({ httpStatus: 401, errorCode: 'unauthorized' })).toBe(
      'auth_failure',
    );
    expect(classifyUsageFailureReason({ errorCode: 'vram_exhausted' })).toBe('context_overflow');
    expect(classifyUsageFailureReason({ httpStatus: 500, errorMessage: 'boom' })).toBe('crash');
  });
});

describe('DashboardService', () => {
  async function createFixture() {
    const projectStore = new InMemoryProjectStore();
    const sessionStore = new InMemorySessionStore();
    const providerStore = new InMemoryProviderAccountStore(encKey);
    const usageStore = new InMemoryUsageLedgerStore();
    const shipStore = new InMemoryShipRunStore();
    const securityStore = new InMemorySecurityAuditStore();

    const service = new DashboardService({
      sessionStore,
      projectStore,
      providerStore,
      usageStore,
      shipStore,
      securityStore,
      listRunners: () => [
        {
          runnerId: 'runner-1',
          hostname: 'gpu-node-1',
          platform: 'linux',
          role: 'pooled',
          labels: ['gpu'],
          capabilities: [],
          activeTurnIds: ['turn-1'],
          maxConcurrentTurns: 2,
          connectedAt: new Date().toISOString(),
          lastHeartbeatAt: new Date().toISOString(),
        } as never,
      ],
    });

    return { projectStore, sessionStore, providerStore, usageStore, shipStore, securityStore, service };
  }

  it('builds Action Queue with stalled safeguard and excludes in_progress / medium findings', async () => {
    const f = await createFixture();
    const now = new Date('2026-12-27T19:00:00.000Z');
    const project = await f.projectStore.create({ name: 'AgentMesh' });

    const waiting = await f.sessionStore.create({
      projectId: project.id,
      title: 'Waiting Grill',
      mode: 'grill_me',
      phase: 'grill_me',
      status: 'waiting_user',
    });

    // Long-running local turn: created 60m ago, but lastActivityAt refreshed 5m ago -> NOT stalled!
    const longActive = await f.sessionStore.create({
      projectId: project.id,
      title: 'Long Local Turn',
      mode: 'autopilot',
      phase: 'implement',
      status: 'running',
    });
    await f.sessionStore.touchLastActivity([longActive.id], new Date(now.getTime() - 5 * 60_000));

    // Truly stalled session: no activity for > 30m -> FLAGGED stalled!
    const stalled = await f.sessionStore.create({
      projectId: project.id,
      title: 'Stalled Turn',
      mode: 'autopilot',
      phase: 'implement',
      status: 'running',
    });
    await f.sessionStore.touchLastActivity(
      [stalled.id],
      new Date(now.getTime() - DASHBOARD_STALLED_THRESHOLD_MS - 60_000),
    );

    const errored = await f.sessionStore.create({
      projectId: project.id,
      title: 'Failed Turn',
      mode: 'autopilot',
      phase: 'implement',
      status: 'error',
    });

    const failedShipSession = await f.sessionStore.create({
      projectId: project.id,
      title: 'Failed Ship Session',
      mode: 'autopilot',
      phase: 'ship',
      status: 'idle',
    });
    await f.shipStore.create({
      sessionId: failedShipSession.id,
      branchName: 'agentmesh/fail-ship',
      status: 'failed',
      lastError: 'CI failed',
    });

    const scan = await f.securityStore.createScan({
      projectId: project.id,
      triggerType: 'manual',
      status: 'completed',
    });
    await f.securityStore.upsertParsedFindings({
      projectId: project.id,
      repoId: null,
      scanId: scan.id,
      findings: [
        {
          fingerprint: 'fp-crit',
          category: 'vuln',
          severity: 'critical',
          ruleId: 'CVE-1',
          title: 'Critical vuln',
          description: null,
          filePath: 'package.json',
          startLine: 1,
          packageName: 'pkg',
          installedVer: '1.0.0',
          fixedVer: '1.0.1',
          redactedSnippet: null,
        },
        {
          fingerprint: 'fp-high-ip',
          category: 'vuln',
          severity: 'high',
          ruleId: 'CVE-2',
          title: 'High in progress',
          description: null,
          filePath: 'package.json',
          startLine: 2,
          packageName: 'pkg2',
          installedVer: '1.0.0',
          fixedVer: '1.0.1',
          redactedSnippet: null,
        },
        {
          fingerprint: 'fp-med',
          category: 'vuln',
          severity: 'medium',
          ruleId: 'CVE-3',
          title: 'Medium open',
          description: null,
          filePath: 'package.json',
          startLine: 3,
          packageName: 'pkg3',
          installedVer: '1.0.0',
          fixedVer: '1.0.1',
          redactedSnippet: null,
        },
      ],
    });
    const findings = await f.securityStore.listFindingsByProject(project.id);
    const highIp = findings.find((x) => x.fingerprint === 'fp-high-ip')!;
    await f.securityStore.markFindingsInProgress(project.id, [highIp.id], waiting.id);

    const overview = await f.service.getOverview(now);

    expect(overview.kpis.needsInput).toBe(1);
    expect(overview.kpis.running).toBe(2);
    expect(overview.kpis.openFindings).toBe(1); // Only open critical (in_progress high excluded)

    const queueIds = overview.attentionQueue.map((item) => item.id);
    expect(queueIds).toContain(`waiting:${waiting.id}`);
    expect(queueIds).toContain(`stalled:${stalled.id}`);
    expect(queueIds).not.toContain(`stalled:${longActive.id}`);
    expect(queueIds).toContain(`failed:${errored.id}`);
    expect(overview.attentionQueue.some((i) => i.kind === 'failed_ship')).toBe(true);
    expect(
      overview.attentionQueue.filter((i) => i.kind === 'security_finding').map((i) => i.title),
    ).toEqual(['Critical vuln']);
  });

  it('computes real cost tiers (ignoring fake CLI dollars), fallback causes, and model matrix', async () => {
    const f = await createFixture();
    const now = new Date('2026-12-27T19:00:00.000Z');
    const localProv = await f.providerStore.create({
      id: 'local-strata',
      name: 'Local Strata',
      kind: 'strata',
      harnessType: 'codex',
      modelId: 'qwen-32b',
    });
    const subProv = await f.providerStore.create({
      id: 'sub-copilot',
      name: 'GitHub Copilot',
      kind: 'cli',
      harnessType: 'copilot',
      modelId: 'gpt-5',
    });
    const meteredProv = await f.providerStore.create({
      id: 'metered-or',
      name: 'OpenRouter',
      kind: 'openrouter',
      harnessType: 'claude',
      modelId: 'sonnet-4',
    });

    // Legacy synthetic dollars on local/subscription MUST be excluded from meteredCostUsd
    await f.usageStore.record({
      providerId: localProv.id,
      modelId: 'qwen-32b',
      phase: 'implement',
      inputTokens: 1000,
      outputTokens: 500,
      costUsd: 9.99,
      durationMs: 4000,
      outcome: 'success',
      createdAt: new Date(now.getTime() - 2 * 60_000),
    });
    await f.usageStore.record({
      providerId: subProv.id,
      modelId: 'gpt-5',
      phase: 'grill_me',
      inputTokens: 800,
      outputTokens: 400,
      costUsd: 4.5,
      durationMs: 2500,
      outcome: '503_failover',
      failureReason: 'timeout',
      isFailover: true,
      createdAt: new Date(now.getTime() - 3 * 60_000),
    });
    await f.usageStore.record({
      providerId: meteredProv.id,
      modelId: 'sonnet-4',
      phase: 'pr_review',
      inputTokens: 600,
      outputTokens: 300,
      costUsd: 0.12,
      durationMs: 3200,
      outcome: 'success',
      createdAt: new Date(now.getTime() - 4 * 60_000),
    });
    // Prior period entry for delta pts
    await f.usageStore.record({
      providerId: meteredProv.id,
      modelId: 'sonnet-4',
      phase: 'implement',
      inputTokens: 500,
      outputTokens: 200,
      costUsd: 0.08,
      durationMs: 3000,
      outcome: 'success',
      createdAt: new Date(now.getTime() - 10 * 24 * 60 * 60 * 1000),
    });

    const analytics = await f.service.getAnalytics({ range: '7d' }, now);

    expect(analytics.kpis.meteredCostUsd).toBe(0.12);
    expect(analytics.kpis.meteredTurns).toBe(1);
    expect(analytics.kpis.localOffloadPct).toBeCloseTo(33.3, 1);
    expect(analytics.kpis.localOffloadDeltaPts).toBeCloseTo(33.3, 1);
    expect(analytics.kpis.fallbackCount).toBe(1);
    expect(analytics.kpis.fallbackBreakdown.timeout).toBe(1);
    expect(analytics.modelMatrix).toHaveLength(3);
  });

  it('supports the 14d analytics range window alongside 7d/30d', async () => {
    const f = await createFixture();
    const now = new Date('2026-12-27T19:00:00.000Z');
    const prov = await f.providerStore.create({
      id: 'prov-14d',
      name: 'Prov 14d',
      kind: 'cli',
      harnessType: 'copilot',
      modelId: 'gpt-5',
    });
    // 20 days old: outside a 14d window but inside 30d.
    await f.usageStore.record({
      providerId: prov.id,
      modelId: 'gpt-5',
      phase: 'implement',
      outcome: 'success',
      createdAt: new Date(now.getTime() - 20 * 24 * 60 * 60 * 1000),
    });
    // 5 days old: inside every window.
    await f.usageStore.record({
      providerId: prov.id,
      modelId: 'gpt-5',
      phase: 'implement',
      outcome: 'success',
      createdAt: new Date(now.getTime() - 5 * 24 * 60 * 60 * 1000),
    });

    const analytics14 = await f.service.getAnalytics({ range: '14d' }, now);
    expect(analytics14.range).toBe('14d');
    expect(Date.parse(analytics14.since)).toBe(now.getTime() - 14 * 24 * 60 * 60 * 1000);
    expect(analytics14.kpis.totalTurns).toBe(1);

    const analytics30 = await f.service.getAnalytics({ range: '30d' }, now);
    expect(analytics30.kpis.totalTurns).toBe(2);
  });

  it('honors custom overview limits while defaults stay 25 findings / 10 ships', async () => {
    const f = await createFixture();
    const now = new Date('2026-12-27T19:00:00.000Z');
    const project = await f.projectStore.create({ name: 'Limit Co' });

    const scan = await f.securityStore.createScan({
      projectId: project.id,
      triggerType: 'manual',
      status: 'completed',
    });
    await f.securityStore.upsertParsedFindings({
      projectId: project.id,
      repoId: null,
      scanId: scan.id,
      findings: Array.from({ length: 26 }, (_, i) => ({
        fingerprint: `fp-${i}`,
        category: 'vuln' as const,
        severity: 'high' as const,
        ruleId: `CVE-${i}`,
        title: `High finding ${i}`,
        description: null,
        filePath: 'package.json',
        startLine: i + 1,
        packageName: 'pkg',
        installedVer: '1.0.0',
        fixedVer: '1.0.1',
        redactedSnippet: null,
      })),
    });

    // 12 merged ship runs (newest first).
    for (let i = 0; i < 12; i++) {
      const session = await f.sessionStore.create({
        projectId: project.id,
        title: `Ship ${i}`,
        mode: 'autopilot',
        phase: 'ship',
        status: 'idle',
      });
      const run = await f.shipStore.create({
        sessionId: session.id,
        branchName: `agentmesh/ship-${i}`,
        status: 'completed',
      });
      await f.shipStore.update(run.id, { mergedAt: new Date(now.getTime() - i * 60_000) });
    }

    const capped = await f.service.getOverview(now, {
      maxAttentionFindings: 2,
      maxRecentShips: 2,
    });
    expect(
      capped.attentionQueue.filter((item) => item.kind === 'security_finding'),
    ).toHaveLength(2);
    expect(capped.recentShips).toHaveLength(2);
    // Queue totals still reflect the uncapped finding count.
    expect(capped.attentionQueueTotal).toBe(26);

    const defaults = await f.service.getOverview(now);
    expect(
      defaults.attentionQueue.filter((item) => item.kind === 'security_finding'),
    ).toHaveLength(25);
    expect(defaults.recentShips).toHaveLength(10);
  });

  it('reports runnerAttributionCoverage in getAnalyticsSnapshot without changing getAnalytics output', async () => {
    const f = await createFixture();
    const now = new Date('2026-12-27T19:00:00.000Z');
    const prov = await f.providerStore.create({
      id: 'prov-runner',
      name: 'Prov Runner',
      kind: 'cli',
      harnessType: 'copilot',
      modelId: 'gpt-5',
    });
    // In-window: 1 attributed, 1 whitespace-runnerId (counts as null), 1 null.
    await f.usageStore.record({
      providerId: prov.id,
      modelId: 'gpt-5',
      phase: 'implement',
      outcome: 'success',
      runnerId: 'runner-1',
      createdAt: new Date(now.getTime() - 60_000),
    });
    await f.usageStore.record({
      providerId: prov.id,
      modelId: 'gpt-5',
      phase: 'implement',
      outcome: 'success',
      runnerId: '   ',
      createdAt: new Date(now.getTime() - 120_000),
    });
    await f.usageStore.record({
      providerId: prov.id,
      modelId: 'gpt-5',
      phase: 'implement',
      outcome: 'success',
      createdAt: new Date(now.getTime() - 180_000),
    });
    // Cancelled turn is excluded from the analytics window slice.
    await f.usageStore.record({
      providerId: prov.id,
      modelId: 'gpt-5',
      phase: 'implement',
      outcome: 'cancelled',
      runnerId: 'runner-1',
      createdAt: new Date(now.getTime() - 240_000),
    });
    // Out-of-window turn.
    await f.usageStore.record({
      providerId: prov.id,
      modelId: 'gpt-5',
      phase: 'implement',
      outcome: 'success',
      runnerId: 'runner-1',
      createdAt: new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000),
    });

    const snapshot = await f.service.getAnalyticsSnapshot({ range: '7d' }, now);
    expect(snapshot.runnerAttributionCoverage).toEqual({
      totalTurns: 3,
      attributedTurns: 1,
      nullRunnerTurns: 2,
      coveragePct: 33.3,
    });

    const plain = await f.service.getAnalytics({ range: '7d' }, now);
    expect(plain).toEqual(snapshot.analytics);
    expect(plain.kpis.totalTurns).toBe(3);
  });

  it('computes first-pass review rate with exact counts and excludes skipped/unreviewed runs', async () => {
    const f = await createFixture();
    const pipeline = (overrides: Partial<ShipPipelineDetails> = {}): ShipPipelineDetails => ({
      prChecks: [],
      releaseWorkflowStatus: 'none',
      releasePublished: false,
      releaseDraft: false,
      ...overrides,
    });

    async function addShipRun(overrides: {
      ciStatus?: 'unknown' | 'pending' | 'passing' | 'failing';
      ciFixAttempts?: number;
      reviewFixAttempts?: number;
      pipelineDetails?: ShipPipelineDetails | null;
      mergedAt?: Date | null;
    }) {
      const session = await f.sessionStore.create({
        title: `Ship ${Math.random().toString(36).slice(2, 8)}`,
        mode: 'autopilot',
        phase: 'ship',
        status: 'idle',
      });
      const run = await f.shipStore.create({
        sessionId: session.id,
        branchName: 'agentmesh/first-pass',
        status: 'completed',
        ciStatus: overrides.ciStatus ?? 'unknown',
        ciFixAttempts: overrides.ciFixAttempts ?? 0,
        reviewFixAttempts: overrides.reviewFixAttempts ?? 0,
        pipelineDetails: overrides.pipelineDetails ?? null,
      });
      if (overrides.mergedAt) {
        await f.shipStore.update(run.id, { mergedAt: overrides.mergedAt });
      }
      return run;
    }

    const mergedAt = new Date();

    // 1. approve + 0 review fixes → evaluated, first-pass; CI passing + 0 fixes → CI first-pass
    await addShipRun({
      ciStatus: 'passing',
      ciFixAttempts: 0,
      pipelineDetails: pipeline({ reviewVerdict: 'approve' }),
    });
    // 2. comment + 0 review fixes → evaluated, first-pass (comment clears review)
    await addShipRun({
      ciStatus: 'passing',
      ciFixAttempts: 0,
      pipelineDetails: pipeline({ reviewVerdict: 'comment' }),
    });
    // 3. approve but needed a review fix loop → evaluated, NOT first-pass; CI first-pass
    await addShipRun({
      ciStatus: 'passing',
      ciFixAttempts: 0,
      reviewFixAttempts: 1,
      pipelineDetails: pipeline({ reviewVerdict: 'approve' }),
    });
    // 4. request_changes with 0 fix attempts → evaluated, NOT first-pass; CI failing + fixes → not first-pass
    await addShipRun({
      ciStatus: 'failing',
      ciFixAttempts: 2,
      pipelineDetails: pipeline({ reviewVerdict: 'request_changes' }),
    });
    // 5. skipPrReview → excluded from review denominator even with verdict + fix attempts; CI unknown → excluded
    await addShipRun({
      ciStatus: 'unknown',
      reviewFixAttempts: 1,
      pipelineDetails: pipeline({ skipPrReview: true, reviewVerdict: 'approve' }),
    });
    // 6. merged, no verdict, no review fixes → excluded from review; merged → CI-evaluated first-pass
    await addShipRun({ ciStatus: 'unknown', ciFixAttempts: 0, mergedAt });
    // 7. failed with no pipeline details → excluded from both
    await addShipRun({ ciStatus: 'unknown' });

    const analytics = await f.service.getAnalytics({ range: '7d' }, new Date());

    // Review: evaluated = {1,2,3,4} = 4; first-pass = {1,2} = 2 → 50%
    expect(analytics.kpis.firstPassReviewRate).toBe(50);
    expect(analytics.shipQuality.firstPassReviewRate).toBe(50);
    expect(analytics.shipQuality.firstPassReviewPassed).toBe(2);
    expect(analytics.shipQuality.firstPassReviewTotal).toBe(4);
    // CI: evaluated = {1,2,3,4,6} = 5; first-pass = {1,2,3,6} = 4 → 80%
    expect(analytics.kpis.firstPassCiRate).toBe(80);
    expect(analytics.shipQuality.firstPassCiRate).toBe(80);
    expect(analytics.shipQuality.firstPassCiPassed).toBe(4);
    expect(analytics.shipQuality.firstPassCiTotal).toBe(5);
    // Fix-attempt / pass averages divide ONLY by evaluated runs (5 CI-evaluated,
    // 4 reviewed) — never by all 7 window ship runs. Run 4 carries the only
    // 2 CI fixes; run 3 the only review fix.
    expect(analytics.shipQuality.avgCiFixAttempts).toBe(0.4); // 2 / 5
    expect(analytics.shipQuality.avgCiPasses).toBe(1.4); // (5 + 2) / 5
    expect(analytics.shipQuality.avgReviewFixAttempts).toBe(0.25); // 1 / 4
    expect(analytics.shipQuality.avgReviewPasses).toBe(1.25); // (4 + 1) / 4
    // KPI cards mirror shipQuality
    expect(analytics.kpis.avgCiPasses).toBe(analytics.shipQuality.avgCiPasses);
    expect(analytics.kpis.avgReviewPasses).toBe(analytics.shipQuality.avgReviewPasses);
  });

  it('returns null first-pass review rate when no PR reviews are evaluated', async () => {
    const f = await createFixture();
    const session = await f.sessionStore.create({
      title: 'Unreviewed ship',
      mode: 'autopilot',
      phase: 'ship',
      status: 'idle',
    });
    await f.shipStore.create({
      sessionId: session.id,
      branchName: 'agentmesh/no-review',
      status: 'failed',
    });

    const analytics = await f.service.getAnalytics({ range: '7d' }, new Date());

    expect(analytics.kpis.firstPassReviewRate).toBeNull();
    expect(analytics.kpis.firstPassCiRate).toBeNull();
    expect(analytics.kpis.avgCiPasses).toBeNull();
    expect(analytics.kpis.avgReviewPasses).toBeNull();
    expect(analytics.shipQuality.firstPassReviewRate).toBeNull();
    expect(analytics.shipQuality.firstPassReviewPassed).toBe(0);
    expect(analytics.shipQuality.firstPassReviewTotal).toBe(0);
    expect(analytics.shipQuality.firstPassCiPassed).toBe(0);
    expect(analytics.shipQuality.firstPassCiTotal).toBe(0);
    expect(analytics.shipQuality.avgCiFixAttempts).toBeNull();
    expect(analytics.shipQuality.avgCiPasses).toBeNull();
    expect(analytics.shipQuality.avgReviewFixAttempts).toBeNull();
    expect(analytics.shipQuality.avgReviewPasses).toBeNull();
  });

  it('exposes exact successTurns and failoverOutTurns counts in the model matrix', async () => {
    const f = await createFixture();
    const provider = await f.providerStore.create({
      id: 'matrix-prov',
      name: 'Matrix Provider',
      kind: 'strata',
      harnessType: 'codex',
      modelId: 'qwen-32b',
    });
    const createdAt = new Date(Date.now() - 60_000);

    // One clean success + one failed-over turn in the implement phase
    await f.usageStore.record({
      providerId: provider.id,
      modelId: 'qwen-32b',
      phase: 'implement',
      outcome: 'success',
      durationMs: 1000,
      createdAt,
    });
    await f.usageStore.record({
      providerId: provider.id,
      modelId: 'qwen-32b',
      phase: 'implement',
      outcome: '503_failover',
      failureReason: 'timeout',
      isFailover: true,
      durationMs: 2000,
      createdAt,
    });

    const analytics = await f.service.getAnalytics({ range: '7d' }, new Date());
    const row = analytics.modelMatrix.find((r) => r.providerId === provider.id)!;

    expect(row.totalTurns).toBe(2);
    expect(row.successTurns).toBe(1);
    expect(row.successRate).toBe(50);
    expect(row.phases.implement).toMatchObject({
      turns: 2,
      successRate: 50,
      successTurns: 1,
    });
    expect(row.fallbackOutPct).toBe(50);
    expect(row.failoverOutTurns).toBe(1);
    // Empty phases carry zero counts
    expect(row.phases.grill_plan).toMatchObject({ turns: 0, successTurns: 0 });
    // A model with turns but no attributed PRs surfaces zeroed/null ship quality
    expect(row.shipQuality).toEqual({
      attributedPrs: 0,
      mergedPrs: 0,
      mixedPrs: 0,
      ciEvaluated: 0,
      firstPassCiPassed: 0,
      firstPassCiRate: null,
      avgCiPasses: null,
      avgCiFixAttempts: null,
      reviewEvaluated: 0,
      firstPassReviewPassed: 0,
      firstPassReviewRate: null,
      avgReviewPasses: null,
      avgReviewFixAttempts: null,
    });
  });

  it('attributes ship runs to the primary implement model and surfaces per-model ship quality', async () => {
    const f = await createFixture();
    const t0 = new Date();
    const dayMs = 24 * 60 * 60 * 1000;
    const hourMs = 60 * 60 * 1000;
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    const provA = await f.providerStore.create({
      id: 'attr-a', name: 'Attr A', kind: 'strata', harnessType: 'codex', modelId: 'model-a',
    });
    const provB = await f.providerStore.create({
      id: 'attr-b', name: 'Attr B', kind: 'openrouter', harnessType: 'claude', modelId: 'model-b',
    });
    const provC = await f.providerStore.create({
      id: 'attr-c', name: 'Attr C', kind: 'cli', harnessType: 'copilot', modelId: 'model-c',
    });
    const provD = await f.providerStore.create({
      id: 'attr-d', name: 'Attr D', kind: 'strata', harnessType: 'codex', modelId: 'model-d',
    });
    const provE = await f.providerStore.create({
      id: 'attr-e', name: 'Attr E', kind: 'strata', harnessType: 'codex', modelId: 'model-e',
    });

    const addSession = (title: string) =>
      f.sessionStore.create({ title, mode: 'autopilot', phase: 'ship', status: 'idle' });

    // s1 — mixed implement turns: provB burned the most tokens → primary model,
    // and the PR counts as mixed-model.
    const s1 = await addSession('Mixed PR');
    await f.usageStore.record({
      sessionId: s1.id, providerId: provA.id, modelId: 'model-a', phase: 'implement',
      inputTokens: 100, outputTokens: 50, outcome: 'success',
      createdAt: new Date(t0.getTime() - 5 * dayMs),
    });
    await f.usageStore.record({
      sessionId: s1.id, providerId: provA.id, modelId: 'model-a', phase: 'implement',
      inputTokens: 100, outputTokens: 50, outcome: 'success',
      createdAt: new Date(t0.getTime() - 5 * dayMs + 30 * 60 * 1000),
    });
    await f.usageStore.record({
      sessionId: s1.id, providerId: provB.id, modelId: 'model-b', phase: 'implement',
      inputTokens: 900, outputTokens: 100, outcome: 'success',
      createdAt: new Date(t0.getTime() - 5 * dayMs + hourMs),
    });
    await f.shipStore.create({
      sessionId: s1.id, branchName: 'agentmesh/mixed', status: 'completed', ciStatus: 'passing',
    });

    // s2 — cancelled implement turns never win attribution despite huge tokens.
    const s2 = await addSession('Cancelled turn PR');
    await f.usageStore.record({
      sessionId: s2.id, providerId: provA.id, modelId: 'model-a', phase: 'implement',
      inputTokens: 500, outputTokens: 250, outcome: 'success',
      createdAt: new Date(t0.getTime() - 4 * dayMs),
    });
    await f.usageStore.record({
      sessionId: s2.id, providerId: provB.id, modelId: 'model-b', phase: 'implement',
      inputTokens: 9999, outputTokens: 0, outcome: 'cancelled',
      createdAt: new Date(t0.getTime() - 4 * dayMs + hourMs),
    });
    await f.shipStore.create({
      sessionId: s2.id, branchName: 'agentmesh/single', status: 'completed',
      ciStatus: 'failing', ciFixAttempts: 2,
    });

    // s3 — two PRs in one session: each run attributes to the implement turns
    // created after the previous run boundary (slice preference).
    const s3 = await addSession('Two PR session');
    await f.usageStore.record({
      sessionId: s3.id, providerId: provA.id, modelId: 'model-a', phase: 'implement',
      inputTokens: 100, outputTokens: 0, outcome: 'success',
      createdAt: new Date(t0.getTime() - 3 * dayMs),
    });
    await f.shipStore.create({
      sessionId: s3.id, branchName: 'agentmesh/pr-1', status: 'completed', ciStatus: 'passing',
    });
    await sleep(5);
    await f.usageStore.record({
      sessionId: s3.id, providerId: provB.id, modelId: 'model-b', phase: 'implement',
      inputTokens: 200, outputTokens: 0, outcome: 'success',
    });
    await sleep(5);
    await f.shipStore.create({
      sessionId: s3.id, branchName: 'agentmesh/pr-2', status: 'completed', ciStatus: 'passing',
    });

    // s4 — no implement turns: falls back to the latest non-review turn
    // (the second grill turn; pr_review turns are never used for attribution).
    const s4 = await addSession('Fallback PR');
    await f.usageStore.record({
      sessionId: s4.id, providerId: provC.id, modelId: 'model-c', phase: 'grill_me',
      inputTokens: 10, outputTokens: 5, outcome: 'success',
      createdAt: new Date(t0.getTime() - 2 * dayMs),
    });
    await f.usageStore.record({
      sessionId: s4.id, providerId: provC.id, modelId: 'model-c', phase: 'grill_me',
      inputTokens: 10, outputTokens: 5, outcome: 'error', failureReason: 'crash',
      createdAt: new Date(t0.getTime() - 2 * dayMs + hourMs),
    });
    await f.usageStore.record({
      sessionId: s4.id, providerId: provD.id, modelId: 'model-d', phase: 'pr_review',
      inputTokens: 5, outputTokens: 5, outcome: 'success',
      createdAt: new Date(t0.getTime() - 2 * dayMs + 2 * hourMs),
    });
    await f.shipStore.create({
      sessionId: s4.id, branchName: 'agentmesh/fallback', status: 'completed',
      ciStatus: 'passing', reviewFixAttempts: 1,
      pipelineDetails: {
        prChecks: [],
        releaseWorkflowStatus: 'none',
        releasePublished: false,
        releaseDraft: false,
        reviewVerdict: 'approve',
      },
    });

    // s5 — only a pr_review turn recorded on the parent session → unattributed
    // (the run stays in global totals but no per-model row claims it).
    const s5 = await addSession('Reviewer-only PR');
    await f.usageStore.record({
      sessionId: s5.id, providerId: provD.id, modelId: 'model-d', phase: 'pr_review',
      inputTokens: 5, outputTokens: 5, outcome: 'success',
      createdAt: new Date(t0.getTime() - dayMs),
    });
    await f.shipStore.create({
      sessionId: s5.id, branchName: 'agentmesh/reviewer-only', status: 'completed',
      ciStatus: 'passing',
    });

    // s6 — ship-only model: the implement turn predates the 7d window, so the
    // model appears with zero turns but real PR quality.
    const s6 = await addSession('Pre-window PR');
    await f.usageStore.record({
      sessionId: s6.id, providerId: provE.id, modelId: 'model-e', phase: 'implement',
      inputTokens: 300, outputTokens: 100, outcome: 'success',
      createdAt: new Date(t0.getTime() - 10 * dayMs),
    });
    await f.shipStore.create({
      sessionId: s6.id, branchName: 'agentmesh/pre-window', status: 'completed',
      ciStatus: 'passing',
    });

    const analytics = await f.service.getAnalytics({ range: '7d' }, new Date());

    // Global totals keep unattributed runs (s5) even though no model claims them:
    // 7 runs, 7 CI-evaluated, 6 first-pass (run 2 needed 2 fixes) → 1.29 passes.
    expect(analytics.shipQuality.totalShipRuns).toBe(7);
    expect(analytics.shipQuality.avgCiPasses).toBe(1.29);
    expect(analytics.shipQuality.avgCiFixAttempts).toBe(0.29);

    expect(analytics.modelMatrix.map((r) => r.providerId)).toEqual([
      'attr-a', // 4 turns, 2 attributed PRs
      'attr-b', // 2 turns, 2 attributed PRs (1 mixed)
      'attr-c', // 2 turns, 1 attributed PR
      'attr-d', // 2 turns, 0 attributed PRs
      'attr-e', // 0 turns, 1 attributed PR (implement predated the window)
    ]);

    const rowA = analytics.modelMatrix.find((r) => r.providerId === 'attr-a')!;
    expect(rowA.totalTurns).toBe(4);
    expect(rowA.successTurns).toBe(4);
    expect(rowA.successRate).toBe(100);
    expect(rowA.shipQuality).toMatchObject({
      attributedPrs: 2,
      mergedPrs: 0,
      mixedPrs: 0,
      ciEvaluated: 2,
      firstPassCiPassed: 1,
      firstPassCiRate: 50,
      avgCiPasses: 2,
      avgCiFixAttempts: 1,
      reviewEvaluated: 0,
      firstPassReviewRate: null,
      avgReviewPasses: null,
    });

    const rowB = analytics.modelMatrix.find((r) => r.providerId === 'attr-b')!;
    expect(rowB.shipQuality).toMatchObject({
      attributedPrs: 2,
      mixedPrs: 1,
      ciEvaluated: 2,
      firstPassCiPassed: 2,
      firstPassCiRate: 100,
      avgCiPasses: 1,
    });
    // The cancelled s2 turn never counts toward turns or attribution.
    expect(rowB.totalTurns).toBe(2);
    expect(rowB.successRate).toBe(100);

    const rowC = analytics.modelMatrix.find((r) => r.providerId === 'attr-c')!;
    expect(rowC.shipQuality).toMatchObject({
      attributedPrs: 1,
      ciEvaluated: 1,
      firstPassCiRate: 100,
      avgCiPasses: 1,
      reviewEvaluated: 1,
      firstPassReviewPassed: 0,
      firstPassReviewRate: 0,
      avgReviewPasses: 2,
      avgReviewFixAttempts: 1,
    });
    // Fallback attribution picked the latest non-review turn (the errored one).
    expect(rowC.totalTurns).toBe(2);
    expect(rowC.successTurns).toBe(1);
    expect(rowC.successRate).toBe(50);

    const rowD = analytics.modelMatrix.find((r) => r.providerId === 'attr-d')!;
    expect(rowD.shipQuality.attributedPrs).toBe(0);
    expect(rowD.shipQuality.firstPassCiRate).toBeNull();
    expect(rowD.shipQuality.avgCiPasses).toBeNull();
    expect(rowD.totalTurns).toBe(2);

    // Ship-only model: PR quality is shown, turn metrics render as null.
    const rowE = analytics.modelMatrix.find((r) => r.providerId === 'attr-e')!;
    expect(rowE.totalTurns).toBe(0);
    expect(rowE.successTurns).toBe(0);
    expect(rowE.successRate).toBeNull();
    expect(rowE.fallbackOutPct).toBeNull();
    expect(rowE.medianTurnMs).toBeNull();
    expect(rowE.shipQuality).toMatchObject({
      attributedPrs: 1,
      ciEvaluated: 1,
      firstPassCiPassed: 1,
      firstPassCiRate: 100,
      avgCiPasses: 1,
    });
    // Zero-turn models stay out of the latency table.
    expect(
      analytics.speedBottlenecks.byModel.some((m) => m.providerId === 'attr-e'),
    ).toBe(false);
  });

  it('registers dashboard and scan-all routes skipping already-scanning projects', async () => {
    const f = await createFixture();
    const pScanning = await f.projectStore.create({ name: 'Already Scanning' });
    await f.projectStore.linkRepo(pScanning.id, 'repo-1', true);
    await f.securityStore.createScan({
      projectId: pScanning.id,
      repoId: 'repo-1',
      triggerType: 'manual',
      status: 'running',
    });

    const securityService = new SecurityAuditService({
      securityStore: f.securityStore,
      projectStore: f.projectStore,
      repoStore: { getById: vi.fn(), getDecryptedGithubPat: vi.fn() } as never,
      runnerHub: { hasTrivyRunner: () => true } as never,
      orchestrator: {} as never,
    });

    const app = Fastify();
    registerDashboardRoutes(app, { dashboardService: f.service });
    registerSecurityRoutes(app, {
      securityStore: f.securityStore,
      securityService,
    });

    const ovRes = await app.inject({ method: 'GET', url: '/api/dashboard/overview' });
    expect(ovRes.statusCode).toBe(200);

    const anRes = await app.inject({ method: 'GET', url: '/api/dashboard/analytics?range=30d' });
    expect(anRes.statusCode).toBe(200);

    const scanRes = await app.inject({ method: 'POST', url: '/api/security/scan-all' });
    expect(scanRes.statusCode).toBe(202);
    const body = scanRes.json();
    expect(body.skipped).toEqual([
      {
        projectId: pScanning.id,
        projectName: 'Already Scanning',
        reason: 'already_scanning',
      },
    ]);

    await app.close();
  });

  it('does not double-count succeeded or cancelled fallback attempts in Analytics or Pulse', async () => {
    const f = await createFixture();
    const now = new Date('2026-12-27T19:00:00.000Z');
    const primary = await f.providerStore.create({
      id: 'primary-cli',
      name: 'Primary CLI',
      kind: 'cli',
      harnessType: 'copilot',
      modelId: 'gpt-5',
    });
    const fallback = await f.providerStore.create({
      id: 'fallback-local',
      name: 'Fallback Local',
      kind: 'strata',
      harnessType: 'codex',
      modelId: 'qwen-32b',
    });

    // Primary failed and triggered failover (1 real fallback trigger)
    await f.usageStore.record({
      providerId: primary.id,
      modelId: 'gpt-5',
      phase: 'implement',
      outcome: '503_failover',
      failureReason: 'timeout',
      isFailover: true,
      durationMs: 5000,
      createdAt: new Date(now.getTime() - 2 * 60_000),
    });
    // Succeeding fallback attempt — even if tagged isFailover=true (legacy), must NOT be counted
    await f.usageStore.record({
      providerId: fallback.id,
      modelId: 'qwen-32b',
      phase: 'implement',
      outcome: 'success',
      isFailover: true,
      fallbackFromProviderId: primary.id,
      durationMs: 3000,
      createdAt: new Date(now.getTime() - 1 * 60_000),
    });

    const analytics = await f.service.getAnalytics({ range: '7d' }, now);
    const overview = await f.service.getOverview(now);

    expect(overview.pulse7d.fallbackCount).toBe(1);
    expect(analytics.kpis.fallbackCount).toBe(1);
    expect(analytics.kpis.fallbackBreakdown.timeout).toBe(1);
    expect(analytics.kpis.fallbackBreakdown.other).toBe(0);

    const primaryRow = analytics.modelMatrix.find((r) => r.providerId === primary.id)!;
    const fallbackRow = analytics.modelMatrix.find((r) => r.providerId === fallback.id)!;
    expect(primaryRow.fallbackOutPct).toBe(100);
    expect(fallbackRow.fallbackOutPct).toBe(0);
  });

  it('rejects retryLastTurn on a shipping session with 409 without clobbering status', async () => {
    const f = await createFixture();
    const session = await f.sessionStore.create({
      title: 'Shipping session',
      mode: 'autopilot',
      phase: 'ship',
      status: 'shipping',
    });
    await f.sessionStore.appendMessage({
      sessionId: session.id,
      role: 'user',
      content: 'Ship this feature',
    });

    const { SessionOrchestrator, SessionShippingConflictError } = await import(
      '../sessions/session-orchestrator.js'
    );
    const { InMemoryRoutingPolicyStore } = await import(
      '../routing/policy-store.js'
    );
    const { QuotaHealthTracker } = await import('../routing/quota-health.js');
    const { SessionEventBus } = await import('../sessions/event-bus.js');
    const { InMemoryRepoStore } = await import('../repos/repo-service.js');

    const orchestrator = new SessionOrchestrator({
      sessionStore: f.sessionStore,
      repoStore: new InMemoryRepoStore(encKey),
      providerStore: f.providerStore,
      policyStore: new InMemoryRoutingPolicyStore(),
      usageStore: f.usageStore,
      quotaHealth: new QuotaHealthTracker(f.providerStore),
      runnerDispatcher: {} as never,
      eventBus: new SessionEventBus(),
    });

    await expect(orchestrator.retryLastTurn(session.id)).rejects.toBeInstanceOf(
      SessionShippingConflictError,
    );
    const after = await f.sessionStore.getById(session.id);
    expect(after?.status).toBe('shipping');
  });

  it('pushes since filter into SQL in DrizzleSessionStore.listPhaseEvents', async () => {
    const { DrizzleSessionStore } = await import('../sessions/session-store.js');
    let whereCalled = false;
    const fakeDb = {
      select() {
        return {
          from() {
            return {
              where() {
                whereCalled = true;
                return {
                  orderBy: async () => [],
                };
              },
              orderBy: async () => [],
            };
          },
        };
      },
    };
    const store = new DrizzleSessionStore(fakeDb as never);
    const rows = await store.listPhaseEvents(new Date('2026-12-20T00:00:00.000Z'));
    expect(rows).toEqual([]);
    expect(whereCalled).toBe(true);
  });

  it('touches session lastActivityAt on ShipRunner.tickRun even outside pending CI', async () => {
    const f = await createFixture();
    const { ShipRunner } = await import('../ship/ship-runner.js');
    const { InMemoryRepoStore } = await import('../repos/repo-service.js');
    const repoStore = new InMemoryRepoStore(encKey);
    const repo = await repoStore.create({
      slug: 'ck/demo',
      name: 'demo',
      cloneUrl: 'https://github.com/ck/demo.git',
      defaultBranch: 'main',
    });
    const session = await f.sessionStore.create({
      repoId: repo.id,
      title: 'Long PR review ship',
      mode: 'autopilot',
      phase: 'ship',
      status: 'shipping',
    });
    const shipRun = await f.shipStore.create({
      sessionId: session.id,
      branchName: 'agentmesh/long-ship',
      status: 'pr_open',
      prNumber: 42,
    });
    const touchSpy = vi.spyOn(f.sessionStore, 'touchLastActivity');
    const shipRunner = new ShipRunner({
      shipStore: f.shipStore,
      sessionStore: f.sessionStore,
      repoStore,
      runnerDispatcher: {} as never,
      sessionOrchestrator: {} as never,
      eventBus: { publish: vi.fn() } as never,
    });

    await shipRunner.tickRun(shipRun);
    expect(touchSpy).toHaveBeenCalledWith([session.id], expect.any(Date));
  });

  it('excludes idle/error/archived phase events and benchmark sessions while including pr_review child sessions in Analytics phaseDurations', async () => {
    const f = await createFixture();
    const now = new Date('2026-12-27T19:00:00.000Z');
    const idleSession = await f.sessionStore.create({
      title: 'Parked Idle Session',
      mode: 'autopilot',
      phase: 'implement',
      status: 'idle',
    });
    const errorSession = await f.sessionStore.create({
      title: 'Errored Session',
      mode: 'autopilot',
      phase: 'implement',
      status: 'error',
    });
    const benchSession = await f.sessionStore.create({
      title: 'Benchmark Cell Session',
      mode: 'autopilot',
      phase: 'implement',
      status: 'running',
      benchmarkCellId: 'cell-1',
    });
    const childSession = await f.sessionStore.create({
      title: 'PR Review Child Session',
      sessionKind: 'pr_review',
      mode: 'grill_me',
      phase: 'pr_review',
      status: 'running',
    });
    const activeSession = await f.sessionStore.create({
      title: 'Real Active Session',
      mode: 'autopilot',
      phase: 'implement',
      status: 'running',
    });

    const listSpy = vi.spyOn(f.sessionStore, 'listPhaseEvents').mockResolvedValue([
      {
        id: 'ev-idle',
        sessionId: idleSession.id,
        phase: 'implement',
        status: 'idle',
        enteredAt: new Date(now.getTime() - 6 * 24 * 60 * 60 * 1000).toISOString(),
        exitedAt: null,
        durationMs: null,
      },
      {
        id: 'ev-error',
        sessionId: errorSession.id,
        phase: 'implement',
        status: 'error',
        enteredAt: new Date(now.getTime() - 5 * 24 * 60 * 60 * 1000).toISOString(),
        exitedAt: null,
        durationMs: null,
      },
      {
        id: 'ev-bench',
        sessionId: benchSession.id,
        phase: 'implement',
        status: 'running',
        enteredAt: new Date(now.getTime() - 10 * 60_000).toISOString(),
        exitedAt: now.toISOString(),
        durationMs: 10 * 60_000,
      },
      {
        id: 'ev-child',
        sessionId: childSession.id,
        phase: 'pr_review',
        status: 'running',
        enteredAt: new Date(now.getTime() - 5 * 60_000).toISOString(),
        exitedAt: now.toISOString(),
        durationMs: 5 * 60_000,
      },
      {
        id: 'ev-active',
        sessionId: activeSession.id,
        phase: 'implement',
        status: 'running',
        enteredAt: new Date(now.getTime() - 2 * 60_000).toISOString(),
        exitedAt: now.toISOString(),
        durationMs: 2 * 60_000,
      },
    ]);

    const analytics = await f.service.getAnalytics({ range: '7d' }, now);

    // Must pass standard + pr_review child session IDs even when projectId is omitted
    const passedSessionIds = listSpy.mock.calls[0]?.[1];
    expect(passedSessionIds).toBeDefined();
    expect(passedSessionIds).toContain(activeSession.id);
    expect(passedSessionIds).toContain(childSession.id);
    expect(passedSessionIds).not.toContain(benchSession.id);

    // Active compute windows: pr_review child (5m) and standard active session (2m) both count;
    // benchmark, idle, and error events stay excluded. Sorted by totalMs descending.
    const durations = analytics.speedBottlenecks.phaseDurations;
    expect(durations).toHaveLength(2);
    const reviewRow = durations.find((d) => d.phase === 'pr_review');
    expect(reviewRow).toMatchObject({
      phase: 'pr_review',
      kind: 'active_compute',
      totalMs: 5 * 60_000,
      eventCount: 1,
    });
    const implementRow = durations.find((d) => d.phase === 'implement');
    expect(implementRow).toMatchObject({
      phase: 'implement',
      kind: 'active_compute',
      totalMs: 2 * 60_000,
      eventCount: 1,
    });
  });

  it('counts pr_review child session usage in Analytics for All Projects and project-filtered views', async () => {
    const f = await createFixture();
    const now = new Date('2026-12-27T19:00:00.000Z');
    const subProv = await f.providerStore.create({
      id: 'sub-review-copilot',
      name: 'Review Copilot',
      kind: 'cli',
      harnessType: 'copilot',
      modelId: 'gpt-5',
    });

    const project = await f.projectStore.create({ name: 'Review Analytics' });
    const parent = await f.sessionStore.create({
      projectId: project.id,
      title: 'Parent ship session',
      mode: 'autopilot',
      phase: 'ship',
      status: 'idle',
    });
    const child = await f.sessionStore.create({
      projectId: project.id,
      parentSessionId: parent.id,
      sessionKind: 'pr_review',
      title: 'PR Review: #42',
      mode: 'autopilot',
      phase: 'pr_review',
      status: 'idle',
    });
    const benchSession = await f.sessionStore.create({
      title: 'Benchmark session',
      mode: 'autopilot',
      phase: 'implement',
      status: 'running',
      benchmarkCellId: 'cell-1',
    });

    // Usage recorded against the real child session id (as SessionOrchestrator does)
    await f.usageStore.record({
      sessionId: child.id,
      providerId: subProv.id,
      modelId: 'gpt-5',
      phase: 'pr_review',
      inputTokens: 1000,
      outputTokens: 500,
      durationMs: 3000,
      outcome: 'success',
      createdAt: new Date(now.getTime() - 30 * 60_000),
    });
    await f.usageStore.record({
      sessionId: parent.id,
      providerId: subProv.id,
      modelId: 'gpt-5',
      phase: 'implement',
      inputTokens: 200,
      outputTokens: 100,
      durationMs: 2000,
      outcome: 'success',
      createdAt: new Date(now.getTime() - 60 * 60_000),
    });
    await f.usageStore.record({
      sessionId: benchSession.id,
      providerId: subProv.id,
      modelId: 'gpt-5',
      phase: 'implement',
      inputTokens: 50,
      outputTokens: 25,
      durationMs: 1000,
      outcome: 'success',
      createdAt: new Date(now.getTime() - 90 * 60_000),
    });

    const cases: Array<{ range: '7d'; projectId?: string }> = [
      { range: '7d' },
      { range: '7d', projectId: project.id },
    ];
    for (const params of cases) {
      const analytics = await f.service.getAnalytics(params, now);

      // Benchmark turns stay excluded; parent + pr_review child both count
      expect(analytics.kpis.totalTurns).toBe(2);

      // Review bucket now populated from the pr_review child session
      const review = analytics.costTierByPhase.find((b) => b.bucket === 'review')!;
      expect(review).toMatchObject({
        subscriptionTurns: 1,
        subscriptionTokens: 1500,
      });
      const implement = analytics.costTierByPhase.find((b) => b.bucket === 'implement')!;
      expect(implement).toMatchObject({
        subscriptionTurns: 1,
        subscriptionTokens: 300,
      });

      // Model capability matrix Review column reflects the child session
      const matrixRow = analytics.modelMatrix.find((r) => r.providerId === subProv.id)!;
      expect(matrixRow.phases.review).toEqual({ turns: 1, successRate: 100, successTurns: 1 });

      expect(analytics.projectId).toBe(params.projectId ?? null);
    }
  });

  it('includes pr_review child turns in Overview pulse7d while keeping operational views standard-only', async () => {
    const f = await createFixture();
    const now = new Date('2026-12-27T19:00:00.000Z');
    const subProv = await f.providerStore.create({
      id: 'sub-pulse-copilot',
      name: 'Pulse Copilot',
      kind: 'cli',
      harnessType: 'copilot',
      modelId: 'gpt-5',
    });

    const project = await f.projectStore.create({ name: 'Pulse Review' });
    const parent = await f.sessionStore.create({
      projectId: project.id,
      title: 'Parent idle session',
      mode: 'autopilot',
      phase: 'ship',
      status: 'idle',
    });
    const child = await f.sessionStore.create({
      projectId: project.id,
      parentSessionId: parent.id,
      sessionKind: 'pr_review',
      title: 'PR Review: #7',
      mode: 'autopilot',
      phase: 'pr_review',
      status: 'running',
    });
    const benchSession = await f.sessionStore.create({
      title: 'Benchmark session',
      mode: 'autopilot',
      phase: 'implement',
      status: 'running',
      benchmarkCellId: 'cell-2',
    });

    await f.usageStore.record({
      sessionId: child.id,
      providerId: subProv.id,
      modelId: 'gpt-5',
      phase: 'pr_review',
      inputTokens: 100,
      outputTokens: 50,
      durationMs: 2000,
      outcome: 'success',
      createdAt: new Date(now.getTime() - 5 * 60_000),
    });
    await f.usageStore.record({
      sessionId: benchSession.id,
      providerId: subProv.id,
      modelId: 'gpt-5',
      phase: 'implement',
      inputTokens: 10,
      outputTokens: 5,
      durationMs: 1000,
      outcome: 'success',
      createdAt: new Date(now.getTime() - 4 * 60_000),
    });

    const overview = await f.service.getOverview(now);

    // Pulse strip counts the pr_review child turn and excludes the benchmark turn
    expect(overview.pulse7d.totalTurns).toBe(1);
    expect(overview.pulse7d.medianTurnMs).toBe(2000);

    // Operational views remain standard-only: an idle parent yields no running KPI,
    // and the running pr_review child / benchmark sessions never surface.
    expect(overview.kpis.running).toBe(0);
    expect(overview.activeSessions.map((s) => s.id)).not.toContain(child.id);
    expect(overview.activeSessions.map((s) => s.id)).not.toContain(benchSession.id);
    expect(overview.attentionQueue.map((i) => i.sessionId)).not.toContain(child.id);
    expect(overview.attentionQueue.map((i) => i.sessionId)).not.toContain(benchSession.id);
  });

  describe('Active ship stage projection', () => {
    function pipeline(
      overrides: Partial<ShipPipelineDetails> = {},
    ): ShipPipelineDetails {
      return {
        prChecks: [],
        releaseWorkflowStatus: 'none',
        releasePublished: false,
        releaseDraft: false,
        ...overrides,
      };
    }

    it('projects ci_running check counts and the active job/step onto the session', async () => {
      const f = await createFixture();
      const now = new Date('2026-12-29T12:00:00.000Z');
      const session = await f.sessionStore.create({
        title: 'CI in flight',
        mode: 'autopilot',
        phase: 'ship',
        status: 'shipping',
      });
      await f.shipStore.create({
        sessionId: session.id,
        branchName: 'agentmesh/ci',
        status: 'ci_running',
        prNumber: 42,
        ciStatus: 'pending',
        pipelineDetails: pipeline({
          prChecks: [
            { id: 1, name: 'Lint', status: 'completed', conclusion: 'success', steps: [] },
            {
              id: 2,
              name: 'Typecheck, Build & Test',
              status: 'in_progress',
              conclusion: null,
              steps: [
                { number: 1, name: 'Checkout', status: 'completed', conclusion: 'success' },
                { number: 2, name: 'Run Vitest', status: 'in_progress', conclusion: null },
              ],
            },
          ],
        }),
      });

      const overview = await f.service.getOverview(now);
      const row = overview.activeSessions.find((s) => s.id === session.id)!;
      expect(row.activeShip).toMatchObject({
        status: 'ci_running',
        branchName: 'agentmesh/ci',
        prNumber: 42,
        ciStatus: 'pending',
        ciChecksTotal: 2,
        ciChecksCompleted: 1,
        activeJobName: 'Typecheck, Build & Test',
        activeStepName: 'Run Vitest',
        review: null,
      });
      expect(overview.kpis.shipping).toBe(1);
      expect(overview.kpis.shippingBreakdown).toMatchObject({ pushing: 0, ci: 1, fixing: 0 });
    });

    it('attaches the pr_review child session while pr_reviewing', async () => {
      const f = await createFixture();
      const provider = await f.providerStore.create({
        id: 'reviewer-prov',
        name: 'Spence AI',
        kind: 'cli',
        harnessType: 'claude',
        modelId: 'opus-4-5',
      });
      const session = await f.sessionStore.create({
        title: 'Reviewing PR',
        mode: 'autopilot',
        phase: 'ship',
        status: 'shipping',
      });
      const reviewer = await f.sessionStore.create({
        parentSessionId: session.id,
        sessionKind: 'pr_review',
        title: 'PR Review: #42',
        mode: 'autopilot',
        phase: 'pr_review',
        status: 'running',
      });
      await f.sessionStore.update(reviewer.id, { activeProviderId: provider.id });
      await f.shipStore.create({
        sessionId: session.id,
        branchName: 'agentmesh/review',
        status: 'pr_reviewing',
        prNumber: 42,
        reviewSessionId: reviewer.id,
      });

      const overview = await f.service.getOverview(new Date('2026-12-29T12:00:00.000Z'));
      const row = overview.activeSessions.find((s) => s.id === session.id)!;
      expect(row.activeShip?.status).toBe('pr_reviewing');
      expect(row.activeShip?.review).toMatchObject({
        sessionId: reviewer.id,
        status: 'running',
        providerName: 'Spence AI',
      });
      expect(overview.kpis.shippingBreakdown).toMatchObject({ reviewing: 1 });
      // The reviewer child session is never listed as an active session of its own.
      expect(overview.activeSessions.map((s) => s.id)).not.toContain(reviewer.id);
    });

    it('counts CI and review fix turns running under a running session as fixing', async () => {
      const f = await createFixture();
      const now = new Date('2026-12-29T12:00:00.000Z');
      const ciFix = await f.sessionStore.create({
        title: 'Fixing CI',
        mode: 'autopilot',
        phase: 'ship',
        status: 'running',
      });
      await f.shipStore.create({
        sessionId: ciFix.id,
        branchName: 'agentmesh/ci-fix',
        status: 'ci_fixing',
        prNumber: 7,
        ciFixAttempts: 2,
      });
      const reviewFix = await f.sessionStore.create({
        title: 'Fixing review findings',
        mode: 'autopilot',
        phase: 'ship',
        status: 'running',
      });
      await f.shipStore.create({
        sessionId: reviewFix.id,
        branchName: 'agentmesh/review-fix',
        status: 'pr_review_fixing',
        prNumber: 8,
        reviewFixAttempts: 1,
      });

      const overview = await f.service.getOverview(now);
      expect(overview.kpis.shipping).toBe(0);
      expect(overview.kpis.running).toBe(2);
      expect(overview.kpis.shippingBreakdown).toMatchObject({ fixing: 2 });
      expect(
        overview.activeSessions.find((s) => s.id === ciFix.id)?.activeShip,
      ).toMatchObject({ status: 'ci_fixing', ciFixAttempts: 2, prNumber: 7 });
      expect(
        overview.activeSessions.find((s) => s.id === reviewFix.id)?.activeShip,
      ).toMatchObject({ status: 'pr_review_fixing', reviewFixAttempts: 1, prNumber: 8 });
    });

    it('projects release pointers and release job progress', async () => {
      const f = await createFixture();
      const now = new Date('2026-12-29T12:00:00.000Z');
      const queued = await f.sessionStore.create({
        title: 'Queued release',
        mode: 'autopilot',
        phase: 'ship',
        status: 'shipping',
      });
      await f.shipStore.create({
        sessionId: queued.id,
        branchName: 'agentmesh/queued',
        status: 'releasing',
        prNumber: 9,
        pipelineDetails: pipeline({
          releaseWorkflowStatus: 'running',
          releaseCoalescedIntoRunId: 'ship-leader',
          releaseQueuedBehindTag: 'v3.20.0',
        }),
      });
      const tagging = await f.sessionStore.create({
        title: 'Releasing with jobs',
        mode: 'autopilot',
        phase: 'ship',
        status: 'shipping',
      });
      const taggingRun = await f.shipStore.create({
        sessionId: tagging.id,
        branchName: 'agentmesh/release',
        status: 'releasing',
        prNumber: 10,
        pipelineDetails: pipeline({
          releaseWorkflowStatus: 'running',
          releaseWorkflowRuns: [
            {
              id: 9001,
              name: 'Release',
              status: 'in_progress',
              conclusion: null,
              jobs: [
                {
                  id: 301,
                  name: 'publish-containers-and-helm',
                  status: 'in_progress',
                  conclusion: null,
                  steps: [
                    {
                      number: 1,
                      name: 'Build & Push Server Image',
                      status: 'in_progress',
                      conclusion: null,
                    },
                  ],
                },
                { id: 302, name: 'build-windows-runner', status: 'queued', conclusion: null, steps: [] },
              ],
            },
          ],
        }),
      });
      await f.shipStore.update(taggingRun.id, { releaseTag: 'v1.8.2' });

      const overview = await f.service.getOverview(now);
      const queuedRow = overview.activeSessions.find((s) => s.id === queued.id)!;
      expect(queuedRow.activeShip).toMatchObject({
        status: 'releasing',
        releaseTag: null,
        releaseWorkflowStatus: 'running',
        releaseQueuedBehindTag: 'v3.20.0',
        releaseCoalescedIntoRunId: 'ship-leader',
      });

      const releasingRow = overview.activeSessions.find((s) => s.id === tagging.id)!;
      expect(releasingRow.activeShip).toMatchObject({
        status: 'releasing',
        releaseTag: 'v1.8.2',
        releaseJobsTotal: 2,
        releaseJobsCompleted: 0,
        activeJobName: 'publish-containers-and-helm',
        activeStepName: 'Build & Push Server Image',
      });
      expect(overview.kpis.shippingBreakdown).toMatchObject({ releasing: 2 });
    });

    it('leaves activeShip null for non-shipping sessions and terminal ship runs', async () => {
      const f = await createFixture();
      const now = new Date('2026-12-29T12:00:00.000Z');
      const plain = await f.sessionStore.create({
        title: 'Plain implement session',
        mode: 'autopilot',
        phase: 'implement',
        status: 'running',
      });
      const completed = await f.sessionStore.create({
        title: 'Completed ship',
        mode: 'autopilot',
        phase: 'ship',
        status: 'shipping',
      });
      await f.shipStore.create({
        sessionId: completed.id,
        branchName: 'agentmesh/done',
        status: 'completed',
        prNumber: 11,
        mergedAt: new Date('2026-12-29T11:00:00.000Z'),
      });
      const cancelled = await f.sessionStore.create({
        title: 'Cancelled ship',
        mode: 'autopilot',
        phase: 'ship',
        status: 'shipping',
      });
      await f.shipStore.create({
        sessionId: cancelled.id,
        branchName: 'agentmesh/cancelled',
        status: 'cancelled',
      });
      const staleFailed = await f.sessionStore.create({
        title: 'Stale failed ship',
        mode: 'autopilot',
        phase: 'ship',
        status: 'idle',
      });
      await f.shipStore.create({
        sessionId: staleFailed.id,
        branchName: 'agentmesh/stale-failed',
        status: 'failed',
        lastError: 'CI failed',
      });

      const overview = await f.service.getOverview(now);
      expect(overview.activeSessions.find((s) => s.id === plain.id)?.activeShip).toBeNull();
      expect(overview.activeSessions.find((s) => s.id === completed.id)?.activeShip).toBeNull();
      expect(overview.activeSessions.find((s) => s.id === cancelled.id)?.activeShip).toBeNull();
      expect(
        overview.activeSessions.find((s) => s.id === staleFailed.id),
      ).toBeUndefined();
      expect(overview.kpis.shippingBreakdown).toMatchObject({
        pushing: 0,
        ci: 0,
        reviewing: 0,
        fixing: 0,
        merging: 0,
        releasing: 0,
      });
    });

    it('surfaces a failed ship run on a shipping session for recovery', async () => {
      const f = await createFixture();
      const now = new Date('2026-12-29T12:00:00.000Z');
      const session = await f.sessionStore.create({
        title: 'Ship blew up',
        mode: 'autopilot',
        phase: 'ship',
        status: 'shipping',
      });
      await f.shipStore.create({
        sessionId: session.id,
        branchName: 'agentmesh/boom',
        status: 'failed',
        prNumber: 12,
        lastError: 'release workflow failed',
      });

      const overview = await f.service.getOverview(now);
      const row = overview.activeSessions.find((s) => s.id === session.id)!;
      expect(row.activeShip).toMatchObject({
        status: 'failed',
        prNumber: 12,
        lastError: 'release workflow failed',
      });
      // A failed run is not in flight, so it does not inflate the shipping breakdown.
      expect(overview.kpis.shippingBreakdown?.fixing).toBe(0);
    });
  });

  describe('Ready to Ship', () => {
    async function createReadySession(
      f: Awaited<ReturnType<typeof createFixture>>,
      opts: {
        title: string;
        activityMinutesAgo: number;
        now: Date;
        projectId?: string;
        repoId?: string | null;
        phase?: 'implement' | 'qa' | 'chat';
        status?: 'idle' | 'running' | 'waiting_user' | 'error' | 'shipping';
        usageOutcome?: 'success' | 'error' | 'cancelled' | '503_failover' | null;
        priorFailoverUsage?: boolean;
        archived?: boolean;
      },
    ) {
      const session = await f.sessionStore.create({
        projectId: opts.projectId,
        repoId: opts.repoId === undefined ? 'repo-1' : opts.repoId,
        title: opts.title,
        mode: 'autopilot',
        phase: opts.phase ?? 'implement',
        status: opts.status ?? 'idle',
        branchName: `agentmesh/${opts.title.toLowerCase().replace(/\s+/g, '-')}`,
        shipPolicy: { mode: 'auto_merge' },
      });
      if (opts.priorFailoverUsage) {
        await f.usageStore.record({
          sessionId: session.id,
          providerId: 'prov-1',
          modelId: 'gpt-5',
          phase: 'implement',
          outcome: '503_failover',
          failureReason: 'timeout',
          isFailover: true,
          createdAt: new Date(opts.now.getTime() - 2 * 24 * 60 * 60 * 1000),
        });
      }
      if (opts.usageOutcome !== null && opts.usageOutcome !== undefined) {
        await f.usageStore.record({
          sessionId: session.id,
          providerId: 'prov-1',
          modelId: 'gpt-5',
          phase: 'implement',
          outcome: opts.usageOutcome,
          createdAt: new Date(
            opts.now.getTime() - opts.activityMinutesAgo * 60_000,
          ),
        });
      }
      if (opts.archived) {
        await f.sessionStore.update(session.id, {
          archivedAt: new Date(opts.now.getTime() - 60_000).toISOString(),
        });
      }
      await f.sessionStore.touchLastActivity(
        [session.id],
        new Date(opts.now.getTime() - opts.activityMinutesAgo * 60_000),
      );
      return session;
    }

    it('includes idle implement repo-backed sessions with a successful latest turn (even >7d old)', async () => {
      const f = await createFixture();
      const now = new Date('2026-12-27T19:00:00.000Z');
      const project = await f.projectStore.create({ name: 'AgentMesh' });

      // Coding finished 10 days ago — outside the 7d pulse window, but still ready to ship.
      const old = await createReadySession(f, {
        title: 'Old Finished Coding',
        activityMinutesAgo: 10 * 24 * 60,
        now,
        projectId: project.id,
        usageOutcome: 'success',
      });
      // Previous turn failed over, latest turn succeeded.
      const recovered = await createReadySession(f, {
        title: 'Recovered Failover',
        activityMinutesAgo: 90,
        now,
        projectId: project.id,
        usageOutcome: 'success',
        priorFailoverUsage: true,
      });
      // Only a cancelled ship run: not disqualifying, still ready to ship.
      const cancelledShip = await createReadySession(f, {
        title: 'Cancelled Ship Only',
        activityMinutesAgo: 30,
        now,
        projectId: project.id,
        usageOutcome: 'success',
      });
      await f.shipStore.create({
        sessionId: cancelledShip.id,
        branchName: 'agentmesh/cancelled-ship',
        status: 'cancelled',
      });

      const overview = await f.service.getOverview(now);

      expect(overview.readyToShipTotal).toBe(3);
      expect(overview.readyToShip.map((s) => s.id)).toEqual([
        cancelledShip.id,
        recovered.id,
        old.id,
      ]);
      expect(overview.readyToShip[0]).toMatchObject({
        id: cancelledShip.id,
        title: 'Cancelled Ship Only',
        projectId: project.id,
        projectName: 'AgentMesh',
        repoId: 'repo-1',
        phase: 'implement',
        shipPolicyMode: 'auto_merge',
      });
    });

    it('excludes repo-less, wrong-phase, non-idle, never-run, failed/cancelled-turn, archived, and shipped sessions', async () => {
      const f = await createFixture();
      const now = new Date('2026-12-27T19:00:00.000Z');
      const project = await f.projectStore.create({ name: 'AgentMesh' });

      const repoless = await createReadySession(f, {
        title: 'Chat Only',
        activityMinutesAgo: 10,
        now,
        projectId: project.id,
        repoId: null,
        usageOutcome: 'success',
      });
      const wrongPhase = await createReadySession(f, {
        title: 'In QA',
        activityMinutesAgo: 10,
        now,
        projectId: project.id,
        phase: 'qa',
        usageOutcome: 'success',
      });
      const running = await createReadySession(f, {
        title: 'Still Running',
        activityMinutesAgo: 10,
        now,
        projectId: project.id,
        status: 'running',
        usageOutcome: 'success',
      });
      const neverRan = await createReadySession(f, {
        title: 'Fresh Session',
        activityMinutesAgo: 5,
        now,
        projectId: project.id,
        usageOutcome: null,
      });
      const erroredTurn = await createReadySession(f, {
        title: 'Errored Turn',
        activityMinutesAgo: 10,
        now,
        projectId: project.id,
        usageOutcome: 'error',
      });
      const cancelledTurn = await createReadySession(f, {
        title: 'Cancelled Turn',
        activityMinutesAgo: 10,
        now,
        projectId: project.id,
        usageOutcome: 'cancelled',
      });
      const archived = await createReadySession(f, {
        title: 'Archived Session',
        activityMinutesAgo: 10,
        now,
        projectId: project.id,
        usageOutcome: 'success',
        archived: true,
      });
      const activeShip = await createReadySession(f, {
        title: 'Active Ship',
        activityMinutesAgo: 10,
        now,
        projectId: project.id,
        usageOutcome: 'success',
      });
      await f.shipStore.create({
        sessionId: activeShip.id,
        branchName: 'agentmesh/active-ship',
        status: 'pr_open',
      });
      const completedShip = await createReadySession(f, {
        title: 'Completed Ship',
        activityMinutesAgo: 10,
        now,
        projectId: project.id,
        usageOutcome: 'success',
      });
      await f.shipStore.create({
        sessionId: completedShip.id,
        branchName: 'agentmesh/completed-ship',
        status: 'completed',
      });
      const failedShip = await createReadySession(f, {
        title: 'Failed Ship',
        activityMinutesAgo: 10,
        now,
        projectId: project.id,
        usageOutcome: 'success',
      });
      await f.shipStore.create({
        sessionId: failedShip.id,
        branchName: 'agentmesh/failed-ship',
        status: 'failed',
        lastError: 'CI failed',
      });
      // Merged ship run behind a newer cancelled run must still disqualify.
      const mergedThenCancelled = await createReadySession(f, {
        title: 'Merged Behind Cancelled',
        activityMinutesAgo: 10,
        now,
        projectId: project.id,
        usageOutcome: 'success',
      });
      const mergedRun = await f.shipStore.create({
        sessionId: mergedThenCancelled.id,
        branchName: 'agentmesh/merged-run',
        status: 'completed',
      });
      await f.shipStore.update(mergedRun.id, { mergedAt: now });
      await f.shipStore.create({
        sessionId: mergedThenCancelled.id,
        branchName: 'agentmesh/cancelled-later',
        status: 'cancelled',
      });

      const overview = await f.service.getOverview(now);

      expect(overview.readyToShipTotal).toBe(0);
      expect(overview.readyToShip).toEqual([]);
      const excludedIds = [
        repoless.id,
        wrongPhase.id,
        running.id,
        neverRan.id,
        erroredTurn.id,
        cancelledTurn.id,
        archived.id,
        activeShip.id,
        completedShip.id,
        failedShip.id,
        mergedThenCancelled.id,
      ];
      expect(overview.readyToShip.map((s) => s.id)).not.toEqual(
        expect.arrayContaining(excludedIds),
      );
    });

    it('caps readyToShip at 10 rows while reporting the full total, newest activity first', async () => {
      const f = await createFixture();
      const now = new Date('2026-12-27T19:00:00.000Z');
      const project = await f.projectStore.create({ name: 'AgentMesh' });

      const sessions = [];
      for (let i = 0; i < 12; i += 1) {
        sessions.push(
          await createReadySession(f, {
            title: `Ready ${i}`,
            activityMinutesAgo: i * 10,
            now,
            projectId: project.id,
            usageOutcome: 'success',
          }),
        );
      }

      const overview = await f.service.getOverview(now);

      expect(overview.readyToShipTotal).toBe(12);
      expect(overview.readyToShip).toHaveLength(10);
      // Newest activity first: session 0 (10m ago ... wait, i=0 is most recent) through 9.
      expect(overview.readyToShip.map((s) => s.id)).toEqual(
        sessions.slice(0, 10).map((s) => s.id),
      );
    });

    it('returns the newest ledger row per session from DrizzleUsageLedgerStore.listLatestBySessionIds', async () => {
      const { DrizzleUsageLedgerStore } = await import('../routing/usage-store.js');

      const row = (
        id: string,
        sessionId: string,
        outcome: string,
        minutesAgo: number,
      ) => ({
        id,
        sessionId,
        providerId: 'prov-1',
        modelId: 'gpt-5',
        phase: 'implement',
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        contextTokens: null,
        contextWindowTokens: null,
        contextBreakdown: null,
        costUsd: 0,
        durationMs: 100,
        outcome,
        failureReason: null,
        isFailover: false,
        fallbackFromProviderId: null,
        runnerId: null,
        createdAt: new Date(Date.parse('2026-12-27T19:00:00.000Z') - minutesAgo * 60_000),
      });

      // Rows arrive ordered (sessionId asc, createdAt desc, id desc) from SQL.
      const fakeRows = [
        row('s1-new', 's1', 'success', 5),
        row('s1-old', 's1', 'error', 60),
        row('s2-only', 's2', 'cancelled', 10),
      ];
      let orderByCalled = false;
      const fakeDb = {
        select() {
          return {
            from() {
              return {
                where() {
                  return {
                    orderBy: async () => {
                      orderByCalled = true;
                      return fakeRows;
                    },
                  };
                },
              };
            },
          };
        },
      };
      const store = new DrizzleUsageLedgerStore(fakeDb as never);

      const map = await store.listLatestBySessionIds(['s1', 's2']);
      expect(orderByCalled).toBe(true);
      expect(map.size).toBe(2);
      expect(map.get('s1')!.id).toBe('s1-new');
      expect(map.get('s1')!.outcome).toBe('success');
      expect(map.get('s2')!.id).toBe('s2-only');

      // Empty input short-circuits without touching the database.
      const throwingDb = {
        select() {
          throw new Error('should not query for empty session ids');
        },
      };
      const emptyStore = new DrizzleUsageLedgerStore(throwingDb as never);
      const empty = await emptyStore.listLatestBySessionIds([]);
      expect(empty.size).toBe(0);
    });
  });
});
