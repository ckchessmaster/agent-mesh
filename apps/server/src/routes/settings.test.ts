import { randomBytes } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { ZodError } from 'zod';
import { afterEach, describe, expect, it } from 'vitest';
import { SYSTEM_SETTING_DEFAULTS } from '@agentmesh/shared';
import { loadConfig, type AppConfig } from '../config.js';
import {
  buildLockedSettingsSummary,
  InMemorySystemSettingsStore,
  SystemSettingsService,
} from '../settings/system-settings-store.js';
import { registerSettingsRoutes } from './settings.js';

const apps: FastifyInstance[] = [];

afterEach(async () => {
  while (apps.length > 0) {
    const app = apps.pop();
    if (app) await app.close();
  }
});

function makeConfig(overrides: Partial<NodeJS.ProcessEnv> = {}): AppConfig {
  return loadConfig(
    {
      NODE_ENV: 'test',
      MASTER_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
      STATIC_API_KEY: 'test-api-key',
      ...overrides,
    },
    { warn: () => {} },
  );
}

async function makeApp(config: AppConfig = makeConfig()): Promise<FastifyInstance> {
  const app = Fastify();
  // Mirror buildApp's error mapping (ZodError -> 400, statusCode passthrough).
  app.setErrorHandler((err, _request, reply) => {
    if (err instanceof ZodError) {
      return reply.code(400).send({
        error: 'validation_error',
        message: 'Request validation failed',
        issues: err.issues,
      });
    }
    const statusCode =
      typeof (err as { statusCode?: unknown }).statusCode === 'number'
        ? (err as { statusCode: number }).statusCode
        : 500;
    const errMessage = err instanceof Error ? err.message : 'Request failed';
    return reply.code(statusCode).send({
      error: statusCode >= 500 ? 'internal_server_error' : 'request_error',
      message: errMessage,
    });
  });
  const service = new SystemSettingsService({
    config,
    store: new InMemorySystemSettingsStore(),
    env: {},
    locked: buildLockedSettingsSummary(config),
  });
  await service.refresh();
  registerSettingsRoutes(app, { settingsService: service });
  apps.push(app);
  return app;
}

describe('GET /api/settings', () => {
  it('returns resolved values, sources, env defaults, and the locked summary', async () => {
    const app = await makeApp(
      makeConfig({
        MCP_READ_ONLY: 'true',
        MCP_MAX_BATCH_SIZE: '7',
      }),
    );

    const res = await app.inject({ method: 'GET', url: '/api/settings' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.values.mcpMaxBatchSize).toBe(7);
    expect(body.values.mcpRateLimitMax).toBe(SYSTEM_SETTING_DEFAULTS.mcpRateLimitMax);
    expect(body.sources.mcpMaxBatchSize).toBe('env');
    expect(body.sources.mcpRateLimitMax).toBe('default');
    expect(body.envDefaults.mcpMaxBatchSize).toBe(7);
    expect(body.overrides).toEqual({});
    expect(Array.isArray(body.locked)).toBe(true);
    const lockedByKey = Object.fromEntries(body.locked.map((e: { key: string; value: unknown }) => [e.key, e.value]));
    expect(lockedByKey.mcpReadOnly).toBe(true);
    expect(lockedByKey.allowSessionWrites).toBe(true);
  });
});

describe('PATCH /api/settings', () => {
  it('persists an override and flips the source to db', async () => {
    const app = await makeApp();
    const res = await app.inject({
      method: 'PATCH',
      url: '/api/settings',
      payload: { mcpDelegatedCallTimeoutMs: 45_000 },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.values.mcpDelegatedCallTimeoutMs).toBe(45_000);
    expect(body.sources.mcpDelegatedCallTimeoutMs).toBe('db');
    expect(body.overrides.mcpDelegatedCallTimeoutMs).toBe(45_000);
    expect(body.updatedBy).toBe('unknown');

    const again = await app.inject({ method: 'GET', url: '/api/settings' });
    expect(again.json().values.mcpDelegatedCallTimeoutMs).toBe(45_000);
  });

  it('clears an override with null', async () => {
    const app = await makeApp();
    await app.inject({
      method: 'PATCH',
      url: '/api/settings',
      payload: { mcpMaxBatchSize: 9 },
    });
    const res = await app.inject({
      method: 'PATCH',
      url: '/api/settings',
      payload: { mcpMaxBatchSize: null },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().values.mcpMaxBatchSize).toBe(20);
    expect(res.json().sources.mcpMaxBatchSize).toBe('default');
  });

  it('rejects Helm-locked keys with 400', async () => {
    const app = await makeApp();
    const res = await app.inject({
      method: 'PATCH',
      url: '/api/settings',
      payload: { readOnly: true },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('validation_error');
  });

  it('rejects invalid values with 400 (range, timezone, cross-field)', async () => {
    const app = await makeApp();

    const range = await app.inject({
      method: 'PATCH',
      url: '/api/settings',
      payload: { mcpMaxBatchSize: 0 },
    });
    expect(range.statusCode).toBe(400);

    const tz = await app.inject({
      method: 'PATCH',
      url: '/api/settings',
      payload: { defaultTimezone: 'Mars/Olympus_Mons' },
    });
    expect(tz.statusCode).toBe(400);
    expect(tz.json().message).toMatch(/timezone/i);

    const crossField = await app.inject({
      method: 'PATCH',
      url: '/api/settings',
      payload: { turnInactivityTimeoutMs: 7_300_000 },
    });
    expect(crossField.statusCode).toBe(400);
    expect(crossField.json().message).toMatch(/turnInactivityTimeoutMs/);
  });
});

describe('POST /api/settings/reset', () => {
  it('resets a section', async () => {
    const app = await makeApp();
    await app.inject({
      method: 'PATCH',
      url: '/api/settings',
      payload: { mcpMaxBatchSize: 9, shipPollIntervalMs: 9_999 },
    });
    const res = await app.inject({
      method: 'POST',
      url: '/api/settings/reset',
      payload: { section: 'mcp_gateway' },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.values.mcpMaxBatchSize).toBe(20);
    expect(body.values.shipPollIntervalMs).toBe(9_999);
  });

  it('resets everything with an empty body', async () => {
    const app = await makeApp();
    await app.inject({
      method: 'PATCH',
      url: '/api/settings',
      payload: { mcpMaxBatchSize: 9 },
    });
    const res = await app.inject({
      method: 'POST',
      url: '/api/settings/reset',
      payload: {},
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().overrides).toEqual({});
    expect(res.json().values.mcpMaxBatchSize).toBe(20);
  });

  it('rejects unknown reset scopes with 400', async () => {
    const app = await makeApp();
    const res = await app.inject({
      method: 'POST',
      url: '/api/settings/reset',
      payload: { section: 'not_a_section' },
    });
    expect(res.statusCode).toBe(400);
  });
});