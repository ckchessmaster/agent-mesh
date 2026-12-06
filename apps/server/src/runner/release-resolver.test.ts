import { describe, expect, it, vi } from 'vitest';
import {
  isAllowedReleaseAssetUrl,
  parseSha256Text,
  RunnerReleaseError,
  RunnerReleaseResolver,
} from './release-resolver.js';

describe('RunnerReleaseResolver', () => {
  const validSha = 'a1b2c3d4'.repeat(8);

  it('validates allowed GitHub release asset hosts and parses .sha256 text', () => {
    expect(
      isAllowedReleaseAssetUrl(
        'https://github.com/ckchessmaster/agent-mesh/releases/download/v3.6.4/agentmesh-runner-win32-x64.exe',
      ),
    ).toBe(true);
    expect(
      isAllowedReleaseAssetUrl(
        'https://objects.githubusercontent.com/github-production-release-asset-2e65be/12345',
      ),
    ).toBe(true);
    expect(
      isAllowedReleaseAssetUrl(
        'https://release-assets.githubusercontent.com/github-production-release-asset/foo',
      ),
    ).toBe(true);
    expect(
      isAllowedReleaseAssetUrl(
        'https://github-releases.githubusercontent.com/12345/agentmesh-runner-win32-x64.exe',
      ),
    ).toBe(true);
    expect(isAllowedReleaseAssetUrl('http://github.com/foo/bar.exe')).toBe(false);
    expect(isAllowedReleaseAssetUrl('https://evil.example.com/runner.exe')).toBe(false);
    expect(isAllowedReleaseAssetUrl('not-a-url')).toBe(false);

    expect(parseSha256Text(`${validSha}  agentmesh-runner-win32-x64.exe\n`)).toBe(validSha);
    expect(parseSha256Text(validSha.toUpperCase())).toBe(validSha);
    expect(parseSha256Text('invalid-hash')).toBeNull();
  });

  it('parses latest release assets, caches results, and lazily fetches .sha256', async () => {
    let clock = 1_000;
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/releases/latest')) {
        return new Response(
          JSON.stringify({
            tag_name: 'v3.6.4',
            published_at: '2026-04-10T12:00:00Z',
            html_url: 'https://github.com/ckchessmaster/agent-mesh/releases/tag/v3.6.4',
            assets: [
              {
                name: 'agentmesh-runner-win32-x64.exe',
                browser_download_url:
                  'https://github.com/ckchessmaster/agent-mesh/releases/download/v3.6.4/agentmesh-runner-win32-x64.exe',
              },
              {
                name: 'agentmesh-runner-win32-x64.exe.sha256',
                browser_download_url:
                  'https://github.com/ckchessmaster/agent-mesh/releases/download/v3.6.4/agentmesh-runner-win32-x64.exe.sha256',
              },
              {
                name: 'agentmesh-runner-evil.exe',
                browser_download_url: 'https://evil.example.com/agentmesh-runner-evil.exe',
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('.sha256')) {
        return new Response(`${validSha}  agentmesh-runner-win32-x64.exe`, { status: 200 });
      }
      return new Response('Not found', { status: 404 });
    });

    const resolver = new RunnerReleaseResolver({
      repo: 'ckchessmaster/agent-mesh',
      cacheTtlMs: 60_000,
      fetchImpl: fetchMock,
      now: () => clock,
      getFallbackToken: async () => 'ghp_fallback_pat',
    });

    const first = await resolver.getLatestRelease();
    expect(first?.tag).toBe('v3.6.4');
    expect(first?.version).toBe('3.6.4');
    expect(first?.assets).toHaveLength(1);
    expect(first?.assets[0]).toMatchObject({
      target: 'win32-x64',
      filename: 'agentmesh-runner-win32-x64.exe',
    });

    // Cached call does not re-fetch
    clock += 10_000;
    await resolver.getLatestRelease();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Resolve target fetches .sha256 once and caches it
    const resolved = await resolver.resolveAssetForTarget({ target: 'win32-x64' });
    expect(resolved.asset.sha256).toBe(validSha);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Refresh bypasses release cache (re-fetches release metadata, reuses cached sha256)
    await resolver.resolveAssetForTarget({ target: 'win32-x64', refresh: true });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('rejects releases missing .sha256 or matching target asset', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      new Response(
        JSON.stringify({
          tag_name: 'v3.6.4',
          assets: [
            {
              name: 'agentmesh-runner-win32-x64.exe',
              browser_download_url:
                'https://github.com/ckchessmaster/agent-mesh/releases/download/v3.6.4/agentmesh-runner-win32-x64.exe',
            },
          ],
        }),
        { status: 200 },
      ),
    );

    const resolver = new RunnerReleaseResolver({ fetchImpl: fetchMock });

    await expect(resolver.resolveAssetForTarget({ target: 'win32-x64' })).rejects.toMatchObject({
      name: 'RunnerReleaseError',
      code: 'release_checksum_missing',
    } satisfies Partial<RunnerReleaseError>);

    await expect(resolver.resolveAssetForTarget({ target: 'linux-x64' })).rejects.toMatchObject({
      name: 'RunnerReleaseError',
      code: 'release_asset_not_found',
      httpStatus: 404,
    } satisfies Partial<RunnerReleaseError>);
  });
});
