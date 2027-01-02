import { createHash } from 'node:crypto';
import { z } from 'zod';
import { parseEncryptionKey } from './security/crypto.js';
import type { RunnerTokenConfig } from './security/auth.js';

const optionalTrimmedString = z.preprocess(
  (value) => {
    if (typeof value !== 'string') return value;
    const trimmed = value.trim();
    return trimmed.length === 0 ? undefined : trimmed;
  },
  z.string().min(1).optional(),
);

const optionalUrlString = z.preprocess(
  (value) => {
    if (typeof value !== 'string') return value;
    const trimmed = value.trim();
    return trimmed.length === 0 ? undefined : trimmed;
  },
  z.string().url().optional(),
);

function booleanEnv(defaultValue: boolean) {
  return z.preprocess((value) => {
    if (value === undefined || value === null) return defaultValue;
    if (typeof value === 'boolean') return value;
    if (typeof value === 'string') {
      const normalized = value.trim().toLowerCase();
      if (normalized === '') return defaultValue;
      if (['true', '1', 'yes', 'on'].includes(normalized)) return true;
      if (['false', '0', 'no', 'off'].includes(normalized)) return false;
    }
    return value;
  }, z.boolean());
}

export type TrustProxyConfig = boolean | number | string[];

export function parseTrustProxyEnv(raw: string | undefined): TrustProxyConfig {
  if (!raw) return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  if (lower === 'false' || lower === '0' || lower === 'no' || lower === 'off') {
    return false;
  }
  if (lower === 'true' || lower === 'yes' || lower === 'on') {
    return true;
  }
  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed);
  }
  const parts = trimmed
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  return parts.length > 0 ? parts : false;
}

export function parseCsvListEnv(
  raw: string | undefined,
  options: { lowercase?: boolean } = {},
): string[] {
  if (!raw) return [];
  const items = raw
    .split(',')
    .map((p) => (options.lowercase ? p.trim().toLowerCase() : p.trim()))
    .filter(Boolean);
  return Array.from(new Set(items));
}

