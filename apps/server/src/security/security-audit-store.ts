import { randomUUID } from 'node:crypto';
import type {
  SecurityFinding,
  SecurityFindingCategory,
  SecurityFindingResolutionReason,
  SecurityFindingSeverity,
  SecurityFindingStatus,
  SecurityScan,
  SecurityScanStatus,
  SecuritySummary,
  SecurityTriggerType,
} from '@agentmesh/shared';
import { and, desc, eq, inArray, isNull, ne, or } from 'drizzle-orm';
import type { Database } from '../db/index.js';
import {
  securityFindings,
  securityScans,
  type SecurityFindingRow,
  type SecurityScanRow,
} from '../db/schema.js';
import type { ParsedSarifFinding } from './sarif-parser.js';

export interface CreateSecurityScanInput {
  id?: string;
  projectId: string;
  repoId?: string | null;
  runnerId?: string | null;
  triggerType: SecurityTriggerType;
  status: SecurityScanStatus;
}

export interface UpdateSecurityScanInput {
  runnerId?: string | null;
  status?: SecurityScanStatus;
  commitSha?: string | null;
  scannerVersion?: string | null;
  summaryJson?: SecuritySummary | null;
  errorMessage?: string | null;
  startedAt?: Date | null;
  completedAt?: Date | null;
}

export interface ListSecurityFindingsFilter {
  repoId?: string;
  category?: SecurityFindingCategory;
  severity?: SecurityFindingSeverity;
  severities?: SecurityFindingSeverity[];
  status?: SecurityFindingStatus;
}

export interface UpdateSecurityFindingStatusOptions {
  resolvedReason?: SecurityFindingResolutionReason | null;
  clearSessionId?: boolean;
}

export interface SecurityAuditStore {
  createScan(input: CreateSecurityScanInput): Promise<SecurityScan>;
  updateScan(scanId: string, patch: UpdateSecurityScanInput): Promise<SecurityScan | null>;
  listScansByProject(projectId: string, limit?: number): Promise<SecurityScan[]>;
  getLatestScanByProject(
    projectId: string,
    options?: { triggerType?: SecurityTriggerType },
  ): Promise<SecurityScan | null>;

  upsertParsedFindings(params: {
    projectId: string;
    repoId: string | null;
    scanId: string;
    findings: ParsedSarifFinding[];
  }): Promise<void>;
  autoResolveMissingFindings(params: {
    projectId: string;
    repoId: string | null;
    currentScanId: string;
  }): Promise<number>;

  listFindingsByProject(
    projectId: string,
    filter?: ListSecurityFindingsFilter,
  ): Promise<SecurityFinding[]>;
  getFindingsByIds(projectId: string, findingIds: string[]): Promise<SecurityFinding[]>;
  getFindingById(projectId: string, findingId: string): Promise<SecurityFinding | null>;
  updateFindingStatus(
    projectId: string,
    findingId: string,
    status: SecurityFindingStatus,
    options?: UpdateSecurityFindingStatusOptions,
  ): Promise<SecurityFinding | null>;
  markFindingsInProgress(
    projectId: string,
    findingIds: string[],
    sessionId: string,
  ): Promise<void>;
  listInProgressFindingsBySession(sessionId: string): Promise<SecurityFinding[]>;
  releaseInProgressFindingsBySession(sessionId: string): Promise<number>;
  countOpenSummary(projectId: string): Promise<SecuritySummary>;
}

function scanRowToDto(row: SecurityScanRow): SecurityScan {
  return {
    id: row.id,
    projectId: row.projectId,
    repoId: row.repoId ?? null,
    runnerId: row.runnerId ?? null,
    triggerType: row.triggerType,
    status: row.status,
    commitSha: row.commitSha ?? null,
    scanner: row.scanner,
    scannerVersion: row.scannerVersion ?? null,
    summaryJson: row.summaryJson ?? null,
    errorMessage: row.errorMessage ?? null,
    startedAt: row.startedAt ? row.startedAt.toISOString() : null,
    completedAt: row.completedAt ? row.completedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
  };
}

