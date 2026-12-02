import {
  boolean,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import type {
  ArtifactKind,
  Attachment,
  CiStatus,
  HarnessType,
  MessageRole,
  ProviderHealthState,
  QuotaConfig,
  ScheduleWindow,
  SessionMode,
  SessionPhase,
  SessionStatus,
  ShipPolicy,
  ShipRunStatus,
  ToolEvent,
} from '@agentmesh/shared';

export type WorkHoursOverride = 'auto' | 'force_on' | 'force_off';

export type GitHubPatMode = 'default' | 'specific' | 'none';

export interface ReleaseConfig {
  bump?: 'patch' | 'minor' | 'major';
  tagPrefix?: string;
  createGithubRelease?: boolean;
  releaseBranch?: string;
  changelogPath?: string;
  [key: string]: unknown;
}

export interface QueuedPromptItem {
  id: string;
  content: string;
  attachments?: Attachment[];
  createdAt: string;
}

export const githubPats = pgTable(
  'github_pats',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull().unique(),
    encryptedToken: text('encrypted_token').notNull(),
    isDefault: boolean('is_default').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('idx_github_pats_default').on(table.isDefault)],
);

export const repos = pgTable('repos', {
  id: text('id').primaryKey(),
  slug: text('slug').notNull().unique(),
  name: text('name').notNull(),
  cloneUrl: text('clone_url').notNull(),
  defaultBranch: text('default_branch').notNull().default('main'),
  encryptedGithubPat: text('encrypted_github_pat'),
  githubPatId: text('github_pat_id').references(() => githubPats.id, { onDelete: 'set null' }),
  githubPatMode: text('github_pat_mode').$type<GitHubPatMode>().notNull().default('default'),
  defaultRoutingPreset: text('default_routing_preset'),
  homelabNamespaces: jsonb('homelab_namespaces').$type<string[]>().notNull().default([]),
  releaseConfig: jsonb('release_config').$type<ReleaseConfig>().notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const providerAccounts = pgTable(
  'provider_accounts',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    harnessType: text('harness_type').$type<HarnessType>().notNull(),
    baseUrl: text('base_url'),
    modelId: text('model_id').notNull(),
    encryptedCreds: text('encrypted_creds'),
    scheduleJson: jsonb('schedule_json').$type<ScheduleWindow[]>().notNull().default([]),
    quotaConfigJson: jsonb('quota_config_json').$type<QuotaConfig>().notNull().default({}),
    healthState: text('health_state').$type<ProviderHealthState>().notNull().default('healthy'),
    cooldownUntil: timestamp('cooldown_until', { withTimezone: true }),
    lastError: text('last_error'),
    enabled: boolean('enabled').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_provider_accounts_harness_enabled').on(table.harnessType, table.enabled),
  ],
);

export const routingPolicies = pgTable('routing_policies', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  isDefault: boolean('is_default').notNull().default(false),
  tiersJson: jsonb('tiers_json').$type<Record<string, unknown>>().notNull().default({}),
  phaseMapJson: jsonb('phase_map_json').$type<Record<string, unknown>>().notNull().default({}),
  escalationConfigJson: jsonb('escalation_config_json')
    .$type<Record<string, unknown>>()
    .notNull()
    .default({}),
  workHoursOverride: text('work_hours_override')
    .$type<WorkHoursOverride>()
    .notNull()
    .default('auto'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const sessions = pgTable(
  'sessions',
  {
    id: text('id').primaryKey(),
    repoId: text('repo_id')
      .notNull()
      .references(() => repos.id, { onDelete: 'cascade' }),
    parentSessionId: text('parent_session_id').references((): AnyPgColumn => sessions.id, {
      onDelete: 'set null',
    }),
    title: text('title').notNull(),
    mode: text('mode').$type<SessionMode>().notNull().default('interactive'),
    phase: text('phase').$type<SessionPhase>().notNull().default('chat'),
    status: text('status').$type<SessionStatus>().notNull().default('idle'),
    routingOverride: text('routing_override'),
    activeProviderId: text('active_provider_id').references(() => providerAccounts.id, {
      onDelete: 'set null',
    }),
    nativeSessionMap: jsonb('native_session_map')
      .$type<Record<string, string>>()
      .notNull()
      .default({}),
    branchName: text('branch_name'),
    worktreePath: text('worktree_path'),
    homelabContextEnabled: boolean('homelab_context_enabled').notNull().default(false),
    shipPolicy: jsonb('ship_policy').$type<Partial<ShipPolicy>>(),
    queuedPrompts: jsonb('queued_prompts').$type<QueuedPromptItem[]>().notNull().default([]),
    consecutiveFailures: integer('consecutive_failures').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_sessions_repo_id').on(table.repoId),
    index('idx_sessions_parent_session_id').on(table.parentSessionId),
    index('idx_sessions_status').on(table.status),
  ],
);

export const messages = pgTable(
  'messages',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    role: text('role').$type<MessageRole>().notNull(),
    content: text('content').notNull(),
    attachments: jsonb('attachments').$type<Attachment[]>().notNull().default([]),
    providerId: text('provider_id'),
    modelId: text('model_id'),
    toolEvents: jsonb('tool_events').$type<ToolEvent[]>().notNull().default([]),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_messages_session_id_created_at').on(table.sessionId, table.createdAt),
  ],
);

export const sessionArtifacts = pgTable(
  'session_artifacts',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    kind: text('kind').$type<ArtifactKind>().notNull().default('custom'),
    content: text('content').notNull(),
    version: integer('version').notNull().default(1),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('uq_session_artifacts_session_id_name').on(table.sessionId, table.name),
  ],
);

export const usageLedger = pgTable(
  'usage_ledger',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id').references(() => sessions.id, { onDelete: 'set null' }),
    providerId: text('provider_id').notNull(),
    modelId: text('model_id').notNull(),
    phase: text('phase').$type<SessionPhase>().notNull(),
    inputTokens: integer('input_tokens').notNull().default(0),
    outputTokens: integer('output_tokens').notNull().default(0),
    costUsd: doublePrecision('cost_usd').notNull().default(0),
    durationMs: integer('duration_ms').notNull().default(0),
    outcome: text('outcome').notNull().default('success'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_usage_ledger_session_id').on(table.sessionId),
    index('idx_usage_ledger_provider_created').on(table.providerId, table.createdAt),
  ],
);

export const shipRuns = pgTable(
  'ship_runs',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    prNumber: integer('pr_number'),
    prUrl: text('pr_url'),
    branchName: text('branch_name').notNull(),
    ciStatus: text('ci_status').$type<CiStatus>().notNull().default('unknown'),
    ciFixAttempts: integer('ci_fix_attempts').notNull().default(0),
    mergedAt: timestamp('merged_at', { withTimezone: true }),
    releaseTag: text('release_tag'),
    releaseUrl: text('release_url'),
    status: text('status').$type<ShipRunStatus>().notNull().default('pending'),
    lastError: text('last_error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('idx_ship_runs_session_id').on(table.sessionId)],
);

export const pushSubscriptions = pgTable('push_subscriptions', {
  id: text('id').primaryKey(),
  endpoint: text('endpoint').notNull().unique(),
  p256dh: text('p256dh').notNull(),
  auth: text('auth').notNull(),
  userId: text('user_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const schema = {
  githubPats,
  repos,
  providerAccounts,
  routingPolicies,
  sessions,
  messages,
  sessionArtifacts,
  usageLedger,
  shipRuns,
  pushSubscriptions,
};

export type GitHubPatRow = typeof githubPats.$inferSelect;
export type NewGitHubPatRow = typeof githubPats.$inferInsert;
export type RepoRow = typeof repos.$inferSelect;
export type NewRepoRow = typeof repos.$inferInsert;
export type ProviderAccountRow = typeof providerAccounts.$inferSelect;
export type NewProviderAccountRow = typeof providerAccounts.$inferInsert;
export type RoutingPolicyRow = typeof routingPolicies.$inferSelect;
export type NewRoutingPolicyRow = typeof routingPolicies.$inferInsert;
export type SessionRow = typeof sessions.$inferSelect;
export type NewSessionRow = typeof sessions.$inferInsert;
export type MessageRow = typeof messages.$inferSelect;
export type NewMessageRow = typeof messages.$inferInsert;
export type SessionArtifactRow = typeof sessionArtifacts.$inferSelect;
export type NewSessionArtifactRow = typeof sessionArtifacts.$inferInsert;
export type UsageLedgerRow = typeof usageLedger.$inferSelect;
export type NewUsageLedgerRow = typeof usageLedger.$inferInsert;
export type ShipRunRow = typeof shipRuns.$inferSelect;
export type NewShipRunRow = typeof shipRuns.$inferInsert;
export type PushSubscriptionRow = typeof pushSubscriptions.$inferSelect;
export type NewPushSubscriptionRow = typeof pushSubscriptions.$inferInsert;
