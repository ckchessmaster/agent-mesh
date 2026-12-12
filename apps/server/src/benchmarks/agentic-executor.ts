import {
  formatProviderModelOverride,
  type AgenticConfig,
  type AgenticPrompt,
  type BenchmarkCellArtifact,
  type BenchmarkCellDto,
  type BenchmarkDiffSummary,
  type BenchmarkMetrics,
  type BenchmarkVerifyOutput,
} from '@agentmesh/shared';
import type { ProviderAccountDto } from '../routing/provider-store.js';
import type { UsageLedgerStore } from '../routing/usage-store.js';
import type { RunnerDispatcher } from '../runner/runner-hub.js';
import type { SessionOrchestrator } from '../sessions/session-orchestrator.js';
import type { SessionStore } from '../sessions/session-store.js';
import type { AttachmentStorage } from '../storage/s3.js';
import { captureAndStoreCellArtifact } from './artifact-capture.js';

export interface ExecuteAgenticCellParams {
  cell: BenchmarkCellDto;
  provider: ProviderAccountDto;
  prompt: AgenticPrompt;
  config: AgenticConfig;
  sessionOrchestrator: SessionOrchestrator;
  sessionStore: SessionStore;
  usageStore?: UsageLedgerStore;
  runnerHub: RunnerDispatcher;
  attachmentStorage?: AttachmentStorage;
  signal: AbortSignal;
  onSessionCreated?: (sessionId: string) => Promise<void> | void;
  onVerifying?: () => Promise<void> | void;
  onCapturing?: () => Promise<void> | void;
}

export interface ExecuteAgenticCellResult {
  sessionId: string;
  outputText: string;
  diffSummary: BenchmarkDiffSummary | null;
  verifyOutput: BenchmarkVerifyOutput | null;
  artifact: BenchmarkCellArtifact | null;
  metrics: BenchmarkMetrics;
}