function findingRowToDto(row: SecurityFindingRow): SecurityFinding {
  return {
    id: row.id,
    projectId: row.projectId,
    repoId: row.repoId ?? null,
    fingerprint: row.fingerprint,
    category: row.category,
    severity: row.severity,
    status: row.status,
    ruleId: row.ruleId,
    title: row.title,
    description: row.description ?? null,
    filePath: row.filePath ?? null,
    startLine: row.startLine ?? null,
    packageName: row.packageName ?? null,
    installedVer: row.installedVer ?? null,
    fixedVer: row.fixedVer ?? null,
    redactedSnippet: row.redactedSnippet ?? null,
    lastScanId: row.lastScanId ?? null,
    sessionId: row.sessionId ?? null,
    resolvedAt: row.resolvedAt ? row.resolvedAt.toISOString() : null,
    resolvedReason: row.resolvedReason ?? null,
    firstSeenAt: row.firstSeenAt.toISOString(),
    lastSeenAt: row.lastSeenAt.toISOString(),
  };
}

const SEVERITY_ORDER: Record<SecurityFindingSeverity, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
  unknown: 4,
};

function sortFindings(items: SecurityFinding[]): SecurityFinding[] {
  return [...items].sort((a, b) => {
    const sev = SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity];
    if (sev !== 0) return sev;
    return b.lastSeenAt.localeCompare(a.lastSeenAt);
  });
}

export class DrizzleSecurityAuditStore implements SecurityAuditStore {
  constructor(private readonly db: Database) {}

  async createScan(input: CreateSecurityScanInput): Promise<SecurityScan> {
    const id = input.id ?? randomUUID();
    const rows = await this.db
      .insert(securityScans)
      .values({
        id,
        projectId: input.projectId,
        repoId: input.repoId ?? null,
        runnerId: input.runnerId ?? null,
        triggerType: input.triggerType,
        status: input.status,
        scanner: 'trivy',
      })
      .returning();
    return scanRowToDto(rows[0]!);
  }

  async updateScan(
    scanId: string,
    patch: UpdateSecurityScanInput,
  ): Promise<SecurityScan | null> {
    const set: Partial<typeof securityScans.$inferInsert> = {};
    if (patch.runnerId !== undefined) set.runnerId = patch.runnerId;
    if (patch.status !== undefined) set.status = patch.status;
    if (patch.commitSha !== undefined) set.commitSha = patch.commitSha;
    if (patch.scannerVersion !== undefined) set.scannerVersion = patch.scannerVersion;
    if (patch.summaryJson !== undefined) set.summaryJson = patch.summaryJson;
    if (patch.errorMessage !== undefined) set.errorMessage = patch.errorMessage;
    if (patch.startedAt !== undefined) set.startedAt = patch.startedAt;
    if (patch.completedAt !== undefined) set.completedAt = patch.completedAt;

    const rows = await this.db
      .update(securityScans)
      .set(set)
      .where(eq(securityScans.id, scanId))
      .returning();
    return rows[0] ? scanRowToDto(rows[0]) : null;
  }

  async listScansByProject(projectId: string, limit = 20): Promise<SecurityScan[]> {
    const rows = await this.db
      .select()
      .from(securityScans)
      .where(eq(securityScans.projectId, projectId))
      .orderBy(desc(securityScans.createdAt))
      .limit(limit);
    return rows.map(scanRowToDto);
  }

  async getLatestScanByProject(
    projectId: string,
    options?: { triggerType?: SecurityTriggerType },
  ): Promise<SecurityScan | null> {
    const conditions = [eq(securityScans.projectId, projectId)];
    if (options?.triggerType) {
      conditions.push(eq(securityScans.triggerType, options.triggerType));
    }
    const rows = await this.db
      .select()
      .from(securityScans)
      .where(and(...conditions))
      .orderBy(desc(securityScans.createdAt))
      .limit(1);
    return rows[0] ? scanRowToDto(rows[0]) : null;
  }

