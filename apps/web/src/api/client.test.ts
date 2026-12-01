import { describe, expect, it, vi } from 'vitest';
import { ApiClient, ApiError } from './client';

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

  it('sends multipart upload for attachments and JSON payloads for ship & batch dispatch', async () => {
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

    const run = await client.startShip('sess-1', { mode: 'auto_merge' });
    expect(run.status).toBe('pr_open');

    const batch = await client.createBatchSessions('repo-1', {
      mode: 'milestone_markdown',
      milestoneMarkdown: '## Task 1',
      autoStart: true,
    });
    expect(batch.sessions).toEqual([]);
  });
});
