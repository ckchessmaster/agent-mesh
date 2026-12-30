import { z } from 'zod';

/**
 * Global runtime settings (`system_settings`).
 *
 * These are operational, non-security knobs stored as a singleton DB row with
 * a JSONB `overrides` map. Precedence per key: DB override (when present and
 * non-null) -> env value (if explicitly configured via env/Helm) -> code
 * default. Security policy switches, auth allowlists, secrets, and
 * cluster/edge infra are deliberately NOT part of this store; they stay
 * locked in Helm/env. The PATCH schema below is `.strict()` so attempts to
 * write unknown/locked keys are rejected with a 400.
 */

/** Sections group related settings for the Settings UI and per-section resets. */
export const SYSTEM_SETTING_SECTIONS = [
  'mcp_gateway',
  'delegated_mcp',
  'general',
  'memory_security',
  'ship',
  'authentik',
  'runner_fleet',
] as const;

export const SystemSettingSectionSchema = z.enum(SYSTEM_SETTING_SECTIONS);
export type SystemSettingSection = z.infer<typeof SystemSettingSectionSchema>;

/** Section metadata used by both the server (reset scoping) and the web UI. */
export interface SystemSettingSectionDescriptor {
  id: SystemSettingSection;
  label: string;
  description: string;
  keys: readonly SystemSettingKey[];
}

// ---------------------------------------------------------------------------
// Per-key field schemas (bounds live here so server and web never drift).
// ---------------------------------------------------------------------------

const trimmedString = z.string().trim().min(1).max(128);

const githubRepoString = trimmedString.regex(
  /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/,
  'Expected owner/repo format',
);

const emailLikeString = trimmedString.regex(
  /^[^\s@]+@[^\s@]+$/,
  'Expected an email-like string',
);

/** Full per-key schema table. Keys are exhaustive; order groups by section. */
const SETTING_FIELD_SCHEMAS = {
  // MCP Gateway
  mcpMaxBatchSize: z.number().int().min(1).max(100),
  mcpRateLimitMax: z.number().int().min(1).max(10_000),
  mcpIpRateLimitMax: z.number().int().min(1).max(10_000),
  mcpAuthFailRateLimitMax: z.number().int().min(1).max(1_000),
  mcpTestTimeoutMs: z.number().int().min(1_000).max(120_000),
  // Delegated MCP
  mcpDelegatedDiscoveryTimeoutMs: z.number().int().min(1_000).max(120_000),
  mcpDelegatedCallTimeoutMs: z.number().int().min(1_000).max(300_000),
  mcpDelegatedMaxResponseBytes: z.number().int().min(65_536).max(20_971_520),
  mcpDelegatedCacheTtlMs: z.number().int().min(0).max(3_600_000),
  // General & Turns
  maxAttachmentBytes: z.number().int().min(1_048_576).max(104_857_600),
  turnInactivityTimeoutMs: z.number().int().min(60_000).max(14_400_000),
  turnMaxWallClockMs: z.number().int().min(60_000).max(28_800_000),
  handoffMaxBytes: z.number().int().min(4_096).max(131_072),
  mcpApprovalTimeoutMs: z.number().int().min(60_000).max(3_600_000),
  // Memory & Security
  memoryPromptBudgetChars: z.number().int().min(500).max(32_000),
  memoryPromptMaxItems: z.number().int().min(1).max(100),
  securityAuditIntervalMs: z.number().int().min(60_000).max(86_400_000),
  apiAuthFailRateLimitMax: z.number().int().min(1).max(1_000),
  // Ship Pipeline
  shipPollIntervalMs: z.number().int().min(5_000).max(300_000),
  shipMaxCiFixAttempts: z.number().int().min(0).max(10),
  shipMaxReviewFixAttempts: z.number().int().min(0).max(10),
  shipMaxBranchUpdateAttempts: z.number().int().min(0).max(10),
  shipMaxMergeDeferralMs: z.number().int().min(30_000).max(1_800_000),
  // Authentik OAuth
  authentikAuthorizationFlowSlug: trimmedString,
  authentikInvalidationFlowSlug: trimmedString,
  authentikSigningKeyName: trimmedString.nullable(),
  authentikPropertyMappingNames: z
    .array(z.string().trim().min(1).max(128))
    .max(32),
  // Runner Fleet Defaults
  runnerMinFreeDiskMb: z.number().int().min(0).max(102_400),
  runnerUpdateGithubRepo: githubRepoString,
  runnerWorktreeTtlHours: z.number().min(0).max(8_760),
  runnerWorktreeGcIntervalMs: z.number().int().min(0).max(86_400_000),
  runnerHeartbeatIntervalMs: z.number().int().min(5_000).max(120_000),
  runnerGitAuthorName: trimmedString,
  runnerGitAuthorEmail: emailLikeString,
  runnerAutoManageHarnesses: z.boolean(),
  runnerHarnessUpdateIntervalHours: z.number().min(0).max(720),
  runnerPlaywrightIdleTimeoutMs: z.number().int().min(60_000).max(14_400_000),
} as const;

