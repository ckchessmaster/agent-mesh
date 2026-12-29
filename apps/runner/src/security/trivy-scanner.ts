import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  RunnerSecurityScanResultMessage,
  ServerSecurityScanRequestMessage,
} from '@agentmesh/shared';
import { buildGitEnv } from '../git/worktree-manager.js';
import { execInProcessGroup } from '../process/kill-tree.js';
import { parseTrivyVersionOutput, probeTrivy } from './trivy-installer.js';

export interface RunTrivyScanOptions {
  runnerId: string;
  stateRoot?: string;
  trivyPath?: string;
  execImpl?: typeof execInProcessGroup;
  probeTrivyImpl?: typeof probeTrivy;
  timeoutMs?: number;
  logger?: {
    info?: (msg: string) => void;
    warn?: (msg: string) => void;
  };
}

const TRIVY_ERROR_DETAIL_MAX_CHARS = 1000;
const TRIVY_ERROR_FALLBACK_LINE_COUNT = 5;

/**
 * Extracts actionable failure details from a failed `trivy fs` run.
 *
 * Trivy writes timestamped `INFO`/`WARN` lines (including DB/check-bundle
 * update notices) to stderr before the actual `FATAL`/`ERROR` line, so passing
 * raw stderr through buries the root cause behind log noise. Prefer lines
 * tagged `FATAL`/`ERROR`; otherwise keep the last few non-empty lines; fall
 * back to the exit code when both streams are empty.
 */
export function extractTrivyErrorDetail(
  stderr: string,
  stdout: string,
  exitCode: number | null,
): string {
  const splitLines = (stream: string): string[] =>
    stream
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0);

  const stderrLines = splitLines(stderr);
  const lines = stderrLines.length > 0 ? stderrLines : splitLines(stdout);
  if (lines.length === 0) {
    return `exit ${exitCode ?? 'unknown'}`;
  }

  const tagged = lines.filter((line) => /\b(FATAL|ERROR)\b/i.test(line));
  const selected =
    tagged.length > 0 ? tagged : lines.slice(-TRIVY_ERROR_FALLBACK_LINE_COUNT);
  const joined = selected.join('\n');
  if (joined.length <= TRIVY_ERROR_DETAIL_MAX_CHARS) {
    return joined;
  }

  // Keep the tail (the root cause is usually the last line) and trim to the
  // next line boundary so the detail never starts mid-line.
  const tail = joined.slice(-TRIVY_ERROR_DETAIL_MAX_CHARS);
  const firstNewline = tail.indexOf('\n');
  return firstNewline === -1 ? tail : tail.slice(firstNewline + 1);
}

/**
 * Serializes `trivy fs` invocations within a single runner process.
 *
 * The server may dispatch scans for every repo linked to a project
 * concurrently. Trivy shares one local vulnerability DB / check-bundle cache
 * across invocations, and concurrent cold-start runs can collide while
 * locking it. The `git clone` step stays outside this lock so repo checkout
 * still overlaps across scans.
 */
let trivyScanChain: Promise<void> = Promise.resolve();

export async function withTrivyScanLock<T>(task: () => Promise<T>): Promise<T> {
  const previous = trivyScanChain;
  let releaseCurrent!: () => void;
  trivyScanChain = new Promise<void>((resolve) => {
    releaseCurrent = resolve;
  });
  await previous;
  try {
    return await task();
  } finally {
    releaseCurrent();
  }
}

export async function runTrivySecurityScan(
  request: ServerSecurityScanRequestMessage,
  options: RunTrivyScanOptions,
): Promise<RunnerSecurityScanResultMessage> {
  const execFn = options.execImpl ?? execInProcessGroup;
  const probeFn = options.probeTrivyImpl ?? probeTrivy;
  const timeoutMs = options.timeoutMs ?? 10 * 60 * 1000;

  let tmpDir: string | null = null;
  try {
    let trivyPath = options.trivyPath ?? null;
    let scannerVersion: string | null = null;

    if (!trivyPath) {
      const probe = await probeFn({ stateRoot: options.stateRoot });
      if (!probe.available || !probe.binaryPath) {
        return {
          type: 'security_scan_result',
          scanId: request.scanId,
          runnerId: options.runnerId,
          status: 'failed',
          error: 'Trivy binary is not available on this runner.',
        };
      }
      trivyPath = probe.binaryPath;
      scannerVersion = probe.version;
    } else {
      const verRes = await execFn(trivyPath, ['--version'], { timeoutMs: 10_000 }).catch(
        () => null,
      );
      if (verRes && verRes.exitCode === 0) {
        scannerVersion = parseTrivyVersionOutput(verRes.stdout);
      }
    }

    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentmesh-secscan-'));
    const repoDir = path.join(tmpDir, 'repo');
    const sarifPath = path.join(tmpDir, 'trivy-report.sarif');

    const gitEnv = buildGitEnv(request.cloneUrl, request.githubPat ?? undefined);
    const cloneRes = await execFn(
      'git',
      ['clone', '--depth', '1', '--branch', request.baseBranch, request.cloneUrl, repoDir],
      { env: gitEnv, timeoutMs: 120_000 },
    );
    if (cloneRes.timedOut || cloneRes.exitCode !== 0) {
      const detail = cloneRes.stderr.trim() || cloneRes.stdout.trim() || `exit ${cloneRes.exitCode}`;
      return {
        type: 'security_scan_result',
        scanId: request.scanId,
        runnerId: options.runnerId,
        status: 'failed',
        scannerVersion,
        error: `git clone failed: ${detail}`,
      };
    }

    const revRes = await execFn('git', ['-C', repoDir, 'rev-parse', 'HEAD'], {
      env: gitEnv,
      timeoutMs: 15_000,
    });
    const commitSha = revRes.exitCode === 0 ? revRes.stdout.trim() || null : null;

    const scanners = request.scanners.length > 0 ? request.scanners.join(',') : 'vuln,secret,misconfig';
    const trivyRes = await withTrivyScanLock(() =>
      execFn(
        trivyPath,
        [
          'fs',
          '--skip-version-check',
          '--scanners',
          scanners,
          '--format',
          'sarif',
          '--no-progress',
          '--exit-code',
          '0',
          '--output',
          sarifPath,
          repoDir,
        ],
        // Run from the cloned repo root so Trivy resolves the repository's own
        // .trivyignore (maintained ignore justifications) instead of the runner
        // daemon's working directory.
        { cwd: repoDir, timeoutMs },
      ),
    );

    if (trivyRes.timedOut || trivyRes.exitCode !== 0) {
      const detail = extractTrivyErrorDetail(
        trivyRes.stderr,
        trivyRes.stdout,
        trivyRes.exitCode,
      );
      return {
        type: 'security_scan_result',
        scanId: request.scanId,
        runnerId: options.runnerId,
        status: 'failed',
        commitSha,
        scannerVersion,
        error: trivyRes.timedOut
          ? `trivy fs timed out after ${timeoutMs}ms`
          : `trivy fs failed: ${detail}`,
      };
    }

    const sarifJson = await fs.readFile(sarifPath, 'utf8');
    return {
      type: 'security_scan_result',
      scanId: request.scanId,
      runnerId: options.runnerId,
      status: 'completed',
      commitSha,
      scannerVersion,
      sarifJson,
    };
  } catch (err) {
    return {
      type: 'security_scan_result',
      scanId: request.scanId,
      runnerId: options.runnerId,
      status: 'failed',
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    if (tmpDir) {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