  async upsertParsedFindings(params: {
    projectId: string;
    repoId: string | null;
    scanId: string;
    findings: ParsedSarifFinding[];
  }): Promise<void> {
    if (params.findings.length === 0) return;

    const existingRows = await this.db
      .select({
        fingerprint: securityFindings.fingerprint,
        status: securityFindings.status,
      })
      .from(securityFindings)
      .where(eq(securityFindings.projectId, params.projectId));

    const existingStatusByFp = new Map(
      existingRows.map((r) => [r.fingerprint, r.status] as const),
    );
    const now = new Date();

    for (const f of params.findings) {
      const currentStatus = existingStatusByFp.get(f.fingerprint);
      const nextStatus: SecurityFindingStatus =
        currentStatus === 'ignored' || currentStatus === 'in_progress'
          ? currentStatus
          : 'open';

      await this.db
        .insert(securityFindings)
        .values({
          id: randomUUID(),
          projectId: params.projectId,
          repoId: params.repoId,
          fingerprint: f.fingerprint,
          category: f.category,
          severity: f.severity,
          status: nextStatus,
          ruleId: f.ruleId,
          title: f.title,
          description: f.description,
          filePath: f.filePath,
          startLine: f.startLine,
          packageName: f.packageName,
          installedVer: f.installedVer,
          fixedVer: f.fixedVer,
          redactedSnippet: f.redactedSnippet,
          lastScanId: params.scanId,
          firstSeenAt: now,
          lastSeenAt: now,
        })
        .onConflictDoUpdate({
          target: [securityFindings.projectId, securityFindings.fingerprint],
          set: {
            repoId: params.repoId,
            category: f.category,
            severity: f.severity,
            status: nextStatus,
            title: f.title,
            description: f.description,
            filePath: f.filePath,
            startLine: f.startLine,
            packageName: f.packageName,
            installedVer: f.installedVer,
            fixedVer: f.fixedVer,
            redactedSnippet: f.redactedSnippet,
            lastScanId: params.scanId,
            ...(nextStatus === 'open'
              ? { resolvedAt: null, resolvedReason: null }
              : {}),
            lastSeenAt: now,
          },
        });
    }
  }

  async autoResolveMissingFindings(params: {
    projectId: string;
    repoId: string | null;
    currentScanId: string;
  }): Promise<number> {
    const conditions = [
      eq(securityFindings.projectId, params.projectId),
      inArray(securityFindings.status, ['open', 'in_progress']),
      or(
        isNull(securityFindings.lastScanId),
        ne(securityFindings.lastScanId, params.currentScanId),
      )!,
    ];
    if (params.repoId) {
      conditions.push(eq(securityFindings.repoId, params.repoId));
    }

    const updated = await this.db
      .update(securityFindings)
      .set({
        status: 'resolved',
        resolvedAt: new Date(),
        resolvedReason: 'scan',
      })
      .where(and(...conditions))
      .returning({ id: securityFindings.id });
    return updated.length;
  }

  async listFindingsByProject(
    projectId: string,
    filter?: ListSecurityFindingsFilter,
  ): Promise<SecurityFinding[]> {
    const conditions = [eq(securityFindings.projectId, projectId)];
    if (filter?.repoId) conditions.push(eq(securityFindings.repoId, filter.repoId));
    if (filter?.category) conditions.push(eq(securityFindings.category, filter.category));
    if (filter?.severity) conditions.push(eq(securityFindings.severity, filter.severity));
    if (filter?.severities && filter.severities.length > 0) {
      conditions.push(inArray(securityFindings.severity, filter.severities));
    }
    if (filter?.status) conditions.push(eq(securityFindings.status, filter.status));

    const rows = await this.db
      .select()
      .from(securityFindings)
      .where(and(...conditions));
    return sortFindings(rows.map(findingRowToDto));
  }

  async getFindingsByIds(
    projectId: string,
    findingIds: string[],
  ): Promise<SecurityFinding[]> {
    if (findingIds.length === 0) return [];
    const rows = await this.db
      .select()
      .from(securityFindings)
      .where(
        and(
          eq(securityFindings.projectId, projectId),
          inArray(securityFindings.id, findingIds),
        ),
      );
    return rows.map(findingRowToDto);
  }

