import { createHash } from 'node:crypto';
import { z } from 'zod';
import { parseEncryptionKey } from './security/crypto.js';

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

export const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  HOST: z.string().min(1).default('0.0.0.0'),
  PORT: z.coerce.number().int().min(1).max(65535).default(5000),

  DATABASE_URL: optionalTrimmedString,
  MASTER_ENCRYPTION_KEY: optionalTrimmedString,

  STATIC_API_KEY: optionalTrimmedString,
  RUNNER_SHARED_SECRET: optionalTrimmedString,

  OIDC_ISSUER: optionalUrlString,
  OIDC_AUDIENCE: optionalTrimmedString,
  OIDC_CLIENT_ID: optionalTrimmedString,
  OIDC_JWKS_URI: optionalUrlString,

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
});

export type RawEnv = z.infer<typeof EnvSchema>;

export const DEV_FALLBACK_ENCRYPTION_KEY: Buffer = createHash('sha256')
  .update('agentmesh-v3-insecure-dev-fallback-key-do-not-use-in-prod')
  .digest();

export interface AppConfig {
  nodeEnv: 'development' | 'production' | 'test';
  host: string;
  port: number;

  databaseUrl?: string;
  masterEncryptionKey: Buffer;
  usingDevFallbackKey: boolean;

  staticApiKey?: string;
  runnerSharedSecret?: string;

  oidcIssuer?: string;
  oidcAudience?: string;
  oidcClientId?: string;
  oidcJwksUri?: string;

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
  maxAttachmentBytes: number;
}

export interface LoadConfigOptions {
  warn?: (message: string) => void;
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

  return {
    nodeEnv: parsed.NODE_ENV,
    host: parsed.HOST,
    port: parsed.PORT,

    databaseUrl: parsed.DATABASE_URL,
    masterEncryptionKey,
    usingDevFallbackKey,

    staticApiKey: parsed.STATIC_API_KEY,
    runnerSharedSecret: parsed.RUNNER_SHARED_SECRET,

    oidcIssuer: parsed.OIDC_ISSUER,
    oidcAudience: parsed.OIDC_AUDIENCE,
    oidcClientId: parsed.OIDC_CLIENT_ID,
    oidcJwksUri: parsed.OIDC_JWKS_URI,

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
    maxAttachmentBytes: parsed.MAX_ATTACHMENT_BYTES,
  };
}