export const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  HOST: z.string().min(1).default('0.0.0.0'),
  PORT: z.coerce.number().int().min(1).max(65535).default(5000),
  TRUST_PROXY: optionalTrimmedString,

  DATABASE_URL: optionalTrimmedString,
  MASTER_ENCRYPTION_KEY: optionalTrimmedString,

  ALLOW_INSECURE_DEV_AUTH: booleanEnv(false),
  STATIC_API_KEY: optionalTrimmedString,
  RUNNER_SHARED_SECRET: optionalTrimmedString,
  RUNNER_TOKENS: optionalTrimmedString,
  RUNNER_MIN_FREE_DISK_MB: z.coerce.number().int().nonnegative().default(2048),
  RUNNER_UPDATE_GITHUB_REPO: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    z.string().trim().min(1).default('ckchessmaster/agent-mesh'),
  ),
  RUNNER_UPDATE_GITHUB_TOKEN: optionalTrimmedString,
  RUNNER_UPDATE_CACHE_TTL_MS: z.coerce.number().int().nonnegative().default(300_000),

  OIDC_ISSUER: optionalUrlString,
  OIDC_AUDIENCE: optionalTrimmedString,
  OIDC_CLIENT_ID: optionalTrimmedString,
  OIDC_JWKS_URI: optionalUrlString,
  OIDC_ALLOWED_GROUPS: optionalTrimmedString,
  OIDC_ALLOWED_EMAILS: optionalTrimmedString,

  MCP_ALLOWED_ORIGINS: optionalTrimmedString,
  MCP_ALLOW_STDIO_REGISTRATION: booleanEnv(false),
  MCP_ALLOW_PRIVATE_SERVER_URLS: booleanEnv(false),
  MCP_ALLOW_SESSION_WRITES: booleanEnv(true),
  MCP_READ_ONLY: booleanEnv(false),
  MCP_MAX_BATCH_SIZE: z.coerce.number().int().min(1).max(100).default(20),
  MCP_RATE_LIMIT_MAX: z.coerce.number().int().min(1).default(60),
  MCP_IP_RATE_LIMIT_MAX: z.coerce.number().int().min(1).default(120),
  MCP_AUTH_FAIL_RATE_LIMIT_MAX: z.coerce.number().int().min(1).default(15),
  API_AUTH_FAIL_RATE_LIMIT_MAX: z.coerce.number().int().min(1).default(60),
  MCP_PUBLIC_RESOURCE_URL: optionalUrlString,
  MCP_DELEGATED_DISCOVERY_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
  MCP_DELEGATED_CALL_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
  MCP_DELEGATED_MAX_RESPONSE_BYTES: z.coerce.number().int().positive().default(2 * 1024 * 1024),
  MCP_DELEGATED_CACHE_TTL_MS: z.coerce.number().int().nonnegative().default(300_000),
  PUBLIC_APP_URL: optionalUrlString,

  AUTHENTIK_BASE_URL: optionalUrlString,
  AUTHENTIK_API_TOKEN: optionalTrimmedString,
  AUTHENTIK_AUTHORIZATION_FLOW_SLUG: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    z.string().trim().min(1).default('default-provider-authorization-implicit-consent'),
  ),
  AUTHENTIK_INVALIDATION_FLOW_SLUG: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    z.string().trim().min(1).default('default-provider-invalidation-flow'),
  ),
  AUTHENTIK_SIGNING_KEY_NAME: optionalTrimmedString,
  AUTHENTIK_PROPERTY_MAPPING_NAMES: optionalTrimmedString,

  S3_ENDPOINT: optionalUrlString,
  S3_BUCKET: z.string().min(1).default('agentmesh-attachments'),
  S3_ACCESS_KEY: optionalTrimmedString,
  S3_SECRET_KEY: optionalTrimmedString,
  S3_REGION: z.string().min(1).default('us-east-1'),

  VAPID_PUBLIC_KEY: optionalTrimmedString,
  VAPID_PRIVATE_KEY: optionalTrimmedString,
  VAPID_SUBJECT: optionalTrimmedString,

  DEFAULT_TIMEZONE: z.string().min(1).default('America/New_York'),
  CORS_ORIGIN: optionalTrimmedString,
  MAX_ATTACHMENT_BYTES: z.coerce
    .number()
    .int()
    .positive()
    .default(25 * 1024 * 1024),
  TURN_INACTIVITY_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(20 * 60 * 1000),
  TURN_MAX_WALL_CLOCK_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(2 * 60 * 60 * 1000),

  EPHEMERAL_PG_ADMIN_URL: optionalTrimmedString,
  EPHEMERAL_PG_CNPG_ADMIN_URL: optionalTrimmedString,
  EPHEMERAL_PG_SSL_CA_FILE: optionalTrimmedString,
  EPHEMERAL_PG_ALLOWED_HOSTS: optionalTrimmedString,
  EPHEMERAL_PG_IN_CLUSTER_HOST: optionalTrimmedString,
  EPHEMERAL_PG_IN_CLUSTER_PORT: z.coerce.number().int().min(1).max(65535).default(5432),
  EPHEMERAL_PG_IN_CLUSTER_SSLMODE: z
    .enum(['disable', 'allow', 'prefer', 'require', 'verify-ca', 'verify-full'])
    .default('require'),
  EPHEMERAL_PG_LAN_HOST: optionalTrimmedString,
  EPHEMERAL_PG_LAN_SERVICE_NAME: optionalTrimmedString,
  EPHEMERAL_PG_LAN_SERVICE_NAMESPACE: optionalTrimmedString,
  EPHEMERAL_PG_LAN_PORT: z.coerce.number().int().min(1).max(65535).default(5432),
  EPHEMERAL_PG_LAN_SSLMODE: z
    .enum(['disable', 'allow', 'prefer', 'require', 'verify-ca', 'verify-full'])
    .default('require'),
  EPHEMERAL_DB_DEFAULT_TTL_MINUTES: z.coerce.number().int().min(1).max(1440).default(60),
  EPHEMERAL_DB_MAX_TTL_MINUTES: z.coerce.number().int().min(1).max(10080).default(240),
  EPHEMERAL_DB_SESSION_IDLE_TTL_MINUTES: z.coerce.number().int().min(1).max(10080).default(1440),
  EPHEMERAL_DB_MAX_GLOBAL_LEASES: z.coerce.number().int().min(1).max(500).default(20),
  EPHEMERAL_DB_MAX_SESSION_LEASES: z.coerce.number().int().min(1).max(50).default(3),
  EPHEMERAL_DB_MAX_PROJECT_LEASES: z.coerce.number().int().min(1).max(200).default(10),
  EPHEMERAL_DB_REAPER_INTERVAL_MS: z.coerce.number().int().min(5000).default(60_000),
  EPHEMERAL_DB_ORPHAN_GRACE_MS: z.coerce.number().int().min(1000).default(300_000),
  EPHEMERAL_DB_MAX_DROP_ATTEMPTS: z.coerce.number().int().min(1).max(50).default(5),
});

