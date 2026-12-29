import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  BLOCKED_TRIVY_VERSIONS,
  parseTrivyChecksumFile,
  parseTrivyVersionOutput,
  resolveTrivyAssetName,
} from './trivy-installer.js';
import {
  extractTrivyErrorDetail,
  runTrivySecurityScan,
  withTrivyScanLock,
} from './trivy-scanner.js';

describe('trivy-installer helpers', () => {
  it('blocks compromised Trivy v0.69.4', () => {
    expect(BLOCKED_TRIVY_VERSIONS.has('0.69.4')).toBe(true);
  });

  it('resolves platform asset names and parses checksums', () => {
    expect(resolveTrivyAssetName('0.69.3', 'linux', 'x64')?.assetName).toBe(
      'trivy_0.69.3_Linux-64bit.tar.gz',
    );
    expect(resolveTrivyAssetName('0.69.3', 'win32', 'x64')?.assetName).toBe(
      'trivy_0.69.3_windows-64bit.zip',
    );
    const sha = parseTrivyChecksumFile(
      '1816b632dfe529869c740c0913e36bd1629cb7688bd5634f4a858c1d57c88b75  trivy_0.69.3_Linux-64bit.tar.gz\n',
      'trivy_0.69.3_Linux-64bit.tar.gz',
    );
    expect(sha).toBe('1816b632dfe529869c740c0913e36bd1629cb7688bd5634f4a858c1d57c88b75');
    expect(parseTrivyVersionOutput('Version: 0.69.3\nVulnerability DB:\n')).toBe('0.69.3');
  });
});

