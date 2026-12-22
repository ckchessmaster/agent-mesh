import {
  AuthVaultScopeTypeSchema,
  formatAuthVaultBundleKey,
  type AuthVaultBundleMetadata,
} from '@agentmesh/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { CliAuthVaultStore } from '../auth-vault/cli-auth-vault-store.js';
import {
  RunnerRpcTimeoutError,
  RunnerUnavailableError,
  type RunnerHub,
} from '../runner/runner-hub.js';

export interface AuthVaultRoutesDeps {
  cliAuthVaultStore: CliAuthVaultStore;
  runnerHub: RunnerHub;
}

const CaptureAuthVaultBodySchema = z.object({
  runnerId: z.string().min(1).optional(),
  targets: z
    .array(
      z.object({
        scopeType: AuthVaultScopeTypeSchema,
        scopeKey: z.string().min(1),
        cliProfile: z.string().default(''),
        stateDirs: z.array(z.string().min(1)).optional(),
        forceSource: z.enum(['native', 'vault']).optional(),
      }),
    )
    .optional(),
});

const SyncAuthVaultBodySchema = z.object({
  runnerId: z.string().min(1).optional(),
});

export interface RunnerAuthSyncSummary {
  runnerId: string;
  hostname: string;
  platform: string;
  role: string;
  authSyncEnabled: boolean;
  syncedKeys: string[];
  staleKeys: string[];
  appliedVersions: Record<string, number>;
  syncErrors: Record<string, string>;
  authoritativeKeys: string[];
}

function buildRunnerSyncSummaries(
  bundles: readonly AuthVaultBundleMetadata[],
  runnerHub: RunnerHub,
): RunnerAuthSyncSummary[] {
  const runners = runnerHub.listRunners();
  return runners.map((r) => {
    const hashes = r.authBundleHashes ?? {};
    const syncedKeys: string[] = [];
    const staleKeys: string[] = [];
    for (const bundle of bundles) {
      const key = formatAuthVaultBundleKey(bundle.scopeType, bundle.scopeKey, bundle.cliProfile);
      if (hashes[key] === bundle.contentHash) {
        syncedKeys.push(key);
      } else {
        staleKeys.push(key);
      }
    }
    return {
      runnerId: r.runnerId,
      hostname: r.hostname,
      platform: r.platform,
      role: r.role,
      authSyncEnabled: r.authSyncEnabled !== false,
      syncedKeys,
      staleKeys,
      appliedVersions: r.authBundleVersions ?? {},
      syncErrors: r.authSyncErrors ?? {},
      authoritativeKeys: r.authoritativeKeys ?? [],
    };
  });
}

export function registerAuthVaultRoutes(
  app: FastifyInstance,
  deps: AuthVaultRoutesDeps,
): void {
  app.get('/api/auth-vault', async () => {
    const [bundles, authoritativeRunnerByKey] = await Promise.all([
      deps.cliAuthVaultStore.listMetadata(),
      deps.runnerHub.computeAuthVaultAuthorities(),
    ]);
    const runners = buildRunnerSyncSummaries(bundles, deps.runnerHub);
    return { bundles, runners, authoritativeRunnerByKey };
  });

  app.post('/api/auth-vault/capture', async (request, reply) => {
    const parsed = CaptureAuthVaultBodySchema.parse(request.body ?? {});
    try {
      const targets = parsed.targets?.map((t) => ({
        ...t,
        forceSource: t.forceSource ?? ('native' as const),
      }));
      const { runnerId, update } = await deps.runnerHub.captureAuthFromRunner({
        runnerId: parsed.runnerId,
        targets,
      });
      const bundles = await deps.cliAuthVaultStore.listMetadata();
      return {
        runnerId,
        capturedCount: update.bundles.length,
        nonPortable: update.nonPortable,
        bundles,
      };
    } catch (err) {
      if (err instanceof RunnerUnavailableError) {
        return reply.code(503).send({ error: 'runner_unavailable', message: err.message });
      }
      if (err instanceof RunnerRpcTimeoutError) {
        return reply.code(504).send({ error: 'runner_timeout', message: err.message });
      }
      throw err;
    }
  });

  app.post('/api/auth-vault/sync', async (request) => {
    const parsed = SyncAuthVaultBodySchema.parse(request.body ?? {});
    const result = await deps.runnerHub.pushAuthVaultToRunners(parsed.runnerId);
    return result;
  });

  app.delete<{ Params: { id: string } }>(
    '/api/auth-vault/:id',
    async (request, reply) => {
      const deleted = await deps.cliAuthVaultStore.deleteBundle(request.params.id);
      if (!deleted) {
        return reply.code(404).send({
          error: 'not_found',
          message: 'Auth vault bundle not found',
        });
      }
      deps.runnerHub.broadcastAuthVaultDelete({
        scopeType: deleted.scopeType,
        scopeKey: deleted.scopeKey,
        cliProfile: deleted.cliProfile,
      });
      return { deleted };
    },
  );
}
