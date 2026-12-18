import type { ServerStrataHttpRequestMessage, StrataRequestRecord } from '@agentmesh/shared';
import type { StrataFleetManager } from './strata-fleet.js';

const DEFAULT_CHUNK_SIZE_BYTES = 32 * 1024;
const DEFAULT_REQUEST_TIMEOUT_MS = 10 * 60_000;

/** Hop-by-hop headers that must not be forwarded to/from the local Strata server. */
const DROPPED_REQUEST_HEADERS = new Set([
  'host',
  'connection',
  'keep-alive',
  'transfer-encoding',
  'upgrade',
  'authorization',
  'proxy-authorization',
  'proxy-connection',
  'content-length',
]);

const DROPPED_RESPONSE_HEADERS = new Set([
  'connection',
  'keep-alive',
  'transfer-encoding',
  'upgrade',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailers',
]);

export interface StrataProxySendFn {
  (message: Record<string, unknown>): void;
}

export interface StrataProxyLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
}

export interface StrataProxyHandlerOptions {
  fleet: Pick<StrataFleetManager, 'resolveLocalEndpoint'>;
  runnerId: string;
  send: StrataProxySendFn;
  fetchImpl?: typeof fetch;
  chunkSizeBytes?: number;
  logger?: StrataProxyLogger;
  nowImpl?: () => number;
}

interface InFlightProxyRequest {
  controller: AbortController;
  instanceId: string;
  method: string;
  path: string;
  startedAtMs: number;
}

/**
 * Extracts the root cause of a failed loopback `fetch` (e.g.
 * `ECONNREFUSED 127.0.0.1:8080`). Node's fetch reports `fetch failed` as the
 * top-level message and hides the actionable detail in `err.cause`.
 */
export function describeFetchError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  const cause =
    err instanceof Error ? (err.cause as Record<string, unknown> | undefined) : undefined;
  if (cause) {
    const code = typeof cause.code === 'string' ? cause.code : '';
    const address = typeof cause.address === 'string' ? cause.address : '';
    const port = typeof cause.port === 'number' ? cause.port : null;
    const endpoint = [address, port !== null ? `:${port}` : ''].filter(Boolean).join('');
    const detail = [code, endpoint].filter(Boolean).join(' ');
    if (detail) {
      return `${message} (${detail})`;
    }
    if (typeof cause.message === 'string' && cause.message.trim()) {
      return `${message} (${cause.message})`;
    }
  }
  return message;
}

interface SseUsageSnapshot {
  promptTokens: number | null;
  cachedPromptTokens: number | null;
  outputTokens: number | null;
  firstTokenAtMs: number | null;
  lastTokenAtMs: number | null;
}

/**
 * Tunnels HTTP requests from the control plane to a loopback-only Strata
 * instance over the runner's server WebSocket, streaming bounded response
 * chunks back and capturing best-effort inference metrics (prompt/output
 * tokens, prefill/decode tokens-per-second) from SSE usage payloads.
 */
export class StrataProxyHandler {
  private readonly fleet: Pick<StrataFleetManager, 'resolveLocalEndpoint'>;
  private readonly runnerId: string;
  private readonly send: StrataProxySendFn;
  private readonly fetchImpl: typeof fetch;
  private readonly chunkSizeBytes: number;
  private readonly logger?: StrataProxyLogger;
  private readonly nowImpl: () => number;
  private readonly inFlight = new Map<string, InFlightProxyRequest>();

  constructor(options: StrataProxyHandlerOptions) {
    this.fleet = options.fleet;
    this.runnerId = options.runnerId;
    this.send = options.send;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.chunkSizeBytes = options.chunkSizeBytes ?? DEFAULT_CHUNK_SIZE_BYTES;
    this.logger = options.logger;
    this.nowImpl = options.nowImpl ?? (() => Date.now());
  }

  get activeRequestCount(): number {
    return this.inFlight.size;
  }

  handleAbort(requestId: string): void {
    const entry = this.inFlight.get(requestId);
    if (!entry) return;
    entry.controller.abort();
  }