describe('runTrivySecurityScan', () => {
  it('clones shallowly, runs trivy fs --format sarif from the repo cwd, returns SARIF, and cleans up temp dir', async () => {
    let capturedTmpDir = '';
    let capturedTrivyCwd: string | undefined;
    let capturedTrivyTimeoutMs: number | undefined;
    const execMock = vi.fn(
      async (cmd: string, args: string[], opts?: { cwd?: string; timeoutMs?: number }) => {
        if (cmd === 'git' && args[0] === 'clone') {
          const repoDir = args[args.length - 1];
          capturedTmpDir = path.dirname(repoDir);
          await fs.mkdir(repoDir, { recursive: true });
          return { exitCode: 0, stdout: '', stderr: '', timedOut: false };
        }
        if (cmd === 'git' && args.includes('rev-parse')) {
          return { exitCode: 0, stdout: 'deadbeef1234\n', stderr: '', timedOut: false };
        }
        if (cmd === '/usr/local/bin/trivy' && args[0] === 'fs') {
          capturedTrivyCwd = opts?.cwd;
          capturedTrivyTimeoutMs = opts?.timeoutMs;
          const outIdx = args.indexOf('--output');
          const outPath = args[outIdx + 1];
          await fs.writeFile(outPath, JSON.stringify({ version: '2.1.0', runs: [] }), 'utf8');
          return { exitCode: 0, stdout: '', stderr: '', timedOut: false };
        }
        return { exitCode: 0, stdout: '', stderr: '', timedOut: false };
      },
    );

    const res = await runTrivySecurityScan(
      {
        type: 'security_scan_request',
        scanId: 'scan-1',
        projectId: 'proj-1',
        repoId: 'repo-1',
        cloneUrl: 'https://github.com/org/repo.git',
        baseBranch: 'main',
        scanners: ['vuln', 'secret', 'misconfig'],
      },
      {
        runnerId: 'runner-1',
        probeTrivyImpl: async () => ({
          available: true,
          version: '0.69.3',
          binaryPath: '/usr/local/bin/trivy',
        }),
        execImpl: execMock as never,
      },
    );

    expect(res.status).toBe('completed');
    expect(res.commitSha).toBe('deadbeef1234');
    expect(res.scannerVersion).toBe('0.69.3');
    expect(res.sarifJson).toContain('"2.1.0"');
    expect(capturedTmpDir).not.toBe('');
    // trivy fs must run from the cloned repo root so the repository's own
    // .trivyignore is honored (not the daemon's working directory).
    expect(capturedTrivyCwd).toBe(path.join(capturedTmpDir, 'repo'));
    expect(capturedTrivyTimeoutMs).toBe(10 * 60 * 1000);
    await expect(fs.access(capturedTmpDir)).rejects.toThrow();
  });

  it('surfaces the extracted FATAL line and passes --skip-version-check when trivy fs fails', async () => {
    let trivyArgs: string[] = [];
    const execMock = vi.fn(async (cmd: string, args: string[]) => {
      if (cmd === 'git' && args[0] === 'clone') {
        await fs.mkdir(args[args.length - 1]!, { recursive: true });
        return { exitCode: 0, stdout: '', stderr: '', timedOut: false };
      }
      if (cmd === 'git' && args.includes('rev-parse')) {
        return { exitCode: 0, stdout: 'deadbeef1234\n', stderr: '', timedOut: false };
      }
      if (cmd === '/usr/local/bin/trivy' && args[0] === 'fs') {
        trivyArgs = args;
        return {
          exitCode: 1,
          stdout: '',
          stderr:
            '2026-12-21T21:31:26Z INFO[VulnScan]: Vulnerability scanning enabled\n' +
            '2026-12-21T21:31:26Z WARN[Update]: could not check for a new Trivy version\n' +
            '2026-12-21T21:31:27Z FATAL scan failed: failed to download DB: dial tcp: i/o timeout\n',
          timedOut: false,
        };
      }
      return { exitCode: 0, stdout: '', stderr: '', timedOut: false };
    });

    const res = await runTrivySecurityScan(
      {
        type: 'security_scan_request',
        scanId: 'scan-fail',
        projectId: 'proj-1',
        repoId: 'repo-1',
        cloneUrl: 'https://github.com/org/repo.git',
        baseBranch: 'main',
        scanners: [],
      },
      {
        runnerId: 'runner-1',
        probeTrivyImpl: async () => ({
          available: true,
          version: '0.69.3',
          binaryPath: '/usr/local/bin/trivy',
        }),
        execImpl: execMock as never,
      },
    );

    expect(res.status).toBe('failed');
    expect(res.commitSha).toBe('deadbeef1234');
    expect(res.error).toBe(
      'trivy fs failed: 2026-12-21T21:31:27Z FATAL scan failed: failed to download DB: dial tcp: i/o timeout',
    );
    expect(res.error).not.toContain('INFO');
    expect(res.error).not.toContain('WARN');
    expect(trivyArgs).toContain('--skip-version-check');
  });

  it('serializes concurrent trivy fs runs so they never overlap on the shared DB cache', async () => {
    let activeFsRuns = 0;
    let maxConcurrentFsRuns = 0;
    const execMock = vi.fn(async (cmd: string, args: string[]) => {
      if (cmd === 'git' && args[0] === 'clone') {
        await fs.mkdir(args[args.length - 1]!, { recursive: true });
        return { exitCode: 0, stdout: '', stderr: '', timedOut: false };
      }
      if (cmd === 'git' && args.includes('rev-parse')) {
        return { exitCode: 0, stdout: 'deadbeef1234\n', stderr: '', timedOut: false };
      }
      if (cmd === '/usr/local/bin/trivy' && args[0] === 'fs') {
        activeFsRuns += 1;
        maxConcurrentFsRuns = Math.max(maxConcurrentFsRuns, activeFsRuns);
        await new Promise((resolve) => setTimeout(resolve, 50));
        activeFsRuns -= 1;
        const outPath = args[args.indexOf('--output') + 1]!;
        await fs.writeFile(outPath, JSON.stringify({ version: '2.1.0', runs: [] }), 'utf8');
        return { exitCode: 0, stdout: '', stderr: '', timedOut: false };
      }
      return { exitCode: 0, stdout: '', stderr: '', timedOut: false };
    });

    const makeRequest = (scanId: string) => ({
      type: 'security_scan_request' as const,
      scanId,
      projectId: 'proj-1',
      repoId: `repo-${scanId}`,
      cloneUrl: `https://github.com/org/repo-${scanId}.git`,
      baseBranch: 'main',
      scanners: ['vuln'],
    });
    const scanOptions = {
      runnerId: 'runner-1',
      probeTrivyImpl: async () => ({
        available: true,
        version: '0.69.3',
        binaryPath: '/usr/local/bin/trivy',
      }),
      execImpl: execMock as never,
    };

    const results = await Promise.all([
      runTrivySecurityScan(makeRequest('scan-a'), scanOptions),
      runTrivySecurityScan(makeRequest('scan-b'), scanOptions),
    ]);

    expect(results.map((r) => r.status)).toEqual(['completed', 'completed']);
    expect(maxConcurrentFsRuns).toBe(1);
  });
});

