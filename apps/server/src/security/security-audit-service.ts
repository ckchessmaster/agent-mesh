import type {
  RunnerSecurityScanResultMessage,
  ScanAllSecurityResponse,
  SecurityFinding,
  SecurityScan,
  SecuritySummary,
  SecurityTriggerType,
} from '@agentmesh/shared';
import type { ProjectStore } from '../projects/project-store.js';
import type { RepoStore } from '../repos/repo-service.js';
import type { RunnerHub } from '../runner/runner-hub.js';
import type { SessionDto } from '../sessions/session-store.js';
import type { SessionOrchestrator } from '../sessions/session-orchestrator.js';
import { parseSarifReport } from './sarif-parser.js';
import type { SecurityAuditStore } from './security-audit-store.js';

/** Hour of day (UTC) at which the daily security scan window opens. */
export const DAILY_SCAN_HOUR_UTC = 3;
const DEFAULT_SCHEDULER_INTERVAL_MS = 60 * 60 * 1000; // 1 hour

export class SecurityScanError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number = 400,
    public readonly code: string = 'security_scan_error',
  ) {
    super(message);
    this.name = 'SecurityScanError';
  }
}

export interface SecurityAuditServiceDeps {
  securityStore: SecurityAuditStore;
  projectStore: ProjectStore;
  repoStore: RepoStore;
  runnerHub: RunnerHub;
  orchestrator: SessionOrchestrator;
  logger?: {
    info?: (msg: string) => void;
    warn?: (msg: string) => void;
  };
}

export class SecurityAuditService {
  private schedulerTimer: NodeJS.Timeout | null = null;
  private schedulerRunning = false;

  constructor(private readonly deps: SecurityAuditServiceDeps) {}

