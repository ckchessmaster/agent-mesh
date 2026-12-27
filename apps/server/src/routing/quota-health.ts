import {
  isCustomEndpointBaseUrl,
  shouldCheckOpenRouterBalance,
  type ProviderHealthProbeTarget,
  type ProviderHealthReportItem,
  type ProviderHealthState,
  type UsageFailureReason,
} from '@agentmesh/shared';
import { resolveCompanionHealthCommand, type CliCompanionDto } from './companion-store.js';
import type {
  ProviderAccountDto,
  ProviderAccountStore,
  ProviderCredentials,
} from './provider-store.js';
import type { ProviderUsageStats, UsageOutcome } from './usage-store.js';

export function extractProbeApiKey(
  creds: ProviderCredentials | null | undefined,
): string | undefined {
  if (!creds) return undefined;
  const candidate =
    creds.apiKey ??
    creds.env?.['OPENAI_API_KEY'] ??
    creds.env?.['ANTHROPIC_AUTH_TOKEN'] ??
    creds.env?.['ANTHROPIC_API_KEY'] ??
    creds.env?.['OPENROUTER_API_KEY'] ??
    creds.env?.['API_KEY'];
  const trimmed = typeof candidate === 'string' ? candidate.trim() : '';
  return trimmed.length > 0 ? trimmed : undefined;
}

export async function collectProviderProbeApiKeys(
  providers: readonly ProviderAccountDto[],
  providerStore: ProviderAccountStore,
): Promise<Map<string, string>> {
  const apiKeys = new Map<string, string>();
  await Promise.all(
    providers.map(async (provider) => {
      if (!provider.enabled || !provider.hasCredentials) return;
      const trimmedBaseUrl = provider.baseUrl?.trim() ?? '';
      if (!trimmedBaseUrl) return;
      if (!isCustomEndpointBaseUrl(trimmedBaseUrl) && !provider.fallbackProviderId) return;
      try {
        const creds = await providerStore.getDecryptedCredentials(provider.id);
        const key = extractProbeApiKey(creds);
        if (key) {
          apiKeys.set(provider.id, key);
        }
      } catch {
        // Best-effort only; never block probe sync if one provider's credentials fail to decrypt
      }
    }),
  );
  return apiKeys;
}

export function buildProviderHealthProbeTargets(
  providers: readonly ProviderAccountDto[],
  companions: readonly CliCompanionDto[] = [],
  apiKeysByProviderId?: ReadonlyMap<string, string>,
): ProviderHealthProbeTarget[] {
  const companionById = new Map<string, CliCompanionDto>();
  for (const c of companions) {
    if (c.enabled) {
      companionById.set(c.id, c);
    }
  }

  const targets: ProviderHealthProbeTarget[] = [];
  for (const provider of providers) {
    if (!provider.enabled) {
      continue;
    }
    const trimmedBaseUrl = provider.baseUrl?.trim() ?? '';
    if (
      trimmedBaseUrl &&
      (isCustomEndpointBaseUrl(trimmedBaseUrl) || Boolean(provider.fallbackProviderId))
    ) {
      const apiKey = apiKeysByProviderId?.get(provider.id);
      targets.push({
        accountId: provider.id,
        name: provider.name,
        harness: provider.harnessType,
        baseUrl: trimmedBaseUrl,
        ...(apiKey ? { apiKey } : {}),
      });
      continue;
    }

    if (provider.companionId) {
      const companion = companionById.get(provider.companionId);
      const healthCmd = resolveCompanionHealthCommand(companion);
      if (healthCmd && healthCmd.length > 0) {
        targets.push({
          accountId: provider.id,
          name: provider.name,
          harness: provider.harnessType,
          baseUrl: null,
          healthCheckCommand: healthCmd,
        });
      }
    }
  }
  return targets;
}

export const BACKOFF_503_SECONDS = [30, 120, 300] as const;
export const DEFAULT_COOLDOWN_429_SECONDS = 900; // 15 minutes
export const DEFAULT_COOLDOWN_AUTH_FAILURE_SECONDS = 120; // 2 minutes (cleared immediately on fresh login)
export const DEFAULT_OPENROUTER_AUTH_KEY_URL = 'https://openrouter.ai/api/v1/auth/key';

export type ProviderFailureKind = 'rate_limit' | 'service_unavailable' | 'auth_failure' | 'other';

