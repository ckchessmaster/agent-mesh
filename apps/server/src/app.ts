import {
  matchProviderToStrataRunner,
  buildSkillAssetDirKey,
  type SystemSettingKey,
} from '@agentmesh/shared';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import websocket from '@fastify/websocket';
import Fastify from 'fastify';
import type { FastifyInstance, FastifyServerOptions } from 'fastify';
import type { Pool } from 'pg';
import { ZodError } from 'zod';
import { loadConfig } from './config.js';
import type { AppConfig } from './config.js';
import type { Database } from './db/index.js';
import {
  DrizzlePushSubscriptionStore,
  InMemoryPushSubscriptionStore,
  WebPushService,
} from './notifications/webpush.js';
import type { PushSubscriptionStore } from './notifications/webpush.js';
import {
  DrizzleProjectStore,
  InMemoryProjectStore,
} from './projects/project-store.js';
import type { ProjectStore } from './projects/project-store.js';
import {
  DrizzleGitHubPatStore,
  InMemoryGitHubPatStore,
} from './repos/github-pat-store.js';
import type { GitHubPatStore } from './repos/github-pat-store.js';
import { DrizzleRepoStore, InMemoryRepoStore } from './repos/repo-service.js';
import type { RepoStore } from './repos/repo-service.js';
import { registerAttachmentRoutes } from './routes/attachments.js';
import { registerApiKeyRoutes } from './routes/api-keys.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerAuthVaultRoutes } from './routes/auth-vault.js';
import { registerBenchmarkRoutes } from './routes/benchmarks.js';
import { registerCompanionRoutes } from './routes/companions.js';
import { registerDashboardRoutes } from './routes/dashboard.js';
import { DashboardService } from './dashboard/dashboard-service.js';
import { registerGitHubPatRoutes } from './routes/github-pats.js';
import { registerHealthRoutes } from './routes/health.js';
import {
  registerMemoryRoutes,
  RUNNER_MEMORY_PUBLIC_PATH,
} from './routes/memories.js';
import {
  registerEphemeralDbRunnerRoutes,
  RUNNER_EPHEMERAL_DB_PUBLIC_PATH,
} from './routes/ephemeral-dbs.js';
import {
  registerArtifactRunnerRoutes,
  RUNNER_ARTIFACTS_PUBLIC_PATH,
} from './routes/artifacts.js';
import {
  DrizzleEphemeralDbStore,
  EphemeralDbReaper,
  EphemeralDbService,
  InMemoryEphemeralDbStore,
  type EphemeralDbStore,
} from './ephemeral-db/index.js';
import { registerOpenAiV1Routes } from './routes/openai-v1.js';
import { registerProjectRoutes } from './routes/projects.js';
import { registerProviderRoutes } from './routes/providers.js';
import { registerPushRoutes } from './routes/push.js';
import { registerRepoRoutes } from './routes/repos.js';
import { registerRoutingRoutes } from './routes/routing.js';
import { registerRunnerTokenRoutes } from './routes/runner-tokens.js';
import { registerSecurityRoutes } from './routes/security.js';
import { registerSessionRoutes } from './routes/sessions.js';
import { registerShipRoutes } from './routes/ship.js';
import { registerSkillRoutes } from './routes/skills.js';
import {
  DrizzleSecurityAuditStore,
  InMemorySecurityAuditStore,
  type SecurityAuditStore,
} from './security/security-audit-store.js';
import { SecurityAuditService } from './security/security-audit-service.js';
import {
  createShipRunner,
  DrizzleShipRunStore,
  InMemoryShipRunStore,
} from './ship/index.js';
import type { ShipRunner, ShipRunStore } from './ship/index.js';
import {
  companionDtoToProbeSpec,
  DrizzleCliCompanionStore,
  InMemoryCliCompanionStore,
} from './routing/companion-store.js';
import type { CliCompanionStore } from './routing/companion-store.js';
import {
  DrizzleRoutingPolicyStore,
  InMemoryRoutingPolicyStore,
} from './routing/policy-store.js';
import type { RoutingPolicyStore } from './routing/policy-store.js';
import { ProviderConcurrencyLimiter } from './routing/provider-concurrency.js';
import {
  DrizzleProviderAccountStore,
  InMemoryProviderAccountStore,
} from './routing/provider-store.js';
import type { ProviderAccountStore } from './routing/provider-store.js';
import {
  buildProviderHealthProbeTargets,
  collectProviderProbeApiKeys,
  OpenRouterBalancePoller,
  QuotaHealthTracker,
} from './routing/quota-health.js';
import { ProviderQuotaService } from './routing/provider-quota.js';
import {
  DrizzleUsageLedgerStore,
  InMemoryUsageLedgerStore,
} from './routing/usage-store.js';
import type { UsageLedgerStore } from './routing/usage-store.js';
import { RunnerReleaseResolver } from './runner/release-resolver.js';
import { RunnerHub } from './runner/runner-hub.js';
import type { RunnerDispatcher } from './runner/runner-hub.js';
import {
  DrizzleRunnerTokenStore,
  InMemoryRunnerTokenStore,
  type RunnerTokenStore,
} from './runner/runner-token-store.js';
import {
  DrizzleRunnerSettingsStore,
  InMemoryRunnerSettingsStore,
  type RunnerSettingsStore,
} from './runner/runner-settings-store.js';
import {
  createAuthVerifier,
  registerAuthHook,
  DEFAULT_PUBLIC_PATHS,
  type CreateOidcTokenVerifierOptions,
} from './security/auth.js';
import { AuthentikAdminClient } from './security/authentik-admin.js';
import {
  DrizzleMcpOAuthClientStore,
  InMemoryMcpOAuthClientStore,
  type McpOAuthClientStore,
} from './security/mcp-oauth-client-store.js';
import { registerMcpOAuthClientRoutes } from './routes/mcp-oauth-clients.js';
import { deriveSubkey } from './security/crypto.js';
import { RateLimiter } from './security/rate-limiter.js';
import {
  DrizzleApiKeyStore,
  InMemoryApiKeyStore,
  type ApiKeyStore,
} from './security/api-key-store.js';
import {
  RUNNER_STRATA_PROXY_PUBLIC_PATH,
  registerStrataRoutes,
} from './strata/strata-routes.js';
import { StrataTelemetryStore } from './strata/strata-telemetry-store.js';
import type { AuthVerifier, CreateAuthVerifierOptions } from './security/auth.js';
import {
  DrizzleMemoryStore,
  InMemoryMemoryStore,
} from './memories/memory-store.js';
import type { MemoryStore } from './memories/memory-store.js';
import { SessionEventBus } from './sessions/event-bus.js';
import { SessionOrchestrator } from './sessions/session-orchestrator.js';
import type { SessionOrchestratorOptions } from './sessions/session-orchestrator.js';
import {
  DrizzleSessionStore,
  InMemorySessionStore,
} from './sessions/session-store.js';
import type { SessionStore } from './sessions/session-store.js';
import {
  DrizzleCustomSkillStore,
  InMemoryCustomSkillStore,
} from './skills/custom-skill-store.js';
import type { CustomSkillStore } from './skills/custom-skill-store.js';
import {
  DrizzleSkillPackageStore,
  InMemorySkillPackageStore,
  type SkillPackageStore,
} from './skills/skill-package-store.js';
import {
  DrizzleCliAuthVaultStore,
  InMemoryCliAuthVaultStore,
  type CliAuthVaultStore,
} from './auth-vault/cli-auth-vault-store.js';
import { BenchmarkEventBus } from './benchmarks/benchmark-event-bus.js';
import { BenchmarkRunner } from './benchmarks/benchmark-runner.js';
import {
  DrizzleBenchmarkStore,
  InMemoryBenchmarkStore,
  type BenchmarkStore,
} from './benchmarks/benchmark-store.js';
import { createAttachmentStorage } from './storage/s3.js';
import type { AttachmentStorage } from './storage/s3.js';
import {
  DrizzleMcpServerStore,
  InMemoryMcpServerStore,
  type McpServerStore,
} from './mcp/mcp-server-store.js';
import { registerMcpServerRoutes } from './routes/mcp-servers.js';
import {
  DrizzleMcpApprovalStore,
  InMemoryMcpApprovalStore,
  type McpApprovalStore,
} from './mcp/mcp-approval-store.js';
import { McpApprovalService } from './mcp/mcp-approval-service.js';
import {
  RUNNER_MCP_APPROVALS_PUBLIC_PATH,
  registerMcpApprovalRoutes,
} from './routes/mcp-approvals.js';
import { DelegatedMcpClient } from './mcp/delegated-mcp-client.js';
import {
  DrizzleMcpKeyStore,
  InMemoryMcpKeyStore,
  type McpKeyStore,
} from './security/mcp-key-store.js';
import { registerMcpKeyRoutes } from './routes/mcp-keys.js';
import {
  MCP_ENDPOINT_PATH,
  MCP_PROTECTED_RESOURCE_METADATA_PATH,
  registerMcpEndpointRoutes,
} from './routes/mcp-endpoint.js';
import { registerSettingsRoutes } from './routes/settings.js';
import {
  buildLockedSettingsSummary,
  buildRunnerFleetDefaults,
  DrizzleSystemSettingsStore,
  InMemorySystemSettingsStore,
  SystemSettingsService,
  type SystemSettingsStore,
} from './settings/system-settings-store.js';