export type SystemSettingKey = keyof typeof SETTING_FIELD_SCHEMAS;

export const SYSTEM_SETTING_KEYS = Object.keys(
  SETTING_FIELD_SCHEMAS,
) as SystemSettingKey[];

export const SystemSettingKeySchema = z.enum(
  SYSTEM_SETTING_KEYS as [SystemSettingKey, ...SystemSettingKey[]],
);

/** Fully resolved settings object (every key present). */
export const SystemSettingsValuesSchema = z.object(SETTING_FIELD_SCHEMAS);
export type SystemSettingsValues = z.infer<typeof SystemSettingsValuesSchema>;

/** Raw DB override map (only overridden keys present). */
export const SystemSettingsOverridesSchema =
  SystemSettingsValuesSchema.partial();
export type SystemSettingsOverrides = z.infer<
  typeof SystemSettingsOverridesSchema
>;

/**
 * PATCH body: every field optional; `null` clears the DB override for that
 * key (restoring env/default). `.strict()` rejects unknown or Helm-locked
 * keys with a validation error (mapped to 400 by the route).
 *
 * Built with explicit per-key references (rather than a mapped type over
 * `SETTING_FIELD_SCHEMAS`) so Zod infers each field's output type directly.
 */
const nullableOptional = <T extends z.ZodTypeAny>(schema: T) =>
  z.union([schema, z.null()]).optional();

