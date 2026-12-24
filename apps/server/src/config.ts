import { createHash } from 'node:crypto';
import { MCP_KEY_PRESET_SCOPES, McpKeyScopeSchema, type McpKeyScope } from '@agentmesh/shared';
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

function normalizeIssuerUrl(url: string): string {
  return url.trim().replace(/\/+$/, '').toLowerCase();
}

export function parseMcpScopesEnv(raw: string | undefined): McpKeyScope[] {
  if (!raw || !raw.trim()) {
    return [...MCP_KEY_PRESET_SCOPES.read_only];
  }
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  if (lower === 'read_only' || lower === 'agent' || lower === 'full') {
    return [...MCP_KEY_PRESET_SCOPES[lower]];
  }
  const seen = new Set<string>();
  const scopes: McpKeyScope[] = [];
  for (const part of trimmed.split(',')) {
    const candidate = part.trim();
    if (!candidate) continue;
    const parsed = McpKeyScopeSchema.safeParse(candidate);
    if (!parsed.success) {
      throw new Error(
        `Invalid MCP_OAUTH_DEFAULT_SCOPES entry "${candidate}". Expected a preset (read_only, agent, full) or comma-separated MCP key scopes.`,
      );
    }
    if (!seen.has(parsed.data)) {
      seen.add(parsed.data);
      scopes.push(parsed.data);
    }
  }
  if (scopes.length === 0) {
    return [...MCP_KEY_PRESET_SCOPES.read_only];
  }
  return scopes;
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

  MCP_OAUTH_ENABLED: booleanEnv(false),
  MCP_OAUTH_ISSUER: optionalUrlString,
  MCP_OAUTH_AUDIENCE: optionalTrimmedString,
  MCP_OAUTH_JWKS_URI: optionalUrlString,
  MCP_OAUTH_RESOURCE_URL: optionalUrlString,
  MCP_OAUTH_ALLOWED_GROUPS: optionalTrimmedString,
  MCP_OAUTH_ALLOWED_EMAILS: optionalTrimmedString,
  MCP_OAUTH_DEFAULT_SCOPES: optionalTrimmedString,
  MCP_OAUTH_READ_ONLY_GROUPS: optionalTrimmedString,
  MCP_OAUTH_AGENT_GROUPS: optionalTrimmedString,
  MCP_OAUTH_ADMIN_GROUPS: optionalTrimmedString,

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

  mcpOAuthEnabled: boolean;
  mcpOAuthIssuer?: string;
  mcpOAuthAudience?: string;
  mcpOAuthJwksUri?: string;
  mcpOAuthResourceUrl?: string;
  mcpOAuthAllowedGroups?: string[];
  mcpOAuthAllowedEmails?: string[];
  mcpOAuthDefaultScopes: McpKeyScope[];
  mcpOAuthReadOnlyGroups: string[];
  mcpOAuthAgentGroups: string[];
  mcpOAuthAdminGroups: string[];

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

  if (parsed.MCP_OAUTH_ENABLED) {
    if (!parsed.MCP_OAUTH_ISSUER) {
      throw new Error(
        'MCP_OAUTH_ISSUER is required when MCP_OAUTH_ENABLED=true (must point to a dedicated OAuth2/OpenID provider).',
      );
    }
    if (!parsed.MCP_OAUTH_AUDIENCE) {
      throw new Error(
        'MCP_OAUTH_AUDIENCE is required when MCP_OAUTH_ENABLED=true (must be the dedicated MCP provider Client ID / audience).',
      );
    }
    const webUiAudience = parsed.OIDC_AUDIENCE ?? parsed.OIDC_CLIENT_ID;
    if (
      parsed.OIDC_ISSUER &&
      normalizeIssuerUrl(parsed.MCP_OAUTH_ISSUER) === normalizeIssuerUrl(parsed.OIDC_ISSUER)
    ) {
      if (!webUiAudience) {
        throw new Error(
          'OIDC_AUDIENCE or OIDC_CLIENT_ID must be configured when MCP_OAUTH_ENABLED=true and OIDC_ISSUER matches MCP_OAUTH_ISSUER, otherwise the Web UI verifier omits audience validation and would accept MCP JWTs.',
        );
      }
      if (parsed.MCP_OAUTH_AUDIENCE === webUiAudience) {
        throw new Error(
          'MCP_OAUTH_ISSUER and MCP_OAUTH_AUDIENCE must differ from the Web UI OIDC provider (OIDC_ISSUER / OIDC_AUDIENCE / OIDC_CLIENT_ID) to prevent cross-token reuse.',
        );
      }
    }
  }

  const mcpOAuthAllowedGroups =
    parsed.MCP_OAUTH_ALLOWED_GROUPS !== undefined
      ? parseCsvListEnv(parsed.MCP_OAUTH_ALLOWED_GROUPS)
      : oidcAllowedGroups;
  const mcpOAuthAllowedEmails =
    parsed.MCP_OAUTH_ALLOWED_EMAILS !== undefined
      ? parseCsvListEnv(parsed.MCP_OAUTH_ALLOWED_EMAILS, { lowercase: true })
      : oidcAllowedEmails;
  const mcpOAuthDefaultScopes = parseMcpScopesEnv(parsed.MCP_OAUTH_DEFAULT_SCOPES);
  const mcpOAuthReadOnlyGroups = parseCsvListEnv(parsed.MCP_OAUTH_READ_ONLY_GROUPS);
  const mcpOAuthAgentGroups = parseCsvListEnv(parsed.MCP_OAUTH_AGENT_GROUPS);
  const mcpOAuthAdminGroups = parseCsvListEnv(parsed.MCP_OAUTH_ADMIN_GROUPS);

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

    mcpOAuthEnabled: parsed.MCP_OAUTH_ENABLED,
    mcpOAuthIssuer: parsed.MCP_OAUTH_ISSUER,
    mcpOAuthAudience: parsed.MCP_OAUTH_AUDIENCE,
    mcpOAuthJwksUri: parsed.MCP_OAUTH_JWKS_URI,
    mcpOAuthResourceUrl: parsed.MCP_OAUTH_RESOURCE_URL,
    ...(mcpOAuthAllowedGroups.length > 0 ? { mcpOAuthAllowedGroups } : {}),
    ...(mcpOAuthAllowedEmails.length > 0 ? { mcpOAuthAllowedEmails } : {}),
    mcpOAuthDefaultScopes,
    mcpOAuthReadOnlyGroups,
    mcpOAuthAgentGroups,
    mcpOAuthAdminGroups,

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
  };
}