/**
 * Explicit HTTP keep-alive / headers timeouts for the underlying Node
 * `http.Server`. Node 22 defaults `headersTimeout` to 60s, which is *lower*
 * than Fastify v5's 72s `keepAliveTimeout` default — the server would start
 * closing connections mid keep-alive window. Setting `headersTimeout` above
 * `keepAliveTimeout` keeps idle keep-alive connections alive for the full
 * window (see the MCP 520 investigation on 2026-12-26).
 */
export const HTTP_KEEP_ALIVE_TIMEOUT_MS = 72_000;
export const HTTP_HEADERS_TIMEOUT_MS = 73_000;

export interface AppContext {
  config: AppConfig;
  db?: Database;
  pool?: Pool;
  githubPatStore: GitHubPatStore;
  repoStore: RepoStore;
  projectStore: ProjectStore;
  attachmentStorage: AttachmentStorage;
  pushSubscriptionStore: PushSubscriptionStore;
  webPushService: WebPushService;
  authVerifier: AuthVerifier;
  apiKeyStore: ApiKeyStore;
  mcpKeyStore: McpKeyStore;
  mcpOAuthClientStore: McpOAuthClientStore;
  authentikAdmin: AuthentikAdminClient;
  companionStore: CliCompanionStore;
  providerStore: ProviderAccountStore;
  policyStore: RoutingPolicyStore;
  usageStore: UsageLedgerStore;
  quotaHealth: QuotaHealthTracker;
  providerConcurrency: ProviderConcurrencyLimiter;
  openRouterPoller: OpenRouterBalancePoller;
  providerQuotaService: ProviderQuotaService;
  runnerTokenStore: RunnerTokenStore;
  runnerSettingsStore: RunnerSettingsStore;
  cliAuthVaultStore: CliAuthVaultStore;
  runnerHub: RunnerHub;
  runnerReleaseResolver: RunnerReleaseResolver;
  sessionStore: SessionStore;
  sessionEventBus: SessionEventBus;
  sessionOrchestrator: SessionOrchestrator;
  shipStore: ShipRunStore;
  shipRunner: ShipRunner;
  customSkillStore: CustomSkillStore;
  skillPackageStore: SkillPackageStore;
  mcpServerStore: McpServerStore;
  delegatedMcpClient: DelegatedMcpClient;
  memoryStore: MemoryStore;
  ephemeralDbStore: EphemeralDbStore;
  ephemeralDbService: EphemeralDbService;
  ephemeralDbReaper: EphemeralDbReaper;
  benchmarkStore: BenchmarkStore;
  benchmarkEventBus: BenchmarkEventBus;
  benchmarkRunner: BenchmarkRunner;
  securityStore: SecurityAuditStore;
  securityService: SecurityAuditService;
  systemSettingsStore: SystemSettingsStore;
  systemSettingsService: SystemSettingsService;
}

export type ServerPlugin = (app: FastifyInstance, ctx: AppContext) => Promise<void> | void;