  startScheduler(intervalMs = DEFAULT_SCHEDULER_INTERVAL_MS): void {
    if (this.schedulerTimer) return;
    this.schedulerTimer = setInterval(() => {
      void this.runScheduledTick().catch((err) => {
        this.deps.logger?.warn?.(
          `[security-audit] Scheduled tick failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    }, intervalMs);
    this.schedulerTimer.unref?.();
  }

  stopScheduler(): void {
    if (this.schedulerTimer) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }
  }

  /**
   * Re-arms the scheduler with a new interval (system settings store). No-op
   * when the scheduler was not running (e.g. test mode).
   */
  restartScheduler(intervalMs = DEFAULT_SCHEDULER_INTERVAL_MS): void {
    const wasRunning = this.schedulerTimer !== null;
    this.stopScheduler();
    if (wasRunning) {
      this.startScheduler(intervalMs);
    }
  }

  /**
   * Checks every opted-in project once per poll tick and triggers at most one
   * scheduled scan per UTC day. The daily window opens at
   * {@link DAILY_SCAN_HOUR_UTC}:00 UTC; ticks before the window are no-ops,
   * and a tick after downtime catches up on the first tick past the window.
   * A project whose daily slot was already attempted (completed *or* failed
   * scheduled scan with `createdAt` inside today's window) is skipped, but any
   * `queued`/`running` scan (manual or scheduled) still blocks the tick.
   */
  async runScheduledTick(nowMs = Date.now()): Promise<number> {
    if (this.schedulerRunning) return 0;
    this.schedulerRunning = true;
    let triggered = 0;

    try {
      const now = new Date(nowMs);
      const windowStartMs = Date.UTC(
        now.getUTCFullYear(),
        now.getUTCMonth(),
        now.getUTCDate(),
        DAILY_SCAN_HOUR_UTC,
        0,
        0,
        0,
      );
      if (nowMs < windowStartMs) {
        return 0;
      }

      const projects = await this.deps.projectStore.list();
      for (const project of projects) {
        if (!project.securityScanEnabled || project.archivedAt) continue;

        const latest = await this.deps.securityStore.getLatestScanByProject(project.id);
        if (latest && (latest.status === 'queued' || latest.status === 'running')) {
          continue;
        }

        const latestScheduled = await this.deps.securityStore.getLatestScanByProject(
          project.id,
          { triggerType: 'scheduled' },
        );
        if (latestScheduled) {
          const refTime = Date.parse(latestScheduled.createdAt);
          if (Number.isFinite(refTime) && refTime >= windowStartMs) {
            continue;
          }
        }

        const repoIds = await this.deps.projectStore.listLinkedRepoIds(project.id);
        if (repoIds.length === 0) continue;
        if (!this.deps.runnerHub.hasTrivyRunner(project.requiredLabels)) continue;

        await this.triggerProjectScan(project.id, 'scheduled');
        triggered += 1;
      }
      return triggered;
    } finally {
      this.schedulerRunning = false;
    }
  }

  async triggerProjectScan(
    projectId: string,
    triggerType: SecurityTriggerType = 'manual',
    options?: { awaitCompletion?: boolean },
  ): Promise<SecurityScan[]> {
    const project = await this.deps.projectStore.getById(projectId);
    if (!project) {
      throw new SecurityScanError('Project not found', 404, 'not_found');
    }

    const repoLinks = await this.deps.projectStore.listRepoLinks(projectId);
    if (repoLinks.length === 0) {
      throw new SecurityScanError(
        'Project has no linked repositories to scan.',
        400,
        'no_linked_repos',
      );
    }

    if (!this.deps.runnerHub.hasTrivyRunner(project.requiredLabels)) {
      throw new SecurityScanError(
        'No online runner with Trivy available. Connect a Trivy-capable runner and try again.',
        503,
        'no_trivy_runner',
      );
    }

    const createdScans: SecurityScan[] = [];
    const runPromises: Promise<void>[] = [];

    for (const link of repoLinks) {
      const repo = await this.deps.repoStore.getById(link.repoId);
      if (!repo) continue;

      const scan = await this.deps.securityStore.createScan({
        projectId,
        repoId: repo.id,
        triggerType,
        status: 'queued',
      });
      createdScans.push(scan);

      const job = this.executeSingleRepoScan({
        scanId: scan.id,
        projectId,
        repoId: repo.id,
        cloneUrl: repo.cloneUrl,
        baseBranch: repo.defaultBranch,
        githubPat: await this.deps.repoStore.getDecryptedGithubPat(repo.id),
        requiredLabels: project.requiredLabels,
      });
      runPromises.push(job);
    }

    if (createdScans.length === 0) {
      throw new SecurityScanError(
        'No valid linked repositories found for this project.',
        400,
        'no_linked_repos',
      );
    }

    if (options?.awaitCompletion) {
      await Promise.all(runPromises);
    }

    return createdScans;
  }

  /**
   * Triggers a manual security scan across all eligible (non-archived, repo-linked)
   * projects, skipping any project that already has a `queued` or `running` scan.
   */
  async scanAllProjects(
    triggerType: SecurityTriggerType = 'manual',
  ): Promise<ScanAllSecurityResponse> {
    const projects = await this.deps.projectStore.list();
    const triggered: ScanAllSecurityResponse['triggered'] = [];
    const skipped: ScanAllSecurityResponse['skipped'] = [];
    const errors: ScanAllSecurityResponse['errors'] = [];

    for (const project of projects) {
      if (project.archivedAt) {
        skipped.push({
          projectId: project.id,
          projectName: project.name,
          reason: 'archived',
        });
        continue;
      }

      const repoLinks = await this.deps.projectStore.listRepoLinks(project.id);
      if (repoLinks.length === 0) {
        skipped.push({
          projectId: project.id,
          projectName: project.name,
          reason: 'no_linked_repos',
        });
        continue;
      }

      const latest = await this.deps.securityStore.getLatestScanByProject(project.id);
      if (latest && (latest.status === 'queued' || latest.status === 'running')) {
        skipped.push({
          projectId: project.id,
          projectName: project.name,
          reason: 'already_scanning',
        });
        continue;
      }

      try {
        const scans = await this.triggerProjectScan(project.id, triggerType);
        triggered.push({
          projectId: project.id,
          projectName: project.name,
          scanCount: scans.length,
        });
      } catch (err) {
        errors.push({
          projectId: project.id,
          projectName: project.name,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return { triggered, skipped, errors };
  }

  async triggerRescanForMergedSession(
    sessionId: string,
    options?: { awaitCompletion?: boolean },
  ): Promise<SecurityScan[]> {
    const inProgress = await this.deps.securityStore.listInProgressFindingsBySession(sessionId);
    if (inProgress.length === 0) return [];

    const targets = new Map<string, { projectId: string; repoId: string }>();
    for (const finding of inProgress) {
      if (!finding.repoId) continue;
      targets.set(`${finding.projectId}:${finding.repoId}`, {
        projectId: finding.projectId,
        repoId: finding.repoId,
      });
    }
    if (targets.size === 0) return [];

    const createdScans: SecurityScan[] = [];
    const runPromises: Promise<void>[] = [];

    for (const { projectId, repoId } of targets.values()) {
      const project = await this.deps.projectStore.getById(projectId);
      if (!project) continue;
      if (!this.deps.runnerHub.hasTrivyRunner(project.requiredLabels)) {
        this.deps.logger?.info?.(
          `[security-audit] Skipping post-merge rescan for project ${projectId} repo ${repoId}: no online Trivy runner`,
        );
        continue;
      }
      const repo = await this.deps.repoStore.getById(repoId);
      if (!repo) continue;

      const scan = await this.deps.securityStore.createScan({
        projectId,
        repoId: repo.id,
        triggerType: 'manual',
        status: 'queued',
      });
      createdScans.push(scan);

      const job = this.executeSingleRepoScan({
        scanId: scan.id,
        projectId,
        repoId: repo.id,
        cloneUrl: repo.cloneUrl,
        baseBranch: repo.defaultBranch,
        githubPat: await this.deps.repoStore.getDecryptedGithubPat(repo.id),
        requiredLabels: project.requiredLabels,
      }).catch((err) => {
        this.deps.logger?.warn?.(
          `[security-audit] Post-merge scan ${scan.id} failed unexpectedly: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
      runPromises.push(job);
    }

    if (options?.awaitCompletion) {
      await Promise.all(runPromises);
    }

    return createdScans;
  }

  private async executeSingleRepoScan(params: {
    scanId: string;
    projectId: string;
    repoId: string;
    cloneUrl: string;
    baseBranch: string;
    githubPat: string | null;
    requiredLabels: string[];
  }): Promise<void> {
    await this.deps.securityStore.updateScan(params.scanId, {
      status: 'running',
      startedAt: new Date(),
    });

    try {
      const result = await this.deps.runnerHub.requestSecurityScan({
        scanId: params.scanId,
        projectId: params.projectId,
        repoId: params.repoId,
        cloneUrl: params.cloneUrl,
        baseBranch: params.baseBranch,
        githubPat: params.githubPat,
        requiredLabels: params.requiredLabels,
      });

      await this.ingestScanResult(params.projectId, params.repoId, result);
    } catch (err) {
      await this.deps.securityStore.updateScan(params.scanId, {
        status: 'failed',
        errorMessage: err instanceof Error ? err.message : String(err),
        completedAt: new Date(),
      });
    }
  }

  async ingestScanResult(
    projectId: string,
    repoId: string | null,
    result: RunnerSecurityScanResultMessage,
  ): Promise<SecurityScan | null> {
    if (result.status === 'failed' || !result.sarifJson) {
      return this.deps.securityStore.updateScan(result.scanId, {
        runnerId: result.runnerId,
        status: 'failed',
        commitSha: result.commitSha ?? null,
        scannerVersion: result.scannerVersion ?? null,
        errorMessage: result.error ?? 'Security scan failed without SARIF output',
        completedAt: new Date(),
      });
    }

    const parsed = parseSarifReport(result.sarifJson, {
      projectId,
      repoId,
      scanner: 'trivy',
    });

    await this.deps.securityStore.upsertParsedFindings({
      projectId,
      repoId,
      scanId: result.scanId,
      findings: parsed.findings,
    });

    await this.deps.securityStore.autoResolveMissingFindings({
      projectId,
      repoId,
      currentScanId: result.scanId,
    });

    return this.deps.securityStore.updateScan(result.scanId, {
      runnerId: result.runnerId,
      status: 'completed',
      commitSha: result.commitSha ?? null,
      scannerVersion: result.scannerVersion ?? parsed.scannerVersion ?? null,
      summaryJson: parsed.summary,
      completedAt: new Date(),
    });
  }

  async getProjectSecurityOverview(
    projectId: string,
    filter?: {
      repoId?: string;
      category?: SecurityFinding['category'];
      severity?: SecurityFinding['severity'];
      status?: SecurityFinding['status'];
    },
  ): Promise<{
    scans: SecurityScan[];
    findings: SecurityFinding[];
    openSummary: SecuritySummary;
  }> {
    const [scans, findings, openSummary, repos] = await Promise.all([
      this.deps.securityStore.listScansByProject(projectId, 20),
      this.deps.securityStore.listFindingsByProject(projectId, filter),
      this.deps.securityStore.countOpenSummary(projectId),
      this.deps.repoStore.list(),
    ]);

    const repoSlugMap = new Map(repos.map((r) => [r.id, r.slug] as const));
    return {
      scans: scans.map((s) => ({
        ...s,
        repoSlug: s.repoId ? (repoSlugMap.get(s.repoId) ?? null) : null,
      })),
      findings: findings.map((f) => ({
        ...f,
        repoSlug: f.repoId ? (repoSlugMap.get(f.repoId) ?? null) : null,
      })),
      openSummary,
    };
  }

  async fixFindings(
    projectId: string,
    findingIds: string[],
  ): Promise<{ session: SessionDto; findings: SecurityFinding[] }> {
    const project = await this.deps.projectStore.getById(projectId);
    if (!project) {
      throw new SecurityScanError('Project not found', 404, 'not_found');
    }

    const findings = await this.deps.securityStore.getFindingsByIds(projectId, findingIds);
    if (findings.length !== findingIds.length) {
      throw new SecurityScanError(
        'One or more selected findings were not found in this project.',
        404,
        'finding_not_found',
      );
    }

    const firstRepoId = findings[0]!.repoId ?? null;
    const firstCategory = findings[0]!.category;
    for (const f of findings) {
      if ((f.repoId ?? null) !== firstRepoId) {
        throw new SecurityScanError(
          'Batch remediation requires all selected findings to belong to the same repository.',
          400,
          'mixed_repo_batch',
        );
      }
      if (f.category !== firstCategory) {
        throw new SecurityScanError(
          'Batch remediation requires all selected findings to share the same category.',
          400,
          'mixed_category_batch',
        );
      }
    }

    const prompt = buildRemediationPrompt(findings);
    const title =
      findings.length === 1
        ? `Fix ${findings[0]!.ruleId}: ${findings[0]!.title}`.slice(0, 80)
        : `Fix ${findings.length} ${firstCategory} security findings`.slice(0, 80);

    // Vulnerability remediation starts in read-only Plan mode (grill_me) so the
    // agent investigates and drafts a plan.md first. Implementation only begins
    // after the user approves the plan ("Approve & Execute" flips the session to
    // autopilot/implement with the plan artifact embedded).
    const { session } = await this.deps.orchestrator.createSession({
      projectId,
      repoId: firstRepoId,
      title,
      mode: 'grill_me',
      phase: 'grill_me',
      initialMessage: prompt,
      routingOverride: project.defaultRoutingPreset ?? undefined,
    });

    await this.deps.securityStore.markFindingsInProgress(
      projectId,
      findings.map((f) => f.id),
      session.id,
    );

    const updated = await this.deps.securityStore.getFindingsByIds(
      projectId,
      findings.map((f) => f.id),
    );
    return { session, findings: updated };
  }
}

function buildRemediationPrompt(findings: SecurityFinding[]): string {
  const header =
    findings.length === 1
      ? `Draft a remediation plan for the following security finding. This is a read-only planning session: investigate and plan now; code changes happen only after the plan is approved:`
      : `Draft a remediation plan for the following ${findings.length} ${findings[0]!.category} security findings together. This is a read-only planning session: investigate and plan now; code changes happen only after the plan is approved:`;

  const items = findings.map((f, idx) => {
    const lines = [
      `### ${idx + 1}. [${f.severity.toUpperCase()}] ${f.ruleId} — ${f.title}`,
      `- **Category:** ${f.category}`,
      ...(f.filePath
        ? [`- **Location:** ${f.filePath}${f.startLine ? `:${f.startLine}` : ''}`]
        : []),
      ...(f.packageName ? [`- **Package:** ${f.packageName}`] : []),
      ...(f.installedVer ? [`- **Installed Version:** ${f.installedVer}`] : []),
      ...(f.fixedVer ? [`- **Fixed Version:** ${f.fixedVer}`] : []),
      ...(f.description ? [`- **Details:** ${f.description}`] : []),
    ];
    return lines.join('\n');
  });

  return [
    header,
    '',
    ...items,
    '',
    'Investigate the affected code read-only (root cause, blast radius, candidate fix versions or approaches), then present the plan as a plan.md artifact covering: the concrete change per finding (files, packages, version bumps), validation steps (project tests plus a re-run security scan), and risks or trade-offs. Ask about unresolved choices (for example upgrade target or version pinning) before finalizing. Once approved, implementation runs the plan on a new branch, verifies tests, and stops for human PR review without auto-merging.',
  ].join('\n');
}