  async getFindingById(
    projectId: string,
    findingId: string,
  ): Promise<SecurityFinding | null> {
    const rows = await this.db
      .select()
      .from(securityFindings)
      .where(
        and(
          eq(securityFindings.projectId, projectId),
          eq(securityFindings.id, findingId),
        ),
      );
    return rows[0] ? findingRowToDto(rows[0]) : null;
  }

  async updateFindingStatus(
    projectId: string,
    findingId: string,
    status: SecurityFindingStatus,
    options?: UpdateSecurityFindingStatusOptions,
  ): Promise<SecurityFinding | null> {
    const set: Partial<typeof securityFindings.$inferInsert> = { status };
    if (status === 'resolved') {
      set.resolvedAt = new Date();
      set.resolvedReason = options?.resolvedReason ?? 'manual';
    } else {
      set.resolvedAt = null;
      set.resolvedReason = null;
      if (status === 'open' && options?.clearSessionId) {
        set.sessionId = null;
      }
    }

    const rows = await this.db
      .update(securityFindings)
      .set(set)
      .where(
        and(
          eq(securityFindings.projectId, projectId),
          eq(securityFindings.id, findingId),
        ),
      )
      .returning();
    return rows[0] ? findingRowToDto(rows[0]) : null;
  }

  async markFindingsInProgress(
    projectId: string,
    findingIds: string[],
    sessionId: string,
  ): Promise<void> {
    if (findingIds.length === 0) return;
    await this.db
      .update(securityFindings)
      .set({
        status: 'in_progress',
        sessionId,
        resolvedAt: null,
        resolvedReason: null,
      })
      .where(
        and(
          eq(securityFindings.projectId, projectId),
          inArray(securityFindings.id, findingIds),
        ),
      );
  }

  async listInProgressFindingsBySession(sessionId: string): Promise<SecurityFinding[]> {
    const rows = await this.db
      .select()
      .from(securityFindings)
      .where(
        and(
          eq(securityFindings.sessionId, sessionId),
          eq(securityFindings.status, 'in_progress'),
        ),
      );
    return sortFindings(rows.map(findingRowToDto));
  }

  async releaseInProgressFindingsBySession(sessionId: string): Promise<number> {
    const updated = await this.db
      .update(securityFindings)
      .set({
        status: 'open',
        sessionId: null,
        resolvedAt: null,
        resolvedReason: null,
      })
      .where(
        and(
          eq(securityFindings.sessionId, sessionId),
          eq(securityFindings.status, 'in_progress'),
        ),
      )
      .returning({ id: securityFindings.id });
    return updated.length;
  }

  async countOpenSummary(projectId: string): Promise<SecuritySummary> {
    const rows = await this.db
      .select({ severity: securityFindings.severity })
      .from(securityFindings)
      .where(
        and(
          eq(securityFindings.projectId, projectId),
          eq(securityFindings.status, 'open'),
        ),
      );
    const summary: SecuritySummary = {
      critical: 0,
      high: 0,
      medium: 0,
      low: 0,
      unknown: 0,
    };
    for (const row of rows) {
      summary[row.severity] += 1;
    }
    return summary;
  }
}

export class InMemorySecurityAuditStore implements SecurityAuditStore {
  private readonly scans = new Map<string, SecurityScan>();
  private readonly findings = new Map<string, SecurityFinding>();

  async createScan(input: CreateSecurityScanInput): Promise<SecurityScan> {
    const now = new Date().toISOString();
    const scan: SecurityScan = {
      id: input.id ?? randomUUID(),
      projectId: input.projectId,
      repoId: input.repoId ?? null,
      runnerId: input.runnerId ?? null,
      triggerType: input.triggerType,
      status: input.status,
      commitSha: null,
      scanner: 'trivy',
      scannerVersion: null,
      summaryJson: null,
      errorMessage: null,
      startedAt: null,
      completedAt: null,
      createdAt: now,
    };
    this.scans.set(scan.id, scan);
    return structuredClone(scan);
  }

