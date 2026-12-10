import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Cpu, Server } from 'lucide-react';
import { apiClient } from '../api/client';
import type {
  CreateRunnerTokenResponse,
  RunnerDto,
  RunnerReleaseInfo,
  RunnerTokenDto,
  StrataControlAction,
  StrataControlInput,
  StrataInstanceDto,
  StrataRequestRecord,
  StrataTelemetrySample,
  TriggerRunnerUpdateInput,
  UpdateRunnerStrataConfigInput,
} from '../api/types';
import { RunnersPanel, type RunnerTokenOverridesPatch as RunnersPatch } from './RunnersPanel';
import { StrataFleetOverview } from './StrataFleetOverview';
import { StrataMonitorDetail } from './StrataMonitorDetail';

export interface FleetViewProps {
  runners?: RunnerDto[];
  latestRunnerRelease?: RunnerReleaseInfo | null;
  onToggleRunnerAccepting?: (runnerId: string, acceptingWork: boolean) => Promise<void>;
  onTriggerRunnerUpdate?: (runnerId: string, opts?: TriggerRunnerUpdateInput) => Promise<void>;
  onControlRunnerStrata?: (runnerId: string, input: StrataControlInput) => Promise<void>;
  onUpdateRunnerStrataConfig?: (
    runnerId: string,
    input: UpdateRunnerStrataConfigInput,
  ) => Promise<void>;
  onRefreshRunners?: () => Promise<void>;
  runnerTokens?: RunnerTokenDto[];
  onCreateRunnerToken?: (name: string) => Promise<CreateRunnerTokenResponse>;
  onUpdateRunnerToken?: (id: string, input: RunnersPatch) => Promise<RunnerTokenDto>;
  onDeleteRunnerToken?: (id: string) => Promise<void>;
}

type FleetTab = 'strata' | 'runners';

const POLL_INTERVAL_MS = 5_000;
const MAX_SAMPLES_KEPT = 450;

function instanceKey(runnerId: string, instanceId: string): string {
  return `${runnerId}|${instanceId}`;
}

/**
 * Polls the Strata fleet instance list and subscribes to the live telemetry
 * SSE stream while mounted (high-frequency runner sampling only runs while
 * at least one viewer is connected).
 */