export const PatchSystemSettingsInputSchema = z
  .object({
    mcpMaxBatchSize: nullableOptional(SETTING_FIELD_SCHEMAS.mcpMaxBatchSize),
    mcpRateLimitMax: nullableOptional(SETTING_FIELD_SCHEMAS.mcpRateLimitMax),
    mcpIpRateLimitMax: nullableOptional(SETTING_FIELD_SCHEMAS.mcpIpRateLimitMax),
    mcpAuthFailRateLimitMax: nullableOptional(
      SETTING_FIELD_SCHEMAS.mcpAuthFailRateLimitMax,
    ),
    mcpTestTimeoutMs: nullableOptional(SETTING_FIELD_SCHEMAS.mcpTestTimeoutMs),
    mcpDelegatedDiscoveryTimeoutMs: nullableOptional(
      SETTING_FIELD_SCHEMAS.mcpDelegatedDiscoveryTimeoutMs,
    ),
    mcpDelegatedCallTimeoutMs: nullableOptional(
      SETTING_FIELD_SCHEMAS.mcpDelegatedCallTimeoutMs,
    ),
    mcpDelegatedMaxResponseBytes: nullableOptional(
      SETTING_FIELD_SCHEMAS.mcpDelegatedMaxResponseBytes,
    ),
    mcpDelegatedCacheTtlMs: nullableOptional(
      SETTING_FIELD_SCHEMAS.mcpDelegatedCacheTtlMs,
    ),
    maxAttachmentBytes: nullableOptional(SETTING_FIELD_SCHEMAS.maxAttachmentBytes),
    turnInactivityTimeoutMs: nullableOptional(
      SETTING_FIELD_SCHEMAS.turnInactivityTimeoutMs,
    ),
    turnMaxWallClockMs: nullableOptional(SETTING_FIELD_SCHEMAS.turnMaxWallClockMs),
    handoffMaxBytes: nullableOptional(SETTING_FIELD_SCHEMAS.handoffMaxBytes),
    mcpApprovalTimeoutMs: nullableOptional(SETTING_FIELD_SCHEMAS.mcpApprovalTimeoutMs),
    memoryPromptBudgetChars: nullableOptional(
      SETTING_FIELD_SCHEMAS.memoryPromptBudgetChars,
    ),
    memoryPromptMaxItems: nullableOptional(SETTING_FIELD_SCHEMAS.memoryPromptMaxItems),
    securityAuditIntervalMs: nullableOptional(
      SETTING_FIELD_SCHEMAS.securityAuditIntervalMs,
    ),
    apiAuthFailRateLimitMax: nullableOptional(
      SETTING_FIELD_SCHEMAS.apiAuthFailRateLimitMax,
    ),
    shipPollIntervalMs: nullableOptional(SETTING_FIELD_SCHEMAS.shipPollIntervalMs),
    shipMaxCiFixAttempts: nullableOptional(SETTING_FIELD_SCHEMAS.shipMaxCiFixAttempts),
    shipMaxReviewFixAttempts: nullableOptional(
      SETTING_FIELD_SCHEMAS.shipMaxReviewFixAttempts,
    ),
    shipMaxBranchUpdateAttempts: nullableOptional(
      SETTING_FIELD_SCHEMAS.shipMaxBranchUpdateAttempts,
    ),
    shipMaxMergeDeferralMs: nullableOptional(
      SETTING_FIELD_SCHEMAS.shipMaxMergeDeferralMs,
    ),
    authentikAuthorizationFlowSlug: nullableOptional(
      SETTING_FIELD_SCHEMAS.authentikAuthorizationFlowSlug,
    ),
    authentikInvalidationFlowSlug: nullableOptional(
      SETTING_FIELD_SCHEMAS.authentikInvalidationFlowSlug,
    ),
    authentikSigningKeyName: nullableOptional(
      SETTING_FIELD_SCHEMAS.authentikSigningKeyName,
    ),
    authentikPropertyMappingNames: nullableOptional(
      SETTING_FIELD_SCHEMAS.authentikPropertyMappingNames,
    ),
    runnerMinFreeDiskMb: nullableOptional(SETTING_FIELD_SCHEMAS.runnerMinFreeDiskMb),
    runnerUpdateGithubRepo: nullableOptional(
      SETTING_FIELD_SCHEMAS.runnerUpdateGithubRepo,
    ),
    runnerWorktreeTtlHours: nullableOptional(
      SETTING_FIELD_SCHEMAS.runnerWorktreeTtlHours,
    ),
    runnerWorktreeGcIntervalMs: nullableOptional(
      SETTING_FIELD_SCHEMAS.runnerWorktreeGcIntervalMs,
    ),
    runnerHeartbeatIntervalMs: nullableOptional(
      SETTING_FIELD_SCHEMAS.runnerHeartbeatIntervalMs,
    ),
    runnerGitAuthorName: nullableOptional(SETTING_FIELD_SCHEMAS.runnerGitAuthorName),
    runnerGitAuthorEmail: nullableOptional(SETTING_FIELD_SCHEMAS.runnerGitAuthorEmail),
    runnerAutoManageHarnesses: nullableOptional(
      SETTING_FIELD_SCHEMAS.runnerAutoManageHarnesses,
    ),
    runnerHarnessUpdateIntervalHours: nullableOptional(
      SETTING_FIELD_SCHEMAS.runnerHarnessUpdateIntervalHours,
    ),
    runnerPlaywrightIdleTimeoutMs: nullableOptional(
      SETTING_FIELD_SCHEMAS.runnerPlaywrightIdleTimeoutMs,
    ),
  })
  .strict();
