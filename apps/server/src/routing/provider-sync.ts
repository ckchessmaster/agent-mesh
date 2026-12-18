import type { ProviderAccountDto, ProviderAccountStore } from './provider-store.js';
import type { QuotaHealthTracker } from './quota-health.js';

/**
 * Keeps provider accounts in sync with the lifecycle of the backing resources
 * they depend on (Strata instances / models, runner GPU-inference tokens, CLI
 * companions). When a backing resource is disabled or removed, the providers
 * that can no longer serve inference are auto-disabled so turns fail over
 * cleanly instead of hitting 502 preflight cooldown loops; re-enabling the
 * backing resource symmetrically re-enables its providers and clears stale
 * cooldown / error state.
 */

export interface ProviderSyncLogger {
  info(obj: Record<string, unknown>, msg?: string): void;
  warn(obj: Record<string, unknown>, msg?: string): void;
}

export interface ProviderSyncDeps {
  providerStore: ProviderAccountStore;
  /** Clears stale cooldown / 503 backoff state when providers are re-enabled. */
  quotaHealth?: Pick<QuotaHealthTracker, 'resetHealth'>;
  logger?: ProviderSyncLogger;
}

export interface ProviderSyncOutcome {
  disabled: ProviderAccountDto[];
  enabled: ProviderAccountDto[];
  healthReset: string[];
}

const emptyOutcome = (): ProviderSyncOutcome => ({
  disabled: [],
  enabled: [],
  healthReset: [],
});

/** Providers use `null`/empty `strataInstanceId` to mean the `default` instance. */
export function normalizeStrataInstanceId(instanceId: string | null | undefined): string {
  const trimmed = instanceId?.trim() ?? '';
  return trimmed || 'default';
}

async function applyEnabledState(
  deps: ProviderSyncDeps,
  candidates: ProviderAccountDto[],
  enabled: boolean,
  context: Record<string, unknown>,
): Promise<ProviderSyncOutcome> {
  const outcome = emptyOutcome();
  for (const provider of candidates) {
    try {
      if (provider.enabled !== enabled) {
        const updated = await deps.providerStore.update(provider.id, { enabled });
        if (updated) {
          if (enabled) {
            outcome.enabled.push(updated);
          } else {
            outcome.disabled.push(updated);
          }
        }
      }
      if (enabled) {
        // Clear stale 502 / 503 cooldown state so a freshly usable backing
        // resource is not skipped by an old circuit-breaker window.
        await (deps.quotaHealth
          ? deps.quotaHealth.resetHealth(provider.id)
          : deps.providerStore.resetHealth(provider.id));
        outcome.healthReset.push(provider.id);
      }
    } catch (err) {
      deps.logger?.warn(
        {
          event: 'provider_sync_failed',
          providerId: provider.id,
          enabled,
          ...context,
          error: err instanceof Error ? err.message : String(err),
        },
        'Provider sync update failed',
      );
    }
  }

  if (outcome.disabled.length > 0) {
    deps.logger?.info(
      {
        event: 'providers_auto_disabled',
        reason: 'backing_resource_unavailable',
        ...context,
        providerIds: outcome.disabled.map((p) => p.id),
      },
      'Auto-disabled providers whose backing resource is unavailable',
    );
  }
  if (outcome.enabled.length > 0) {
    deps.logger?.info(
      {
        event: 'providers_auto_enabled',
        reason: 'backing_resource_restored',
        ...context,
        providerIds: outcome.enabled.map((p) => p.id),
        healthReset: outcome.healthReset,
      },
      'Auto-re-enabled providers whose backing resource is available again',
    );
  }

  return outcome;
}

/** Strata providers targeting a specific `(runnerId, instanceId)` pair. */
async function matchStrataInstanceProviders(
  deps: ProviderSyncDeps,
  runnerId: string,
  instanceId: string,
): Promise<ProviderAccountDto[]> {
  const providers = await deps.providerStore.list();
  return providers.filter(
    (p) =>
      p.kind === 'strata' &&
      (p.strataRunnerId?.trim() ?? '') === runnerId &&
      normalizeStrataInstanceId(p.strataInstanceId) === instanceId,
  );
}

/**
 * Strata `autoStartEnabled` toggled back ON (Fleet config): re-enable Strata
 * providers targeting `(runnerId, instanceId)` that were left disabled while
 * auto-start was off, and clear stale cooldown state.
 *
 * Re-enable-only by design: toggling auto-start OFF must NOT persistently
 * disable providers. Instance runtime state is transient — the model router
 * skips stopped instances dynamically via `unavailableProviderReasons`, and a
 * persistently disabled provider would break manual `start` and running
 * instances until something re-enables it.
 */