export async function executeAgenticCell(
  params: ExecuteAgenticCellParams,
): Promise<ExecuteAgenticCellResult> {
  const {
    cell,
    provider,
    prompt,
    config,
    sessionOrchestrator,
    sessionStore,
    usageStore,
    runnerHub,
    attachmentStorage,
    signal,
    onSessionCreated,
    onVerifying,
    onCapturing,
  } = params;

  if (signal.aborted) {
    throw new Error('Benchmark cell cancelled');
  }

  const runShort = cell.runId.slice(0, 8);
  const cellShort = cell.id.slice(0, 8);
  const modelId = cell.modelId || provider.modelId;
  const routingOverride = formatProviderModelOverride(provider.id, modelId);

  const { session } = await sessionOrchestrator.createSession({
    title: `[Bench] ${cell.targetLabel} — ${prompt.label}`.slice(0, 120),
    repoId: config.repoId ?? null,
    branchName: config.repoId ? `bench/${runShort}/${cellShort}` : null,
    mode: config.mode ?? 'autopilot',
    phase: config.mode === 'grill_me' ? 'grill_me' : 'implement',
    routingOverride,
    homelabContextEnabled: false,
    computerUse: false,
    memoryEnabled: false,
    requiredLabels: config.requiredLabels ?? [],
    benchmarkCellId: cell.id,
  });

  if (onSessionCreated) {
    await onSessionCreated(session.id);
  }

  const onAbort = () => {
    void sessionOrchestrator.cancelActiveTurn(session.id, 'Benchmark run cancelled').catch(() => {});
  };
  signal.addEventListener('abort', onAbort, { once: true });

  const startedAtMs = Date.now();
  try {
    await sessionOrchestrator.sendMessage(session.id, {
      content: prompt.content,
    });
    await sessionOrchestrator.waitForSessionIdle(session.id);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }

  if (signal.aborted) {
    throw new Error('Benchmark cell cancelled');
  }

  const finishedAtMs = Date.now();
  const totalDurationMs = Math.max(1, finishedAtMs - startedAtMs);

  const refreshedSession = await sessionStore.getById(session.id);
  const messages = await sessionStore.listMessages(session.id);
  const assistantMessages = messages.filter((m) => m.role === 'assistant');
  const lastAssistant = assistantMessages[assistantMessages.length - 1];
  const outputText = assistantMessages.map((m) => m.content).filter(Boolean).join('\n\n---\n\n');

  if (refreshedSession?.status === 'error' && !outputText) {
    throw new Error('Agentic turn ended in error state with no output');
  }

  let inputTokens = 0;
  let outputTokens = 0;
  let cachedPromptTokens: number | undefined;
  let estimatedCostUsd = 0;
  if (usageStore) {
    const entries = await usageStore.list({ sessionIds: [session.id] });
    for (const entry of entries) {
      inputTokens += entry.inputTokens ?? 0;
      outputTokens += entry.outputTokens ?? 0;
      cachedPromptTokens = (cachedPromptTokens ?? 0) + (entry.cacheReadTokens ?? 0);
      estimatedCostUsd += entry.costUsd ?? 0;
    }
  }

  let diffSummary: BenchmarkDiffSummary | null = null;
  let verifyOutput: BenchmarkVerifyOutput | null = null;
  let artifact: BenchmarkCellArtifact | null = null;

  const worktreePath =
    refreshedSession?.worktreePath ??
    session.worktreePath ??
    (config.repoId ? `/workspaces/sessions/${session.id}` : null);

  // Pin capture/verify RPCs to the runner that executed the session's turn:
  // it owns the workspace directory (scratch dirs are runner-local).
  const sessionRunnerId = runnerHub.getLastRunnerForSession?.(session.id);

  if (config.repoId) {
    try {
      const diff = await sessionOrchestrator.getDiff(session.id, {
        includeUntracked: true,
        maxBytes: 256 * 1024,
      });
      const files = diff.files ?? [];
      let additions = 0;
      let deletions = 0;
      for (const f of files) {
        additions += f.additions ?? 0;
        deletions += f.deletions ?? 0;
      }
      diffSummary = {
        branchName: diff.branchName ?? session.branchName ?? null,
        baseBranch: diff.baseBranch ?? config.baseBranch ?? null,
        filesChanged: files.length,
        additions,
        deletions,
        files,
        patch: diff.patch ?? '',
        truncated: diff.truncated ?? false,
      };
    } catch {
      // Diff capture is best-effort
    }

    if (config.verifyCommand && runnerHub.requestBenchmarkVerify) {
      if (onVerifying) {
        await onVerifying();
      }
      try {
        const res = await runnerHub.requestBenchmarkVerify({
          runnerId: sessionRunnerId,
          sessionId: session.id,
          worktreePath: worktreePath!,
          command: config.verifyCommand,
          timeoutMs: config.verifyTimeoutMs ?? 120_000,
        });
        verifyOutput = {
          command: config.verifyCommand,
          exitCode: res.exitCode,
          stdout: res.stdout,
          stderr: res.stderr,
          durationMs: res.durationMs,
          timedOut: res.timedOut,
          error: res.error ?? null,
        };
      } catch (err) {
        verifyOutput = {
          command: config.verifyCommand,
          exitCode: -1,
          stdout: '',
          stderr: '',
          durationMs: 0,
          timedOut: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }
  }

  // Extract & capture visual artifact BEFORE cleaning up the worktree
  artifact = await captureAndStoreCellArtifact({
    runId: cell.runId,
    cellId: cell.id,
    outputText,
    artifactKind: prompt.artifactKind,
    captureProbe: prompt.captureProbe,
    worktreePath,
    runnerId: sessionRunnerId,
    runnerHub,
    attachmentStorage,
    onCapturing,
  });

  if (config.repoId && config.cleanupWorktree !== false && session.worktreePath) {
    try {
      await runnerHub.requestWorktreeCleanup({
        repoLocalPath: session.worktreePath,
        worktreePaths: [session.worktreePath],
        pruneAllMerged: false,
      });
    } catch {
      // Worktree cleanup is best-effort
    }
  }

  const metrics: BenchmarkMetrics = {
    totalDurationMs: lastAssistant?.turnDurationMs ?? totalDurationMs,
    inputTokens,
    outputTokens,
    ...(cachedPromptTokens !== undefined ? { cachedPromptTokens } : {}),
    estimatedCostUsd: Number(estimatedCostUsd.toFixed(6)),
    ...(verifyOutput !== null
      ? {
          verifyExitCode: verifyOutput.exitCode,
          verifyDurationMs: verifyOutput.durationMs,
        }
      : {}),
  };

  return {
    sessionId: session.id,
    outputText,
    diffSummary,
    verifyOutput,
    artifact,
    metrics,
  };
}
