import type { RunnerStrataStatus } from '@agentmesh/shared';
import { memoryApiBaseUrlFromServerUrl } from '../harnesses/index.js';
import type {
  TrayIconState,
  TrayStateSnapshot,
  TrayStrataInstanceSnapshot,
} from './types.js';

export const MAX_WINDOWS_NOTIFY_ICON_TOOLTIP_LENGTH = 127;

const RUNNING_STRATA_STATES = new Set([
  'running',
  'starting',
  'switching_model',
  'installing_model',
  'bootstrapping',
  'stopping',
]);

const BUSY_STRATA_STATES = new Set([
  'starting',
  'switching_model',
  'installing_model',
  'bootstrapping',
  'stopping',
]);

export function isStrataInstanceRunning(state: string | null | undefined): boolean {
  if (!state) return false;
  return RUNNING_STRATA_STATES.has(state);
}

export function isStrataInstanceBusy(state: string | null | undefined): boolean {
  if (!state) return false;
  return BUSY_STRATA_STATES.has(state);
}

export function computeTrayIconState(input: {
  connected: boolean;
  draining: boolean;
  activeTurnCount: number;
  hasStrataError?: boolean;
}): TrayIconState {
  if (input.draining) return 'error';
  if (!input.connected) return 'reconnecting';
  if (input.hasStrataError) return 'error';
  if (input.activeTurnCount > 0) return 'busy';
  return 'connected';
}

export function deriveWebUiUrl(serverWsUrl: string | null | undefined): string | null {
  if (!serverWsUrl) return null;
  try {
    const base = memoryApiBaseUrlFromServerUrl(serverWsUrl);
    if (!base) return null;
    const parsed = new URL(base);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export function truncateTooltip(
  text: string,
  maxLength: number = MAX_WINDOWS_NOTIFY_ICON_TOOLTIP_LENGTH,
): string {
  if (text.length <= maxLength) return text;
  if (maxLength <= 1) return text.slice(0, maxLength);
  return `${text.slice(0, maxLength - 1)}…`;
}

export function formatTrayTooltip(input: {
  runnerId: string;
  version: string;
  connected: boolean;
  draining: boolean;
  activeTurnCount: number;
  hasRunningStrata: boolean;
  pendingActionLabel?: string | null;
  errorNote?: string | null;
}): string {
  let statusText: string;
  if (input.draining) {
    statusText = 'Updating / draining';
  } else if (!input.connected) {
    statusText = 'Reconnecting…';
  } else if (input.errorNote) {
    statusText = input.errorNote;
  } else if (input.activeTurnCount > 0) {
    statusText = `${input.activeTurnCount} active turn${input.activeTurnCount === 1 ? '' : 's'}`;
  } else {
    statusText = 'Connected';
  }

  const parts = [`AgentMesh: ${input.runnerId}`, statusText];
  if (input.pendingActionLabel) {
    parts.push(input.pendingActionLabel);
  } else if (input.hasRunningStrata) {
    parts.push('Strata active');
  }
  parts.push(`v${input.version}`);
  return truncateTooltip(parts.join(' · '));
}

export type TrayStrataInput = RunnerStrataStatus & {
  instanceId?: string;
  displayName?: string;
};

export function toTrayStrataInstanceSnapshot(
  status: TrayStrataInput,
): TrayStrataInstanceSnapshot {
  const instanceId = status.instanceId ?? 'default';
  const displayName =
    status.displayName?.trim() || (instanceId === 'default' ? 'PolyStrata' : instanceId);
  const installedModels = Array.from(
    new Set(
      ((status.installedModels ?? []) as Array<string | { id: string }>)
        .map((m) => (typeof m === 'string' ? m.trim() : m.id.trim()))
        .filter(Boolean),
    ),
  ).sort((a, b) => a.localeCompare(b));

  return {
    instanceId,
    displayName,
    state: status.state,
    port: typeof status.port === 'number' ? status.port : null,
    modelId: status.modelId ?? null,
    configuredModel: status.configuredModel ?? null,
    installedModels,
    autoStartEnabled: Boolean(status.autoStartEnabled),
    idleStopMinutes: typeof status.idleStopMinutes === 'number' ? status.idleStopMinutes : 0,
    installed: Boolean(status.installed),
    busy: isStrataInstanceBusy(status.state),
    lastError: status.lastError ?? null,
  };
}

export interface BuildTrayStateSnapshotInput {
  runnerId: string;
  version: string;
  connected: boolean;
  draining: boolean;
  activeTurnCount: number;
  serverWsUrl: string;
  logFilePath: string;
  runnerDir: string;
  autostartInstalled: boolean;
  autostartSupported: boolean;
  strataStatuses: readonly TrayStrataInput[];
  clearingRam: boolean;
  pendingActionLabel: string | null;
}

export function buildTrayStateSnapshot(input: BuildTrayStateSnapshotInput): TrayStateSnapshot {
  const strataInstances = input.strataStatuses.map(toTrayStrataInstanceSnapshot);
  const hasRunningStrata = strataInstances.some((inst) => isStrataInstanceRunning(inst.state));
  const errorInstance = strataInstances.find((inst) => inst.state === 'error');
  const iconState = computeTrayIconState({
    connected: input.connected,
    draining: input.draining,
    activeTurnCount: input.activeTurnCount,
    hasStrataError: Boolean(errorInstance),
  });
  const errorNote = errorInstance
    ? `Strata error (${errorInstance.displayName})`
    : null;
  const tooltip = formatTrayTooltip({
    runnerId: input.runnerId,
    version: input.version,
    connected: input.connected,
    draining: input.draining,
    activeTurnCount: input.activeTurnCount,
    hasRunningStrata,
    pendingActionLabel: input.pendingActionLabel,
    errorNote,
  });

  return {
    runnerId: input.runnerId,
    version: input.version,
    connected: input.connected,
    draining: input.draining,
    iconState,
    tooltip,
    activeTurnCount: input.activeTurnCount,
    webUiUrl: deriveWebUiUrl(input.serverWsUrl),
    logFilePath: input.logFilePath,
    runnerDir: input.runnerDir,
    autostartInstalled: input.autostartInstalled,
    autostartSupported: input.autostartSupported,
    strataInstances,
    hasRunningStrata,
    clearingRam: input.clearingRam,
    pendingActionLabel: input.pendingActionLabel,
  };
}

export function shouldConfirmBeforeExit(
  activeTurnCount: number,
  action: 'quit' | 'quit_and_stop_strata' | 'restart',
): { title: string; message: string } | null {
  if (activeTurnCount <= 0) return null;
  const verb = action === 'restart' ? 'Restart' : 'Quit';
  const turnsLabel = activeTurnCount === 1 ? '1 active turn' : `${activeTurnCount} active turns`;
  const extra =
    action === 'quit_and_stop_strata'
      ? ' Stopping Strata will also interrupt any local inference requests.'
      : '';
  return {
    title: `${verb} AgentMesh Runner?`,
    message: `There ${activeTurnCount === 1 ? 'is' : 'are'} ${turnsLabel} currently running on this runner. ${verb}ing now will interrupt ${activeTurnCount === 1 ? 'it' : 'them'}.${extra}\n\nContinue?`,
  };
}
