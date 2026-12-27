import type { CostTier, HarnessType, ProviderKind } from './schemas/domain.js';

export const DEFAULT_OPENROUTER_OPENAI_BASE_URL = 'https://openrouter.ai/api/v1';
export const DEFAULT_OPENROUTER_ANTHROPIC_BASE_URL = 'https://openrouter.ai/api';

export const CLOUD_PROVIDER_HOSTS = new Set([
  'openrouter.ai',
  'api.openai.com',
  'api.anthropic.com',
  'api.githubcopilot.com',
  'generativelanguage.googleapis.com',
]);

const CLOUD_PROVIDER_SUFFIXES = [
  '.openrouter.ai',
  '.openai.com',
  '.anthropic.com',
  '.githubcopilot.com',
  '.googleapis.com',
];

function parseHttpHostname(baseUrl: string | null | undefined): string | null {
  if (!baseUrl) {
    return null;
  }
  const trimmed = baseUrl.trim();
  if (!trimmed) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }
  const hostname = parsed.hostname.toLowerCase();
  return hostname || null;
}

/**
 * Returns `true` when `baseUrl` targets an OpenRouter API host (`openrouter.ai`).
 */
export function isOpenRouterBaseUrl(baseUrl: string | null | undefined): boolean {
  const hostname = parseHttpHostname(baseUrl);
  if (!hostname) {
    return false;
  }
  return hostname === 'openrouter.ai' || hostname.endsWith('.openrouter.ai');
}

/**
 * Returns the canonical OpenRouter base URL for the requested CLI harness.
 * Claude Code appends `/v1/messages`, so it expects `https://openrouter.ai/api`.
 */
export function getDefaultOpenRouterBaseUrl(harness: HarnessType): string {
  return harness === 'claude'
    ? DEFAULT_OPENROUTER_ANTHROPIC_BASE_URL
    : DEFAULT_OPENROUTER_OPENAI_BASE_URL;
}

export interface ProviderKindInput {
  kind?: ProviderKind | null;
  baseUrl?: string | null;
  quotaConfigJson?: { openRouterKeyCheck?: boolean } | null;
}

/**
 * Resolves a provider's explicit `kind`, falling back cleanly for legacy rows/payloads
 * without relying on magic provider IDs.
 */
export function resolveProviderKind(input: ProviderKindInput): ProviderKind {
  if (
    input.kind === 'cli' ||
    input.kind === 'openrouter' ||
    input.kind === 'custom' ||
    input.kind === 'strata'
  ) {
    return input.kind;
  }
  if (input.quotaConfigJson?.openRouterKeyCheck === true || isOpenRouterBaseUrl(input.baseUrl)) {
    return 'openrouter';
  }
  if (input.baseUrl && input.baseUrl.trim().length > 0) {
    return 'custom';
  }
  return 'cli';
}

/**
 * Returns `true` when the provider routes through OpenRouter.
 */
export function isOpenRouterProvider(input: ProviderKindInput): boolean {
  return resolveProviderKind(input) === 'openrouter';
}

/**
 * Returns `true` when OpenRouter key balance polling should run for the provider.
 */
export function shouldCheckOpenRouterBalance(input: ProviderKindInput): boolean {
  if (input.quotaConfigJson?.openRouterKeyCheck === false) {
    return false;
  }
  if (input.quotaConfigJson?.openRouterKeyCheck === true) {
    return true;
  }
  return resolveProviderKind(input) === 'openrouter';
}

/**
 * Returns `true` when `baseUrl` is a valid HTTP(S) URL targeting a custom/self-hosted
 * endpoint (LAN, Tailscale MagicDNS, local proxy, etc.) rather than a major public
 * cloud LLM API host.
 */
export function isCustomEndpointBaseUrl(baseUrl: string | null | undefined): boolean {
  const hostname = parseHttpHostname(baseUrl);
  if (!hostname) {
    return false;
  }

  if (CLOUD_PROVIDER_HOSTS.has(hostname)) {
    return false;
  }

  return !CLOUD_PROVIDER_SUFFIXES.some((suffix) => hostname.endsWith(suffix));
}

/**
 * Returns `true` when `baseUrl` targets a loopback, RFC1918 private IPv4,
 * Tailscale/internal hostname, or `.local` address.
 */
export function isLocalOrPrivateBaseUrl(baseUrl: string | null | undefined): boolean {
  const hostname = parseHttpHostname(baseUrl);
  if (!hostname) {
    return false;
  }
  if (
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname === '::1' ||
    hostname === '[::1]' ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal') ||
    hostname.endsWith('.svc') ||
    hostname.endsWith('.cluster.local') ||
    hostname.endsWith('.ts.net')
  ) {
    return true;
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  if (ipv4) {
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    if (a === 10 || a === 127) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  return false;
}

/**
 * Infers a sensible default billing tier when `costTier` is not explicitly set.
 * - `strata` or local/private self-hosted endpoints -> `'local'`
 * - CLI accounts without a custom/openrouter remote endpoint -> `'subscription'`
 * - OpenRouter and external metered APIs -> `'metered'`
 */
export function inferDefaultCostTier(input: ProviderKindInput & { costTier?: CostTier | null }): CostTier {
  if (
    input.costTier === 'local' ||
    input.costTier === 'subscription' ||
    input.costTier === 'metered'
  ) {
    return input.costTier;
  }
  const kind = resolveProviderKind(input);
  if (kind === 'strata') {
    return 'local';
  }
  if (kind === 'openrouter') {
    return 'metered';
  }
  if (input.baseUrl && isLocalOrPrivateBaseUrl(input.baseUrl)) {
    return 'local';
  }
  if (kind === 'cli' && (!input.baseUrl || !input.baseUrl.trim())) {
    return 'subscription';
  }
  return 'metered';
}