export interface ProviderFailureInput {
  httpStatus?: number | null;
  errorCode?: string | null;
  errorMessage?: string | null;
}

export interface RecordedFailureResult {
  kind: ProviderFailureKind;
  failoverEligible: boolean;
  cooldownSeconds: number;
  cooldownUntil: Date | null;
  healthState: ProviderHealthState;
  outcome: UsageOutcome;
  consecutive503Count: number;
}

export interface QuotaEvaluationResult {
  softCapped: boolean;
  reason?: string;
  dailyTurns: number;
  weeklyTurns: number;
  dailyTurnSoftCap?: number;
  weeklyTurnSoftCap?: number;
  manualRemainingPct?: number;
}

export interface OpenRouterBalanceInfo {
  providerId: string;
  label?: string | null;
  usageUsd: number | null;
  limitUsd: number | null;
  remainingUsd: number | null;
  isFreeTier?: boolean;
  checkedAt: string;
  error?: string;
}

const RATE_LIMIT_CODES = new Set([
  '429',
  'rate_limited',
  'rate_limit',
  'quota_exhausted',
  'too_many_requests',
]);

const UNAVAILABLE_CODES = new Set([
  '502',
  '503',
  '504',
  'service_unavailable',
  'companion_offline',
  'runner_disconnected',
  'upstream_unavailable',
  'econnrefused',
  'etimedout',
  'esockettimedout',
  'enotfound',
  'econnreset',
  'ehostunreach',
  'enetunreach',
  'eai_again',
  'network_error',
  'connection_failed',
  'preflight_unreachable',
  'strata_start_failed',
]);

