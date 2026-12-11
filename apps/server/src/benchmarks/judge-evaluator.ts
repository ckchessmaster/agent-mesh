import { createHash, randomUUID } from 'node:crypto';
import type {
  BenchmarkCellDto,
  BenchmarkComparativeRanking,
  BenchmarkComparativeRankingEntry,
  BenchmarkJudgeCriterionScore,
  BenchmarkJudgeResult,
  BenchmarkRubricCriterion,
  JudgeConfig,
  TurnAttachmentInput,
} from '@agentmesh/shared';
import {
  DEFAULT_OPENROUTER_ANTHROPIC_BASE_URL,
  DEFAULT_OPENROUTER_OPENAI_BASE_URL,
  getDefaultOpenRouterBaseUrl,
} from '@agentmesh/shared';
import {
  resolveCompanionHealthCommand,
  type CliCompanionStore,
} from '../routing/companion-store.js';
import type { ProviderAccountDto, ProviderAccountStore } from '../routing/provider-store.js';
import type { RunnerDispatcher } from '../runner/runner-hub.js';
import type { AttachmentStorage } from '../storage/s3.js';

export interface EvaluateCellWithJudgeParams {
  cell: BenchmarkCellDto;
  promptContent: string;
  criteria?: BenchmarkRubricCriterion[];
  judgeConfig: JudgeConfig;
  judgeProvider: ProviderAccountDto;
  providerStore: ProviderAccountStore;
  companionStore?: CliCompanionStore;
  runnerHub: RunnerDispatcher;
  attachmentStorage?: AttachmentStorage;
  signal?: AbortSignal;
}

export interface EvaluateComparativeRankingParams {
  promptId: string;
  promptLabel: string;
  promptContent: string;
  cells: BenchmarkCellDto[];
  judgeConfig: JudgeConfig;
  judgeProvider: ProviderAccountDto;
  providerStore: ProviderAccountStore;
  companionStore?: CliCompanionStore;
  runnerHub: RunnerDispatcher;
  attachmentStorage?: AttachmentStorage;
  signal?: AbortSignal;
}

type OpenAiContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string; detail: 'high' | 'low' | 'auto' } };

async function readStreamToBase64(
  storage: AttachmentStorage,
  storageKey: string,
): Promise<string | null> {
  try {
    const res = await storage.getAttachmentStream(storageKey);
    if (!res) return null;
    const chunks: Buffer[] = [];
    for await (const chunk of res.stream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
    }
    return Buffer.concat(chunks).toString('base64');
  } catch {
    return null;
  }
}

async function loadCellScreenshotParts(
  cell: BenchmarkCellDto,
  attachmentStorage: AttachmentStorage | undefined,
  maxImages: number,
  detail: 'high' | 'low' | 'auto' = 'high',
): Promise<{ parts: OpenAiContentPart[]; labels: string[] }> {
  if (!attachmentStorage || !cell.artifact?.screenshots?.length) {
    return { parts: [], labels: [] };
  }
  const parts: OpenAiContentPart[] = [];
  const labels: string[] = [];
  const selected = cell.artifact.screenshots.slice(0, maxImages);
  for (const shot of selected) {
    const b64 = await readStreamToBase64(attachmentStorage, shot.storageKey);
    if (!b64) continue;
    parts.push({
      type: 'image_url',
      image_url: {
        url: `data:image/png;base64,${b64}`,
        detail,
      },
    });
    labels.push(shot.label);
  }
  return { parts, labels };
}

class JudgeHttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'JudgeHttpError';
  }
}

function isVisionUnsupportedError(err: unknown): boolean {
  if (err instanceof JudgeHttpError && (err.status === 400 || err.status === 422)) {
    return true;
  }
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
  return (
    msg.includes('http 400') ||
    msg.includes('http 422') ||
    msg.includes('image') ||
    msg.includes('vision') ||
    msg.includes('multimodal')
  );
}