export type RawEnv = z.infer<typeof EnvSchema>;

export const DEV_FALLBACK_ENCRYPTION_KEY: Buffer = createHash('sha256')
  .update('agentmesh-v3-insecure-dev-fallback-key-do-not-use-in-prod')
  .digest();

export interface AppConfig {
  nodeEnv: 'development' | 'production' | 'test';
  host: string;
  port: number;
  trustProxy: TrustProxyConfig;

  databaseUrl?: string;
  masterEncryptionKey: Buffer;
  usingDevFallbackKey: boolean;

  allowInsecureDevAuth: boolean;
  staticApiKey?: string;
  runnerSharedSecret?: string;
  runnerTokens: RunnerTokenConfig[];
  runnerMinFreeDiskMb: number;
  runnerUpdateGithubRepo: string;
  runnerUpdateGithubToken?: string;
  runnerUpdateCacheTtlMs: number;

  oidcIssuer?: string;
  oidcAudience?: string;
  oidcClientId?: string;
  oidcJwksUri?: string;
  oidcAllowedGroups?: string[];
  oidcAllowedEmails?: string[];

  mcpAllowedOrigins: string[];
  mcpAllowStdioRegistration: boolean;
  mcpAllowPrivateServerUrls: boolean;
  mcpAllowSessionWrites: boolean;
  mcpReadOnly: boolean;
  mcpMaxBatchSize: number;
  mcpRateLimitMax: number;
  mcpIpRateLimitMax: number;
  mcpAuthFailRateLimitMax: number;
  apiAuthFailRateLimitMax: number;
  mcpPublicResourceUrl?: string;
  mcpDelegatedDiscoveryTimeoutMs: number;
  mcpDelegatedCallTimeoutMs: number;
  mcpDelegatedMaxResponseBytes: number;
  mcpDelegatedCacheTtlMs: number;
  publicAppUrl?: string;

  authentikBaseUrl?: string;
  authentikApiToken?: string;
  authentikAuthorizationFlowSlug: string;
  authentikInvalidationFlowSlug: string;
  authentikSigningKeyName?: string;
  authentikPropertyMappingNames: string[];

  s3Endpoint?: string;
  s3Bucket: string;
  s3AccessKey?: string;
  s3SecretKey?: string;
  s3Region: string;

  vapidPublicKey?: string;
  vapidPrivateKey?: string;
  vapidSubject?: string;

  defaultTimezone: string;
  corsOrigin?: string;
  corsOrigins?: string[];
  maxAttachmentBytes: number;
  turnInactivityTimeoutMs: number;
  turnMaxWallClockMs: number;

  ephemeralPgAdminUrl?: string;
  ephemeralPgSslCaFile?: string;
  ephemeralPgAllowedHosts: string[];
  ephemeralPgInClusterHost?: string;
  ephemeralPgInClusterPort: number;
  ephemeralPgInClusterSslmode: string;
  ephemeralPgLanHost?: string;
  ephemeralPgLanServiceName?: string;
  ephemeralPgLanServiceNamespace?: string;
  ephemeralPgLanPort: number;
  ephemeralPgLanSslmode: string;
  ephemeralDbDefaultTtlMinutes: number;
  ephemeralDbMaxTtlMinutes: number;
  ephemeralDbSessionIdleTtlMinutes: number;
  ephemeralDbMaxGlobalLeases: number;
  ephemeralDbMaxSessionLeases: number;
  ephemeralDbMaxProjectLeases: number;
  ephemeralDbReaperIntervalMs: number;
  ephemeralDbOrphanGraceMs: number;
  ephemeralDbMaxDropAttempts: number;

