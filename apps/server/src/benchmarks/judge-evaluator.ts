import type {
  BenchmarkCellDto,
  BenchmarkJudgeResult,
  JudgeConfig,
} from '@agentmesh/shared';
import { getDefaultOpenRouterBaseUrl } from '@agentmesh/shared';
import type { ProviderAccountDto, ProviderAccountStore } from '../routing/provider-store.js';
import type { RunnerDispatcher } from '../runner/runner-hub.js';

export interface EvaluateCellWithJudgeParams {
  cell: BenchmarkCellDto;
  promptContent: string;
  judgeConfig: JudgeConfig;
  judgeProvider: ProviderAccountDto;
  providerStore: ProviderAccountStore;
  runnerHub: RunnerDispatcher;
  signal?: AbortSignal;
}

export function buildJudgePrompt(params: {
  promptContent: string;
  outputText: string;
  diffPatch?: string;
  verifySummary?: string;
  rubric: string;
  scaleMax: number;
}): string {
  const parts = [
    'You are an impartial, strict benchmark evaluator. Score the candidate response according to the rubric.',
    '',
    `Rubric (score from 0 to ${params.scaleMax}):`,
    params.rubric,
    '',
    'Original Prompt:',
    '```',
    params.promptContent.slice(0, 8000),
    '```',
    '',
    'Candidate Output:',
    '```',
    params.outputText.slice(0, 12000),
    '```',
  ];

  if (params.diffPatch) {
    parts.push('', 'Git Diff:', '```diff', params.diffPatch.slice(0, 8000), '```');
  }
  if (params.verifySummary) {
    parts.push('', 'Verification Output:', '```', params.verifySummary.slice(0, 4000), '```');
  }

  parts.push(
    '',
    `Respond ONLY with valid JSON matching: {"score": <number 0..${params.scaleMax}>, "rationale": "<concise explanation>"}`,
  );
  return parts.join('\n');
}

export function parseJudgeResponseJson(
  raw: string,
  scaleMax: number,
): { score: number; rationale: string } {
  const trimmed = raw.trim();
  const fencedMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fencedMatch?.[1]?.trim() ?? trimmed;
  const jsonStart = candidate.indexOf('{');
  const jsonEnd = candidate.lastIndexOf('}');
  const jsonText =
    jsonStart >= 0 && jsonEnd > jsonStart ? candidate.slice(jsonStart, jsonEnd + 1) : candidate;

  const parsed = JSON.parse(jsonText) as { score?: unknown; rationale?: unknown };
  const rawScore = Number(parsed.score);
  if (!Number.isFinite(rawScore)) {
    throw new Error('Judge response JSON missing numeric "score"');
  }
  const clamped = Math.max(0, Math.min(scaleMax, rawScore));
  const rationale =
    typeof parsed.rationale === 'string' && parsed.rationale.trim()
      ? parsed.rationale.trim()
      : 'No rationale provided.';
  return { score: Number(clamped.toFixed(2)), rationale };
}

export async function evaluateCellWithJudge(
  params: EvaluateCellWithJudgeParams,
): Promise<BenchmarkJudgeResult> {
  const { cell, promptContent, judgeConfig, judgeProvider, providerStore, runnerHub, signal } =
    params;
  const modelId = judgeConfig.modelId || judgeProvider.modelId;
  const scaleMax = judgeConfig.scaleMax ?? 10;

  const verifySummary = cell.verifyOutput
    ? `command: ${cell.verifyOutput.command}\nexitCode: ${cell.verifyOutput.exitCode}\nstdout:\n${cell.verifyOutput.stdout}\nstderr:\n${cell.verifyOutput.stderr}`
    : undefined;

  const prompt = buildJudgePrompt({
    promptContent,
    outputText: cell.outputText ?? '',
    diffPatch: cell.diffSummary?.patch,
    verifySummary,
    rubric: judgeConfig.rubric,
    scaleMax,
  });

  const requestBody = {
    model: modelId,
    messages: [{ role: 'user', content: prompt }],
    stream: false,
    max_tokens: 512,
    temperature: 0,
  };

  try {
    let rawContent = '';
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
              reject(new Error(`Judge HTTP ${httpStatus}: ${responseBody.slice(0, 300)}`));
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
      rawContent = json.choices?.[0]?.message?.content ?? '';
    } else if (judgeProvider.kind === 'openrouter' || judgeProvider.kind === 'custom') {
      const baseUrl =
        judgeProvider.kind === 'openrouter'
          ? judgeProvider.baseUrl || getDefaultOpenRouterBaseUrl(judgeProvider.harnessType)
          : judgeProvider.baseUrl;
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
        throw new Error(`Judge HTTP ${res.status}: ${(await res.text().catch(() => '')).slice(0, 300)}`);
      }
      const json = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      rawContent = json.choices?.[0]?.message?.content ?? '';
    } else {
      throw new Error(
        `Judge provider "${judgeProvider.name}" (kind: ${judgeProvider.kind}) is not an OpenAI-compatible HTTP/Strata provider`,
      );
    }

    const parsed = parseJudgeResponseJson(rawContent, scaleMax);
    return {
      score: parsed.score,
      maxScore: scaleMax,
      rationale: parsed.rationale,
      providerId: judgeProvider.id,
      modelId,
      judgedAt: new Date().toISOString(),
    };
  } catch (err) {
    return {
      score: 0,
      maxScore: scaleMax,
      rationale: 'Judge evaluation failed',
      providerId: judgeProvider.id,
      modelId,
      judgedAt: new Date().toISOString(),
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
