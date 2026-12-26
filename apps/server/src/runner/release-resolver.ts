import type { RunnerReleaseAsset, RunnerReleaseInfo } from '@agentmesh/shared';

export const DEFAULT_RUNNER_UPDATE_ALLOWED_HOSTS = [
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'github-releases.githubusercontent.com',
] as const;

export interface RunnerReleaseResolverOptions {
  repo?: string;
  token?: string;
  getFallbackToken?: () => Promise<string | null>;
  cacheTtlMs?: number;
  fetchImpl?: typeof fetch;
  allowedHosts?: readonly string[];
  now?: () => number;
}

export class RunnerReleaseError extends Error {
  readonly code: string;
  readonly httpStatus: number;

  constructor(message: string, httpStatus = 502, code = 'release_resolution_failed') {
    super(message);
    this.name = 'RunnerReleaseError';
    this.httpStatus = httpStatus;
    this.code = code;
  }
}

interface GitHubReleaseAssetRaw {
  name?: string;
  browser_download_url?: string;
}

interface GitHubReleaseRaw {
  tag_name?: string;
  published_at?: string;
  html_url?: string;
  draft?: boolean;
  assets?: GitHubReleaseAssetRaw[];
}

export function isAllowedReleaseAssetUrl(
  rawUrl: string,
  allowedHosts: readonly string[] = DEFAULT_RUNNER_UPDATE_ALLOWED_HOSTS,
): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const hostname = parsed.hostname.toLowerCase();
    return allowedHosts.some((host) => host.toLowerCase() === hostname);
  } catch {
    return false;
  }
}

export function parseSha256Text(raw: string): string | null {
  const trimmed = raw.trim();
  const match = /^([a-f0-9]{64})(?:\s|$)/i.exec(trimmed);
  return match?.[1]?.toLowerCase() ?? null;
}

function normalizeTagVersion(tag: string): string {
  return tag.trim().replace(/^v/i, '');
}

function parseAssetTarget(filename: string): string | null {
  const match = /^agentmesh-runner-([a-z0-9-]+?)(?:\.exe)?$/i.exec(filename);
  return match?.[1]?.toLowerCase() ?? null;
}

export class RunnerReleaseResolver {
  private repo: string;
  private readonly token?: string;
  private readonly getFallbackToken?: () => Promise<string | null>;
  private readonly cacheTtlMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly allowedHosts: readonly string[];
  private readonly now: () => number;

  private cachedLatest: { release: RunnerReleaseInfo | null; fetchedAt: number } | null = null;
  private readonly sha256Cache = new Map<string, string>();

  constructor(options: RunnerReleaseResolverOptions = {}) {
    this.repo = (options.repo ?? 'ckchessmaster/agent-mesh').trim();
    this.token = options.token?.trim() || undefined;
    this.getFallbackToken = options.getFallbackToken;
    this.cacheTtlMs = options.cacheTtlMs ?? 300_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.allowedHosts = options.allowedHosts ?? DEFAULT_RUNNER_UPDATE_ALLOWED_HOSTS;
    this.now = options.now ?? (() => Date.now());
  }

  /** Current runner-update GitHub repo (diagnostics + tests). */
  getRepo(): string {
    return this.repo;
  }

  /**
   * Applies a live `runnerUpdateGithubRepo` override (system settings store).
   * Invalidates the cached latest release so the next check hits the new repo.
   */
  updateRepo(repo: string): void {
    const trimmed = repo.trim();
    if (trimmed.length === 0 || trimmed === this.repo) return;
    this.repo = trimmed;
    this.cachedLatest = null;
  }

  private async resolveAuthToken(): Promise<string | null> {
    if (this.token) return this.token;
    if (this.getFallbackToken) {
      try {
        const fallback = await this.getFallbackToken();
        if (fallback?.trim()) return fallback.trim();
      } catch {
        // Ignore PAT lookup failures and proceed unauthenticated for public repos
      }
    }
    return null;
  }

