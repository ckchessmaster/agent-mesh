import type {
  BenchmarkCellDto,
  BenchmarkMetrics,
  InferenceConfig,
  InferencePrompt,
  StrataRequestRecord,
} from '@agentmesh/shared';
import {
  DEFAULT_OPENROUTER_ANTHROPIC_BASE_URL,
  DEFAULT_OPENROUTER_OPENAI_BASE_URL,
  getDefaultOpenRouterBaseUrl,
} from '@agentmesh/shared';
import type { ProviderAccountDto, ProviderAccountStore } from '../routing/provider-store.js';
import type { RunnerDispatcher } from '../runner/runner-hub.js';
import type { StrataTelemetryStore } from '../strata/strata-telemetry-store.js';

export interface ExecuteInferenceCellParams {
  cell: BenchmarkCellDto;
  provider: ProviderAccountDto;
  providerStore: ProviderAccountStore;
  runnerHub: RunnerDispatcher;
  strataTelemetryStore?: StrataTelemetryStore;
  prompt: InferencePrompt;
  config: InferenceConfig;
  systemPromptOverride?: string;
  signal: AbortSignal;
  onProgress?: (update: { delta?: string; tokensSoFar?: number }) => void;
}

export interface ExecuteInferenceCellResult {
  outputText: string;
  metrics: BenchmarkMetrics;
}

const FILLER_SENTENCE =
  'The quick brown fox jumps over the lazy dog while analyzing distributed systems telemetry and benchmark latency. ';

/**
 * Deterministically pads a prompt with synthetic context up to approximately
 * `targetContextTokens` (~4 chars/token) while keeping the real prompt at the end.
 */
export function buildContextPaddedPrompt(promptContent: string, targetContextTokens: number): string {
  if (!targetContextTokens || targetContextTokens <= 0) {
    return promptContent;
  }
  const targetChars = Math.max(0, targetContextTokens * 4 - promptContent.length - 128);
  if (targetChars <= 0) {
    return promptContent;
  }

  const chunks: string[] = [
    '[BEGIN SYNTHETIC CONTEXT PADDING]\n',
  ];
  let currentLen = chunks[0]!.length;
  let lineNum = 1;
  while (currentLen < targetChars) {
    const line = `[ctx:${lineNum}] ${FILLER_SENTENCE}\n`;
    chunks.push(line);
    currentLen += line.length;
    lineNum += 1;
  }
  chunks.push('[END SYNTHETIC CONTEXT PADDING]\n\n');
  chunks.push(promptContent);
  return chunks.join('');
}

interface ParsedSseResult {
  outputText: string;
  ttftMs: number | undefined;
  firstTokenAtMs: number | undefined;
  inputTokens: number;
  outputTokens: number;
  cachedPromptTokens: number | undefined;
  reportedCostUsd: number | undefined;
}

function parseOpenAiSseLines(
  buffer: string,
  state: {
    startedAtMs: number;
    firstTokenAtMs?: number;
    outputText: string;
    inputTokens: number;
    outputTokens: number;
    cachedPromptTokens?: number;
    reportedCostUsd?: number;
    chunkCount: number;
  },
  onProgress?: (update: { delta?: string; tokensSoFar?: number }) => void,
): string {
  const lines = buffer.split(/\r?\n/);
  const remainder = lines.pop() ?? '';

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || !line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (data === '[DONE]') continue;

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(data) as Record<string, unknown>;
    } catch {
      continue;
    }

    const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
    const firstChoice = choices[0] as Record<string, unknown> | undefined;
    const delta = firstChoice?.delta as Record<string, unknown> | undefined;
    const contentPiece =
      typeof delta?.content === 'string'
        ? delta.content
        : typeof delta?.reasoning_content === 'string'
          ? delta.reasoning_content
          : typeof delta?.reasoning === 'string'
            ? delta.reasoning
            : '';

    if (contentPiece) {
      if (state.firstTokenAtMs === undefined) {
        state.firstTokenAtMs = Date.now();
      }
      state.outputText += contentPiece;
      state.chunkCount += 1;
      if (onProgress && state.chunkCount % 4 === 0) {
        onProgress({ delta: contentPiece, tokensSoFar: state.chunkCount });
      }
    }

    const usage = parsed.usage as Record<string, unknown> | undefined;
    if (usage && typeof usage === 'object') {
      if (typeof usage.prompt_tokens === 'number') {
        state.inputTokens = Math.max(0, Math.round(usage.prompt_tokens));
      }
      if (typeof usage.completion_tokens === 'number') {
        state.outputTokens = Math.max(0, Math.round(usage.completion_tokens));
      }
      const promptDetails = usage.prompt_tokens_details as Record<string, unknown> | undefined;
      if (promptDetails && typeof promptDetails.cached_tokens === 'number') {
        state.cachedPromptTokens = Math.max(0, Math.round(promptDetails.cached_tokens));
      }
      if (typeof usage.cost === 'number' && Number.isFinite(usage.cost)) {
        state.reportedCostUsd = Math.max(0, usage.cost);
      }
    }
  }

  return remainder;
}

