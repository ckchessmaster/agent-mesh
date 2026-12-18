import fs from 'node:fs/promises';
import path from 'node:path';
import {
  copilotReasoningEffort,
  isAutopilotMode,
  type TurnUsageSummary,
} from '@agentmesh/shared';
import { resolveVaultAuthDir } from './auth-bundle.js';
import { getPlanModeAllowedMcpServers } from './mcp-config.js';
import {
  STDIN_PROMPT_THRESHOLD_CHARS,
  sanitizeProfileSegment,
  type CliHarnessAdapter,
  type HarnessInvocation,
  type HarnessInvocationContext,
  type HarnessOutputParser,
  type HarnessParseSummary,
  type HarnessParserContext,
} from './types.js';

interface JsonRecord {
  [key: string]: unknown;
}

function asRecord(value: unknown): JsonRecord | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonRecord)
    : null;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

/**
 * Returns true if the token is a classic GitHub PAT (`ghp_...`).
 * Copilot CLI exits immediately if `COPILOT_GITHUB_TOKEN`, `GH_TOKEN`, or `GITHUB_TOKEN`
 * contains a classic PAT.
 */
export function isClassicGitHubPat(token: string | undefined | null): boolean {
  if (!token) {
    return false;
  }
  return token.trim().toLowerCase().startsWith('ghp_');
}

/**
 * Returns true if a token is eligible for Copilot CLI authentication.
 * Rejects classic `ghp_` PATs and AgentMesh internal tokens (`mesh_tok_`).
 */
export function isSupportedCopilotToken(token: string | undefined | null): boolean {
  if (!token) {
    return false;
  }
  const trimmed = token.trim();
  if (!trimmed) {
    return false;
  }
  if (isClassicGitHubPat(trimmed)) {
    return false;
  }
  if (trimmed.toLowerCase().startsWith('mesh_tok_')) {
    return false;
  }
  return true;
}

/**
 * Sanitizes an inherited `COPILOT_GITHUB_TOKEN` value, stripping classic `ghp_` PATs
 * and rejecting values that merely mirror the repo's `GH_TOKEN`/`GITHUB_TOKEN` PAT.
 */
export function sanitizeCopilotEnvToken(
  copilotEnvToken: string | undefined | null,
  repoGitHubToken?: string | null,
): string | null {
  if (!isSupportedCopilotToken(copilotEnvToken)) {
    return null;
  }
  const trimmed = copilotEnvToken!.trim();
  if (repoGitHubToken && trimmed === repoGitHubToken.trim()) {
    return null;
  }
  return trimmed;
}

export interface IsolateCopilotEnvOptions {
  baseEnv: NodeJS.ProcessEnv;
  requestEnv?: Record<string, string>;
  stateRoot: string;
  cliProfile?: string | null;
}

/**
 * Enforces AgentMesh v2's critical Copilot auth isolation contract:
 * - ALWAYS removes `GH_TOKEN` and `GITHUB_TOKEN` from the Copilot CLI child process
 *   (preserving them under `AGENTMESH_PERSONA_GITHUB_TOKEN` if needed by inner git helpers).
 * - NEVER passes classic `ghp_` PATs into `COPILOT_GITHUB_TOKEN`.
 * - Populates `COPILOT_GITHUB_TOKEN` ONLY from validated Copilot OAuth credentials
 *   (`COPILOT_OAUTH_TOKEN`, `AGENTMESH_COPILOT_OAUTH_TOKEN`, a sanitized non-PAT
 *   `COPILOT_GITHUB_TOKEN`, or an isolated profile OAuth token file).
 */