function extractPromptAndAttachments(content: string | OpenAiContentPart[]): {
  prompt: string;
  attachments: TurnAttachmentInput[];
} {
  if (typeof content === 'string') {
    return { prompt: content, attachments: [] };
  }
  const textParts: string[] = [];
  const attachments: TurnAttachmentInput[] = [];
  let imageIndex = 0;
  for (const part of content) {
    if (part.type === 'text') {
      textParts.push(part.text);
    } else if (part.type === 'image_url') {
      imageIndex += 1;
      const match = /^data:([^;]+);base64,(.+)$/s.exec(part.image_url.url);
      if (match) {
        const mimeType = match[1]!;
        const contentBase64 = match[2]!;
        const ext = mimeType.split('/')[1]?.replace(/[^a-z0-9]/gi, '') || 'png';
        attachments.push({
          filename: `judge-screenshot-${imageIndex}.${ext}`,
          mimeType,
          contentBase64,
        });
      }
    }
  }
  return { prompt: textParts.join('\n\n'), attachments };
}

async function callCliJudgeModel(params: {
  judgeProvider: ProviderAccountDto;
  modelId: string;
  content: string | OpenAiContentPart[];
  creds: Awaited<ReturnType<ProviderAccountStore['getDecryptedCredentials']>>;
  companionStore?: CliCompanionStore;
  runnerHub: RunnerDispatcher;
  signal?: AbortSignal;
}): Promise<string> {
  const { judgeProvider, modelId, content, creds, companionStore, runnerHub, signal } = params;
  if (signal?.aborted) {
    throw new Error('Judge evaluation cancelled');
  }

  const { prompt, attachments } = extractPromptAndAttachments(content);

  let effectiveCommandPrefix = judgeProvider.commandPrefix;
  let companionHealthCommand: string[] | undefined;
  if (judgeProvider.companionId && companionStore) {
    const linked = await companionStore.getById(judgeProvider.companionId);
    if (linked && linked.enabled) {
      if (effectiveCommandPrefix.length === 0 && linked.binary) {
        effectiveCommandPrefix = [linked.binary];
      }
      companionHealthCommand = resolveCompanionHealthCommand(linked);
    }
  }

  const judgeSessionId = `bench-judge-${randomUUID()}`;
  const judgeTurnId = `turn-${randomUUID()}`;
  let streamedDeltas = '';
  let lastAssistantMessage = '';

  const onAbort = () => {
    void runnerHub
      .cancelTurn({
        sessionId: judgeSessionId,
        turnId: judgeTurnId,
        reason: 'Judge evaluation cancelled',
      })
      .catch(() => {});
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    const result = await runnerHub.dispatchTurn(
      {
        sessionId: judgeSessionId,
        turnId: judgeTurnId,
        repoLocalPath: null,
        repoRemoteUrl: null,
        worktreePath: `/scratch/${judgeSessionId}`,
        branchName: null,
        baseBranch: null,
        harness: judgeProvider.harnessType,
        accountId: judgeProvider.id,
        model: modelId,
        tier: 'high',
        phase: 'implement',
        mode: 'autopilot',
        prompt,
        cliProfile: creds?.cliProfile ?? null,
        ...(effectiveCommandPrefix.length > 0 ? { commandPrefix: effectiveCommandPrefix } : {}),
        ...(judgeProvider.httpTimeoutMs != null
          ? { httpTimeoutMs: judgeProvider.httpTimeoutMs }
          : {}),
        ...(companionHealthCommand && companionHealthCommand.length > 0
          ? { healthCheckCommand: companionHealthCommand }
          : {}),
        ...(creds?.env ? { env: creds.env } : {}),
        baseUrl: null,
        attachmentPaths: [],
        ...(attachments.length > 0 ? { attachments } : {}),
        homelabContextEnabled: false,
        homelabNamespaces: [],
        useWorktrees: false,
        computerUse: false,
        timeoutMs: 180_000,
      },
      {
        timeoutMs: 180_000,
        onEvent: (event) => {
          if (event.type === 'assistant_delta' && event.delta) {
            streamedDeltas += event.delta;
          } else if (event.type === 'assistant_message' && event.content) {
            lastAssistantMessage = event.content;
          }
        },
      },
    );

    if (result.status !== 'completed') {
      throw new Error(result.error || `Judge CLI turn ${result.status}`);
    }

    return result.finalText || lastAssistantMessage || streamedDeltas;
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}

async function callJudgeModel(params: {
  judgeProvider: ProviderAccountDto;
  modelId: string;
  content: string | OpenAiContentPart[];
  maxTokens: number;
  providerStore: ProviderAccountStore;
  companionStore?: CliCompanionStore;
  runnerHub: RunnerDispatcher;
  signal?: AbortSignal;
}): Promise<string> {
  const {
    judgeProvider,
    modelId,
    content,
    maxTokens,
    providerStore,
    companionStore,
    runnerHub,
    signal,
  } = params;
  const requestBody = {
    model: modelId,
    messages: [{ role: 'user', content }],
    stream: false,
    max_tokens: maxTokens,
    temperature: 0,
  };

  const creds = await providerStore.getDecryptedCredentials(judgeProvider.id);

  if (judgeProvider.kind === 'strata') {
    const runnerId =
      judgeProvider.strataRunnerId ??
      runnerHub.findStrataRunnerForBaseUrl?.(judgeProvider.baseUrl)?.runnerId;
    const instanceId = judgeProvider.strataInstanceId ?? 'default';
    if (!runnerId || !runnerHub.strataHttpRequest) {
      throw new Error(`Strata runner unavailable for judge provider "${judgeProvider.name}"`);
    }

    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (creds?.apiKey) headers.authorization = `Bearer ${creds.apiKey}`;
    const bodyBase64 = Buffer.from(JSON.stringify(requestBody), 'utf8').toString('base64');

    let httpStatus = 200;
    let responseBody = '';
    await new Promise<void>((resolve, reject) => {
      const handle = runnerHub.strataHttpRequest!({
        runnerId,
        instanceId,
        method: 'POST',
        path: '/v1/chat/completions',
        headers,
        bodyBase64,
        timeoutMs: 120_000,
        onHead: (status) => {
          httpStatus = status;
        },
        onChunk: (chunk) => {
          responseBody += chunk.toString('utf8');
        },
        onEnd: (result) => {
          if (result.error) {
            reject(new Error(result.error));
            return;
          }
          if (httpStatus >= 400) {
            reject(
              new JudgeHttpError(
                httpStatus,
                `Judge HTTP ${httpStatus}: ${responseBody.slice(0, 300)}`,
              ),
            );
            return;
          }
          resolve();
        },
      });
      if (signal) {
        signal.addEventListener('abort', () => handle.abort(), { once: true });
      }
    });
    const json = JSON.parse(responseBody) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    return json.choices?.[0]?.message?.content ?? '';
  }

  if (judgeProvider.kind === 'openrouter' || judgeProvider.kind === 'custom') {
    const rawBaseUrl =
      judgeProvider.kind === 'openrouter'
        ? judgeProvider.baseUrl || getDefaultOpenRouterBaseUrl(judgeProvider.harnessType)
        : judgeProvider.baseUrl;
    const baseUrl =
      judgeProvider.kind === 'openrouter' &&
      rawBaseUrl?.replace(/\/+$/, '') === DEFAULT_OPENROUTER_ANTHROPIC_BASE_URL
        ? DEFAULT_OPENROUTER_OPENAI_BASE_URL
        : rawBaseUrl;
    if (!baseUrl) {
      throw new Error(`Judge provider "${judgeProvider.name}" has no baseUrl`);
    }
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (creds?.apiKey) headers.authorization = `Bearer ${creds.apiKey}`;
    const endpoint = `${baseUrl.replace(/\/+$/, '')}/chat/completions`;
    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(requestBody),
      signal,
    });
    if (!res.ok) {
      throw new JudgeHttpError(
        res.status,
        `Judge HTTP ${res.status}: ${(await res.text().catch(() => '')).slice(0, 300)}`,
      );
    }
    const json = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    return json.choices?.[0]?.message?.content ?? '';
  }

  if (judgeProvider.kind === 'cli') {
    return callCliJudgeModel({
      judgeProvider,
      modelId,
      content,
      creds,
      companionStore,
      runnerHub,
      signal,
    });
  }

  throw new Error(
    `Judge provider "${judgeProvider.name}" (kind: ${judgeProvider.kind}) is not supported`,
  );
}