  /**
   * Env var names that were explicitly present (non-blank) in the environment
   * snapshot this config was loaded from. Used by the system settings store to
   * distinguish `env`-sourced values from code defaults. Optional so hand-built
   * test configs remain valid; absent means "unknown, assume none explicit".
   */
  explicitEnvVars?: ReadonlySet<string>;
}

export interface LoadConfigOptions {
  warn?: (message: string) => void;
}

export function parseRunnerTokensEnv(raw: string | undefined): RunnerTokenConfig[] {
  if (!raw) return [];
  const entries: RunnerTokenConfig[] = [];
  const seenTokens = new Set<string>();
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const colonIdx = trimmed.indexOf(':');
    let id: string;
    let token: string;
    if (colonIdx > 0 && colonIdx < trimmed.length - 1) {
      id = trimmed.slice(0, colonIdx).trim();
      token = trimmed.slice(colonIdx + 1).trim();
    } else {
      token = trimmed;
      id = `tok_${createHash('sha256').update(token, 'utf8').digest('hex').slice(0, 8)}`;
    }
    if (!id || !token || seenTokens.has(token)) continue;
    seenTokens.add(token);
    entries.push({ id, token });
  }
  return entries;
}

/**
 * Selects the ephemeral DB admin URL, preferring an explicit EPHEMERAL_PG_ADMIN_URL
 * override verbatim and otherwise falling back to CNPG's auto-wired `-app` Secret URI
 * with `sslmode` appended if absent.
 */
export function resolveEphemeralPgAdminUrl(
  explicitUrl: string | undefined,
  cnpgUrl: string | undefined,
  defaultSslmode: string,
): string | undefined {
  if (explicitUrl) return explicitUrl;
  if (!cnpgUrl) return undefined;
  try {
    const parsed = new URL(cnpgUrl);
    if (!parsed.searchParams.has('sslmode')) {
      parsed.searchParams.set('sslmode', defaultSslmode);
    }
    return parsed.toString();
  } catch {
    return cnpgUrl;
  }
}

