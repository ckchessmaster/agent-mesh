import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { HarnessType } from '@agentmesh/shared';
import { execInProcessGroup } from '../process/kill-tree.js';
import {
  clearWindowsRegistryPathCache,
  findExecutableInPath,
  hydrateProcessPathFromWindowsRegistry,
  type FindExecutableInPathOptions,
} from '../process/path-resolver.js';
import type { ExecFileFn, ExecFileResult } from './cli-discovery.js';

export type HarnessInstallMethod = 'npm' | 'native' | 'winget' | 'unknown';

export type FindExecutableFn = (
  binaryName: string,
  options?: FindExecutableInPathOptions,
) => Promise<string | null>;

export interface InstallFailureClassification {
  unreachable: boolean;
  reason?: string;
}

export interface InstallHarnessOptions {
  harness: HarnessType;
  action: 'install' | 'update';
  existingBinaryPath?: string | null;
  versionPin?: string | null;
  platform?: NodeJS.Platform;
  homeDir?: string;
  baseEnv?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  execFileImpl?: ExecFileFn;
  findExecutableImpl?: FindExecutableFn;
  checkWritableDirImpl?: (dir: string) => Promise<boolean>;
  realpathSyncImpl?: (filePath: string) => string;
}

export interface InstallHarnessResult {
  ok: boolean;
  upToDate?: boolean;
  unreachable?: boolean;
  method: HarnessInstallMethod;
  exitCode: number;
  output: string;
  error?: string;
}

const ANSI_ESCAPE_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;
const SAFE_VERSION_PIN_RE = /^[a-zA-Z0-9][a-zA-Z0-9._+-]*$/;
const MAX_OUTPUT_CHARS = 4000;

const NETWORK_ERROR_CODES = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ECONNRESET',
  'ECONNABORTED',
  'ETIMEDOUT',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'EPIPE',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
]);

const CURL_NETWORK_EXIT_CODES = new Set([6, 7, 28, 35, 52, 56, 60]);

const UNREACHABLE_TEXT_PATTERNS: readonly { re: RegExp; label: string }[] = [
  {
    re: /\b(?:ENOTFOUND|EAI_AGAIN|getaddrinfo|NameResolutionFailure|Could not resolve host|The remote name could not be resolved|No such host is known)\b/i,
    label: 'DNS lookup failed',
  },
  {
    re: /\b(?:ECONNREFUSED|ECONNRESET|ECONNABORTED|ENETUNREACH|EHOSTUNREACH|Unable to connect to the remote server|Failed to connect to|network is unreachable|No network connectivity|InternetOpenUrl failed)\b/i,
    label: 'Network connection failed',
  },
  {
    re: /\b(?:ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|connection timed out|operation timed out|timed out after)\b/i,
    label: 'Network request timed out',
  },
  {
    re: /\b(?:SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE|CERT_HAS_EXPIRED|certificate verify failed|SSL certificate problem|Could not establish trust relationship for the SSL\/TLS secure channel)\b/i,
    label: 'TLS/SSL verification failed',
  },
  {
    re: /curl:\s*\((?:6|7|28|35|52|56|60)\)/i,
    label: 'Remote host unreachable',
  },
  {
    re: /\b(?:fetch failed|socket hang up|network error)\b/i,
    label: 'Network error',
  },
];

const WINGET_UP_TO_DATE_EXIT_CODES = new Set([
  0x8a15002b, // unsigned
  -1978335189, // signed 0x8A15002B: NO_APPLICABLE_INSTALLER / no upgrade found
  0x8a150014,
  -1978335212,
]);

function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, '');
}

function truncateOutput(stdout: string, stderr: string): string {
  const combined = stripAnsi(`${stdout}${stderr ? `\n${stderr}` : ''}`).trim();
  return combined.length > MAX_OUTPUT_CHARS
    ? combined.slice(combined.length - MAX_OUTPUT_CHARS)
    : combined;
}