export async function syncStrataProvidersForAutoStart(
  deps: ProviderSyncDeps,
  input: { runnerId: string; instanceId: string },
): Promise<ProviderSyncOutcome> {
  const instanceId = normalizeStrataInstanceId(input.instanceId);
  const runnerId = input.runnerId.trim();
  const matches = await matchStrataInstanceProviders(deps, runnerId, instanceId);
  return applyEnabledState(deps, matches, true, {
    trigger: 'strata_auto_start_toggle',
    runnerId,
    instanceId,
  });
}

/**
 * Strata instance manually started / restarted (Fleet control): re-enable
 * Strata providers targeting `(runnerId, instanceId)` that may have been left
 * disabled while the instance was stopped, and clear stale cooldown state so
 * a manually started instance can serve turns immediately.
 */
export async function syncStrataProvidersForInstanceStart(
  deps: ProviderSyncDeps,
  input: { runnerId: string; instanceId: string },
): Promise<ProviderSyncOutcome> {
  const instanceId = normalizeStrataInstanceId(input.instanceId);
  const runnerId = input.runnerId.trim();
  const matches = await matchStrataInstanceProviders(deps, runnerId, instanceId);
  return applyEnabledState(deps, matches, true, {
    trigger: 'strata_instance_started',
    runnerId,
    instanceId,
  });
}

/**
 * Strata model removed from an instance: providers pinned to the removed
 * model on that `(runnerId, instanceId)` would fail every turn until updated
 * or re-installed, so disable them.
 */
export async function syncStrataProvidersForModelRemoval(
  deps: ProviderSyncDeps,
  input: { runnerId: string; instanceId: string; model: string },
): Promise<ProviderSyncOutcome> {
  const instanceId = normalizeStrataInstanceId(input.instanceId);
  const runnerId = input.runnerId.trim();
  const model = input.model.trim();
  const providers = await deps.providerStore.list();
  const matches = providers.filter(
    (p) =>
      p.kind === 'strata' &&
      (p.strataRunnerId?.trim() ?? '') === runnerId &&
      normalizeStrataInstanceId(p.strataInstanceId) === instanceId &&
      p.modelId.trim() === model,
  );
  return applyEnabledState(
    deps,
    matches,
    false,
    {
      trigger: 'strata_model_removed',
      runnerId,
      instanceId,
      model,
    },
  );
}

/**
 * Runner token `gpuInference` toggled or token deleted: Strata providers bound
 * to runners authenticated with that token (matched by token name or the
 * `authTokenId` of currently connected runners) can no longer serve inference.
 */
export async function syncStrataProvidersForRunnerToken(
  deps: ProviderSyncDeps,
  input: { runnerIds: ReadonlySet<string> | readonly string[]; enabled: boolean },
): Promise<ProviderSyncOutcome> {
  const runnerIds = new Set(
    (input.runnerIds instanceof Set ? Array.from(input.runnerIds) : Array.from(input.runnerIds))
      .map((id) => id.trim())
      .filter(Boolean),
  );
  if (runnerIds.size === 0) {
    return emptyOutcome();
  }
  const providers = await deps.providerStore.list();
  const matches = providers.filter(
    (p) => p.kind === 'strata' && runnerIds.has(p.strataRunnerId?.trim() ?? ''),
  );
  return applyEnabledState(
    deps,
    matches,
    input.enabled,
    {
      trigger: input.enabled
        ? 'runner_token_gpu_inference_enabled'
        : 'runner_token_gpu_inference_disabled',
      runnerIds: Array.from(runnerIds),
    },
  );
}

/**
 * CLI Companion disabled or deleted: providers referencing `companionId` can
 * no longer execute turns; re-enable them when the companion is re-enabled.
 */
export async function syncProvidersForCompanion(
  deps: ProviderSyncDeps,
  input: { companionId: string; enabled: boolean },
): Promise<ProviderSyncOutcome> {
  const companionId = input.companionId.trim();
  const providers = await deps.providerStore.list();
  const matches = providers.filter((p) => (p.companionId?.trim() ?? '') === companionId);
  return applyEnabledState(
    deps,
    matches,
    input.enabled,
    {
      trigger: input.enabled ? 'companion_enabled' : 'companion_disabled',
      companionId,
    },
  );
}