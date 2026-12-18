import type { FastifyInstance } from 'fastify';
import { InstallCompanionInputSchema } from '@agentmesh/shared';
import {
  CompanionConflictError,
  CreateCliCompanionBodySchema,
  UpdateCliCompanionBodySchema,
  companionDtoToProbeSpec,
  type CliCompanionStore,
} from '../routing/companion-store.js';
import type { ProviderAccountStore } from '../routing/provider-store.js';
import {
  buildProviderHealthProbeTargets,
  collectProviderProbeApiKeys,
} from '../routing/quota-health.js';
import type { QuotaHealthTracker } from '../routing/quota-health.js';
import { syncProvidersForCompanion, type ProviderSyncDeps } from '../routing/provider-sync.js';
import type { RunnerHub } from '../runner/runner-hub.js';

export interface CompanionRoutesDeps {
  companionStore: CliCompanionStore;
  providerStore?: ProviderAccountStore;
  /** Clears stale provider cooldowns when a companion is re-enabled. */
  quotaHealth?: QuotaHealthTracker;
  runnerHub?: RunnerHub;
}

async function syncEnabledCompanionsToRunners(
  companionStore: CliCompanionStore,
  runnerHub?: RunnerHub,
  providerStore?: ProviderAccountStore,
): Promise<void> {
  if (!runnerHub || !runnerHub.hasOnlineRunner()) return;
  const all = await companionStore.list();
  const specs = all.filter((c) => c.enabled).map(companionDtoToProbeSpec);
  runnerHub.syncCompanions(specs);
  if (providerStore) {
    const allProviders = await providerStore.list();
    const apiKeys = await collectProviderProbeApiKeys(allProviders, providerStore);
    runnerHub.syncProviderProbes(buildProviderHealthProbeTargets(allProviders, all, apiKeys));
  }
}

export function registerCompanionRoutes(
  app: FastifyInstance,
  deps: CompanionRoutesDeps,
): void {
  const providerSyncDeps: ProviderSyncDeps | null = deps.providerStore
    ? {
        providerStore: deps.providerStore,
        ...(deps.quotaHealth ? { quotaHealth: deps.quotaHealth } : {}),
        logger: app.log,
      }
    : null;

  const syncCompanionProviders = async (
    companionId: string,
    enabled: boolean,
  ): Promise<void> => {
    if (!providerSyncDeps) return;
    try {
      await syncProvidersForCompanion(providerSyncDeps, { companionId, enabled });
    } catch (err) {
      app.log.warn(
        {
          event: 'provider_sync_failed',
          trigger: enabled ? 'companion_enabled' : 'companion_disabled',
          companionId,
          error: err instanceof Error ? err.message : String(err),
        },
        'Companion provider sync failed',
      );
    }
  };

  app.get('/api/companions', async () => {
    const companions = await deps.companionStore.list();
    return { companions };
  });

  app.post('/api/companions', async (request, reply) => {
    const body = CreateCliCompanionBodySchema.parse(request.body);
    try {
      const companion = await deps.companionStore.create(body);
      await syncEnabledCompanionsToRunners(
        deps.companionStore,
        deps.runnerHub,
        deps.providerStore,
      ).catch(() => {});
      return reply.code(201).send({ companion });
    } catch (err) {
      if (err instanceof CompanionConflictError) {
        return reply.code(409).send({ error: err.message, code: err.code });
      }
      throw err;
    }
  });

  app.patch<{ Params: { id: string } }>('/api/companions/:id', async (request, reply) => {
    const { id } = request.params;
    const body = UpdateCliCompanionBodySchema.parse(request.body);
    try {
      const companion = await deps.companionStore.update(id, body);
      if (!companion) {
        return reply.code(404).send({ error: `CLI companion "${id}" not found` });
      }
      // Providers bound to a disabled companion can no longer execute turns;
      // re-enable them symmetrically when the companion is turned back on.
      if (body.enabled === false || body.enabled === true) {
        await syncCompanionProviders(id, body.enabled);
      }
      await syncEnabledCompanionsToRunners(
        deps.companionStore,
        deps.runnerHub,
        deps.providerStore,
      ).catch(() => {});
      return { companion };
    } catch (err) {
      if (err instanceof CompanionConflictError) {
        return reply.code(409).send({ error: err.message, code: err.code });
      }
      throw err;
    }
  });

  app.delete<{ Params: { id: string } }>('/api/companions/:id', async (request, reply) => {
    const { id } = request.params;
    const deleted = await deps.companionStore.delete(id);
    if (!deleted) {
      return reply.code(404).send({ error: `CLI companion "${id}" not found` });
    }
    // A deleted companion can never serve turns again — disable its providers.
    await syncCompanionProviders(id, false);
    await syncEnabledCompanionsToRunners(
      deps.companionStore,
      deps.runnerHub,
      deps.providerStore,
    ).catch(() => {});
    return reply.code(204).send();
  });

  app.post('/api/companions/:id/install', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = InstallCompanionInputSchema.parse(request.body ?? {});
    const companion = await deps.companionStore.getById(id);
    if (!companion) {
      return reply.code(404).send({ error: `CLI companion "${id}" not found` });
    }
    if (!companion.installCommand && !companion.installCommandWindows) {
      return reply.code(400).send({
        error: `CLI companion "${companion.name}" does not have an installCommand or installCommandWindows configured`,
      });
    }
    if (!deps.runnerHub || !deps.runnerHub.hasOnlineRunner()) {
      return reply.code(503).send({ error: 'No online runner connected' });
    }

    if (body.allRunners && deps.runnerHub.installCompanionAcrossRunners) {
      const result = await deps.runnerHub.installCompanionAcrossRunners({
        companionId: companion.id,
        name: companion.name,
        binary: companion.binary,
        installCommand: companion.installCommand,
        installCommandWindows: companion.installCommandWindows,
        requiredRunnerLabels: companion.requiredRunnerLabels,
        stateDirs: companion.stateDirs,
      });
      return result;
    }

    const result = await deps.runnerHub.installCompanion({
      companionId: companion.id,
      name: companion.name,
      binary: companion.binary,
      installCommand: companion.installCommand,
      installCommandWindows: companion.installCommandWindows,
      requiredRunnerLabels: companion.requiredRunnerLabels,
      stateDirs: companion.stateDirs,
      ...(body.runnerId ? { runnerId: body.runnerId } : {}),
    });
    return result;
  });
}