function sanitizeVersionPin(pin: string | null | undefined): string | null {
  const trimmed = pin?.trim();
  if (!trimmed) return null;
  if (!SAFE_VERSION_PIN_RE.test(trimmed)) {
    throw new Error(`Invalid harness version pin "${trimmed}"`);
  }
  return trimmed;
}

async function runExecInProcessGroup(
  command: string,
  args: readonly string[],
  options: { env?: NodeJS.ProcessEnv; timeoutMs?: number; cwd?: string },
): Promise<ExecFileResult> {
  try {
    const res = await execInProcessGroup(command, args, {
      env: options.env,
      timeoutMs: options.timeoutMs,
      cwd: options.cwd,
      graceMs: 2_000,
    });
    return {
      exitCode: res.exitCode,
      stdout: res.stdout,
      stderr: res.stderr,
    };
  } catch (err) {
    const errno = err as NodeJS.ErrnoException;
    return {
      exitCode: 127,
      stdout: '',
      stderr: err instanceof Error ? err.message : String(err),
      errorCode: errno?.code,
    };
  }
}

async function defaultCheckWritableDir(dir: string): Promise<boolean> {
  try {
    await fs.access(dir, fsSync.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Classifies an installer/updater failure to distinguish private-network, VPN,
 * DNS, or TLS reachability errors from real script/packaging errors.
 */
export function classifyInstallFailure(
  exitCode: number,
  stdout: string,
  stderr: string,
  errorCode?: string,
): InstallFailureClassification {
  if (errorCode && NETWORK_ERROR_CODES.has(errorCode.toUpperCase())) {
    return { unreachable: true, reason: `Network error (${errorCode})` };
  }

  const combined = stripAnsi(`${stdout}\n${stderr}`);
  for (const { re, label } of UNREACHABLE_TEXT_PATTERNS) {
    if (re.test(combined)) {
      return { unreachable: true, reason: label };
    }
  }

  if (
    CURL_NETWORK_EXIT_CODES.has(exitCode) &&
    /\b(?:curl|resolve|connect|ssl|tls|timeout|host|remote)\b/i.test(combined)
  ) {
    return { unreachable: true, reason: `Network transfer failed (exit ${exitCode})` };
  }

  return { unreachable: false };
}

/**
 * Infers how an existing CLI binary was installed so updates target the same
 * package manager / location instead of creating shadowed duplicates.
 * Resolves symlinks (e.g. `/usr/local/bin/claude -> ../lib/node_modules/...`)
 * so npm-installed global CLIs are recognized on POSIX.
 */
export function detectExistingInstallMethod(
  _harness: HarnessType,
  existingBinaryPath?: string | null,
  platform: NodeJS.Platform = process.platform,
  realpathSyncImpl: (filePath: string) => string = fsSync.realpathSync,
): HarnessInstallMethod {
  const raw = existingBinaryPath?.trim();
  if (!raw) return 'unknown';

  const candidates = [raw];
  try {
    const resolved = realpathSyncImpl(raw);
    if (resolved && resolved !== raw) {
      candidates.push(resolved);
    }
  } catch {
    // Path may not exist on disk (e.g. synthetic test paths); inspect raw path.
  }

  for (const candidate of candidates) {
    const normalized = candidate.replace(/\\/g, '/').toLowerCase();
    if (
      normalized.includes('/node_modules/') ||
      normalized.includes('/appdata/roaming/npm/') ||
      normalized.includes('/.npm-global/')
    ) {
      return 'npm';
    }
  }

  if (platform === 'win32') {
    for (const candidate of candidates) {
      const normalized = candidate.replace(/\\/g, '/').toLowerCase();
      if (normalized.includes('/microsoft/winget/') || normalized.includes('/windowsapps/')) {
        return 'winget';
      }
    }
  }

  return 'native';
}

function findPathKey(env: NodeJS.ProcessEnv): string {
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === 'PATH') return key;
  }
  return 'PATH';
}

function buildInstallerEnv(
  baseEnv: NodeJS.ProcessEnv | undefined,
  homeDir: string,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv {
  const pathImpl = platform === 'win32' ? path.win32 : path.posix;
  const delim = platform === 'win32' ? ';' : ':';
  const localBin = pathImpl.join(homeDir, '.local', 'bin');
  const sourceEnv = baseEnv ?? process.env;
  const pathKey = findPathKey(sourceEnv);
  const currentPath = sourceEnv[pathKey] ?? '';
  const parts = currentPath.split(delim).filter(Boolean);
  const hasLocalBin = parts.some((p) =>
    platform === 'win32' ? p.toLowerCase() === localBin.toLowerCase() : p === localBin,
  );
  const mergedPath = hasLocalBin ? currentPath : [localBin, ...parts].join(delim);
  return {
    ...sourceEnv,
    ...(platform === 'win32' ? { USERPROFILE: homeDir } : { HOME: homeDir }),
    [pathKey]: mergedPath,
  };
}

function buildFailureResult(
  method: HarnessInstallMethod,
  res: ExecFileResult,
  fallbackError: string,
): InstallHarnessResult {
  const output = truncateOutput(res.stdout, res.stderr);
  const classification = classifyInstallFailure(res.exitCode, res.stdout, res.stderr, res.errorCode);
  return {
    ok: false,
    ...(classification.unreachable ? { unreachable: true } : {}),
    method,
    exitCode: res.exitCode,
    output,
    error: classification.unreachable
      ? `${classification.reason ?? 'Host unreachable'} (exit ${res.exitCode})`
      : fallbackError,
  };
}

async function isPosixNpmGlobalWritable(
  npmPath: string,
  env: NodeJS.ProcessEnv,
  execFileImpl: ExecFileFn,
  checkWritableDirImpl: (dir: string) => Promise<boolean>,
): Promise<boolean> {
  // npm reads both the lowercase `npm_config_*` and uppercase `NPM_CONFIG_*`
  // spellings; the runner image exports `npm_config_prefix` (pointing at the
  // writable PVC prefix) while operators sometimes set the uppercase form.
  const prefixEnv = (env.npm_config_prefix?.trim() || env.NPM_CONFIG_PREFIX?.trim()) || undefined;
  if (prefixEnv) {
    return checkWritableDirImpl(path.posix.join(prefixEnv, 'lib', 'node_modules')).catch(
      () => false,
    );
  }
  const prefixRes = await execFileImpl(npmPath, ['prefix', '-g'], {
    env,
    timeoutMs: 10_000,
  });
  if (prefixRes.exitCode === 0 && prefixRes.stdout.trim()) {
    const prefixDir = prefixRes.stdout.trim().split(/\r?\n/)[0]!.trim();
    const nodeModulesDir = path.posix.join(prefixDir, 'lib', 'node_modules');
    if (await checkWritableDirImpl(nodeModulesDir)) {
      return true;
    }
    return checkWritableDirImpl(prefixDir);
  }
  const npmBinDir = path.posix.dirname(npmPath);
  const inferredPrefix = path.posix.dirname(npmBinDir);
  return checkWritableDirImpl(path.posix.join(inferredPrefix, 'lib', 'node_modules'));
}

async function runNpmGlobalInstall(
  pkgSpec: string,
  npmPath: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  execFileImpl: ExecFileFn,
): Promise<InstallHarnessResult> {
  const res = await execFileImpl(npmPath, ['install', '-g', pkgSpec], {
    env,
    timeoutMs,
  });
  const output = truncateOutput(res.stdout, res.stderr);
  if (res.exitCode === 0) {
    return {
      ok: true,
      method: 'npm',
      exitCode: 0,
      output,
    };
  }
  return buildFailureResult('npm', res, `npm install -g ${pkgSpec} exited with code ${res.exitCode}`);
}

async function runPowerShellCommand(
  script: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  execFileImpl: ExecFileFn,
  method: HarnessInstallMethod,
): Promise<InstallHarnessResult> {
  const res = await execFileImpl(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
    { env, timeoutMs },
  );
  const output = truncateOutput(res.stdout, res.stderr);
  if (res.exitCode === 0) {
    return { ok: true, method, exitCode: 0, output };
  }
  return buildFailureResult(method, res, `PowerShell installer exited with code ${res.exitCode}`);
}

async function runBashCommand(
  script: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  execFileImpl: ExecFileFn,
  method: HarnessInstallMethod,
): Promise<InstallHarnessResult> {
  const res = await execFileImpl('bash', ['-lc', script], { env, timeoutMs });
  const output = truncateOutput(res.stdout, res.stderr);
  if (res.exitCode === 0) {
    return { ok: true, method, exitCode: 0, output };
  }
  return buildFailureResult(method, res, `Installer exited with code ${res.exitCode}`);
}

async function runNativeClaudeInstaller(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  execFileImpl: ExecFileFn,
): Promise<InstallHarnessResult> {
  if (platform === 'win32') {
    return runPowerShellCommand(
      'irm https://claude.ai/install.ps1 | iex',
      env,
      timeoutMs,
      execFileImpl,
      'native',
    );
  }
  return runBashCommand(
    'curl -fsSL https://claude.ai/install.sh | bash',
    env,
    timeoutMs,
    execFileImpl,
    'native',
  );
}

async function runWingetCopilot(
  action: 'install' | 'update',
  wingetPath: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  execFileImpl: ExecFileFn,
): Promise<InstallHarnessResult> {
  const subcommand = action === 'update' ? 'upgrade' : 'install';
  const res = await execFileImpl(
    wingetPath,
    [
      subcommand,
      '--id',
      'GitHub.Copilot',
      '--exact',
      '--silent',
      '--accept-source-agreements',
      '--accept-package-agreements',
    ],
    { env, timeoutMs },
  );
  const output = truncateOutput(res.stdout, res.stderr);
  const isNoUpgrade =
    WINGET_UP_TO_DATE_EXIT_CODES.has(res.exitCode) ||
    /no\s+(?:available\s+)?upgrade\s+found|no\s+applicable\s+(?:update|upgrade)/i.test(output);
  if (res.exitCode === 0 || isNoUpgrade) {
    return {
      ok: true,
      upToDate: isNoUpgrade,
      method: 'winget',
      exitCode: 0,
      output,
    };
  }
  return buildFailureResult('winget', res, `winget ${subcommand} exited with code ${res.exitCode}`);
}

/**
 * Installs or updates one of the 4 built-in CLI harnesses (`claude`, `codex`,
 * `copilot`, `agy`) using standard user-scoped native or npm installers per OS.
 */
export async function installOrUpdateHarness(
  options: InstallHarnessOptions,
): Promise<InstallHarnessResult> {
  const platform = options.platform ?? process.platform;
  const homeDir =
    options.homeDir ??
    (platform === 'win32'
      ? options.baseEnv?.USERPROFILE ?? options.baseEnv?.HOME ?? os.homedir()
      : options.baseEnv?.HOME ?? os.homedir());
  const env = buildInstallerEnv(options.baseEnv, homeDir, platform);
  const timeoutMs = options.timeoutMs ?? 300_000;
  const execFileImpl = options.execFileImpl ?? runExecInProcessGroup;
  const findExecutableImpl = options.findExecutableImpl ?? findExecutableInPath;
  const checkWritableDirImpl = options.checkWritableDirImpl ?? defaultCheckWritableDir;
  const versionPin = sanitizeVersionPin(options.versionPin);
  const existingMethod = detectExistingInstallMethod(
    options.harness,
    options.existingBinaryPath,
    platform,
    options.realpathSyncImpl,
  );

  const resolveNpmIfUsable = async (): Promise<string | null> => {
    const npmPath = await findExecutableImpl('npm', { baseEnv: env, platform });
    if (!npmPath) return null;
    if (platform === 'win32') return npmPath;
    const writable = await isPosixNpmGlobalWritable(
      npmPath,
      env,
      execFileImpl,
      checkWritableDirImpl,
    );
    return writable ? npmPath : null;
  };

  let result: InstallHarnessResult;

  switch (options.harness) {
    case 'agy': {
      if (options.action === 'update' && !versionPin && options.existingBinaryPath?.trim()) {
        const nativeUpdateRes = await execFileImpl(options.existingBinaryPath.trim(), ['update'], {
          env,
          timeoutMs,
        });
        const output = truncateOutput(nativeUpdateRes.stdout, nativeUpdateRes.stderr);
        if (nativeUpdateRes.exitCode === 0) {
          result = {
            ok: true,
            upToDate: /up[- ]to[- ]date|already/i.test(output),
            method: 'native',
            exitCode: 0,
            output,
          };
          break;
        }
        const classification = classifyInstallFailure(
          nativeUpdateRes.exitCode,
          nativeUpdateRes.stdout,
          nativeUpdateRes.stderr,
          nativeUpdateRes.errorCode,
        );
        if (classification.unreachable) {
          result = buildFailureResult('native', nativeUpdateRes, 'agy update failed');
          break;
        }
        // Non-network failure from `agy update` -> fall through to native installer
      }

      if (platform === 'win32') {
        result = await runPowerShellCommand(
          'irm https://antigravity.google/cli/install.ps1 | iex',
          env,
          timeoutMs,
          execFileImpl,
          'native',
        );
      } else {
        const installDir = path.posix.join(homeDir, '.local', 'bin');
        await fs.mkdir(installDir, { recursive: true }).catch(() => undefined);
        const agyEnv: NodeJS.ProcessEnv = {
          ...env,
          ANTIGRAVITY_INSTALL_DIR: installDir,
        };
        const argsSuffix = versionPin
          ? ` --dir "$ANTIGRAVITY_INSTALL_DIR" --version ${versionPin}`
          : ' --dir "$ANTIGRAVITY_INSTALL_DIR"';
        result = await runBashCommand(
          `curl -fsSL https://antigravity.google/cli/install.sh | bash -s --${argsSuffix}`,
          agyEnv,
          timeoutMs,
          execFileImpl,
          'native',
        );
      }
      // Upstream install.sh/install.ps1 exit 0 without replacing an existing binary.
      if (
        options.action === 'update' &&
        result.ok &&
        /\bis\s+already\s+installed\b/i.test(result.output)
      ) {
        result = {
          ...result,
          ok: false,
          error:
            'agy installer skipped because an existing binary is already present; run `agy update` manually or remove the binary before reinstalling',
        };
      }
      break;
    }

    case 'claude': {
      if (existingMethod === 'native' && !versionPin && options.existingBinaryPath?.trim()) {
        const nativeUpdateRes = await execFileImpl(options.existingBinaryPath.trim(), ['update'], {
          env,
          timeoutMs,
        });
        const output = truncateOutput(nativeUpdateRes.stdout, nativeUpdateRes.stderr);
        if (nativeUpdateRes.exitCode === 0) {
          result = {
            ok: true,
            upToDate: /up[- ]to[- ]date|already/i.test(output),
            method: 'native',
            exitCode: 0,
            output,
          };
          break;
        }
        const classification = classifyInstallFailure(
          nativeUpdateRes.exitCode,
          nativeUpdateRes.stdout,
          nativeUpdateRes.stderr,
          nativeUpdateRes.errorCode,
        );
        if (classification.unreachable) {
          result = buildFailureResult('native', nativeUpdateRes, 'claude update failed');
          break;
        }
        // Non-network failure from `claude update` -> fall through to native reinstall
      }

      const npmPath = await resolveNpmIfUsable();
      const shouldPreferNpm =
        Boolean(npmPath) &&
        (existingMethod === 'npm' ||
          Boolean(versionPin) ||
          (platform !== 'win32' && existingMethod !== 'native'));

      if (shouldPreferNpm && npmPath) {
        const pkgSpec = `@anthropic-ai/claude-code@${versionPin ?? 'latest'}`;
        const npmRes = await runNpmGlobalInstall(pkgSpec, npmPath, env, timeoutMs, execFileImpl);
        if (npmRes.ok || npmRes.unreachable || versionPin) {
          result = npmRes;
          break;
        }
        result = await runNativeClaudeInstaller(platform, env, timeoutMs, execFileImpl);
        break;
      }

      if (platform === 'win32') {
        const nativeRes = await runNativeClaudeInstaller(platform, env, timeoutMs, execFileImpl);
        if (!nativeRes.ok && !nativeRes.unreachable && npmPath) {
          result = await runNpmGlobalInstall(
            `@anthropic-ai/claude-code@${versionPin ?? 'latest'}`,
            npmPath,
            env,
            timeoutMs,
            execFileImpl,
          );
        } else {
          result = nativeRes;
        }
      } else {
        result = await runNativeClaudeInstaller(platform, env, timeoutMs, execFileImpl);
      }
      break;
    }

    case 'codex': {
      const npmPath = await resolveNpmIfUsable();
      const pkgSpec = `@openai/codex@${versionPin ?? 'latest'}`;
      if (npmPath) {
        const npmRes = await runNpmGlobalInstall(pkgSpec, npmPath, env, timeoutMs, execFileImpl);
        if (!npmRes.ok && !npmRes.unreachable && platform === 'win32' && !versionPin) {
          result = await runPowerShellCommand(
            'irm https://chatgpt.com/codex/install.ps1 | iex',
            env,
            timeoutMs,
            execFileImpl,
            'native',
          );
        } else {
          result = npmRes;
        }
      } else if (platform === 'win32') {
        result = await runPowerShellCommand(
          'irm https://chatgpt.com/codex/install.ps1 | iex',
          env,
          timeoutMs,
          execFileImpl,
          'native',
        );
      } else {
        result = {
          ok: false,
          method: 'npm',
          exitCode: 127,
          output: '',
          error: 'npm is required to install or update codex on Linux/macOS',
        };
      }
      break;
    }

    case 'copilot': {
      const pkgSpec = `@github/copilot@${versionPin ?? 'latest'}`;
      const wingetPath =
        platform === 'win32'
          ? await findExecutableImpl('winget', { baseEnv: env, platform })
          : null;

      if (platform === 'win32' && existingMethod === 'winget' && wingetPath && !versionPin) {
        result = await runWingetCopilot(options.action, wingetPath, env, timeoutMs, execFileImpl);
        break;
      }

      const npmPath = await resolveNpmIfUsable();
      if (npmPath) {
        result = await runNpmGlobalInstall(pkgSpec, npmPath, env, timeoutMs, execFileImpl);
        break;
      }

      if (platform === 'win32') {
        if (wingetPath) {
          result = await runWingetCopilot(options.action, wingetPath, env, timeoutMs, execFileImpl);
        } else {
          result = {
            ok: false,
            method: 'npm',
            exitCode: 127,
            output: '',
            error: 'Neither npm nor winget was found on PATH to install copilot',
          };
        }
      } else {
        result = await runBashCommand(
          'curl -fsSL https://gh.io/copilot-install | bash',
          env,
          timeoutMs,
          execFileImpl,
          'native',
        );
      }
      break;
    }
  }

  if (result.ok && platform === 'win32' && !options.execFileImpl) {
    clearWindowsRegistryPathCache();
    await hydrateProcessPathFromWindowsRegistry(process.env).catch(() => undefined);
  }

  return result;
}
