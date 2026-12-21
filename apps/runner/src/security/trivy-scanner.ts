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
    const trivyRes = await execFn(
      trivyPath,
      [
        'fs',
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
      { timeoutMs },
    );

    if (trivyRes.timedOut || trivyRes.exitCode !== 0) {
      const detail =
        trivyRes.stderr.trim() || trivyRes.stdout.trim() || `exit ${trivyRes.exitCode}`;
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
