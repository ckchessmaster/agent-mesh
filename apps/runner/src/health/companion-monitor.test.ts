import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RunnerToServerMessageSchema } from '@agentmesh/shared';
import {
  buildModelsProbeUrl,
  buildProbeUrls,
  CompanionMonitor,
  probeCompanionEndpoint,
  probeCompanionHealthCommand,
  probeCustomEndpoint,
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

  it('buildModelsProbeUrl normalizes root and /v1 URLs and probeCustomEndpoint requires strict 2xx with Bearer auth', async () => {
    expect(buildProbeUrls('http://spence:8080/v1')).toEqual([
      'http://spence:8080/v1/models',
      'http://spence:8080/health',
    ]);
    expect(buildModelsProbeUrl('http://my-workstation:8080/v1/')).toBe(
      'http://my-workstation:8080/v1/models',
    );
    expect(buildModelsProbeUrl('http://my-workstation:8080')).toBe(
      'http://my-workstation:8080/v1/models',
    );

    let statusByPath: Record<string, number> = { '/v1/models': 200 };
    const seenAuthHeaders: Array<string | undefined> = [];
    const mock = await startMockServer((req, res) => {
      seenAuthHeaders.push(req.headers.authorization);
      if (req.headers.authorization === 'Bearer require-key-fail') {
        res.writeHead(401);
        res.end();
        return;
      }
      const code = statusByPath[req.url ?? '/'] ?? 404;
      res.writeHead(code);
      res.end();
    });

    // Strict 2xx succeeds and sends Authorization header when apiKey provided
    const ok200 = await probeCustomEndpoint(`${mock.url}/v1`, {
      timeoutMs: 1_000,
      apiKey: 'local-secret-123',
    });
    expect(ok200.reachable).toBe(true);
    expect(ok200.healthState).toBe('healthy');
    expect(ok200.httpStatus).toBe(200);
    expect(seenAuthHeaders[0]).toBe('Bearer local-secret-123');

    // Root URL without /v1 normalizes to /v1/models
    const rootOk = await probeCustomEndpoint(mock.url, { timeoutMs: 1_000 });
    expect(rootOk.reachable).toBe(true);
    expect(rootOk.probedUrl).toBe(`${mock.url}/v1/models`);

    // Any non-2xx (401, 403, 404, 405, 429, 503) is treated as unhealthy / cooldown
    for (const status of [401, 403, 404, 405, 429, 503]) {
      statusByPath = { '/v1/models': status, '/health': 200 };
      const res = await probeCustomEndpoint(`${mock.url}/v1`, { timeoutMs: 1_000 });
      expect(res.reachable).toBe(false);
      expect(res.healthState).toBe('cooldown');
      expect(res.httpStatus).toBe(status);
    }

    await mock.close();
    const offline = await probeCustomEndpoint(`${mock.url}/v1`, { timeoutMs: 1_000 });
    expect(offline.reachable).toBe(false);
    expect(offline.healthState).toBe('cooldown');
    expect(offline.httpStatus).toBe(503);
  });

  it('CompanionMonitor.setProviderTargets forwards apiKey, separates distinct keys, and deduplicates identical URL+key', async () => {
    let requestCount = 0;
    let endpointUp = true;
    const seenAuths: Array<string | undefined> = [];
    const mock = await startMockServer((req, res) => {
      requestCount += 1;
      seenAuths.push(req.headers.authorization);
      if (!endpointUp) {
        res.writeHead(503);
        res.end();
        return;
      }
      if (req.url === '/v1/models' && req.headers.authorization === 'Bearer local-token-a') {
        res.writeHead(200);
      } else {
        res.writeHead(401);
      }
      res.end();
    });

    const sent: ProviderHealthReportMessage[] = [];
    const monitor = new CompanionMonitor({
      runnerId: 'runner-targets-1',
      intervalMs: 60_000,
      probeTimeoutMs: 1_000,
      probeOnStart: false,
      detectCapabilities: async () => [],
      sendReport: (msg) => {
        RunnerToServerMessageSchema.parse(msg);
        sent.push(msg);
        return true;
      },
      logger: { info() {}, warn() {}, error() {} },
    });

    monitor.start();
    try {
      monitor.setProviderTargets([
        {
          accountId: 'local-codex',
          name: 'Workstation Codex',
          harness: 'codex',
          baseUrl: `${mock.url}/v1`,
          apiKey: 'local-token-a',
        },
        {
          accountId: 'local-claude',
          name: 'Workstation Claude',
          harness: 'claude',
          baseUrl: `${mock.url}/`,
          apiKey: 'local-token-a',
        },
        {
          accountId: 'local-bad-key',
          name: 'Workstation Bad Key',
          harness: 'codex',
          baseUrl: `${mock.url}/v1`,
          apiKey: 'wrong-token',
        },
      ]);

      // Immediate probe triggered on setProviderTargets while running
      await new Promise((r) => setTimeout(r, 150));
      expect(sent.length).toBeGreaterThanOrEqual(1);
      // 2 unique (url, apiKey) pairs: (mock/v1 + local-token-a), (mock + local-token-a) -> wait: pathname differs (/v1 vs /)
      expect(seenAuths).toContain('Bearer local-token-a');
      expect(seenAuths).toContain('Bearer wrong-token');

      const firstBatch = sent.at(-1)!.reports;
      expect(firstBatch).toHaveLength(3);
      expect(firstBatch.find((r) => r.accountId === 'local-codex')?.healthState).toBe('healthy');
      expect(firstBatch.find((r) => r.accountId === 'local-claude')?.healthState).toBe('healthy');
      expect(firstBatch.find((r) => r.accountId === 'local-bad-key')?.healthState).toBe('cooldown');
      expect(firstBatch.find((r) => r.accountId === 'local-bad-key')?.httpStatus).toBe(401);

      endpointUp = false;
      const downReports = await monitor.probeOnce();
      expect(downReports).toHaveLength(3);
      expect(downReports.every((r) => r.healthState === 'cooldown')).toBe(true);
      expect(downReports[0]?.cooldownSeconds).toBeGreaterThanOrEqual(75);
      expect(requestCount).toBeGreaterThanOrEqual(4);
    } finally {
      monitor.stop();
    }
  });

  it('probeCompanionHealthCommand and CompanionMonitor probe command-based targets deduplicated by command', async () => {
    const okRes = await probeCompanionHealthCommand(['aip', 'status'], {
      allowedBinaries: ['aip'],
      execImpl: async () => ({
        exitCode: 0,
        stdout: 'signed in as chris',
        stderr: '',
        timedOut: false,
        aborted: false,
      }),
    });
    expect(okRes).toMatchObject({ reachable: true, healthState: 'healthy', httpStatus: 200 });

    const authRes = await probeCompanionHealthCommand(['aip', 'status'], {
      allowedBinaries: ['aip'],
      execImpl: async () => ({
        exitCode: 1,
        stdout: '',
        stderr: 'Not logged in. Run aip login.',
        timedOut: false,
        aborted: false,
      }),
    });
    expect(authRes).toMatchObject({ reachable: true, healthState: 'degraded', httpStatus: 401 });

    const reauthRes = await probeCompanionHealthCommand(['aip', 'status'], {
      allowedBinaries: ['aip'],
      execImpl: async () => ({
        exitCode: 1,
        stdout: '',
        stderr: 'aip: credential reauthentication required',
        timedOut: false,
        aborted: false,
      }),
    });
    expect(reauthRes).toMatchObject({ reachable: true, healthState: 'degraded', httpStatus: 401 });

    const downRes = await probeCompanionHealthCommand(['aip', 'status'], {
      allowedBinaries: ['aip'],
      execImpl: async () => ({
        exitCode: 1,
        stdout: '',
        stderr: 'Connection failed: error sending request',
        timedOut: false,
        aborted: false,
      }),
    });
    expect(downRes).toMatchObject({ reachable: false, healthState: 'cooldown', httpStatus: 503 });

    const disallowed = await probeCompanionHealthCommand(['curl', 'http://evil'], {
      allowedBinaries: ['aip'],
    });
    expect(disallowed).toMatchObject({ reachable: false, healthState: 'degraded', httpStatus: null });

    let execCount = 0;
    let commandHealthy = true;
    const sent: ProviderHealthReportMessage[] = [];
    const monitor = new CompanionMonitor({
      runnerId: 'runner-cmd-targets-1',
      intervalMs: 60_000,
      probeTimeoutMs: 1_500,
      probeOnStart: false,
      detectCapabilities: async () => [],
      getAllowedWrapperBinaries: () => ['aip'],
      execImpl: async () => {
        execCount += 1;
        return commandHealthy
          ? { exitCode: 0, stdout: 'ok', stderr: '', timedOut: false, aborted: false }
          : { exitCode: 1, stdout: '', stderr: 'ECONNREFUSED', timedOut: false, aborted: false };
      },
      sendReport: (msg) => {
        RunnerToServerMessageSchema.parse(msg);
        sent.push(msg);
        return true;
      },
      logger: { info() {}, warn() {}, error() {} },
    });

    monitor.setProviderTargets([
      {
        accountId: 'spence-codex',
        name: 'Spence Codex',
        harness: 'codex',
        baseUrl: null,
        healthCheckCommand: ['aip', 'status'],
      },
      {
        accountId: 'spence-claude',
        name: 'Spence Claude',
        harness: 'claude',
        baseUrl: null,
        healthCheckCommand: ['aip', 'status'],
      },
    ]);

    const healthyReports = await monitor.probeOnce();
    expect(execCount).toBe(1); // deduplicated across both accounts!
    expect(healthyReports).toHaveLength(2);
    expect(healthyReports.every((r) => r.healthState === 'healthy')).toBe(true);
    expect(healthyReports[0]?.baseUrl).toBeUndefined();

    commandHealthy = false;
    const downReports = await monitor.probeOnce();
    expect(execCount).toBe(2);
    expect(downReports.every((r) => r.healthState === 'cooldown')).toBe(true);
  });

  it('setProviderTargets(..., { forceProbe: true }) triggers immediate re-probe even when targets are unchanged', async () => {
    let healthy = false;
    const sent: ProviderHealthReportMessage[] = [];
    const monitor = new CompanionMonitor({
      runnerId: 'runner-force-probe',
      intervalMs: 60_000,
      probeTimeoutMs: 1_500,
      probeOnStart: false,
      detectCapabilities: async () => [],
      fetchImpl: (async () =>
        new Response(healthy ? '{"data":[]}' : 'down', {
          status: healthy ? 200 : 503,
        })) as typeof fetch,
      sendReport: (msg) => {
        RunnerToServerMessageSchema.parse(msg);
        sent.push(msg);
        return true;
      },
      logger: { info() {}, warn() {}, error() {} },
    });

    monitor.start();
    try {
      const targets = [
        {
          accountId: 'strata-codex',
          name: 'Strata Qwen4',
          harness: 'codex' as const,
          baseUrl: 'http://192.168.20.159:8080/v1',
        },
      ];
      monitor.setProviderTargets(targets);
      await new Promise((r) => setTimeout(r, 80));
      const countAfterSync = sent.length;
      expect(sent.at(-1)?.reports[0]?.healthState).toBe('cooldown');

      // Calling again with identical targets and no forceProbe is a no-op
      monitor.setProviderTargets(targets);
      await new Promise((r) => setTimeout(r, 40));
      expect(sent.length).toBe(countAfterSync);

      // Now flip endpoint healthy and call with forceProbe: true
      healthy = true;
      monitor.setProviderTargets(targets, { forceProbe: true });
      await new Promise((r) => setTimeout(r, 80));
      expect(sent.length).toBeGreaterThan(countAfterSync);
      expect(sent.at(-1)?.reports[0]?.healthState).toBe('healthy');
    } finally {
      monitor.stop();
    }
  });

  it('classifies "aip: credential unsafe or unavailable storage" as degraded (401), not cooldown', async () => {
    const res = await probeCompanionHealthCommand(['aip', 'status'], {
      allowedBinaries: ['aip'],
      execImpl: async () => ({
        exitCode: 1,
        stdout: '',
        stderr: 'aip: credential unsafe or unavailable storage',
        timedOut: false,
        aborted: false,
      }),
    });
    expect(res).toMatchObject({ reachable: true, healthState: 'degraded', httpStatus: 401 });
  });

  it('classifies "aip: credential unsafe or unavailable lock" as degraded (401) with permissions hint', async () => {
    const res = await probeCompanionHealthCommand(['aip', 'status'], {
      allowedBinaries: ['aip'],
      execImpl: async () => ({
        exitCode: 1,
        stdout: '',
        stderr: 'aip: credential unsafe or unavailable lock',
        timedOut: false,
        aborted: false,
      }),
    });
    expect(res).toMatchObject({
      reachable: true,
      healthState: 'degraded',
      httpStatus: 401,
      authFailure: true,
    });
    expect(res.detail).toContain('check directory permissions/ACLs');
  });

  it('classifies "aip: credential corrupt storage" as degraded (401) with reset hint', async () => {
    const res = await probeCompanionHealthCommand(['aip', 'status'], {
      allowedBinaries: ['aip'],
      execImpl: async () => ({
        exitCode: 1,
        stdout: '',
        stderr: 'aip: credential corrupt storage',
        timedOut: false,
        aborted: false,
      }),
    });
    expect(res).toMatchObject({
      reachable: true,
      healthState: 'degraded',
      httpStatus: 401,
      authFailure: true,
    });
    expect(res.detail).toContain('corrupt credential file; re-authenticate to reset');
  });

  it('tightens aip vault 0660 lock files before running periodic companion probe', async () => {
    if (process.platform === 'win32') return;
    const fs = await import('node:fs/promises');
    const os = await import('node:os');
    const path = await import('node:path');
    const { getAuthVaultScopeDir } = await import('../harnesses/auth-bundle.js');
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentmesh-probe-aip-lock-'));
    const homeDir = path.join(tmpDir, 'home');
    const stateRoot = path.join(tmpDir, 'state');
    const vaultAipDir = path.join(
      getAuthVaultScopeDir(stateRoot, 'companion', 'aip', ''),
      '.config',
      'aip',
    );
    await fs.mkdir(homeDir, { recursive: true });
    await fs.mkdir(vaultAipDir, { recursive: true });
    const lockFile = path.join(vaultAipDir, 'session.lock');
    await fs.writeFile(lockFile, '');
    await fs.chmod(lockFile, 0o660);

    let modeDuringProbe = 0;
    const sent: ProviderHealthReportMessage[] = [];
    const monitor = new CompanionMonitor({
      runnerId: 'runner-lock-heal',
      stateRoot,
      baseEnv: { ...process.env, HOME: homeDir },
      probeOnStart: false,
      detectCapabilities: async () => [],
      getAllowedWrapperBinaries: () => ['aip'],
      execImpl: async () => {
        modeDuringProbe = (await fs.stat(lockFile)).mode & 0o777;
        return {
          exitCode: 0,
          stdout: 'signed in',
          stderr: '',
          timedOut: false,
          aborted: false,
        };
      },
      sendReport: (msg) => {
        sent.push(msg);
      },
    });
    try {
      monitor.start();
      monitor.setProviderTargets([
        {
          accountId: 'prov-aip',
          harness: 'codex',
          healthCheckCommand: ['aip', 'status'],
        },
      ]);
      await vi.waitFor(() => {
        expect(sent.length).toBeGreaterThan(0);
      });
      expect(modeDuringProbe).toBe(0o600);
    } finally {
      monitor.stop();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('probeCompanionHealthCommand resolves binary from env PATH, forwards env, and normalizes Windows .exe allowlist', async () => {
    const fs = await import('node:fs/promises');
    const os = await import('node:os');
    const path = await import('node:path');
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentmesh-probe-env-'));
    try {
      const ext = process.platform === 'win32' ? '.exe' : '';
      const binPath = path.join(tmpDir, `aip${ext}`);
      await fs.writeFile(binPath, 'binary');
      if (process.platform !== 'win32') {
        await fs.chmod(binPath, 0o755);
      }

      let seenCommand = '';
      let seenEnv: NodeJS.ProcessEnv | undefined;
      const res = await probeCompanionHealthCommand(['aip', 'status'], {
        allowedBinaries: ['aip'],
        env: {
          PATH: tmpDir,
          XDG_CONFIG_HOME: path.join(tmpDir, '.config'),
        },
        execImpl: async (command, _args, opts) => {
          seenCommand = command;
          seenEnv = opts?.env;
          return {
            exitCode: 0,
            stdout: 'ok',
            stderr: '',
            timedOut: false,
            aborted: false,
          };
        },
      });

      expect(res.healthState).toBe('healthy');
      expect(seenCommand.toLowerCase()).toBe(binPath.toLowerCase());
      expect(seenEnv?.XDG_CONFIG_HOME).toBe(path.join(tmpDir, '.config'));

      const exeAllowed = await probeCompanionHealthCommand([`aip${ext || '.exe'}`, 'status'], {
        allowedBinaries: ['aip'],
        execImpl: async () => ({
          exitCode: 0,
          stdout: 'ok',
          stderr: '',
          timedOut: false,
          aborted: false,
        }),
      });
      expect(exeAllowed.healthState).toBe('healthy');
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('invokes onCommandProbeComplete after companion command health probes', async () => {
    const probed: Array<{ binary: string; authFailure: boolean | undefined }> = [];
    const monitor = new CompanionMonitor({
      runnerId: 'runner-probe-hook',
      intervalMs: 60_000,
      probeTimeoutMs: 1_500,
      probeOnStart: false,
      detectCapabilities: async () => [],
      getAllowedWrapperBinaries: () => ['aip'],
      execImpl: async () => ({
        exitCode: 0,
        stdout: 'ok',
        stderr: '',
        timedOut: false,
        aborted: false,
      }),
      onCommandProbeComplete: (binary, probe) => {
        probed.push({ binary, authFailure: probe?.authFailure });
      },
      sendReport: (msg) => {
        RunnerToServerMessageSchema.parse(msg);
      },
      logger: { info() {}, warn() {}, error() {} },
    });

    monitor.setProviderTargets([
      {
        accountId: 'prov-aip-hook',
        name: 'AIP',
        harness: 'codex',
        healthCheckCommand: ['aip', 'status'],
      },
    ]);

    const reports = await monitor.probeOnce();
    expect(reports).toHaveLength(1);
    expect(probed).toEqual([{ binary: 'aip', authFailure: undefined }]);
  });

  it('passes authFailure through onCommandProbeComplete when the backend refuses companion credentials', async () => {
    const probed: Array<{ binary: string; authFailure: boolean | undefined }> = [];
    const monitor = new CompanionMonitor({
      runnerId: 'runner-probe-auth-refusal',
      intervalMs: 60_000,
      probeTimeoutMs: 1_500,
      probeOnStart: false,
      detectCapabilities: async () => [],
      getAllowedWrapperBinaries: () => ['aip'],
      execImpl: async () => ({
        exitCode: 1,
        stdout: '',
        stderr: 'aip: credential identity request refused by token endpoint',
        timedOut: false,
        aborted: false,
      }),
      onCommandProbeComplete: (binary, probe) => {
        probed.push({ binary, authFailure: probe?.authFailure });
      },
      sendReport: (msg) => {
        RunnerToServerMessageSchema.parse(msg);
      },
      logger: { info() {}, warn() {}, error() {} },
    });

    monitor.setProviderTargets([
      {
        accountId: 'prov-aip-refused',
        name: 'AIP',
        harness: 'codex',
        healthCheckCommand: ['aip', 'status'],
      },
    ]);

    const reports = await monitor.probeOnce();
    expect(reports).toHaveLength(1);
    expect(probed).toEqual([{ binary: 'aip', authFailure: true }]);
  });

  it('uses resolveCompanionVaultKeys to inject XDG_CONFIG_HOME from UUID-keyed companion vault bundle', async () => {
    const fs = await import('node:fs/promises');
    const os = await import('node:os');
    const path = await import('node:path');
    const { applyAuthVaultBundle, computeAuthBundleHash, getAuthVaultScopeDir } = await import(
      '../harnesses/auth-bundle.js'
    );
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentmesh-monitor-vault-'));
    try {
      const companionUuid = '22222222-3333-4444-8555-666666666666';
      const files = [
        {
          relativePath: '.config/aip/session.json',
          contentBase64: Buffer.from(
            JSON.stringify({
              access_token: 'uuid_vault_token',
              refresh_token: 'refresh_vault',
              expires_at: 4_102_444_800,
            }),
          ).toString('base64'),
        },
      ];
      await applyAuthVaultBundle(tmpDir, {
        scopeType: 'companion',
        scopeKey: companionUuid,
        cliProfile: '',
        contentHash: computeAuthBundleHash(files),
        version: 1,
        files,
      });

      let seenEnv: NodeJS.ProcessEnv | undefined;
      const sent: ProviderHealthReportMessage[] = [];
      const monitor = new CompanionMonitor({
        runnerId: 'runner-1',
        stateRoot: tmpDir,
        baseEnv: {},
        probeOnStart: false,
        detectCapabilities: async () => [],
        getAllowedWrapperBinaries: () => ['aip'],
        resolveCompanionVaultKeys: (binary) =>
          binary === 'aip' ? [companionUuid, 'SpenceAI', 'aip'] : [binary],
        execImpl: async (_cmd, _args, opts) => {
          seenEnv = opts?.env;
          return {
            exitCode: 0,
            stdout: 'ok',
            stderr: '',
            timedOut: false,
            aborted: false,
          };
        },
        sendReport: (msg) => {
          sent.push(msg);
        },
      });

      try {
        monitor.start();
        monitor.setProviderTargets([
          {
            accountId: 'prov-aip',
            harness: 'codex',
            healthCheckCommand: ['aip', 'status'],
          },
        ]);
        await vi.waitFor(() => {
          expect(sent.length).toBeGreaterThan(0);
        });
        expect(seenEnv?.XDG_CONFIG_HOME).toBe(
          path.join(getAuthVaultScopeDir(tmpDir, 'companion', companionUuid, ''), '.config'),
        );
        expect(sent.at(-1)?.reports[0]?.healthState).toBe('healthy');
      } finally {
        monitor.stop();
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('classifies credential identity request unavailable as 503 cooldown with authFailure=false', async () => {
    const res = await probeCompanionHealthCommand(['aip', 'status'], {
      allowedBinaries: ['aip'],
      execImpl: async () => ({
        exitCode: 1,
        stdout: '',
        stderr: 'aip: credential identity request unavailable',
        timedOut: false,
        aborted: false,
      }),
    });
    expect(res.httpStatus).toBe(503);
    expect(res.healthState).toBe('cooldown');
    expect(res.authFailure).toBe(false);
    expect(res.detail).toMatch(/Tailscale DNS/i);
  });

  it('skips periodic companion command probes when shouldProbeCompanionCommand returns false', async () => {
    let execCalls = 0;
    const monitor = new CompanionMonitor({
      runnerId: 'peer-passive',
      intervalMs: 60_000,
      probeOnStart: false,
      detectCapabilities: async () => [],
      getAllowedWrapperBinaries: () => ['aip'],
      shouldProbeCompanionCommand: () => false,
      execImpl: async () => {
        execCalls += 1;
        return { exitCode: 0, stdout: 'ok', stderr: '', timedOut: false, aborted: false };
      },
      sendReport: () => {},
      logger: { info() {}, warn() {}, error() {} },
    });
    monitor.setProviderTargets([
      { accountId: 'prov-aip', name: 'AIP', harness: 'codex', healthCheckCommand: ['aip', 'status'] },
    ]);
    await monitor.probeOnce();
    expect(execCalls).toBe(0);
  });
});