export interface AppDependencies {
  config?: AppConfig;
  db?: Database;
  pool?: Pool;
  githubPatStore?: GitHubPatStore;
  repoStore?: RepoStore;
  projectStore?: ProjectStore;
  attachmentStorage?: AttachmentStorage;
  pushSubscriptionStore?: PushSubscriptionStore;
  webPushService?: WebPushService;
  authVerifier?: AuthVerifier;
  mcpOAuthOptions?: CreateOidcTokenVerifierOptions;
  authOptions?: CreateAuthVerifierOptions;
  apiKeyStore?: ApiKeyStore;
  mcpKeyStore?: McpKeyStore;
  mcpOAuthClientStore?: McpOAuthClientStore;
  authentikAdmin?: AuthentikAdminClient;
  companionStore?: CliCompanionStore;
  providerStore?: ProviderAccountStore;
  policyStore?: RoutingPolicyStore;
  usageStore?: UsageLedgerStore;
  quotaHealth?: QuotaHealthTracker;
  providerConcurrency?: ProviderConcurrencyLimiter;
  openRouterPoller?: OpenRouterBalancePoller;
  providerQuotaService?: ProviderQuotaService;
  runnerTokenStore?: RunnerTokenStore;
  runnerSettingsStore?: RunnerSettingsStore;
  runnerReleaseResolver?: RunnerReleaseResolver;
  runnerHub?: RunnerHub;
  runnerDispatcher?: RunnerDispatcher;
  sessionStore?: SessionStore;
  sessionEventBus?: SessionEventBus;
  sessionOrchestrator?: SessionOrchestrator;
  shipStore?: ShipRunStore;
  shipRunner?: ShipRunner;
  customSkillStore?: CustomSkillStore;
  skillPackageStore?: SkillPackageStore;
  mcpServerStore?: McpServerStore;
  mcpApprovalStore?: McpApprovalStore;
  mcpApprovalService?: McpApprovalService;
  memoryStore?: MemoryStore;
  ephemeralDbStore?: EphemeralDbStore;
  ephemeralDbService?: EphemeralDbService;
  ephemeralDbReaper?: EphemeralDbReaper;
  benchmarkStore?: BenchmarkStore;
  benchmarkEventBus?: BenchmarkEventBus;
  benchmarkRunner?: BenchmarkRunner;
  securityStore?: SecurityAuditStore;
  securityService?: SecurityAuditService;
  systemSettingsStore?: SystemSettingsStore;
  systemSettingsService?: SystemSettingsService;
  startShipPoller?: boolean;
  onShipRequested?: SessionOrchestratorOptions['onShipRequested'];
  now?: () => Date;
  sseHeartbeatMs?: number;
  /** Additional feature plugins (e.g. ship-loop). */
  plugins?: ServerPlugin[];
  logger?: FastifyServerOptions['logger'];
}

declare module 'fastify' {
  interface FastifyInstance {
    ctx: AppContext;
  }
}

const SENSITIVE_QUERY_PARAM_RE =
  /([?&](?:token|access_token|auth_token|api_key|secret|key|code|id_token|refresh_token)=)[^&]*/gi;

export function redactSensitiveUrl(url: string): string {
  return url.replace(SENSITIVE_QUERY_PARAM_RE, '$1[REDACTED]');
}

export function createDefaultServerLoggerOptions(): FastifyServerOptions['logger'] {
  return {
    redact: {
      paths: ['req.headers.authorization', 'req.headers.cookie'],
      censor: '[REDACTED]',
    },
    serializers: {
      req(request) {
        return {
          method: request.method,
          url: typeof request.url === 'string' ? redactSensitiveUrl(request.url) : request.url,
          hostname: request.hostname,
          remoteAddress: request.ip,
        };
      },
    },
  };
}

function toFastifyTrustProxy(
  cfg: AppConfig['trustProxy'],
): boolean | string | string[] | ((address: string, hop: number) => boolean) {
  if (typeof cfg === 'number') {
    const maxHops = cfg;
    return (_address: string, hop: number) => hop < maxHops;
  }
  return cfg;
}

