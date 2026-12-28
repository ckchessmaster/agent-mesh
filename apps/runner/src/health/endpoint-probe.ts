import path from 'node:path';
import type { ProviderHealthState } from '@agentmesh/shared';
import { isValidCommandToken } from '../config.js';
import { execInProcessGroup } from '../process/kill-tree.js';
import {
  findExecutableInPath,
  isBinaryInAllowSet,
} from '../process/path-resolver.js';
import { describeFetchError } from '../utils/fetch-error.js';

export interface CustomEndpointProbeResult {
  reachable: boolean;
  healthState: ProviderHealthState;
  httpStatus: number | null;
  cooldownSeconds?: number;
  /**
   * True when the probe output shows the backend rejected the companion's
   * credentials (e.g. `aip: credential identity request refused` after the
   * shared OAuth refresh token was rotated on another runner). The CLI may
   * have rewritten its local credential store to a revoked/degraded state —
   * callers must not fan that state out to peer runners as a "rotation".
   */
  authFailure?: boolean;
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
 * Normalizes an OpenAI/Anthropic-compatible `baseUrl` into its `GET /v1/models`
 * pre-flight readiness probe URL.
 */
export function buildModelsProbeUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  if (/\/v1\/models$/i.test(trimmed) || /\/models$/i.test(trimmed)) {
    return trimmed;
  }
  if (/\/v1$/i.test(trimmed)) {
    return `${trimmed}/models`;
  }
  return `${trimmed}/v1/models`;
}

const PROBE_ERROR_DETAIL_MAX_CHARS = 240;

/**
 * Extracts a bounded error summary from a non-2xx probe response body: the
 * `error.message` field for OpenAI/Anthropic-style JSON errors (e.g. a Strata
 * proxy 502 carrying `ECONNREFUSED 127.0.0.1:8080`), or a plain-text snippet
 * fallback. Returns `null` when the body is empty or unreadable.
 */
async function extractProbeErrorDetail(response: Response): Promise<string | null> {
  try {
    const text = (await response.text()).trim();
    if (!text) return null;
    try {
      const parsed = JSON.parse(text) as {
        error?: { message?: unknown } | string | undefined;
        message?: unknown;
      };
      const message =
        typeof parsed?.error === 'string'
          ? parsed.error
          : typeof parsed?.error?.message === 'string'
            ? parsed.error.message
            : typeof parsed?.message === 'string'
              ? parsed.message
              : null;
      if (message && message.trim()) {
        return message.trim().slice(0, PROBE_ERROR_DETAIL_MAX_CHARS);
      }
    } catch {
      // Non-JSON body: fall through to the plain-text snippet.
    }
    return text.slice(0, PROBE_ERROR_DETAIL_MAX_CHARS);
  } catch {
    return null;
  }
}

/**
 * Probes an OpenAI/Anthropic-compatible `baseUrl` via strict `GET /v1/models`
 * with a bounded timeout (~2-3s) and optional Bearer authentication.
 * Only HTTP `2xx` proves readiness; non-2xx (401/403/404/405/429/5xx),
 * timeouts, and network errors mark the endpoint unreachable / in cooldown.
 */
export async function probeCustomEndpoint(
  baseUrl: string,
  options: {
    timeoutMs?: number;
    signal?: AbortSignal;
    fetchImpl?: typeof fetch;
    apiKey?: string | null;
  } = {},
): Promise<CustomEndpointProbeResult> {
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 3_000;
  const targetUrl = buildModelsProbeUrl(baseUrl);

  if (options.signal?.aborted) {
    return {
      reachable: false,
      healthState: 'cooldown',
      httpStatus: 503,
      cooldownSeconds: 45,
      detail: `Custom endpoint probe aborted (${targetUrl})`,
      probedUrl: targetUrl,
      checkedAt: new Date().toISOString(),
    };
  }

  const headers: Record<string, string> = {
    Accept: 'application/json',
  };
  const trimmedApiKey = options.apiKey?.trim();
  if (trimmedApiKey) {
    headers.Authorization = `Bearer ${trimmedApiKey}`;
  }

  const controller = new AbortController();
  let timedOut = false;
  const onParentAbort = () => controller.abort(options.signal?.reason ?? 'Aborted');
  options.signal?.addEventListener('abort', onParentAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort('Probe timeout');
  }, timeoutMs);

  let lastError: string | null = null;
  try {
    const response = await fetchFn(targetUrl, {
      method: 'GET',
      headers,
      signal: controller.signal,
    });
    const checkedAt = new Date().toISOString();

    if (response.status >= 200 && response.status < 300) {
      return {
        reachable: true,
        healthState: 'healthy',
        httpStatus: response.status,
        detail: `Custom endpoint healthy (${targetUrl} -> HTTP ${response.status})`,
        probedUrl: targetUrl,
        checkedAt,
      };
    }

    if (response.status === 429) {
      return {
        reachable: false,
        healthState: 'cooldown',
        httpStatus: 429,
        cooldownSeconds: 60,
        detail: `Custom endpoint rate-limited (${targetUrl} -> HTTP 429)`,
        probedUrl: targetUrl,
        checkedAt,
      };
    }

    // Surface the upstream error body (e.g. a Strata proxy 502 carrying the
    // real loopback failure) instead of a bare status code.
    const errorDetail = await extractProbeErrorDetail(response);
    return {
      reachable: false,
      healthState: 'cooldown',
      httpStatus: response.status,
      cooldownSeconds: 45,
      detail:
        `Custom endpoint returned HTTP ${response.status} (${targetUrl})` +
        (errorDetail ? `: ${errorDetail}` : ''),
      probedUrl: targetUrl,
      checkedAt,
    };
  } catch (err) {
    lastError = timedOut
      ? `timed out after ${timeoutMs}ms`
      : describeFetchError(err);
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onParentAbort);
  }

  return {
    reachable: false,
    healthState: 'cooldown',
    httpStatus: 503,
    cooldownSeconds: 45,
    detail: `Custom endpoint unreachable (${targetUrl}): ${lastError ?? 'connection failed'}`,
    probedUrl: targetUrl,
    checkedAt: new Date().toISOString(),
  };
}