describe('extractTrivyErrorDetail', () => {
  it('prefers FATAL/ERROR lines over timestamped INFO/WARN noise', () => {
    const stderr = [
      '2026-12-21T21:31:26Z INFO[VulnScan]: Vulnerability scanning enabled',
      '2026-12-21T21:31:26Z WARN[Update]: failed to check new version: timeout',
      '2026-12-21T21:31:27Z FATAL scan failed: failed to download DB: dial tcp: i/o timeout',
      '',
    ].join('\n');
    expect(extractTrivyErrorDetail(stderr, '', 1)).toBe(
      '2026-12-21T21:31:27Z FATAL scan failed: failed to download DB: dial tcp: i/o timeout',
    );
  });

  it('matches FATAL/ERROR case-insensitively and keeps every tagged line', () => {
    const stderr = [
      '2026-12-21T21:31:27Z ERROR secret scan: regex compile failed',
      '2026-12-21T21:31:27Z info: still noisy but untagged',
      '2026-12-21T21:31:28Z Fatal: misconfig scan crashed',
    ].join('\n');
    expect(extractTrivyErrorDetail(stderr, '', 1)).toBe(
      [
        '2026-12-21T21:31:27Z ERROR secret scan: regex compile failed',
        '2026-12-21T21:31:28Z Fatal: misconfig scan crashed',
      ].join('\n'),
    );
  });

  it('falls back to the last 5 non-empty lines when no FATAL/ERROR line is present', () => {
    const stderr = [
      'line one',
      'line two',
      '',
      'line three',
      'line four',
      '   ',
      'line five',
      'line six',
    ].join('\n');
    expect(extractTrivyErrorDetail(stderr, '', 2)).toBe(
      ['line two', 'line three', 'line four', 'line five', 'line six'].join('\n'),
    );
  });

  it('falls back to stdout when stderr has no content', () => {
    expect(extractTrivyErrorDetail('  \n \n', 'ERROR: something went wrong', 1)).toBe(
      'ERROR: something went wrong',
    );
  });

  it('falls back to the exit code when both streams are empty', () => {
    expect(extractTrivyErrorDetail('', '', 137)).toBe('exit 137');
    expect(extractTrivyErrorDetail('  \n ', '', null)).toBe('exit unknown');
  });

  it('truncates over-long details keeping the tail on a clean line boundary', () => {
    const lines = Array.from({ length: 10 }, (_, i) => `${i}:${'x'.repeat(198)}`);
    const detail = extractTrivyErrorDetail(lines.join('\n'), '', 1);
    expect(detail.length).toBeLessThanOrEqual(1000);
    expect(detail.endsWith(lines[9]!)).toBe(true);
    expect(detail).not.toContain('0:');
  });
});

describe('withTrivyScanLock', () => {
  it('runs tasks one at a time and preserves results', async () => {
    const order: string[] = [];
    const task = async (id: string, ms: number) => {
      order.push(`start:${id}`);
      await new Promise((resolve) => setTimeout(resolve, ms));
      order.push(`end:${id}`);
      return id.toUpperCase();
    };

    const results = await Promise.all([
      withTrivyScanLock(() => task('a', 30)),
      withTrivyScanLock(() => task('b', 5)),
      withTrivyScanLock(() => task('c', 5)),
    ]);

    expect(results).toEqual(['A', 'B', 'C']);
    expect(order).toEqual(['start:a', 'end:a', 'start:b', 'end:b', 'start:c', 'end:c']);
  });

  it('releases the lock even when the task throws', async () => {
    await expect(
      withTrivyScanLock(async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');

    const result = await withTrivyScanLock(async () => 'ok');
    expect(result).toBe('ok');
  });
});
