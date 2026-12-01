import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';

const optionalUrlSchema = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z.string().url().optional(),
);

const wsUrlSchema = z
  .string()
  .url()
  .refine(
    (url) => url.startsWith('ws://') || url.startsWith('wss://'),
    'SERVER_WS_URL must use ws:// or wss:// protocol',
  );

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
  };
}