  async updateScan(
    scanId: string,
    patch: UpdateSecurityScanInput,
  ): Promise<SecurityScan | null> {
    const existing = this.scans.get(scanId);
    if (!existing) return null;
    const updated: SecurityScan = {
      ...existing,
      ...(patch.runnerId !== undefined ? { runnerId: patch.runnerId } : {}),
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      ...(patch.commitSha !== undefined ? { commitSha: patch.commitSha } : {}),
      ...(patch.scannerVersion !== undefined ? { scannerVersion: patch.scannerVersion } : {}),
      ...(patch.summaryJson !== undefined ? { summaryJson: patch.summaryJson } : {}),
      ...(patch.errorMessage !== undefined ? { errorMessage: patch.errorMessage } : {}),
      ...(patch.startedAt !== undefined
        ? { startedAt: patch.startedAt ? patch.startedAt.toISOString() : null }
        : {}),
      ...(patch.completedAt !== undefined
        ? { completedAt: patch.completedAt ? patch.completedAt.toISOString() : null }
        : {}),
    };
    this.scans.set(scanId, updated);
    return structuredClone(updated);
  }

  async listScansByProject(projectId: string, limit = 20): Promise<SecurityScan[]> {
    return Array.from(this.scans.values())
      .filter((s) => s.projectId === projectId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit)
      .map((s) => structuredClone(s));
  }

  async getLatestScanByProject(
    projectId: string,
    options?: { triggerType?: SecurityTriggerType },
  ): Promise<SecurityScan | null> {
    const matches = Array.from(this.scans.values())
      .filter(
        (s) =>
          s.projectId === projectId &&
          (!options?.triggerType || s.triggerType === options.triggerType),
      )
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return matches[0] ? structuredClone(matches[0]) : null;
  }

  async upsertParsedFindings(params: {
    projectId: string;
    repoId: string | null;
    scanId: string;
    findings: ParsedSarifFinding[];
  }): Promise<void> {
    const now = new Date().toISOString();
    for (const f of params.findings) {
      const existing = Array.from(this.findings.values()).find(
        (item) => item.projectId === params.projectId && item.fingerprint === f.fingerprint,
      );
      if (existing) {
        const nextStatus: SecurityFindingStatus =
          existing.status === 'ignored' || existing.status === 'in_progress'
            ? existing.status
            : 'open';
        this.findings.set(existing.id, {
          ...existing,
          repoId: params.repoId,
          category: f.category,
          severity: f.severity,
          status: nextStatus,
          title: f.title,
          description: f.description,
          filePath: f.filePath,
          startLine: f.startLine,
          packageName: f.packageName,
          installedVer: f.installedVer,
          fixedVer: f.fixedVer,
          redactedSnippet: f.redactedSnippet,
          lastScanId: params.scanId,
          ...(nextStatus === 'open'
            ? { resolvedAt: null, resolvedReason: null }
            : {}),
          lastSeenAt: now,
        });
      } else {
        const id = randomUUID();
        this.findings.set(id, {
          id,
          projectId: params.projectId,
          repoId: params.repoId,
          fingerprint: f.fingerprint,
          category: f.category,
          severity: f.severity,
          status: 'open',
          ruleId: f.ruleId,
          title: f.title,
          description: f.description,
          filePath: f.filePath,
          startLine: f.startLine,
          packageName: f.packageName,
          installedVer: f.installedVer,
          fixedVer: f.fixedVer,
          redactedSnippet: f.redactedSnippet,
          lastScanId: params.scanId,
          sessionId: null,
          resolvedAt: null,
          resolvedReason: null,
          firstSeenAt: now,
          lastSeenAt: now,
        });
      }
    }
  }

