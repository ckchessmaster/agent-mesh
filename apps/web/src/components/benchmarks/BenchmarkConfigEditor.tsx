import { useEffect, useMemo, useState } from 'react';
import {
  BUILTIN_BENCHMARK_PRESETS,
  makeFleetStrataProviderId,
  parseFleetStrataProviderId,
} from '@agentmesh/shared';
import { Play, Plus, Save, Sparkles, Trash2 } from 'lucide-react';
import { apiClient } from '../../api/client';
import { ModelSelectorDropdown } from '../ModelSelectorDropdown';
import type {
  AgenticConfig,
  AgenticPrompt,
  BenchmarkMode,
  BenchmarkPreset,
  BenchmarkRubricCriterion,
  BenchmarkSuiteDto,
  BenchmarkTarget,
  CreateBenchmarkRunInput,
  CreateBenchmarkSuiteInput,
  DiscoveredModel,
  InferenceConfig,
  InferencePrompt,
  JudgeConfig,
  ProviderAccountDto,
  RepoDto,
  RunnerDto,
  RunnerStrataInstanceStatus,
} from '../../api/types';

export interface BenchmarkConfigEditorProps {
  providers: ProviderAccountDto[];
  repos: RepoDto[];
  runners: RunnerDto[];
  initialSuite?: BenchmarkSuiteDto | null;
  busy?: boolean;
  onRunNow: (input: CreateBenchmarkRunInput) => Promise<void> | void;
  onSaveSuite: (input: CreateBenchmarkSuiteInput, existingSuiteId?: string) => Promise<void> | void;
  onCancelEdit?: () => void;
}

const CONTEXT_PRESETS = [0, 4096, 16384, 32768, 65536, 131072];

