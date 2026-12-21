import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  BLOCKED_TRIVY_VERSIONS,
  parseTrivyChecksumFile,
  parseTrivyVersionOutput,
  resolveTrivyAssetName,
} from './trivy-installer.js';
import { runTrivySecurityScan } from './trivy-scanner.js';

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
  it('clones shallowly, runs trivy fs --format sarif, returns SARIF, and cleans up temp dir', async () => {
    let capturedTmpDir = '';
    const execMock = vi.fn(async (cmd: string, args: string[]) => {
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
        const outIdx = args.indexOf('--output');
        const outPath = args[outIdx + 1];
        await fs.writeFile(outPath, JSON.stringify({ version: '2.1.0', runs: [] }), 'utf8');
        return { exitCode: 0, stdout: '', stderr: '', timedOut: false };
      }
      return { exitCode: 0, stdout: '', stderr: '', timedOut: false };
    });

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
    await expect(fs.access(capturedTmpDir)).rejects.toThrow();
  });
});