export type PatchSystemSettingsInput = z.infer<
  typeof PatchSystemSettingsInputSchema
>;

/** Reset body: scope by section, by explicit keys, or (both omitted) reset all. */
export const ResetSystemSettingsInputSchema = z
  .object({
    section: SystemSettingSectionSchema.optional(),
    keys: z.array(SystemSettingKeySchema).optional(),
  })
  .strict();
export type ResetSystemSettingsInput = z.infer<
  typeof ResetSystemSettingsInputSchema
>;

/** Where a setting's effective (or fallback) value comes from. */
export const SystemSettingSourceSchema = z.enum(['db', 'env', 'default']);
export type SystemSettingSource = z.infer<typeof SystemSettingSourceSchema>;

/** Read-only summary entries for Helm/env-locked policy values (UI visibility). */
export const SystemSettingsLockedEntrySchema = z.object({
  key: z.string(),
  label: z.string(),
  value: z.union([z.string(), z.number(), z.boolean(), z.null()]),
});
export type SystemSettingsLockedEntry = z.infer<
  typeof SystemSettingsLockedEntrySchema
>;

/** Response shape for GET /api/settings (and PATCH/reset responses). */
export const SystemSettingsResponseSchema = z.object({
  values: SystemSettingsValuesSchema,
  overrides: SystemSettingsOverridesSchema,
  envDefaults: SystemSettingsValuesSchema,
  /** Source of each key's effective value ('db' when overridden). */
  sources: z.record(z.string(), SystemSettingSourceSchema),
  /** Source of each key's fallback (env/default) value. */
  fallbackSources: z.record(z.string(), z.enum(['env', 'default'])),
  locked: z.array(SystemSettingsLockedEntrySchema),
  updatedAt: z.string().nullable(),
  updatedBy: z.string().nullable(),
});
export type SystemSettingsResponse = z.infer<typeof SystemSettingsResponseSchema>;

// ---------------------------------------------------------------------------
// Section descriptors + code defaults
// ---------------------------------------------------------------------------

export const SYSTEM_SETTINGS_SECTIONS: readonly SystemSettingSectionDescriptor[] =
  [
    {
      id: 'mcp_gateway',
      label: 'MCP Gateway',
      description:
        'Batching, rate limits, and test-probe timeout for the aggregated /mcp gateway.',
      keys: [
        'mcpMaxBatchSize',
        'mcpRateLimitMax',
        'mcpIpRateLimitMax',
        'mcpAuthFailRateLimitMax',
        'mcpTestTimeoutMs',
      ],
    },
    {
      id: 'delegated_mcp',
      label: 'Delegated MCP',
      description:
        'Timeouts, response size cap, and discovery cache TTL for upstream delegated MCP servers.',
      keys: [
        'mcpDelegatedDiscoveryTimeoutMs',
        'mcpDelegatedCallTimeoutMs',
        'mcpDelegatedMaxResponseBytes',
        'mcpDelegatedCacheTtlMs',
      ],
    },
    {
      id: 'general',
      label: 'General & Turns',
      description:
        'Attachment size cap, turn timeouts, MCP approval wait budget, and handoff brief budget.',
      keys: [
        'maxAttachmentBytes',
        'turnInactivityTimeoutMs',
        'turnMaxWallClockMs',
        'handoffMaxBytes',
        'mcpApprovalTimeoutMs',
      ],
    },
    {
      id: 'memory_security',
      label: 'Memory & Security',
      description:
        'Memory prompt injection budget, the periodic security audit interval, and the Web API auth-fail lockout limit.',
      keys: [
        'memoryPromptBudgetChars',
        'memoryPromptMaxItems',
        'securityAuditIntervalMs',
        'apiAuthFailRateLimitMax',
      ],
    },
    {
      id: 'ship',
      label: 'Ship Pipeline',
      description:
        'Poll interval, retry limits (CI fix, PR review fix, branch updates), and merge-deferral cap for the Ship pipeline.',
      keys: [
        'shipPollIntervalMs',
        'shipMaxCiFixAttempts',
        'shipMaxReviewFixAttempts',
        'shipMaxBranchUpdateAttempts',
        'shipMaxMergeDeferralMs',
      ],
    },
    {
      id: 'authentik',
      label: 'Authentik OAuth',
      description:
        'Authorization/invalidation flow slugs, signing key, and property mapping names.',
      keys: [
        'authentikAuthorizationFlowSlug',
        'authentikInvalidationFlowSlug',
        'authentikSigningKeyName',
        'authentikPropertyMappingNames',
      ],
    },
    {
      id: 'runner_fleet',
      label: 'Runner Fleet Defaults',
      description:
        'Fleet-wide defaults pushed to connected runners (worktree GC, heartbeat, git author, harnesses, Playwright).',
      keys: [
        'runnerMinFreeDiskMb',
        'runnerUpdateGithubRepo',
        'runnerWorktreeTtlHours',
        'runnerWorktreeGcIntervalMs',
        'runnerHeartbeatIntervalMs',
        'runnerGitAuthorName',
        'runnerGitAuthorEmail',
        'runnerAutoManageHarnesses',
        'runnerHarnessUpdateIntervalHours',
        'runnerPlaywrightIdleTimeoutMs',
      ],
    },
  ];

