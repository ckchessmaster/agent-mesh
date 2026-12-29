import { describe, expect, it, vi } from 'vitest';
import { ApiClient, ApiError } from './client';
import { providerToFallbackStatus } from '../App';

function mockJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('ApiClient', () => {
  it('attaches Bearer token on protected requests and omits it on /api/auth/config', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.endsWith('/api/auth/config')) {
        return mockJsonResponse({
          authEnabled: true,
          oidcEnabled: true,
          issuer: 'https://auth.example.com/application/o/agentmesh/',
          clientId: 'client-123',
          staticKeyEnabled: true,
          devBypass: false,
        });
      }
      return mockJsonResponse({ workHoursOverride: 'force_on', policy: { id: 'default' } });
    });

    const client = new ApiClient({
      baseUrl: 'http://localhost:3000',
      getToken: () => 'secret-token',
      fetchImpl: fetchMock,
    });

    const authConfig = await client.getAuthConfig();
    expect(authConfig.oidcAuthority).toBe('https://auth.example.com/application/o/agentmesh/');
    expect(authConfig.oidcClientId).toBe('client-123');
    expect(authConfig.staticApiKeyEnabled).toBe(true);

    const firstCallHeaders = new Headers(fetchMock.mock.calls[0]?.[1]?.headers);
    expect(firstCallHeaders.get('Authorization')).toBeNull();

    await client.setWorkHoursOverride('force_on');
    const secondCallHeaders = new Headers(fetchMock.mock.calls[1]?.[1]?.headers);
    expect(secondCallHeaders.get('Authorization')).toBe('Bearer secret-token');
  });

  it('throws typed ApiError with server message on non-2xx responses', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      mockJsonResponse({ error: 'runner_unavailable', message: 'No active runner connected' }, 503),
    );
    const client = new ApiClient({ fetchImpl: fetchMock });

    await expect(client.getDiff('sess-1')).rejects.toMatchObject({
      name: 'ApiError',
      status: 503,
      code: 'runner_unavailable',
      message: 'No active runner connected',
    });

    await expect(client.getDiff('sess-1')).rejects.toBeInstanceOf(ApiError);
  });

  it('attaches retryAfterSec from a numeric Retry-After header on 429 responses', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      new Response(
        JSON.stringify({
          error: 'too_many_requests',
          message: 'Too many failed authentication attempts. Please try again later.',
        }),
        {
          status: 429,
          headers: { 'content-type': 'application/json', 'retry-after': '30' },
        },
      ),
    );
    const client = new ApiClient({ fetchImpl: fetchMock });

    const err = await client.getMe({ skipAuthRecovery: true }).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 429, retryAfterSec: 30 });
  });

  it('clamps sub-second Retry-After values to 1 and ignores non-numeric headers', async () => {
    const subSecond = new Response('{}', {
      status: 429,
      headers: { 'content-type': 'application/json', 'retry-after': '0.4' },
    });
    const httpClient = new ApiClient({
      fetchImpl: vi.fn<typeof fetch>(async () => subSecond.clone()),
    });
    const err = await httpClient.getMe({ skipAuthRecovery: true }).catch((e) => e);
    expect(err).toMatchObject({ status: 429, retryAfterSec: 1 });

    const httpDate = new Response('{}', {
      status: 429,
      headers: {
        'content-type': 'application/json',
        'retry-after': 'Wed, 21 Oct 2026 07:28:00 GMT',
      },
    });
    const dateClient = new ApiClient({
      fetchImpl: vi.fn<typeof fetch>(async () => httpDate.clone()),
    });
    const dateErr = await dateClient.getMe({ skipAuthRecovery: true }).catch((e) => e);
    expect(dateErr).toBeInstanceOf(ApiError);
    expect(dateErr.retryAfterSec).toBeUndefined();
  });

  it('sends multipart upload for attachments and a JSON payload for ship', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.includes('/api/attachments')) {
        return mockJsonResponse(
          {
            attachment: {
              id: 'att-1',
              sessionId: 'sess-1',
              filename: 'shot.png',
              mimeType: 'image/png',
              sizeBytes: 3,
              storageKey: 'sess-1/shot.png',
              createdAt: '2026-12-01T00:00:00.000Z',
            },
          },
          201,
        );
      }
      if (url.includes('/ship')) {
        return mockJsonResponse({
          shipRun: {
            id: 'ship-1',
            sessionId: 'sess-1',
            branchName: 'agentmesh/abc',
            ciStatus: 'pending',
            ciFixAttempts: 0,
            status: 'pr_open',
            updatedAt: '2026-12-01T00:00:00.000Z',
          },
        });
      }
      return mockJsonResponse({ sessions: [] });
    });

    const client = new ApiClient({ fetchImpl: fetchMock });
    const file = new File(['png'], 'shot.png', { type: 'image/png' });
    const att = await client.uploadAttachment('sess-1', file);
    expect(att.storageKey).toBe('sess-1/shot.png');
    expect(fetchMock.mock.calls[0]?.[1]?.body).toBeInstanceOf(FormData);

    const preSessionAtt = await client.uploadAttachment(null, file);
    expect(preSessionAtt.storageKey).toBe('sess-1/shot.png');
    expect(String(fetchMock.mock.calls[1]?.[0])).toContain('sessionId=general');

    const run = await client.startShip('sess-1', { mode: 'auto_merge' });
    expect(run.status).toBe('pr_open');
  });

  it('fetches CLI auth status and discovers provider models', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.includes('/api/providers/cli-auth-status')) {
        return mockJsonResponse({
          runnerOnline: true,
          statuses: [
            {
              harness: 'copilot',
              available: true,
              authenticated: true,
              authMethod: 'oauth',
              detail: 'Signed in as ckingdon',
            },
          ],
          error: null,
        });
      }
      if (url.includes('/api/providers/discover-models')) {
        return mockJsonResponse({
          runnerOnline: true,
          harness: 'copilot',
          models: [
            {
              id: 'claude-sonnet-4.5',
              displayName: 'Claude Sonnet 4.5',
              description: 'Balanced coding model',
              source: 'cli',
            },
          ],
          requiresAuth: false,
          detail: null,
          error: null,
        });
      }
      return mockJsonResponse({});
    });

    const client = new ApiClient({
      baseUrl: 'http://localhost:3000',
      getToken: () => 'tok-abc',
      fetchImpl: fetchMock,
    });

    const authStatus = await client.getCliAuthStatus('work');
    expect(authStatus.runnerOnline).toBe(true);
    expect(authStatus.statuses[0]?.harness).toBe('copilot');
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
      'http://localhost:3000/api/providers/cli-auth-status?cliProfile=work',
    );

    const discovered = await client.discoverProviderModels({
      harnessType: 'copilot',
      cliProfile: 'work',
      accountId: 'copilot',
    });
    expect(discovered.models).toHaveLength(1);
    expect(discovered.models[0]?.id).toBe('claude-sonnet-4.5');
    expect(fetchMock.mock.calls[1]?.[1]?.method).toBe('POST');
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toEqual({
      harnessType: 'copilot',
      cliProfile: 'work',
      accountId: 'copilot',
    });
  });

  it('builds ws:// and wss:// CLI login URLs with optional query params and auth token', () => {
    const httpClient = new ApiClient({
      baseUrl: 'http://localhost:3000',
      getToken: () => 'bearer-123',
    });
    expect(
      httpClient.getCliLoginWsUrl({
        harness: 'copilot',
        cliProfile: 'work',
        cols: 120,
        rows: 32,
      }),
    ).toBe(
      'ws://localhost:3000/ws/cli-login?harness=copilot&cliProfile=work&cols=120&rows=32&token=bearer-123',
    );

    const httpsClient = new ApiClient({
      baseUrl: 'https://mesh.example.com',
      getToken: () => null,
    });
    expect(httpsClient.getCliLoginWsUrl({ harness: 'claude' })).toBe(
      'wss://mesh.example.com/ws/cli-login?harness=claude',
    );
    expect(
      httpsClient.getCliLoginWsUrl({
        target: 'companion',
        cols: 100,
        rows: 28,
      }),
    ).toBe('wss://mesh.example.com/ws/cli-login?target=companion&cols=100&rows=28');

    const originalWindow = globalThis.window;
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { location: { protocol: 'https:', host: 'mesh.homelab.local' } },
    });
    try {
      const relativeClient = new ApiClient({
        baseUrl: '',
        getToken: () => 'tok-rel',
      });
      expect(relativeClient.getCliLoginWsUrl({ harness: 'agy' })).toBe(
        'wss://mesh.homelab.local/ws/cli-login?harness=agy&token=tok-rel',
      );
    } finally {
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: originalWindow,
      });
    }
  });

  it('formats Zod validation issue details in ApiError and builds fallback provider status items', async () => {
    const client = new ApiClient({
      baseUrl: 'http://localhost:3000',
      fetchImpl: vi.fn(async () =>
        new Response(
          JSON.stringify({
            error: 'validation_error',
            message: 'Request validation failed',
            issues: [
              {
                path: ['scheduleJson', 0, 'timezone'],
                message: 'Must be a valid IANA timezone (e.g. America/New_York, UTC)',
              },
            ],
          }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        ),
      ),
    });

    await expect(
      client.createProvider({
        name: 'Test',
        harnessType: 'codex',
        modelId: 'gpt-5',
      }),
    ).rejects.toThrow('scheduleJson.0.timezone: Must be a valid IANA timezone');

    const fallback = providerToFallbackStatus({
      id: 'openrouter-1',
      name: 'OpenRouter',
      harnessType: 'claude',
      baseUrl: 'https://openrouter.ai/api/v1',
      modelId: 'anthropic/claude-sonnet-4.5',
      hasCredentials: true,
      scheduleJson: [],
      quotaConfigJson: { dailyTurnSoftCap: 50 },
      healthState: 'healthy',
      cooldownUntil: null,
      lastError: null,
      enabled: true,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    });
    expect(fallback.provider.id).toBe('openrouter-1');
    expect(fallback.effectiveHealthState).toBe('healthy');
    expect(fallback.eligible).toBe(true);
    expect(fallback.quota.dailyTurnSoftCap).toBe(50);
  });

  it('manages global GitHub PATs via /api/github-pats endpoints', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.endsWith('/api/github-pats') && method === 'GET') {
        return mockJsonResponse({
          githubPats: [
            {
              id: 'pat-1',
              name: 'Personal',
              isDefault: true,
              createdAt: '2026-12-01T00:00:00.000Z',
              updatedAt: '2026-12-01T00:00:00.000Z',
            },
          ],
        });
      }
      if (url.endsWith('/api/github-pats') && method === 'POST') {
        return mockJsonResponse(
          {
            githubPat: {
              id: 'pat-2',
              name: 'Work',
              isDefault: false,
              createdAt: '2026-12-01T00:00:00.000Z',
              updatedAt: '2026-12-01T00:00:00.000Z',
            },
          },
          201,
        );
      }
      if (url.endsWith('/api/github-pats/pat-2') && method === 'PATCH') {
        return mockJsonResponse({
          githubPat: {
            id: 'pat-2',
            name: 'Work',
            isDefault: true,
            createdAt: '2026-12-01T00:00:00.000Z',
            updatedAt: '2026-12-01T00:00:00.000Z',
          },
        });
      }
      return new Response(null, { status: 204 });
    });

    const client = new ApiClient({
      baseUrl: 'http://localhost:3000',
      getToken: () => 'tok-pat',
      fetchImpl: fetchMock,
    });

    const list = await client.listGitHubPats();
    expect(list).toHaveLength(1);
    expect(list[0]?.name).toBe('Personal');

    const created = await client.createGitHubPat({ name: 'Work', token: 'ghp_work' });
    expect(created.id).toBe('pat-2');

    const updated = await client.updateGitHubPat('pat-2', { isDefault: true });
    expect(updated.isDefault).toBe(true);

    await client.deleteGitHubPat('pat-2');
    expect(fetchMock.mock.calls[3]?.[1]?.method).toBe('DELETE');
  });

  it('coalesces concurrent 401 responses into one onUnauthorized call and retries with refreshed token', async () => {
    let activeToken = 'expired-token';
    const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
      const authHeader = new Headers(init?.headers).get('Authorization');
      if (authHeader === 'Bearer fresh-token') {
        return mockJsonResponse({ repos: [] });
      }
      return mockJsonResponse(
        { error: 'unauthorized', message: 'Valid authentication credentials are required.' },
        401,
      );
    });

    const onUnauthorized = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      activeToken = 'fresh-token';
      return true;
    });

    const client = new ApiClient({
      baseUrl: 'http://localhost:3000',
      getToken: () => activeToken,
      onUnauthorized,
      fetchImpl: fetchMock,
    });

    const [r1, r2] = await Promise.all([client.listRepos(), client.listRepos()]);
    expect(r1).toEqual([]);
    expect(r2).toEqual([]);
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('does not loop or invoke onUnauthorized when recovery fails or skipAuthRecovery is set', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      mockJsonResponse(
        { error: 'unauthorized', message: 'Valid authentication credentials are required.' },
        401,
      ),
    );
    const onUnauthorized = vi.fn(async () => false);

    const client = new ApiClient({
      baseUrl: 'http://localhost:3000',
      getToken: () => 'bad-token',
      onUnauthorized,
      fetchImpl: fetchMock,
    });

    await expect(client.getMe({ skipAuthRecovery: true })).rejects.toMatchObject({
      status: 401,
      message: 'Valid authentication credentials are required.',
    });
    expect(onUnauthorized).not.toHaveBeenCalled();

    await expect(client.listRepos()).rejects.toMatchObject({
      status: 401,
      message: 'Valid authentication credentials are required.',
    });
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Even if onUnauthorized returns true, a second 401 on the retry stops after one retry
    onUnauthorized.mockResolvedValueOnce(true);
    await expect(client.listRepos()).rejects.toMatchObject({ status: 401 });
    expect(onUnauthorized).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('calls Project CRUD, repo linking, artifact promote, and env endpoints', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/api/projects') && (!init?.method || init.method === 'GET')) {
        return mockJsonResponse({ projects: [] });
      }
      if (url.endsWith('/api/projects') && init?.method === 'POST') {
        return mockJsonResponse(
          {
            project: {
              id: 'proj-1',
              slug: 'home',
              name: 'Home',
              description: '',
              icon: 'folder',
              color: '#6366f1',
              instructions: '',
              links: [],
              defaultRoutingPreset: null,
              homelabNamespaces: [],
              pinned: false,
              archivedAt: null,
              repoIds: [],
              createdAt: '2026-12-01T00:00:00.000Z',
              updatedAt: '2026-12-01T00:00:00.000Z',
            },
          },
          201,
        );
      }
      if (url.endsWith('/api/projects/proj-1/repos')) {
        return mockJsonResponse({ repoIds: ['repo-1'] }, 201);
      }
      if (url.endsWith('/api/projects/proj-1/artifacts/promote')) {
        return mockJsonResponse({ artifact: { id: 'art-1', name: 'spec.md' } }, 201);
      }
      if (url.endsWith('/api/projects/proj-1/env')) {
        return mockJsonResponse({ envVar: { id: 'env-1', key: 'TOKEN', isSecret: true } });
      }
      return new Response(null, { status: 204 });
    });

    const client = new ApiClient({ fetchImpl: fetchMock });
    expect(await client.listProjects()).toEqual([]);
    const created = await client.createProject({ name: 'Home' });
    expect(created.id).toBe('proj-1');
    expect((await client.linkRepoToProject('proj-1', 'repo-1', true)).repoIds).toEqual(['repo-1']);
    await client.promoteSessionArtifactToProject('proj-1', {
      sessionId: 'sess-1',
      artifactName: 'spec.md',
    });
    await client.upsertProjectEnvVar('proj-1', { key: 'TOKEN', value: 'xyz', isSecret: true });
    await client.deleteProject('proj-1', { deleteSessions: true });
    expect(String(fetchMock.mock.calls.at(-1)?.[0])).toContain('/api/projects/proj-1?deleteSessions=true');
  });

  it('calls listRunners and setRunnerConcurrency endpoints', async () => {
    const sampleRunner = {
      runnerId: 'win-godot-1',
      hostname: 'DESKTOP-GODOT',
      platform: 'win32',
      version: '3.6.3',
      role: 'local',
      labels: ['godot', 'windows'],
      capabilities: [],
      activeTurnIds: [],
      connectedAt: '2026-12-01T00:00:00.000Z',
      lastHeartbeatAt: '2026-12-01T00:00:00.000Z',
    };

    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/api/runners') && (!init?.method || init.method === 'GET')) {
        return mockJsonResponse({ runners: [sampleRunner] });
      }
      if (url.endsWith('/api/runners/win-godot-1/concurrency') && init?.method === 'PUT') {
        expect(init.body).toBe(JSON.stringify({ maxConcurrentTurns: 12 }));
        return mockJsonResponse({ runner: { ...sampleRunner, maxConcurrentTurns: 12 } });
      }
      return mockJsonResponse({ error: 'unexpected' }, 404);
    });

    const client = new ApiClient({ fetchImpl: fetchMock });
    const runners = await client.listRunners();
    expect(runners).toHaveLength(1);

    const updatedConcurrency = await client.setRunnerConcurrency('win-godot-1', 12);
    expect(updatedConcurrency.maxConcurrentTurns).toBe(12);
  });

  it('calls listRunnerTokens, createRunnerToken, and deleteRunnerToken endpoints', async () => {
    const sampleToken = {
      id: 'rtok_1',
      name: 'win-godot-pc',
      tokenPrefix: 'amr_abcdefgh…',
      lastUsedAt: null,
      lastRunnerId: null,
      createdAt: '2026-12-01T00:00:00.000Z',
    };

    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/api/runner-tokens') && (!init?.method || init.method === 'GET')) {
        return mockJsonResponse({ runnerTokens: [sampleToken] });
      }
      if (url.endsWith('/api/runner-tokens') && init?.method === 'POST') {
        expect(init.body).toBe(JSON.stringify({ name: 'win-godot-pc' }));
        return mockJsonResponse({ runnerToken: sampleToken, token: 'amr_plain_secret' }, 201);
      }
      if (url.endsWith('/api/runner-tokens/rtok_1') && init?.method === 'PATCH') {
        expect(init.body).toBe(JSON.stringify({ labels: ['computer-use', 'windows'] }));
        return mockJsonResponse({
          runnerToken: { ...sampleToken, labels: ['computer-use', 'windows'] },
        });
      }
      if (url.endsWith('/api/runner-tokens/rtok_1') && init?.method === 'DELETE') {
        return new Response(null, { status: 204 });
      }
      return mockJsonResponse({ error: 'unexpected' }, 404);
    });

    const client = new ApiClient({ fetchImpl: fetchMock });
    expect(await client.listRunnerTokens()).toEqual([sampleToken]);
    const created = await client.createRunnerToken('win-godot-pc');
    expect(created.token).toBe('amr_plain_secret');
    const updated = await client.updateRunnerToken('rtok_1', {
      labels: ['computer-use', 'windows'],
    });
    expect(updated.labels).toEqual(['computer-use', 'windows']);
    await client.deleteRunnerToken('rtok_1');
    expect(fetchMock.mock.calls.at(-1)?.[1]?.method).toBe('DELETE');
  });
  it('supports memory CRUD with filter query construction', async () => {
    const sampleMemory = {
      id: 'mem-1',
      scope: 'project',
      projectId: 'proj-1',
      title: 'Deploy flow',
      content: 'helm upgrade',
      category: 'workflow',
      tags: ['deploy'],
      pinned: false,
      source: 'agent',
      sourceSessionId: 'sess-9',
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-02T00:00:00.000Z',
      lastAccessedAt: null,
    };

    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url.includes('/api/memories?') && init?.method === undefined) {
        const parsed = new URL(url);
        expect(parsed.searchParams.get('q')).toBe('helm');
        expect(parsed.searchParams.get('scope')).toBe('project');
        expect(parsed.searchParams.get('projectId')).toBe('proj-1');
        expect(parsed.searchParams.get('category')).toBe('workflow');
        expect(parsed.searchParams.get('tag')).toBe('deploy');
        expect(parsed.searchParams.get('source')).toBe('agent');
        expect(parsed.searchParams.get('pinned')).toBe('false');
        expect(parsed.searchParams.get('limit')).toBe('30');
        expect(parsed.searchParams.get('offset')).toBe('0');
        return mockJsonResponse({ memories: [sampleMemory], total: 1 });
      }
      if (url.endsWith('/api/memories') && init?.method === 'POST') {
        expect(init.body).toBe(
          JSON.stringify({
            scope: 'global',
            projectId: null,
            title: 'Prefers pnpm',
            content: 'repo uses pnpm',
            category: 'preference',
            tags: ['node'],
            pinned: false,
          }),
        );
        return mockJsonResponse({ memory: { ...sampleMemory, id: 'mem-2', scope: 'global', projectId: null } }, 201);
      }
      if (url.endsWith('/api/memories/mem-1') && init?.method === 'PATCH') {
        expect(init.body).toBe(JSON.stringify({ pinned: true }));
        return mockJsonResponse({ memory: { ...sampleMemory, pinned: true } });
      }
      if (url.endsWith('/api/memories/mem-1') && init?.method === 'DELETE') {
        return new Response(null, { status: 204 });
      }
      return mockJsonResponse({ error: 'unexpected' }, 404);
    });

    const client = new ApiClient({
      baseUrl: 'http://localhost:3000',
      fetchImpl: fetchMock,
    });

    const listed = await client.listMemories({
      q: 'helm',
      scope: 'project',
      projectId: 'proj-1',
      category: 'workflow',
      tag: 'deploy',
      source: 'agent',
      pinned: false,
      limit: 30,
      offset: 0,
    });
    expect(listed.total).toBe(1);
    expect(listed.memories[0]?.id).toBe('mem-1');

    const created = await client.createMemory({
      scope: 'global',
      projectId: null,
      title: 'Prefers pnpm',
      content: 'repo uses pnpm',
      category: 'preference',
      tags: ['node'],
      pinned: false,
    });
    expect(created.id).toBe('mem-2');

    const updated = await client.updateMemory('mem-1', { pinned: true });
    expect(updated.pinned).toBe(true);

    await client.deleteMemory('mem-1');
    expect(fetchMock.mock.calls.at(-1)?.[1]?.method).toBe('DELETE');
  });

  it('calls runner Strata control and config endpoints', async () => {
    const strata = {
      installed: true,
      state: 'running' as const,
      preset: 'qwen4-lan',
      availablePresets: ['qwen4-lan'],
      expectedAccess: 'lan' as const,
      configuredAccess: 'lan' as const,
      port: 8080,
      lanAddresses: ['192.168.20.159'],
      endpoints: ['http://192.168.20.159:8080'],
      bindStatus: 'lan' as const,
      bindOk: true,
      listenAddresses: ['0.0.0.0:8080'],
      healthOk: true,
      modelsOk: true,
      modelId: 'qwen4-35b-a3b',
      contextTokens: 262144,
      expectedContextTokens: 262144,
      freeMemoryMb: 30000,
      firewallRuleOk: true,
      autoStartEnabled: true,
      idleStopMinutes: 30,
      warnings: [],
      lastError: null,
      checkedAt: '2026-12-10T00:00:00.000Z',
    };
    const runner = {
      runnerId: 'chris-desktop',
      hostname: 'CHRIS-DESKTOP',
      platform: 'win32',
      version: '3.14.0',
      role: 'local' as const,
      labels: [],
      priority: 10,
      dedicated: false,
      capabilities: [],
      activeTurnIds: [],
      connectedAt: '2026-12-10T00:00:00.000Z',
      lastHeartbeatAt: '2026-12-10T00:00:00.000Z',
      strata,
    };

    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/api/runners/chris-desktop/strata/control') && init?.method === 'POST') {
        expect(init.body).toBe(JSON.stringify({ action: 'start', preset: 'qwen4-lan' }));
        return mockJsonResponse({ ok: true, runner, strata });
      }
      if (url.endsWith('/api/runners/chris-desktop/strata/config') && init?.method === 'PUT') {
        expect(init.body).toBe(JSON.stringify({ autoStartEnabled: true, idleStopMinutes: 30 }));
        return mockJsonResponse({ runner, strata });
      }
      return mockJsonResponse({ error: 'unexpected' }, 404);
    });

    const client = new ApiClient({ baseUrl: 'http://localhost:3000', fetchImpl: fetchMock });

    const ctrlRes = await client.controlRunnerStrata('chris-desktop', {
      action: 'start',
      preset: 'qwen4-lan',
    });
    expect(ctrlRes.ok).toBe(true);
    expect(ctrlRes.strata.state).toBe('running');

    const cfgRes = await client.updateRunnerStrataConfig('chris-desktop', {
      autoStartEnabled: true,
      idleStopMinutes: 30,
    });
    expect(cfgRes.strata.autoStartEnabled).toBe(true);
    expect(cfgRes.strata.idleStopMinutes).toBe(30);
  });
  it('builds listMcpServers queries for default, project, and all-projects modes', async () => {
    const seen: string[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      seen.push(String(input));
      return mockJsonResponse({ servers: [] });
    });
    const client = new ApiClient({ baseUrl: 'http://localhost:3000', fetchImpl: fetchMock });

    await client.listMcpServers();
    await client.listMcpServers('proj-1');
    await client.listMcpServers(undefined, { all: true });
    await client.listMcpServers('proj-2', { all: true });

    expect(seen[0]).toBe('http://localhost:3000/api/mcp-servers');
    expect(seen[1]).toBe('http://localhost:3000/api/mcp-servers?projectId=proj-1');
    // `all` wins over projectId so delegation pickers see every project.
    expect(seen[2]).toBe('http://localhost:3000/api/mcp-servers?all=true');
    expect(seen[3]).toBe('http://localhost:3000/api/mcp-servers?all=true');
  });
});