export function buildJudgePrompt(params: {
  promptContent: string;
  outputText: string;
  artifactHtml?: string | null;
  artifactTelemetry?: {
    kind: string;
    captureStatus: string;
    runtimeErrorCount: number;
    nonEmptyRender?: boolean | null;
    animationDeltaPct?: number | null;
    truncatedOutputWarning?: boolean;
    consoleLogs?: Array<{ level: string; text: string }>;
    screenshotLabels?: string[];
  };
  diffPatch?: string;
  verifySummary?: string;
  rubric: string;
  criteria?: BenchmarkRubricCriterion[];
  scaleMax: number;
}): string {
  const parts = [
    'You are an impartial, strict multimodal benchmark evaluator. Inspect the source code, runtime telemetry, and any attached browser screenshots.',
    '',
    `Overall Rubric (score from 0 to ${params.scaleMax}):`,
    params.rubric,
  ];

  if (params.criteria && params.criteria.length > 0) {
    parts.push('', 'Structured Checklist Criteria:');
    for (const c of params.criteria) {
      const critMax = c.weight > 0 ? c.weight : 10;
      parts.push(`- [${c.id}] ${c.name} (maxScore: ${critMax}): ${c.description}`);
    }
  }

  parts.push('', 'Original Prompt:', '```', params.promptContent.slice(0, 8000), '```');

  if (params.artifactHtml) {
    parts.push(
      '',
      'Extracted Renderable Artifact (HTML/SVG):',
      '```html',
      params.artifactHtml.slice(0, 48_000),
      '```',
    );
  } else {
    parts.push('', 'Candidate Output:', '```', params.outputText.slice(0, 24_000), '```');
  }

  if (params.artifactTelemetry) {
    const t = params.artifactTelemetry;
    parts.push(
      '',
      'Headless Browser Telemetry:',
      `- Artifact Kind: ${t.kind}`,
      `- Capture Status: ${t.captureStatus}`,
      `- Runtime Console/Page Errors: ${t.runtimeErrorCount}`,
      `- Non-Empty Render: ${t.nonEmptyRender === null || t.nonEmptyRender === undefined ? 'unknown' : String(t.nonEmptyRender)}`,
      `- Frame Animation Delta: ${t.animationDeltaPct !== null && t.animationDeltaPct !== undefined ? `${t.animationDeltaPct}%` : 'unknown'}`,
      `- Truncated Output Warning: ${t.truncatedOutputWarning ? 'YES (model output appeared cut off)' : 'no'}`,
    );
    if (t.screenshotLabels && t.screenshotLabels.length > 0) {
      parts.push(`- Attached Screenshots (in order): ${t.screenshotLabels.join(', ')}`);
    }
    if (t.consoleLogs && t.consoleLogs.length > 0) {
      parts.push(
        'Console Logs:',
        '```',
        t.consoleLogs
          .slice(0, 15)
          .map((l) => `[${l.level}] ${l.text}`)
          .join('\n'),
        '```',
      );
    }
  }

  if (params.diffPatch) {
    parts.push('', 'Git Diff:', '```diff', params.diffPatch.slice(0, 8000), '```');
  }
  if (params.verifySummary) {
    parts.push('', 'Verification Output:', '```', params.verifySummary.slice(0, 4000), '```');
  }

  if (params.criteria && params.criteria.length > 0) {
    parts.push(
      '',
      `Respond ONLY with valid JSON matching: {"score": <number 0..${params.scaleMax}>, "visualSummary": "<2-3 sentence summary of rendered visuals & interactivity>", "rationale": "<concise explanation>", "criteriaScores": [{"criterionId": "<id>", "name": "<name>", "score": <number>, "maxScore": <number>, "notes": "<specific observation>"}]}`,
    );
  } else {
    parts.push(
      '',
      `Respond ONLY with valid JSON matching: {"score": <number 0..${params.scaleMax}>, "visualSummary": "<concise visual summary if applicable>", "rationale": "<concise explanation>"}`,
    );
  }

  return parts.join('\n');
}

