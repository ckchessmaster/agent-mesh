import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { loadRunnerConfig } from '../config.js';
import { StrataManager, parseListeningPids, parseListeningSockets } from './strata-manager.js';

function makeFixtures(overrides: {
  platform?: NodeJS.Platform;
  bootstrapped?: boolean;
  files?: Record<string, string>;
  dirs?: Record<string, string[]>;
  netstatStdout?: string;
  ssStdout?: string;
  loopbackHealthOk?: boolean;
  lanHealthOk?: boolean;
  unloaded?: boolean;
  healthMaxContext?: number;
  modelsOk?: boolean;
  modelsRequireAuth?: boolean;
  modelId?: string;
  firewallOut?: string;
  freeMemBytes?: number;
  clearMemoryImpl?: (options?: { mode?: 'safe' | 'aggressive' }) => Promise<import('@agentmesh/shared').ClearMemoryResult>;
  alivePids?: Set<number>;
  envOverrides?: Record<string, string>;
  loadStatus?: number;
} = {}) {
  const platform = overrides.platform ?? 'win32';
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const polystrataDir =
    platform === 'win32' ? 'C:\\AgentMesh\\.state\\polystrata' : '/tmp/agentmesh/.state/polystrata';
  const terminalDir = pathApi.join(polystrataDir, 'terminal');
  const venvPython =
    platform === 'win32'
      ? pathApi.join(terminalDir, '.venv', 'Scripts', 'python.exe')
      : pathApi.join(terminalDir, '.venv', 'bin', 'python');

  const config = loadRunnerConfig(
    {
      RUNNER_ID: 'chris-desktop',
      WORKSPACES_ROOT: platform === 'win32' ? 'C:\\AgentMesh' : '/tmp/agentmesh',
      STATE_ROOT: platform === 'win32' ? 'C:\\AgentMesh\\.state' : '/tmp/agentmesh/.state',
      RUNNER_STRATA_MIN_FREE_RAM_MB: '12288',
      ...(overrides.envOverrides ?? {}),
    },
    { platform },
  );

  const files = new Map<string, string>();
  const dirs = new Map<string, string[]>();
  const alivePids = overrides.alivePids ?? new Set<number>();

  if (overrides.bootstrapped !== false) {
    files.set(pathApi.join(terminalDir, 'setup.py'), '# setup');
    files.set(pathApi.join(terminalDir, 'serve', 'server.py'), '# server');
    files.set(venvPython, 'python');
    dirs.set(terminalDir, ['strata-qwen36.json', 'strata-gemma4.json']);
    files.set(
      pathApi.join(terminalDir, 'strata-qwen36.json'),
      JSON.stringify({
        family: 'qwen36',
        model: 'qwen3.6-35b-a3b-iq4_xs',
        host: '127.0.0.1',
        port: 8080,
        api_key: 'sk-strata-secret-test-key',
        args: ['--max-context', '262144'],
      }),
    );
    files.set(
      pathApi.join(terminalDir, 'strata-gemma4.json'),
      JSON.stringify({
        family: 'gemma4',
        model: 'gemma-4-26b-a4b',
        host: '127.0.0.1',
        port: 8080,
        api_key: 'sk-gemma-key',
        args: ['--max-context', '131072'],
      }),
    );
  }

  for (const [k, v] of Object.entries(overrides.files ?? {})) {
    files.set(k, v);
  }
  for (const [k, v] of Object.entries(overrides.dirs ?? {})) {
    dirs.set(k, v);
  }

  let netstatStdout = overrides.netstatStdout ?? '';
  let ssStdout = overrides.ssStdout ?? '';
  let loopbackHealthOk = overrides.loopbackHealthOk ?? false;
  let lanHealthOk = overrides.lanHealthOk ?? false;
  let modelsOk = overrides.modelsOk ?? false;
  let unloaded = overrides.unloaded ?? false;
  let activeModelId = overrides.modelId ?? 'qwen3.6-35b-a3b-iq4_xs';
  let unloadBusy409 = false;
  let nextPid = 4242;

  const execCalls: Array<{ command: string; args: readonly string[] }> = [];
  const spawnCalls: Array<{ command: string; args: readonly string[] }> = [];
  const fetchCalls: Array<{ url: string; method: string; auth?: string; body?: string }> = [];
  const logMessages: string[] = [];

  const manager = new StrataManager({
    config,
    platform,
    env: {
      LOCALAPPDATA: 'C:\\Users\\chris\\AppData\\Local',
      PATH: platform === 'win32' ? 'C:\\Windows\\System32' : '/usr/bin',
    },
    startPollIntervalMs: 5,
    stopPollIntervalMs: 5,
    stopPollTimeoutMs: 50,
    restartSettleMs: 5,
    detectGpusImpl: async () => [{ vendor: 'nvidia', name: 'RTX 3060 Ti', vramMb: 8192 }],
    isProcessAliveImpl: (pid) => alivePids.has(pid),
    killProcessTreeImpl: async (pid) => {
      alivePids.delete(pid);
      netstatStdout = '';
      ssStdout = '';
      loopbackHealthOk = false;
      lanHealthOk = false;
      modelsOk = false;
      unloaded = false;
      return { killed: true, escalatedToSigkill: false, alreadyExited: false };
    },
    spawnDetachedImpl: async (command, args) => {
      spawnCalls.push({ command, args });
      const pid = nextPid++;
      alivePids.add(pid);
      if (!overrides.netstatStdout) {
        netstatStdout = `  TCP    0.0.0.0:8080           0.0.0.0:0              LISTENING       ${pid}\n`;
      }
      if (!overrides.ssStdout) {
        ssStdout = 'LISTEN 0 128 0.0.0.0:8080 0.0.0.0:*\n';
      }
      loopbackHealthOk = true;
      lanHealthOk = true;
      modelsOk = true;
      unloaded = false;
      return { pid };
    },
    fileExistsImpl: async (p) => files.has(p) || dirs.has(p),
    readFileImpl: async (p) => {
      const content = files.get(p);
      if (content === undefined) throw new Error(`ENOENT: ${p}`);
      return content;
    },
    writeFileImpl: async (p, content) => {
      files.set(p, content);
    },
    rmFileImpl: async (p) => {
      files.delete(p);
    },
    readDirImpl: async (p) => {
      const entries = dirs.get(p);
      if (!entries) throw new Error(`ENOENT: ${p}`);
      return entries;
    },
    getNetworkInterfacesImpl: () => ({
      Ethernet: [
        {
          address: '192.168.20.159',
          netmask: '255.255.255.0',
          family: 'IPv4',
          mac: '00:11:22:33:44:55',
          internal: false,
          cidr: '192.168.20.159/24',
        },
        {
          address: '127.0.0.1',
          netmask: '255.0.0.0',
          family: 'IPv4',
          mac: '00:00:00:00:00:00',
          internal: true,
          cidr: '127.0.0.1/8',
        },
      ],
    }),
    getFreeMemBytesImpl: () => overrides.freeMemBytes ?? 24 * 1024 * 1024 * 1024,
    execImpl: async (command, args) => {
      execCalls.push({ command, args });
      if (command === 'netstat') {
        return { exitCode: 0, signal: null, stdout: netstatStdout, stderr: '', timedOut: false, aborted: false };
      }
      if (command === 'ss') {
        return { exitCode: 0, signal: null, stdout: ssStdout, stderr: '', timedOut: false, aborted: false };
      }
      if (command === 'powershell.exe') {
        return {
          exitCode: 0,
          signal: null,
          stdout: overrides.firewallOut ?? 'ALLOW\n',
          stderr: '',
          timedOut: false,
          aborted: false,
        };
      }
      if (command === 'git' && args[0] === 'clone') {
        files.set(pathApi.join(terminalDir, 'setup.py'), '# setup');
        files.set(pathApi.join(terminalDir, 'serve', 'server.py'), '# server');
        return { exitCode: 0, signal: null, stdout: '', stderr: '', timedOut: false, aborted: false };
      }
      if (command === 'git' && args.includes('describe')) {
        return { exitCode: 0, signal: null, stdout: 'v0.5.0\n', stderr: '', timedOut: false, aborted: false };
      }
      if ((command === 'py' || command === 'python3' || command === 'python') && args.includes('--version')) {
        return { exitCode: 0, signal: null, stdout: 'Python 3.12.10\n', stderr: '', timedOut: false, aborted: false };
      }
      if (args.includes('venv')) {
        files.set(venvPython, 'python');
        return { exitCode: 0, signal: null, stdout: '', stderr: '', timedOut: false, aborted: false };
      }
      if (args.includes('pip')) {
        return { exitCode: 0, signal: null, stdout: 'pip 24.0', stderr: '', timedOut: false, aborted: false };
      }
      return { exitCode: 1, signal: null, stdout: '', stderr: `Unexpected command: ${command}`, timedOut: false, aborted: false };
    },
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      const headers = (init?.headers ?? {}) as Record<string, string>;
      fetchCalls.push({
        url,
        method,
        auth: headers.Authorization,
        body: typeof init?.body === 'string' ? init.body : undefined,
      });

      if (url === 'http://127.0.0.1:8080/health') {
        if (unloaded) {
          return new Response(JSON.stringify({ status: 'unloaded', loaded: false }), { status: 503 });
        }
        return new Response(
          loopbackHealthOk
            ? JSON.stringify({
                status: 'ok',
                ...(overrides.healthMaxContext !== undefined
                  ? { max_context: overrides.healthMaxContext }
                  : {}),
              })
            : 'down',
          { status: loopbackHealthOk ? 200 : 503 },
        );
      }
      if (url === 'http://192.168.20.159:8080/health') {
        return new Response(
          lanHealthOk
            ? JSON.stringify({
                status: 'ok',
                ...(overrides.healthMaxContext !== undefined
                  ? { max_context: overrides.healthMaxContext }
                  : {}),
              })
            : 'down',
          { status: lanHealthOk ? 200 : 503 },
        );
      }
      if (url === 'http://127.0.0.1:8080/status') {
        if (!loopbackHealthOk && !unloaded) {
          return new Response('down', { status: 503 });
        }
        return new Response(
          JSON.stringify({
            loaded: !unloaded,
            state: unloaded ? 'unloaded' : 'running',
            engine: { model: unloaded ? null : activeModelId },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === 'http://127.0.0.1:8080/api/models') {
        if (!loopbackHealthOk && !unloaded) {
          return new Response('down', { status: 503 });
        }
        return new Response(
          JSON.stringify({
            active: unloaded ? null : activeModelId,
            models: [
              { id: 'qwen36', active: !unloaded && activeModelId === 'qwen3.6-35b-a3b-iq4_xs', ready: true },
              { id: 'gemma4', active: !unloaded && activeModelId === 'gemma-4-26b-a4b', ready: true },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/v1/models')) {
        if (overrides.modelsRequireAuth && !headers.Authorization) {
          return new Response('Unauthorized', { status: 401 });
        }
        if (!modelsOk || unloaded) {
          return new Response('Unavailable', { status: 503 });
        }
        return new Response(
          JSON.stringify({ data: [{ id: activeModelId }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === 'http://127.0.0.1:8080/unload' && method === 'POST') {
        if (unloadBusy409) {
          return new Response('busy', { status: 409 });
        }
        unloaded = true;
        loopbackHealthOk = false;
        lanHealthOk = false;
        modelsOk = false;
        return new Response(JSON.stringify({ unloaded: true }), { status: 200 });
      }
      if (url === 'http://127.0.0.1:8080/api/models/load' && method === 'POST') {
        if (overrides.loadStatus && overrides.loadStatus !== 200) {
          return new Response(JSON.stringify({ error: { message: 'no model named', models: [] } }), {
            status: overrides.loadStatus,
          });
        }
        const parsedBody = init?.body ? (JSON.parse(String(init.body)) as { model?: string }) : {};
        activeModelId =
          parsedBody.model === 'gemma4' || parsedBody.model === 'strata-gemma4.json'
            ? 'gemma-4-26b-a4b'
            : 'qwen3.6-35b-a3b-iq4_xs';
        unloaded = false;
        loopbackHealthOk = true;
        lanHealthOk = true;
        modelsOk = true;
        return new Response(JSON.stringify({ ok: true, model: activeModelId }), { status: 200 });
      }
      // GitHub Releases lookups (bootstrap ref "latest", prebuilt-asset
      // resolution) are mocked as unreachable so tests never hit the network;
      // PolyStrataBootstrap falls back to the configured ref deterministically.
      if (url.startsWith('https://api.github.com/') || url.startsWith('https://github.com/')) {
        return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
      }
      throw new Error(`Unexpected fetch URL: ${method} ${url}`);
    }) as typeof fetch,
    logger: {
      info: (msg, meta) => logMessages.push(`INFO ${msg} ${JSON.stringify(meta ?? {})}`),
      warn: (msg, meta) => logMessages.push(`WARN ${msg} ${JSON.stringify(meta ?? {})}`),
      error: (msg, meta) => logMessages.push(`ERROR ${msg} ${JSON.stringify(meta ?? {})}`),
    },
    ...(overrides.clearMemoryImpl ? { clearMemoryImpl: overrides.clearMemoryImpl } : {}),
  });

  return {
    manager,
    files,
    dirs,
    polystrataDir,
    terminalDir,
    venvPython,
    execCalls,
    spawnCalls,
    fetchCalls,
    logMessages,
    setUnloadBusy: (busy: boolean) => {
      unloadBusy409 = busy;
    },
    setActiveModelId: (id: string) => {
      activeModelId = id;
    },
  };
}

describe('StrataManager (Managed PolyStrata)', () => {
  it('reports uninstalled with gpuEligible=true and supports bootstrap lifecycle', async () => {
    const fx = makeFixtures({ bootstrapped: false });
    const initial = await fx.manager.probeStatus();
    expect(initial.installed).toBe(false);
    expect(initial.managed).toBe(true);
    expect(initial.gpuEligible).toBe(true);
    expect(initial.state).toBe('uninstalled');

    const bootOutcome = await fx.manager.control('bootstrap');
    expect(bootOutcome.ok).toBe(true);
    expect(bootOutcome.status.installed).toBe(true);
    expect(bootOutcome.status.state).toBe('stopped');
    expect(bootOutcome.status.runtimeVersion).toBe('v0.5.0');
  });

  it('starts detached server.py with overlay config, switches models live, unloads cleanly, and stops', async () => {
    const fx = makeFixtures({
      modelsRequireAuth: true,
      envOverrides: { RUNNER_STRATA_ACCESS: 'lan' },
    });

    const initial = await fx.manager.probeStatus();
    expect(initial.installed).toBe(true);
    expect(initial.state).toBe('stopped');
    expect(initial.installedModels.map((m) => m.id)).toEqual(['gemma4', 'qwen36']);

    const startOutcome = await fx.manager.control('start', { reason: 'manual' });
    expect(startOutcome.ok).toBe(true);
    expect(startOutcome.status.state).toBe('running');
    expect(startOutcome.status.bindOk).toBe(true);
    expect(fx.spawnCalls).toHaveLength(1);
    expect(fx.spawnCalls[0]?.args).toContain('--engine');
    expect(fx.spawnCalls[0]?.args).toContain('strata');

    // Overlay file was written in terminalDir, and base config was untouched
    const overlayRaw = fx.files.get(
      'C:\\AgentMesh\\.state\\polystrata\\terminal\\polystrata-overlay-default.json',
    );
    expect(overlayRaw).toBeTruthy();
    const overlay = JSON.parse(overlayRaw!) as Record<string, unknown>;
    expect(overlay.host).toBe('0.0.0.0');
    expect(overlay.switch_on_request).toBe(true);
    expect(overlay.open_browser).toBe(false);

    // Live model switch via POST /api/models/load sends configName
    const switchOutcome = await fx.manager.control('switch_model', { model: 'qwen36' });
    expect(switchOutcome.ok).toBe(true);
    expect(switchOutcome.status.state).toBe('running');
    expect(switchOutcome.status.modelId).toBe('qwen3.6-35b-a3b-iq4_xs');
    const loadCall = fx.fetchCalls.find((c) => c.url.endsWith('/api/models/load'));
    expect(JSON.parse(loadCall!.body!)).toEqual({ model: 'strata-qwen36.json' });

    // Native HTTP POST /unload transitions to 'unloaded' without killing server.py
    const unloadOutcome = await fx.manager.control('unload', { reason: 'idle_timeout' });
    expect(unloadOutcome.ok).toBe(true);
    expect(unloadOutcome.status.state).toBe('unloaded');

    // Busy 409 on /unload returns clear error
    await fx.manager.control('switch_model', { model: 'gemma4' });
    fx.setUnloadBusy(true);
    const busyUnload = await fx.manager.control('unload');
    expect(busyUnload.ok).toBe(false);
    expect(busyUnload.error).toMatch(/busy/i);
    fx.setUnloadBusy(false);

    // Stop unloads then terminates PID
    const stopOutcome = await fx.manager.control('stop');
    expect(stopOutcome.ok).toBe(true);
    expect(stopOutcome.status.state).toBe('stopped');
    expect(fx.files.has('C:\\AgentMesh\\.state\\polystrata-server-default.json')).toBe(false);

    // Secret API key never leaks into status or logs
    const serialized = JSON.stringify({ startOutcome, logs: fx.logMessages });
    expect(serialized).not.toContain('sk-strata-secret-test-key');
  });

  it('recovers tracked PID across runner restart and handles external process on stop', async () => {
    const alivePids = new Set<number>([7777]);
    const fx = makeFixtures({
      alivePids,
      netstatStdout: '  TCP    127.0.0.1:8080         0.0.0.0:0              LISTENING       7777\n',
      loopbackHealthOk: true,
      modelsOk: true,
      files: {
        'C:\\AgentMesh\\.state\\polystrata-server-default.json': JSON.stringify({
          pid: 7777,
          startedAt: '2026-12-15T00:00:00.000Z',
          port: 8080,
          model: 'qwen36',
          configPath: 'C:\\AgentMesh\\.state\\polystrata\\terminal\\strata-qwen36.json',
          overlayPath: 'C:\\AgentMesh\\.state\\polystrata-overlay-default.json',
        }),
      },
    });

    const status = await fx.manager.probeStatus();
    expect(status.state).toBe('running');
    expect(status.bindOk).toBe(true);

    // External process case: no PID file, but socket listening -> unload-only + clear warning
    fx.files.delete('C:\\AgentMesh\\.state\\polystrata-server-default.json');
    const extStop = await fx.manager.control('stop');
    expect(extStop.ok).toBe(true);
    expect(extStop.status.warnings.some((w) => w.includes('external PolyStrata process'))).toBe(true);
  });

  it('persists strata-control.json config and resolves API key from active strata-*.json', async () => {
    const fx = makeFixtures();

    const updated = await fx.manager.updateConfig({
      autoStartEnabled: true,
      idleStopMinutes: 30,
      model: 'qwen36',
      contextTokens: 131_072,
      dataDir: 'E:\\AI\\LLM\\PolyStrata-data',
      switchOnRequest: false,
    });
    expect(updated.ok).toBe(true);
    expect(updated.status.autoStartEnabled).toBe(true);
    expect(updated.status.idleStopMinutes).toBe(30);
    expect(updated.status.configuredModel).toBe('qwen36');
    expect(updated.status.configuredContextTokens).toBe(131_072);
    expect(updated.status.dataDir).toBe('E:\\AI\\LLM\\PolyStrata-data');
    expect(updated.status.switchOnRequest).toBe(false);

    expect(await fx.manager.getApiKey()).toBe('sk-strata-secret-test-key');

    const badModel = await fx.manager.updateConfig({ model: '../bad' });
    expect(badModel.ok).toBe(false);

    const badCtx = await fx.manager.updateConfig({ contextTokens: 512 });
    expect(badCtx.ok).toBe(false);
  });

  it('clears model/contextTokens/dataDir on explicit null and preserves them when omitted', async () => {
    const fx = makeFixtures();

    const seeded = await fx.manager.updateConfig({
      model: 'qwen36',
      contextTokens: 131_072,
      dataDir: 'E:\\AI\\LLM\\PolyStrata-data',
    });
    expect(seeded.ok).toBe(true);
    expect(seeded.status.configuredModel).toBe('qwen36');
    expect(seeded.status.configuredContextTokens).toBe(131_072);
    expect(seeded.status.dataDir).toBe('E:\\AI\\LLM\\PolyStrata-data');

    // Omitted fields (undefined) must leave existing settings untouched.
    const untouched = await fx.manager.updateConfig({ autoStartEnabled: true });
    expect(untouched.ok).toBe(true);
    expect(untouched.status.configuredModel).toBe('qwen36');
    expect(untouched.status.configuredContextTokens).toBe(131_072);
    expect(untouched.status.dataDir).toBe('E:\\AI\\LLM\\PolyStrata-data');

    // Explicit null clears the persisted settings (regression: the daemon
    // used to coerce null -> undefined, silently dropping the clear).
    const cleared = await fx.manager.updateConfig({
      model: null,
      contextTokens: null,
      dataDir: null,
    });
    expect(cleared.ok).toBe(true);
    expect(cleared.status.configuredModel).toBeNull();
    expect(cleared.status.configuredContextTokens).toBeNull();
    // Clearing dataDir resets to the configured default data directory
    // (getEffectiveDataDir falls back to config.strata.dataDir when null).
    expect(cleared.status.dataDir).toBe('C:\\AgentMesh\\.state\\polystrata-data');

    const persistedPath = path.win32.join('C:\\AgentMesh\\.state', 'strata-control.json');
    const persisted = JSON.parse(fx.files.get(persistedPath) ?? '{}') as {
      model?: unknown;
      contextTokens?: unknown;
      dataDir?: unknown;
    };
    expect(persisted.model).toBeNull();
    expect(persisted.contextTokens).toBeNull();
    expect(persisted.dataDir).toBeNull();
  });

  it('parses netstat (win32) and ss (linux) listening sockets accurately', () => {
    expect(
      parseListeningSockets(
        [
          '  TCP    127.0.0.1:8080         0.0.0.0:0              LISTENING       111',
          '  TCP    0.0.0.0:8080           0.0.0.0:0              LISTENING       111',
        ].join('\n'),
        8080,
        'win32',
      ),
    ).toEqual({
      listenAddresses: ['127.0.0.1:8080', '0.0.0.0:8080'],
      bindStatus: 'lan',
    });

    expect(
      parseListeningSockets(
        'LISTEN 0 128 127.0.0.1:8080 0.0.0.0:*\n',
        8080,
        'linux',
      ),
    ).toEqual({
      listenAddresses: ['127.0.0.1:8080'],
      bindStatus: 'loopback_only',
    });
  });

  it('parses listening PIDs and terminates orphaned listener in error state on stop', async () => {
    expect(
      parseListeningPids(
        '  TCP    0.0.0.0:8080           0.0.0.0:0              LISTENING       4321\n',
        8080,
        'win32',
      ),
    ).toEqual([4321]);
    expect(
      parseListeningPids(
        'LISTEN 0 128 0.0.0.0:8080 0.0.0.0:* users:(("python3",pid=9876,fd=5))\n',
        8080,
        'linux',
      ),
    ).toEqual([9876]);

    // performStop intentionally refuses to terminate its own process.pid
    // (self-protection guard), so the fake orphan PID must never equal the
    // PID of the process running this test. A hardcoded constant can
    // collide with a CI runner's vitest worker PID and make this test
    // flaky (observed on PR #300 CI: worker PID 4321 skipped the kill).
    const orphanPid = process.pid === 4321 ? 4322 : 4321;
    const alivePids = new Set<number>([orphanPid]);
    const fx = makeFixtures({
      alivePids,
      netstatStdout: `  TCP    0.0.0.0:8080           0.0.0.0:0              LISTENING       ${orphanPid}\n`,
      loopbackHealthOk: false,
      lanHealthOk: false,
      modelsOk: false,
    });
    const pre = await fx.manager.probeStatus();
    expect(pre.state).toBe('error');

    const stopOutcome = await fx.manager.control('stop');
    expect(stopOutcome.ok).toBe(true);
    expect(stopOutcome.status.state).toBe('stopped');
    expect(alivePids.has(orphanPid)).toBe(false);
  });

  it('captures server.log crash tail on premature exit and sends JSON body on POST /unload', async () => {
    const fx = makeFixtures({
      files: {
        'C:\\AgentMesh\\.state\\polystrata-server-default.log':
          'loading the model...\nstrata-poly: cannot open missing-00002-of-00002.gguf\n',
      },
    });
    // Override spawnDetachedImpl to simulate immediate exit (PID not in alivePids)
    (fx.manager as unknown as { spawnDetachedImpl: () => Promise<{ pid: number }> }).spawnDetachedImpl =
      async () => ({ pid: 9999 });

    const startOutcome = await fx.manager.control('start');
    expect(startOutcome.ok).toBe(false);
    expect(startOutcome.error).toContain('cannot open missing-00002-of-00002.gguf');

    // Subsequent probeStatus preserves lastError when stopped
    const statusAfter = await fx.manager.probeStatus();
    expect(statusAfter.state).toBe('stopped');
    expect(statusAfter.lastError).toContain('cannot open missing-00002-of-00002.gguf');

    // Verify POST /unload sends Content-Type: application/json and body '{}'
    const unloadCalls: Array<{ url: string; init?: RequestInit }> = [];
    (fx.manager as unknown as { fetchImpl: typeof fetch }).fetchImpl = async (input, init) => {
      unloadCalls.push({ url: String(input), init });
      return new Response('{}', { status: 200 });
    };
    const unloadRes = await (
      fx.manager as unknown as {
        callUnloadEndpoint: (port: number, apiKey: string | null) => Promise<{ ok: boolean }>;
      }
    ).callUnloadEndpoint(8080, 'sk-test');
    expect(unloadRes.ok).toBe(true);
    expect(unloadCalls[0]?.init?.method).toBe('POST');
    expect((unloadCalls[0]?.init?.headers as Record<string, string>)['Content-Type']).toBe(
      'application/json',
    );
    expect(unloadCalls[0]?.init?.body).toBe('{}');
  });

  it('auto-restarts on stale stateRoot overlay path or HTTP 404 from /api/models/load', async () => {
    // Case 1: pidState points to legacy stateRoot overlay path
    const alivePids = new Set<number>([7777]);
    const fxStale = makeFixtures({
      alivePids,
      netstatStdout: '  TCP    0.0.0.0:8080           0.0.0.0:0              LISTENING       7777\n',
      loopbackHealthOk: true,
      lanHealthOk: true,
      modelsOk: true,
      envOverrides: { RUNNER_STRATA_ACCESS: 'lan' },
      files: {
        'C:\\AgentMesh\\.state\\polystrata-overlay-default.json': '{"legacy":true}',
        'C:\\AgentMesh\\.state\\polystrata-server-default.json': JSON.stringify({
          pid: 7777,
          startedAt: '2026-12-15T00:00:00.000Z',
          port: 8080,
          model: 'gemma4',
          configPath: 'C:\\AgentMesh\\.state\\polystrata\\terminal\\strata-gemma4.json',
          overlayPath: 'C:\\AgentMesh\\.state\\polystrata-overlay-default.json',
        }),
      },
    });
    const staleSwitch = await fxStale.manager.control('switch_model', { model: 'qwen36' });
    expect(staleSwitch.ok).toBe(true);
    expect(fxStale.spawnCalls).toHaveLength(1);
    expect(fxStale.fetchCalls.some((c) => c.url.endsWith('/api/models/load'))).toBe(false);
    expect(fxStale.files.has('C:\\AgentMesh\\.state\\polystrata-overlay-default.json')).toBe(false);
    expect(
      fxStale.files.has(
        'C:\\AgentMesh\\.state\\polystrata\\terminal\\polystrata-overlay-default.json',
      ),
    ).toBe(true);

    // Case 2: POST /api/models/load returns 404 -> falls back to stop + start
    const fx404 = makeFixtures({
      alivePids: new Set<number>([8888]),
      netstatStdout: '  TCP    0.0.0.0:8080           0.0.0.0:0              LISTENING       8888\n',
      loopbackHealthOk: true,
      lanHealthOk: true,
      modelsOk: true,
      loadStatus: 404,
      envOverrides: { RUNNER_STRATA_ACCESS: 'lan' },
      files: {
        'C:\\AgentMesh\\.state\\polystrata-server-default.json': JSON.stringify({
          pid: 8888,
          startedAt: '2026-12-15T00:00:00.000Z',
          port: 8080,
          model: 'gemma4',
          configPath: 'C:\\AgentMesh\\.state\\polystrata\\terminal\\strata-gemma4.json',
          overlayPath:
            'C:\\AgentMesh\\.state\\polystrata\\terminal\\polystrata-overlay-default.json',
        }),
      },
    });
    const fallbackSwitch = await fx404.manager.control('switch_model', { model: 'qwen36' });
    expect(fallbackSwitch.ok).toBe(true);
    expect(fx404.fetchCalls.some((c) => c.url.endsWith('/api/models/load'))).toBe(true);
    expect(fx404.spawnCalls).toHaveLength(1);
  });

  it('detects missing sibling GGUF shards in probeStatus and fails fast in performStart', async () => {
    const shard1 = 'C:\\AgentMesh\\data\\qwen4-00001-of-00002.gguf';
    const fx = makeFixtures({
      dirs: {
        'C:\\AgentMesh\\.state\\polystrata\\terminal': ['strata-qwen4-ud-iq4_xs.json'],
      },
      files: {
        'C:\\AgentMesh\\.state\\polystrata\\terminal\\strata-qwen4-ud-iq4_xs.json': JSON.stringify({
          model_name: 'Qwen4-35B-A3B',
          port: 8080,
          args: ['--model', shard1, '--max-context', '131072'],
        }),
        [shard1]: 'shard-1-data',
      },
    });

    const status = await fx.manager.probeStatus();
    expect(status.installedModels).toHaveLength(1);
    expect(status.installedModels[0]?.ready).toBe(false);
    expect(status.installedModels[0]?.missingFiles).toEqual(['qwen4-00002-of-00002.gguf']);

    const startOutcome = await fx.manager.control('start');
    expect(startOutcome.ok).toBe(false);
    expect(startOutcome.error).toContain('qwen4-00002-of-00002.gguf');
    expect(fx.spawnCalls).toHaveLength(0);
  });

  it('auto-reclaims RAM in safe mode before starting when freeMemoryMb is below minFreeRamMb', async () => {
    const clearMemoryImpl = vi.fn(async () => ({
      ok: true,
      mode: 'safe' as const,
      beforeFreeMb: 4096,
      afterFreeMb: 16384,
      freedMb: 12288,
      totalMemoryMb: 65536,
      actions: ['Trimmed working sets for 10 process(es)'],
      closedProcesses: [],
      strataUnloaded: false,
      warnings: [],
      error: null,
      durationMs: 25,
    }));

    const fxLow = makeFixtures({
      freeMemBytes: 4 * 1024 * 1024 * 1024, // 4 GiB < 12 GiB minFreeRamMb
      clearMemoryImpl,
    });
    const outcomeLow = await fxLow.manager.control('start');
    expect(outcomeLow.ok).toBe(true);
    expect(clearMemoryImpl).toHaveBeenCalledTimes(1);
    expect(clearMemoryImpl).toHaveBeenCalledWith({ mode: 'safe' });

    const clearMemoryHigh = vi.fn(clearMemoryImpl);
    const fxHigh = makeFixtures({
      freeMemBytes: 24 * 1024 * 1024 * 1024, // 24 GiB >= 12 GiB minFreeRamMb
      clearMemoryImpl: clearMemoryHigh,
    });
    const outcomeHigh = await fxHigh.manager.control('start');
    expect(outcomeHigh.ok).toBe(true);
    expect(clearMemoryHigh).not.toHaveBeenCalled();
  });

  it('collects persisted + listening PIDs via getProtectedPids and passes fleet-wide protectedPids during auto-reclaim', async () => {
    const alivePids = new Set<number>([4242]);
    const fx = makeFixtures({
      platform: 'win32',
      freeMemBytes: 4 * 1024 * 1024 * 1024, // triggers pre-start auto-reclaim
      netstatStdout: '  TCP    0.0.0.0:8080           0.0.0.0:0              LISTENING       5150\r\n',
      alivePids,
      files: {
        'C:\\AgentMesh\\.state\\polystrata-server-default.json': JSON.stringify({
          pid: 4242,
          port: 8080,
          model: 'qwen3.6-35b-a3b-iq4_xs',
          startedAt: '2026-12-16T00:00:00.000Z',
          configPath: '',
          overlayPath: '',
        }),
      },
    });
    fx.manager.setProtectedPidsProvider(() => [7777, 8888]);

    const protectedPids = await fx.manager.getProtectedPids();
    expect(protectedPids).toEqual(expect.arrayContaining([4242, 5150]));

    await fx.manager.control('start');
    const powershellReclaim = fx.execCalls.find(
      (call) => call.command === 'powershell.exe' && call.args.at(-1)?.includes('EmptyWorkingSet'),
    );
    expect(powershellReclaim).toBeDefined();
    const script = powershellReclaim?.args.at(-1) ?? '';
    expect(script).toContain('4242');
    expect(script).toContain('5150');
    expect(script).toContain('7777');
    expect(script).toContain('8888');
  });

  it('bypasses HTTP 409 busy /unload and kills process when control("stop", { force: true }) is used', async () => {
    const fx = makeFixtures();
    await fx.manager.control('bootstrap');
    await fx.manager.control('start', { reason: 'manual' });

    fx.setUnloadBusy(true);

    // Normal stop fails with 409 busy error and leaves process running
    const normalStop = await fx.manager.control('stop');
    expect(normalStop.ok).toBe(false);
    expect(normalStop.error).toMatch(/busy/i);
    expect(normalStop.status.state).toBe('running');

    // Force stop terminates the server despite 409
    const forceStop = await fx.manager.control('stop', { force: true });
    expect(forceStop.ok).toBe(true);
    expect(forceStop.status.state).toBe('stopped');
  });
});
