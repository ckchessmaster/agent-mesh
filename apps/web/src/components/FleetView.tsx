import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Cpu } from 'lucide-react';
import { apiClient } from '../api/client';
import type {
  ClearMemoryResult,
  CreateRunnerTokenResponse,
  FleetHarnessSyncResponse,
  RunnerDto,
  RunnerReleaseInfo,
  RunnerStartupStatus,
  RunnerTokenDto,
  StrataControlAction,
  StrataControlInput,
  StrataInstallJobStatus,
  StrataInstanceDto,
  StrataRequestRecord,
  StrataTelemetrySample,
  TriggerHarnessSyncInput,
  TriggerHarnessSyncResponse,
  TriggerRunnerUpdateInput,
  UpdateRunnerStrataConfigInput,
} from '../api/types';
import { RunnersPanel, type RunnerTokenOverridesPatch as RunnersPatch } from './RunnersPanel';
import { StrataFleetOverview } from './StrataFleetOverview';
import { StrataMonitorDetail } from './StrataMonitorDetail';

export interface FleetViewProps {
  runners?: RunnerDto[];
  bootingRunners?: RunnerStartupStatus[];
  latestRunnerRelease?: RunnerReleaseInfo | null;
  onToggleRunnerAccepting?: (runnerId: string, acceptingWork: boolean) => Promise<void>;
  onUpdateRunnerConcurrency?: (
    runnerId: string,
    maxConcurrentTurns: number | null,
  ) => Promise<void>;
  onTriggerRunnerUpdate?: (runnerId: string, opts?: TriggerRunnerUpdateInput) => Promise<void>;
  onControlRunnerStrata?: (runnerId: string, input: StrataControlInput) => Promise<void>;
  onUpdateRunnerStrataConfig?: (
    runnerId: string,
    input: UpdateRunnerStrataConfigInput,
  ) => Promise<void>;
  onRefreshRunners?: () => Promise<void>;
  onClearRunnerMemory?: (runnerId: string) => Promise<ClearMemoryResult | void>;
  onSyncRunnerHarnesses?: (
    runnerId: string,
    input?: TriggerHarnessSyncInput,
  ) => Promise<TriggerHarnessSyncResponse | void>;
  onSyncAllRunnersHarnesses?: (
    input?: TriggerHarnessSyncInput,
  ) => Promise<FleetHarnessSyncResponse | void>;
  runnerTokens?: RunnerTokenDto[];
  onCreateRunnerToken?: (
    name: string,
    options?: { agentExecution?: boolean | null; gpuInference?: boolean | null },
  ) => Promise<CreateRunnerTokenResponse>;
  onUpdateRunnerToken?: (id: string, input: RunnersPatch) => Promise<RunnerTokenDto>;
  onDeleteRunnerToken?: (id: string) => Promise<void>;
}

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
  const [jobsByKey, setJobsByKey] = useState<Map<string, StrataInstallJobStatus>>(() => new Map());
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
      source.addEventListener('job_progress', (event) => {
        try {
          const parsed = JSON.parse((event as MessageEvent).data) as {
            runnerId: string;
            instanceId: string;
            job: StrataInstallJobStatus;
          };
          setJobsByKey((prev) => {
            const next = new Map(prev);
            next.set(instanceKey(parsed.runnerId, parsed.instanceId), parsed.job);
            return next;
          });
          if (parsed.job.state !== 'running') {
            void refresh();
          }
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

  const mergedInstances = useMemo(
    () =>
      instances.map((instance) => {
        const liveJob = jobsByKey.get(instanceKey(instance.runnerId, instance.instanceId));
        return liveJob ? { ...instance, activeJob: liveJob } : instance;
      }),
    [instances, jobsByKey],
  );

  return {
    instances: mergedInstances,
    loading,
    error,
    samplesFor,
    latestSampleFor,
    latestRequestFor,
    jobFor: (runnerId: string, instanceId: string) =>
      jobsByKey.get(instanceKey(runnerId, instanceId)) ?? null,
    requests: latestRequests,
    refresh: refreshInstances,
  };
}

export function FleetView({
  runners = [],
  bootingRunners = [],
  latestRunnerRelease,
  onToggleRunnerAccepting,
  onUpdateRunnerConcurrency,
  onTriggerRunnerUpdate,
  onControlRunnerStrata,
  onUpdateRunnerStrataConfig,
  onRefreshRunners,
  onClearRunnerMemory,
  onSyncRunnerHarnesses,
  onSyncAllRunnersHarnesses,
  runnerTokens,
  onCreateRunnerToken,
  onUpdateRunnerToken,
  onDeleteRunnerToken,
}: FleetViewProps) {
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const fleet = useStrataFleet(true);

  const visibleInstances = useMemo(
    () =>
      fleet.instances.filter(
        (instance) => instance.installed || instance.gpuEligible,
      ),
    [fleet.instances],
  );

  const selected = useMemo(
    () =>
      selectedKey
        ? visibleInstances.find(
            (instance) => instanceKey(instance.runnerId, instance.instanceId) === selectedKey,
          ) ?? null
        : null,
    [selectedKey, visibleInstances],
  );

  const handleControlInstance = useCallback(
    async (
      runnerId: string,
      instanceId: string,
      action: StrataControlAction,
      opts?: { model?: string; force?: boolean },
    ) => {
      if (!onControlRunnerStrata) return;
      await onControlRunnerStrata(runnerId, {
        action,
        instanceId,
        ...(opts?.model ? { model: opts.model } : {}),
        ...(opts?.force !== undefined ? { force: opts.force } : {}),
      });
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

  if (selected) {
    return (
      <div className="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain">
        <div className="mx-auto w-full max-w-6xl space-y-4 p-3 sm:p-4">
          <StrataMonitorDetail
            instance={selected}
            allInstances={fleet.instances}
            samples={fleet.samplesFor(selected.runnerId, selected.instanceId)}
            requests={fleet.requests.filter(
              (record) =>
                record.runnerId === selected.runnerId &&
                record.instanceId === selected.instanceId,
            )}
            activeJob={fleet.jobFor(selected.runnerId, selected.instanceId)}
            onControl={handleControlInstance}
            onUpdateConfig={handleUpdateInstanceConfig}
            onBack={() => setSelectedKey(null)}
            onRefresh={fleet.refresh}
            onClearMemory={onClearRunnerMemory}
          />
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain">
      <div className="mx-auto w-full max-w-6xl space-y-6 p-3 sm:p-4">
      {(visibleInstances.length > 0 || fleet.error) && (
        <section aria-label="PolyStrata Local LLM Fleet" className="space-y-3">
          <div className="flex items-center gap-2">
            <Cpu className="h-4 w-4 text-cyan-700 dark:text-cyan-400" />
            <h2 className="text-sm font-semibold text-[var(--text-primary)]">
              PolyStrata Local LLM
            </h2>
          </div>
          <StrataFleetOverview
            instances={visibleInstances}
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
            onClearMemory={onClearRunnerMemory}
          />
        </section>
      )}

      <RunnersPanel
        runners={runners}
        bootingRunners={bootingRunners}
        latestRelease={latestRunnerRelease}
        onToggleAccepting={onToggleRunnerAccepting}
        onUpdateConcurrency={onUpdateRunnerConcurrency}
        onTriggerRunnerUpdate={onTriggerRunnerUpdate}
        onRefresh={onRefreshRunners}
        onClearMemory={onClearRunnerMemory}
        onSyncRunnerHarnesses={onSyncRunnerHarnesses}
        onSyncAllRunnersHarnesses={onSyncAllRunnersHarnesses}
        runnerTokens={runnerTokens}
        onCreateRunnerToken={onCreateRunnerToken}
        onUpdateRunnerToken={onUpdateRunnerToken}
        onDeleteRunnerToken={onDeleteRunnerToken}
      />
      </div>
    </div>
  );
}
