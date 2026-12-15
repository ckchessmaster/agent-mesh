import { describe, expect, it } from 'vitest';
import { PolyStrataBootstrap, isPython310OrNewer } from './polystrata-bootstrap.js';

describe('PolyStrataBootstrap', () => {
  it('checks Python >= 3.10 version strings', () => {
    expect(isPython310OrNewer('Python 3.12.10')).toBe(true);
    expect(isPython310OrNewer('Python 3.10.0')).toBe(true);
    expect(isPython310OrNewer('Python 3.9.18')).toBe(false);
    expect(isPython310OrNewer('Python 2.7.18')).toBe(false);
  });

  it('bootstraps repo, detects Python, creates venv, and reads runtime version', async () => {
    const files = new Set<string>();
    const dirs = new Map<string, string[]>();
    const execCalls: Array<{ command: string; args: readonly string[] }> = [];
    const progressEvents: string[] = [];

    const bootstrap = new PolyStrataBootstrap({
      polystrataDir: '/state/polystrata',
      repoUrl: 'https://github.com/simplexai-labs/PolyStrata.git',
      repoRef: 'main',
      stateRoot: '/state',
      platform: 'linux',
      fileExistsImpl: async (p) => files.has(p),
      readDirImpl: async (d) => dirs.get(d) ?? [],
      mkdirImpl: async () => undefined,
      execImpl: async (command, args) => {
        execCalls.push({ command, args });
        if (command === 'git' && args[0] === 'clone') {
          files.add('/state/polystrata/terminal/setup.py');
          files.add('/state/polystrata/terminal/serve/server.py');
          return { exitCode: 0, signal: null, stdout: '', stderr: '', timedOut: false, aborted: false };
        }
        if (command === 'python3' && args.includes('--version')) {
          return { exitCode: 0, signal: null, stdout: 'Python 3.12.4\n', stderr: '', timedOut: false, aborted: false };
        }
        if (command === 'python3' && args.includes('venv')) {
          files.add('/state/polystrata/terminal/.venv/bin/python');
          return { exitCode: 0, signal: null, stdout: '', stderr: '', timedOut: false, aborted: false };
        }
        if (command.endsWith('/bin/python') && args.includes('pip')) {
          return { exitCode: 0, signal: null, stdout: 'pip 24.0', stderr: '', timedOut: false, aborted: false };
        }
        if (command === 'git' && args.includes('describe')) {
          return { exitCode: 0, signal: null, stdout: 'v0.5.0-3-gabc1234\n', stderr: '', timedOut: false, aborted: false };
        }
        if (command === 'git' && args.includes('fetch')) {
          return { exitCode: 0, signal: null, stdout: '', stderr: '', timedOut: false, aborted: false };
        }
        if (command === 'git' && args.includes('reset')) {
          return { exitCode: 0, signal: null, stdout: '', stderr: '', timedOut: false, aborted: false };
        }
        if (args.includes('--update')) {
          return { exitCode: 0, signal: null, stdout: '{"type":"done","exit_code":0}\n', stderr: '', timedOut: false, aborted: false };
        }
        return { exitCode: 1, signal: null, stdout: '', stderr: 'unexpected', timedOut: false, aborted: false };
      },
    });

    expect(await bootstrap.isBootstrapped()).toBe(false);

    const res = await bootstrap.bootstrap((job) => {
      progressEvents.push(`${job.state}:${job.step ?? ''}`);
    });
    expect(res.runtimeVersion).toBe('v0.5.0-3-gabc1234');
    expect(res.venvPython).toBe('/state/polystrata/terminal/.venv/bin/python');
    expect(await bootstrap.isBootstrapped()).toBe(true);
    expect(progressEvents).toContain('running:clone');
    expect(progressEvents).toContain('completed:done');

    // Update pulls git and runs setup.py --update when models exist
    dirs.set('/state/polystrata/terminal', ['strata-qwen36.json']);
    const upd = await bootstrap.update();
    expect(upd.runtimeVersion).toBe('v0.5.0-3-gabc1234');
    expect(execCalls.some((c) => c.args.includes('--update'))).toBe(true);
  });

  it('auto-installs Python 3.12 on Windows when missing', async () => {
    const files = new Set<string>([
      'C:\\state\\polystrata\\terminal\\setup.py',
      'C:\\state\\polystrata\\terminal\\serve\\server.py',
    ]);
    let pythonInstalled = false;
    const execCalls: string[] = [];

    const bootstrap = new PolyStrataBootstrap({
      polystrataDir: 'C:\\state\\polystrata',
      repoUrl: 'https://github.com/simplexai-labs/PolyStrata.git',
      repoRef: 'main',
      stateRoot: 'C:\\state',
      platform: 'win32',
      env: { LOCALAPPDATA: 'C:\\Users\\chris\\AppData\\Local' },
      fileExistsImpl: async (p) => files.has(p),
      mkdirImpl: async () => undefined,
      execImpl: async (command, args) => {
        execCalls.push(`${command} ${args.join(' ')}`);
        if (command === 'winget') {
          pythonInstalled = true;
          return { exitCode: 0, signal: null, stdout: 'Installed', stderr: '', timedOut: false, aborted: false };
        }
        if (args.includes('--version') && !args.includes('pip')) {
          return pythonInstalled
            ? { exitCode: 0, signal: null, stdout: 'Python 3.12.10', stderr: '', timedOut: false, aborted: false }
            : { exitCode: 1, signal: null, stdout: '', stderr: 'not found', timedOut: false, aborted: false };
        }
        if (args.includes('venv')) {
          files.add('C:\\state\\polystrata\\terminal\\.venv\\Scripts\\python.exe');
          return { exitCode: 0, signal: null, stdout: '', stderr: '', timedOut: false, aborted: false };
        }
        if (args.includes('pip')) {
          return { exitCode: 0, signal: null, stdout: 'pip 24.0', stderr: '', timedOut: false, aborted: false };
        }
        if (command === 'git') {
          return { exitCode: 0, signal: null, stdout: 'main-123\n', stderr: '', timedOut: false, aborted: false };
        }
        return { exitCode: 1, signal: null, stdout: '', stderr: 'unexpected', timedOut: false, aborted: false };
      },
    });

    const res = await bootstrap.bootstrap();
    expect(res.venvPython).toBe('C:\\state\\polystrata\\terminal\\.venv\\Scripts\\python.exe');
    expect(execCalls.some((c) => c.startsWith('winget install'))).toBe(true);
  });

  it('resolves STRATA_POLY_PREBUILT_URL for tagged prereleases and sets CUDAFLAGS on Windows', async () => {
    const files = new Set<string>([
      'C:\\state\\polystrata\\.git',
      'C:\\state\\polystrata\\terminal\\setup.py',
      'C:\\state\\polystrata\\terminal\\.venv\\Scripts\\python.exe',
    ]);
    const fetchedUrls: string[] = [];

    const bootstrap = new PolyStrataBootstrap({
      polystrataDir: 'C:\\state\\polystrata',
      repoUrl: 'https://github.com/simplexai-labs/PolyStrata.git',
      repoRef: 'main',
      stateRoot: 'C:\\state',
      platform: 'win32',
      env: {},
      fileExistsImpl: async (p) => files.has(p),
      execImpl: async (command, args) => {
        if (command.endsWith('python.exe') && args.includes('-c')) {
          return {
            exitCode: 0,
            signal: null,
            stdout: 'strata-poly-windows-x64-4c9df3ee50f7b7fb.zip\n',
            stderr: '',
            timedOut: false,
            aborted: false,
          };
        }
        if (command === 'git' && args.includes('describe')) {
          return {
            exitCode: 0,
            signal: null,
            stdout: 'v0.2.20-poly.15-rc.1\n',
            stderr: '',
            timedOut: false,
            aborted: false,
          };
        }
        return { exitCode: 1, signal: null, stdout: '', stderr: 'unexpected', timedOut: false, aborted: false };
      },
      fetchImpl: (async (url: string | URL | Request) => {
        const u = String(url);
        fetchedUrls.push(u);
        return new Response(null, { status: 200 });
      }) as typeof fetch,
    });

    const setupEnv = await bootstrap.resolveSetupEnv();
    expect(setupEnv.CUDAFLAGS).toBe('-allow-unsupported-compiler');
    expect(setupEnv.STRATA_POLY_PREBUILT_URL).toBe(
      'https://github.com/simplexai-labs/PolyStrata/releases/download/v0.2.20-poly.15-rc.1/',
    );
    expect(fetchedUrls).toEqual([
      'https://github.com/simplexai-labs/PolyStrata/releases/download/v0.2.20-poly.15-rc.1/strata-poly-windows-x64-4c9df3ee50f7b7fb.zip',
    ]);
  });

  it('resolves latest release tag when repoRef is latest and falls back to main on API error', async () => {
    const execCalls: Array<{ command: string; args: readonly string[] }> = [];
    const files = new Set<string>();

    const bootstrapLatest = new PolyStrataBootstrap({
      polystrataDir: '/state/polystrata',
      repoUrl: 'https://github.com/simplexai-labs/PolyStrata.git',
      repoRef: 'latest',
      stateRoot: '/state',
      platform: 'linux',
      fileExistsImpl: async (p) => files.has(p),
      mkdirImpl: async () => undefined,
      fetchImpl: (async (url: string | URL | Request) => {
        if (String(url).endsWith('/releases/latest')) {
          return new Response(JSON.stringify({ tag_name: 'v0.2.20-poly.15' }), { status: 200 });
        }
        return new Response(null, { status: 404 });
      }) as typeof fetch,
      execImpl: async (command, args) => {
        execCalls.push({ command, args });
        if (command === 'git' && args[0] === 'clone') {
          files.add('/state/polystrata/terminal/setup.py');
          files.add('/state/polystrata/terminal/serve/server.py');
          return { exitCode: 0, signal: null, stdout: '', stderr: '', timedOut: false, aborted: false };
        }
        if (command === 'python3' && args.includes('--version')) {
          return { exitCode: 0, signal: null, stdout: 'Python 3.12.4\n', stderr: '', timedOut: false, aborted: false };
        }
        if (command === 'python3' && args.includes('venv')) {
          files.add('/state/polystrata/terminal/.venv/bin/python');
          return { exitCode: 0, signal: null, stdout: '', stderr: '', timedOut: false, aborted: false };
        }
        if (command.endsWith('/bin/python') && args.includes('pip')) {
          return { exitCode: 0, signal: null, stdout: 'pip 24.0', stderr: '', timedOut: false, aborted: false };
        }
        if (command === 'git' && args.includes('describe')) {
          return { exitCode: 0, signal: null, stdout: 'v0.2.20-poly.15\n', stderr: '', timedOut: false, aborted: false };
        }
        if (command === 'git' && (args.includes('fetch') || args.includes('reset'))) {
          return { exitCode: 0, signal: null, stdout: '', stderr: '', timedOut: false, aborted: false };
        }
        return { exitCode: 1, signal: null, stdout: '', stderr: 'unexpected', timedOut: false, aborted: false };
      },
    });

    await bootstrapLatest.bootstrap();
    const cloneCall = execCalls.find((c) => c.command === 'git' && c.args[0] === 'clone');
    expect(cloneCall?.args).toContain('v0.2.20-poly.15');

    await bootstrapLatest.update();
    const fetchCall = execCalls.find((c) => c.command === 'git' && c.args.includes('fetch'));
    expect(fetchCall?.args).toContain('v0.2.20-poly.15');

    const bootstrapFallback = new PolyStrataBootstrap({
      polystrataDir: '/state/polystrata',
      repoUrl: 'https://github.com/simplexai-labs/PolyStrata.git',
      repoRef: 'latest',
      stateRoot: '/state',
      platform: 'linux',
      fetchImpl: (async () => {
        throw new Error('network down');
      }) as typeof fetch,
    });
    expect(await bootstrapFallback.resolveCheckoutRef()).toBe('main');
  });
});