const ANSI_ESCAPE_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const COMMAND_AUTH_ERROR_RE =
  /\b(not\s+logged\s+in|not\s+authenticated|sign\s+in|login\s+required|unauthorized|401|403|expired\s+token|token\s+expired|run\s+[^\n]*\s+login|re-?authentication\s+required|authentication\s+required|credential\s+(?:unsafe\s+or\s+unavailable\s+(?:storage|lock)|corrupt\s+storage))\b/i;
const COMMAND_TRANSPORT_ERROR_RE =
  /\b(ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ECONNRESET|ETIMEDOUT|ENOTFOUND|connection\s+(?:refused|failed|reset|closed|timed\s+out|error)|error\s+sending\s+request|service\s+unavailable|timed\s+out|unreachable|502|503|504)\b/i;
/**
 * Backend-side credential rejections that fall outside COMMAND_AUTH_ERROR_RE
 * (e.g. aip's `credential identity request refused` when a rotated or revoked
 * OAuth refresh token is presented). These are authentication failures rather
 * than transport failures: the companion CLI may have rewritten its local
 * credential store to a revoked/degraded state, and fanning that state out to
 * peer runners would clobber tokens that may still be valid.
 */
const COMMAND_AUTH_REFUSAL_RE =
  /\b(identity\s+request\s+refused|credential\s+(?:revoked|invalid|expired|rejected|refused|corrupt\s+storage)|refresh\s+token\s+(?:revoked|invalid|expired|rejected|refused)|token\s+(?:revoked|rejected|refused)|session\s+(?:expired|invalid|revoked))\b/i;
/**
 * Upstream identity/DNS/Tailscale outages (e.g. `aip: credential identity request
 * unavailable`) are transport failures — NOT missing/revoked credentials.
 * Prompting the user to re-login won't fix these until connectivity recovers.
 */
const COMMAND_IDENTITY_UNAVAILABLE_RE = /\bcredential\s+identity\s+request\s+unavailable\b/i;

function isBinaryAllowed(binary: string, allowedBinaries?: readonly string[]): boolean {
  if (!allowedBinaries || allowedBinaries.length === 0) {
    return true;
  }
  const allowSet = new Set<string>();
  for (const entry of allowedBinaries) {
    const trimmed = entry.trim();
    if (trimmed && trimmed !== '*') {
      allowSet.add(trimmed);
    }
  }
  if (allowSet.size === 0) {
    return true;
  }
  return isBinaryInAllowSet(binary, allowSet);
}

/**
 * Runs a CLI companion health check command (e.g. `aip status` or `aip models`)
 * with bounded timeout and allowlist validation.
 *
 * - Exit 0 -> `{ reachable: true, healthState: 'healthy', httpStatus: 200 }`
 * - Auth-required output -> `{ reachable: true, healthState: 'degraded', httpStatus: 401 }`
 * - Timeout / spawn error / non-zero server/network failure -> `{ reachable: false, healthState: 'cooldown', httpStatus: 503 }`
 */