function extractJsonObject(raw: string): string {
  const trimmed = raw.trim();
  const fencedMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fencedMatch?.[1]?.trim() ?? trimmed;
  const jsonStart = candidate.indexOf('{');
  const jsonEnd = candidate.lastIndexOf('}');
  return jsonStart >= 0 && jsonEnd > jsonStart ? candidate.slice(jsonStart, jsonEnd + 1) : candidate;
}

export function parseJudgeResponseJson(
  raw: string,
  scaleMax: number,
  expectedCriteria?: BenchmarkRubricCriterion[],
): {
  score: number;
  rationale: string;
  visualSummary?: string;
  criteriaScores?: BenchmarkJudgeCriterionScore[];
} {
  const jsonText = extractJsonObject(raw);
  const parsed = JSON.parse(jsonText) as {
    score?: unknown;
    rationale?: unknown;
    visualSummary?: unknown;
    criteriaScores?: unknown;
  };
  const rawScore = Number(parsed.score);
  if (!Number.isFinite(rawScore)) {
    throw new Error('Judge response JSON missing numeric "score"');
  }
  const clamped = Math.max(0, Math.min(scaleMax, rawScore));
  const rationale =
    typeof parsed.rationale === 'string' && parsed.rationale.trim()
      ? parsed.rationale.trim()
      : 'No rationale provided.';
  const visualSummary =
    typeof parsed.visualSummary === 'string' && parsed.visualSummary.trim()
      ? parsed.visualSummary.trim()
      : undefined;

  let criteriaScores: BenchmarkJudgeCriterionScore[] | undefined;
  if (Array.isArray(parsed.criteriaScores)) {
    const out: BenchmarkJudgeCriterionScore[] = [];
    for (const item of parsed.criteriaScores) {
      if (!item || typeof item !== 'object') continue;
      const entry = item as Record<string, unknown>;
      const criterionId =
        typeof entry.criterionId === 'string' && entry.criterionId.trim()
          ? entry.criterionId.trim()
          : `c-${out.length + 1}`;
      const matched = expectedCriteria?.find((c) => c.id === criterionId);
      const name =
        typeof entry.name === 'string' && entry.name.trim()
          ? entry.name.trim()
          : matched?.name ?? criterionId;
      const fallbackMax = matched && matched.weight > 0 ? matched.weight : 10;
      const parsedMax = Number(entry.maxScore);
      const maxScore =
        Number.isFinite(parsedMax) && parsedMax > 0 ? parsedMax : fallbackMax;
      const parsedCritScore = Number(entry.score);
      if (!Number.isFinite(parsedCritScore)) continue;
      const clampedCrit = Math.max(0, Math.min(maxScore, parsedCritScore));
      out.push({
        criterionId,
        name,
        score: Number(clampedCrit.toFixed(2)),
        maxScore,
        notes: typeof entry.notes === 'string' ? entry.notes.trim() : '',
      });
    }
    if (out.length > 0) {
      criteriaScores = out;
    }
  }

  return {
    score: Number(clamped.toFixed(2)),
    rationale,
    ...(visualSummary ? { visualSummary } : {}),
    ...(criteriaScores ? { criteriaScores } : {}),
  };
}