export async function isolateCopilotEnvironment(
  options: IsolateCopilotEnvOptions,
): Promise<NodeJS.ProcessEnv> {
  const env: NodeJS.ProcessEnv = {
    ...options.baseEnv,
    ...(options.requestEnv ?? {}),
  };

  const repoGitHubToken =
    env.AGENTMESH_PERSONA_GITHUB_TOKEN?.trim() ||
    env.GH_TOKEN?.trim() ||
    env.GITHUB_TOKEN?.trim() ||
    undefined;

  if (repoGitHubToken && !env.AGENTMESH_PERSONA_GITHUB_TOKEN) {
    env.AGENTMESH_PERSONA_GITHUB_TOKEN = repoGitHubToken;
  }

  // Copilot CLI inspects GH_TOKEN & GITHUB_TOKEN ahead of ~/.copilot/config.json
  // and fails immediately if either holds a classic ghp_ PAT. Always unset them.
  delete env.GH_TOKEN;
  delete env.GITHUB_TOKEN;

  const profileSlug = options.cliProfile?.trim()
    ? sanitizeProfileSegment(options.cliProfile)
    : null;
  const authSyncEnabled =
    (options.baseEnv.AGENTMESH_AUTH_SYNC ?? process.env.AGENTMESH_AUTH_SYNC) !== 'false';
  const vaultDir = authSyncEnabled
    ? await resolveVaultAuthDir(options.stateRoot, 'harness', 'copilot', options.cliProfile)
    : null;

  if (!options.requestEnv?.COPILOT_HOME) {
    if (vaultDir) {
      env.COPILOT_HOME = vaultDir;
    } else if (profileSlug) {
      const profileHome = path.join(options.stateRoot, 'copilot', profileSlug);
      await fs.mkdir(profileHome, { recursive: true });
      env.COPILOT_HOME = profileHome;
    }
  }

  // Isolate GH_CONFIG_DIR so Copilot CLI never silently falls back to `gh` CLI's
  // host account (e.g. %APPDATA%\GitHub CLI\hosts.yml on Windows).
  if (!options.requestEnv?.GH_CONFIG_DIR) {
    const ghIsoDir = profileSlug
      ? path.join(options.stateRoot, 'copilot', profileSlug, '.gh-iso')
      : path.join(options.stateRoot, '.copilot-gh-iso');
    await fs.mkdir(ghIsoDir, { recursive: true });
    env.GH_CONFIG_DIR = ghIsoDir;
  }

  // Resolve COPILOT_GITHUB_TOKEN exclusively from validated Copilot OAuth credentials
  let resolvedOAuthToken: string | null = null;

  const explicitOAuthCandidates = [
    options.requestEnv?.COPILOT_OAUTH_TOKEN,
    options.requestEnv?.AGENTMESH_COPILOT_OAUTH_TOKEN,
    options.baseEnv.COPILOT_OAUTH_TOKEN,
    options.baseEnv.AGENTMESH_COPILOT_OAUTH_TOKEN,
  ];
  for (const candidate of explicitOAuthCandidates) {
    if (isSupportedCopilotToken(candidate)) {
      resolvedOAuthToken = candidate!.trim();
      break;
    }
  }

  if (!resolvedOAuthToken) {
    resolvedOAuthToken = sanitizeCopilotEnvToken(
      env.COPILOT_GITHUB_TOKEN,
      repoGitHubToken,
    );
  }

  if (!resolvedOAuthToken) {
    const tokenFileCandidates: string[] = [];
    if (vaultDir) {
      tokenFileCandidates.push(path.join(vaultDir, 'oauth.token'));
    }
    if (profileSlug) {
      tokenFileCandidates.push(path.join(options.stateRoot, 'copilot', profileSlug, 'oauth.token'));
    }
    for (const tokenFile of tokenFileCandidates) {
      try {
        const fileTok = (await fs.readFile(tokenFile, 'utf8')).trim();
        if (isSupportedCopilotToken(fileTok)) {
          resolvedOAuthToken = fileTok;
          break;
        }
      } catch {
        // No token file present at this candidate
      }
    }
  }

  if (resolvedOAuthToken) {
    env.COPILOT_GITHUB_TOKEN = resolvedOAuthToken;
  } else {
    delete env.COPILOT_GITHUB_TOKEN;
  }

  return env;
}

/**
 * Reads the active logged-in GitHub username from Copilot CLI's `config.json`
 * (`lastLoggedInUser.login` or `logged_in_users`), without ever reading or
 * returning tokens. Works on OS-keyring systems (e.g. Windows Credential Manager)
 * where Copilot CLI stores tokens in the OS keyring rather than plaintext JSON.
 */
