import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { loadRunnerConfig } from '../config.js';
import { StrataManager, parseListeningSockets } from './strata-manager.js';

function makeFixtures(overrides: {
  platform?: NodeJS.Platform;
  installed?: boolean;
  files?: Record<string, string>;
  dirs?: Record<string, string[]>;
  netstatStdout?: string;
  ssStdout?: string;
  loopbackHealthOk?: boolean;
  lanHealthOk?: boolean;
  healthMaxContext?: number;
  modelsOk?: boolean;
  modelsRequireAuth?: boolean;
  modelId?: string;
  showKeyStdout?: string;
  firewallOut?: string;
  freeMemBytes?: number;
  startExitCode?: number;
  stopExitCode?: number;
  envOverrides?: Record<string, string>;
} = {}) {
  const platform = overrides.platform ?? 'win32';
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const strataBin =
    platform === 'win32'
      ? 'C:\\Users\\chris\\AppData\\Local\\Strata\\terminal\\current\\bin\\strata.cmd'
      : '/usr/local/bin/strata';
  const strataHome =
    platform === 'win32'
      ? 'C:\\Users\\chris\\AppData\\Local\\Strata'
      : '/home/chris/.strata';

  const config = loadRunnerConfig({
    RUNNER_ID: 'chris-desktop',
    WORKSPACES_ROOT: platform === 'win32' ? 'C:\\AgentMesh' : '/tmp/agentmesh',
    STATE_ROOT: platform === 'win32' ? 'C:\\AgentMesh\\.state' : '/tmp/agentmesh/.state',
    RUNNER_STRATA_MIN_FREE_RAM_MB: '12288',
    ...(overrides.envOverrides ?? {}),
  });

  const files = new Map<string, string>();
  const dirs = new Map<string, string[]>();

  if (overrides.installed !== false) {
    files.set(strataBin, '@echo off');
  }
  const launchDir = pathApi.join(strataHome, 'launch');
  const installDir = pathApi.join(strataHome, 'install');
  dirs.set(launchDir, ['qwen4-lan.choices.json', 'qwen4-lan.json']);
  dirs.set(installDir, ['strata-qwen4-35b-a3b.json']);

  files.set(
    pathApi.join(launchDir, 'qwen4-lan.choices.json'),
    JSON.stringify({
      preset: 'qwen4-lan',
      access: 'lan',
      port: 8080,
      context: 262144,
      model: 'qwen4-35b-a3b',
    }),
  );
  files.set(
    pathApi.join(launchDir, 'qwen4-lan.json'),
    JSON.stringify({
      access: 'lan',
      port: 8080,
      args_written: ['--host', '0.0.0.0', '--port', '8080', '--max-context', '262144'],
    }),
  );
  files.set(
    pathApi.join(installDir, 'strata-qwen4-35b-a3b.json'),
    JSON.stringify({
      model: 'qwen4-35b-a3b-gsq-rco-iq2_s',
      args_written: ['--max-context', '262144'],
    }),
  );

  for (const [k, v] of Object.entries(overrides.files ?? {})) {
    files.set(k, v);
  }
  for (const [k, v] of Object.entries(overrides.dirs ?? {})) {
    dirs.set(k, v);
  }

  let running = false;
  let netstatStdout = overrides.netstatStdout ?? '';
  let ssStdout = overrides.ssStdout ?? '';
  let loopbackHealthOk = overrides.loopbackHealthOk ?? false;
  let lanHealthOk = overrides.lanHealthOk ?? false;
  let modelsOk = overrides.modelsOk ?? false;

  const execCalls: Array<{ command: string; args: readonly string[] }> = [];
  const fetchCalls: Array<{ url: string; auth?: string }> = [];
  const logMessages: string[] = [];

  const manager = new StrataManager({
    config,
    platform,
    env: {
      LOCALAPPDATA: 'C:\\Users\\chris\\AppData\\Local',
      PATH: platform === 'win32' ? 'C:\\Windows\\System32' : '/usr/bin',
    },
    stopPollIntervalMs: 5,
    stopPollTimeoutMs: 50,
    restartSettleMs: 5,
    fileExistsImpl: async (p) => {
      if (files.has(p) || dirs.has(p)) return true;
      return false;
    },
    readFileImpl: async (p) => {
      const content = files.get(p);
      if (content === undefined) throw new Error(`ENOENT: ${p}`);
      return content;
    },
    writeFileImpl: async (p, content) => {
      files.set(p, content);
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
      const joined = `${command} ${args.join(' ')}`;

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
      if (joined.includes('--show-key')) {
        return {
          exitCode: 0,
          signal: null,
          stdout: overrides.showKeyStdout ?? 'sk-strata-secret-test-key\n',
          stderr: '',
          timedOut: false,
          aborted: false,
        };
      }
      if (joined.includes('--stop')) {
        const code = overrides.stopExitCode ?? 0;
        if (code === 0) {
          running = false;
          netstatStdout = '';
          ssStdout = '';
          loopbackHealthOk = false;
          lanHealthOk = false;
          modelsOk = false;
        }
        return {
          exitCode: code,
          signal: null,
          stdout: code === 0 ? 'Stopped' : 'Stop failed',
          stderr: '',
          timedOut: false,
          aborted: false,
        };
      }
      if (joined.includes('launch') && joined.includes('--no-tui')) {
        const code = overrides.startExitCode ?? 0;
        if (code === 0) {
          running = true;
          if (!overrides.netstatStdout) {
            netstatStdout = '  TCP    0.0.0.0:8080           0.0.0.0:0              LISTENING       4242\n';
          }
          if (!overrides.ssStdout) {
            ssStdout = 'LISTEN 0 128 0.0.0.0:8080 0.0.0.0:*\n';
          }
          if (overrides.loopbackHealthOk === undefined) loopbackHealthOk = true;
          if (overrides.lanHealthOk === undefined) lanHealthOk = true;
          if (overrides.modelsOk === undefined) modelsOk = true;
        }
        return {
          exitCode: code,
          signal: null,
          stdout: code === 0 ? 'Launched' : 'Launch failed',
          stderr: code === 0 ? '' : 'CUDA init failed',
          timedOut: false,
          aborted: false,
        };
      }
      return { exitCode: 1, signal: null, stdout: '', stderr: `Unexpected command: ${joined}`, timedOut: false, aborted: false };
    },
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const headers = (init?.headers ?? {}) as Record<string, string>;
      fetchCalls.push({ url, auth: headers.Authorization });

      if (url === 'http://127.0.0.1:8080/health') {
        return new Response(
          loopbackHealthOk
            ? JSON.stringify({
                status: 'ok',
                ...(overrides.healthMaxContext !== undefined
                  ? { max_context: overrides.healthMaxContext }
                  : {}),
              })
            : 'down',
          {
            status: loopbackHealthOk ? 200 : 503,
          },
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
          {
            status: lanHealthOk ? 200 : 503,
          },
        );
      }
      if (url.endsWith('/v1/models')) {
        if (overrides.modelsRequireAuth && !headers.Authorization) {
          return new Response('Unauthorized', { status: 401 });
        }
        if (!modelsOk) {
          return new Response('Unavailable', { status: 503 });
        }
        return new Response(
          JSON.stringify({ data: [{ id: overrides.modelId ?? 'qwen4-35b-a3b-gsq-rco-iq2_s' }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    }) as typeof fetch,
    logger: {
      info: (msg, meta) => logMessages.push(`INFO ${msg} ${JSON.stringify(meta ?? {})}`),
      warn: (msg, meta) => logMessages.push(`WARN ${msg} ${JSON.stringify(meta ?? {})}`),
      error: (msg, meta) => logMessages.push(`ERROR ${msg} ${JSON.stringify(meta ?? {})}`),
    },
  });

  return {
    manager,
    files,
    dirs,
    strataBin,
    strataHome,
    execCalls,
    fetchCalls,
    logMessages,
    setState(next: {
      netstatStdout?: string;
      loopbackHealthOk?: boolean;
      lanHealthOk?: boolean;
      modelsOk?: boolean;
    }) {
      if (next.netstatStdout !== undefined) netstatStdout = next.netstatStdout;
      if (next.loopbackHealthOk !== undefined) loopbackHealthOk = next.loopbackHealthOk;
      if (next.lanHealthOk !== undefined) lanHealthOk = next.lanHealthOk;
      if (next.modelsOk !== undefined) modelsOk = next.modelsOk;
    },
    isRunning: () => running,
  };
}

describe('StrataManager', () => {
  it('reports installed=false cleanly when Strata is not present', async () => {
    const fx = makeFixtures({ installed: false });
    const status = await fx.manager.probeStatus();
    expect(status.installed).toBe(false);
    expect(status.state).toBe('stopped');
    expect(status.bindOk).toBe(false);
    expect(status.availablePresets).toEqual([]);
  });

  it('discovers presets, inspects context & firewall, and starts/stops/restarts via cmd.exe /c on Windows', async () => {
    const fx = makeFixtures({
      modelsRequireAuth: true,
      envOverrides: { RUNNER_STRATA_ACCESS: 'lan' },
    });

    const initial = await fx.manager.probeStatus();
    expect(initial.installed).toBe(true);
    expect(initial.state).toBe('stopped');
    expect(initial.preset).toBe('qwen4-lan');
    expect(initial.availablePresets).toEqual(['qwen4-lan']);
    expect(initial.configuredAccess).toBe('lan');
    expect(initial.port).toBe(8080);
    expect(initial.lanAddresses).toEqual(['192.168.20.159']);
    expect(initial.endpoints).toEqual(['http://192.168.20.159:8080']);
    expect(initial.contextTokens).toBe(262144);
    expect(initial.firewallRuleOk).toBe(true);
    expect(initial.autoStartEnabled).toBe(false);

    const startOutcome = await fx.manager.control('start', { reason: 'manual' });
    expect(startOutcome.ok).toBe(true);
    expect(startOutcome.status.state).toBe('running');
    expect(startOutcome.status.bindStatus).toBe('lan');
    expect(startOutcome.status.bindOk).toBe(true);
    expect(startOutcome.status.healthOk).toBe(true);
    expect(startOutcome.status.modelsOk).toBe(true);
    expect(startOutcome.status.modelId).toBe('qwen4-35b-a3b-gsq-rco-iq2_s');

    // Windows .cmd invocation must wrap through cmd.exe /d /s /c
    expect(fx.execCalls.some((c) => c.command === 'cmd.exe' && c.args.includes('--no-tui'))).toBe(
      true,
    );
    // Secret API key must never leak into status or logs
    const serialized = JSON.stringify({ startOutcome, logs: fx.logMessages });
    expect(serialized).not.toContain('sk-strata-secret-test-key');

    const restartOutcome = await fx.manager.control('restart', { reason: 'manual' });
    expect(restartOutcome.ok).toBe(true);
    expect(restartOutcome.status.state).toBe('running');

    const stopOutcome = await fx.manager.control('stop', { reason: 'manual' });
    expect(stopOutcome.ok).toBe(true);
    expect(stopOutcome.status.state).toBe('stopped');
    expect(stopOutcome.status.bindStatus).toBe('not_listening');
  });

  it('refuses to report healthy when bound to 127.0.0.1 only under expectedAccess=lan', async () => {
    const fx = makeFixtures({
      netstatStdout: '  TCP    127.0.0.1:8080         0.0.0.0:0              LISTENING       4242\n',
      loopbackHealthOk: true,
      lanHealthOk: false,
      modelsOk: false,
      envOverrides: { RUNNER_STRATA_ACCESS: 'lan' },
    });

    const status = await fx.manager.probeStatus();
    expect(status.state).toBe('misconfigured');
    expect(status.bindStatus).toBe('loopback_only');
    expect(status.bindOk).toBe(false);
    expect(status.lastError).toMatch(/loopback only/i);

    const startOutcome = await fx.manager.control('start');
    expect(startOutcome.ok).toBe(false);
    expect(startOutcome.status.state).toBe('misconfigured');
    expect(startOutcome.status.bindOk).toBe(false);
  });

  it('emits warnings for context drift, low free RAM, and missing firewall rule, and rejects invalid presets', async () => {
    const fx = makeFixtures({
      firewallOut: 'NONE\n',
      freeMemBytes: 8 * 1024 * 1024 * 1024,
      envOverrides: { RUNNER_STRATA_ACCESS: 'lan' },
      files: {
        'C:\\Users\\chris\\AppData\\Local\\Strata\\install\\strata-qwen4-35b-a3b.json': JSON.stringify({
          model: 'qwen4-35b-a3b-gsq-rco-iq2_s',
          args_written: ['--max-context', '131072'],
        }),
      },
    });

    const status = await fx.manager.probeStatus();
    expect(status.contextTokens).toBe(131072);
    expect(status.expectedContextTokens).toBe(262144);
    expect(status.firewallRuleOk).toBe(false);
    expect(status.warnings.some((w) => w.includes('lower than expected'))).toBe(true);
    expect(status.warnings.some((w) => w.includes('Low free RAM'))).toBe(true);
    expect(status.warnings.some((w) => w.includes('Windows Firewall'))).toBe(true);

    const badPreset = await fx.manager.control('start', { preset: '../evil;rm -rf' });
    expect(badPreset.ok).toBe(false);
    expect(badPreset.error).toMatch(/Invalid Strata preset name/);
  });

  it('persists strata-control.json config and coalesces concurrent start calls', async () => {
    const fx = makeFixtures();

    const updated = await fx.manager.updateConfig({
      autoStartEnabled: true,
      idleStopMinutes: 30,
      preset: 'qwen4-lan',
    });
    expect(updated.ok).toBe(true);
    expect(updated.status.autoStartEnabled).toBe(true);
    expect(updated.status.idleStopMinutes).toBe(30);

    const savedJson = fx.files.get('C:\\AgentMesh\\.state\\strata-control.json');
    expect(savedJson).toBeTruthy();
    expect(JSON.parse(savedJson!)).toEqual({
      autoStartEnabled: true,
      idleStopMinutes: 30,
      preset: 'qwen4-lan',
      model: null,
      contextTokens: null,
    });

    // Concurrent start calls coalesce onto a single CLI launch
    const [a, b] = await Promise.all([
      fx.manager.control('start', { reason: 'auto_start' }),
      fx.manager.control('start', { reason: 'manual' }),
    ]);
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    const launchCalls = fx.execCalls.filter((c) => c.args.includes('--no-tui'));
    expect(launchCalls).toHaveLength(1);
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

    expect(parseListeningSockets('LISTEN 0 128 0.0.0.0:9090 0.0.0.0:*\n', 8080, 'linux')).toEqual({
      listenAddresses: [],
      bindStatus: 'not_listening',
    });
  });

  it('discovers models, persists model/contextTokens overrides, and passes launch flags', async () => {
    const fx = makeFixtures();
    fx.dirs.set('C:\\Users\\chris\\AppData\\Local\\Strata\\install', [
      'strata-qwen4-35b-a3b.json',
      'llama3.json',
    ]);
    fx.files.set(
      'C:\\Users\\chris\\AppData\\Local\\Strata\\install\\llama3.json',
      JSON.stringify({ model_id: 'llama3-70b-q4', max_context: 131072 }),
    );

    const badModel = await fx.manager.updateConfig({ model: 'bad\nmodel' });
    expect(badModel.ok).toBe(false);
    expect(badModel.error).toMatch(/Invalid Strata model name/);

    const badCtx = await fx.manager.updateConfig({ contextTokens: 512 });
    expect(badCtx.ok).toBe(false);
    expect(badCtx.error).toMatch(/Invalid Strata contextTokens/);

    const updated = await fx.manager.updateConfig({
      model: 'llama3-70b-q4',
      contextTokens: 131072,
    });
    expect(updated.ok).toBe(true);
    expect(updated.status.availableModels).toEqual([
      'llama3-70b-q4',
      'qwen4-35b-a3b-gsq-rco-iq2_s',
    ]);
    expect(updated.status.configuredModel).toBe('llama3-70b-q4');
    expect(updated.status.configuredContextTokens).toBe(131072);
    expect(updated.status.expectedContextTokens).toBe(131072);

    const startRes = await fx.manager.control('start', { reason: 'manual' });
    expect(startRes.ok).toBe(true);
    const launchCall = fx.execCalls.find((c) => c.args.includes('--no-tui'));
    expect(launchCall?.args).toEqual([
      '/d',
      '/s',
      '/c',
      'C:\\Users\\chris\\AppData\\Local\\Strata\\terminal\\current\\bin\\strata.cmd',
      'launch',
      '--preset',
      'qwen4-lan',
      '--no-tui',
      '--yes',
      '--model',
      'llama3-70b-q4',
      '--max-context',
      '131072',
    ]);

    const cleared = await fx.manager.updateConfig({ model: null, contextTokens: null });
    expect(cleared.ok).toBe(true);
    expect(cleared.status.configuredModel).toBeNull();
    expect(cleared.status.configuredContextTokens).toBeNull();
  });

  it('prefers live /health max_context over stale install context when running', async () => {
    const fx = makeFixtures({
      netstatStdout: '  TCP    0.0.0.0:8080           0.0.0.0:0              LISTENING       4242\n',
      loopbackHealthOk: true,
      lanHealthOk: true,
      modelsOk: true,
      healthMaxContext: 262144,
      envOverrides: { RUNNER_STRATA_ACCESS: 'lan' },
      files: {
        'C:\\Users\\chris\\AppData\\Local\\Strata\\install\\strata-qwen4-35b-a3b.json':
          JSON.stringify({
            model: 'qwen4-35b-a3b-gsq-rco-iq2_s',
            args_written: ['--max-context', '131072'],
          }),
      },
    });

    const status = await fx.manager.getStatus();
    expect(status.state).toBe('running');
    expect(status.contextTokens).toBe(262144);
  });
});
