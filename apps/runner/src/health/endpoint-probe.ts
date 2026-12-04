import type { ProviderHealthState } from '@agentmesh/shared';

export interface CustomEndpointProbeResult {
  reachable: boolean;
  healthState: ProviderHealthState;
  httpStatus: number | null;
  cooldownSeconds?: number;
  detail: string;
  probedUrl: string;
  checkedAt: string;
}

export function buildProbeUrls(baseUrl: string): string[] {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  if (
    /\/v1\/models$/i.test(trimmed) ||
    /\/models$/i.test(trimmed) ||
    /\/healthz?$/i.test(trimmed)
  ) {
    return [trimmed];
  }
  if (/\/v1$/i.test(trimmed)) {
    const rootUrl = trimmed.slice(0, -3);
    return [`${trimmed}/models`, `${rootUrl}/health`];
  }
  return [`${trimmed}/v1/models`, `${trimmed}/health`];
}

/**
 * Probes a custom OpenAI/Anthropic/Ollama-compatible `baseUrl` with a bounded timeout.
 * Any non-5xx/non-429 HTTP response (including 200, 401, 403, 404, 405) proves the
 * endpoint is reachable; 5xx, 429, or network/timeout errors mark it in cooldown.
 */
export async function probeCustomEndpoint(
  baseUrl: string,
  options: { timeoutMs?: number; signal?: AbortSignal; fetchImpl?: typeof fetch } = {},
): Promise<CustomEndpointProbeResult> {
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 3_000;
  const candidates = buildProbeUrls(baseUrl);
  let lastError: string | null = null;
  let lastUrl = candidates[0] ?? baseUrl;

  if (options.signal?.aborted) {
    return {
      reachable: false,
      healthState: 'cooldown',
      httpStatus: 503,
      cooldownSeconds: 45,
      detail: `Custom endpoint probe aborted (${lastUrl})`,
      probedUrl: lastUrl,
      checkedAt: new Date().toISOString(),
    };
  }

  for (let i = 0; i < candidates.length; i += 1) {
    const targetUrl = candidates[i]!;
    lastUrl = targetUrl;
    const controller = new AbortController();
    let timedOut = false;
    const onParentAbort = () => controller.abort(options.signal?.reason ?? 'Aborted');
    options.signal?.addEventListener('abort', onParentAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort('Probe timeout');
    }, timeoutMs);

    try {
      const response = await fetchFn(targetUrl, {
        method: 'GET',
        signal: controller.signal,
      });
      const checkedAt = new Date().toISOString();

      if ((response.status === 404 || response.status === 405) && i + 1 < candidates.length) {
        continue;
      }

      if (response.status === 429) {
        return {
          reachable: true,
          healthState: 'cooldown',
          httpStatus: 429,
          cooldownSeconds: 60,
          detail: `Custom endpoint rate-limited (${targetUrl} -> HTTP 429)`,
          probedUrl: targetUrl,
          checkedAt,
        };
      }

      if (response.status >= 500) {
        return {
          reachable: false,
          healthState: 'cooldown',
          httpStatus: response.status,
          cooldownSeconds: 45,
          detail: `Custom endpoint returned HTTP ${response.status} (${targetUrl})`,
          probedUrl: targetUrl,
          checkedAt,
        };
      }

      return {
        reachable: true,
        healthState: 'healthy',
        httpStatus: response.status,
        detail: `Custom endpoint reachable (${targetUrl} -> HTTP ${response.status})`,
        probedUrl: targetUrl,
        checkedAt,
      };
    } catch (err) {
      lastError = timedOut
        ? `timed out after ${timeoutMs}ms`
        : err instanceof Error
          ? err.message
          : String(err);
      // All candidate URLs share the same host/port; fail immediately on transport/timeout errors.
      break;
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onParentAbort);
    }
  }

  return {
    reachable: false,
    healthState: 'cooldown',
    httpStatus: 503,
    cooldownSeconds: 45,
    detail: `Custom endpoint unreachable (${lastUrl}): ${lastError ?? 'connection failed'}`,
    probedUrl: lastUrl,
    checkedAt: new Date().toISOString(),
  };
}