export function useStrataFleet(enabled: boolean) {
  const [instances, setInstances] = useState<StrataInstanceDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [samplesByKey, setSamplesByKey] = useState<Map<string, StrataTelemetrySample[]>>(
    () => new Map(),
  );
  const [latestRequests, setLatestRequests] = useState<StrataRequestRecord[]>([]);
  const streamRef = useRef<EventSource | null>(null);

  const refresh = useCallback(async (): Promise<StrataInstanceDto[]> => {
    try {
      const next = await apiClient.listStrataInstances();
      setInstances(next);
      setError(null);
      return next;
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load Strata fleet');
      return [];
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    void (async () => {
      const fetched = await refresh();
      // Seed sparklines from persisted server-side snapshots for running instances.
      for (const instance of fetched.filter((entry) => entry.state === 'running')) {
        try {
          const snapshot = await apiClient.getStrataMetrics(
            instance.runnerId,
            instance.instanceId,
          );
          if (cancelled) return;
          if (snapshot.samples.length > 0 || snapshot.requests.length > 0) {
            setSamplesByKey((prev) => {
              const next = new Map(prev);
              next.set(instanceKey(instance.runnerId, instance.instanceId), snapshot.samples);
              return next;
            });
            setLatestRequests((prev) =>
              [...prev, ...snapshot.requests]
                .slice(-200)
                .sort((a, b) => a.startedAt.localeCompare(b.startedAt)),
            );
          }
        } catch {
          // metrics are best-effort
        }
      }
    })();
    const timer = setInterval(() => void refresh(), POLL_INTERVAL_MS);

    let source: EventSource | null = null;
    try {
      source = new EventSource(apiClient.buildStrataStreamUrl());
      streamRef.current = source;
      source.addEventListener('sample', (event) => {
        try {
          const parsed = JSON.parse((event as MessageEvent).data) as {
            runnerId: string;
            instanceId: string;
            sample: StrataTelemetrySample;
          };
          setSamplesByKey((prev) => {
            const next = new Map(prev);
            const key = instanceKey(parsed.runnerId, parsed.instanceId);
            const list = [...(next.get(key) ?? []), parsed.sample];
            if (list.length > MAX_SAMPLES_KEPT) {
              list.splice(0, list.length - MAX_SAMPLES_KEPT);
            }
            next.set(key, list);
            return next;
          });
        } catch {
          // ignore malformed frames
        }
      });
      source.addEventListener('request', (event) => {
        try {
          const parsed = JSON.parse((event as MessageEvent).data) as {
            record: StrataRequestRecord;
          };
          setLatestRequests((prev) => [...prev, parsed.record].slice(-200));
        } catch {
          // ignore malformed frames
        }
      });
    } catch {
      // SSE unavailable; polling still keeps the overview fresh
    }

    return () => {
      cancelled = true;
      clearInterval(timer);
      source?.close();
      streamRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, refresh]);

  const samplesFor = useCallback(
    (runnerId: string, instanceId: string) =>
      samplesByKey.get(instanceKey(runnerId, instanceId)) ?? [],
    [samplesByKey],
  );
  const latestSampleFor = useCallback(
    (runnerId: string, instanceId: string) => {
      const list = samplesByKey.get(instanceKey(runnerId, instanceId));
      return list && list.length > 0 ? list[list.length - 1] : undefined;
    },
    [samplesByKey],
  );
  const latestRequestFor = useCallback(
    (runnerId: string, instanceId: string) => {
      for (let i = latestRequests.length - 1; i >= 0; i -= 1) {
        const record = latestRequests[i];
        if (record && record.runnerId === runnerId && record.instanceId === instanceId) {
          return record;
        }
      }
      return undefined;
    },
    [latestRequests],
  );

  const refreshInstances = useCallback(async (): Promise<void> => {
    await refresh();
  }, [refresh]);

  return {
    instances,
    loading,
    error,
    samplesFor,
    latestSampleFor,
    latestRequestFor,
    requests: latestRequests,
    refresh: refreshInstances,
  };
}

export function FleetView({
  runners = [],
  latestRunnerRelease,
  onToggleRunnerAccepting,
  onTriggerRunnerUpdate,
  onControlRunnerStrata,
  onUpdateRunnerStrataConfig,
  onRefreshRunners,
  runnerTokens,
  onCreateRunnerToken,
  onUpdateRunnerToken,
  onDeleteRunnerToken,
}: FleetViewProps) {
  const [tab, setTab] = useState<FleetTab>('strata');
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const fleet = useStrataFleet(tab === 'strata');

  const selected = useMemo(
    () =>
      selectedKey
        ? fleet.instances.find((instance) => instanceKey(instance.runnerId, instance.instanceId) === selectedKey) ??
          null
        : null,
    [selectedKey, fleet.instances],
  );

  const handleControlInstance = useCallback(
    async (runnerId: string, instanceId: string, action: StrataControlAction) => {
      if (!onControlRunnerStrata) return;
      await onControlRunnerStrata(runnerId, { action, instanceId });
    },
    [onControlRunnerStrata],
  );

  const handleUpdateInstanceConfig = useCallback(
    async (runnerId: string, instanceId: string, input: UpdateRunnerStrataConfigInput) => {
      if (!onUpdateRunnerStrataConfig) return;
      await onUpdateRunnerStrataConfig(runnerId, { ...input, instanceId });
    },
    [onUpdateRunnerStrataConfig],
  );

  const tabButton = (value: FleetTab, label: string, icon: React.ReactNode) => (
    <button
      type="button"
      onClick={() => setTab(value)}
      className={`inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-medium transition ${
        tab === value
          ? 'border-cyan-500/50 bg-cyan-500/15 text-cyan-400'
          : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
      }`}
    >
      {icon}
      {label}
    </button>
  );

  return (
    <div className="mx-auto w-full max-w-6xl space-y-4 p-3 sm:p-4">
      <div className="flex flex-wrap items-center gap-2">
        {tabButton('strata', 'Strata', <Cpu className="h-3.5 w-3.5" />)}
        {tabButton('runners', 'Runners', <Server className="h-3.5 w-3.5" />)}
      </div>

      {tab === 'strata' ? (
        selected ? (
          <StrataMonitorDetail
            instance={selected}
            samples={fleet.samplesFor(selected.runnerId, selected.instanceId)}
            requests={fleet.requests.filter(
              (record) =>
                record.runnerId === selected.runnerId &&
                record.instanceId === selected.instanceId,
            )}
            onControl={handleControlInstance}
            onUpdateConfig={handleUpdateInstanceConfig}
            onBack={() => setSelectedKey(null)}
            onRefresh={fleet.refresh}
          />
        ) : (
          <StrataFleetOverview
            instances={fleet.instances}
            loading={fleet.loading}
            error={fleet.error}
            latestSampleFor={fleet.latestSampleFor}
            latestRequestFor={fleet.latestRequestFor}
            onControl={handleControlInstance}
            onUpdateConfig={handleUpdateInstanceConfig}
            onSelect={(instance) =>
              setSelectedKey(instanceKey(instance.runnerId, instance.instanceId))
            }
            onRefresh={fleet.refresh}
          />
        )
      ) : (
        <RunnersPanel
          runners={runners}
          latestRelease={latestRunnerRelease}
          onToggleAccepting={onToggleRunnerAccepting}
          onTriggerRunnerUpdate={onTriggerRunnerUpdate}
          onControlRunnerStrata={onControlRunnerStrata}
          onUpdateRunnerStrataConfig={onUpdateRunnerStrataConfig}
          onRefresh={onRefreshRunners}
          runnerTokens={runnerTokens}
          onCreateRunnerToken={onCreateRunnerToken}
          onUpdateRunnerToken={onUpdateRunnerToken}
          onDeleteRunnerToken={onDeleteRunnerToken}
        />
      )}
    </div>
  );
}