export async function readCopilotActiveAccount(copilotHome: string): Promise<string | null> {
  const configPath = path.join(copilotHome, 'config.json');
  let raw: string;
  try {
    raw = await fs.readFile(configPath, 'utf8');
  } catch {
    return null;
  }
  try {
    const stripped = raw.replace(/^\s*\/\/.*$/gm, '');
    const parsed = asRecord(JSON.parse(stripped));
    if (!parsed) return null;

    const lastUser = asRecord(parsed.lastLoggedInUser);
    const lastLogin = asString(lastUser?.login)?.trim();
    if (lastLogin) {
      return lastLogin;
    }

    for (const key of ['logged_in_users', 'loggedInUsers'] as const) {
      const users = parsed[key];
      if (Array.isArray(users)) {
        for (const entry of users) {
          const rec = asRecord(entry);
          const login = asString(rec?.login)?.trim();
          if (login) {
            return login;
          }
        }
      }
    }
  } catch {
    return null;
  }
  return null;
}

function looksLikeRawJsonBlob(trimmed: string): boolean {
  return trimmed.startsWith('{') && trimmed.endsWith('}');
}

function extractTaskCompleteSummary(raw: unknown, allowPlainString: boolean): string | null {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) {
      return null;
    }
    if (looksLikeRawJsonBlob(trimmed)) {
      try {
        const parsed = asRecord(JSON.parse(trimmed));
        const fromJson = asString(parsed?.summary)?.trim() ?? asString(parsed?.content)?.trim();
        return fromJson || null;
      } catch {
        return allowPlainString ? trimmed : null;
      }
    }
    return allowPlainString ? trimmed : null;
  }

  const rec = asRecord(raw);
  if (!rec) {
    return null;
  }
  const summary = asString(rec.summary)?.trim() ?? asString(rec.content)?.trim();
  return summary || null;
}

/**
 * GitHub Copilot CLI harness adapter (`copilot`).
 */
export class CopilotHarnessAdapter implements CliHarnessAdapter {
  readonly harness = 'copilot' as const;
  readonly defaultBinary = 'copilot';

  async buildInvocation(ctx: HarnessInvocationContext): Promise<HarnessInvocation> {
    const { request, prompt, stateRoot, baseEnv, binaryOverride, mcpConfig } = ctx;
    const command = binaryOverride ?? request.env?.COPILOT_BIN ?? this.defaultBinary;

    const args: string[] = [];

    if (request.externalSessionId?.trim()) {
      args.push('--resume', request.externalSessionId.trim());
    }

    if (request.model.trim()) {
      args.push('--model', request.model.trim());
    }

    // Copilot CLI accepts `none` for "no thinking"; every other level passes through.
    const reasoningEffort = copilotReasoningEffort(request.thinkingLevel);
    if (reasoningEffort) {
      args.push('--reasoning-effort', reasoningEffort);
    }

    if (isAutopilotMode(request.mode)) {
      // `--allow-all` = `--allow-all-tools --allow-all-paths --allow-all-urls`; Autopilot
      // already bypasses approvals via `--autopilot`, so grants must cover paths/URLs too
      // (e.g. `curl` to external hosts, reads outside the worktree).
      args.push('--allow-all', '--autopilot');
      if (
        typeof request.maxAutopilotContinues === 'number' &&
        Number.isInteger(request.maxAutopilotContinues) &&
        request.maxAutopilotContinues >= 1
      ) {
        args.push('--max-autopilot-continues', String(request.maxAutopilotContinues));
      }
    } else {
      // Plan Mode stays read-only (`--mode plan`) with a tight tool allowlist. Bare
      // `--allow-all` is deliberately NOT used here: it would auto-approve `write` and
      // computer-use MCP servers (playwright, agentmesh-desktop) that Plan Mode withholds.
      // `--allow-all-paths` + `--allow-all-urls` fix headless denials for `web_fetch`,
      // `curl` inside `shell`, and `view` on Copilot's own session-state / attachment
      // paths outside cwd without weakening the read-only guardrail.
      args.push(
        '--mode',
        'plan',
        '--allow-all-paths',
        '--allow-all-urls',
        '--allow-tool',
        'shell',
      );
      for (const serverName of getPlanModeAllowedMcpServers(mcpConfig)) {
        args.push('--allow-tool', serverName);
      }
    }

    if (mcpConfig?.copilotConfigPath) {
      args.push('--additional-mcp-config', `@${mcpConfig.copilotConfigPath}`);
    }

    const useStdin = prompt.length > STDIN_PROMPT_THRESHOLD_CHARS;
    if (useStdin) {
      args.push('--no-color', '--output-format', 'json', '--stream', 'on');
    } else {
      args.push('--no-color', '--output-format', 'json', '--stream', 'on', '-p', prompt);
    }

    const env = await isolateCopilotEnvironment({
      baseEnv,
      requestEnv: request.env,
      stateRoot,
      cliProfile: request.cliProfile,
    });

    env.AGENTMESH_SESSION_ID = request.sessionId;
    env.AGENTMESH_TURN_ID = request.turnId;
    env.AGENTMESH_ACCOUNT_ID = request.accountId;
    env.AGENTMESH_HARNESS = this.harness;

    return {
      command,
      args,
      env,
      cwd: request.worktreePath,
      ...(useStdin ? { stdin: prompt } : {}),
    };
  }

