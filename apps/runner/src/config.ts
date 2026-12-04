import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';

const optionalUrlSchema = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z.string().url().optional(),
);

const optionalNonEmptyString = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z.string().trim().min(1).optional(),
);

const wsUrlSchema = z
  .string()
  .url()
  .refine(
    (url) => url.startsWith('ws://') || url.startsWith('wss://'),
    'SERVER_WS_URL must use ws:// or wss:// protocol',
  );

export const SAFE_COMMAND_TOKEN_RE = /^[a-zA-Z0-9._/:=@+-]+$/;

export function parseCommandTokens(raw: string | undefined): string[] | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  return tokens.length > 0 ? tokens : undefined;
}

export function isValidCommandToken(token: string): boolean {
  if (!token || token.length > 128) return false;
  if (!SAFE_COMMAND_TOKEN_RE.test(token)) return false;
  if (token.split('/').includes('..') || token.split('\\').includes('..')) return false;
  return true;
}

const optionalBooleanTrueDefault = z.preprocess((value) => {
  if (value === undefined || value === null || value === '') return true;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'false' || normalized === '0' || normalized === 'no') return false;
    if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true;
  }
  return value;
}, z.boolean().default(true));

export const RunnerEnvSchema = z.object({
  SERVER_WS_URL: wsUrlSchema.default('ws://127.0.0.1:3001/ws/runner'),
  RUNNER_SHARED_SECRET: z.string().min(1).default('dev-runner-secret'),
  RUNNER_ID: z.string().min(1).optional(),
  WORKSPACES_ROOT: z.string().min(1).default('/workspaces'),
  STATE_ROOT: z.string().min(1).optional(),
  MAX_CONCURRENT_TURNS: z.coerce.number().int().positive().default(4),
  WORKTREE_TTL_HOURS: z.coerce.number().nonnegative().default(72),
  HEARTBEAT_INTERVAL_MS: z.coerce.number().int().positive().default(15_000),
  AIP_COMPANION_URL: optionalUrlSchema,
  COMPANION_NAME: optionalNonEmptyString,
  COMPANION_COMMAND: optionalNonEmptyString,
  COMPANION_LOGIN_COMMAND: optionalNonEmptyString,
  COMPANION_AUTH_CHECK_COMMAND: optionalNonEmptyString,
  ALLOWED_WRAPPER_BINARIES: optionalNonEmptyString,
  ALLOW_DB_COMPANIONS: optionalBooleanTrueDefault,
});

export type RunnerEnv = z.infer<typeof RunnerEnvSchema>;

export interface RunnerConfig {
  serverWsUrl: string;
  runnerSharedSecret: string;
  runnerId: string;
  workspacesRoot: string;
  stateRoot: string;
  maxConcurrentTurns: number;
  worktreeTtlHours: number;
  heartbeatIntervalMs: number;
  aipCompanionUrl?: string;
  companionName?: string;
  companionLoginCommand?: string[];
  companionAuthCheckCommand?: string[];
  allowedWrapperBinaries: string[];
  allowDbCompanions: boolean;
  hasExplicitWrapperAllowlist: boolean;
}

export function loadRunnerConfig(env: NodeJS.ProcessEnv = process.env): RunnerConfig {
  const parsed = RunnerEnvSchema.parse(env);
  const workspacesRoot = parsed.WORKSPACES_ROOT;
  const stateRoot =
    parsed.STATE_ROOT ??
    (workspacesRoot === '/workspaces'
      ? '/workspaces/.state'
      : path.join(workspacesRoot, '.state'));
  const runnerId = parsed.RUNNER_ID ?? (os.hostname() || 'runner-local');

  const companionLoginCommand = parseCommandTokens(parsed.COMPANION_LOGIN_COMMAND);
  const companionAuthCheckCommand = parseCommandTokens(parsed.COMPANION_AUTH_CHECK_COMMAND);
  const companionCommandTokens = parseCommandTokens(parsed.COMPANION_COMMAND);

  const inferredBinary = companionLoginCommand?.[0]
    ? path.basename(companionLoginCommand[0])
    : companionCommandTokens?.[0]
      ? path.basename(companionCommandTokens[0])
      : undefined;

  const companionName = parsed.COMPANION_NAME ?? inferredBinary;

  const hasExplicitWrapperAllowlist = Boolean(parsed.ALLOWED_WRAPPER_BINARIES);
  const allowSet = new Set<string>();
  if (parsed.ALLOWED_WRAPPER_BINARIES) {
    for (const entry of parsed.ALLOWED_WRAPPER_BINARIES.split(',')) {
      const token = entry.trim();
      if (token && token !== '*' && isValidCommandToken(token)) {
        allowSet.add(token);
      }
    }
  }
  if (inferredBinary && inferredBinary !== '*' && isValidCommandToken(inferredBinary)) {
    allowSet.add(inferredBinary);
  }

  return {
    serverWsUrl: parsed.SERVER_WS_URL,
    runnerSharedSecret: parsed.RUNNER_SHARED_SECRET,
    runnerId,
    workspacesRoot,
    stateRoot,
    maxConcurrentTurns: parsed.MAX_CONCURRENT_TURNS,
    worktreeTtlHours: parsed.WORKTREE_TTL_HOURS,
    heartbeatIntervalMs: parsed.HEARTBEAT_INTERVAL_MS,
    ...(parsed.AIP_COMPANION_URL ? { aipCompanionUrl: parsed.AIP_COMPANION_URL } : {}),
    ...(companionName ? { companionName } : {}),
    ...(companionLoginCommand ? { companionLoginCommand } : {}),
    ...(companionAuthCheckCommand ? { companionAuthCheckCommand } : {}),
    allowedWrapperBinaries: Array.from(allowSet),
    allowDbCompanions: parsed.ALLOW_DB_COMPANIONS,
    hasExplicitWrapperAllowlist,
  };
}