  async handleRequest(message: ServerStrataHttpRequestMessage): Promise<void> {
    const { requestId, instanceId } = message;
    if (this.inFlight.has(requestId)) {
      return;
    }
    const controller = new AbortController();
    const startedAtMs = this.nowImpl();

    void this.runTunnel(message, controller, startedAtMs).catch((err) => {
      this.logger?.warn?.('Strata proxy tunnel failed', {
        requestId,
        error: err instanceof Error ? err.message : String(err),
      });
      this.inFlight.delete(requestId);
      this.send({
        type: 'strata_http_response_end',
        runnerId: this.runnerId,
        requestId,
        instanceId,
        durationMs: this.nowImpl() - startedAtMs,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }

  private async runTunnel(
    message: ServerStrataHttpRequestMessage,
    controller: AbortController,
    startedAtMs: number,
  ): Promise<void> {
    const { requestId, instanceId, method, path } = message;
    const endpoint = await this.fleet.resolveLocalEndpoint(instanceId);
    if (!endpoint) {
      throw new Error(
        `Strata instance "${instanceId}" has no resolvable loopback endpoint on this runner`,
      );
    }

    const timeoutMs = message.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    this.inFlight.set(requestId, {
      controller,
      instanceId,
      method,
      path,
      startedAtMs,
    });

    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(message.headers ?? {})) {
      if (DROPPED_REQUEST_HEADERS.has(key.toLowerCase())) continue;
      headers[key] = value;
    }
    if (endpoint.apiKey) {
      headers['authorization'] = `Bearer ${endpoint.apiKey}`;
    }

    const body = message.bodyBase64 ? Buffer.from(message.bodyBase64, 'base64') : undefined;

    const targetUrl = `http://127.0.0.1:${endpoint.port}${path}`;
    try {
      let response: Response;
      try {
        response = await this.fetchImpl(targetUrl, {
          method,
          headers,
          ...(body ? { body } : {}),
          signal: controller.signal,
        });
      } catch (err) {
        // Surface the real loopback failure (e.g. ECONNREFUSED when Strata is
        // stopped) instead of the bare "fetch failed" message.
        throw new Error(
          `Strata loopback request failed (${targetUrl}): ${describeFetchError(err)}`,
        );
      } finally {
        clearTimeout(timeout);
      }

      const hasContentEncoding = Boolean(response.headers.get('content-encoding'));
      const responseHeaders: Record<string, string> = {};
      response.headers.forEach((value, key) => {
        const lower = key.toLowerCase();
        if (DROPPED_RESPONSE_HEADERS.has(lower)) return;
        // fetch() transparently decompresses encoded bodies, so content-encoding
        // and the compressed content-length would corrupt downstream framing.
        if (hasContentEncoding && (lower === 'content-encoding' || lower === 'content-length')) {
          return;
        }
        responseHeaders[key] = value;
      });

      this.send({
        type: 'strata_http_response_head',
        runnerId: this.runnerId,
        requestId,
        instanceId,
        status: response.status,
        headers: responseHeaders,
      });

      const usage = this.createUsageTracker();
      const isSse = (responseHeaders['content-type'] ?? '').includes('text/event-stream');

      if (response.body) {
        const reader = response.body.getReader();
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value && value.byteLength > 0) {
              if (isSse) {
                usage.consume(new TextDecoder().decode(value, { stream: true }));
              }
              this.send({
                type: 'strata_http_response_chunk',
                runnerId: this.runnerId,
                requestId,
                chunkBase64: Buffer.from(value).toString('base64'),
              });
            }
          }
        } finally {
          reader.releaseLock();
        }
      }

      const durationMs = Math.max(0, this.nowImpl() - startedAtMs);
      const record = usage.toRecord({
        requestId,
        instanceId,
        runnerId: this.runnerId,
        method,
        path,
        startedAtMs,
        durationMs,
        httpStatus: response.status,
      });

      this.send({
        type: 'strata_http_response_end',
        runnerId: this.runnerId,
        requestId,
        instanceId,
        durationMs,
        record,
        error: null,
      });
    } finally {
      this.inFlight.delete(requestId);
    }
  }