function makeId(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2, 8)}`;
}

interface FleetStrataTargetOption {
  providerId: string;
  runnerId: string;
  instanceId: string;
  label: string;
  defaultModelId: string;
  instance: RunnerStrataInstanceStatus;
}

function buildFleetStrataOptions(
  runners: RunnerDto[],
  providers: ProviderAccountDto[],
): FleetStrataTargetOption[] {
  const options: FleetStrataTargetOption[] = [];
  for (const runner of runners) {
    const instances: RunnerStrataInstanceStatus[] =
      runner.strataInstances && runner.strataInstances.length > 0
        ? runner.strataInstances
        : runner.strata
          ? [{ ...runner.strata, instanceId: 'default' }]
          : [];
    for (const inst of instances) {
      if (!inst.installed) continue;
      const alreadyLinked = providers.some(
        (p) =>
          p.kind === 'strata' &&
          p.strataRunnerId === runner.runnerId &&
          (p.strataInstanceId ?? 'default') === inst.instanceId,
      );
      if (alreadyLinked) continue;
      const hostLabel = runner.hostname || runner.runnerId;
      const suffix = inst.instanceId !== 'default' ? ` · ${inst.instanceId}` : '';
      const statusTag = ` [${inst.state}]`;
      const defaultModelId =
        inst.configuredModel ??
        inst.modelId ??
        inst.installedModels[0]?.id ??
        inst.availableModels[0] ??
        '';
      options.push({
        providerId: makeFleetStrataProviderId(runner.runnerId, inst.instanceId),
        runnerId: runner.runnerId,
        instanceId: inst.instanceId,
        label: `${hostLabel}${suffix} (strata · Fleet${statusTag})`,
        defaultModelId,
        instance: inst,
      });
    }
  }
  return options;
}

export function BenchmarkConfigEditor({
  providers,
  repos,
  runners,
  initialSuite = null,
  busy = false,
  onRunNow,
  onSaveSuite,
  onCancelEdit,
}: BenchmarkConfigEditorProps) {
  const [name, setName] = useState(initialSuite?.name ?? '');
  const [description, setDescription] = useState(initialSuite?.description ?? '');
  const [mode, setMode] = useState<BenchmarkMode>(initialSuite?.mode ?? 'inference');

  const fleetStrataOptions = useMemo(
    () => buildFleetStrataOptions(runners, providers),
    [runners, providers],
  );

  const [targets, setTargets] = useState<BenchmarkTarget[]>(() => {
    if (initialSuite?.targets && initialSuite.targets.length > 0) {
      return initialSuite.targets;
    }
    const initMode = initialSuite?.mode ?? 'inference';
    const initEligible =
      initMode === 'inference' ? providers.filter((p) => p.kind !== 'cli') : providers;
    const first = initEligible.find((p) => p.enabled) ?? initEligible[0];
    if (first) {
      return [{ id: makeId('t'), providerId: first.id, modelId: first.modelId }];
    }
    if (initMode === 'inference' && fleetStrataOptions.length > 0) {
      const fleetFirst = fleetStrataOptions[0]!;
      return [
        {
          id: makeId('t'),
          providerId: fleetFirst.providerId,
          modelId: fleetFirst.defaultModelId || undefined,
          strataRunnerId: fleetFirst.runnerId,
          strataInstanceId: fleetFirst.instanceId,
        },
      ];
    }
    return [];
  });

  const initialInf =
    initialSuite?.mode === 'inference' ? (initialSuite.config as InferenceConfig) : null;
  const initialAg =
    initialSuite?.mode === 'agentic' ? (initialSuite.config as AgenticConfig) : null;

  const [infPrompts, setInfPrompts] = useState<InferencePrompt[]>(
    initialInf?.prompts ?? [
      {
        id: makeId('p'),
        label: 'Reasoning & Code',
        content: 'Write a concise TypeScript function to compute the median and p95 of a numeric array, with edge cases handled.',
        systemPrompt: '',
      },
    ],
  );
  const [contextLengths, setContextLengths] = useState<number[]>(
    initialInf?.contextLengths ?? [0],
  );
  const [customCtxInput, setCustomCtxInput] = useState('');
  const [maxOutputTokens, setMaxOutputTokens] = useState(initialInf?.maxOutputTokens ?? 512);
  const [temperature, setTemperature] = useState<string>(
    initialInf?.temperature !== undefined ? String(initialInf.temperature) : '0.2',
  );
  const [infRepeats, setInfRepeats] = useState(initialInf?.repeats ?? 1);
  const [warmup, setWarmup] = useState(initialInf?.warmup ?? false);

  const [agPrompts, setAgPrompts] = useState<AgenticPrompt[]>(
    initialAg?.prompts ?? [
      {
        id: makeId('p'),
        label: 'Fix & Verify',
        content: 'Inspect the repository, implement the requested change cleanly, and ensure tests pass.',
      },
    ],
  );
  const [repoId, setRepoId] = useState<string>(initialAg?.repoId ?? '');
  const [baseBranch, setBaseBranch] = useState<string>(initialAg?.baseBranch ?? '');
  const [verifyCommand, setVerifyCommand] = useState<string>(initialAg?.verifyCommand ?? '');
  const [verifyTimeoutSec, setVerifyTimeoutSec] = useState<number>(
    Math.round((initialAg?.verifyTimeoutMs ?? 120_000) / 1000),
  );
  const [cleanupWorktree, setCleanupWorktree] = useState<boolean>(
    initialAg?.cleanupWorktree ?? true,
  );
  const [agMode, setAgMode] = useState<'autopilot' | 'grill_me'>(
    initialAg?.mode ?? 'autopilot',
  );
  const [agRepeats, setAgRepeats] = useState<number>(initialAg?.repeats ?? 1);

  const [judgeEnabled, setJudgeEnabled] = useState<boolean>(
    initialSuite?.judgeConfig?.enabled ?? false,
  );
  const [judgeProviderId, setJudgeProviderId] = useState<string>(
    initialSuite?.judgeConfig?.providerId ?? '',
  );
  const [judgeModelId, setJudgeModelId] = useState<string>(
    initialSuite?.judgeConfig?.modelId ?? '',
  );
  const [judgeRubric, setJudgeRubric] = useState<string>(
    initialSuite?.judgeConfig?.rubric ??
      'Evaluate correctness, completeness, clarity, and adherence to instructions.',
  );
  const [judgeScaleMax, setJudgeScaleMax] = useState<number>(
    initialSuite?.judgeConfig?.scaleMax ?? 10,
  );
  const [judgeIncludeScreenshots, setJudgeIncludeScreenshots] = useState<boolean>(
    initialSuite?.judgeConfig?.includeScreenshots ?? true,
  );
  const [judgeComparativeRanking, setJudgeComparativeRanking] = useState<boolean>(
    initialSuite?.judgeConfig?.runComparativeRanking ?? true,
  );
  const [judgeCriteria, setJudgeCriteria] = useState<BenchmarkRubricCriterion[]>(
    initialSuite?.judgeConfig?.criteria ?? [],
  );
  const [presets, setPresets] = useState<BenchmarkPreset[]>(BUILTIN_BENCHMARK_PRESETS);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    void apiClient
      .listBenchmarkPresets()
      .then((loaded) => {
        if (active && loaded.length > 0) setPresets(loaded);
      })
      .catch(() => {
        // Keep built-in fallback presets
      });
    return () => {
      active = false;
    };
  }, []);

  const applyPreset = (preset: BenchmarkPreset) => {
    if (mode === 'inference') {
      setInfPrompts([
        {
          id: preset.id,
          label: preset.name,
          content: preset.prompt,
          ...(preset.systemPrompt ? { systemPrompt: preset.systemPrompt } : {}),
          presetId: preset.id,
          artifactKind: preset.artifactKind,
          captureProbe: preset.captureProbe,
          rubricCriteria: preset.rubricCriteria,
        },
      ]);
      setMaxOutputTokens((prev) => Math.max(prev, preset.recommendedMaxOutputTokens));
    } else {
      setAgPrompts([
        {
          id: preset.id,
          label: preset.name,
          content: preset.prompt,
          presetId: preset.id,
          artifactKind: preset.artifactKind,
          captureProbe: preset.captureProbe,
          rubricCriteria: preset.rubricCriteria,
        },
      ]);
    }
    setJudgeCriteria(preset.rubricCriteria);
    if (!name.trim()) {
      setName(preset.name);
    }
  };

  const loadFullPresetPack = () => {
    if (mode === 'inference') {
      setInfPrompts(
        presets.map((preset) => ({
          id: preset.id,
          label: preset.name,
          content: preset.prompt,
          ...(preset.systemPrompt ? { systemPrompt: preset.systemPrompt } : {}),
          presetId: preset.id,
          artifactKind: preset.artifactKind,
          captureProbe: preset.captureProbe,
          rubricCriteria: preset.rubricCriteria,
        })),
      );
      const maxRecommended = presets.reduce(
        (max, p) => Math.max(max, p.recommendedMaxOutputTokens),
        16384,
      );
      setMaxOutputTokens((prev) => Math.max(prev, maxRecommended));
    } else {
      setAgPrompts(
        presets.map((preset) => ({
          id: preset.id,
          label: preset.name,
          content: preset.prompt,
          presetId: preset.id,
          artifactKind: preset.artifactKind,
          captureProbe: preset.captureProbe,
          rubricCriteria: preset.rubricCriteria,
        })),
      );
    }
    if (!name.trim()) {
      setName('Visual Benchmarks 5-Pack');
    }
  };

  const eligibleProviders =
    mode === 'inference'
      ? providers.filter((p) => p.kind !== 'cli')
      : providers;

  const availableFleetOptions = mode === 'inference' ? fleetStrataOptions : [];

  const handleModeChange = (nextMode: BenchmarkMode) => {
    setMode(nextMode);
    const nextEligibleProviders =
      nextMode === 'inference' ? providers.filter((p) => p.kind !== 'cli') : providers;
    const nextFleetOptions = nextMode === 'inference' ? fleetStrataOptions : [];
    const fallbackProvider =
      nextEligibleProviders.find((p) => p.enabled) ?? nextEligibleProviders[0];
    const fallbackFleet = nextFleetOptions[0];

    setTargets((prev) =>
      prev.map((t) => {
        const isEligibleProvider = nextEligibleProviders.some((p) => p.id === t.providerId);
        const isEligibleFleet = nextFleetOptions.some((f) => f.providerId === t.providerId);
        if (isEligibleProvider || isEligibleFleet) return t;
        if (fallbackProvider) {
          return {
            ...t,
            providerId: fallbackProvider.id,
            modelId: fallbackProvider.modelId,
            strataPreset: undefined,
            strataRunnerId: undefined,
            strataInstanceId: undefined,
          };
        }
        if (fallbackFleet) {
          return {
            ...t,
            providerId: fallbackFleet.providerId,
            modelId: fallbackFleet.defaultModelId || undefined,
            strataPreset: undefined,
            strataRunnerId: fallbackFleet.runnerId,
            strataInstanceId: fallbackFleet.instanceId,
          };
        }
        return t;
      }),
    );
  };

  const judgeEligibleProviders = providers;
  const selectedJudgeProvider = providers.find((p) => p.id === judgeProviderId) ?? null;

  const getStrataPresetsForTarget = (target: BenchmarkTarget): string[] => {
    const fleetOpt = fleetStrataOptions.find((f) => f.providerId === target.providerId);
    if (fleetOpt) {
      return fleetOpt.instance.availablePresets ?? [];
    }
    const provider = providers.find((p) => p.id === target.providerId);
    if (!provider || provider.kind !== 'strata') return [];
    const runner = runners.find((r) => r.runnerId === provider.strataRunnerId);
    if (!runner) return [];
    const inst = runner.strataInstances.find(
      (i) => i.instanceId === (provider.strataInstanceId ?? 'default'),
    );
    return inst?.availablePresets ?? runner.strata?.availablePresets ?? [];
  };

  const getFleetModelsForTarget = (fleetOpt: FleetStrataTargetOption): DiscoveredModel[] => {
    if (fleetOpt.instance.installedModels.length > 0) {
      return fleetOpt.instance.installedModels.map((m) => ({
        id: m.id,
        displayName: m.size ? `${m.id} (${m.size})` : m.id,
        source: 'api' as const,
        ...(m.contextTokens ? { contextWindowTokens: m.contextTokens } : {}),
      }));
    }
    return fleetOpt.instance.availableModels.map((id) => ({
      id,
      displayName: id,
      source: 'api' as const,
    }));
  };

  const addTarget = () => {
    const fallback = eligibleProviders.find((p) => p.enabled) ?? eligibleProviders[0];
    if (fallback) {
      setTargets((prev) => [
        ...prev,
        { id: makeId('t'), providerId: fallback.id, modelId: fallback.modelId },
      ]);
      return;
    }
    const fleetFallback = availableFleetOptions[0];
    if (fleetFallback) {
      setTargets((prev) => [
        ...prev,
        {
          id: makeId('t'),
          providerId: fleetFallback.providerId,
          modelId: fleetFallback.defaultModelId || undefined,
          strataRunnerId: fleetFallback.runnerId,
          strataInstanceId: fleetFallback.instanceId,
        },
      ]);
    }
  };

  const updateTarget = (idx: number, patch: Partial<BenchmarkTarget>) => {
    setTargets((prev) => prev.map((t, i) => (i === idx ? { ...t, ...patch } : t)));
  };

  const removeTarget = (idx: number) => {
    setTargets((prev) => prev.filter((_, i) => i !== idx));
  };

  const toggleContextLength = (len: number) => {
    setContextLengths((prev) => {
      if (prev.includes(len)) {
        return prev.length > 1 ? prev.filter((x) => x !== len) : prev;
      }
      return [...prev, len].sort((a, b) => a - b);
    });
  };

  const addCustomContextLength = () => {
    const parsed = Number.parseInt(customCtxInput.trim(), 10);
    if (!Number.isFinite(parsed) || parsed < 0) return;
    if (!contextLengths.includes(parsed)) {
      setContextLengths((prev) => [...prev, parsed].sort((a, b) => a - b));
    }
    setCustomCtxInput('');
  };

  const buildConfigs = (): {
    inferenceConfig?: InferenceConfig;
    agenticConfig?: AgenticConfig;
    judgeConfig?: JudgeConfig;
  } | null => {
    if (targets.length === 0) {
      setErrorMsg('Add at least one target provider/model.');
      return null;
    }

    const parsedTemp = temperature.trim() ? Number(temperature) : undefined;
    const inferenceConfig: InferenceConfig | undefined =
      mode === 'inference'
        ? {
            prompts: infPrompts
              .filter((p) => p.content.trim())
              .map((p) => ({
                ...p,
                label: p.label.trim() || 'Prompt',
                content: p.content.trim(),
                ...(p.systemPrompt?.trim() ? { systemPrompt: p.systemPrompt.trim() } : {}),
              })),
            contextLengths: contextLengths.length > 0 ? contextLengths : [0],
            maxOutputTokens: Math.max(1, maxOutputTokens),
            ...(parsedTemp !== undefined && Number.isFinite(parsedTemp)
              ? { temperature: parsedTemp }
              : {}),
            repeats: Math.max(1, infRepeats),
            warmup,
          }
        : undefined;

    if (mode === 'inference' && (!inferenceConfig || inferenceConfig.prompts.length === 0)) {
      setErrorMsg('Add at least one non-empty prompt.');
      return null;
    }

    const agenticConfig: AgenticConfig | undefined =
      mode === 'agentic'
        ? {
            prompts: agPrompts
              .filter((p) => p.content.trim())
              .map((p) => ({
                ...p,
                label: p.label.trim() || 'Task',
                content: p.content.trim(),
              })),
            repoId: repoId || null,
            baseBranch: baseBranch.trim() || null,
            verifyCommand: verifyCommand.trim() || null,
            verifyTimeoutMs: Math.max(1000, verifyTimeoutSec * 1000),
            cleanupWorktree,
            mode: agMode,
            requiredLabels: [],
            repeats: Math.max(1, agRepeats),
          }
        : undefined;

    if (mode === 'agentic' && (!agenticConfig || agenticConfig.prompts.length === 0)) {
      setErrorMsg('Add at least one non-empty task prompt.');
      return null;
    }

    const judgeConfig: JudgeConfig | undefined = judgeEnabled
      ? {
          enabled: true,
          ...(judgeProviderId ? { providerId: judgeProviderId } : {}),
          ...(judgeModelId.trim() ? { modelId: judgeModelId.trim() } : {}),
          rubric: judgeRubric.trim() || 'Evaluate quality and correctness.',
          scaleMax: Math.max(2, judgeScaleMax),
          includeScreenshots: judgeIncludeScreenshots,
          runComparativeRanking: judgeComparativeRanking,
          ...(judgeCriteria.length > 0 ? { criteria: judgeCriteria } : {}),
        }
      : undefined;

    setErrorMsg(null);
    return { inferenceConfig, agenticConfig, judgeConfig };
  };

  const handleRunNow = async () => {
    const built = buildConfigs();
    if (!built) return;
    await onRunNow({
      ...(name.trim() ? { name: name.trim() } : {}),
      mode,
      targets,
      ...(built.inferenceConfig ? { inferenceConfig: built.inferenceConfig } : {}),
      ...(built.agenticConfig ? { agenticConfig: built.agenticConfig } : {}),
      ...(built.judgeConfig ? { judgeConfig: built.judgeConfig } : {}),
    });
  };

  const handleSaveSuite = async () => {
    if (!name.trim()) {
      setErrorMsg('Suite name is required to save.');
      return;
    }
    const built = buildConfigs();
    if (!built) return;
    const config = mode === 'inference' ? built.inferenceConfig! : built.agenticConfig!;
    await onSaveSuite(
      {
        name: name.trim(),
        description: description.trim() || undefined,
        mode,
        targets,
        config,
        judgeConfig: built.judgeConfig ?? null,
      },
      initialSuite?.id,
    );
  };

  return (
    <div className="space-y-6 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-[var(--text-primary)]">
            {initialSuite ? `Edit Suite: ${initialSuite.name}` : 'Configure Benchmark'}
          </h2>
          <p className="text-xs text-[var(--text-muted)]">
            Compare models, providers, harnesses, and Strata presets side-by-side.
          </p>
        </div>

        <div className="inline-flex rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] p-0.5 text-xs">
          <button
            type="button"
            onClick={() => handleModeChange('inference')}
            className={`rounded-md px-3 py-1.5 font-medium transition ${
              mode === 'inference'
                ? 'bg-indigo-600 text-white'
                : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
            }`}
          >
            Inference (tok/s & TTFT)
          </button>
          <button
            type="button"
            onClick={() => handleModeChange('agentic')}
            className={`rounded-md px-3 py-1.5 font-medium transition ${
              mode === 'agentic'
                ? 'bg-indigo-600 text-white'
                : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
            }`}
          >
            Agentic (Isolated Worktree)
          </button>
        </div>
      </div>

      {errorMsg && (
        <div className="rounded-lg border border-rose-600/40 dark:border-rose-500/40 bg-rose-50 dark:bg-rose-950/40 px-3 py-2 text-xs text-rose-700 dark:text-rose-200">
          {errorMsg}
        </div>
      )}

      {/* Name & Description */}
      <div className="grid gap-3 sm:grid-cols-2">
        <div>
          <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
            Run / Suite Name
          </label>
          <input
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g., Qwen4 vs Sonnet 128k"
            className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-indigo-500 focus:outline-none"
          />
        </div>
        <div>
          <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
            Description (optional)
          </label>
          <input
            type="text"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="Notes about this benchmark suite"
            className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-indigo-500 focus:outline-none"
          />
        </div>
      </div>

      {/* Targets Matrix */}
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]">
            Targets ({targets.length})
          </h3>
          <button
            type="button"
            onClick={addTarget}
            disabled={eligibleProviders.length === 0 && availableFleetOptions.length === 0}
            className="inline-flex items-center gap-1 rounded-md border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-2.5 py-1 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-subtle)] disabled:opacity-40"
          >
            <Plus className="h-3.5 w-3.5" /> Add Target
          </button>
        </div>

        <div className="space-y-2">
          {targets.map((target, idx) => {
            const presets = getStrataPresetsForTarget(target);
            const selectedProvider = providers.find((p) => p.id === target.providerId);
            const selectedFleetOpt =
              availableFleetOptions.find((f) => f.providerId === target.providerId) ??
              fleetStrataOptions.find((f) => f.providerId === target.providerId) ??
              null;
            const parsedFleet = parseFleetStrataProviderId(target.providerId);
            const fleetModels = selectedFleetOpt ? getFleetModelsForTarget(selectedFleetOpt) : undefined;
            return (
              <div
                key={target.id}
                className="grid gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3 sm:grid-cols-12"
              >
                <div className="sm:col-span-4">
                  <label className="mb-1 block text-[11px] text-[var(--text-muted)]">Provider / Device</label>
                  <select
                    value={target.providerId}
                    onChange={(e) => {
                      const nextId = e.target.value;
                      const p = providers.find((x) => x.id === nextId);
                      if (p) {
                        updateTarget(idx, {
                          providerId: nextId,
                          modelId: p.modelId ?? '',
                          strataPreset: undefined,
                          strataRunnerId: undefined,
                          strataInstanceId: undefined,
                        });
                        return;
                      }
                      const f = availableFleetOptions.find((x) => x.providerId === nextId);
                      if (f) {
                        updateTarget(idx, {
                          providerId: nextId,
                          modelId: f.defaultModelId || undefined,
                          strataPreset: undefined,
                          strataRunnerId: f.runnerId,
                          strataInstanceId: f.instanceId,
                        });
                      }
                    }}
                    className="w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
                  >
                    {eligibleProviders.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name} ({p.kind} · {p.harnessType})
                      </option>
                    ))}
                    {availableFleetOptions.length > 0 && (
                      <optgroup label="Fleet PolyStrata Devices">
                        {availableFleetOptions.map((f) => (
                          <option key={f.providerId} value={f.providerId}>
                            {f.label}
                          </option>
                        ))}
                      </optgroup>
                    )}
                    {!selectedProvider && !selectedFleetOpt && parsedFleet && (
                      <option value={target.providerId}>
                        {parsedFleet.runnerId} · {parsedFleet.instanceId} (Fleet Strata)
                      </option>
                    )}
                  </select>
                </div>

                <div className="sm:col-span-3">
                  <label className="mb-1 block text-[11px] text-[var(--text-muted)]">Model ID</label>
                  <ModelSelectorDropdown
                    ariaLabel={`Model ID for target ${idx + 1}`}
                    value={target.modelId ?? ''}
                    onChange={(nextModel) => updateTarget(idx, { modelId: nextModel })}
                    provider={selectedProvider ?? null}
                    models={fleetModels}
                    allowEmpty={true}
                    emptyLabel={
                      selectedProvider?.modelId
                        ? `Default (${selectedProvider.modelId})`
                        : selectedFleetOpt?.defaultModelId
                          ? `Default (${selectedFleetOpt.defaultModelId})`
                          : 'Provider default'
                    }
                    placeholder="Select model…"
                  />
                </div>

                <div className="sm:col-span-2">
                  <label className="mb-1 block text-[11px] text-[var(--text-muted)]">Label (opt.)</label>
                  <input
                    type="text"
                    value={target.label ?? ''}
                    onChange={(e) => updateTarget(idx, { label: e.target.value })}
                    placeholder="Display name"
                    className="w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
                  />
                </div>

                <div className="sm:col-span-2">
                  <label className="mb-1 block text-[11px] text-[var(--text-muted)]">Strata Preset</label>
                  {presets.length > 0 ? (
                    <select
                      value={target.strataPreset ?? ''}
                      onChange={(e) =>
                        updateTarget(idx, { strataPreset: e.target.value || undefined })
                      }
                      className="w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
                    >
                      <option value="">Current / Default</option>
                      {presets.map((pr) => (
                        <option key={pr} value={pr}>
                          {pr}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      type="text"
                      value={target.strataPreset ?? ''}
                      onChange={(e) =>
                        updateTarget(idx, { strataPreset: e.target.value || undefined })
                      }
                      disabled={selectedProvider?.kind !== 'strata'}
                      placeholder={selectedProvider?.kind === 'strata' ? 'preset' : 'N/A'}
                      className="w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] disabled:opacity-40"
                    />
                  )}
                </div>

                <div className="flex items-end justify-end sm:col-span-1">
                  <button
                    type="button"
                    onClick={() => removeTarget(idx)}
                    disabled={targets.length <= 1}
                    title="Remove target"
                    className="rounded-md p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-rose-700 dark:hover:text-rose-400 disabled:opacity-30"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Standardized Visual Benchmark Presets */}
      <div className="space-y-2.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <Sparkles className="h-4 w-4 text-indigo-700 dark:text-indigo-400" />
            <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
              Standardized Visual Presets
            </h3>
          </div>
          <button
            type="button"
            onClick={loadFullPresetPack}
            className="inline-flex items-center gap-1 rounded-md border border-indigo-500/50 bg-indigo-500/20 dark:bg-indigo-600/20 px-2.5 py-1 text-xs font-medium text-indigo-700 dark:text-indigo-200 hover:bg-indigo-500/30 dark:hover:bg-indigo-600/30"
          >
            <Sparkles className="h-3 w-3" /> Load Full 5-Pack Suite
          </button>
        </div>
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-5">
          {presets.map((preset) => (
            <button
              key={preset.id}
              type="button"
              onClick={() => applyPreset(preset)}
              className="flex flex-col justify-between rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5 text-left transition hover:border-indigo-500/70 hover:bg-[var(--bg-surface)]"
            >
              <div>
                <div className="flex items-center justify-between gap-1">
                  <span className="rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[10px] font-medium text-indigo-700 dark:text-indigo-300">
                    {preset.category}
                  </span>
                  <span className="text-[10px] text-[var(--text-muted)]">
                    {preset.recommendedMaxOutputTokens} tok
                  </span>
                </div>
                <div className="mt-1.5 text-xs font-semibold text-[var(--text-primary)]">{preset.name}</div>
                <p className="mt-1 line-clamp-2 text-[11px] text-[var(--text-muted)]">
                  {preset.description}
                </p>
              </div>
            </button>
          ))}
        </div>
      </div>

      {/* Mode-specific Config */}
      {mode === 'inference' ? (
        <div className="space-y-4 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-4">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]">
              Inference Prompts
            </h3>
            <button
              type="button"
              onClick={() =>
                setInfPrompts((prev) => [
                  ...prev,
                  { id: makeId('p'), label: `Prompt ${prev.length + 1}`, content: '', systemPrompt: '' },
                ])
              }
              className="inline-flex items-center gap-1 rounded-md border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-2 py-1 text-xs text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]"
            >
              <Plus className="h-3.5 w-3.5" /> Add Prompt
            </button>
          </div>

          <div className="space-y-3">
            {infPrompts.map((p, idx) => (
              <div key={p.id} className="space-y-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={p.label}
                    onChange={(e) =>
                      setInfPrompts((prev) =>
                        prev.map((x, i) => (i === idx ? { ...x, label: e.target.value } : x)),
                      )
                    }
                    placeholder="Prompt label"
                    className="flex-1 rounded-md border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1 text-xs text-[var(--text-primary)]"
                  />
                  {infPrompts.length > 1 && (
                    <button
                      type="button"
                      onClick={() => setInfPrompts((prev) => prev.filter((_, i) => i !== idx))}
                      className="text-[var(--text-muted)] hover:text-rose-700 dark:hover:text-rose-400"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
                <textarea
                  rows={3}
                  value={p.content}
                  onChange={(e) =>
                    setInfPrompts((prev) =>
                      prev.map((x, i) => (i === idx ? { ...x, content: e.target.value } : x)),
                    )
                  }
                  placeholder="Enter user prompt..."
                  className="w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
                />
              </div>
            ))}
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-[var(--text-secondary)]">
              Context Fill Lengths (tokens)
            </label>
            <div className="flex flex-wrap items-center gap-2">
              {CONTEXT_PRESETS.map((len) => {
                const active = contextLengths.includes(len);
                return (
                  <button
                    key={len}
                    type="button"
                    onClick={() => toggleContextLength(len)}
                    className={`rounded-full border px-2.5 py-1 text-xs font-medium transition ${
                      active
                        ? 'border-indigo-500 bg-indigo-500/30 dark:bg-indigo-600/30 text-indigo-700 dark:text-indigo-200'
                        : 'border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    {len === 0 ? '0 (Base)' : `${Math.round(len / 1024)}k`}
                  </button>
                );
              })}
              <div className="flex items-center gap-1">
                <input
                  type="number"
                  min={0}
                  value={customCtxInput}
                  onChange={(e) => setCustomCtxInput(e.target.value)}
                  placeholder="Custom tokens"
                  className="w-28 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-1 text-xs text-[var(--text-primary)]"
                />
                <button
                  type="button"
                  onClick={addCustomContextLength}
                  className="rounded-md border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-2 py-1 text-xs text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]"
                >
                  Add
                </button>
              </div>
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-4">
            <div>
              <label className="mb-1 block text-xs text-[var(--text-muted)]">Max Output Tokens</label>
              <input
                type="number"
                min={1}
                max={65536}
                value={maxOutputTokens}
                onChange={(e) => setMaxOutputTokens(Number(e.target.value) || 512)}
                className="w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs text-[var(--text-muted)]">Temperature</label>
              <input
                type="number"
                step="0.1"
                min={0}
                max={2}
                value={temperature}
                onChange={(e) => setTemperature(e.target.value)}
                className="w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs text-[var(--text-muted)]">Repeats</label>
              <input
                type="number"
                min={1}
                max={50}
                value={infRepeats}
                onChange={(e) => setInfRepeats(Math.max(1, Number(e.target.value) || 1))}
                className="w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
              />
            </div>
            <div className="flex items-end pb-1.5">
              <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-[var(--text-secondary)]">
                <input
                  type="checkbox"
                  checked={warmup}
                  onChange={(e) => setWarmup(e.target.checked)}
                  className="rounded border-[var(--border-strong)] bg-[var(--bg-surface)]"
                />
                Warmup call
              </label>
            </div>
          </div>
        </div>
      ) : (
        <div className="space-y-4 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-4">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]">
              Agentic Tasks (Isolated Worktrees)
            </h3>
            <button
              type="button"
              onClick={() =>
                setAgPrompts((prev) => [
                  ...prev,
                  { id: makeId('p'), label: `Task ${prev.length + 1}`, content: '' },
                ])
              }
              className="inline-flex items-center gap-1 rounded-md border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-2 py-1 text-xs text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]"
            >
              <Plus className="h-3.5 w-3.5" /> Add Task
            </button>
          </div>

          <div className="space-y-3">
            {agPrompts.map((p, idx) => (
              <div key={p.id} className="space-y-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={p.label}
                    onChange={(e) =>
                      setAgPrompts((prev) =>
                        prev.map((x, i) => (i === idx ? { ...x, label: e.target.value } : x)),
                      )
                    }
                    placeholder="Task label"
                    className="flex-1 rounded-md border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1 text-xs text-[var(--text-primary)]"
                  />
                  {agPrompts.length > 1 && (
                    <button
                      type="button"
                      onClick={() => setAgPrompts((prev) => prev.filter((_, i) => i !== idx))}
                      className="text-[var(--text-muted)] hover:text-rose-700 dark:hover:text-rose-400"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
                <textarea
                  rows={3}
                  value={p.content}
                  onChange={(e) =>
                    setAgPrompts((prev) =>
                      prev.map((x, i) => (i === idx ? { ...x, content: e.target.value } : x)),
                    )
                  }
                  placeholder="Describe the coding task..."
                  className="w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
                />
              </div>
            ))}
          </div>

          <div className="grid gap-3 sm:grid-cols-3">
            <div>
              <label className="mb-1 block text-xs text-[var(--text-muted)]">Repository (optional)</label>
              <select
                value={repoId}
                onChange={(e) => setRepoId(e.target.value)}
                className="w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
              >
                <option value="">No repo (scratch session)</option>
                {repos.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.slug}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="mb-1 block text-xs text-[var(--text-muted)]">Base Branch (opt.)</label>
              <input
                type="text"
                value={baseBranch}
                onChange={(e) => setBaseBranch(e.target.value)}
                placeholder="main"
                className="w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs text-[var(--text-muted)]">Mode & Repeats</label>
              <div className="flex gap-2">
                <select
                  value={agMode}
                  onChange={(e) => setAgMode(e.target.value as 'autopilot' | 'grill_me')}
                  className="flex-1 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-1.5 text-xs text-[var(--text-primary)]"
                >
                  <option value="autopilot">Autopilot</option>
                  <option value="grill_me">Grill Me</option>
                </select>
                <input
                  type="number"
                  min={1}
                  max={20}
                  value={agRepeats}
                  onChange={(e) => setAgRepeats(Math.max(1, Number(e.target.value) || 1))}
                  className="w-16 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-1.5 text-xs text-[var(--text-primary)]"
                  title="Repeats"
                />
              </div>
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-3">
            <div className="sm:col-span-2">
              <label className="mb-1 block text-xs text-[var(--text-muted)]">
                Verification Shell Command (optional)
              </label>
              <input
                type="text"
                value={verifyCommand}
                onChange={(e) => setVerifyCommand(e.target.value)}
                placeholder="e.g., npm test -- --run"
                className="w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)]"
              />
            </div>
            <div className="flex items-end justify-between gap-2">
              <div className="w-24">
                <label className="mb-1 block text-xs text-[var(--text-muted)]">Timeout (s)</label>
                <input
                  type="number"
                  min={5}
                  max={600}
                  value={verifyTimeoutSec}
                  onChange={(e) => setVerifyTimeoutSec(Number(e.target.value) || 120)}
                  className="w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-1.5 text-xs text-[var(--text-primary)]"
                />
              </div>
              <label className="inline-flex cursor-pointer items-center gap-1.5 pb-1.5 text-xs text-[var(--text-secondary)]">
                <input
                  type="checkbox"
                  checked={cleanupWorktree}
                  onChange={(e) => setCleanupWorktree(e.target.checked)}
                />
                Cleanup worktree
              </label>
            </div>
          </div>
        </div>
      )}

      {/* Optional LLM-as-a-Judge */}
      <div className="space-y-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-4">
        <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-semibold text-[var(--text-primary)]">
          <input
            type="checkbox"
            checked={judgeEnabled}
            onChange={(e) => setJudgeEnabled(e.target.checked)}
          />
          Enable Automatic LLM-as-a-Judge Scoring
        </label>

        {judgeEnabled && (
          <div className="grid gap-3 pt-1 sm:grid-cols-3">
            <div>
              <label className="mb-1 block text-xs text-[var(--text-muted)]">Judge Provider</label>
              <select
                value={judgeProviderId}
                onChange={(e) => {
                  setJudgeProviderId(e.target.value);
                  setJudgeModelId('');
                }}
                className="w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
              >
                <option value="">Select judge provider...</option>
                {judgeEligibleProviders.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} ({p.kind} · {p.harnessType}
                    {p.modelId ? ` · ${p.modelId}` : ''})
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="mb-1 block text-xs text-[var(--text-muted)]">Judge Model (opt.)</label>
              <ModelSelectorDropdown
                ariaLabel="Judge Model"
                value={judgeModelId}
                onChange={setJudgeModelId}
                provider={selectedJudgeProvider}
                disabled={!judgeProviderId}
                allowEmpty={true}
                emptyLabel={
                  selectedJudgeProvider?.modelId
                    ? `Default (${selectedJudgeProvider.modelId})`
                    : 'Provider default'
                }
                placeholder={judgeProviderId ? 'Select judge model…' : 'Select judge provider first'}
              />
            </div>
            <div>
              <label className="mb-1 block text-xs text-[var(--text-muted)]">Max Score</label>
              <input
                type="number"
                min={2}
                max={100}
                value={judgeScaleMax}
                onChange={(e) => setJudgeScaleMax(Number(e.target.value) || 10)}
                className="w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
              />
            </div>
            <div className="sm:col-span-3">
              <label className="mb-1 block text-xs text-[var(--text-muted)]">Evaluation Rubric</label>
              <textarea
                rows={2}
                value={judgeRubric}
                onChange={(e) => setJudgeRubric(e.target.value)}
                className="w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
              />
            </div>
            <div className="flex flex-wrap items-center gap-4 sm:col-span-3">
              <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-[var(--text-secondary)]">
                <input
                  type="checkbox"
                  checked={judgeIncludeScreenshots}
                  onChange={(e) => setJudgeIncludeScreenshots(e.target.checked)}
                />
                Include Browser Screenshots (VLM Judge)
              </label>
              <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-[var(--text-secondary)]">
                <input
                  type="checkbox"
                  checked={judgeComparativeRanking}
                  onChange={(e) => setJudgeComparativeRanking(e.target.checked)}
                />
                Run Comparative Podium Ranking
              </label>
            </div>
            <div className="space-y-2 sm:col-span-3">
              <div className="flex items-center justify-between">
                <span className="text-xs text-[var(--text-muted)]">
                  Checklist Rubric Criteria ({judgeCriteria.length})
                </span>
                <button
                  type="button"
                  onClick={() =>
                    setJudgeCriteria((prev) => [
                      ...prev,
                      {
                        id: makeId('crit'),
                        name: `Criterion ${prev.length + 1}`,
                        weight: 20,
                        description: '',
                      },
                    ])
                  }
                  className="inline-flex items-center gap-1 rounded border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-2 py-0.5 text-[11px] text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]"
                >
                  <Plus className="h-3 w-3" /> Add Criterion
                </button>
              </div>
              {judgeCriteria.map((crit, cIdx) => (
                <div key={crit.id} className="grid gap-2 sm:grid-cols-12">
                  <input
                    type="text"
                    value={crit.name}
                    onChange={(e) =>
                      setJudgeCriteria((prev) =>
                        prev.map((x, i) => (i === cIdx ? { ...x, name: e.target.value } : x)),
                      )
                    }
                    placeholder="Criterion name"
                    className="rounded border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-1 text-xs text-[var(--text-primary)] sm:col-span-4"
                  />
                  <input
                    type="number"
                    min={1}
                    max={100}
                    value={crit.weight}
                    onChange={(e) =>
                      setJudgeCriteria((prev) =>
                        prev.map((x, i) =>
                          i === cIdx ? { ...x, weight: Number(e.target.value) || 10 } : x,
                        ),
                      )
                    }
                    className="rounded border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-1 text-xs text-[var(--text-primary)] sm:col-span-2"
                    title="Weight"
                  />
                  <input
                    type="text"
                    value={crit.description}
                    onChange={(e) =>
                      setJudgeCriteria((prev) =>
                        prev.map((x, i) => (i === cIdx ? { ...x, description: e.target.value } : x)),
                      )
                    }
                    placeholder="What should the judge check?"
                    className="rounded border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-1 text-xs text-[var(--text-primary)] sm:col-span-5"
                  />
                  <button
                    type="button"
                    onClick={() =>
                      setJudgeCriteria((prev) => prev.filter((_, i) => i !== cIdx))
                    }
                    className="flex items-center justify-center rounded border border-[var(--border-subtle)] text-[var(--text-muted)] hover:text-rose-700 dark:hover:text-rose-400 sm:col-span-1"
                    title="Remove criterion"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Footer Actions */}
      <div className="flex flex-wrap items-center justify-end gap-2">
        {onCancelEdit && (
          <button
            type="button"
            onClick={onCancelEdit}
            className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-3.5 py-2 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)]"
          >
            Cancel
          </button>
        )}
        <button
          type="button"
          onClick={() => void handleSaveSuite()}
          disabled={busy}
          className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-3.5 py-2 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-subtle)] disabled:opacity-50"
        >
          <Save className="h-3.5 w-3.5" />
          {initialSuite ? 'Update Suite' : 'Save as Suite'}
        </button>
        <button
          type="button"
          onClick={() => void handleRunNow()}
          disabled={busy}
          className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
        >
          <Play className="h-3.5 w-3.5" />
          {busy ? 'Starting...' : 'Run Benchmark'}
        </button>
      </div>
    </div>
  );
}
