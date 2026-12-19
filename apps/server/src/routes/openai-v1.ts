/**
 * OpenAI-compatible external API surface (`/v1/*`).
 *
 * Exposes on-prem `strata` providers to external apps behind AgentMesh's
 * existing auth (external `am_...` API keys, `STATIC_API_KEY`, or OIDC JWTs —
 * see `security/auth.ts`). Requests are resolved to eligible Strata provider
 * accounts, scheduled through the `ProviderConcurrencyLimiter` (the GPU slot
 * is acquired *before* any wake/switch so external calls never collide with
 * agent turns on the same GPU), woken/switched via the shared readiness
 * helper, tunneled over `RunnerHub.strataHttpRequest`, and recorded in the
 * usage ledger with `sessionId: null`.
 *
 * Only `provider.kind === 'strata'` accounts are ever eligible here; `cli`,
 * `openrouter`, and `custom` providers are excluded in this phase.
 */

import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ServerResponse } from 'node:http';
import type { AuthenticatedUser } from '../security/auth.js';
import type {
  ProviderAccountDto,
  ProviderAccountStore,
} from '../routing/provider-store.js';
import {
  ProviderConcurrencyAbortedError,
  type ProviderConcurrencyLease,
  type ProviderConcurrencyLimiter,
} from '../routing/provider-concurrency.js';
import { isWithinScheduleWindow } from '../routing/schedule.js';
import type { QuotaHealthTracker } from '../routing/quota-health.js';
import type { UsageLedgerStore } from '../routing/usage-store.js';
import type { RunnerDispatcher } from '../runner/runner-hub.js';
import {
  STRATA_CONTROL_TIMEOUT_MS,
  ensureStrataReady,
  isModelInstalledOnInstance,
  resolveStrataInstanceStatus,
  type EnsureStrataReadyResult,
  type StrataInstanceTarget,
} from '../strata/strata-readiness.js';
import { normalizeThinkingLevelInBody } from '../strata/thinking-normalize.js';

const OPENAI_V1_BODY_LIMIT_BYTES = 64 * 1024 * 1024;
const DEFAULT_INFERENCE_TIMEOUT_MS = 10 * 60_000;
/** Max time an external request waits in the GPU-slot FIFO queue before 429. */
const OPENAI_QUEUE_TIMEOUT_MS = 120_000;
/** Cap on buffered response bytes kept for usage extraction (memory guard). */
const MAX_USAGE_BODY_BYTES = 16 * 1024 * 1024;
/** Cap on upstream error response bytes logged to Loki. */
const MAX_ERROR_LOG_BYTES = 2048;
/**
 * Tunnel abort reason used when the downstream client closes the connection.
 * Distinct from server-side timeouts so logs (and quota health) can tell a
 * flaky client apart a failing Strata upstream.
 */
const CLIENT_DISCONNECTED_ERROR = 'Client disconnected';
/** SSE comment frames sent while a streaming upstream is silent (idle guard). */
const SSE_KEEPALIVE_INTERVAL_MS = 10_000;
const SSE_KEEPALIVE_COMMENT = ': agentmesh keepalive\n\n';
/** Warn once when a streaming request has no upstream response head this long. */
const STREAM_HEAD_SILENT_WARN_MS = 30_000;

const HOP_BY_HOP_RESPONSE_HEADERS = new Set([
  'connection',
  'keep-alive',
  'transfer-encoding',
  'upgrade',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailers',
]);

function sanitizeUpstreamHeaders(headers: Record<string, string>): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (HOP_BY_HOP_RESPONSE_HEADERS.has(key.toLowerCase())) continue;
    clean[key] = value;
  }
  return clean;
}

export interface OpenAiV1RoutesDeps {
  providerStore: ProviderAccountStore;
  runnerHub: RunnerDispatcher;
  providerConcurrency: ProviderConcurrencyLimiter;
  usageStore: UsageLedgerStore;
  /** Records cooldowns on Strata infrastructure failures (start/switch/tunnel/5xx). */
  quotaHealth?: QuotaHealthTracker;
  now?: () => Date;
  /** Max time a request waits in the GPU-slot FIFO queue before 429 (tests may shorten). */
  queueTimeoutMs?: number;
  /** SSE keepalive comment interval for streaming requests (tests may shorten). */
  sseKeepaliveIntervalMs?: number;
  /** Delay before warning that a streaming request has no upstream head (tests may shorten). */
  streamHeadSilentWarnMs?: number;
}

