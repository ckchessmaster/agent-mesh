import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { RunnerToServerMessageSchema } from '@agentmesh/shared';
import {
  CompanionMonitor,
  probeCompanionEndpoint,
  type ProviderHealthReportMessage,
} from './companion-monitor.js';

describe('CompanionMonitor & probeCompanionEndpoint', () => {
  const servers: http.Server[] = [];

  async function startMockServer(
    handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
  ): Promise<{ url: string; close: () => Promise<void> }> {
    const server = http.createServer(handler);
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = server.address() as AddressInfo;
    return {
      url: `http://127.0.0.1:${port}`,
      close: () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    };
  }

  afterEach(async () => {
    while (servers.length > 0) {
      const s = servers.pop()!;
      await new Promise<void>((resolve) => {
        try {
          s.close(() => resolve());
        } catch {
          resolve();
        }
      });
    }
  });

  it('reports healthy (200) -> degraded (503) -> degraded/unreachable over WS provider_health_report', async () => {
    let statusCode = 200;
    const mock = await startMockServer((req, res) => {
      if (req.url === '/v1/models') {
        res.writeHead(statusCode, { 'Content-Type': 'application/json' });
        res.end(
          statusCode === 200
            ? JSON.stringify({ data: [{ id: 'qwen3.8-flash-next' }] })
            : JSON.stringify({ error: 'GPU overloaded' }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const sent: ProviderHealthReportMessage[] = [];
    const monitor = new CompanionMonitor({
      runnerId: 'runner-health-1',
      aipCompanionUrl: mock.url,
      companionAccountId: 'acct-onprem-qwen',
      companionHarnesses: ['claude', 'codex'],
      probeTimeoutMs: 1_500,
      detectCapabilities: async () => [
        { harness: 'claude', available: true, version: '1.0.0', binaryPath: '/usr/bin/claude' },
        { harness: 'codex', available: true, version: '0.2.0', binaryPath: '/usr/bin/codex' },
        { harness: 'copilot', available: true, version: '1.1.0', binaryPath: '/usr/bin/copilot' },
        { harness: 'agy', available: false, version: null, binaryPath: null },
      ],
      sendReport: (msg) => {
        RunnerToServerMessageSchema.parse(msg);
        sent.push(msg);
        return true;
      },
      logger: { info() {}, warn() {}, error() {} },
    });

    // 1. Healthy 200
    const healthyReports = await monitor.probeOnce();
    expect(sent).toHaveLength(1);
    const claudeHealthy = healthyReports.find((r) => r.harness === 'claude');
    const codexHealthy = healthyReports.find((r) => r.harness === 'codex');
    const copilotHealthy = healthyReports.find((r) => r.harness === 'copilot');
    const agyDisabled = healthyReports.find((r) => r.harness === 'agy');

    expect(claudeHealthy).toMatchObject({
      accountId: 'acct-onprem-qwen',
      healthState: 'healthy',
      httpStatus: 200,
    });
    expect(codexHealthy).toMatchObject({
      accountId: 'acct-onprem-qwen',
      healthState: 'healthy',
      httpStatus: 200,
    });
    expect(copilotHealthy?.healthState).toBe('healthy');
    expect(agyDisabled?.healthState).toBe('disabled');

    // 2. Degraded 503
    statusCode = 503;
    const degradedReports = await monitor.probeOnce();
    expect(sent).toHaveLength(2);
    expect(degradedReports.find((r) => r.harness === 'claude')).toMatchObject({
      accountId: 'acct-onprem-qwen',
      healthState: 'degraded',
      httpStatus: 503,
      cooldownSeconds: 60,
    });

    // 3. Unreachable after closing server
    await mock.close();
    const unreachableReports = await monitor.probeOnce();
    expect(sent).toHaveLength(3);
    const claudeOffline = unreachableReports.find((r) => r.harness === 'claude');
    expect(claudeOffline?.healthState).toBe('degraded');
    expect(claudeOffline?.httpStatus).toBe(503);
    expect(claudeOffline?.detail).toContain('unreachable');
  });

  it('falls back from /v1/models 404 to /health and handles 429 cooldown', async () => {
    let healthStatus = 200;
    const mock = await startMockServer((req, res) => {
      if (req.url === '/v1/models') {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      if (req.url === '/health') {
        res.writeHead(healthStatus);
        res.end(healthStatus === 200 ? 'ok' : 'rate limited');
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const okProbe = await probeCompanionEndpoint(mock.url, { timeoutMs: 1_500 });
    expect(okProbe.healthState).toBe('healthy');
    expect(okProbe.httpStatus).toBe(200);
    expect(okProbe.probedUrl).toBe(`${mock.url}/health`);

    healthStatus = 429;
    const cooldownProbe = await probeCompanionEndpoint(mock.url, { timeoutMs: 1_500 });
    expect(cooldownProbe.healthState).toBe('cooldown');
    expect(cooldownProbe.httpStatus).toBe(429);
    expect(cooldownProbe.cooldownSeconds).toBe(60);
  });

  it('includes baseUrl on companion harness reports (claude/codex) and omits it on non-companion reports (copilot/agy)', async () => {
    const mock = await startMockServer((req, res) => {
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'qwen3-coder' }] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const sent: ProviderHealthReportMessage[] = [];
    const monitor = new CompanionMonitor({
      runnerId: 'runner-baseurl-1',
      aipCompanionUrl: mock.url,
      companionHarnesses: ['claude', 'codex'],
      probeTimeoutMs: 1_500,
      detectCapabilities: async () => [
        { harness: 'claude', available: true, version: '1.0.0', binaryPath: '/usr/bin/claude' },
        { harness: 'copilot', available: true, version: '1.1.0', binaryPath: '/usr/bin/copilot' },
        { harness: 'agy', available: true, version: '0.5.0', binaryPath: '/usr/bin/agy' },
        // Deliberately omit `codex` from capabilities to also verify fallback companion report path
      ],
      sendReport: (msg) => {
        RunnerToServerMessageSchema.parse(msg);
        sent.push(msg);
        return true;
      },
      logger: { info() {}, warn() {}, error() {} },
    });

    const reports = await monitor.probeOnce();
    expect(sent).toHaveLength(1);

    const claudeReport = reports.find((r) => r.harness === 'claude');
    const codexReport = reports.find((r) => r.harness === 'codex');
    const copilotReport = reports.find((r) => r.harness === 'copilot');
    const agyReport = reports.find((r) => r.harness === 'agy');

    expect(claudeReport?.baseUrl).toBe(mock.url);
    expect(codexReport?.baseUrl).toBe(mock.url);
    expect(copilotReport?.baseUrl).toBeUndefined();
    expect(agyReport?.baseUrl).toBeUndefined();
  });
});