export async function buildApp(deps: AppDependencies = {}): Promise<FastifyInstance> {
  const config = deps.config ?? loadConfig();
  const memoryTurnTokenSecret = deriveSubkey(
    config.masterEncryptionKey,
    'agentmesh-memory-turn-token-v1',
  );
  const strataProxyTokenSecret = deriveSubkey(
    config.masterEncryptionKey,
    'agentmesh-strata-proxy-token-v1',
  );
  const app = Fastify({
    trustProxy: toFastifyTrustProxy(config.trustProxy),
    keepAliveTimeout: HTTP_KEEP_ALIVE_TIMEOUT_MS,
    logger:
      deps.logger ??
      (config.nodeEnv !== 'test' ? createDefaultServerLoggerOptions() : false),
  });
  // Keep-alive connections are only safe if Node's headersTimeout outlives the
  // keep-alive window; Node's 60s default would be shorter than Fastify's 72s.
  app.server.headersTimeout = HTTP_HEADERS_TIMEOUT_MS;

  const attachmentStorage = deps.attachmentStorage ?? createAttachmentStorage(config);

  // Global runtime settings (singleton DB row + env/default fallbacks). Loaded
  // eagerly so subsystems below are constructed with persisted overrides, not
  // just boot defaults.
  const systemSettingsStore =
    deps.systemSettingsStore ??
    (deps.db
      ? new DrizzleSystemSettingsStore(deps.db)
      : new InMemorySystemSettingsStore());

  const systemSettingsService =
    deps.systemSettingsService ??
    new SystemSettingsService({
      config,
      store: systemSettingsStore,
      locked: buildLockedSettingsSummary(config),
      logger: app.log,
    });
  await systemSettingsService.refresh();
  const settingsValues = systemSettingsService.getValues();

  const githubPatStore =
    deps.githubPatStore ??
    (deps.db
      ? new DrizzleGitHubPatStore(deps.db, config.masterEncryptionKey)
      : new InMemoryGitHubPatStore(config.masterEncryptionKey));

  const repoStore =
    deps.repoStore ??
    (deps.db
      ? new DrizzleRepoStore(deps.db, config.masterEncryptionKey, githubPatStore)
      : new InMemoryRepoStore(config.masterEncryptionKey, githubPatStore));

  const projectStore =
    deps.projectStore ??
    (deps.db
      ? new DrizzleProjectStore(deps.db, config.masterEncryptionKey)
      : new InMemoryProjectStore(config.masterEncryptionKey));

  const pushSubscriptionStore =
    deps.pushSubscriptionStore ??
    (deps.db
      ? new DrizzlePushSubscriptionStore(deps.db)
      : new InMemoryPushSubscriptionStore());

  const webPushService =
    deps.webPushService ??
    new WebPushService({
      vapidPublicKey: config.vapidPublicKey,
      vapidPrivateKey: config.vapidPrivateKey,
      vapidSubject: config.vapidSubject,
      store: pushSubscriptionStore,
    });

  const apiKeyStore =
    deps.apiKeyStore ??
    (deps.db ? new DrizzleApiKeyStore(deps.db) : new InMemoryApiKeyStore());

  const mcpKeyStore =
    deps.mcpKeyStore ??
    (deps.db ? new DrizzleMcpKeyStore(deps.db) : new InMemoryMcpKeyStore());

  const webUiGuard = {
    issuer: config.oidcIssuer,
    audience: config.oidcAudience ?? config.oidcClientId,
  };
  const mcpOAuthClientStore =
    deps.mcpOAuthClientStore ??
    (deps.db
      ? new DrizzleMcpOAuthClientStore(deps.db, webUiGuard)
      : new InMemoryMcpOAuthClientStore(webUiGuard));

  const authentikAdmin =
    deps.authentikAdmin ??
    new AuthentikAdminClient({
      // baseUrl/apiToken are Helm-locked secrets; flow/OAuth tuning is
      // settings-backed so DB-persisted overrides apply from first boot.
      baseUrl: config.authentikBaseUrl,
      apiToken: config.authentikApiToken,
      authorizationFlowSlug: settingsValues.authentikAuthorizationFlowSlug,
      invalidationFlowSlug: settingsValues.authentikInvalidationFlowSlug,
      signingKeyName: settingsValues.authentikSigningKeyName ?? undefined,
      propertyMappingNames: settingsValues.authentikPropertyMappingNames,
    });

  const authVerifier =
    deps.authVerifier ??
    createAuthVerifier(
      {
        staticApiKey: config.staticApiKey,
        oidcIssuer: config.oidcIssuer,
        oidcAudience: config.oidcAudience,
        oidcClientId: config.oidcClientId,
        oidcJwksUri: config.oidcJwksUri,
        oidcAllowedGroups: config.oidcAllowedGroups,
        oidcAllowedEmails: config.oidcAllowedEmails,
      },
      {
        ...deps.authOptions,
        // External `am_...` API keys authenticate the OpenAI-compatible /v1/*
        // surface only (enforced inside the verifier).
        apiKeyStore,
        // Runner memory MCP routes bypass user auth; they are guarded by the
        // scoped HMAC turn token issued per dispatch_turn.
        publicPathPrefixes: [
          ...(deps.authOptions?.publicPathPrefixes ?? DEFAULT_PUBLIC_PATHS),
          RUNNER_MEMORY_PUBLIC_PATH,
          RUNNER_EPHEMERAL_DB_PUBLIC_PATH,
          // Runner artifact upload routes: guarded by the scoped HMAC turn
          // token issued per dispatch_turn.
          RUNNER_ARTIFACTS_PUBLIC_PATH,
          // Runner MCP approval-gate routes: guarded by the scoped HMAC turn
          // token issued per dispatch_turn.
          RUNNER_MCP_APPROVALS_PUBLIC_PATH,
          // Inbound MCP endpoint: bypasses the global hook; the /mcp route
          // plugin authenticates against `amm_...` MCP keys or dedicated MCP OAuth JWTs.
          MCP_ENDPOINT_PATH,
          // RFC 9728 Protected Resource Metadata discovery for OAuth MCP clients.
          MCP_PROTECTED_RESOURCE_METADATA_PATH,
          // Strata inference proxy: guarded by scoped HMAC proxy tokens.
          RUNNER_STRATA_PROXY_PUBLIC_PATH,
          // Runner startup telemetry: guarded directly by RUNNER_SHARED_SECRET / RUNNER_TOKENS.
          '/api/runners/startup-status',
        ],
      },
    );

  const companionStore =
    deps.companionStore ??
    (deps.db
      ? new DrizzleCliCompanionStore(deps.db)
      : new InMemoryCliCompanionStore());

  const providerStore =
    deps.providerStore ??
    (deps.db
      ? new DrizzleProviderAccountStore(deps.db, config.masterEncryptionKey)
      : new InMemoryProviderAccountStore(config.masterEncryptionKey));

  const policyStore =
    deps.policyStore ??
    (deps.db
      ? new DrizzleRoutingPolicyStore(deps.db)
      : new InMemoryRoutingPolicyStore());

  const usageStore =
    deps.usageStore ??
    (deps.db
      ? new DrizzleUsageLedgerStore(deps.db)
      : new InMemoryUsageLedgerStore());

  const quotaHealth = deps.quotaHealth ?? new QuotaHealthTracker(providerStore);
  const openRouterPoller = deps.openRouterPoller ?? new OpenRouterBalancePoller();
  const providerQuotaService = deps.providerQuotaService ?? new ProviderQuotaService();
  const sessionEventBus = deps.sessionEventBus ?? new SessionEventBus();

  const runnerTokenStore =
    deps.runnerTokenStore ??
    (deps.db
      ? new DrizzleRunnerTokenStore(deps.db)
      : new InMemoryRunnerTokenStore());

  const runnerSettingsStore =
    deps.runnerSettingsStore ??
    (deps.db
      ? new DrizzleRunnerSettingsStore(deps.db)
      : new InMemoryRunnerSettingsStore());

  const cliAuthVaultStore =
    (deps as { cliAuthVaultStore?: CliAuthVaultStore }).cliAuthVaultStore ??
    (deps.db
      ? new DrizzleCliAuthVaultStore(deps.db, config.masterEncryptionKey)
      : new InMemoryCliAuthVaultStore(config.masterEncryptionKey));

  const runnerReleaseResolver =
    deps.runnerReleaseResolver ??
    new RunnerReleaseResolver({
      // Settings-backed so a DB override applies from first boot (and onChange
      // pushes later updates via `updateRepo`).
      repo: settingsValues.runnerUpdateGithubRepo,
      token: config.runnerUpdateGithubToken,
      getFallbackToken: () => githubPatStore.getDecryptedDefaultToken(),
      cacheTtlMs: config.runnerUpdateCacheTtlMs,
    });

  const strataTelemetryStore = new StrataTelemetryStore();

  const runnerHub =
    deps.runnerHub ??
    new RunnerHub({
      runnerSharedSecret: config.runnerSharedSecret,
      runnerTokens: config.runnerTokens,
      requireRunnerAuth: config.nodeEnv === 'production' && !config.allowInsecureDevAuth,
      allowQuerySecret: config.nodeEnv !== 'production',
      runnerTokenStore,
      runnerSettingsStore,
      cliAuthVaultStore,
      minFreeDiskMb: settingsValues.runnerMinFreeDiskMb,
      turnInactivityTimeoutMs: settingsValues.turnInactivityTimeoutMs,
      turnMaxWallClockMs: settingsValues.turnMaxWallClockMs,
      fleetDefaults: buildRunnerFleetDefaults(
        settingsValues,
        systemSettingsService.getSnapshot().sources,
      ),
      eventBus: sessionEventBus,
      quotaHealth,
      releaseResolver: runnerReleaseResolver,
      webPushService,
      onCompanionAuthUpdated: async (companionId) => {
        const allProviders = await providerStore.list();
        const linkedIds = allProviders
          .filter((p) => p.companionId === companionId)
          .map((p) => p.id);
        if (linkedIds.length > 0) {
          await quotaHealth.clearAuthFailureCooldowns(linkedIds);
        }
      },
      onStrataTelemetrySample: (runnerId, instanceId, sample) => {
        strataTelemetryStore.recordSample(runnerId, instanceId, sample);
      },
      onStrataRequestRecord: (runnerId, instanceId, record) => {
        strataTelemetryStore.recordRequest(runnerId, instanceId, record);
      },
      onStrataJobProgress: (runnerId, instanceId, job) => {
        strataTelemetryStore.recordJobProgress(runnerId, instanceId, job);
      },
      logger: app.log,
    });

  runnerHub.setOnRunnerConnected(async (runnerId) => {
    const [allCompanions, allProviders] = await Promise.all([
      companionStore.list(),
      providerStore.list(),
    ]);
    const specs = allCompanions.filter((c) => c.enabled).map(companionDtoToProbeSpec);
    if (specs.length > 0) {
      runnerHub.syncCompanions(specs, runnerId);
    }
    const apiKeys = await collectProviderProbeApiKeys(allProviders, providerStore);
    runnerHub.syncProviderProbes(
      buildProviderHealthProbeTargets(allProviders, allCompanions, apiKeys),
      runnerId,
    );
    const allSkills = await customSkillStore.list();
    const assetPackages = allSkills
      .filter((s) => s.companionFiles && s.companionFiles.length > 0)
      .map((s) => ({
        slug: buildSkillAssetDirKey(s),
        files: s.companionFiles!,
      }));
    if (assetPackages.length > 0) {
      runnerHub.syncSkillAssets({ packages: assetPackages, runnerId });
    }
  });

  runnerHub.setOnStrataStateChange(async (runnerId, _prev, next) => {
    if (next.state === 'starting' || next.state === 'stopping') {
      return;
    }
    const [allCompanions, allProviders] = await Promise.all([
      companionStore.list(),
      providerStore.list(),
    ]);
    const runner = runnerHub.listRunners().find((r) => r.runnerId === runnerId);
    if (runner && next.state === 'running' && next.bindOk) {
      for (const provider of allProviders) {
        if (
          provider.enabled &&
          provider.baseUrl &&
          matchProviderToStrataRunner(provider.baseUrl, [runner])
        ) {
          await quotaHealth.resetHealth(provider.id);
        }
      }
    }
    const apiKeys = await collectProviderProbeApiKeys(allProviders, providerStore);
    runnerHub.syncProviderProbes(
      buildProviderHealthProbeTargets(allProviders, allCompanions, apiKeys),
      undefined,
      { forceProbe: true },
    );
  });

  const sessionStore =
    deps.sessionStore ??
    (deps.db
      ? new DrizzleSessionStore(deps.db)
      : new InMemorySessionStore());

  runnerHub.setOnActiveSessionsHeartbeat((sessionIds) =>
    sessionStore.touchLastActivity(sessionIds),
  );

  const shipStore =
    deps.shipStore ??
    (deps.db
      ? new DrizzleShipRunStore(deps.db)
      : new InMemoryShipRunStore());

  const customSkillStore =
    deps.customSkillStore ??
    (deps.db
      ? new DrizzleCustomSkillStore(deps.db)
      : new InMemoryCustomSkillStore());

  const skillPackageStore =
    deps.skillPackageStore ??
    (deps.db
      ? new DrizzleSkillPackageStore(deps.db)
      : new InMemorySkillPackageStore());

  const memoryStore =
    deps.memoryStore ??
    (deps.db ? new DrizzleMemoryStore(deps.db) : new InMemoryMemoryStore());

  const ephemeralDbStore =
    deps.ephemeralDbStore ??
    (deps.db ? new DrizzleEphemeralDbStore(deps.db) : new InMemoryEphemeralDbStore());
  const ephemeralDbService =
    deps.ephemeralDbService ??
    new EphemeralDbService({
      config: {
        adminUrl: config.ephemeralPgAdminUrl,
        sslCaFile: config.ephemeralPgSslCaFile,
        controlPlaneDatabaseUrl: config.databaseUrl,
        allowedHosts: config.ephemeralPgAllowedHosts,
        inClusterHost: config.ephemeralPgInClusterHost,
        inClusterPort: config.ephemeralPgInClusterPort,
        inClusterSslmode: config.ephemeralPgInClusterSslmode,
        lanHost: config.ephemeralPgLanHost,
        lanServiceName: config.ephemeralPgLanServiceName,
        lanServiceNamespace: config.ephemeralPgLanServiceNamespace,
        lanPort: config.ephemeralPgLanPort,
        lanSslmode: config.ephemeralPgLanSslmode,
        defaultTtlMinutes: config.ephemeralDbDefaultTtlMinutes,
        maxTtlMinutes: config.ephemeralDbMaxTtlMinutes,
        sessionIdleTtlMinutes: config.ephemeralDbSessionIdleTtlMinutes,
        maxGlobalLeases: config.ephemeralDbMaxGlobalLeases,
        maxSessionLeases: config.ephemeralDbMaxSessionLeases,
        maxProjectLeases: config.ephemeralDbMaxProjectLeases,
        orphanGraceMs: config.ephemeralDbOrphanGraceMs,
        maxDropAttempts: config.ephemeralDbMaxDropAttempts,
      },
      store: ephemeralDbStore,
      runnerLookup: {
        listRunners: () =>
          runnerHub.listRunners().map((r) => ({ runnerId: r.runnerId, role: r.role })),
      },
      logger: app.log,
      now: deps.now,
    });

  const mcpServerStore =
    deps.mcpServerStore ??
    (deps.db
      ? new DrizzleMcpServerStore(deps.db, config.masterEncryptionKey)
      : new InMemoryMcpServerStore(config.masterEncryptionKey));

  const mcpApprovalStore: McpApprovalStore =
    deps.mcpApprovalStore ??
    (deps.db
      ? new DrizzleMcpApprovalStore(deps.db)
      : new InMemoryMcpApprovalStore());

  const mcpApprovalService =
    deps.mcpApprovalService ??
    new McpApprovalService({
      store: mcpApprovalStore,
      eventBus: sessionEventBus,
      webPushService,
      sessionStore,
      getApprovalTimeoutMs: () =>
        systemSettingsService.getValues().mcpApprovalTimeoutMs,
      applyAlwaysApproval: async (serverId, toolName) => {
        // "Always approve" persists the tool with the standing `always`
        // policy so subsequent calls auto-run under BOTH gate modes. Unlike
        // `read`, `always` never bypasses Plan Mode's read-only guarantee
        // (the runner proxy only auto-runs `read` there).
        const server = await mcpServerStore.getById(serverId);
        if (!server) return;
        const nextPolicies = server.toolPolicies.filter((entry) => entry.name !== toolName);
        nextPolicies.push({ name: toolName, policy: 'always' });
        await mcpServerStore.update(serverId, { toolPolicies: nextPolicies });
      },
    });

  let shipRunnerRef: ShipRunner | undefined = deps.shipRunner;
  let securityServiceRef: SecurityAuditService | undefined = deps.securityService;
  const resolvedRunnerDispatcher = deps.runnerDispatcher ?? runnerHub;

  const providerConcurrency =
    deps.providerConcurrency ?? new ProviderConcurrencyLimiter();

  const sessionOrchestrator =
    deps.sessionOrchestrator ??
    new SessionOrchestrator({
      sessionStore,
      repoStore,
      projectStore,
      shipStore,
      attachmentStorage,
      companionStore,
      providerStore,
      policyStore,
      usageStore,
      quotaHealth,
      providerConcurrency,
      runnerDispatcher: resolvedRunnerDispatcher,
      eventBus: sessionEventBus,
      webPushService,
      customSkillStore,
      mcpServerStore,
      onTurnCancelled: async (sessionId) => {
        // Cancel pending MCP tool-call approvals: the runner proxy waiting
        // on them is torn down with the turn.
        await mcpApprovalService.cancelPendingForSession(sessionId);
      },
      memoryStore,
      ephemeralDbService,
      memoryTurnTokenSecret,
      strataProxyTokenSecret,
      memoryPromptBudgetChars: () =>
        systemSettingsService.getValues().memoryPromptBudgetChars,
      memoryPromptMaxItems: () => systemSettingsService.getValues().memoryPromptMaxItems,
      getMaxAttachmentBytes: () =>
        systemSettingsService.getValues().maxAttachmentBytes,
      getHandoffMaxBytes: () => systemSettingsService.getValues().handoffMaxBytes,
      onShipRequested:
        deps.onShipRequested ??
        (async (session, args) => {
          if (!shipRunnerRef) {
            return false;
          }
          await shipRunnerRef.handleSlashShip(session, args);
          return true;
        }),
      now: deps.now,
      logger: app.log,
    });

  const shipRunner =
    deps.shipRunner ??
    createShipRunner({
      shipStore,
      sessionStore,
      repoStore,
      projectStore,
      runnerDispatcher: resolvedRunnerDispatcher,
      sessionOrchestrator,
      eventBus: sessionEventBus,
      webPushService,
      pollIntervalMs: settingsValues.shipPollIntervalMs,
      maxCiFixAttempts: settingsValues.shipMaxCiFixAttempts,
      maxReviewFixAttempts: settingsValues.shipMaxReviewFixAttempts,
      maxBranchUpdateAttempts: settingsValues.shipMaxBranchUpdateAttempts,
      maxMergeDeferralMs: settingsValues.shipMaxMergeDeferralMs,
      onPrMerged: (session) => {
        void securityServiceRef?.triggerRescanForMergedSession(session.id).catch((err) => {
          app.log.warn(
            `[security-audit] Post-merge rescan failed for session ${session.id}: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
      },
      onSessionCompleted: (session) => {
        void ephemeralDbService.dropSessionLeases(session.id).catch((err) => {
          app.log.warn(
            `[ephemeral-db] Cleanup failed for completed session ${session.id}: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
      },
      now: deps.now,
    });
  shipRunnerRef = shipRunner;

  const benchmarkStore =
    deps.benchmarkStore ??
    (deps.db ? new DrizzleBenchmarkStore(deps.db) : new InMemoryBenchmarkStore());
  const benchmarkEventBus = deps.benchmarkEventBus ?? new BenchmarkEventBus();
  const benchmarkRunner =
    deps.benchmarkRunner ??
    new BenchmarkRunner({
      benchmarkStore,
      benchmarkEventBus,
      providerStore,
      companionStore,
      runnerHub: resolvedRunnerDispatcher,
      sessionOrchestrator,
      sessionStore,
      usageStore,
      attachmentStorage,
      strataTelemetryStore,
      concurrencyLimiter: providerConcurrency,
      logger: app.log,
    });

  const securityStore =
    deps.securityStore ??
    (deps.db
      ? new DrizzleSecurityAuditStore(deps.db)
      : new InMemorySecurityAuditStore());

  const securityService =
    deps.securityService ??
    new SecurityAuditService({
      securityStore,
      projectStore,
      repoStore,
      runnerHub,
      orchestrator: sessionOrchestrator,
      logger: app.log,
    });
  securityServiceRef = securityService;

  // Delegated MCP proxy client. Created before `ctx` so tests and admin routes
  // can share (and invalidate) the same per-replica instance.
  const delegatedMcpClient = new DelegatedMcpClient({
    mcpServerStore,
    // Settings-backed: DB-persisted timeouts/size caps apply from first boot.
    discoveryTimeoutMs: settingsValues.mcpDelegatedDiscoveryTimeoutMs,
    callTimeoutMs: settingsValues.mcpDelegatedCallTimeoutMs,
    maxResponseBytes: settingsValues.mcpDelegatedMaxResponseBytes,
    cacheTtlMs: settingsValues.mcpDelegatedCacheTtlMs,
  });

  const ephemeralDbReaper =
    deps.ephemeralDbReaper ??
    new EphemeralDbReaper({
      service: ephemeralDbService,
      intervalMs: config.ephemeralDbReaperIntervalMs,
      orphanGraceMs: config.ephemeralDbOrphanGraceMs,
      maxDropAttempts: config.ephemeralDbMaxDropAttempts,
      isSessionTurnActive: (sessionId) => sessionOrchestrator.isSessionTurnActive(sessionId),
      now: deps.now,
      logger: app.log,
    });

  const ctx: AppContext = {
    config,
    db: deps.db,
    pool: deps.pool,
    githubPatStore,
    repoStore,
    projectStore,
    attachmentStorage,
    pushSubscriptionStore,
    webPushService,
    authVerifier,
    apiKeyStore,
    mcpKeyStore,
    mcpOAuthClientStore,
    authentikAdmin,
    companionStore,
    providerStore,
    policyStore,
    usageStore,
    quotaHealth,
    providerConcurrency,
    openRouterPoller,
    providerQuotaService,
    runnerTokenStore,
    runnerSettingsStore,
    cliAuthVaultStore,
    runnerHub,
    runnerReleaseResolver,
    sessionStore,
    sessionEventBus,
    sessionOrchestrator,
    shipStore,
    shipRunner,
    customSkillStore,
    skillPackageStore,
    mcpServerStore,
    delegatedMcpClient,
    memoryStore,
    ephemeralDbStore,
    ephemeralDbService,
    ephemeralDbReaper,
    benchmarkStore,
    benchmarkEventBus,
    benchmarkRunner,
    securityStore,
    securityService,
    systemSettingsStore,
    systemSettingsService,
  };

  app.decorate('ctx', ctx);

  // Live reload: propagate effective setting changes to every subsystem that
  // caches runtime values. MCP gateway limits are pulled per-request via
  // `getDynamicSecurity` (see registerMcpEndpointRoutes below), so they need
  // no push here.
  systemSettingsService.onChange((next, _prev, changed) => {
    const changedSet = new Set<SystemSettingKey>(changed);
    const anyChanged = (...keys: SystemSettingKey[]): boolean =>
      keys.some((key) => changedSet.has(key));

    if (
      anyChanged(
        'mcpDelegatedDiscoveryTimeoutMs',
        'mcpDelegatedCallTimeoutMs',
        'mcpDelegatedMaxResponseBytes',
        'mcpDelegatedCacheTtlMs',
      )
    ) {
      delegatedMcpClient.updateRuntimeConfig({
        discoveryTimeoutMs: next.mcpDelegatedDiscoveryTimeoutMs,
        callTimeoutMs: next.mcpDelegatedCallTimeoutMs,
        maxResponseBytes: next.mcpDelegatedMaxResponseBytes,
        cacheTtlMs: next.mcpDelegatedCacheTtlMs,
      });
    }
    if (
      anyChanged(
        'authentikAuthorizationFlowSlug',
        'authentikInvalidationFlowSlug',
        'authentikSigningKeyName',
        'authentikPropertyMappingNames',
      )
    ) {
      authentikAdmin.updateFlowDefaults({
        authorizationFlowSlug: next.authentikAuthorizationFlowSlug,
        invalidationFlowSlug: next.authentikInvalidationFlowSlug,
        signingKeyName: next.authentikSigningKeyName,
        propertyMappingNames: next.authentikPropertyMappingNames,
      });
    }
    if (
      anyChanged(
        'shipPollIntervalMs',
        'shipMaxCiFixAttempts',
        'shipMaxReviewFixAttempts',
        'shipMaxBranchUpdateAttempts',
        'shipMaxMergeDeferralMs',
      )
    ) {
      shipRunner.updateRuntimeConfig({
        pollIntervalMs: next.shipPollIntervalMs,
        maxCiFixAttempts: next.shipMaxCiFixAttempts,
        maxReviewFixAttempts: next.shipMaxReviewFixAttempts,
        maxBranchUpdateAttempts: next.shipMaxBranchUpdateAttempts,
        maxMergeDeferralMs: next.shipMaxMergeDeferralMs,
      });
    }
    if (changedSet.has('securityAuditIntervalMs')) {
      securityService.restartScheduler(next.securityAuditIntervalMs);
    }
    if (anyChanged('runnerMinFreeDiskMb', 'turnInactivityTimeoutMs', 'turnMaxWallClockMs')) {
      runnerHub.updateRuntimeDefaults({
        minFreeDiskMb: next.runnerMinFreeDiskMb,
        turnInactivityTimeoutMs: next.turnInactivityTimeoutMs,
        turnMaxWallClockMs: next.turnMaxWallClockMs,
      });
    }
    if (
      anyChanged(
        'runnerWorktreeTtlHours',
        'runnerWorktreeGcIntervalMs',
        'runnerHeartbeatIntervalMs',
        'runnerGitAuthorName',
        'runnerGitAuthorEmail',
        'runnerAutoManageHarnesses',
        'runnerHarnessUpdateIntervalHours',
        'runnerPlaywrightIdleTimeoutMs',
      )
    ) {
      runnerHub.updateFleetDefaults(
        buildRunnerFleetDefaults(next, systemSettingsService.getSnapshot().sources),
      );
    }
    if (changedSet.has('apiAuthFailRateLimitMax')) {
      apiAuthFailLimiter.setMax(next.apiAuthFailRateLimitMax);
    }
    if (changedSet.has('runnerUpdateGithubRepo')) {
      runnerReleaseResolver.updateRepo(next.runnerUpdateGithubRepo);
    }
  });

  if (deps.startShipPoller ?? config.nodeEnv !== 'test') {
    await sessionOrchestrator.reconcileOrphanedSessions();
    shipRunner.start();
    ephemeralDbReaper.start();
    securityService.startScheduler(settingsValues.securityAuditIntervalMs);
  }

  app.addHook('onClose', async () => {
    systemSettingsService.stop();
    shipRunner.stop();
    ephemeralDbReaper.stop();
    await ephemeralDbService.close().catch(() => undefined);
    securityService.stopScheduler();
    runnerHub.closeAll();
    sessionEventBus.clear();
    benchmarkEventBus.clear();
  });

  // Core Fastify plugins
  const corsOrigin =
    config.corsOrigins && config.corsOrigins.length > 0
      ? config.corsOrigins
      : config.nodeEnv === 'production'
        ? false
        : true;
  await app.register(cors, {
    origin: corsOrigin,
    credentials: corsOrigin !== false,
  });

  await app.register(multipart, {
    limits: {
      // Boot ceiling stays comfortably above the configured setting so raising
      // `maxAttachmentBytes` in the Settings UI takes effect without a restart;
      // per-route `request.file()` limits still enforce the live setting.
      fileSize: Math.max(config.maxAttachmentBytes, 100 * 1024 * 1024),
      files: 5,
    },
  });

  await app.register(websocket);

  // Consistent Zod validation error formatting
  app.setErrorHandler((err, _request, reply) => {
    if (err instanceof ZodError) {
      return reply.code(400).send({
        error: 'validation_error',
        message: 'Request validation failed',
        issues: err.issues,
      });
    }

    const statusCode =
      typeof (err as { statusCode?: unknown }).statusCode === 'number'
        ? (err as { statusCode: number }).statusCode
        : 500;

    if (statusCode >= 500) {
      app.log.error(err);
    }

    const errMessage = err instanceof Error ? err.message : 'Request failed';

    return reply.code(statusCode).send({
      error: statusCode >= 500 ? 'internal_server_error' : 'request_error',
      message: statusCode >= 500 ? 'Internal server error' : errMessage,
    });
  });

  // Global authentication hook (public paths bypass automatically)
  const apiAuthFailLimiter = new RateLimiter({
    windowMs: 60_000,
    // Settings-backed Web/REST auth-fail lockout limit. `/mcp` keeps its own
    // `mcpAuthFailRateLimitMax` budget inside the MCP endpoint's dynamic
    // security config, so the two limits stay independent.
    max: settingsValues.apiAuthFailRateLimitMax,
  });
  registerAuthHook(app, authVerifier, { authFailLimiter: apiAuthFailLimiter });

  // Core routes
  registerHealthRoutes(app, {
    pool: deps.pool,
    attachmentStorage,
  });
  registerAuthRoutes(app, authVerifier);
  registerGitHubPatRoutes(app, githubPatStore);
  registerRepoRoutes(app, repoStore);
  registerProjectRoutes(app, {
    projectStore,
    repoStore,
    sessionStore,
    usageStore,
    shipStore,
    attachmentStorage,
    maxAttachmentBytes: () =>
      systemSettingsService.getValues().maxAttachmentBytes,
  });
  registerSecurityRoutes(app, {
    securityStore,
    securityService,
  });
  const dashboardService = new DashboardService({
    sessionStore,
    projectStore,
    providerStore,
    usageStore,
    shipStore,
    securityStore,
    listRunners: () => runnerHub.listRunners(),
  });
  registerDashboardRoutes(app, { dashboardService });
  registerAttachmentRoutes(app, attachmentStorage, {
    maxAttachmentBytes: () =>
      systemSettingsService.getValues().maxAttachmentBytes,
  });
  registerPushRoutes(app, webPushService);
  registerBenchmarkRoutes(app, {
    benchmarkStore: ctx.benchmarkStore,
    benchmarkEventBus: ctx.benchmarkEventBus,
    benchmarkRunner: ctx.benchmarkRunner,
  });

  // Runner WebSocket hub + Model Router + Session Orchestrator routes
  runnerHub.registerRoutes(app);
  registerStrataRoutes(app, {
    runnerHub,
    telemetryStore: strataTelemetryStore,
    proxyTokenSecret: strataProxyTokenSecret,
    providerStore,
    quotaHealth,
  });
  registerRunnerTokenRoutes(app, {
    runnerTokenStore,
    runnerHub,
    providerStore,
    quotaHealth,
  });
  registerApiKeyRoutes(app, {
    apiKeyStore,
  });
  registerMcpKeyRoutes(app, {
    mcpKeyStore,
  });
  registerMcpOAuthClientRoutes(app, {
    mcpOAuthClientStore,
    authentikAdmin,
  });
  // Inbound stateless Streamable HTTP MCP endpoint. Public path for the global
  // auth hook; authenticates against `amm_...` keys and DB-backed Authentik
  // OAuth 2.1 MCP clients with separate issuer/audience from the Web UI.
  registerMcpEndpointRoutes(app, {
    mcpKeyStore,
    memoryStore,
    customSkillStore,
    projectStore,
    repoStore,
    sessionStore,
    sessionOrchestrator,
    mcpServerStore,
    delegatedMcpClient,
    providerStore,
    shipStore,
    securityStore,
    dashboardService,
    ephemeralDbService,
    runnerDispatcher: resolvedRunnerDispatcher,
    publicAppUrl: config.publicAppUrl,
    security: {
      allowedOrigins: config.mcpAllowedOrigins,
      allowStdioRegistration: config.mcpAllowStdioRegistration,
      allowPrivateServerUrls: config.mcpAllowPrivateServerUrls,
      allowSessionWrites: config.mcpAllowSessionWrites,
      readOnly: config.mcpReadOnly,
      maxBatchSize: config.mcpMaxBatchSize,
      rateLimitMax: config.mcpRateLimitMax,
      ipRateLimitMax: config.mcpIpRateLimitMax,
      authFailRateLimitMax: config.mcpAuthFailRateLimitMax,
    },
    getDynamicSecurity: () => {
      const values = systemSettingsService.getValues();
      return {
        maxBatchSize: values.mcpMaxBatchSize,
        rateLimitMax: values.mcpRateLimitMax,
        ipRateLimitMax: values.mcpIpRateLimitMax,
        authFailRateLimitMax: values.mcpAuthFailRateLimitMax,
      };
    },
    oauth: {
      clientStore: mcpOAuthClientStore,
      authentikBaseUrl: config.authentikBaseUrl,
      publicResourceUrl: config.mcpPublicResourceUrl,
      webUiGuard,
      allowedEmails: config.oidcAllowedEmails,
      allowedGroups: config.oidcAllowedGroups,
      verifierOptions: deps.mcpOAuthOptions,
    },
  });
  // OpenAI-compatible external API for on-prem Strata providers. Authenticated
  // by the global auth hook (external `am_...` keys, STATIC_API_KEY, or OIDC).
  registerOpenAiV1Routes(app, {
    providerStore,
    runnerHub,
    providerConcurrency,
    usageStore,
    quotaHealth,
    now: deps.now,
  });
  registerAuthVaultRoutes(app, {
    cliAuthVaultStore,
    runnerHub,
  });
  registerCompanionRoutes(app, {
    companionStore,
    providerStore,
    quotaHealth,
    runnerHub,
  });
  registerProviderRoutes(app, {
    providerStore,
    companionStore,
    policyStore,
    usageStore,
    quotaHealth,
    providerConcurrency,
    openRouterPoller,
    providerQuotaService,
    runnerHub,
    now: deps.now,
  });
  registerRoutingRoutes(app, {
    policyStore,
    providerStore,
    usageStore,
    now: deps.now,
  });
  registerSessionRoutes(app, {
    sessionStore,
    projectStore,
    repoStore,
    orchestrator: sessionOrchestrator,
    eventBus: sessionEventBus,
    sseHeartbeatMs: deps.sseHeartbeatMs,
    securityStore,
    ephemeralDbService,
    runnerHub,
  });
  registerShipRoutes(app, {
    shipRunner,
    shipStore,
  });
  registerSkillRoutes(app, {
    runnerDispatcher: resolvedRunnerDispatcher,
    runnerHub,
    customSkillStore,
    skillPackageStore,
    projectStore,
  });
  registerMemoryRoutes(app, {
    memoryStore,
    memoryTokenSecret: memoryTurnTokenSecret,
    projectStore,
    now: deps.now,
  });
  registerEphemeralDbRunnerRoutes(app, {
    ephemeralDbService,
    turnTokenSecret: memoryTurnTokenSecret,
    getSessionLastRunnerId: async (sessionId) => {
      const s = await sessionStore.getById(sessionId);
      return s?.lastRunnerId ?? null;
    },
    now: deps.now,
  });
  registerArtifactRunnerRoutes(app, {
    sessionStore,
    projectStore,
    eventBus: sessionEventBus,
    turnTokenSecret: memoryTurnTokenSecret,
    now: deps.now,
  });
  registerMcpServerRoutes(app, {
    mcpServerStore,
    runnerHub,
    delegatedMcpClient,
    mcpTestTimeoutMs: () => systemSettingsService.getValues().mcpTestTimeoutMs,
  });
  registerMcpApprovalRoutes(app, {
    approvalService: mcpApprovalService,
    memoryTokenSecret: memoryTurnTokenSecret,
    now: deps.now,
  });

  // Global runtime settings (operational knobs; security policy stays Helm-locked).
  registerSettingsRoutes(app, {
    settingsService: systemSettingsService,
  });

  // Register downstream feature plugins cleanly
  if (deps.plugins) {
    for (const plugin of deps.plugins) {
      await plugin(app, ctx);
    }
  }

  // Start the multi-replica settings poll last so every subsystem referenced
  // by the onChange wiring (including the API auth-fail limiter) is live.
  systemSettingsService.start();

  // Auto-purge any pre-existing invalid/corrupt Auth Vault bundles (e.g. legacy
  // corrupt `aip/session.json` rows) so upgrade heals the fleet automatically.
  await runnerHub
    .purgeInvalidAuthVaultBundles()
    .catch((err) => app.log.warn({ err }, 'auth_vault_startup_purge_failed'));

  return app;
}
