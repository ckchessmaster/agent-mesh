import { describe, expect, it, vi } from 'vitest';
import { StrataProxyHandler } from './strata-proxy.js';

describe('StrataProxyHandler', () => {
  it('strips hop-by-hop headers, tracks Anthropic SSE usage, and clears inFlight requests', async () => {
    const sent: Array<Record<string, unknown>> = [];
    let nowMs = 1_000;

    const sseBody = [
      'event: message_start\n',
      'data: {"type":"message_start","message":{"id":"msg_1","model":"qwen4-35b-a3b","usage":{"input_tokens":120,"output_tokens":0}}}\n\n',
      'event: content_block_delta\n',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hello"}}\n\n',
      'event: content_block_delta\n',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":" world"}}\n\n',
      'event: message_delta\n',
      'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"input_tokens":100,"cache_read_input_tokens":20,"cache_creation_input_tokens":0,"output_tokens":21}}\n\n',
      'event: message_stop\n',
      'data: {"type":"message_stop"}\n\n',
    ];

    const encoder = new TextEncoder();
    const fetchImpl = vi.fn(async () => {
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(encoder.encode(sseBody[0]! + sseBody[1]!));
          await new Promise((r) => setTimeout(r, 15));
          nowMs = 1_500;
          controller.enqueue(encoder.encode(sseBody[2]! + sseBody[3]!));
          await new Promise((r) => setTimeout(r, 15));
          nowMs = 2_000;
          controller.enqueue(encoder.encode(sseBody[4]! + sseBody[5]! + sseBody[6]! + sseBody[7]! + sseBody[8]! + sseBody[9]!));
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: {
          'content-type': 'text/event-stream',
          connection: 'close',
          'transfer-encoding': 'chunked',
          'x-custom': 'kept',
        },
      });
    });

    const handler = new StrataProxyHandler({
      fleet: {
        resolveLocalEndpoint: async () => ({ port: 8080, apiKey: 'sk-local-secret' }),
      },
      runnerId: 'chris-desktop',
      send: (msg) => sent.push(msg),
      fetchImpl: fetchImpl as unknown as typeof fetch,
      nowImpl: () => nowMs,
    });

    await handler.handleRequest({
      type: 'strata_http_request',
      requestId: 'req-1',
      instanceId: 'default',
      method: 'POST',
      path: '/v1/messages',
      headers: { 'content-type': 'application/json' },
      bodyBase64: Buffer.from('{"messages":[]}').toString('base64'),
    });

    await vi.waitFor(() => {
      expect(sent.some((m) => m.type === 'strata_http_response_end')).toBe(true);
    });

    expect(handler.activeRequestCount).toBe(0);

    const head = sent.find((m) => m.type === 'strata_http_response_head') as {
      status: number;
      headers: Record<string, string>;
    };
    expect(head.status).toBe(200);
    expect(head.headers['connection']).toBeUndefined();
    expect(head.headers['transfer-encoding']).toBeUndefined();
    expect(head.headers['x-custom']).toBe('kept');

    const end = sent.find((m) => m.type === 'strata_http_response_end') as {
      error: string | null;
      record: {
        model?: string;
        promptTokens?: number;
        cachedPromptTokens?: number;
        outputTokens?: number;
        prefillTokensPerSec?: number;
        decodeTokensPerSec?: number;
      };
    };
    expect(end.error).toBeNull();
    expect(end.record).toMatchObject({
      model: 'qwen4-35b-a3b',
      promptTokens: 120,
      cachedPromptTokens: 20,
      outputTokens: 21,
      prefillTokensPerSec: 240,
      decodeTokensPerSec: 40,
    });
  });

  it('tracks OpenAI SSE usage and strips content-encoding when upstream was decompressed', async () => {
    const sent: Array<Record<string, unknown>> = [];
    let nowMs = 2_000;

    const ssePayload =
      'data: {"model":"qwen4-35b-a3b","usage":{"prompt_tokens":200,"prompt_tokens_details":{"cached_tokens":50},"completion_tokens":11}}\n\n' +
      'data: [DONE]\n\n';

    const fetchImpl = vi.fn(async () => {
      nowMs = 2_500;
      const res = new Response(ssePayload, {
        status: 200,
        headers: {
          'content-type': 'text/event-stream',
          'content-encoding': 'gzip',
          'content-length': '42',
        },
      });
      return res;
    });

    const handler = new StrataProxyHandler({
      fleet: {
        resolveLocalEndpoint: async () => ({ port: 8080, apiKey: null }),
      },
      runnerId: 'chris-desktop',
      send: (msg) => sent.push(msg),
      fetchImpl: fetchImpl as unknown as typeof fetch,
      nowImpl: () => nowMs,
    });

    await handler.handleRequest({
      type: 'strata_http_request',
      requestId: 'req-2',
      instanceId: 'default',
      method: 'POST',
      path: '/v1/chat/completions',
      headers: {},
    });

    await vi.waitFor(() => {
      expect(sent.some((m) => m.type === 'strata_http_response_end')).toBe(true);
    });

    const head = sent.find((m) => m.type === 'strata_http_response_head') as {
      headers: Record<string, string>;
    };
    expect(head.headers['content-encoding']).toBeUndefined();
    expect(head.headers['content-length']).toBeUndefined();

    const end = sent.find((m) => m.type === 'strata_http_response_end') as {
      record: { promptTokens?: number; cachedPromptTokens?: number; outputTokens?: number };
    };
    expect(end.record).toMatchObject({
      promptTokens: 200,
      cachedPromptTokens: 50,
      outputTokens: 11,
    });
  });

  it('cancels a request aborted while the loopback endpoint is still resolving', async () => {
    const sent: Array<Record<string, unknown>> = [];
    let resolveEndpoint: ((value: { port: number; apiKey: string | null }) => void) | null = null;
    const fetchImpl = vi.fn(async () => new Response('{}', { status: 200 }));

    const handler = new StrataProxyHandler({
      fleet: {
        resolveLocalEndpoint: () =>
          new Promise<{ port: number; apiKey: string | null }>((resolve) => {
            resolveEndpoint = resolve;
          }),
      },
      runnerId: 'beeline-laptop',
      send: (msg) => sent.push(msg),
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    void handler.handleRequest({
      type: 'strata_http_request',
      requestId: 'req-race',
      instanceId: 'default',
      method: 'POST',
      path: '/v1/chat/completions',
      headers: {},
    });

    // The request must be tracked as in-flight even before endpoint
    // resolution completes, so an abort in this window is not dropped.
    await vi.waitFor(() => {
      expect(handler.activeRequestCount).toBe(1);
    });
    handler.handleAbort('req-race');
    resolveEndpoint?.({ port: 8080, apiKey: null });

    await vi.waitFor(() => {
      expect(handler.activeRequestCount).toBe(0);
    });
    // Nothing was sent upstream and no response frames were emitted: the
    // server already settled this tunnel via the abort path.
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(sent).toHaveLength(0);
  });

  it('surfaces the loopback target URL and fetch cause (ECONNREFUSED) when Strata is down', async () => {
    const sent: Array<Record<string, unknown>> = [];
    const fetchImpl = vi.fn(async () => {
      const cause = new Error('connect ECONNREFUSED 127.0.0.1:8080') as Error & {
        code: string;
        address: string;
        port: number;
      };
      cause.code = 'ECONNREFUSED';
      cause.address = '127.0.0.1';
      cause.port = 8080;
      throw Object.assign(new TypeError('fetch failed'), { cause });
    });

    const handler = new StrataProxyHandler({
      fleet: {
        resolveLocalEndpoint: async () => ({ port: 8080, apiKey: null }),
      },
      runnerId: 'beeline-laptop',
      send: (msg) => sent.push(msg),
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    await handler.handleRequest({
      type: 'strata_http_request',
      requestId: 'req-econnrefused',
      instanceId: 'default',
      method: 'GET',
      path: '/v1/models',
      headers: {},
    });

    await vi.waitFor(() => {
      expect(sent.some((m) => m.type === 'strata_http_response_end')).toBe(true);
    });
    expect(handler.activeRequestCount).toBe(0);

    const end = sent.find((m) => m.type === 'strata_http_response_end') as {
      error: string;
      record?: unknown;
    };
    expect(end.record).toBeUndefined();
    expect(end.error).toContain('Strata loopback request failed');
    expect(end.error).toContain('http://127.0.0.1:8080/v1/models');
    expect(end.error).toContain('fetch failed');
    expect(end.error).toContain('ECONNREFUSED 127.0.0.1:8080');
  });
});