export async function evaluateCellWithJudge(
  params: EvaluateCellWithJudgeParams,
): Promise<BenchmarkJudgeResult> {
  const {
    cell,
    promptContent,
    criteria,
    judgeConfig,
    judgeProvider,
    providerStore,
    companionStore,
    runnerHub,
    attachmentStorage,
    signal,
  } = params;
  const modelId = judgeConfig.modelId || judgeProvider.modelId;
  const scaleMax = judgeConfig.scaleMax ?? 10;
  const effectiveCriteria =
    criteria && criteria.length > 0 ? criteria : judgeConfig.criteria;

  const verifySummary = cell.verifyOutput
    ? `command: ${cell.verifyOutput.command}\nexitCode: ${cell.verifyOutput.exitCode}\nstdout:\n${cell.verifyOutput.stdout}\nstderr:\n${cell.verifyOutput.stderr}`
    : undefined;

  const wantVision = judgeConfig.includeScreenshots !== false;
  const loadedScreenshots = wantVision
    ? await loadCellScreenshotParts(cell, attachmentStorage, 4, 'high')
    : { parts: [], labels: [] };

  const promptText = buildJudgePrompt({
    promptContent,
    outputText: cell.outputText ?? '',
    artifactHtml: cell.artifact?.htmlContent ?? null,
    artifactTelemetry: cell.artifact
      ? {
          kind: cell.artifact.kind,
          captureStatus: cell.artifact.captureStatus,
          runtimeErrorCount: cell.artifact.runtimeErrorCount,
          nonEmptyRender: cell.artifact.nonEmptyRender,
          animationDeltaPct: cell.artifact.animationDeltaPct,
          truncatedOutputWarning: cell.artifact.truncatedOutputWarning,
          consoleLogs: cell.artifact.consoleLogs,
          screenshotLabels: loadedScreenshots.labels,
        }
      : undefined,
    diffPatch: cell.diffSummary?.patch,
    verifySummary,
    rubric: judgeConfig.rubric,
    criteria: effectiveCriteria,
    scaleMax,
  });

  try {
    let rawContent = '';
    let usedVision = loadedScreenshots.parts.length > 0;

    if (usedVision) {
      try {
        rawContent = await callJudgeModel({
          judgeProvider,
          modelId,
          content: [{ type: 'text', text: promptText }, ...loadedScreenshots.parts],
          maxTokens: 1500,
          providerStore,
          companionStore,
          runnerHub,
          signal,
        });
      } catch (err) {
        if (!isVisionUnsupportedError(err)) {
          throw err;
        }
        // Fallback cleanly to text-only evaluation if judge model does not accept images
        usedVision = false;
        rawContent = await callJudgeModel({
          judgeProvider,
          modelId,
          content: promptText,
          maxTokens: 1500,
          providerStore,
          companionStore,
          runnerHub,
          signal,
        });
      }
    } else {
      rawContent = await callJudgeModel({
        judgeProvider,
        modelId,
        content: promptText,
        maxTokens: 1500,
        providerStore,
        companionStore,
        runnerHub,
        signal,
      });
    }

    const parsed = parseJudgeResponseJson(rawContent, scaleMax, effectiveCriteria);
    return {
      score: parsed.score,
      maxScore: scaleMax,
      rationale: parsed.rationale,
      providerId: judgeProvider.id,
      modelId,
      judgedAt: new Date().toISOString(),
      usedVision,
      ...(parsed.visualSummary ? { visualSummary: parsed.visualSummary } : {}),
      ...(parsed.criteriaScores ? { criteriaScores: parsed.criteriaScores } : {}),
    };
  } catch (err) {
    return {
      score: 0,
      maxScore: scaleMax,
      rationale: 'Judge evaluation failed',
      providerId: judgeProvider.id,
      modelId,
      judgedAt: new Date().toISOString(),
      usedVision: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function deterministicShuffle<T>(items: T[], seedInput: string): T[] {
  const arr = [...items];
  const digest = createHash('sha256').update(seedInput).digest();
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const byte = digest[i % digest.length] ?? i;
    const j = byte % (i + 1);
    const tmp = arr[i]!;
    arr[i] = arr[j]!;
    arr[j] = tmp;
  }
  return arr;
}

export async function evaluateComparativeRanking(
  params: EvaluateComparativeRankingParams,
): Promise<BenchmarkComparativeRanking> {
  const {
    promptId,
    promptLabel,
    promptContent,
    cells,
    judgeConfig,
    judgeProvider,
    providerStore,
    companionStore,
    runnerHub,
    attachmentStorage,
    signal,
  } = params;
  const modelId = judgeConfig.modelId || judgeProvider.modelId;

  const seed = `${promptId}:${cells.map((c) => c.id).sort().join(',')}`;
  const shuffled = deterministicShuffle(cells, seed);
  const labelToCell = new Map<string, BenchmarkCellDto>();

  const candidateSections: string[] = [];
  const allImageParts: OpenAiContentPart[] = [];
  const wantVision = judgeConfig.includeScreenshots !== false;
  const maxImagesPerCandidate = shuffled.length <= 3 ? 2 : 1;

  for (let i = 0; i < shuffled.length; i += 1) {
    const cell = shuffled[i]!;
    const anonLabel = `Candidate ${String.fromCharCode(65 + i)}`;
    labelToCell.set(anonLabel, cell);

    const shots = wantVision
      ? await loadCellScreenshotParts(cell, attachmentStorage, maxImagesPerCandidate, 'low')
      : { parts: [], labels: [] };
    for (const part of shots.parts) {
      if (allImageParts.length < 6) {
        allImageParts.push(part);
      }
    }

    const lines = [
      `### ${anonLabel}`,
      `- Runtime Errors: ${cell.artifact?.runtimeErrorCount ?? 0}`,
      `- Non-Empty Render: ${cell.artifact?.nonEmptyRender ?? 'unknown'}`,
      `- Animation Delta: ${cell.artifact?.animationDeltaPct !== null && cell.artifact?.animationDeltaPct !== undefined ? `${cell.artifact.animationDeltaPct}%` : 'unknown'}`,
      `- Individual Judge Score: ${cell.judgeResult ? `${cell.judgeResult.score}/${cell.judgeResult.maxScore}` : 'unscored'}`,
      `- Individual Judge Summary: ${cell.judgeResult?.visualSummary ?? cell.judgeResult?.rationale ?? 'N/A'}`,
    ];
    if (shots.labels.length > 0) {
      lines.push(`- Attached Screenshots: ${shots.labels.join(', ')}`);
    }
    if (cell.artifact?.htmlContent) {
      lines.push('```html', cell.artifact.htmlContent.slice(0, 8000), '```');
    } else if (cell.outputText) {
      lines.push('```', cell.outputText.slice(0, 4000), '```');
    }
    candidateSections.push(lines.join('\n'));
  }

  const promptText = [
    'You are an impartial head-to-head benchmark judge. Rank all anonymized candidates from best (#1) to worst for the task below.',
    '',
    'Task Prompt:',
    '```',
    promptContent.slice(0, 4000),
    '```',
    '',
    ...candidateSections,
    '',
    'Respond ONLY with valid JSON matching:',
    '{"verdict": "<2-3 sentence comparative synthesis explaining why #1 beat the rest>", "rankings": [{"candidateLabel": "Candidate A", "rank": 1, "summary": "<concise strength/weakness>"}]}',
  ].join('\n');

  try {
    let rawContent = '';
    let usedVision = allImageParts.length > 0;
    if (usedVision) {
      try {
        rawContent = await callJudgeModel({
          judgeProvider,
          modelId,
          content: [{ type: 'text', text: promptText }, ...allImageParts],
          maxTokens: 1200,
          providerStore,
          companionStore,
          runnerHub,
          signal,
        });
      } catch (err) {
        if (!isVisionUnsupportedError(err)) throw err;
        usedVision = false;
        rawContent = await callJudgeModel({
          judgeProvider,
          modelId,
          content: promptText,
          maxTokens: 1200,
          providerStore,
          companionStore,
          runnerHub,
          signal,
        });
      }
    } else {
      rawContent = await callJudgeModel({
        judgeProvider,
        modelId,
        content: promptText,
        maxTokens: 1200,
        providerStore,
        companionStore,
        runnerHub,
        signal,
      });
    }

    const parsed = JSON.parse(extractJsonObject(rawContent)) as {
      verdict?: unknown;
      rankings?: Array<{ candidateLabel?: unknown; rank?: unknown; summary?: unknown }>;
    };

    const rankings: BenchmarkComparativeRankingEntry[] = [];
    const seenCells = new Set<string>();
    for (const item of parsed.rankings ?? []) {
      const label = typeof item.candidateLabel === 'string' ? item.candidateLabel.trim() : '';
      const cell = labelToCell.get(label);
      if (!cell || seenCells.has(cell.id)) continue;
      seenCells.add(cell.id);
      const rankNum = Number(item.rank);
      rankings.push({
        rank: Number.isFinite(rankNum) && rankNum > 0 ? Math.round(rankNum) : rankings.length + 1,
        cellId: cell.id,
        targetLabel: cell.targetLabel,
        score: cell.judgeResult?.score ?? null,
        summary: typeof item.summary === 'string' ? item.summary.trim() : '',
      });
    }

    rankings.sort((a, b) => a.rank - b.rank);

    return {
      promptId,
      promptLabel,
      providerId: judgeProvider.id,
      modelId,
      usedVision,
      verdict:
        typeof parsed.verdict === 'string' && parsed.verdict.trim()
          ? parsed.verdict.trim()
          : 'Comparative ranking completed.',
      rankings,
      judgedAt: new Date().toISOString(),
    };
  } catch (err) {
    return {
      promptId,
      promptLabel,
      providerId: judgeProvider.id,
      modelId,
      usedVision: false,
      verdict: 'Comparative ranking failed',
      rankings: [],
      judgedAt: new Date().toISOString(),
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
