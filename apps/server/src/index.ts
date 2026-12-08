import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { createDb } from './db/index.js';
import { runMigrations } from './db/migrate.js';

// Public exports for downstream server modules & tests
export { buildApp } from './app.js';
export type { AppContext, AppDependencies, ServerPlugin } from './app.js';
export { DEV_FALLBACK_ENCRYPTION_KEY, EnvSchema, loadConfig } from './config.js';
export type { AppConfig, LoadConfigOptions, RawEnv } from './config.js';
export {
  checkDbHealth,
  createDb,
  createDbFromPool,
  createDbPool,
  schema,
} from './db/index.js';
export type { Database, DbConnection } from './db/index.js';
export * from './db/schema.js';
export { runMigrations } from './db/migrate.js';
export type { RunMigrationsOptions, RunMigrationsResult } from './db/migrate.js';
export {
  decryptJson,
  decryptSecret,
  encryptJson,
  encryptSecret,
  isEncryptedSecret,
  parseEncryptionKey,
} from './security/crypto.js';
export {
  constantTimeEqual,
  createAuthVerifier,
  registerAuthHook,
  verifyRunnerSecret,
} from './security/auth.js';
export type {
  AuthConfigInput,
  AuthenticatedUser,
  AuthMethod,
  AuthVerifier,
  CreateAuthVerifierOptions,
  PublicAuthConfig,
} from './security/auth.js';
export {
  buildAttachmentStorageKey,
  buildAttachmentUrl,
  createAttachmentStorage,
  InMemoryAttachmentStorage,
  isValidStorageKey,
  LocalDiskAttachmentStorage,
  S3AttachmentStorage,
  sanitizeStorageSegment,
} from './storage/s3.js';
export type {
  AttachmentStorage,
  AttachmentStorageHealth,
  AttachmentStreamResult,
  S3AttachmentStorageOptions,
  UploadAttachmentInput,
} from './storage/s3.js';
export {
  CreateGitHubPatBodySchema,
  DrizzleGitHubPatStore,
  GitHubPatConflictError,
  InMemoryGitHubPatStore,
  UpdateGitHubPatBodySchema,
} from './repos/github-pat-store.js';
export type {
  CreateGitHubPatBody,
  GitHubPatDto,
  GitHubPatStore,
  UpdateGitHubPatBody,
} from './repos/github-pat-store.js';
export {
  CreateRepoBodySchema,
  DrizzleRepoStore,
  GitHubPatModeSchema,
  InMemoryRepoStore,
  InvalidGitHubPatError,
  ReleaseConfigSchema,
  RepoConflictError,
  slugifyRepoName,
  UpdateRepoBodySchema,
} from './repos/repo-service.js';
export type { CreateRepoBody, RepoDto, RepoStore, UpdateRepoBody } from './repos/repo-service.js';
export {
  DrizzlePushSubscriptionStore,
  InMemoryPushSubscriptionStore,
  WebPushService,
} from './notifications/webpush.js';
export type {
  PushNotificationPayload,
  PushSubscriptionInput,
  PushSubscriptionRecord,
  PushSubscriptionStore,
  SendPushResult,
  WebPushServiceOptions,
} from './notifications/webpush.js';
export { isWithinScheduleWindow } from './routing/schedule.js';
export type { ScheduleEvaluationResult } from './routing/schedule.js';
export {
  CreateProviderBodySchema,
  DrizzleProviderAccountStore,
  InMemoryProviderAccountStore,
  MaxConcurrentTurnsSchema,
  ProviderConflictError,
  ProviderCredentialsSchema,
  UpdateProviderBodySchema,
} from './routing/provider-store.js';
export type {
  CreateProviderBody,
  ProviderAccountDto,
  ProviderAccountStore,
  ProviderCredentials,
  ProviderHealthPatch,
  UpdateProviderBody,
} from './routing/provider-store.js';
export {
  ProviderConcurrencyAbortedError,
  ProviderConcurrencyLimiter,
} from './routing/provider-concurrency.js';
export type {
  ProviderConcurrencyLease,
  ProviderConcurrencySnapshot,
  SlotGrant,
  WaitForSlotOptions,
} from './routing/provider-concurrency.js';
export {
  DEFAULT_POLICY_ID,
  DEFAULT_ROUTING_POLICY_CONFIG,
  DrizzleRoutingPolicyStore,
  FailoverConfigInputSchema,
  InMemoryRoutingPolicyStore,
  normalizeRoutingPolicyConfig,
  pruneRoutingPolicyConfig,
  RoutingModeDefaultsInputSchema,
  RoutingTierTargetInputSchema,
  RoutingTiersMapSchema,
  UpdateRoutingPolicyBodySchema,
  WorkHoursOverrideSchema,
} from './routing/policy-store.js';
export type {
  RoutingPolicyConfig,
  RoutingPolicyDto,
  RoutingPolicyStore,
  RoutingTiersMap,
  UpdateRoutingPolicyBody,
} from './routing/policy-store.js';
export {
  computeRollingUsageFromEntries,
  computeRollupFromEntries,
  DrizzleUsageLedgerStore,
  InMemoryUsageLedgerStore,
} from './routing/usage-store.js';
export type {
  CreateUsageEntryInput,
  ProviderUsageStats,
  UsageLedgerEntryDto,
  UsageLedgerStore,
  UsageOutcome,
  UsageRollupBucket,
  UsageRollupFilter,
  UsageRollupResult,
} from './routing/usage-store.js';
export {
  BACKOFF_503_SECONDS,
  classifyProviderFailure,
  compute503BackoffSeconds,
  DEFAULT_COOLDOWN_429_SECONDS,
  DEFAULT_OPENROUTER_AUTH_KEY_URL,
  evaluateQuotaStatus,
  getEffectiveHealthState,
  isFailoverEligibleFailure,
  isProviderInCooldown,
  OpenRouterBalancePoller,
  QuotaHealthTracker,
} from './routing/quota-health.js';
export type {
  OpenRouterBalanceInfo,
  OpenRouterBalancePollerOptions,
  ProviderFailureInput,
  ProviderFailureKind,
  QuotaEvaluationResult,
  RecordedFailureResult,
} from './routing/quota-health.js';
export { ModelRouter, selectProvider } from './routing/model-router.js';
export type {
  AtCapacityCandidate,
  SelectProviderInput,
  SelectProviderResult,
  SkippedProvider,
} from './routing/model-router.js';
export {
  RunnerHub,
  RunnerRpcTimeoutError,
  RunnerUnavailableError,
} from './runner/runner-hub.js';
export type {
  DispatchTurnOptions,
  RunnerCommandResultMessage,
  RunnerConnectionInfo,
  RunnerDiffResultMessage,
  RunnerDispatcher,
  RunnerHubOptions,
  RunnerTerminalExitMessage,
  RunnerTerminalOutputMessage,
  RunnerTurnResultMessage,
  RunnerWorktreeGcResultMessage,
  ServerDispatchTurnInput,
  ServerRequestDiffInput,
  ServerRequestShipActionInput,
  ServerRequestWorktreeCleanupInput,
  ServerTerminalOpenInput,
  TerminalEventListener,
  TerminalStreamEvent,
} from './runner/runner-hub.js';
export { SessionEventBus } from './sessions/event-bus.js';
export type { SessionEventEnvelope, SessionEventListener } from './sessions/event-bus.js';
export {
  DrizzleSessionStore,
  inferArtifactKind,
  InMemorySessionStore,
  stripNullBytes,
} from './sessions/session-store.js';
export type {
  AppendMessageInput,
  CreateSessionRecordInput,
  ListSessionsFilter,
  MessageDto,
  SessionArtifactDto,
  SessionDto,
  SessionStore,
  UpdateSessionRecordInput,
  UpsertArtifactInput,
} from './sessions/session-store.js';
export {
  RepoNotFoundError,
  SessionNotFoundError,
  SessionOrchestrator,
} from './sessions/session-orchestrator.js';
export type {
  CreateSessionInput,
  ExecuteAutopilotInput,
  SendMessageInput,
  SendMessageResult,
  SessionOrchestratorOptions,
  SwitchModelInput,
} from './sessions/session-orchestrator.js';
export * from './ship/index.js';
export {
  BatchDispatcher,
  EmptyBatchError,
  fetchGitHubIssues,
  GitHubApiError as BatchGitHubApiError,
  InvalidCloneUrlError,
  parseMilestoneMarkdown,
  parseOwnerRepo,
} from './batch/index.js';
export type {
  BatchDispatchInput,
  BatchDispatchResult,
  BatchDispatcherOptions,
  FetchGitHubIssuesOptions,
  GitHubIssueItem,
  ParsedMilestoneTask,
} from './batch/index.js';
export { registerShipRoutes } from './routes/ship.js';
export { registerBatchRoutes } from './routes/batch.js';

export async function startServer(): Promise<void> {
  const config = loadConfig();

  let dbConnection: ReturnType<typeof createDb> | undefined;
  if (config.databaseUrl) {
    dbConnection = createDb(config.databaseUrl);
    await runMigrations(dbConnection.pool, {
      log: (msg) => console.log(msg),
    });
  } else {
    console.warn(
      '[server] DATABASE_URL is unset; running with in-memory stores (non-persistent dev mode).',
    );
  }

  const app = await buildApp({
    config,
    db: dbConnection?.db,
    pool: dbConnection?.pool,
  });

  const shutdown = async (signal: string) => {
    app.log.info({ signal }, 'Shutting down server');
    await app.close();
    if (dbConnection) {
      await dbConnection.pool.end();
    }
    process.exit(0);
  };

  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });

  await app.listen({ port: config.port, host: config.host });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startServer().catch((err) => {
    console.error('[server] Fatal startup error:', err);
    process.exit(1);
  });
}

