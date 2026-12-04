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

/**
 * Returns `true` when `baseUrl` is a valid HTTP(S) URL targeting a custom/self-hosted
 * endpoint (LAN, Tailscale MagicDNS, local proxy, etc.) rather than a major public
 * cloud LLM API host.
 */
export function isCustomEndpointBaseUrl(baseUrl: string | null | undefined): boolean {
  if (!baseUrl) {
    return false;
  }
  const trimmed = baseUrl.trim();
  if (!trimmed) {
    return false;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false;
  }

  const hostname = parsed.hostname.toLowerCase();
  if (!hostname) {
    return false;
  }

  if (CLOUD_PROVIDER_HOSTS.has(hostname)) {
    return false;
  }

  return !CLOUD_PROVIDER_SUFFIXES.some((suffix) => hostname.endsWith(suffix));
}
