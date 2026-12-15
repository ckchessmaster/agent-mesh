import { randomUUID } from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { StrataInstallJobStatus } from '@agentmesh/shared';
import { execInProcessGroup, type ExecInProcessGroupResult } from '../process/kill-tree.js';

export type BootstrapExecFn = (
  command: string,
  args: readonly string[],
  options?: { timeoutMs?: number; cwd?: string; env?: NodeJS.ProcessEnv },
) => Promise<ExecInProcessGroupResult>;

export interface PolyStrataBootstrapOptions {
  polystrataDir: string;
  repoUrl: string;
  repoRef: string;
  stateRoot?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  execImpl?: BootstrapExecFn;
  fileExistsImpl?: (filePath: string) => Promise<boolean>;
  readDirImpl?: (dirPath: string) => Promise<string[]>;
  mkdirImpl?: (dirPath: string) => Promise<void>;
  fetchImpl?: typeof fetch;
  writeBinaryFileImpl?: (filePath: string, data: Uint8Array) => Promise<void>;
  nowImpl?: () => Date;
}

const PYTHON_312_WINDOWS_INSTALLER_URL =
  'https://www.python.org/ftp/python/3.12.10/python-3.12.10-amd64.exe';

function defaultExec(
  command: string,
  args: readonly string[],
  options: { timeoutMs?: number; cwd?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<ExecInProcessGroupResult> {
  return execInProcessGroup(command, args, {
    timeoutMs: options.timeoutMs ?? 120_000,
    cwd: options.cwd,
    env: options.env,
    graceMs: 2_000,
  });
}

async function defaultFileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath, fsSync.constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function summarizeFailure(res: ExecInProcessGroupResult, fallback: string): string {
  const combined = `${res.stderr}\n${res.stdout}`.trim();
  const lines = combined
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(-3)
    .join(' | ');
  if (lines) return lines.slice(0, 320);
  if (res.timedOut) return `${fallback} (timed out)`;
  return `${fallback} (exit code ${res.exitCode})`;
}

export function isPython310OrNewer(versionOutput: string): boolean {
  const match = /(\d+)\.(\d+)/.exec(versionOutput);
  if (!match) return false;
  const major = Number.parseInt(match[1]!, 10);
  const minor = Number.parseInt(match[2]!, 10);
  return major > 3 || (major === 3 && minor >= 10);
}

/**
 * Bootstraps and updates an AgentMesh-managed `simplexai-labs/PolyStrata`
 * checkout and private `terminal/.venv` inside `polystrataDir`.
 */
export class PolyStrataBootstrap {
  private readonly polystrataDir: string;
  private readonly repoUrl: string;
  private readonly repoRef: string;
  private readonly stateRoot: string;
  private readonly platform: NodeJS.Platform;
  private readonly env: NodeJS.ProcessEnv;
  private readonly execImpl: BootstrapExecFn;
  private readonly fileExistsImpl: (filePath: string) => Promise<boolean>;
  private readonly readDirImpl: (dirPath: string) => Promise<string[]>;
  private readonly mkdirImpl: (dirPath: string) => Promise<void>;
  private readonly fetchImpl: typeof fetch;
  private readonly writeBinaryFileImpl: (filePath: string, data: Uint8Array) => Promise<void>;
  private readonly nowImpl: () => Date;

  private cachedVersion: string | null | undefined = undefined;

  constructor(options: PolyStrataBootstrapOptions) {
    this.polystrataDir = options.polystrataDir;
    this.repoUrl = options.repoUrl;
    this.repoRef = options.repoRef;
    this.platform = options.platform ?? process.platform;
    this.stateRoot = options.stateRoot ?? this.pathApi.dirname(options.polystrataDir);
    this.env = options.env ?? process.env;
    this.execImpl = options.execImpl ?? defaultExec;
    this.fileExistsImpl = options.fileExistsImpl ?? defaultFileExists;
    this.readDirImpl = options.readDirImpl ?? ((dirPath: string) => fs.readdir(dirPath));
    this.mkdirImpl =
      options.mkdirImpl ?? (async (dirPath: string) => { await fs.mkdir(dirPath, { recursive: true }); });
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.writeBinaryFileImpl =
      options.writeBinaryFileImpl ??
      (async (filePath: string, data: Uint8Array) => {
        await fs.mkdir(path.dirname(filePath), { recursive: true });
        await fs.writeFile(filePath, data);
      });
    this.nowImpl = options.nowImpl ?? (() => new Date());
  }

  private get pathApi(): typeof path.posix {
    return this.platform === 'win32' ? path.win32 : path.posix;
  }

  get terminalDir(): string {
    return this.pathApi.join(this.polystrataDir, 'terminal');
  }

  get setupPyPath(): string {
    return this.pathApi.join(this.terminalDir, 'setup.py');
  }

  get serverPyPath(): string {
    return this.pathApi.join(this.terminalDir, 'serve', 'server.py');
  }

  get venvDir(): string {
    return this.pathApi.join(this.terminalDir, '.venv');
  }

  get pythonEnv(): NodeJS.ProcessEnv {
    return {
      ...this.env,
      PYTHONUTF8: '1',
      PYTHONIOENCODING: 'utf-8',
      PYTHONUNBUFFERED: '1',
    };
  }

  async resolveVenvPython(): Promise<string | null> {
    const candidates =
      this.platform === 'win32'
        ? [
            this.pathApi.join(this.terminalDir, 'python', 'python.exe'),
            this.pathApi.join(this.venvDir, 'Scripts', 'python.exe'),
          ]
        : [
            this.pathApi.join(this.terminalDir, 'python', 'bin', 'python3'),
            this.pathApi.join(this.venvDir, 'bin', 'python'),
            this.pathApi.join(this.venvDir, 'bin', 'python3'),
          ];
    for (const candidate of candidates) {
      if (await this.fileExistsImpl(candidate)) {
        return candidate;
      }
    }
    return null;
  }

  async isBootstrapped(): Promise<boolean> {
    const [hasSetup, hasServer, venvPython] = await Promise.all([
      this.fileExistsImpl(this.setupPyPath),
      this.fileExistsImpl(this.serverPyPath),
      this.resolveVenvPython(),
    ]);
    return hasSetup && hasServer && venvPython !== null;
  }

  clearVersionCache(): void {
    this.cachedVersion = undefined;
  }

  async getRuntimeVersion(force = false): Promise<string | null> {
    if (!force && this.cachedVersion !== undefined) {
      return this.cachedVersion;
    }
    if (!(await this.fileExistsImpl(this.setupPyPath))) {
      this.cachedVersion = null;
      return null;
    }
    try {
      const desc = await this.execImpl(
        'git',
        ['-C', this.polystrataDir, 'describe', '--tags', '--always'],
        { timeoutMs: 5_000 },
      );
      if (desc.exitCode === 0 && !desc.timedOut && desc.stdout.trim()) {
        this.cachedVersion = desc.stdout.trim().split(/\r?\n/)[0] ?? null;
        return this.cachedVersion;
      }
      const rev = await this.execImpl(
        'git',
        ['-C', this.polystrataDir, 'rev-parse', '--short', 'HEAD'],
        { timeoutMs: 5_000 },
      );
      if (rev.exitCode === 0 && !rev.timedOut && rev.stdout.trim()) {
        this.cachedVersion = rev.stdout.trim().split(/\r?\n/)[0] ?? null;
        return this.cachedVersion;
      }
    } catch {
      // git unavailable
    }
    this.cachedVersion = null;
    return null;
  }

  private async findSystemPython(): Promise<{ cmd: string; prefixArgs: string[] } | null> {
    const candidates: Array<{ cmd: string; prefixArgs: string[] }> = [];
    if (this.platform === 'win32') {
      candidates.push({ cmd: 'py', prefixArgs: ['-3'] });
      const localAppData =
        this.env.LOCALAPPDATA ??
        (this.env.USERPROFILE ? this.pathApi.join(this.env.USERPROFILE, 'AppData', 'Local') : undefined);
      if (localAppData) {
        for (const ver of ['Python313', 'Python312', 'Python311', 'Python310']) {
          candidates.push({
            cmd: this.pathApi.join(localAppData, 'Programs', 'Python', ver, 'python.exe'),
            prefixArgs: [],
          });
        }
      }
      candidates.push({ cmd: 'python', prefixArgs: [] }, { cmd: 'python3', prefixArgs: [] });
    } else {
      candidates.push(
        { cmd: 'python3', prefixArgs: [] },
        { cmd: 'python3.12', prefixArgs: [] },
        { cmd: 'python3.11', prefixArgs: [] },
        { cmd: 'python3.10', prefixArgs: [] },
        { cmd: 'python', prefixArgs: [] },
      );
    }

    for (const candidate of candidates) {
      try {
        const res = await this.execImpl(
          candidate.cmd,
          [...candidate.prefixArgs, '--version'],
          { timeoutMs: 5_000, env: this.pythonEnv },
        );
        if (res.exitCode === 0 && !res.timedOut) {
          const out = `${res.stdout}\n${res.stderr}`.trim();
          if (isPython310OrNewer(out)) {
            return candidate;
          }
        }
      } catch {
        // try next candidate
      }
    }
    return null;
  }

  private async installWindowsPython312(): Promise<boolean> {
    // 1. Try per-user winget install (mirrors PolyStrata START-HERE.bat)
    try {
      const wingetRes = await this.execImpl(
        'winget',
        [
          'install',
          '-e',
          '--id',
          'Python.Python.3.12',
          '--scope',
          'user',
          '--silent',
          '--accept-package-agreements',
          '--accept-source-agreements',
        ],
        { timeoutMs: 180_000 },
      );
      if (wingetRes.exitCode === 0 && !wingetRes.timedOut) {
        return true;
      }
    } catch {
      // winget unavailable; fall back to direct python.org installer
    }

    // 2. Fallback: download python-3.12.10-amd64.exe and run /quiet per-user install
    try {
      const response = await this.fetchImpl(PYTHON_312_WINDOWS_INSTALLER_URL);
      if (!response.ok) return false;
      const buf = new Uint8Array(await response.arrayBuffer());
      const installerPath = this.pathApi.join(
        this.stateRoot || os.tmpdir(),
        'python-3.12.10-amd64.exe',
      );
      await this.writeBinaryFileImpl(installerPath, buf);
      const installRes = await this.execImpl(
        installerPath,
        ['/quiet', 'InstallAllUsers=0', 'PrependPath=1', 'Include_test=0'],
        { timeoutMs: 180_000 },
      );
      return installRes.exitCode === 0 && !installRes.timedOut;
    } catch {
      return false;
    }
  }

  private async ensureVenv(
    sysPython: { cmd: string; prefixArgs: string[] },
  ): Promise<string> {
    let venvPython = await this.resolveVenvPython();
    if (venvPython) {
      const pipCheck = await this.execImpl(
        venvPython,
        ['-m', 'pip', '--version'],
        { timeoutMs: 10_000, env: this.pythonEnv },
      ).catch(() => null);
      if (pipCheck && pipCheck.exitCode === 0 && !pipCheck.timedOut) {
        return venvPython;
      }
    }

    const createRes = await this.execImpl(
      sysPython.cmd,
      [...sysPython.prefixArgs, '-m', 'venv', '--clear', this.venvDir],
      { timeoutMs: 120_000, cwd: this.terminalDir, env: this.pythonEnv },
    );
    if (createRes.exitCode !== 0 || createRes.timedOut) {
      throw new Error(summarizeFailure(createRes, 'Failed to create PolyStrata Python venv'));
    }

    venvPython = await this.resolveVenvPython();
    if (!venvPython) {
      throw new Error(`PolyStrata venv created at ${this.venvDir} but Python binary was not found`);
    }

    // Ensure pip is functional inside the venv
    const pipCheck = await this.execImpl(
      venvPython,
      ['-m', 'pip', '--version'],
      { timeoutMs: 10_000, env: this.pythonEnv },
    ).catch(() => null);
    if (!pipCheck || pipCheck.exitCode !== 0) {
      await this.execImpl(
        venvPython,
        ['-m', 'ensurepip', '--upgrade'],
        { timeoutMs: 60_000, env: this.pythonEnv },
      ).catch(() => undefined);
    }

    return venvPython;
  }

  private emitJobUpdate(
    job: StrataInstallJobStatus,
    patch: Partial<StrataInstallJobStatus>,
    onProgress?: (job: StrataInstallJobStatus) => void,
  ): StrataInstallJobStatus {
    const updated: StrataInstallJobStatus = {
      ...job,
      ...patch,
      updatedAt: this.nowImpl().toISOString(),
    };
    onProgress?.(updated);
    return updated;
  }

  /**
   * Clones `simplexai-labs/PolyStrata` (shallow) and creates `terminal/.venv`.
   */
  async bootstrap(
    onProgress?: (job: StrataInstallJobStatus) => void,
  ): Promise<{ runtimeVersion: string | null; venvPython: string }> {
    const startedAt = this.nowImpl().toISOString();
    let job: StrataInstallJobStatus = {
      jobId: randomUUID(),
      kind: 'bootstrap',
      state: 'running',
      step: 'clone',
      stepTitle: 'Cloning PolyStrata repository',
      message: `Cloning ${this.repoUrl} (${this.repoRef})…`,
      startedAt,
      updatedAt: startedAt,
    };
    onProgress?.(job);

    try {
      const hasSetup = await this.fileExistsImpl(this.setupPyPath);
      if (!hasSetup) {
        await this.mkdirImpl(this.pathApi.dirname(this.polystrataDir));
        const cloneRes = await this.execImpl(
          'git',
          ['clone', '--depth', '1', '--branch', this.repoRef, this.repoUrl, this.polystrataDir],
          { timeoutMs: 180_000 },
        );
        if (cloneRes.exitCode !== 0 || cloneRes.timedOut) {
          throw new Error(summarizeFailure(cloneRes, 'Failed to clone PolyStrata repository'));
        }
      }

      job = this.emitJobUpdate(
        job,
        {
          step: 'python',
          stepTitle: 'Checking Python 3.10+ runtime',
          message: 'Locating Python 3.10+ runtime…',
        },
        onProgress,
      );

      let sysPython = await this.findSystemPython();
      if (!sysPython && this.platform === 'win32') {
        job = this.emitJobUpdate(
          job,
          {
            step: 'python_install',
            stepTitle: 'Installing Python 3.12',
            message: 'Installing Python 3.12 via winget / python.org…',
          },
          onProgress,
        );
        const installed = await this.installWindowsPython312();
        if (installed) {
          sysPython = await this.findSystemPython();
        }
      }
      if (!sysPython) {
        throw new Error(
          'Python 3.10+ is required for PolyStrata and was not found on PATH.',
        );
      }

      job = this.emitJobUpdate(
        job,
        {
          step: 'venv',
          stepTitle: 'Creating PolyStrata virtual environment',
          message: `Setting up ${this.venvDir}…`,
        },
        onProgress,
      );

      const venvPython = await this.ensureVenv(sysPython);
      this.clearVersionCache();
      const runtimeVersion = await this.getRuntimeVersion(true);

      this.emitJobUpdate(
        job,
        {
          state: 'completed',
          step: 'done',
          stepTitle: 'PolyStrata ready',
          message: runtimeVersion
            ? `PolyStrata (${runtimeVersion}) is ready.`
            : 'PolyStrata is ready.',
        },
        onProgress,
      );

      return { runtimeVersion, venvPython };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.emitJobUpdate(
        job,
        {
          state: 'failed',
          error: msg,
          message: msg,
        },
        onProgress,
      );
      throw err;
    }
  }

  /**
   * Updates the PolyStrata git checkout and refreshes engine binaries if models are installed.
   */
  async update(
    onProgress?: (job: StrataInstallJobStatus) => void,
  ): Promise<{ runtimeVersion: string | null }> {
    const startedAt = this.nowImpl().toISOString();
    let job: StrataInstallJobStatus = {
      jobId: randomUUID(),
      kind: 'update',
      state: 'running',
      step: 'git_pull',
      stepTitle: 'Updating PolyStrata repository',
      message: `Fetching ${this.repoRef} from ${this.repoUrl}…`,
      startedAt,
      updatedAt: startedAt,
    };
    onProgress?.(job);

    try {
      if (!(await this.fileExistsImpl(this.setupPyPath))) {
        const res = await this.bootstrap(onProgress);
        return { runtimeVersion: res.runtimeVersion };
      }

      const fetchRes = await this.execImpl(
        'git',
        ['-C', this.polystrataDir, 'fetch', '--depth', '1', 'origin', this.repoRef],
        { timeoutMs: 120_000 },
      );
      if (fetchRes.exitCode !== 0 || fetchRes.timedOut) {
        throw new Error(summarizeFailure(fetchRes, 'Failed to fetch PolyStrata updates'));
      }

      const resetRes = await this.execImpl(
        'git',
        ['-C', this.polystrataDir, 'reset', '--hard', 'FETCH_HEAD'],
        { timeoutMs: 30_000 },
      );
      if (resetRes.exitCode !== 0 || resetRes.timedOut) {
        throw new Error(summarizeFailure(resetRes, 'Failed to apply PolyStrata update'));
      }

      this.clearVersionCache();
      const runtimeVersion = await this.getRuntimeVersion(true);

      let hasModels = false;
      try {
        const entries = await this.readDirImpl(this.terminalDir);
        hasModels = entries.some(
          (entry) =>
            entry.startsWith('strata-') &&
            entry.endsWith('.json') &&
            !entry.endsWith('.shared-settings.json') &&
            !entry.endsWith('.bak'),
        );
      } catch {
        hasModels = false;
      }

      if (hasModels) {
        const venvPython = await this.resolveVenvPython();
        if (venvPython) {
          job = this.emitJobUpdate(
            job,
            {
              step: 'engine_update',
              stepTitle: 'Updating PolyStrata engine binaries',
              message: 'Refreshing engine binaries via setup.py --update…',
            },
            onProgress,
          );
          const updateRes = await this.execImpl(
            venvPython,
            [this.setupPyPath, '--update', '--yes', '--no-start', '--output', 'jsonl'],
            { timeoutMs: 300_000, cwd: this.terminalDir, env: this.pythonEnv },
          );
          if (updateRes.exitCode !== 0 || updateRes.timedOut) {
            throw new Error(summarizeFailure(updateRes, 'PolyStrata engine update failed'));
          }
        }
      }

      this.emitJobUpdate(
        job,
        {
          state: 'completed',
          step: 'done',
          stepTitle: 'PolyStrata updated',
          message: runtimeVersion
            ? `Updated PolyStrata to ${runtimeVersion}.`
            : 'Updated PolyStrata.',
        },
        onProgress,
      );

      return { runtimeVersion };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.emitJobUpdate(
        job,
        {
          state: 'failed',
          error: msg,
          message: msg,
        },
        onProgress,
      );
      throw err;
    }
  }
}
