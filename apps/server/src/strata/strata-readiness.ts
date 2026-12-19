/**
 * Shared Strata instance readiness logic.
 *
 * Extracted from `SessionOrchestrator` so the agent-turn failover loop and the
 * external OpenAI-compatible `/v1/*` routes resolve provider → runner instance
 * state, auto-start/sleep gating, and on-demand model switches identically.
 */

import type { ProviderAccountDto } from '../routing/provider-store.js';
import type { RunnerDispatcher } from '../runner/runner-hub.js';

/** Instance lifecycle states that can serve inference once started. */
const AUTOSTARTABLE_STATES = new Set(['stopped', 'starting', 'unloaded']);
/** Transient lifecycle states that cannot serve inference yet, regardless of settings. */
const TRANSIENT_STATES = new Set(['bootstrapping', 'installing_model', 'switching_model', 'stopping']);

/** Default wall-clock budget for a control-plane issued start / switch_model RPC. */
export const STRATA_CONTROL_TIMEOUT_MS = 185_000;

type StrataDispatcher = Pick<
  RunnerDispatcher,
  'findStrataRunnerForInstance' | 'findStrataRunnerForBaseUrl'
>;

export interface StrataInstanceStatusView {
  state: string;
  installed: boolean;
  autoStartEnabled: boolean;
  /** Instance config flag: allow switching the loaded model on request (default true). */
  switchOnRequest: boolean;
  preset: string | null;
  modelId: string | null;
  availableModels: string[];
  installedModels: Array<{ id: string; ready?: boolean; missingFiles?: string[] }>;
}

export interface StrataInstanceTarget {
  runnerId: string;
  hostname: string;
  instanceId: string;
  status: StrataInstanceStatusView;
}

/**
 * Resolves a first-class `kind: 'strata'` provider to the live status of its
 * runner-hosted instance. Returns `null` when the provider is not a Strata
 * provider, has no configured runner, or the runner/instance is offline or
 * unknown.
 */
export function resolveStrataInstanceStatus(
  dispatcher: StrataDispatcher,
  provider: ProviderAccountDto,
): StrataInstanceTarget | null {
  if (provider.kind !== 'strata') return null;
  const runnerId = provider.strataRunnerId?.trim();
  if (!runnerId) return null;
  const instanceId = provider.strataInstanceId?.trim() || 'default';
  const found = dispatcher.findStrataRunnerForInstance?.(runnerId, instanceId);
  if (!found) return null;
  const instance = (found.strataInstances ?? []).find((entry) => entry.instanceId === instanceId);
  const status = instance ?? (instanceId === 'default' ? found.strata : null);
  if (!status) return null;
  return {
    runnerId: found.runnerId,
    hostname: found.hostname,
    instanceId,
    status: {
      state: status.state,
      installed: status.installed,
      autoStartEnabled: status.autoStartEnabled,
      switchOnRequest: status.switchOnRequest ?? true,
      preset: status.preset,
      modelId: status.modelId ?? null,
      availableModels: status.availableModels ?? [],
      installedModels: status.installedModels ?? [],
    },
  };
}

/**
 * Provider ids whose Strata instance is installed with auto-start enabled but
 * currently asleep (stopped/starting/unloaded) — i.e. providers the router may
 * still select because a turn will wake them.
 */
export function computeAutoStartableProviderIds(
  dispatcher: StrataDispatcher,
  providerList: readonly ProviderAccountDto[],
): Set<string> {
  const ids = new Set<string>();
  const findRunner = dispatcher.findStrataRunnerForBaseUrl?.bind(dispatcher);
  for (const candidate of providerList) {
    if (!candidate.enabled || candidate.healthState === 'disabled') {
      continue;
    }
    let strata: { installed: boolean; autoStartEnabled: boolean; state: string } | null = null;
    if (candidate.kind === 'strata') {
      const resolved = resolveStrataInstanceStatus(dispatcher, candidate);
      strata = resolved?.status ?? null;
    } else if (candidate.baseUrl && findRunner) {
      strata = findRunner(candidate.baseUrl)?.strata ?? null;
    }
    if (
      strata?.installed &&
      strata.autoStartEnabled &&
      (strata.state === 'stopped' || strata.state === 'starting' || strata.state === 'unloaded')
    ) {
      ids.add(candidate.id);
    }
  }
  return ids;
}