  createOutputParser(ctx: HarnessParserContext): HarnessOutputParser {
    const { request, emit, messageId } = ctx;
    let currentStepChunks: string[] = [];
    const completedSteps: string[] = [];
    let postToolSteps: string[] = [];
    const thoughtChunks: string[] = [];
    const toolNamesById = new Map<string, string>();

    let externalSessionId: string | null = request.externalSessionId ?? null;
    let latestUsage: TurnUsageSummary | undefined;
    let lastStepContextTokens: number | null = null;
    let reportedContextWindowTokens: number | null = null;
    let emittedUsage = false;
    let accumulatedInputTokens = 0;
    let accumulatedOutputTokens = 0;
    let accumulatedCacheReadTokens = 0;
    let accumulatedCacheWriteTokens = 0;
    const seenOutputMessageIds = new Set<string>();
    const seenCheckpointCallIds = new Set<string>();
    let errorMessage: string | null = null;
    let sawStepDeltas = false;
    let sawAnyTool = false;
    let sawToolSinceLastText = false;
    let toolSeq = 0;
    let taskCompleteSummary: string | null = null;
    let taskCompleteToolCallId: string | null = null;
    let hadPostToolTextBeforeTaskComplete = false;

    const commitCurrentStep = () => {
      if (currentStepChunks.length > 0) {
        const text = currentStepChunks.join('').trim();
        if (text) {
          completedSteps.push(text);
          postToolSteps.push(text);
        }
        currentStepChunks = [];
      }
      sawStepDeltas = false;
    };

    const onToolBoundary = () => {
      commitCurrentStep();
      sawAnyTool = true;
      sawToolSinceLastText = true;
      postToolSteps = [];
    };

    const emitTextDelta = (delta: string, isRawLine = false) => {
      const needsStepSeparator =
        currentStepChunks.length === 0 &&
        postToolSteps.length > 0 &&
        !sawToolSinceLastText;
      sawToolSinceLastText = false;
      const emittedDelta = isRawLine ? `${delta}\n` : delta;
      currentStepChunks.push(emittedDelta);
      emit({
        type: 'assistant_delta',
        sessionId: request.sessionId,
        turnId: request.turnId,
        messageId,
        delta: needsStepSeparator ? `\n\n${emittedDelta}` : emittedDelta,
        timestamp: new Date().toISOString(),
      });
    };

    const deriveStepContextTokens = (rec: JsonRecord, usage: TurnUsageSummary): number | null => {
      const reportedContextTokens = rec.contextTokens ?? rec.context_tokens;
      if (typeof reportedContextTokens === 'number' && Number.isFinite(reportedContextTokens)) {
        return Math.max(0, Math.floor(reportedContextTokens));
      }
      if (usage.inputTokens > 0 || usage.cacheReadTokens > 0) {
        // Anthropic-style APIs report uncached input_tokens separately from cache_read_tokens;
        // OpenAI/Copilot APIs already include cached tokens in input_tokens.
        return usage.cacheReadTokens > usage.inputTokens
          ? usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens
          : usage.inputTokens + usage.cacheWriteTokens;
      }
      return null;
    };

    const emitUsageOnce = () => {
      if (!latestUsage || emittedUsage) {
        return;
      }
      emittedUsage = true;
      emit({
        type: 'usage_recorded',
        sessionId: request.sessionId,
        turnId: request.turnId,
        accountId: request.accountId,
        harness: this.harness,
        tier: request.tier,
        model: request.model,
        inputTokens: latestUsage.inputTokens,
        outputTokens: latestUsage.outputTokens,
        cacheReadTokens: latestUsage.cacheReadTokens,
        cacheWriteTokens: latestUsage.cacheWriteTokens,
        ...(latestUsage.contextTokens !== undefined
          ? { contextTokens: latestUsage.contextTokens }
          : {}),
        ...(latestUsage.contextWindowTokens !== undefined
          ? { contextWindowTokens: latestUsage.contextWindowTokens }
          : {}),
        estimatedCostUsd: latestUsage.estimatedCostUsd,
        timestamp: new Date().toISOString(),
      });
    };

    const recordUsage = (raw: unknown, opts: { isStep: boolean }) => {
      const rec = asRecord(raw);
      if (!rec) return;
      const usage: TurnUsageSummary = {
        inputTokens: Math.floor(asNumber(rec.inputTokens ?? rec.input_tokens)),
        outputTokens: Math.floor(asNumber(rec.outputTokens ?? rec.output_tokens)),
        cacheReadTokens: Math.floor(
          asNumber(rec.cacheReadTokens ?? rec.cache_read_tokens ?? rec.cached_tokens),
        ),
        cacheWriteTokens: Math.floor(
          asNumber(rec.cacheWriteTokens ?? rec.cache_write_tokens),
        ),
        estimatedCostUsd: asNumber(rec.estimatedCostUsd ?? rec.cost_usd ?? rec.cost),
      };
      if (
        usage.inputTokens === 0 &&
        usage.outputTokens === 0 &&
        usage.cacheReadTokens === 0 &&
        usage.cacheWriteTokens === 0 &&
        usage.estimatedCostUsd === 0
      ) {
        return;
      }

      const reportedContextWindow =
        rec.contextWindow ?? rec.context_window ?? rec.maxContextTokens ?? rec.max_context_tokens;
      if (
        typeof reportedContextWindow === 'number' &&
        Number.isFinite(reportedContextWindow) &&
        reportedContextWindow > 0
      ) {
        reportedContextWindowTokens = Math.floor(reportedContextWindow);
      }

      if (opts.isStep) {
        const stepContext = deriveStepContextTokens(rec, usage);
        if (stepContext !== null) {
          lastStepContextTokens = stepContext;
        }
      } else if (lastStepContextTokens === null) {
        const reportedContextTokens = rec.contextTokens ?? rec.context_tokens;
        if (typeof reportedContextTokens === 'number' && Number.isFinite(reportedContextTokens)) {
          usage.contextTokens = Math.max(0, Math.floor(reportedContextTokens));
        } else if (!sawAnyTool) {
          const singleStepContext = deriveStepContextTokens(rec, usage);
          if (singleStepContext !== null) {
            usage.contextTokens = singleStepContext;
          }
        }
      }

      if (lastStepContextTokens !== null) {
        usage.contextTokens = lastStepContextTokens;
      }
      if (reportedContextWindowTokens !== null) {
        usage.contextWindowTokens = reportedContextWindowTokens;
      }

      latestUsage = usage;
    };

    const syncAccumulatedUsage = () => {
      if (
        accumulatedInputTokens === 0 &&
        accumulatedOutputTokens === 0 &&
        accumulatedCacheReadTokens === 0 &&
        accumulatedCacheWriteTokens === 0
      ) {
        return;
      }
      latestUsage = {
        inputTokens: accumulatedInputTokens,
        outputTokens: accumulatedOutputTokens,
        cacheReadTokens: accumulatedCacheReadTokens,
        cacheWriteTokens: accumulatedCacheWriteTokens,
        estimatedCostUsd: latestUsage?.estimatedCostUsd ?? 0,
        ...(lastStepContextTokens !== null ? { contextTokens: lastStepContextTokens } : {}),
        ...(reportedContextWindowTokens !== null
          ? { contextWindowTokens: reportedContextWindowTokens }
          : {}),
      };
    };

    return {
      feedStdoutLine(rawLine: string) {
        const trimmed = rawLine.trim();
        if (!trimmed) {
          return;
        }

        if (!looksLikeRawJsonBlob(trimmed)) {
          emitTextDelta(rawLine, true);
          return;
        }

        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          // Do not leak malformed/partial JSON event blobs into assistant prose
          return;
        }

        const root = asRecord(parsed);
        if (!root) {
          return;
        }

        const data = asRecord(root.data) ?? root;
        const sid =
          asString(root.sessionId) ??
          asString(root.session_id) ??
          asString(root.conversation_id) ??
          asString(root.conversationId) ??
          asString(data.sessionId) ??
          asString(data.session_id) ??
          asString(data.conversation_id);
        if (sid?.trim()) {
          externalSessionId = sid.trim();
        }

        const type = asString(root.type) ?? asString(root.eventType) ?? '';

        if (
          type === 'assistant.message_delta' ||
          type === 'message_delta' ||
          type === 'assistant_delta'
        ) {
          const delta =
            asString(data.deltaContent) ??
            asString(data.delta) ??
            asString(data.content) ??
            asString(root.delta);
          if (delta) {
            sawStepDeltas = true;
            emitTextDelta(delta);
          }
          return;
        }

        if (
          type === 'assistant.reasoning_delta' ||
          type === 'reasoning_delta' ||
          type === 'thought_delta' ||
          type === 'assistant.reasoning' ||
          type === 'thought'
        ) {
          const delta =
            asString(data.deltaContent) ??
            asString(data.delta) ??
            asString(data.content) ??
            asString(root.content);
          if (delta) {
            thoughtChunks.push(delta);
            emit({
              type: 'thought_delta',
              sessionId: request.sessionId,
              turnId: request.turnId,
              delta,
              timestamp: new Date().toISOString(),
            });
          }
          return;
        }

        if (type === 'assistant.message' || type === 'message' || type === 'assistant') {
          const content = asString(data.content) ?? asString(root.content);
          if (content && !sawStepDeltas) {
            emitTextDelta(content);
          }
          commitCurrentStep();
          if (data.usage ?? root.usage) {
            recordUsage(data.usage ?? root.usage, { isStep: true });
          } else {
            const stepOutTokens = Math.floor(
              asNumber(data.outputTokens ?? data.output_tokens ?? root.outputTokens ?? root.output_tokens),
            );
            if (stepOutTokens > 0) {
              const dedupeKey =
                asString(data.messageId) ?? asString(data.apiCallId) ?? asString(root.id);
              if (!dedupeKey || !seenOutputMessageIds.has(dedupeKey)) {
                if (dedupeKey) seenOutputMessageIds.add(dedupeKey);
                accumulatedOutputTokens += stepOutTokens;
                syncAccumulatedUsage();
              }
            }
          }
          return;
        }

        if (type === 'session.usage_checkpoint') {
          const breakStates = data.promptCacheBreakState;
          if (Array.isArray(breakStates)) {
            for (const entry of breakStates) {
              const entryRec = asRecord(entry);
              const modelsRec = asRecord(entryRec?.models);
              if (!modelsRec) continue;
              for (const [modelKey, rawModel] of Object.entries(modelsRec)) {
                const modelRec = asRecord(rawModel);
                if (!modelRec) continue;
                const callKey =
                  asString(modelRec.model_call_id) ??
                  asString(modelRec.request_id) ??
                  `${modelKey}:${asString(modelRec.completed_at) ?? ''}`;
                if (seenCheckpointCallIds.has(callKey)) continue;
                seenCheckpointCallIds.add(callKey);

                const promptTokens = Math.floor(
                  asNumber(modelRec.prompt_tokens ?? modelRec.input_tokens ?? modelRec.inputTokens),
                );
                const cacheRead = Math.floor(
                  asNumber(modelRec.cache_read ?? modelRec.cache_read_tokens ?? modelRec.cacheReadTokens),
                );
                const cacheWrite = Math.floor(
                  asNumber(modelRec.cache_write ?? modelRec.cache_write_tokens ?? modelRec.cacheWriteTokens),
                );
                if (promptTokens > 0 || cacheRead > 0 || cacheWrite > 0) {
                  accumulatedInputTokens += promptTokens;
                  accumulatedCacheReadTokens += cacheRead;
                  accumulatedCacheWriteTokens += cacheWrite;
                  if (promptTokens > 0) {
                    lastStepContextTokens = promptTokens;
                  }
                  syncAccumulatedUsage();
                }
              }
            }
          }
          return;
        }

        if (type === 'assistant.usage') {
          if (data.usage ?? root.usage ?? data.inputTokens ?? data.input_tokens) {
            recordUsage(data.usage ?? root.usage ?? data, { isStep: true });
          }
          return;
        }

        if (type === 'tool.execution_start' || type === 'tool_call') {
          toolSeq += 1;
          const toolCallId =
            asString(data.toolCallId) ??
            asString(data.tool_call_id) ??
            asString(data.id) ??
            `copilot-tool-${toolSeq}`;
          const toolName =
            asString(data.toolName) ??
            asString(data.tool_name) ??
            asString(data.name) ??
            'tool';
          const toolInput = data.arguments ?? data.args ?? data.input;

          if (toolName === 'task_complete') {
            commitCurrentStep();
            sawAnyTool = true;
            hadPostToolTextBeforeTaskComplete = postToolSteps.length > 0;
            taskCompleteToolCallId = toolCallId;
            const summaryArg = extractTaskCompleteSummary(toolInput, false);
            if (summaryArg) {
              taskCompleteSummary = summaryArg;
            }
          } else {
            onToolBoundary();
            taskCompleteSummary = null;
            taskCompleteToolCallId = null;
            hadPostToolTextBeforeTaskComplete = false;
          }

          toolNamesById.set(toolCallId, toolName);
          emit({
            type: 'tool_call',
            sessionId: request.sessionId,
            turnId: request.turnId,
            toolCallId,
            toolName,
            input: toolInput,
            timestamp: new Date().toISOString(),
          });
          return;
        }

        if (type === 'tool.execution_complete' || type === 'tool_result') {
          toolSeq += 1;
          const toolCallId =
            asString(data.toolCallId) ??
            asString(data.tool_call_id) ??
            asString(data.id) ??
            `copilot-tool-${toolSeq}`;
          const toolName =
            asString(data.toolName) ??
            asString(data.tool_name) ??
            asString(data.name) ??
            toolNamesById.get(toolCallId) ??
            'tool';
          const failed =
            data.success === false ||
            data.status === 'failed' ||
            Boolean(data.error);
          const resultVal = data.result ?? data.output ?? data.content;
          emit({
            type: 'tool_result',
            sessionId: request.sessionId,
            turnId: request.turnId,
            toolCallId,
            toolName,
            status: failed ? 'failed' : 'completed',
            output: resultVal,
            error: failed
              ? asString(asRecord(data.error)?.message) ??
                asString(data.error) ??
                'Tool execution failed'
              : null,
            timestamp: new Date().toISOString(),
          });

          if (toolName === 'task_complete') {
            if (failed) {
              if (toolCallId === taskCompleteToolCallId) {
                taskCompleteSummary = null;
              }
            } else {
              if (!taskCompleteSummary) {
                taskCompleteSummary = extractTaskCompleteSummary(resultVal, true);
              }
              if (taskCompleteSummary && !hadPostToolTextBeforeTaskComplete) {
                emitTextDelta(taskCompleteSummary);
                commitCurrentStep();
                taskCompleteSummary = null;
              }
            }
          }
          return;
        }

        if (type === 'result' || type === 'session.usage' || type === 'usage') {
          if (data.usage ?? root.usage ?? root.inputTokens ?? root.input_tokens ?? data.inputTokens ?? data.input_tokens) {
            recordUsage(data.usage ?? root.usage ?? data, { isStep: false });
          }
          if (latestUsage) {
            emitUsageOnce();
          }
          const content =
            asString(data.content) ?? asString(data.result) ?? asString(root.result);
          if (content && currentStepChunks.length === 0 && completedSteps.length === 0) {
            emitTextDelta(content);
            commitCurrentStep();
          }
          return;
        }

        if (type === 'error' || type === 'session.error') {
          const errRec = asRecord(data.error ?? root.error);
          errorMessage =
            asString(errRec?.message) ??
            asString(data.message) ??
            asString(root.message) ??
            asString(root.error) ??
            'Copilot CLI error';
        }
      },

      finalize(): HarnessParseSummary {
        commitCurrentStep();
        let finalText: string;
        if (sawAnyTool) {
          const postText = postToolSteps.join('\n\n');
          if (postText) {
            finalText =
              taskCompleteSummary && !postText.includes(taskCompleteSummary)
                ? `${postText}\n\n${taskCompleteSummary}`
                : postText;
          } else if (taskCompleteSummary) {
            finalText = taskCompleteSummary;
          } else {
            finalText = completedSteps[completedSteps.length - 1] || '';
          }
        } else {
          finalText = completedSteps.join('\n\n') || taskCompleteSummary || '';
        }
        return {
          finalText,
          thought: thoughtChunks.join('').trim() || null,
          externalSessionId,
          usage: latestUsage,
          errorMessage,
          emittedUsage,
        };
      },
    };
  }
}