type InferenceEndpoint = '/v1/chat/completions' | '/v1/completions' | '/v1/embeddings';

interface ModelCandidate {
  provider: ProviderAccountDto;
  target: StrataInstanceTarget | null;
}

function sendOpenAiError(
  reply: FastifyReply,
  status: number,
  type: string,
  code: string,
  message: string,
): FastifyReply {
  return reply.code(status).send({ error: { message, type, code } });
}

function providerAllowedForUser(
  provider: ProviderAccountDto,
  user: AuthenticatedUser | undefined,
): boolean {
  const allowed = user?.apiKey?.allowedProviderIds;
  if (!allowed) return true;
  return allowed.includes(provider.id);
}

function modelAllowedForUser(
  model: string,
  user: AuthenticatedUser | undefined,
): boolean {
  const allowed = user?.apiKey?.allowedModels;
  if (!allowed) return true;
  return allowed.includes(model);
}

function isProviderInCooldown(provider: ProviderAccountDto, now: Date): boolean {
  if (provider.healthState !== 'cooldown' || !provider.cooldownUntil) return false;
  const until = new Date(provider.cooldownUntil).getTime();
  return Number.isFinite(until) && until > now.getTime();
}

/** True when this provider account can serve `model` right now or after a wake/switch. */
function candidateCanServe(candidate: ModelCandidate, model: string): boolean {
  const { provider, target } = candidate;
  if (provider.modelId === model) return true;
  if (!target) return false;
  const status = target.status;
  if (!status.installed) return false;
  if (status.modelId === model) return true;
  // Other installed models require an on-demand switch, which the instance's
  // `switchOnRequest` config flag may forbid.
  if (status.switchOnRequest === false) return false;
  return isModelInstalledOnInstance(status, model);
}

/** Extract `usage` token counts from a parsed OpenAI-format response body. */
function extractUsage(parsed: unknown): { prompt: number; completion: number } | null {
  if (!parsed || typeof parsed !== 'object') return null;
  const usage = (parsed as Record<string, unknown>).usage;
  if (!usage || typeof usage !== 'object') return null;
  const record = usage as Record<string, unknown>;
  const prompt = typeof record.prompt_tokens === 'number' ? record.prompt_tokens : undefined;
  const completion =
    typeof record.completion_tokens === 'number'
      ? record.completion_tokens
      : typeof record.total_tokens === 'number'
        ? record.total_tokens
        : undefined;
  if (prompt === undefined && completion === undefined) return null;
  return { prompt: Math.max(0, Math.round(prompt ?? 0)), completion: Math.max(0, Math.round(completion ?? 0)) };
}