/**
 * Strata providers whose target instance cannot serve inference right now
 * (runner offline, Strata not installed, instance error/misconfigured, or
 * stopped without auto-start). Providers are NOT permanently disabled, so
 * sleeping laptops and temporarily stopped instances recover automatically.
 */
export function computeUnavailableStrataProviderReasons(
  dispatcher: StrataDispatcher,
  providerList: readonly ProviderAccountDto[],
): Map<string, string> {
  const reasons = new Map<string, string>();
  for (const candidate of providerList) {
    if (!candidate.enabled || candidate.healthState === 'disabled') {
      continue;
    }
    if (candidate.kind !== 'strata') {
      continue;
    }
    const resolved = resolveStrataInstanceStatus(dispatcher, candidate);
    if (!resolved) {
      reasons.set(candidate.id, 'strata_runner_offline');
      continue;
    }
    const status = resolved.status;
    if (!status.installed) {
      reasons.set(candidate.id, 'strata_not_installed');
      continue;
    }
    if (status.state === 'error' || status.state === 'misconfigured') {
      reasons.set(candidate.id, `strata_instance_${status.state}`);
      continue;
    }
    if (status.state === 'running') {
      continue;
    }
    if (TRANSIENT_STATES.has(status.state)) {
      reasons.set(candidate.id, `strata_${status.state}_in_progress`);
      continue;
    }
    if (!status.autoStartEnabled || !AUTOSTARTABLE_STATES.has(status.state)) {
      reasons.set(
        candidate.id,
        !status.autoStartEnabled && AUTOSTARTABLE_STATES.has(status.state)
          ? `strata_${status.state}_autostart_disabled`
          : `strata_${status.state}_unavailable`,
      );
    }
  }
  return reasons;
}

/** True when `model` is present (and loadable) on the resolved instance. */
export function isModelInstalledOnInstance(
  status: StrataInstanceStatusView,
  model: string,
): boolean {
  return (
    status.installedModels.some(
      (m) => m.id === model && m.ready !== false && (m.missingFiles?.length ?? 0) === 0,
    ) || status.availableModels.includes(model)
  );
}

export interface EnsureStrataReadyOptions {
  dispatcher: Pick<
    RunnerDispatcher,
    'controlStrata' | 'findStrataRunnerForInstance' | 'findStrataRunnerForBaseUrl'
  >;
  provider: ProviderAccountDto;
  /**
   * Model the caller wants served. When the instance is running a different
   * installed model, a `switch_model` control RPC is issued (subject to
   * `allowModelSwitch` / `respectSwitchOnRequest`).
   */
  targetModel?: string | null;
  /** Set to false to skip model switching entirely (auto-start only). Default true. */
  allowModelSwitch?: boolean;
  /**
   * Honor the instance's `switchOnRequest` config flag when deciding whether
   * to switch the loaded model. Default true.
   */
  respectSwitchOnRequest?: boolean;
  timeoutMs?: number;
}

export interface EnsureStrataReadyResult {
  ok: boolean;
  /** Control action performed (or attempted) to reach readiness. */
  action: 'none' | 'start' | 'switch_model';
  target: StrataInstanceTarget | null;
  /** Machine-readable failure code (see `computeUnavailableStrataProviderReasons`). */
  code?: string;
  error?: string | null;
}

/**
 * Brings the provider's Strata instance to a state where it can serve
 * `targetModel`: wakes sleeping instances when auto-start is enabled and
 * switches the loaded model on demand when the target model is installed.
 * Never mutates provider health state — callers decide whether a failure is
 * cooldown-worthy.
 */