  private createUsageTracker() {
    const nowImpl = this.nowImpl;
    const snapshot: SseUsageSnapshot = {
      promptTokens: null,
      cachedPromptTokens: null,
      outputTokens: null,
      firstTokenAtMs: null,
      lastTokenAtMs: null,
    };
    let model: string | null = null;
    let lineBuffer = '';

    const applyAnthropicUsage = (usageObj: Record<string, unknown>, now: number) => {
      const inputBase = typeof usageObj.input_tokens === 'number' ? usageObj.input_tokens : 0;
      const cacheCreate =
        typeof usageObj.cache_creation_input_tokens === 'number'
          ? usageObj.cache_creation_input_tokens
          : 0;
      const cacheRead =
        typeof usageObj.cache_read_input_tokens === 'number'
          ? usageObj.cache_read_input_tokens
          : 0;
      const totalInput = inputBase + cacheCreate + cacheRead;
      if (totalInput > 0) {
        snapshot.promptTokens = totalInput;
      }
      if (cacheRead > 0) {
        snapshot.cachedPromptTokens = cacheRead;
      }
      if (typeof usageObj.output_tokens === 'number' && usageObj.output_tokens > 0) {
        snapshot.outputTokens = usageObj.output_tokens;
        if (snapshot.firstTokenAtMs === null) {
          snapshot.firstTokenAtMs = now;
        }
        snapshot.lastTokenAtMs = now;
      }
    };

    return {
      consume(text: string): void {
        lineBuffer += text;
        const lines = lineBuffer.split(/\r?\n/);
        lineBuffer = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;
          try {
            const parsed = JSON.parse(payload) as Record<string, unknown>;
            const now = nowImpl();
            if (typeof parsed.model === 'string' && parsed.model) {
              model = parsed.model;
            }
            const msg = parsed.message as Record<string, unknown> | undefined;
            if (msg) {
              if (typeof msg.model === 'string' && msg.model) {
                model = msg.model;
              }
              const msgUsage = msg.usage as Record<string, unknown> | undefined;
              if (msgUsage) {
                applyAnthropicUsage(msgUsage, now);
              }
            }
            if (parsed.type === 'content_block_delta') {
              if (snapshot.firstTokenAtMs === null) {
                snapshot.firstTokenAtMs = now;
              }
              snapshot.lastTokenAtMs = now;
            }
            const usage = parsed.usage as Record<string, unknown> | undefined;
            if (!usage) continue;
            if (typeof usage.prompt_tokens === 'number') {
              snapshot.promptTokens = usage.prompt_tokens;
            }
            const details = usage.prompt_tokens_details as Record<string, unknown> | undefined;
            if (details && typeof details.cached_tokens === 'number') {
              snapshot.cachedPromptTokens = details.cached_tokens;
            }
            if (typeof usage.completion_tokens === 'number') {
              snapshot.outputTokens = usage.completion_tokens;
              if (snapshot.firstTokenAtMs === null) {
                snapshot.firstTokenAtMs = now;
              }
              snapshot.lastTokenAtMs = now;
            }
            if (
              typeof usage.input_tokens === 'number' ||
              typeof usage.output_tokens === 'number' ||
              typeof usage.cache_read_input_tokens === 'number' ||
              typeof usage.cache_creation_input_tokens === 'number'
            ) {
              applyAnthropicUsage(usage, now);
            }
          } catch {
            // Non-JSON SSE payloads (comment frames, partial events) are ignored.
          }
        }
      },
      toRecord(input: {
        requestId: string;
        instanceId: string;
        runnerId: string;
        method: string;
        path: string;
        startedAtMs: number;
        durationMs: number;
        httpStatus: number;
      }): StrataRequestRecord {
        let prefillTokensPerSec: number | null = null;
        let decodeTokensPerSec: number | null = null;
        if (
          snapshot.promptTokens !== null &&
          snapshot.promptTokens > 0 &&
          snapshot.firstTokenAtMs !== null
        ) {
          const prefillSeconds = Math.max(
            0.05,
            (snapshot.firstTokenAtMs - input.startedAtMs) / 1000,
          );
          prefillTokensPerSec = Math.round((snapshot.promptTokens / prefillSeconds) * 10) / 10;
        }
        if (
          snapshot.outputTokens !== null &&
          snapshot.outputTokens > 1 &&
          snapshot.firstTokenAtMs !== null &&
          snapshot.lastTokenAtMs !== null &&
          snapshot.lastTokenAtMs > snapshot.firstTokenAtMs
        ) {
          const decodeSeconds = (snapshot.lastTokenAtMs - snapshot.firstTokenAtMs) / 1000;
          if (decodeSeconds >= 0.05) {
            decodeTokensPerSec =
              Math.round(((snapshot.outputTokens - 1) / decodeSeconds) * 10) / 10;
          }
        }
        return {
          requestId: input.requestId,
          instanceId: input.instanceId,
          runnerId: input.runnerId,
          method: input.method,
          path: input.path,
          ...(model ? { model } : {}),
          startedAt: new Date(input.startedAtMs).toISOString(),
          finishedAt: new Date(input.startedAtMs + input.durationMs).toISOString(),
          durationMs: input.durationMs,
          httpStatus: input.httpStatus,
          ...(snapshot.promptTokens !== null ? { promptTokens: snapshot.promptTokens } : {}),
          ...(snapshot.cachedPromptTokens !== null
            ? { cachedPromptTokens: snapshot.cachedPromptTokens }
            : {}),
          ...(snapshot.outputTokens !== null ? { outputTokens: snapshot.outputTokens } : {}),
          ...(prefillTokensPerSec !== null ? { prefillTokensPerSec } : {}),
          ...(decodeTokensPerSec !== null ? { decodeTokensPerSec } : {}),
          error: null,
        };
      },
    };
  }
}