  async autoResolveMissingFindings(params: {
    projectId: string;
    repoId: string | null;
    currentScanId: string;
  }): Promise<number> {
    const now = new Date().toISOString();
    let count = 0;
    for (const [id, f] of this.findings.entries()) {
      if (
        f.projectId === params.projectId &&
        (!params.repoId || f.repoId === params.repoId) &&
        (f.status === 'open' || f.status === 'in_progress') &&
        f.lastScanId !== params.currentScanId
      ) {
        this.findings.set(id, {
          ...f,
          status: 'resolved',
          resolvedAt: now,
          resolvedReason: 'scan',
        });
        count += 1;
      }
    }
    return count;
  }

  async listFindingsByProject(
    projectId: string,
    filter?: ListSecurityFindingsFilter,
  ): Promise<SecurityFinding[]> {
    const items = Array.from(this.findings.values()).filter((f) => {
      if (f.projectId !== projectId) return false;
      if (filter?.repoId && f.repoId !== filter.repoId) return false;
      if (filter?.category && f.category !== filter.category) return false;
      if (filter?.severity && f.severity !== filter.severity) return false;
      if (filter?.severities && filter.severities.length > 0 && !filter.severities.includes(f.severity)) {
        return false;
      }
      if (filter?.status && f.status !== filter.status) return false;
      return true;
    });
    return sortFindings(items).map((f) => structuredClone(f));
  }

  async getFindingsByIds(
    projectId: string,
    findingIds: string[],
  ): Promise<SecurityFinding[]> {
    const idSet = new Set(findingIds);
    return Array.from(this.findings.values())
      .filter((f) => f.projectId === projectId && idSet.has(f.id))
      .map((f) => structuredClone(f));
  }

  async getFindingById(
    projectId: string,
    findingId: string,
  ): Promise<SecurityFinding | null> {
    const f = this.findings.get(findingId);
    if (!f || f.projectId !== projectId) return null;
    return structuredClone(f);
  }

  async updateFindingStatus(
    projectId: string,
    findingId: string,
    status: SecurityFindingStatus,
    options?: UpdateSecurityFindingStatusOptions,
  ): Promise<SecurityFinding | null> {
    const f = this.findings.get(findingId);
    if (!f || f.projectId !== projectId) return null;
    const updated: SecurityFinding =
      status === 'resolved'
        ? {
            ...f,
            status,
            resolvedAt: new Date().toISOString(),
            resolvedReason: options?.resolvedReason ?? 'manual',
          }
        : {
            ...f,
            status,
            resolvedAt: null,
            resolvedReason: null,
            ...(status === 'open' && options?.clearSessionId
              ? { sessionId: null }
              : {}),
          };
    this.findings.set(findingId, updated);
    return structuredClone(updated);
  }

  async markFindingsInProgress(
    projectId: string,
    findingIds: string[],
    sessionId: string,
  ): Promise<void> {
    for (const id of findingIds) {
      const f = this.findings.get(id);
      if (f && f.projectId === projectId) {
        this.findings.set(id, {
          ...f,
          status: 'in_progress',
          sessionId,
          resolvedAt: null,
          resolvedReason: null,
        });
      }
    }
  }

  async listInProgressFindingsBySession(sessionId: string): Promise<SecurityFinding[]> {
    const items = Array.from(this.findings.values()).filter(
      (f) => f.sessionId === sessionId && f.status === 'in_progress',
    );
    return sortFindings(items).map((f) => structuredClone(f));
  }

  async releaseInProgressFindingsBySession(sessionId: string): Promise<number> {
    let count = 0;
    for (const [id, f] of this.findings.entries()) {
      if (f.sessionId === sessionId && f.status === 'in_progress') {
        this.findings.set(id, {
          ...f,
          status: 'open',
          sessionId: null,
          resolvedAt: null,
          resolvedReason: null,
        });
        count += 1;
      }
    }
    return count;
  }

  async countOpenSummary(projectId: string): Promise<SecuritySummary> {
    const summary: SecuritySummary = {
      critical: 0,
      high: 0,
      medium: 0,
      low: 0,
      unknown: 0,
    };
    for (const f of this.findings.values()) {
      if (f.projectId === projectId && f.status === 'open') {
        summary[f.severity] += 1;
      }
    }
    return summary;
  }
}