export function registerOpenAiV1Routes(app: FastifyInstance, deps: OpenAiV1RoutesDeps): void {
  const getNow = deps.now ?? (() => new Date());

  const listStrataCandidates = (
    providers: readonly ProviderAccountDto[],
    user: AuthenticatedUser | undefined,
  ): ModelCandidate[] =>
    providers
      .filter(
        (provider) =>
          provider.kind === 'strata' &&
          provider.enabled &&
          provider.healthState !== 'disabled' &&
          providerAllowedForUser(provider, user),
      )
      .map((provider) => ({
        provider,
        target: resolveStrataInstanceStatus(deps.runnerHub, provider),
      }));

  // -------------------------------------------------------------------
  // GET /v1/models
  // -------------------------------------------------------------------

  app.get('/v1/models', async (request) => {
    const user = request.user;
    const now = getNow();
    const providers = await deps.providerStore.list();
    const candidates = listStrataCandidates(providers, user);

    const modelIds = new Set<string>();
    for (const candidate of candidates) {
      if (candidate.provider.modelId) {
        modelIds.add(candidate.provider.modelId);
      }
      const status = candidate.target?.status;
      if (!status?.installed) continue;
      if (status.modelId) {
        modelIds.add(status.modelId);
      }
      // Only ready, file-complete installs are listed: `availableModels` is a
      // config-key catalog and may include entries that cannot actually serve.
      for (const installed of status.installedModels) {
        if (installed.ready !== false && (installed.missingFiles?.length ?? 0) === 0) {
          modelIds.add(installed.id);
        }
      }
    }

    const created = Math.floor(now.getTime() / 1000);
    const data = Array.from(modelIds)
      .filter((id) => modelAllowedForUser(id, user))
      .sort()
      .map((id) => ({ id, object: 'model' as const, created, owned_by: 'agentmesh' }));

    return { object: 'list' as const, data };
  });

  // -------------------------------------------------------------------
  // POST /v1/chat/completions | /v1/completions | /v1/embeddings
  // -------------------------------------------------------------------

  const handleInference = async (
    request: FastifyRequest,
    reply: FastifyReply,
    endpoint: InferenceEndpoint,
  ): Promise<void> => {
    const startedAtMs = Date.now();
    const user = request.user;

    const rejectRequest = async (
      status: number,
      type: string,
      code: string,
      message: string,
      model?: string,
    ): Promise<void> => {
      request.log.warn(
        {
          event: 'openai_v1_rejected',
          endpoint,
          ...(model ? { model } : {}),
          status,
          code,
          message,
        },
        'openai_v1_rejected',
      );
      await sendOpenAiError(reply, status, type, code, message);
    };

    const body = request.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      await rejectRequest(
        400,
        'invalid_request_error',
        'invalid_body',
        'Request body must be a JSON object.',
      );
      return;
    }
    const bodyRecord = body as Record<string, unknown>;
    const model = typeof bodyRecord.model === 'string' ? bodyRecord.model.trim() : '';
    if (!model || model.length > 256) {
      await rejectRequest(
        400,
        'invalid_request_error',
        'invalid_model',
        "You must provide a valid 'model' parameter.",
      );
      return;
    }
    if (!modelAllowedForUser(model, user)) {
      // Match the not-found shape so key scoping does not leak model existence.
      await rejectRequest(
        404,
        'invalid_request_error',
        'model_not_found',
        `The model '${model}' does not exist or you do not have access to it.`,
        model,
      );
      return;
    }
    const stream = bodyRecord.stream === true;

    const now = getNow();
    const providers = await deps.providerStore.list();
    // Keep the limiter's known caps fresh for queued waiters.
    deps.providerConcurrency.syncLimits(providers);

    // Model + key-scope matching happens before transient health filtering so
    // a temporarily cooled-down provider still answers 503 (the model exists)
    // instead of leaking a 404.
    const matching = listStrataCandidates(providers, user).filter((candidate) =>
      candidateCanServe(candidate, model),
    );

    if (matching.length === 0) {
      await rejectRequest(
        404,
        'invalid_request_error',
        'model_not_found',
        `The model '${model}' does not exist or you do not have access to it.`,
        model,
      );
      return;
    }

    const servable = matching
      .filter((candidate) => !isProviderInCooldown(candidate.provider, now))
      .filter((candidate) =>
        isWithinScheduleWindow(candidate.provider.scheduleJson ?? [], now).eligible,
      );

    if (servable.length === 0) {
      await rejectRequest(
        503,
        'server_error',
        'strata_providers_unavailable',
        `All Strata providers that can serve '${model}' are temporarily unavailable (cooldown or schedule window).`,
        model,
      );
      return;
    }

    // Prefer the least-loaded provider; stable tie-break by name.
    const activeCounts = deps.providerConcurrency.getActiveCounts();
    servable.sort((a, b) => {
      const diff =
        (activeCounts.get(a.provider.id) ?? 0) - (activeCounts.get(b.provider.id) ?? 0);
      if (diff !== 0) return diff;
      return a.provider.name.localeCompare(b.provider.name);
    });

    // --- GPU slot first, then readiness -------------------------------------
    // The concurrency slot must be owned *before* waking or switch_model-ing a
    // Strata instance: otherwise a /v1 request for a different installed model
    // could swap the model out from under an in-flight agent turn (or another
    // /v1 request) that holds the same GPU slot. Readiness runs while the slot
    // is held; on failure the slot is released before trying the next provider.
    const turnId = `openai_v1_${randomUUID()}`;
    const waitAbort = new AbortController();
    let clientDisconnected = false;
    const onClientGone = () => {
      clientDisconnected = true;
      waitAbort.abort();
    };
    request.raw.on('aborted', onClientGone);

    // One shared queue deadline across candidates so multi-provider fallback
    // does not multiply OPENAI_QUEUE_TIMEOUT_MS per provider.
    const queueTimeoutMs = deps.queueTimeoutMs ?? OPENAI_QUEUE_TIMEOUT_MS;
    const queueDeadline = Date.now() + queueTimeoutMs;

    let lease: ProviderConcurrencyLease | null = null;
    let selected: ModelCandidate | null = null;
    let readiness: EnsureStrataReadyResult | null = null;
    let readinessAttempted = false;
    let sawQueueBusy = false;

    for (const candidate of servable) {
      if (clientDisconnected) break;

      // 1. Own the GPU slot before touching the instance.
      let slot: ProviderConcurrencyLease | null = deps.providerConcurrency.tryAcquire(
        candidate.provider.id,
        candidate.provider.maxConcurrentTurns,
        turnId,
      );
      if (!slot) {
        const remainingMs = queueDeadline - Date.now();
        if (remainingMs <= 0) {
          sawQueueBusy = true;
          continue;
        }
        const queueTimer = setTimeout(() => waitAbort.abort(), remainingMs);
        try {
          const grant = await deps.providerConcurrency.waitForSlot(
            [candidate.provider.id],
            {
              turnId,
              sessionId: 'openai-v1',
              abortSignal: waitAbort.signal,
              getMax: () => candidate.provider.maxConcurrentTurns,
            },
          );
          slot = { release: grant.release };
        } catch (err) {
          if (!(err instanceof ProviderConcurrencyAbortedError)) {
            throw err;
          }
          sawQueueBusy = true;
        } finally {
          clearTimeout(queueTimer);
        }
      }
      if (!slot) continue;
      if (clientDisconnected) {
        slot.release();
        break;
      }

      // 2. Only now wake sleeping instances / switch models — the slot is
      //    held, so no agent turn or other /v1 request can be running on
      //    this GPU (they acquire the same limiter before their own
      //    readiness checks).
      const result = await ensureStrataReady({
        dispatcher: deps.runnerHub,
        provider: candidate.provider,
        targetModel: model,
        timeoutMs: STRATA_CONTROL_TIMEOUT_MS,
      });
      readinessAttempted = true;
      if (result.ok) {
        selected = candidate;
        readiness = result;
        lease = slot;
        break;
      }
      // Readiness failed: release the slot before trying the next provider so
      // a busy GPU is not held hostage by a failed wake/switch.
      slot.release();
      readiness = result;
      request.log.warn(
        {
          event: 'openai_v1_readiness_failed',
          endpoint,
          model,
          providerId: candidate.provider.id,
          providerName: candidate.provider.name,
          code: result.code ?? 'strata_unavailable',
          error: result.error ?? 'Strata instance unavailable',
        },
        'openai_v1_readiness_failed',
      );
      // Infrastructure failures are cooldown-worthy (same treatment as agent
      // turns); client-config issues (model not installed, switch disabled)
      // and transient states are not.
      const code = result.code ?? '';
      if (
        deps.quotaHealth &&
        (code === 'strata_start_failed' ||
          code === 'strata_switch_failed' ||
          code === 'strata_runner_offline')
      ) {
        void deps.quotaHealth
          .recordFailure(
            candidate.provider,
            {
              httpStatus: 503,
              errorCode: code,
              errorMessage: result.error ?? 'Strata instance unavailable',
            },
            now,
          )
          .catch(() => {});
      }
    }

    if (clientDisconnected) {
      request.raw.off('aborted', onClientGone);
      return;
    }

    if (!selected || !readiness?.ok) {
      request.raw.off('aborted', onClientGone);
      if (!readinessAttempted && sawQueueBusy) {
        await rejectRequest(
          429,
          'rate_limit_error',
          'capacity_exceeded',
          `All serving capacity for '${model}' is busy right now. Please retry shortly.`,
          model,
        );
        return;
      }
      await rejectRequest(
        503,
        'server_error',
        readiness?.code ?? 'strata_unavailable',
        readiness?.error ?? `No Strata provider can currently serve '${model}'.`,
        model,
      );
      return;
    }

    const provider = selected.provider;
    const strataRunnerId = readiness.target?.runnerId ?? provider.strataRunnerId ?? '';
    const strataInstanceId = readiness.target?.instanceId ?? provider.strataInstanceId ?? 'default';

    // --- Tunnel over the runner WebSocket ----------------------------------
    reply.hijack();
    const raw: ServerResponse = reply.raw;

    // Provider thinking-level override applies to inference bodies; other
    // endpoints and unset levels pass through byte-for-byte.
    const forwardBody: Record<string, unknown> = { ...bodyRecord, model };
    if (provider.thinkingLevel) {
      const normalized = normalizeThinkingLevelInBody(forwardBody, endpoint, provider.thinkingLevel);
      if (normalized) {
        Object.assign(forwardBody, normalized);
      }
    }
    const bodyBuffer = Buffer.from(JSON.stringify(forwardBody), 'utf8');

    let creds: { apiKey?: string } | null = null;
    try {
      creds = await deps.providerStore.getDecryptedCredentials(provider.id);
    } catch {
      // Best-effort: loopback Strata instances usually need no server-side key.
    }

    const forwardHeaders: Record<string, string> = {
      'content-type': 'application/json',
      accept: stream ? 'text/event-stream' : 'application/json',
    };
    if (creds?.apiKey) {
      forwardHeaders.authorization = `Bearer ${creds.apiKey}`;
    }

    deps.runnerHub.markStrataActivity?.(strataRunnerId, 1, strataInstanceId);

    let headWritten = false;
    let settled = false;
    let upstreamStatus: number | null = null;
    let tunnelError: string | null = null;
    let usage: { prompt: number; completion: number } | null = null;
    const bodyChunks: Buffer[] = [];
    let bodyBytes = 0;
    const errorChunks: Buffer[] = [];
    let errorBytes = 0;
    let sseRemainder = '';
    // Streaming diagnostics + idle guards.
    let bytesToClient = 0;
    let firstByteMs: number | null = null;
    let lastUpstreamActivityAtMs = Date.now();
    let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
    let silentWarnTimer: ReturnType<typeof setTimeout> | null = null;
    const sseKeepaliveIntervalMs = deps.sseKeepaliveIntervalMs ?? SSE_KEEPALIVE_INTERVAL_MS;
    const streamHeadSilentWarnMs = deps.streamHeadSilentWarnMs ?? STREAM_HEAD_SILENT_WARN_MS;

    const clearTunnelTimers = (): void => {
      if (keepaliveTimer) {
        clearInterval(keepaliveTimer);
        keepaliveTimer = null;
      }
      if (silentWarnTimer) {
        clearTimeout(silentWarnTimer);
        silentWarnTimer = null;
      }
    };

    const consumeSseChunk = (text: string): void => {
      const combined = sseRemainder + text;
      const lines = combined.split(/\r?\n/);
      sseRemainder = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) continue;
        const data = trimmed.slice(5).trim();
        if (!data || data === '[DONE]' || !data.includes('"usage"')) continue;
        try {
          const parsed = JSON.parse(data);
          const parsedUsage = extractUsage(parsed);
          if (parsedUsage) usage = parsedUsage;
        } catch {
          // ignore malformed keep-alive/comment frames
        }
      }
    };

    const extractBufferedUsage = (): void => {
      if (usage || bodyBytes === 0 || bodyBytes > MAX_USAGE_BODY_BYTES) return;
      try {
        const text = Buffer.concat(bodyChunks).toString('utf8');
        usage = extractUsage(JSON.parse(text));
      } catch {
        // non-JSON error body or truncated accumulation — usage stays unknown
      }
    };

    const recordUsageEntry = (outcome: string): void => {
      const durationMs = Math.max(1, Date.now() - startedAtMs);
      void deps.usageStore
        .record({
          sessionId: null,
          providerId: provider.id,
          modelId: model,
          phase: 'chat',
          inputTokens: usage?.prompt ?? 0,
          outputTokens: usage?.completion ?? 0,
          durationMs,
          outcome,
        })
        .catch(() => {});
    };

    const settle = (outcome: 'success' | 'error' | 'cancelled'): void => {
      if (settled) return;
      settled = true;
      clearTunnelTimers();
      request.raw.off('aborted', onClientGone);
      raw.off('close', onClose);
      lease!.release();
      deps.runnerHub.markStrataActivity?.(strataRunnerId, -1, strataInstanceId);
      const clientGone = outcome === 'error' && tunnelError === CLIENT_DISCONNECTED_ERROR;
      recordUsageEntry(clientGone ? 'cancelled' : outcome);
      if (outcome === 'error') {
        const errorBody =
          errorChunks.length > 0 ? Buffer.concat(errorChunks).toString('utf8') : undefined;
        const logPayload = {
          event: 'openai_v1_upstream_error',
          endpoint,
          model,
          providerId: provider.id,
          providerName: provider.name,
          runnerId: strataRunnerId,
          instanceId: strataInstanceId,
          upstreamStatus,
          tunnelError,
          stream,
          durationMs: Math.max(1, Date.now() - startedAtMs),
          // Where the request died: false = upstream never sent a response
          // head (Strata buffering headers or queued); firstByteMs/bytesToClient
          // show how far a stream had gotten when the connection ended.
          headWritten,
          firstByteMs,
          bytesToClient,
          ...(errorBody !== undefined ? { errorBody } : {}),
        };
        if (tunnelError !== null || (upstreamStatus !== null && upstreamStatus >= 500)) {
          request.log.error(logPayload, 'openai_v1_upstream_error');
        } else {
          request.log.warn(logPayload, 'openai_v1_upstream_error');
        }
      }
      // Only infrastructure failures (tunnel errors, upstream 5xx) are
      // cooldown-worthy; upstream 4xx means the caller sent a bad request, and
      // a client disconnect means the caller left — neither penalizes the GPU.
      const infrastructureFailure =
        !clientGone && (tunnelError !== null || (upstreamStatus !== null && upstreamStatus >= 500));
      if (outcome === 'error' && infrastructureFailure && deps.quotaHealth) {
        void deps.quotaHealth
          .recordFailure(
            provider,
            {
              httpStatus: upstreamStatus ?? 502,
              errorCode: tunnelError ? 'strata_tunnel_error' : 'strata_upstream_5xx',
              errorMessage:
                tunnelError ?? `Strata upstream returned HTTP ${upstreamStatus ?? '?'}`,
            },
            getNow(),
          )
          .catch(() => {});
      }
      // The tunnel died before any upstream head arrived (transport failure,
      // immediate ECONNREFUSED, abort): surface a real 502 instead of an
      // empty 200.
      if (!headWritten && !raw.writableEnded && !raw.destroyed) {
        try {
          raw.writeHead(502, { 'content-type': 'application/json' });
          raw.write(
            JSON.stringify({
              error: {
                message: tunnelError ?? 'Strata upstream error',
                type: 'server_error',
                code: 'upstream_error',
              },
            }),
          );
        } catch {
          // socket may already be gone
        }
      }
      if (!raw.writableEnded && !raw.destroyed) {
        raw.end();
      }
    };

    const onClose = (): void => {
      if (settled) return;
      // Client dropped mid-stream (or mid-wait): release the GPU slot and the
      // tunnel even though no one is left to read the response. The explicit
      // abort reason flows through onEnd -> settle('error') and is logged as
      // tunnelError so client-side timeouts are distinguishable from upstream
      // failures; settle('cancelled') below is then a no-op.
      clientDisconnected = true;
      tunnel?.abort(CLIENT_DISCONNECTED_ERROR);
      settle('cancelled');
    };
    raw.on('close', onClose);

    let tunnel: { abort: (reason?: string) => void } | null = null;
    try {
      if (!deps.runnerHub.strataHttpRequest) {
        throw new Error('Runner hub does not support Strata HTTP tunneling');
      }
      if (stream) {
        // Long prefills (vision encoders, huge thinking prompts) can leave the
        // tunnel silent for tens of seconds before Strata sends any response
        // head. Warn once so logs show whether the silence is pre-head.
        silentWarnTimer = setTimeout(() => {
          silentWarnTimer = null;
          if (settled || headWritten) return;
          request.log.warn(
            {
              event: 'openai_v1_upstream_silent',
              endpoint,
              model,
              providerId: provider.id,
              providerName: provider.name,
              runnerId: strataRunnerId,
              instanceId: strataInstanceId,
              elapsedMs: Date.now() - startedAtMs,
            },
            'openai_v1_upstream_silent',
          );
        }, streamHeadSilentWarnMs);
      }
      tunnel = deps.runnerHub.strataHttpRequest({
        runnerId: strataRunnerId,
        instanceId: strataInstanceId,
        method: 'POST',
        path: endpoint,
        headers: forwardHeaders,
        bodyBase64: bodyBuffer.toString('base64'),
        timeoutMs: provider.httpTimeoutMs ?? DEFAULT_INFERENCE_TIMEOUT_MS,
        onHead: (status, headers) => {
          if (silentWarnTimer) {
            clearTimeout(silentWarnTimer);
            silentWarnTimer = null;
          }
          if (status >= 400) {
            upstreamStatus = status;
          }
          lastUpstreamActivityAtMs = Date.now();
          if (headWritten || raw.writableEnded || raw.destroyed) return;
          headWritten = true;
          try {
            raw.writeHead(status, sanitizeUpstreamHeaders(headers));
          } catch {
            // socket may already be gone
          }
          // Keep streaming SSE connections alive across upstream silences
          // (e.g. long generation gaps) with comment frames, which SSE
          // clients ignore per spec. Only for successful SSE responses;
          // error bodies are JSON and must not be polluted.
          const contentType = (headers['content-type'] ?? '').toLowerCase();
          if (stream && status < 400 && contentType.includes('text/event-stream') && !keepaliveTimer) {
            keepaliveTimer = setInterval(() => {
              if (settled || raw.writableEnded || raw.destroyed) return;
              if (Date.now() - lastUpstreamActivityAtMs < sseKeepaliveIntervalMs) return;
              try {
                raw.write(SSE_KEEPALIVE_COMMENT);
              } catch {
                // socket may already be gone
              }
            }, sseKeepaliveIntervalMs);
          }
        },
        onChunk: (chunk) => {
          lastUpstreamActivityAtMs = Date.now();
          if (!headWritten) return;
          if (raw.writableEnded || raw.destroyed) return;
          if (firstByteMs === null) {
            firstByteMs = Math.max(0, Date.now() - startedAtMs);
          }
          raw.write(chunk);
          bytesToClient += chunk.length;
          if (upstreamStatus !== null && upstreamStatus >= 400 && errorBytes < MAX_ERROR_LOG_BYTES) {
            const remaining = MAX_ERROR_LOG_BYTES - errorBytes;
            const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
            errorChunks.push(slice);
            errorBytes += slice.length;
          }
          if (stream) {
            consumeSseChunk(chunk.toString('utf8'));
          } else if (bodyBytes <= MAX_USAGE_BODY_BYTES) {
            // Buffered mode: keep the JSON body for usage extraction.
            bodyChunks.push(chunk);
            bodyBytes += chunk.length;
          }
        },
        onEnd: (result) => {
          if (settled) return;
          if (result.error) {
            tunnelError = result.error;
          }
          if (stream) {
            if (sseRemainder) {
              consumeSseChunk('\n');
            }
          } else {
            extractBufferedUsage();
          }
          if (tunnelError) {
            settle('error');
            return;
          }
          // The runner measures proxy-level token counts; prefer reported
          // usage, fall back to the measured record.
          if (!usage && result.record) {
            const prompt = result.record.promptTokens;
            const completion = result.record.outputTokens;
            if (typeof prompt === 'number' || typeof completion === 'number') {
              usage = {
                prompt: Math.max(0, Math.round(prompt ?? 0)),
                completion: Math.max(0, Math.round(completion ?? 0)),
              };
            }
          }
          if (upstreamStatus !== null && upstreamStatus >= 500) {
            settle('error');
            return;
          }
          settle(upstreamStatus !== null && upstreamStatus >= 400 ? 'error' : 'success');
        },
      });
    } catch (err) {
      // Synchronous transport failure (e.g. runner disconnected between
      // readiness and tunnel start). `settle` writes the OpenAI-format 502.
      tunnelError = err instanceof Error ? err.message : String(err);
      settle('error');
    }
  };

  for (const endpoint of [
    '/v1/chat/completions',
    '/v1/completions',
    '/v1/embeddings',
  ] as const) {
    app.route({
      method: 'POST',
      url: endpoint,
      bodyLimit: OPENAI_V1_BODY_LIMIT_BYTES,
      handler: (request, reply) => handleInference(request, reply, endpoint),
    });
  }
}