/** Code-default value for every key (fallback when neither DB nor env is set). */
export const SYSTEM_SETTING_DEFAULTS: SystemSettingsValues = {
  mcpMaxBatchSize: 20,
  mcpRateLimitMax: 60,
  mcpIpRateLimitMax: 120,
  mcpAuthFailRateLimitMax: 15,
  mcpTestTimeoutMs: 20_000,
  mcpDelegatedDiscoveryTimeoutMs: 10_000,
  mcpDelegatedCallTimeoutMs: 30_000,
  mcpDelegatedMaxResponseBytes: 2_097_152,
  mcpDelegatedCacheTtlMs: 300_000,
  maxAttachmentBytes: 26_214_400,
  turnInactivityTimeoutMs: 1_200_000,
  turnMaxWallClockMs: 7_200_000,
  handoffMaxBytes: 24_576,
  mcpApprovalTimeoutMs: 600_000,
  memoryPromptBudgetChars: 4_000,
  memoryPromptMaxItems: 15,
  securityAuditIntervalMs: 3_600_000,
  apiAuthFailRateLimitMax: 60,
  shipPollIntervalMs: 15_000,
  shipMaxCiFixAttempts: 3,
  shipMaxReviewFixAttempts: 2,
  shipMaxBranchUpdateAttempts: 3,
  shipMaxMergeDeferralMs: 300_000,
  authentikAuthorizationFlowSlug:
    'default-provider-authorization-implicit-consent',
  authentikInvalidationFlowSlug: 'default-provider-invalidation-flow',
  authentikSigningKeyName: null,
  authentikPropertyMappingNames: [],
  runnerMinFreeDiskMb: 2048,
  runnerUpdateGithubRepo: 'ckchessmaster/agent-mesh',
  runnerWorktreeTtlHours: 72,
  runnerWorktreeGcIntervalMs: 900_000,
  runnerHeartbeatIntervalMs: 15_000,
  runnerGitAuthorName: 'AgentMesh Bot',
  runnerGitAuthorEmail: 'agentmesh@local.chriskingdon.com',
  runnerAutoManageHarnesses: true,
  runnerHarnessUpdateIntervalHours: 24,
  runnerPlaywrightIdleTimeoutMs: 1_800_000,
};

/** Map of section id -> keys, for server-side reset scoping. */
export const SYSTEM_SETTING_KEYS_BY_SECTION: Record<
  SystemSettingSection,
  readonly SystemSettingKey[]
> = Object.fromEntries(
  SYSTEM_SETTINGS_SECTIONS.map((s) => [s.id, s.keys]),
) as Record<SystemSettingSection, readonly SystemSettingKey[]>;