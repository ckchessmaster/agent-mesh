import {
  CreateRunnerTokenInputSchema,
  UpdateRunnerTokenInputSchema,
} from '@agentmesh/shared';
import type { FastifyInstance } from 'fastify';
import type { ProviderAccountStore } from '../routing/provider-store.js';
import { syncStrataProvidersForRunnerToken, type ProviderSyncDeps } from '../routing/provider-sync.js';
import type { QuotaHealthTracker } from '../routing/quota-health.js';
import type { RunnerHub } from '../runner/runner-hub.js';
import type { RunnerTokenDto, RunnerTokenStore } from '../runner/runner-token-store.js';
import { RunnerTokenConflictError } from '../runner/runner-token-store.js';

export interface RunnerTokenRoutesDeps {
  runnerTokenStore: RunnerTokenStore;
  runnerHub?: RunnerHub;
  /** Auto-disables Strata providers when a runner's GPU inference is revoked. */
  providerStore?: ProviderAccountStore;
  /** Clears stale provider cooldowns when GPU inference is re-enabled. */
  quotaHealth?: QuotaHealthTracker;
}

/**
 * Runner IDs whose Strata providers depend on this token: the token name
 * itself plus any currently connected runner authenticated with the token
 * (matched by either its DB id or name).
 */
function collectRunnerIdsForToken(
  deps: RunnerTokenRoutesDeps,
  token: Pick<RunnerTokenDto, 'id' | 'name'>,
): Set<string> {
  const ids = new Set<string>();
  if (token.id) ids.add(token.id);
  if (token.name) ids.add(token.name);
  const runners = deps.runnerHub?.listRunners?.() ?? [];
  for (const runner of runners) {
    if (runner.authTokenId && (runner.authTokenId === token.id || runner.authTokenId === token.name)) {
      ids.add(runner.runnerId);
    }
  }
  return ids;
}

export function registerRunnerTokenRoutes(
  app: FastifyInstance,
  deps: RunnerTokenRoutesDeps,
): void {
  const providerSyncDeps: ProviderSyncDeps | null = deps.providerStore
    ? {
        providerStore: deps.providerStore,
        ...(deps.quotaHealth ? { quotaHealth: deps.quotaHealth } : {}),
        logger: app.log,
      }
    : null;

  const syncGpuInferenceProviders = async (
    token: Pick<RunnerTokenDto, 'id' | 'name'>,
    enabled: boolean,
    runnerIds: ReadonlySet<string> | readonly string[],
  ): Promise<void> => {
    if (!providerSyncDeps) return;
    try {
      await syncStrataProvidersForRunnerToken(providerSyncDeps, {
        runnerIds,
        enabled,
      });
    } catch (err) {
      app.log.warn(
        {
          event: 'provider_sync_failed',
          trigger: enabled
            ? 'runner_token_gpu_inference_enabled'
            : 'runner_token_gpu_inference_disabled',
          tokenId: token.id,
          error: err instanceof Error ? err.message : String(err),
        },
        'Runner token provider sync failed',
      );
    }
  };

  app.get('/api/runner-tokens', async () => {
    const runnerTokens = await deps.runnerTokenStore.list();
    return { runnerTokens };
  });

  app.post('/api/runner-tokens', async (request, reply) => {
    const parsed = CreateRunnerTokenInputSchema.parse(request.body);
    try {
      const created = await deps.runnerTokenStore.create(parsed.name, {
        labels: parsed.labels,
        priority: parsed.priority,
        dedicated: parsed.dedicated,
        agentExecution: parsed.agentExecution,
        gpuInference: parsed.gpuInference,
      });
      return reply.code(201).send(created);
    } catch (err) {
      if (err instanceof RunnerTokenConflictError) {
        return reply.code(409).send({ error: 'conflict', message: err.message });
      }
      throw err;
    }
  });

  app.patch<{ Params: { id: string } }>(
    '/api/runner-tokens/:id',
    async (request, reply) => {
      const parsed = UpdateRunnerTokenInputSchema.parse(request.body);
      const updated = await deps.runnerTokenStore.update(request.params.id, {
        labels: parsed.labels,
        priority: parsed.priority,
        dedicated: parsed.dedicated,
        agentExecution: parsed.agentExecution,
        gpuInference: parsed.gpuInference,
      });
      if (!updated) {
        return reply.code(404).send({
          error: 'not_found',
          message: 'Runner token not found',
        });
      }
      deps.runnerHub?.applyTokenOverrides(updated.id, {
        labels: updated.labels ?? null,
        priority: updated.priority ?? null,
        dedicated: updated.dedicated ?? null,
        agentExecution: updated.agentExecution ?? null,
        gpuInference: updated.gpuInference ?? null,
      });
      // Strata providers on this token's runners cannot serve inference once
      // GPU inference is revoked; re-enable them symmetrically when restored.
      if (parsed.gpuInference === false || parsed.gpuInference === true) {
        await syncGpuInferenceProviders(
          updated,
          parsed.gpuInference,
          collectRunnerIdsForToken(deps, updated),
        );
      }
      return { runnerToken: updated };
    },
  );

  app.delete<{ Params: { id: string } }>(
    '/api/runner-tokens/:id',
    async (request, reply) => {
      const existing = await deps.runnerTokenStore.getById(request.params.id);
      const deleted = await deps.runnerTokenStore.delete(request.params.id);
      if (!deleted) {
        return reply.code(404).send({
          error: 'not_found',
          message: 'Runner token not found',
        });
      }
      // Collect runner IDs BEFORE disconnecting: `disconnectByTokenId` removes
      // connected runners from the hub, and any of their runnerIds that differ
      // from the token id/name would otherwise be missed by provider sync.
      const runnerIds = existing
        ? collectRunnerIdsForToken(deps, existing)
        : new Set<string>();
      deps.runnerHub?.disconnectByTokenId(request.params.id);
      if (existing) {
        await syncGpuInferenceProviders(existing, false, runnerIds);
      }
      return reply.code(204).send();
    },
  );
}