export function normalizeBaseUrl(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    const pathname = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.origin}${pathname}`;
  } catch {
    return trimmed.replace(/\/+$/, '').toLowerCase();
  }
}

const IDENTITY_UNAVAILABLE_RE = /\bcredential\s+identity\s+request\s+unavailable\b/i;

const AUTH_FAILURE_CODES = new Set([
  '401',
  '403',
  'auth_failed',
  'unauthorized',
  'authentication_failed',
  'invalid_api_key',
  'invalid_token',
]);

const AUTH_FAILURE_MESSAGE_RE =
  /\b(?:http(?:\s+status)?\s*[:/]?\s*(?:401|403)|status(?:\s+code)?\s*[:=]?\s*(?:401|403)|unauthorized|authentication\s+failed|authentication\s+required|re-?authentication\s+required|invalid[_\s-]?api[_\s-]?key|invalid[_\s-]?token|not\s+logged\s+in|not\s+authenticated|no\s+authentication\s+information|token\s+(?:expired|revoked|rejected|refused)|expired\s+token|refresh\s+token\s+(?:revoked|invalid|expired|rejected|refused)|identity\s+request\s+refused|credential\s+(?:revoked|invalid|expired|rejected|refused|unsafe\s+or\s+unavailable\s+storage)|classic\s+personal\s+access\s+token|bad\s+credentials|login\s+required|forbidden)\b/i;

export function classifyProviderFailure(input: ProviderFailureInput): ProviderFailureKind {
  const code = input.errorCode?.trim().toLowerCase() ?? '';
  const msg = input.errorMessage?.trim().toLowerCase() ?? '';

  if (code === 'preflight_unreachable') {
    return input.httpStatus === 429 ? 'rate_limit' : 'service_unavailable';
  }

  // `aip: credential identity request unavailable` is a DNS/Tailscale/transport
  // outage, NOT a revoked/missing login. Treat as service_unavailable so it
  // uses 503 backoff & failover without prompting the user to re-login.
  if (IDENTITY_UNAVAILABLE_RE.test(msg)) {
    return 'service_unavailable';
  }

  if (
    input.httpStatus === 429 ||
    RATE_LIMIT_CODES.has(code) ||
    /\b429\b|rate[\s_-]?limit|quota[\s_-]?exhaust|too many requests/i.test(msg)
  ) {
    return 'rate_limit';
  }

  if (
    input.httpStatus !== 401 &&
    input.httpStatus !== 403 &&
    (input.httpStatus === 502 ||
      input.httpStatus === 503 ||
      input.httpStatus === 504 ||
      UNAVAILABLE_CODES.has(code) ||
      /(?:\b(?:502|503|504|service[\s_-]?unavailable|bad\s+gateway|gateway\s+timeout|companion[\s_-]?offline|econnrefused|etimedout|esockettimedout|enotfound|ehostunreach|enetunreach|econnreset|eai_again|connection\s+(?:failed|refused|reset|closed|timed\s+out|error)|error\s+sending\s+request|socket\s+hang\s+up|stream\s+disconnected)\b|waiting\s+for\s+network)/i.test(
        msg,
      ))
  ) {
    return 'service_unavailable';
  }

  if (
    input.httpStatus === 401 ||
    input.httpStatus === 403 ||
    AUTH_FAILURE_CODES.has(code) ||
    AUTH_FAILURE_MESSAGE_RE.test(msg)
  ) {
    return 'auth_failure';
  }

  return 'other';
}

const TIMEOUT_ERROR_CODES = new Set([
  '504',
  'etimedout',
  'esockettimedout',
  'turn_timeout',
  'timeout',
  'gateway_timeout',
]);

const TIMEOUT_ERROR_MESSAGE_RE =
  /\b(?:timed?\s*out(?:\s+after)?|timeout\s+(?:after|exceeded)|inactivity\s+timeout|wall[-\s]?clock\s+timeout|gateway\s+timeout|http(?:\s+status)?\s*[:/]?\s*504|status(?:\s+code)?\s*[:=]?\s*504|etimedout|esockettimedout)\b/i;

const RUNNER_DISCONNECT_CODES = new Set([
  'runner_disconnected',
  'companion_offline',
]);

const CONTEXT_OVERFLOW_CODES = new Set([
  'vram_exhausted',
  'context_overflow',
  'context_length_exceeded',
]);

/**
 * Classifies a failed turn attempt into a structured analytics `failureReason`
 * so Dashboard Reliability & Fallbacks can accurately separate Timeouts (504 /
 * inactivity / wall-clock) from 429/Quota, Runner Disconnects, Auth Failures,
 * Context Overflow, and generic Crashes — without changing circuit-breaker
 * cooldown behavior in `classifyProviderFailure()`.
 */
export function classifyUsageFailureReason(input: ProviderFailureInput): UsageFailureReason {
  const code = input.errorCode?.trim().toLowerCase() ?? '';
  const msg = input.errorMessage?.trim().toLowerCase() ?? '';

  if (RUNNER_DISCONNECT_CODES.has(code) || /\brunner[_\s-]?disconnected\b/i.test(msg)) {
    return 'runner_disconnect';
  }

  if (
    input.httpStatus === 504 ||
    TIMEOUT_ERROR_CODES.has(code) ||
    TIMEOUT_ERROR_MESSAGE_RE.test(msg)
  ) {
    return 'timeout';
  }

  if (
    CONTEXT_OVERFLOW_CODES.has(code) ||
    /\b(?:context[_\s-]?(?:length|window)|vram[_\s-]?exhausted|out\s+of\s+memory|kv[_\s-]?cache)\b/i.test(
      msg,
    )
  ) {
    return 'context_overflow';
  }

  const kind = classifyProviderFailure(input);
  if (kind === 'rate_limit') return 'rate_limit';
  if (kind === 'auth_failure') return 'auth_failure';
  if (kind === 'service_unavailable' || kind === 'other') return 'crash';
  return 'other';
}

const MAX_PARSED_RESET_SECONDS = 7 * 24 * 60 * 60; // 7 days sanity cap

function resetUnitToSeconds(unit: string): number {
  const u = unit.toLowerCase();
  if (u.startsWith('d')) return 86_400;
  if (u.startsWith('h')) return 3_600;
  if (u.startsWith('m')) return 60;
  return 1;
}

const RESET_KEYWORD_RE =
  /\b(?:resets?\s+(?:in|after)|reset\s+(?:in|after)|try\s+again\s+in|retry\s+(?:in|after)|wait\s+(?:for\s+)?|cooldown\s+(?:for|of|in)?\s*)/gi;
const DURATION_TOKEN_RE =
  /^\s*(\d+(?:\.\d+)?)\s*(days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])/i;

/**
 * Parses explicit reset durations out of provider 429/quota error messages,
 * e.g. "Resets in 50h21m18s", "try again in 2h 15m", "retry after 45s",
 * "wait 1d 3h", "resets in 30 minutes", or a numeric "retry-after: 120".
 * Returns seconds (capped at 7 days) or null when no usable duration is found.
 */
export function parseResetDelaySeconds(text: string | null | undefined): number | null {
  if (!text) return null;

  // Numeric retry-after header/message: "retry-after: 120", "Retry-After 45"
  const retryAfter = /\bretry[-\s]?after\s*[:=]?\s*(\d+(?:\.\d+)?)\b/i.exec(text);
  if (retryAfter?.[1]) {
    const secs = Math.ceil(Number.parseFloat(retryAfter[1]));
    if (secs > 0) return Math.min(secs, MAX_PARSED_RESET_SECONDS);
  }

  // Compound/unit durations following reset/retry keywords.
  RESET_KEYWORD_RE.lastIndex = 0;
  const keyword = RESET_KEYWORD_RE.exec(text);
  if (!keyword) return null;
  let cursor = keyword.index + keyword[0].length;
  const skip = /^\s*:?\s*/.exec(text.slice(cursor));
  if (skip) cursor += skip[0].length;

  let totalSeconds = 0;
  let tokens = 0;
  for (;;) {
    const token = DURATION_TOKEN_RE.exec(text.slice(cursor));
    if (!token?.[1] || !token[2]) break;
    totalSeconds += resetUnitToSeconds(token[2]) * Number.parseFloat(token[1]);
    tokens += 1;
    cursor += token[0].length;
    // Allow separators between compound tokens: "2h 15m", "1d, 3h", "2h and 30m"
    const sep = /^[,\s]*(?:and\s+)?[,\s]*/i.exec(text.slice(cursor));
    if (sep) cursor += sep[0].length;
  }

  if (tokens === 0 || totalSeconds <= 0) return null;
  return Math.min(Math.ceil(totalSeconds), MAX_PARSED_RESET_SECONDS);
}

export function isFailoverEligibleFailure(input: ProviderFailureInput): boolean {
  const kind = classifyProviderFailure(input);
  return kind === 'rate_limit' || kind === 'service_unavailable' || kind === 'auth_failure';
}

/**
 * Exponential backoff for 503 / service_unavailable / companion_offline:
 * default 30s -> 120s -> 300s (attempt 1, 2, 3+).
 */
export function compute503BackoffSeconds(
  consecutiveCount: number,
  configuredBaseSeconds?: number,
): number {
  const idx = Math.max(0, Math.min(consecutiveCount - 1, BACKOFF_503_SECONDS.length - 1));
  if (!configuredBaseSeconds || configuredBaseSeconds === BACKOFF_503_SECONDS[0]) {
    return BACKOFF_503_SECONDS[idx] ?? 300;
  }
  const multipliers = [1, 4, 10] as const;
  return configuredBaseSeconds * (multipliers[idx] ?? 10);
}

export function isProviderInCooldown(
  provider: Pick<ProviderAccountDto, 'healthState' | 'cooldownUntil'>,
  now: Date = new Date(),
): boolean {
  if (provider.healthState !== 'cooldown') return false;
  if (!provider.cooldownUntil) return false;
  return new Date(provider.cooldownUntil).getTime() > now.getTime();
}

export function getEffectiveHealthState(
  provider: Pick<ProviderAccountDto, 'enabled' | 'healthState' | 'cooldownUntil'>,
  now: Date = new Date(),
): ProviderHealthState {
  if (!provider.enabled || provider.healthState === 'disabled') {
    return 'disabled';
  }
  if (provider.healthState === 'cooldown') {
    if (provider.cooldownUntil && new Date(provider.cooldownUntil).getTime() <= now.getTime()) {
      return 'healthy';
    }
    return 'cooldown';
  }
  return provider.healthState;
}

export function evaluateQuotaStatus(
  provider: Pick<ProviderAccountDto, 'quotaConfigJson'>,
  usage?: ProviderUsageStats | null,
): QuotaEvaluationResult {
  const quota = provider.quotaConfigJson ?? {};
  const dailyTurns = usage?.dailyTurns ?? 0;
  const weeklyTurns = usage?.weeklyTurns ?? 0;

  const base: QuotaEvaluationResult = {
    softCapped: false,
    dailyTurns,
    weeklyTurns,
    dailyTurnSoftCap: quota.dailyTurnSoftCap,
    weeklyTurnSoftCap: quota.weeklyTurnSoftCap,
    manualRemainingPct: quota.manualRemainingPct,
  };

  if (quota.manualRemainingPct !== undefined && quota.manualRemainingPct <= 0) {
    return {
      ...base,
      softCapped: true,
      reason: `Manual remaining quota is ${quota.manualRemainingPct}%`,
    };
  }

  if (quota.dailyTurnSoftCap !== undefined && dailyTurns >= quota.dailyTurnSoftCap) {
    return {
      ...base,
      softCapped: true,
      reason: `Daily soft cap reached (${dailyTurns}/${quota.dailyTurnSoftCap} turns)`,
    };
  }

  if (quota.weeklyTurnSoftCap !== undefined && weeklyTurns >= quota.weeklyTurnSoftCap) {
    return {
      ...base,
      softCapped: true,
      reason: `Weekly soft cap reached (${weeklyTurns}/${quota.weeklyTurnSoftCap} turns)`,
    };
  }

  return base;
}

/**
 * Tracks per-provider circuit breaker state, 503 exponential backoff,
 * 429 cooldowns, and live runner provider health reports.
 */
export class QuotaHealthTracker {
  private readonly consecutive503Counts = new Map<string, number>();
  private readonly authFailureProviderIds = new Set<string>();

  constructor(private readonly providerStore: ProviderAccountStore) {}

  private isAuthFailureCooldown(provider: Pick<ProviderAccountDto, 'id' | 'lastError'>): boolean {
    return (
      this.authFailureProviderIds.has(provider.id) ||
      classifyProviderFailure({ errorMessage: provider.lastError }) === 'auth_failure'
    );
  }

  getConsecutive503Count(providerId: string): number {
    return this.consecutive503Counts.get(providerId) ?? 0;
  }

  async recordFailure(
    provider: ProviderAccountDto,
    failure: ProviderFailureInput,
    now: Date = new Date(),
  ): Promise<RecordedFailureResult> {
    const kind = classifyProviderFailure(failure);
    const errorSummary =
      failure.errorMessage ||
      failure.errorCode ||
      (failure.httpStatus ? `HTTP ${failure.httpStatus}` : 'Provider error');

    if (kind === 'service_unavailable') {
      this.authFailureProviderIds.delete(provider.id);
      const nextCount = (this.consecutive503Counts.get(provider.id) ?? 0) + 1;
      this.consecutive503Counts.set(provider.id, nextCount);

      const cooldownSeconds = compute503BackoffSeconds(
        nextCount,
        provider.quotaConfigJson?.cooldownSecondsOn503,
      );
      const cooldownUntil = new Date(now.getTime() + cooldownSeconds * 1000);

      await this.providerStore.updateHealth(provider.id, {
        healthState: 'cooldown',
        cooldownUntil,
        lastError: errorSummary,
      });

      return {
        kind,
        failoverEligible: true,
        cooldownSeconds,
        cooldownUntil,
        healthState: 'cooldown',
        outcome: '503_failover',
        consecutive503Count: nextCount,
      };
    }

    if (kind === 'rate_limit') {
      this.authFailureProviderIds.delete(provider.id);
      // Prefer an explicit reset duration from the provider error message
      // (e.g. "Resets in 50h21m18s") over the fixed default cooldown.
      const parsedResetSeconds = parseResetDelaySeconds(failure.errorMessage);
      const cooldownSeconds =
        parsedResetSeconds ??
        provider.quotaConfigJson?.cooldownSecondsOn429 ??
        DEFAULT_COOLDOWN_429_SECONDS;
      const cooldownUntil = new Date(now.getTime() + cooldownSeconds * 1000);

      await this.providerStore.updateHealth(provider.id, {
        healthState: 'cooldown',
        cooldownUntil,
        lastError: errorSummary,
      });

      return {
        kind,
        failoverEligible: true,
        cooldownSeconds,
        cooldownUntil,
        healthState: 'cooldown',
        outcome: '429_quota',
        consecutive503Count: this.getConsecutive503Count(provider.id),
      };
    }

    if (kind === 'auth_failure') {
      this.authFailureProviderIds.add(provider.id);
      const cooldownSeconds = DEFAULT_COOLDOWN_AUTH_FAILURE_SECONDS;
      const cooldownUntil = new Date(now.getTime() + cooldownSeconds * 1000);

      await this.providerStore.updateHealth(provider.id, {
        healthState: 'cooldown',
        cooldownUntil,
        lastError: errorSummary,
      });

      return {
        kind,
        failoverEligible: true,
        cooldownSeconds,
        cooldownUntil,
        healthState: 'cooldown',
        outcome: 'error',
        consecutive503Count: this.getConsecutive503Count(provider.id),
      };
    }

    // Other non-failover error: record lastError without putting provider into cooldown
    await this.providerStore.updateHealth(provider.id, {
      healthState: provider.healthState === 'disabled' ? 'disabled' : 'degraded',
      cooldownUntil: provider.cooldownUntil ? new Date(provider.cooldownUntil) : null,
      lastError: errorSummary,
    });

    return {
      kind,
      failoverEligible: false,
      cooldownSeconds: 0,
      cooldownUntil: null,
      healthState: 'degraded',
      outcome: 'error',
      consecutive503Count: this.getConsecutive503Count(provider.id),
    };
  }

  async recordSuccess(providerId: string): Promise<void> {
    this.consecutive503Counts.delete(providerId);
    this.authFailureProviderIds.delete(providerId);
    const provider = await this.providerStore.getById(providerId);
    if (!provider) return;
    if (provider.healthState !== 'healthy' || provider.cooldownUntil || provider.lastError) {
      await this.providerStore.resetHealth(providerId);
    }
  }

  async resetHealth(providerId: string): Promise<ProviderAccountDto | null> {
    this.consecutive503Counts.delete(providerId);
    this.authFailureProviderIds.delete(providerId);
    return this.providerStore.resetHealth(providerId);
  }

  /**
   * Immediately clears cooldowns caused by authentication failures (leaving
   * active 429/503 cooldowns intact) after a fresh login or auth capture.
   */
  async clearAuthFailureCooldowns(providerIds: readonly string[]): Promise<ProviderAccountDto[]> {
    const uniqueIds = new Set(providerIds.filter(Boolean));
    if (uniqueIds.size === 0) return [];
    const updated: ProviderAccountDto[] = [];
    for (const providerId of uniqueIds) {
      const provider = await this.providerStore.getById(providerId);
      if (!provider || provider.healthState === 'disabled') continue;
      if (provider.healthState === 'healthy' && !provider.cooldownUntil && !provider.lastError) {
        this.authFailureProviderIds.delete(providerId);
        continue;
      }
      if (!this.isAuthFailureCooldown(provider)) {
        continue;
      }
      this.authFailureProviderIds.delete(providerId);
      const res = await this.providerStore.resetHealth(providerId);
      if (res) updated.push(res);
    }
    return updated;
  }

  /**
   * Applies live provider health reports emitted by connected runners
   * (e.g., spence-qwen / aip companion probe results).
   */
  async applyRunnerHealthReport(
    report: ProviderHealthReportItem,
    now: Date = new Date(),
  ): Promise<ProviderAccountDto[]> {
    const allProviders = await this.providerStore.list();
    let targets: ProviderAccountDto[];
    if (report.accountId) {
      targets = allProviders.filter((p) => p.id === report.accountId);
    } else if (report.baseUrl) {
      const normalizedReportBaseUrl = normalizeBaseUrl(report.baseUrl).replace(
        /(\/v1\/models|\/models|\/healthz?)$/i,
        '',
      );
      targets = allProviders.filter((p) => {
        if (p.harnessType !== report.harness || p.baseUrl === null) {
          return false;
        }
        const normalizedProviderBaseUrl = normalizeBaseUrl(p.baseUrl);
        return (
          normalizedProviderBaseUrl === normalizedReportBaseUrl ||
          normalizedProviderBaseUrl.startsWith(`${normalizedReportBaseUrl}/`)
        );
      });
    } else {
      targets = allProviders.filter((p) => p.harnessType === report.harness);
    }

    const updated: ProviderAccountDto[] = [];
    const isHarnessWideCapabilityReport = !report.accountId && !report.baseUrl;

    for (const provider of targets) {
      if (report.healthState === 'healthy') {
        if (isHarnessWideCapabilityReport) {
          // Harness-wide CLI availability reports must never wipe active cooldowns,
          // degraded errors, or 503 backoff counts — only restore previously disabled providers.
          if (provider.healthState !== 'disabled') {
            continue;
          }
          this.consecutive503Counts.delete(provider.id);
          const res = await this.providerStore.updateHealth(provider.id, {
            healthState: 'healthy',
            cooldownUntil: null,
            lastError: null,
          });
          if (res) updated.push(res);
          continue;
        }

        // Scoped probe reports (by accountId or baseUrl) must NOT wipe active 429/503
        // cooldowns (since companion probes like `aip status` only verify gateway auth
        // and not backend model serving). Auth-failure cooldowns *can* be cleared when
        // the scoped auth probe reports healthy again.
        // Backoff counters (`consecutive503Counts`) are only cleared on a real successful
        // turn (`recordSuccess`) or explicit `resetHealth`.
        if (isProviderInCooldown(provider, now)) {
          if (!this.isAuthFailureCooldown(provider)) {
            continue;
          }
        }
        this.authFailureProviderIds.delete(provider.id);

        if (
          provider.healthState !== 'healthy' ||
          provider.cooldownUntil !== null ||
          provider.lastError !== null
        ) {
          const res = await this.providerStore.updateHealth(provider.id, {
            healthState: 'healthy',
            cooldownUntil: null,
            lastError: null,
          });
          if (res) updated.push(res);
        }
      } else if (report.healthState === 'disabled') {
        if (
          provider.healthState === 'disabled' &&
          provider.lastError === (report.detail ?? 'Disabled by runner health report')
        ) {
          continue;
        }
        const res = await this.providerStore.updateHealth(provider.id, {
          healthState: 'disabled',
          cooldownUntil: null,
          lastError: report.detail ?? 'Disabled by runner health report',
        });
        if (res) updated.push(res);
      } else if (report.healthState === 'cooldown') {
        this.authFailureProviderIds.delete(provider.id);
        const cooldownSeconds =
          report.cooldownSeconds ??
          (report.httpStatus === 429
            ? (provider.quotaConfigJson?.cooldownSecondsOn429 ?? DEFAULT_COOLDOWN_429_SECONDS)
            : compute503BackoffSeconds(
                (this.consecutive503Counts.get(provider.id) ?? 0) + 1,
                provider.quotaConfigJson?.cooldownSecondsOn503,
              ));
        const cooldownUntil = new Date(now.getTime() + cooldownSeconds * 1000);
        const res = await this.providerStore.updateHealth(provider.id, {
          healthState: 'cooldown',
          cooldownUntil,
          lastError: report.detail ?? `Runner reported ${report.healthState}`,
        });
        if (res) updated.push(res);
      } else {
        // degraded: when a scoped companion probe reports HTTP 401 / auth failure,
        // apply a short auth-failure cooldown so model-router skips the provider and
        // fails over instead of routing turns into a wall.
        const isAuthFailure =
          report.httpStatus === 401 ||
          classifyProviderFailure({
            httpStatus: report.httpStatus,
            errorMessage: report.detail,
          }) === 'auth_failure';
        if (isAuthFailure && !isHarnessWideCapabilityReport) {
          this.authFailureProviderIds.add(provider.id);
          const cooldownSeconds = DEFAULT_COOLDOWN_AUTH_FAILURE_SECONDS;
          const cooldownUntil = new Date(now.getTime() + cooldownSeconds * 1000);
          const res = await this.providerStore.updateHealth(provider.id, {
            healthState: 'cooldown',
            cooldownUntil,
            lastError: report.detail ?? 'Authentication required',
          });
          if (res) updated.push(res);
        } else {
          const res = await this.providerStore.updateHealth(provider.id, {
            healthState: 'degraded',
            cooldownUntil: null,
            lastError: report.detail ?? 'Degraded',
          });
          if (res) updated.push(res);
        }
      }
    }

    return updated;
  }
}

export interface OpenRouterBalancePollerOptions {
  fetchFn?: typeof fetch;
  endpoint?: string;
  cacheTtlMs?: number;
}

interface CachedBalance {
  info: OpenRouterBalanceInfo;
  expiresAtMs: number;
}

export class OpenRouterBalancePoller {
  private readonly fetchFn: typeof fetch;
  private readonly endpoint: string;
  private readonly cacheTtlMs: number;
  private readonly cache = new Map<string, CachedBalance>();

  constructor(options: OpenRouterBalancePollerOptions = {}) {
    this.fetchFn = options.fetchFn ?? fetch;
    this.endpoint = options.endpoint ?? DEFAULT_OPENROUTER_AUTH_KEY_URL;
    this.cacheTtlMs = options.cacheTtlMs ?? 60_000;
  }

  isOpenRouterAccount(provider: ProviderAccountDto): boolean {
    return shouldCheckOpenRouterBalance(provider);
  }

  clearCache(providerId?: string): void {
    if (providerId) {
      this.cache.delete(providerId);
    } else {
      this.cache.clear();
    }
  }

  async fetchBalance(
    providerId: string,
    apiKey: string,
    options: { now?: Date; forceRefresh?: boolean } = {},
  ): Promise<OpenRouterBalanceInfo> {
    const now = options.now ?? new Date();
    const nowMs = now.getTime();

    if (!options.forceRefresh) {
      const cached = this.cache.get(providerId);
      if (cached && cached.expiresAtMs > nowMs) {
        return cached.info;
      }
    }

    try {
      const signal =
        typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
          ? AbortSignal.timeout(8_000)
          : undefined;
      const response = await this.fetchFn(this.endpoint, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          Accept: 'application/json',
        },
        ...(signal ? { signal } : {}),
      });

      if (!response.ok) {
        const info: OpenRouterBalanceInfo = {
          providerId,
          usageUsd: null,
          limitUsd: null,
          remainingUsd: null,
          checkedAt: now.toISOString(),
          error: `OpenRouter API returned HTTP ${response.status}`,
        };
        return info;
      }

      const payload = (await response.json()) as {
        data?: {
          label?: string | null;
          usage?: number | null;
          limit?: number | null;
          limit_remaining?: number | null;
          is_free_tier?: boolean;
        };
      };

      const data = payload?.data;
      const usageUsd = typeof data?.usage === 'number' ? data.usage : null;
      const limitUsd = typeof data?.limit === 'number' ? data.limit : null;
      const remainingUsd =
        typeof data?.limit_remaining === 'number'
          ? data.limit_remaining
          : limitUsd !== null && usageUsd !== null
            ? Math.max(0, limitUsd - usageUsd)
            : null;

      const info: OpenRouterBalanceInfo = {
        providerId,
        label: data?.label ?? null,
        usageUsd,
        limitUsd,
        remainingUsd,
        isFreeTier: typeof data?.is_free_tier === 'boolean' ? data.is_free_tier : undefined,
        checkedAt: now.toISOString(),
      };

      this.cache.set(providerId, {
        info,
        expiresAtMs: nowMs + this.cacheTtlMs,
      });

      return info;
    } catch (err) {
      return {
        providerId,
        usageUsd: null,
        limitUsd: null,
        remainingUsd: null,
        checkedAt: now.toISOString(),
        error: err instanceof Error ? err.message : 'Failed to query OpenRouter balance',
      };
    }
  }

  async getAccountBalance(
    provider: ProviderAccountDto,
    providerStore: ProviderAccountStore,
    options: { now?: Date; forceRefresh?: boolean } = {},
  ): Promise<OpenRouterBalanceInfo | null> {
    if (!this.isOpenRouterAccount(provider)) {
      return null;
    }

    let creds: Awaited<ReturnType<ProviderAccountStore['getDecryptedCredentials']>>;
    try {
      creds = await providerStore.getDecryptedCredentials(provider.id);
    } catch (err) {
      return {
        providerId: provider.id,
        usageUsd: null,
        limitUsd: null,
        remainingUsd: null,
        checkedAt: (options.now ?? new Date()).toISOString(),
        error:
          err instanceof Error
            ? `Failed to decrypt OpenRouter credentials: ${err.message}`
            : 'Failed to decrypt OpenRouter credentials',
      };
    }

    const apiKey =
      creds?.apiKey ??
      creds?.env?.['OPENROUTER_API_KEY'] ??
      creds?.env?.['OPENAI_API_KEY'] ??
      null;
    if (!apiKey) {
      return {
        providerId: provider.id,
        usageUsd: null,
        limitUsd: null,
        remainingUsd: null,
        checkedAt: (options.now ?? new Date()).toISOString(),
        error: 'No API key configured for OpenRouter balance check',
      };
    }

    return this.fetchBalance(provider.id, apiKey, options);
  }
}
