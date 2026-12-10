import type { RunnerInfo } from './schemas/runner-rpc.js';

function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/^\[/, '').replace(/\]$/, '');
}

function parseHttpUrlHostAndPort(rawUrl: string | null | undefined): {
  host: string;
  port: number;
} | null {
  if (!rawUrl) {
    return null;
  }
  const trimmed = rawUrl.trim();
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
  const host = normalizeHost(parsed.hostname);
  if (!host) {
    return null;
  }
  const port = parsed.port
    ? Number.parseInt(parsed.port, 10)
    : parsed.protocol === 'https:'
      ? 443
      : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return null;
  }
  return { host, port };
}

function hostnameMatchesRunner(urlHost: string, runnerHostname: string): boolean {
  const normalizedRunner = normalizeHost(runnerHostname);
  if (!normalizedRunner) {
    return false;
  }
  if (urlHost === normalizedRunner) {
    return true;
  }
  if (urlHost === `${normalizedRunner}.local` || normalizedRunner === `${urlHost}.local`) {
    return true;
  }
  const urlShort = urlHost.split('.')[0];
  const runnerShort = normalizedRunner.split('.')[0];
  return Boolean(
    urlShort &&
      runnerShort &&
      urlShort === runnerShort &&
      (urlHost.includes('.') || normalizedRunner.includes('.')),
  );
}

/**
 * Matches a custom LLM provider `baseUrl` (e.g. `http://192.168.20.159:8080/v1`)
 * against connected runners that have Strata Terminal installed.
 */
export function matchProviderToStrataRunner(
  baseUrl: string | null | undefined,
  runners: readonly RunnerInfo[],
): RunnerInfo | null {
  const target = parseHttpUrlHostAndPort(baseUrl);
  if (!target) {
    return null;
  }

  for (const runner of runners) {
    const strata = runner.strata;
    if (!strata || !strata.installed || strata.port !== target.port) {
      continue;
    }

    if (strata.lanAddresses.some((addr) => normalizeHost(addr) === target.host)) {
      return runner;
    }

    if (hostnameMatchesRunner(target.host, runner.hostname)) {
      return runner;
    }

    for (const endpoint of strata.endpoints) {
      const parsedEndpoint = parseHttpUrlHostAndPort(endpoint);
      if (parsedEndpoint && parsedEndpoint.host === target.host && parsedEndpoint.port === target.port) {
        return runner;
      }
    }
  }

  return null;
}