export async function executeInferenceCell(
  params: ExecuteInferenceCellParams,
): Promise<ExecuteInferenceCellResult> {
  const {
    cell,
    provider,
    providerStore,
    runnerHub,
    strataTelemetryStore,
    prompt,
    config,
    systemPromptOverride,
    signal,
    onProgress,
  } = params;

  if (signal.aborted) {
    throw new Error('Benchmark cell cancelled');
  }

  const modelId = cell.modelId || provider.modelId;
  const userContent = buildContextPaddedPrompt(prompt.content, cell.contextLength);
  const systemPrompt = systemPromptOverride ?? prompt.systemPrompt;

  const messages: Array<{ role: string; content: string }> = [];
  if (systemPrompt && systemPrompt.trim()) {
    messages.push({ role: 'system', content: systemPrompt.trim() });
  }
  messages.push({ role: 'user', content: userContent });

  const requestBody = {
    model: modelId,
    messages,
    stream: true,
    stream_options: { include_usage: true },
    max_tokens: config.maxOutputTokens,
    ...(config.temperature !== undefined ? { temperature: config.temperature } : {}),
  };

  const startedAtMs = Date.now();
  const state = {
    startedAtMs,
    firstTokenAtMs: undefined as number | undefined,
    outputText: '',
    inputTokens: Math.ceil((userContent.length + (systemPrompt?.length ?? 0)) / 4),
    outputTokens: 0,
    cachedPromptTokens: undefined as number | undefined,
    reportedCostUsd: undefined as number | undefined,
    chunkCount: 0,
  };

  let peakVramMb: number | undefined;
  let peakRamMb: number | undefined;
  const strataRecordRef: { current: StrataRequestRecord | null } = { current: null };

  if (provider.kind === 'strata') {
    const runnerId =
      cell.strataRunnerId ??
      provider.strataRunnerId ??
      runnerHub.findStrataRunnerForBaseUrl?.(provider.baseUrl)?.runnerId;
    const instanceId = cell.strataInstanceId ?? provider.strataInstanceId ?? 'default';

    if (!runnerId || !runnerHub.strataHttpRequest) {
      throw new Error(
        `Strata runner is unavailable for provider "${provider.name}" (${provider.id})`,
      );
    }

    const unsubscribeTelemetry = strataTelemetryStore?.subscribe((evt) => {
      if (evt.type === 'sample' && evt.runnerId === runnerId && evt.instanceId === instanceId) {
        if (typeof evt.sample.gpu?.vramUsedMb === 'number') {
          peakVramMb = Math.max(peakVramMb ?? 0, evt.sample.gpu.vramUsedMb);
        }
        if (typeof evt.sample.memoryUsedMb === 'number') {
          peakRamMb = Math.max(peakRamMb ?? 0, evt.sample.memoryUsedMb);
        }
      }
    });

    try {
      const creds = await providerStore.getDecryptedCredentials(provider.id);
      const headers: Record<string, string> = {
        'content-type': 'application/json',
        accept: 'text/event-stream',
      };
      if (creds?.apiKey) {
        headers.authorization = `Bearer ${creds.apiKey}`;
      }

      const bodyBase64 = Buffer.from(JSON.stringify(requestBody), 'utf8').toString('base64');
      let sseRemainder = '';
      let httpStatus = 200;
      let errorBody = '';

      await new Promise<void>((resolve, reject) => {
        if (signal.aborted) {
          reject(new Error('Benchmark cell cancelled'));
          return;
        }

        const handle = runnerHub.strataHttpRequest!({
          runnerId,
          instanceId,
          method: 'POST',
          path: '/v1/chat/completions',
          headers,
          bodyBase64,
          timeoutMs: 10 * 60_000,
          onHead: (status) => {
            httpStatus = status;
          },
          onChunk: (chunk) => {
            const text = chunk.toString('utf8');
            if (httpStatus >= 400) {
              errorBody += text;
              return;
            }
            sseRemainder = parseOpenAiSseLines(sseRemainder + text, state, onProgress);
          },
          onEnd: (result) => {
            signal.removeEventListener('abort', onAbort);
            if (sseRemainder) {
              parseOpenAiSseLines(sseRemainder + '\n', state, onProgress);
            }
            if (result.record) {
              strataRecordRef.current = result.record;
            }
            if (result.error) {
              reject(new Error(result.error));
              return;
            }
            if (httpStatus >= 400) {
              reject(new Error(`Strata HTTP ${httpStatus}: ${errorBody.slice(0, 500)}`));
              return;
            }
            resolve();
          },
        });

        const onAbort = () => {
          handle.abort();
          reject(new Error('Benchmark cell cancelled'));
        };
        signal.addEventListener('abort', onAbort, { once: true });
      });
    } finally {
      unsubscribeTelemetry?.();
    }
  } else if (provider.kind === 'openrouter' || provider.kind === 'custom') {
    const rawBaseUrl =
      provider.kind === 'openrouter'
        ? provider.baseUrl || getDefaultOpenRouterBaseUrl(provider.harnessType)
        : provider.baseUrl;
    const baseUrl =
      provider.kind === 'openrouter' &&
      rawBaseUrl?.replace(/\/+$/, '') === DEFAULT_OPENROUTER_ANTHROPIC_BASE_URL
        ? DEFAULT_OPENROUTER_OPENAI_BASE_URL
        : rawBaseUrl;
    if (!baseUrl) {
      throw new Error(`Provider "${provider.name}" has no baseUrl configured for inference`);
    }

    const creds = await providerStore.getDecryptedCredentials(provider.id);
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'text/event-stream',
    };
    if (creds?.apiKey) {
      headers.authorization = `Bearer ${creds.apiKey}`;
    }

    const endpoint = `${baseUrl.replace(/\/+$/, '')}/chat/completions`;
    const response = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(requestBody),
      signal,
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      throw new Error(`HTTP ${response.status} from ${endpoint}: ${errText.slice(0, 500)}`);
    }
    if (!response.body) {
      throw new Error(`Empty response body from ${endpoint}`);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let sseRemainder = '';

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      const text = decoder.decode(value, { stream: true });
      sseRemainder = parseOpenAiSseLines(sseRemainder + text, state, onProgress);
    }
    if (sseRemainder) {
      parseOpenAiSseLines(sseRemainder + '\n', state, onProgress);
    }
  } else {
    throw new Error(
      `Provider "${provider.name}" (kind: ${provider.kind}) does not support direct inference benchmarks; use Agentic mode instead`,
    );
  }

  const finishedAtMs = Date.now();
  const totalDurationMs = Math.max(1, finishedAtMs - startedAtMs);

  const strataRecord = strataRecordRef.current;
  const outputTokens =
    state.outputTokens > 0
      ? state.outputTokens
      : strataRecord?.outputTokens ?? Math.max(0, Math.ceil(state.outputText.length / 4));
  const inputTokens = strataRecord?.promptTokens ?? state.inputTokens;
  const cachedPromptTokens = strataRecord?.cachedPromptTokens ?? state.cachedPromptTokens;

  const ttftMs =
    state.firstTokenAtMs !== undefined ? Math.max(1, state.firstTokenAtMs - startedAtMs) : undefined;

  const decodeSpanSec =
    state.firstTokenAtMs !== undefined
      ? Math.max(0.001, (finishedAtMs - state.firstTokenAtMs) / 1000)
      : totalDurationMs / 1000;

  const decodeTokensPerSec =
    strataRecord?.decodeTokensPerSec ??
    (outputTokens > 0 ? Number((outputTokens / decodeSpanSec).toFixed(2)) : undefined);

  const prefillTokensPerSec =
    strataRecord?.prefillTokensPerSec ??
    (ttftMs && ttftMs > 0 && inputTokens > 0
      ? Number((inputTokens / (ttftMs / 1000)).toFixed(2))
      : undefined);

  const metrics: BenchmarkMetrics = {
    ...(ttftMs !== undefined ? { ttftMs: Math.round(ttftMs) } : {}),
    ...(prefillTokensPerSec !== undefined ? { prefillTokensPerSec } : {}),
    ...(decodeTokensPerSec !== undefined ? { decodeTokensPerSec } : {}),
    totalDurationMs,
    inputTokens,
    outputTokens,
    ...(cachedPromptTokens !== undefined ? { cachedPromptTokens } : {}),
    estimatedCostUsd: state.reportedCostUsd ?? 0,
    ...(peakVramMb !== undefined ? { peakVramMb: Math.round(peakVramMb) } : {}),
    ...(peakRamMb !== undefined ? { peakRamMb: Math.round(peakRamMb) } : {}),
  };

  return {
    outputText: state.outputText,
    metrics,
  };
}
