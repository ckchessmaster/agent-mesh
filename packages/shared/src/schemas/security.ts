import { z } from 'zod';

export const SecurityScannerSchema = z.enum(['trivy']);
export type SecurityScanner = z.infer<typeof SecurityScannerSchema>;

export const SecurityTriggerTypeSchema = z.enum(['scheduled', 'manual']);
export type SecurityTriggerType = z.infer<typeof SecurityTriggerTypeSchema>;

export const SecurityScanStatusSchema = z.enum(['queued', 'running', 'completed', 'failed']);
export type SecurityScanStatus = z.infer<typeof SecurityScanStatusSchema>;

export const SecurityFindingCategorySchema = z.enum(['vuln', 'secret', 'misconfig']);
export type SecurityFindingCategory = z.infer<typeof SecurityFindingCategorySchema>;

export const SecurityFindingSeveritySchema = z.enum([
  'critical',
  'high',
  'medium',
  'low',
  'unknown',
]);
export type SecurityFindingSeverity = z.infer<typeof SecurityFindingSeveritySchema>;

export const SecurityFindingStatusSchema = z.enum([
  'open',
  'in_progress',
  'ignored',
  'resolved',
]);
export type SecurityFindingStatus = z.infer<typeof SecurityFindingStatusSchema>;

export const SecurityFindingResolutionReasonSchema = z.enum(['scan', 'manual']);
export type SecurityFindingResolutionReason = z.infer<
  typeof SecurityFindingResolutionReasonSchema
>;

export const SecuritySummarySchema = z.object({
  critical: z.number().int().nonnegative().default(0),
  high: z.number().int().nonnegative().default(0),
  medium: z.number().int().nonnegative().default(0),
  low: z.number().int().nonnegative().default(0),
  unknown: z.number().int().nonnegative().default(0),
});
export type SecuritySummary = z.infer<typeof SecuritySummarySchema>;

export const SecurityScanSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  repoId: z.string().min(1).nullable().optional(),
  repoSlug: z.string().nullable().optional(),
  runnerId: z.string().min(1).nullable().optional(),
  triggerType: SecurityTriggerTypeSchema,
  status: SecurityScanStatusSchema,
  commitSha: z.string().nullable().optional(),
  scanner: z.string().default('trivy'),
  scannerVersion: z.string().nullable().optional(),
  summaryJson: SecuritySummarySchema.nullable().optional(),
  errorMessage: z.string().nullable().optional(),
  startedAt: z.string().datetime().nullable().optional(),
  completedAt: z.string().datetime().nullable().optional(),
  createdAt: z.string().datetime(),
});
export type SecurityScan = z.infer<typeof SecurityScanSchema>;

export const SecurityFindingSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  repoId: z.string().min(1).nullable().optional(),
  repoSlug: z.string().nullable().optional(),
  fingerprint: z.string().min(1),
  category: SecurityFindingCategorySchema,
  severity: SecurityFindingSeveritySchema,
  status: SecurityFindingStatusSchema,
  ruleId: z.string().min(1),
  title: z.string().min(1),
  description: z.string().nullable().optional(),
  filePath: z.string().nullable().optional(),
  startLine: z.number().int().nullable().optional(),
  packageName: z.string().nullable().optional(),
  installedVer: z.string().nullable().optional(),
  fixedVer: z.string().nullable().optional(),
  redactedSnippet: z.string().nullable().optional(),
  lastScanId: z.string().min(1).nullable().optional(),
  sessionId: z.string().min(1).nullable().optional(),
  resolvedAt: z.string().datetime().nullable().optional(),
  resolvedReason: SecurityFindingResolutionReasonSchema.nullable().optional(),
  firstSeenAt: z.string().datetime(),
  lastSeenAt: z.string().datetime(),
});
export type SecurityFinding = z.infer<typeof SecurityFindingSchema>;

export const UpdateSecurityFindingStatusInputSchema = z.object({
  status: z.enum(['open', 'ignored', 'resolved']),
});
export type UpdateSecurityFindingStatusInput = z.infer<
  typeof UpdateSecurityFindingStatusInputSchema
>;

export const TriggerSecurityFixInputSchema = z.object({
  findingIds: z.array(z.string().min(1)).min(1).max(100),
});
export type TriggerSecurityFixInput = z.infer<typeof TriggerSecurityFixInputSchema>;