export async function ensureStrataReady(
  options: EnsureStrataReadyOptions,
): Promise<EnsureStrataReadyResult> {
  const { dispatcher, provider } = options;
  const target = resolveStrataInstanceStatus(dispatcher, provider);
  const targetModel = (options.targetModel ?? '').trim() || null;

  if (!target) {
    return {
      ok: false,
      action: 'none',
      target: null,
      code: 'strata_runner_offline',
      error:
        `Strata target for provider "${provider.name}" is unavailable ` +
        `(runner "${provider.strataRunnerId ?? '?'}" instance "${provider.strataInstanceId ?? 'default'}" offline or unknown)`,
    };
  }

  const status = target.status;
  const timeoutMs = options.timeoutMs ?? STRATA_CONTROL_TIMEOUT_MS;

  if (status.state === 'running') {
    if (!targetModel || status.modelId === targetModel) {
      return { ok: true, action: 'none', target };
    }
    if (!isModelInstalledOnInstance(status, targetModel)) {
      return {
        ok: false,
        action: 'none',
        target,
        code: 'strata_model_not_installed',
        error: `Model "${targetModel}" is not installed on PolyStrata (${target.hostname}/${target.instanceId})`,
      };
    }
    const allowSwitch =
      options.allowModelSwitch !== false &&
      (options.respectSwitchOnRequest === false || status.switchOnRequest !== false);
    if (!allowSwitch) {
      return {
        ok: false,
        action: 'none',
        target,
        code: 'strata_switch_on_request_disabled',
        error:
          `PolyStrata on ${target.hostname} is serving "${status.modelId ?? 'unknown'}" and ` +
          `switch-on-request is disabled; cannot serve "${targetModel}"`,
      };
    }
    if (!dispatcher.controlStrata) {
      return {
        ok: false,
        action: 'switch_model',
        target,
        code: 'strata_control_unavailable',
        error: 'Runner does not support Strata control requests',
      };
    }
    const res = await dispatcher.controlStrata({
      runnerId: target.runnerId,
      instanceId: target.instanceId,
      action: 'switch_model',
      model: targetModel,
      reason: 'auto_start',
      timeoutMs,
    });
    if (res.ok && res.strata.bindOk) {
      return { ok: true, action: 'switch_model', target };
    }
    return {
      ok: false,
      action: 'switch_model',
      target,
      code: 'strata_switch_failed',
      error: res.error ?? res.strata.lastError ?? 'PolyStrata model switch failed',
    };
  }

  if (TRANSIENT_STATES.has(status.state)) {
    return {
      ok: false,
      action: 'none',
      target,
      code: `strata_${status.state}_in_progress`,
      error: `PolyStrata on ${target.hostname} is ${status.state}; try again shortly`,
    };
  }

  if (AUTOSTARTABLE_STATES.has(status.state)) {
    if (!status.installed) {
      return {
        ok: false,
        action: 'none',
        target,
        code: 'strata_not_installed',
        error: `PolyStrata is not installed on ${target.hostname}`,
      };
    }
    if (!status.autoStartEnabled) {
      return {
        ok: false,
        action: 'none',
        target,
        code: `strata_${status.state}_autostart_disabled`,
        error:
          `PolyStrata on ${target.hostname} is ${status.state} and auto-start is disabled; ` +
          `start the instance from the Fleet view or enable auto-start`,
      };
    }
    if (!dispatcher.controlStrata) {
      return {
        ok: false,
        action: 'start',
        target,
        code: 'strata_control_unavailable',
        error: 'Runner does not support Strata control requests',
      };
    }
    const res = await dispatcher.controlStrata({
      runnerId: target.runnerId,
      instanceId: target.instanceId,
      action: 'start',
      ...(targetModel ? { model: targetModel } : {}),
      reason: 'auto_start',
      timeoutMs,
    });
    if (res.ok && res.strata.bindOk) {
      return { ok: true, action: 'start', target };
    }
    return {
      ok: false,
      action: 'start',
      target,
      code: 'strata_start_failed',
      error: res.error ?? res.strata.lastError ?? 'Strata auto-start failed or failed binding verification',
    };
  }

  // error / misconfigured / any other non-serving state
  return {
    ok: false,
    action: 'none',
    target,
    code:
      status.state === 'error' || status.state === 'misconfigured'
        ? `strata_instance_${status.state}`
        : `strata_${status.state}_unavailable`,
    error:
      status.state === 'error' || status.state === 'misconfigured'
        ? (status.installed
            ? `PolyStrata on ${target.hostname} is ${status.state}`
            : `PolyStrata on ${target.hostname} is ${status.state}`)
        : `PolyStrata on ${target.hostname} is ${status.state} and cannot serve inference`,
  };
}