  private async buildHeaders(accept: string): Promise<Record<string, string>> {
    const headers: Record<string, string> = {
      Accept: accept,
      'User-Agent': 'agentmesh-server',
    };
    const token = await this.resolveAuthToken();
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }
    return headers;
  }

  private mapRelease(raw: GitHubReleaseRaw): RunnerReleaseInfo | null {
    const tag = raw.tag_name?.trim();
    if (!tag || raw.draft) return null;

    const rawAssets = Array.isArray(raw.assets) ? raw.assets : [];
    const shaByFilename = new Map<string, string>();

    for (const asset of rawAssets) {
      const name = asset.name?.trim();
      const url = asset.browser_download_url?.trim();
      if (!name || !url) continue;
      if (!isAllowedReleaseAssetUrl(url, this.allowedHosts)) continue;
      if (name.endsWith('.sha256')) {
        const baseName = name.slice(0, -'.sha256'.length);
        shaByFilename.set(baseName, url);
      }
    }

    const assets: RunnerReleaseAsset[] = [];
    for (const asset of rawAssets) {
      const name = asset.name?.trim();
      const url = asset.browser_download_url?.trim();
      if (!name || !url || name.endsWith('.sha256')) continue;
      if (!isAllowedReleaseAssetUrl(url, this.allowedHosts)) continue;
      const target = parseAssetTarget(name);
      if (!target) continue;

      const sha256Url = shaByFilename.get(name);
      const cachedSha = sha256Url ? this.sha256Cache.get(sha256Url) : undefined;
      assets.push({
        target,
        filename: name,
        downloadUrl: url,
        ...(sha256Url ? { sha256Url } : {}),
        ...(cachedSha ? { sha256: cachedSha } : {}),
      });
    }

    return {
      tag,
      version: normalizeTagVersion(tag),
      ...(raw.published_at ? { publishedAt: raw.published_at } : {}),
      ...(raw.html_url ? { htmlUrl: raw.html_url } : {}),
      assets,
    };
  }

  async getLatestRelease(
    opts: { refresh?: boolean; targetVersion?: string } = {},
  ): Promise<RunnerReleaseInfo | null> {
    const targetVersion = opts.targetVersion?.trim();
    if (!targetVersion && !opts.refresh && this.cachedLatest) {
      if (this.now() - this.cachedLatest.fetchedAt < this.cacheTtlMs) {
        return this.cachedLatest.release;
      }
    }

    const endpoint = targetVersion
      ? `https://api.github.com/repos/${this.repo}/releases/tags/${
          targetVersion.startsWith('v') ? targetVersion : `v${targetVersion}`
        }`
      : `https://api.github.com/repos/${this.repo}/releases/latest`;

    const response = await this.fetchImpl(endpoint, {
      headers: await this.buildHeaders('application/vnd.github+json'),
    });

    if (response.status === 404) {
      if (!targetVersion) {
        this.cachedLatest = { release: null, fetchedAt: this.now() };
      }
      return null;
    }

    if (!response.ok) {
      throw new RunnerReleaseError(
        `GitHub Releases API returned HTTP ${response.status} for ${this.repo}`,
        502,
      );
    }

    const raw = (await response.json()) as GitHubReleaseRaw;
    const mapped = this.mapRelease(raw);
    if (!targetVersion) {
      this.cachedLatest = { release: mapped, fetchedAt: this.now() };
    }
    return mapped;
  }

  async resolveAssetForTarget(opts: {
    target: string;
    targetVersion?: string;
    refresh?: boolean;
  }): Promise<{ release: RunnerReleaseInfo; asset: RunnerReleaseAsset & { sha256: string } }> {
    const release = await this.getLatestRelease({
      refresh: opts.refresh,
      targetVersion: opts.targetVersion,
    });
    if (!release) {
      throw new RunnerReleaseError(
        opts.targetVersion
          ? `Runner release v${normalizeTagVersion(opts.targetVersion)} was not found`
          : `No published runner releases found for ${this.repo}`,
        404,
        'release_not_found',
      );
    }

    const normalizedTarget = opts.target.trim().toLowerCase();
    const asset = release.assets.find((item) => item.target === normalizedTarget);
    if (!asset) {
      throw new RunnerReleaseError(
        `Release ${release.tag} does not include an executable for target "${normalizedTarget}"`,
        404,
        'release_asset_not_found',
      );
    }

    if (!asset.sha256Url) {
      throw new RunnerReleaseError(
        `Release ${release.tag} asset "${asset.filename}" is missing its mandatory .sha256 checksum file`,
        502,
        'release_checksum_missing',
      );
    }

    if (!isAllowedReleaseAssetUrl(asset.downloadUrl, this.allowedHosts)) {
      throw new RunnerReleaseError(
        `Release asset download URL failed host allowlist: ${asset.downloadUrl}`,
        502,
        'release_host_disallowed',
      );
    }
    if (!isAllowedReleaseAssetUrl(asset.sha256Url, this.allowedHosts)) {
      throw new RunnerReleaseError(
        `Release checksum URL failed host allowlist: ${asset.sha256Url}`,
        502,
        'release_host_disallowed',
      );
    }

    let sha256 = asset.sha256 ?? this.sha256Cache.get(asset.sha256Url);
    if (!sha256) {
      const shaRes = await this.fetchImpl(asset.sha256Url, {
        headers: { 'User-Agent': 'agentmesh-server' },
      });
      if (!shaRes.ok) {
        throw new RunnerReleaseError(
          `Failed to download SHA-256 checksum for ${asset.filename} (HTTP ${shaRes.status})`,
          502,
          'release_checksum_fetch_failed',
        );
      }
      const shaText = await shaRes.text();
      const parsedSha = parseSha256Text(shaText);
      if (!parsedSha) {
        throw new RunnerReleaseError(
          `Invalid SHA-256 checksum format in ${asset.filename}.sha256`,
          502,
          'release_checksum_invalid',
        );
      }
      sha256 = parsedSha;
      this.sha256Cache.set(asset.sha256Url, sha256);
      asset.sha256 = sha256;
    }

    return {
      release,
      asset: {
        ...asset,
        sha256,
      },
    };
  }
}