export async function probeCompanionHealthCommand(
  command: readonly string[],
  options: {
    timeoutMs?: number;
    signal?: AbortSignal;
    allowedBinaries?: readonly string[];
    execImpl?: typeof execInProcessGroup;
    env?: NodeJS.ProcessEnv;
  } = {},
): Promise<CustomEndpointProbeResult> {
  const checkedAt = new Date().toISOString();
  const cmdLabel = command.join(' ').trim() || '(empty command)';

  if (command.length === 0 || command.length > 16) {
    return {
      reachable: false,
      healthState: 'degraded',
      httpStatus: null,
      detail: 'Companion health command must contain 1 to 16 tokens',
      probedUrl: cmdLabel,
      checkedAt,
    };
  }

  for (const token of command) {
    if (!isValidCommandToken(token)) {
      return {
        reachable: false,
        healthState: 'degraded',
        httpStatus: null,
        detail: `Invalid token "${token}" in companion health command`,
        probedUrl: cmdLabel,
        checkedAt,
      };
    }
  }

  const binary = command[0]!;
  if (!isBinaryAllowed(binary, options.allowedBinaries)) {
    return {
      reachable: false,
      healthState: 'degraded',
      httpStatus: null,
      detail: `Companion health binary "${binary}" is not allowed`,
      probedUrl: cmdLabel,
      checkedAt,
    };
  }

  if (options.signal?.aborted) {
    return {
      reachable: false,
      healthState: 'cooldown',
      httpStatus: 503,
      cooldownSeconds: 45,
      detail: `Companion health check aborted (${cmdLabel})`,
      probedUrl: cmdLabel,
      checkedAt,
    };
  }

  const timeoutMs = options.timeoutMs ?? 4_000;
  const execFn = options.execImpl ?? execInProcessGroup;
  const resolvedBinary =
    (await findExecutableInPath(binary, { baseEnv: options.env })) ?? binary;

  try {
    const res = await execFn(resolvedBinary, command.slice(1), {
      timeoutMs,
      signal: options.signal,
      graceMs: 500,
      ...(options.env ? { env: options.env } : {}),
    });
    const doneAt = new Date().toISOString();

    if (res.aborted || options.signal?.aborted) {
      return {
        reachable: false,
        healthState: 'cooldown',
        httpStatus: 503,
        cooldownSeconds: 45,
        detail: `Companion health check aborted (${cmdLabel})`,
        probedUrl: cmdLabel,
        checkedAt: doneAt,
      };
    }

    if (!res.timedOut && res.exitCode === 0) {
      return {
        reachable: true,
        healthState: 'healthy',
        httpStatus: 200,
        detail: `Companion health check OK (${cmdLabel})`,
        probedUrl: cmdLabel,
        checkedAt: doneAt,
      };
    }

    const combined = `${res.stderr}\n${res.stdout}`
      .replace(ANSI_ESCAPE_RE, '')
      .trim();
    const summaryLine =
      combined
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
        .slice(-2)
        .join(' | ')
        .slice(0, 240) || (res.timedOut ? `timed out after ${timeoutMs}ms` : `exit code ${res.exitCode}`);

    if (!res.timedOut && COMMAND_IDENTITY_UNAVAILABLE_RE.test(combined)) {
      return {
        reachable: false,
        healthState: 'cooldown',
        httpStatus: 503,
        cooldownSeconds: 45,
        authFailure: false,
        detail: `Companion identity service unreachable (${cmdLabel} — check network/Tailscale DNS on this runner): ${summaryLine}`,
        probedUrl: cmdLabel,
        checkedAt: doneAt,
      };
    }

    if (!res.timedOut && COMMAND_AUTH_ERROR_RE.test(combined) && !COMMAND_TRANSPORT_ERROR_RE.test(combined)) {
      const storageHint = /unsafe\s+or\s+unavailable\s+(?:storage|lock)/i.test(combined)
        ? ' — check directory permissions/ACLs'
        : /corrupt\s+storage/i.test(combined)
          ? ' — corrupt credential file; re-authenticate to reset'
          : '';
      return {
        reachable: true,
        healthState: 'degraded',
        httpStatus: 401,
        authFailure: true,
        detail: `Companion authentication required (${cmdLabel}${storageHint}): ${summaryLine}`,
        probedUrl: cmdLabel,
        checkedAt: doneAt,
      };
    }

    return {
      reachable: false,
      healthState: 'cooldown',
      httpStatus: 503,
      cooldownSeconds: 45,
      ...(COMMAND_AUTH_REFUSAL_RE.test(combined) ? { authFailure: true } : {}),
      detail: `Companion health check failed (${cmdLabel}): ${summaryLine}`,
      probedUrl: cmdLabel,
      checkedAt: doneAt,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      reachable: false,
      healthState: 'cooldown',
      httpStatus: 503,
      cooldownSeconds: 45,
      detail: `Companion health check failed (${cmdLabel}): ${msg}`,
      probedUrl: cmdLabel,
      checkedAt: new Date().toISOString(),
    };
  }
}
