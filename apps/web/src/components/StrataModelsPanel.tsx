import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowRightLeft,
  CheckCircle2,
  Download,
  FolderOpen,
  Loader2,
  Play,
  RefreshCw,
  Trash2,
  XCircle,
} from 'lucide-react';
import { apiClient } from '../api/client';
import type {
  StrataCatalogFamily,
  StrataCatalogModel,
  StrataCatalogResponse,
  StrataInstallJobStatus,
  StrataInstanceDto,
} from '../api/types';

export interface StrataModelsPanelProps {
  instance: StrataInstanceDto;
  allInstances?: StrataInstanceDto[];
  activeJob?: StrataInstallJobStatus | null;
  onSwitchModel: (model: string) => Promise<void>;
  onRefresh: () => Promise<void>;
}

const CONTEXT_OPTIONS: Array<{ label: string; tokens: number }> = [
  { label: '8k', tokens: 8_192 },
  { label: '32k', tokens: 32_768 },
  { label: '64k', tokens: 65_536 },
  { label: '128k', tokens: 131_072 },
  { label: '256k', tokens: 262_144 },
  { label: '512k', tokens: 524_288 },
];

export function formatBytesCompact(bytes: number | null | undefined): string {
  if (bytes == null || !Number.isFinite(bytes)) return '0 B';
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${Math.round(bytes)} B`;
}

export function StrataModelsPanel({
  instance,
  allInstances = [],
  activeJob: externalJob,
  onSwitchModel,
  onRefresh,
}: StrataModelsPanelProps) {
  const [catalog, setCatalog] = useState<StrataCatalogResponse | null>(null);
  const [loadingCatalog, setLoadingCatalog] = useState(false);
  const [catalogError, setCatalogError] = useState<string | null>(null);

  const [selectedFamilyId, setSelectedFamilyId] = useState('');
  const [selectedModelId, setSelectedModelId] = useState('');
  const [contextTokens, setContextTokens] = useState<number>(131_072);
  const [vision, setVision] = useState<'' | 'yes' | 'no' | 'gpu' | 'cpu'>('');
  const [dataDir, setDataDir] = useState<string>(instance.dataDir ?? '');

  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [confirmRemoveModel, setConfirmRemoveModel] = useState<string | null>(null);
  const [deleteFilesOnRemove, setDeleteFilesOnRemove] = useState(false);

  const peerSources = useMemo(() => {
    const out: Array<{
      key: string;
      runnerId: string;
      instanceId: string;
      hostname: string;
      model: string;
    }> = [];
    for (const peer of allInstances) {
      if (peer.runnerId === instance.runnerId) continue;
      if (!peer.installed || peer.installedModels.length === 0) continue;
      for (const m of peer.installedModels) {
        if (!m.ready) continue;
        out.push({
          key: `${peer.runnerId}|${peer.instanceId}|${m.id}`,
          runnerId: peer.runnerId,
          instanceId: peer.instanceId,
          hostname: peer.hostname,
          model: m.id,
        });
      }
    }
    return out;
  }, [allInstances, instance.runnerId]);

  const [selectedPeerKey, setSelectedPeerKey] = useState('');
  const selectedPeer = useMemo(
    () => peerSources.find((p) => p.key === selectedPeerKey) ?? peerSources[0],
    [peerSources, selectedPeerKey],
  );

  const job = externalJob ?? instance.activeJob ?? null;
  const isJobRunning = job?.state === 'running';

  const loadCatalog = useCallback(async () => {
    if (!instance.installed) return;
    setLoadingCatalog(true);
    setCatalogError(null);
    try {
      const res = await apiClient.getStrataCatalog(instance.runnerId, instance.instanceId);
      setCatalog(res);
      if (!res.ok && res.error) {
        setCatalogError(res.error);
      }
      if (!dataDir && (res.defaultDataDir || instance.dataDir)) {
        setDataDir(instance.dataDir ?? res.defaultDataDir ?? '');
      }
      if (res.families.length > 0 && !selectedFamilyId) {
        const firstFam = res.families[0]!;
        setSelectedFamilyId(firstFam.id);
        if (firstFam.models.length > 0) {
          setSelectedModelId(firstFam.models[0]!.id);
        }
      }
    } catch (err) {
      setCatalogError(err instanceof Error ? err.message : 'Failed to load PolyStrata model catalog');
    } finally {
      setLoadingCatalog(false);
    }
  }, [dataDir, instance.dataDir, instance.installed, instance.instanceId, instance.runnerId, selectedFamilyId]);

  useEffect(() => {
    void loadCatalog();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [instance.runnerId, instance.instanceId, instance.installed]);

  const selectedFamily: StrataCatalogFamily | undefined = useMemo(
    () => catalog?.families.find((f) => f.id === selectedFamilyId) ?? catalog?.families[0],
    [catalog, selectedFamilyId],
  );

  const familyModels: StrataCatalogModel[] = useMemo(
    () => selectedFamily?.models ?? [],
    [selectedFamily],
  );

  const selectedModelMeta: StrataCatalogModel | undefined = useMemo(
    () => familyModels.find((m) => m.id === selectedModelId) ?? familyModels[0],
    [familyModels, selectedModelId],
  );

  const handleInstall = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedFamily || !selectedModelMeta) return;
    setActionError(null);
    setBusyAction('install');
    try {
      await apiClient.installStrataModel(instance.runnerId, instance.instanceId, {
        family: selectedFamily.id,
        model: selectedModelMeta.id,
        contextTokens,
        ...(vision ? { vision } : {}),
        ...(dataDir.trim() ? { dataDir: dataDir.trim() } : {}),
      });
      await onRefresh();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to start model install');
    } finally {
      setBusyAction(null);
    }
  };

  const handlePull = async () => {
    if (!selectedPeer) return;
    setActionError(null);
    setBusyAction('pull');
    try {
      await apiClient.pullStrataModel(instance.runnerId, instance.instanceId, {
        sourceRunnerId: selectedPeer.runnerId,
        sourceInstanceId: selectedPeer.instanceId,
        model: selectedPeer.model,
        ...(dataDir.trim() ? { targetDataDir: dataDir.trim() } : {}),
      });
      await onRefresh();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to start LAN model transfer');
    } finally {
      setBusyAction(null);
    }
  };

  const handleRemove = async (model: string) => {
    setActionError(null);
    setBusyAction(`remove:${model}`);
    try {
      await apiClient.removeStrataModel(
        instance.runnerId,
        instance.instanceId,
        model,
        deleteFilesOnRemove,
      );
      setConfirmRemoveModel(null);
      setDeleteFilesOnRemove(false);
      await onRefresh();
      await loadCatalog();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : `Failed to remove ${model}`);
    } finally {
      setBusyAction(null);
    }
  };

  const handleCancelJob = async () => {
    setActionError(null);
    setBusyAction('cancel');
    try {
      await apiClient.cancelStrataJob(instance.runnerId, instance.instanceId, job?.jobId);
      await onRefresh();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to cancel job');
    } finally {
      setBusyAction(null);
    }
  };

  const progressPct =
    job?.doneBytes != null && job?.totalBytes && job.totalBytes > 0
      ? Math.min(100, Math.round((job.doneBytes / job.totalBytes) * 100))
      : null;

  return (
    <div className="space-y-4 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-xs font-semibold uppercase tracking-wide text-[var(--text-muted)]">
            Installed Models ({instance.installedModels.length})
          </h3>
          <p className="text-[11px] text-[var(--text-secondary)]">
            Switch loaded models live or install/remove PolyStrata models on this host.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void loadCatalog()}
          disabled={loadingCatalog || !instance.installed}
          className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-45"
        >
          <RefreshCw className={`h-3 w-3 ${loadingCatalog ? 'animate-spin' : ''}`} />
          Refresh catalog
        </button>
      </div>

      {isJobRunning && job && (
        <div className="space-y-2 rounded-xl border border-indigo-600/35 dark:border-indigo-500/35 bg-indigo-500/10 p-3 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 font-semibold text-indigo-700 dark:text-indigo-300">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              <span>{job.stepTitle ?? job.kind}</span>
              {job.model && <span className="font-mono text-[11px]">({job.model})</span>}
            </div>
            <button
              type="button"
              onClick={() => void handleCancelJob()}
              disabled={busyAction === 'cancel'}
              className="inline-flex items-center gap-1 rounded-lg border border-rose-600/40 bg-rose-500/15 px-2 py-0.5 text-[11px] font-semibold text-rose-700 dark:text-rose-300 hover:bg-rose-500/25"
            >
              <XCircle className="h-3 w-3" />
              Cancel
            </button>
          </div>
          {(job.progressLabel || job.message) && (
            <div className="flex items-center justify-between gap-2 text-[11px] text-[var(--text-secondary)]">
              <span className="truncate">{job.progressLabel ?? job.message}</span>
              {job.doneBytes != null && job.totalBytes ? (
                <span className="shrink-0 font-mono">
                  {formatBytesCompact(job.doneBytes)} / {formatBytesCompact(job.totalBytes)} ({progressPct}%)
                </span>
              ) : null}
            </div>
          )}
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-elevated)]">
            <div
              className="h-full rounded-full bg-indigo-500 transition-all duration-300"
              style={{ width: `${progressPct ?? 15}%` }}
            />
          </div>
        </div>
      )}

      {job?.state === 'failed' && (
        <div className="space-y-1 rounded-xl border border-rose-600/35 dark:border-rose-500/35 bg-rose-500/10 p-3 text-xs text-rose-700 dark:text-rose-300">
          <div className="flex items-center gap-1.5 font-semibold">
            <XCircle className="h-3.5 w-3.5 shrink-0" />
            <span>
              {job.stepTitle ?? (job.kind === 'install_model' ? 'Model install failed' : 'Job failed')}
              {job.model ? ` (${job.model})` : ''}
            </span>
          </div>
          <div className="break-words text-[11px]">{job.error ?? job.message ?? 'Unknown error'}</div>
          {job.hint && (
            <div className="text-[11px] text-[var(--text-secondary)]">{job.hint}</div>
          )}
        </div>
      )}

      {instance.installedModels.length === 0 ? (
        <div className="rounded-xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 px-3 py-4 text-center text-xs text-[var(--text-muted)]">
          No models installed yet. Use the installer below to download and configure a PolyStrata model.
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-[var(--border-subtle)] text-[10px] uppercase text-[var(--text-muted)]">
              <tr>
                <th className="py-1.5 pr-3 font-medium">Model</th>
                <th className="py-1.5 pr-3 font-medium">Family / Quant</th>
                <th className="py-1.5 pr-3 font-medium">Context</th>
                <th className="py-1.5 pr-3 font-medium">Status</th>
                <th className="py-1.5 text-right font-medium">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--border-subtle)]">
              {instance.installedModels.map((model) => {
                const isConfirming = confirmRemoveModel === model.id;
                const isRemoving = busyAction === `remove:${model.id}`;
                return (
                  <tr key={model.id} className="text-[var(--text-secondary)]">
                    <td className="py-2 pr-3 font-mono text-[11px] font-semibold text-[var(--text-primary)]">
                      {model.id}
                      {model.vision && (
                        <span className="ml-1.5 rounded border border-violet-500/30 bg-violet-500/10 px-1 py-0.5 text-[9px] font-sans text-violet-700 dark:text-violet-300">
                          vision
                        </span>
                      )}
                    </td>
                    <td className="py-2 pr-3 text-[11px]">
                      {[model.family, model.size].filter(Boolean).join(' · ') || '—'}
                    </td>
                    <td className="py-2 pr-3 font-mono text-[11px]">
                      {model.contextTokens ? `${Math.round(model.contextTokens / 1024)}k` : '—'}
                    </td>
                    <td className="py-2 pr-3">
                      {model.active ? (
                        <span className="inline-flex items-center gap-1 rounded-full border border-emerald-600/40 bg-emerald-500/15 px-2 py-0.5 text-[10px] font-semibold text-emerald-700 dark:text-emerald-300">
                          <CheckCircle2 className="h-2.5 w-2.5" /> Loaded
                        </span>
                      ) : model.ready ? (
                        <span className="rounded-full border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2 py-0.5 text-[10px]">
                          Ready
                        </span>
                      ) : (
                        <span className="rounded-full border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 text-[10px] text-amber-800 dark:text-amber-300">
                          Incomplete
                        </span>
                      )}
                    </td>
                    <td className="py-2 text-right">
                      {isConfirming ? (
                        <div className="inline-flex flex-wrap items-center justify-end gap-2">
                          <label className="inline-flex items-center gap-1 text-[10px] text-[var(--text-secondary)]">
                            <input
                              type="checkbox"
                              checked={deleteFilesOnRemove}
                              onChange={(e) => setDeleteFilesOnRemove(e.target.checked)}
                            />
                            Delete files
                          </label>
                          <button
                            type="button"
                            disabled={isRemoving}
                            onClick={() => void handleRemove(model.id)}
                            className="rounded-md bg-rose-600 px-2 py-0.5 text-[10px] font-semibold text-white hover:bg-rose-500"
                          >
                            {isRemoving ? 'Removing…' : 'Confirm'}
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setConfirmRemoveModel(null);
                              setDeleteFilesOnRemove(false);
                            }}
                            className="rounded-md border border-[var(--border-strong)] px-2 py-0.5 text-[10px]"
                          >
                            Cancel
                          </button>
                        </div>
                      ) : (
                        <div className="inline-flex items-center gap-1.5">
                          <button
                            type="button"
                            disabled={model.active || busyAction !== null}
                            onClick={() => void onSwitchModel(model.id)}
                            className="inline-flex items-center gap-1 rounded-lg border border-emerald-600/40 bg-emerald-500/10 px-2 py-1 text-[10px] font-semibold text-emerald-700 dark:text-emerald-300 hover:bg-emerald-500/20 disabled:opacity-40"
                          >
                            <Play className="h-2.5 w-2.5" /> Load
                          </button>
                          <button
                            type="button"
                            disabled={busyAction !== null}
                            onClick={() => setConfirmRemoveModel(model.id)}
                            className="inline-flex items-center gap-1 rounded-lg border border-rose-600/35 bg-rose-500/10 px-2 py-1 text-[10px] font-semibold text-rose-700 dark:text-rose-300 hover:bg-rose-500/20 disabled:opacity-40"
                          >
                            <Trash2 className="h-2.5 w-2.5" /> Remove
                          </button>
                        </div>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {instance.installed && (
        <form
          onSubmit={(e) => void handleInstall(e)}
          className="space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 p-3 text-xs"
        >
          <div className="flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
            <Download className="h-3.5 w-3.5 text-cyan-600 dark:text-cyan-400" />
            Install Model from PolyStrata Catalog
          </div>

          {catalogError && (
            <div className="rounded-lg border border-amber-500/35 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-800 dark:text-amber-300">
              {catalogError}
            </div>
          )}

          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
            <label className="space-y-1 text-[11px]">
              <span className="font-medium text-[var(--text-secondary)]">Model Family</span>
              <select
                aria-label="Model Family"
                value={selectedFamily?.id ?? ''}
                disabled={isJobRunning || !catalog?.families.length}
                onChange={(e) => {
                  const fam = catalog?.families.find((f) => f.id === e.target.value);
                  setSelectedFamilyId(e.target.value);
                  setSelectedModelId(fam?.models[0]?.id ?? '');
                }}
                className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-1.5 text-xs text-[var(--text-primary)]"
              >
                {(catalog?.families ?? []).map((fam) => (
                  <option key={fam.id} value={fam.id}>
                    {fam.name}
                  </option>
                ))}
              </select>
            </label>

            <label className="space-y-1 text-[11px]">
              <span className="font-medium text-[var(--text-secondary)]">Quantization / Variant</span>
              <select
                aria-label="Quantization"
                value={selectedModelMeta?.id ?? ''}
                disabled={isJobRunning || familyModels.length === 0}
                onChange={(e) => setSelectedModelId(e.target.value)}
                className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-1.5 text-xs text-[var(--text-primary)]"
              >
                {familyModels.map((m) => {
                  const stats = [
                    m.downloadGb != null ? `${m.downloadGb} GB` : null,
                    m.ramGb != null ? `${m.ramGb} GB RAM` : null,
                  ]
                    .filter(Boolean)
                    .join(' · ');
                  return (
                    <option key={m.id} value={m.id}>
                      {m.label ?? m.id}
                      {stats ? ` (${stats})` : ''}
                    </option>
                  );
                })}
              </select>
            </label>

            <label className="space-y-1 text-[11px]">
              <span className="font-medium text-[var(--text-secondary)]">Context Window</span>
              <select
                aria-label="Install Context Window"
                value={String(contextTokens)}
                disabled={isJobRunning}
                onChange={(e) => setContextTokens(Number(e.target.value))}
                className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-1.5 text-xs text-[var(--text-primary)]"
              >
                {CONTEXT_OPTIONS.map((opt) => (
                  <option key={opt.tokens} value={opt.tokens}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </label>

            <label className="space-y-1 text-[11px]">
              <span className="font-medium text-[var(--text-secondary)]">Vision Mode</span>
              <select
                aria-label="Vision Mode"
                value={vision}
                disabled={isJobRunning}
                onChange={(e) => setVision(e.target.value as '' | 'yes' | 'no' | 'gpu' | 'cpu')}
                className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-1.5 text-xs text-[var(--text-primary)]"
              >
                <option value="">Auto (Vision On)</option>
                <option value="gpu">GPU</option>
                <option value="cpu">CPU</option>
                <option value="no">Off</option>
              </select>
            </label>
          </div>

          <div className="space-y-1 text-[11px]">
            <label className="block space-y-1">
              <span className="inline-flex items-center gap-1 font-medium text-[var(--text-secondary)]">
                <FolderOpen className="h-3 w-3" /> Model Data Directory
              </span>
              <input
                type="text"
                aria-label="Model Data Directory"
                value={dataDir}
                disabled={isJobRunning}
                onChange={(e) => setDataDir(e.target.value)}
                placeholder="e.g. E:\AI\LLM\PolyStrata-data"
                className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)]"
              />
            </label>
            {catalog && catalog.diskFreeByPath.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5 text-[10px] text-[var(--text-muted)]">
                <span>Disk free:</span>
                {catalog.diskFreeByPath.map((entry) => (
                  <button
                    key={entry.path}
                    type="button"
                    onClick={() => {
                      if (/^[A-Za-z]:\\$/.test(entry.path)) {
                        setDataDir(`${entry.path}AI\\LLM\\PolyStrata-data`);
                      } else {
                        setDataDir(entry.path);
                      }
                    }}
                    className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10px] hover:border-cyan-500/40"
                  >
                    {entry.path} ({(entry.freeMb / 1024).toFixed(0)} GB free)
                  </button>
                ))}
              </div>
            )}
          </div>

          {actionError && (
            <div className="rounded-lg border border-rose-500/35 bg-rose-500/10 px-2.5 py-1.5 text-[11px] text-rose-700 dark:text-rose-300">
              {actionError}
            </div>
          )}

          <div className="flex justify-end">
            <button
              type="submit"
              disabled={isJobRunning || busyAction !== null || !selectedFamily || !selectedModelMeta}
              className="inline-flex items-center gap-1.5 rounded-lg bg-cyan-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-cyan-500 disabled:opacity-45"
            >
              {busyAction === 'install' ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Download className="h-3.5 w-3.5" />
              )}
              Install Model
            </button>
          </div>
        </form>
      )}

      {instance.installed && peerSources.length > 0 && (
        <div className="space-y-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 p-3 text-xs">
          <div className="flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
            <ArrowRightLeft className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
            Copy Model from Another Runner (LAN)
          </div>
          <p className="text-[11px] text-[var(--text-secondary)]">
            Stream an already-installed model directly over your local network into{' '}
            <span className="font-mono text-[var(--text-primary)]">
              {dataDir.trim() || instance.dataDir || 'default data directory'}
            </span>
            .
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label="Copy Model from Runner"
              value={selectedPeer?.key ?? ''}
              disabled={isJobRunning || busyAction !== null}
              onChange={(e) => setSelectedPeerKey(e.target.value)}
              className="min-w-[240px] flex-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)]"
            >
              {peerSources.map((peer) => (
                <option key={peer.key} value={peer.key}>
                  {peer.hostname}: {peer.model}
                </option>
              ))}
            </select>
            <button
              type="button"
              disabled={isJobRunning || busyAction !== null || !selectedPeer}
              onClick={() => void handlePull()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-45"
            >
              {busyAction === 'pull' ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <ArrowRightLeft className="h-3.5 w-3.5" />
              )}
              Copy from Runner
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