export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  options: LoadConfigOptions = {},
): AppConfig {
  const parsed = EnvSchema.parse(env);
  const warn = options.warn ?? ((msg: string) => console.warn(msg));

  let masterEncryptionKey: Buffer;
  let usingDevFallbackKey = false;

  if (parsed.MASTER_ENCRYPTION_KEY) {
    masterEncryptionKey = parseEncryptionKey(parsed.MASTER_ENCRYPTION_KEY);
  } else if (parsed.NODE_ENV === 'production') {
    throw new Error(
      'MASTER_ENCRYPTION_KEY is required when NODE_ENV=production (32-byte hex or base64)',
    );
  } else {
    masterEncryptionKey = DEV_FALLBACK_ENCRYPTION_KEY;
    usingDevFallbackKey = true;
    warn(
      '[config] MASTER_ENCRYPTION_KEY is unset; using insecure deterministic development fallback key. Do NOT use in production.',
    );
  }

  const runnerTokens = parseRunnerTokensEnv(parsed.RUNNER_TOKENS);
  const allowInsecureDevAuth = parsed.ALLOW_INSECURE_DEV_AUTH;

  if (parsed.NODE_ENV === 'production' && !allowInsecureDevAuth) {
    if (!parsed.OIDC_ISSUER && !parsed.STATIC_API_KEY) {
      throw new Error(
        'In NODE_ENV=production, either OIDC_ISSUER or STATIC_API_KEY must be configured (set ALLOW_INSECURE_DEV_AUTH=true to override).',
      );
    }
    if (!parsed.RUNNER_SHARED_SECRET && runnerTokens.length === 0) {
      throw new Error(
        'In NODE_ENV=production, either RUNNER_SHARED_SECRET or RUNNER_TOKENS must be configured (set ALLOW_INSECURE_DEV_AUTH=true to override).',
      );
    }
  }

  const oidcAllowedGroups = parseCsvListEnv(parsed.OIDC_ALLOWED_GROUPS);
  const oidcAllowedEmails = parseCsvListEnv(parsed.OIDC_ALLOWED_EMAILS, { lowercase: true });
  const corsOrigins = parseCsvListEnv(parsed.CORS_ORIGIN);
  const authentikPropertyMappingNames = parseCsvListEnv(parsed.AUTHENTIK_PROPERTY_MAPPING_NAMES);

  return {
    nodeEnv: parsed.NODE_ENV,
    host: parsed.HOST,
    port: parsed.PORT,
    trustProxy: parseTrustProxyEnv(parsed.TRUST_PROXY),

    databaseUrl: parsed.DATABASE_URL,
    masterEncryptionKey,
    usingDevFallbackKey,

    allowInsecureDevAuth,
    staticApiKey: parsed.STATIC_API_KEY,
    runnerSharedSecret: parsed.RUNNER_SHARED_SECRET,
    runnerTokens,
    runnerMinFreeDiskMb: parsed.RUNNER_MIN_FREE_DISK_MB,
    runnerUpdateGithubRepo: parsed.RUNNER_UPDATE_GITHUB_REPO,
    runnerUpdateGithubToken: parsed.RUNNER_UPDATE_GITHUB_TOKEN,
    runnerUpdateCacheTtlMs: parsed.RUNNER_UPDATE_CACHE_TTL_MS,

    oidcIssuer: parsed.OIDC_ISSUER,
    oidcAudience: parsed.OIDC_AUDIENCE,
    oidcClientId: parsed.OIDC_CLIENT_ID,
    oidcJwksUri: parsed.OIDC_JWKS_URI,
    ...(oidcAllowedGroups.length > 0 ? { oidcAllowedGroups } : {}),
    ...(oidcAllowedEmails.length > 0 ? { oidcAllowedEmails } : {}),

    mcpAllowedOrigins: parseCsvListEnv(parsed.MCP_ALLOWED_ORIGINS),
    mcpAllowStdioRegistration: parsed.MCP_ALLOW_STDIO_REGISTRATION,
    mcpAllowPrivateServerUrls: parsed.MCP_ALLOW_PRIVATE_SERVER_URLS,
    mcpAllowSessionWrites: parsed.MCP_ALLOW_SESSION_WRITES,
    mcpReadOnly: parsed.MCP_READ_ONLY,
    mcpMaxBatchSize: parsed.MCP_MAX_BATCH_SIZE,
    mcpRateLimitMax: parsed.MCP_RATE_LIMIT_MAX,
    mcpIpRateLimitMax: parsed.MCP_IP_RATE_LIMIT_MAX,
    mcpAuthFailRateLimitMax: parsed.MCP_AUTH_FAIL_RATE_LIMIT_MAX,
    apiAuthFailRateLimitMax: parsed.API_AUTH_FAIL_RATE_LIMIT_MAX,
    mcpPublicResourceUrl: parsed.MCP_PUBLIC_RESOURCE_URL,
    mcpDelegatedDiscoveryTimeoutMs: parsed.MCP_DELEGATED_DISCOVERY_TIMEOUT_MS,
    mcpDelegatedCallTimeoutMs: parsed.MCP_DELEGATED_CALL_TIMEOUT_MS,
    mcpDelegatedMaxResponseBytes: parsed.MCP_DELEGATED_MAX_RESPONSE_BYTES,
    mcpDelegatedCacheTtlMs: parsed.MCP_DELEGATED_CACHE_TTL_MS,
    publicAppUrl: parsed.PUBLIC_APP_URL,

    authentikBaseUrl: parsed.AUTHENTIK_BASE_URL,
    authentikApiToken: parsed.AUTHENTIK_API_TOKEN,
    authentikAuthorizationFlowSlug: parsed.AUTHENTIK_AUTHORIZATION_FLOW_SLUG,
    authentikInvalidationFlowSlug: parsed.AUTHENTIK_INVALIDATION_FLOW_SLUG,
    authentikSigningKeyName: parsed.AUTHENTIK_SIGNING_KEY_NAME,
    authentikPropertyMappingNames,

    s3Endpoint: parsed.S3_ENDPOINT,
    s3Bucket: parsed.S3_BUCKET,
    s3AccessKey: parsed.S3_ACCESS_KEY,
    s3SecretKey: parsed.S3_SECRET_KEY,
    s3Region: parsed.S3_REGION,

    vapidPublicKey: parsed.VAPID_PUBLIC_KEY,
    vapidPrivateKey: parsed.VAPID_PRIVATE_KEY,
    vapidSubject: parsed.VAPID_SUBJECT,

    defaultTimezone: parsed.DEFAULT_TIMEZONE,
    corsOrigin: parsed.CORS_ORIGIN,
    ...(corsOrigins.length > 0 ? { corsOrigins } : {}),
    maxAttachmentBytes: parsed.MAX_ATTACHMENT_BYTES,
    turnInactivityTimeoutMs: parsed.TURN_INACTIVITY_TIMEOUT_MS,
    turnMaxWallClockMs: parsed.TURN_MAX_WALL_CLOCK_MS,

    ephemeralPgAdminUrl: resolveEphemeralPgAdminUrl(
      parsed.EPHEMERAL_PG_ADMIN_URL,
      parsed.EPHEMERAL_PG_CNPG_ADMIN_URL,
      parsed.EPHEMERAL_PG_IN_CLUSTER_SSLMODE,
    ),
    ephemeralPgSslCaFile: parsed.EPHEMERAL_PG_SSL_CA_FILE,
    ephemeralPgAllowedHosts: parseCsvListEnv(parsed.EPHEMERAL_PG_ALLOWED_HOSTS, {
      lowercase: true,
    }),
    ephemeralPgInClusterHost: parsed.EPHEMERAL_PG_IN_CLUSTER_HOST,
    ephemeralPgInClusterPort: parsed.EPHEMERAL_PG_IN_CLUSTER_PORT,
    ephemeralPgInClusterSslmode: parsed.EPHEMERAL_PG_IN_CLUSTER_SSLMODE,
    ephemeralPgLanHost: parsed.EPHEMERAL_PG_LAN_HOST,
    ephemeralPgLanServiceName: parsed.EPHEMERAL_PG_LAN_SERVICE_NAME,
    ephemeralPgLanServiceNamespace: parsed.EPHEMERAL_PG_LAN_SERVICE_NAMESPACE,
    ephemeralPgLanPort: parsed.EPHEMERAL_PG_LAN_PORT,
    ephemeralPgLanSslmode: parsed.EPHEMERAL_PG_LAN_SSLMODE,
    ephemeralDbDefaultTtlMinutes: parsed.EPHEMERAL_DB_DEFAULT_TTL_MINUTES,
    ephemeralDbMaxTtlMinutes: parsed.EPHEMERAL_DB_MAX_TTL_MINUTES,
    ephemeralDbSessionIdleTtlMinutes: parsed.EPHEMERAL_DB_SESSION_IDLE_TTL_MINUTES,
    ephemeralDbMaxGlobalLeases: parsed.EPHEMERAL_DB_MAX_GLOBAL_LEASES,
    ephemeralDbMaxSessionLeases: parsed.EPHEMERAL_DB_MAX_SESSION_LEASES,
    ephemeralDbMaxProjectLeases: parsed.EPHEMERAL_DB_MAX_PROJECT_LEASES,
    ephemeralDbReaperIntervalMs: parsed.EPHEMERAL_DB_REAPER_INTERVAL_MS,
    ephemeralDbOrphanGraceMs: parsed.EPHEMERAL_DB_ORPHAN_GRACE_MS,
    ephemeralDbMaxDropAttempts: parsed.EPHEMERAL_DB_MAX_DROP_ATTEMPTS,

    explicitEnvVars: new Set(
      Object.keys(env).filter(
        (key) => env[key] !== undefined && String(env[key]).trim().length > 0,
      ),
    ),
  };
}
