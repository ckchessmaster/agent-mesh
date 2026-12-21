import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execInProcessGroup } from '../process/kill-tree.js';
import { findExecutableInPath } from '../process/path-resolver.js';

export const DEFAULT_TRIVY_VERSION = '0.69.3';
export const BLOCKED_TRIVY_VERSIONS = new Set(['0.69.4']);

export interface TrivyProbeResult {
  available: boolean;
  version: string | null;
  binaryPath: string | null;
}

export interface EnsureTrivyOptions {
  stateRoot: string;
  version?: string;
  autoInstall?: boolean;
  baseEnv?: NodeJS.ProcessEnv;
  logger?: {
    info?: (msg: string) => void;
    warn?: (msg: string) => void;
  };
}

export function resolveTrivyAssetName(
  version: string,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): { assetName: string; archiveType: 'tar.gz' | 'zip'; binaryName: string } | null {
  const cleanVer = version.replace(/^v/i, '').trim();
  if (platform === 'linux') {
    if (arch === 'x64') {
      return {
        assetName: `trivy_${cleanVer}_Linux-64bit.tar.gz`,
        archiveType: 'tar.gz',
        binaryName: 'trivy',
      };
    }
    if (arch === 'arm64') {
      return {
        assetName: `trivy_${cleanVer}_Linux-ARM64.tar.gz`,
        archiveType: 'tar.gz',
        binaryName: 'trivy',
      };
    }
  } else if (platform === 'darwin') {
    if (arch === 'arm64') {
      return {
        assetName: `trivy_${cleanVer}_macOS-ARM64.tar.gz`,
        archiveType: 'tar.gz',
        binaryName: 'trivy',
      };
    }
    if (arch === 'x64') {
      return {
        assetName: `trivy_${cleanVer}_macOS-64bit.tar.gz`,
        archiveType: 'tar.gz',
        binaryName: 'trivy',
      };
    }
  } else if (platform === 'win32') {
    if (arch === 'x64') {
      return {
        assetName: `trivy_${cleanVer}_windows-64bit.zip`,
        archiveType: 'zip',
        binaryName: 'trivy.exe',
      };
    }
  }
  return null;
}

export function parseTrivyChecksumFile(
  checksumsText: string,
  assetName: string,
): string | null {
  for (const line of checksumsText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = trimmed.match(/^([a-fA-F0-9]{64})\s+(.+)$/);
    const hash = match?.[1];
    const file = match?.[2];
    if (hash && file && file.trim() === assetName) {
      return hash.toLowerCase();
    }
  }
  return null;
}

export function parseTrivyVersionOutput(stdout: string): string | null {
  const match = stdout.match(/Version:\s*([^\s\r\n]+)/i);
  if (match?.[1]) return match[1].trim();
  const firstLine = stdout.trim().split(/\r?\n/)[0]?.trim();
  return firstLine || null;
}

export async function probeTrivy(options: {
  stateRoot?: string;
  baseEnv?: NodeJS.ProcessEnv;
} = {}): Promise<TrivyProbeResult> {
  const baseEnv = options.baseEnv ?? process.env;
  const binaryName = process.platform === 'win32' ? 'trivy.exe' : 'trivy';
  const candidates: string[] = [];

  if (options.stateRoot) {
    const localBin = path.join(options.stateRoot, 'bin', binaryName);
    try {
      await fs.access(localBin);
      candidates.push(localBin);
    } catch {
      // Not in stateRoot/bin
    }
  }

  const fromPath = await findExecutableInPath('trivy', { baseEnv });
  if (fromPath && !candidates.includes(fromPath)) {
    candidates.push(fromPath);
  }

  for (const binPath of candidates) {
    try {
      const res = await execInProcessGroup(binPath, ['--version'], {
        env: baseEnv,
        timeoutMs: 10_000,
      });
      if (res.exitCode === 0) {
        const version = parseTrivyVersionOutput(res.stdout);
        return {
          available: true,
          version,
          binaryPath: binPath,
        };
      }
    } catch {
      // Try next candidate
    }
  }

  return {
    available: false,
    version: null,
    binaryPath: null,
  };
}

export async function ensureTrivyInstalled(
  options: EnsureTrivyOptions,
): Promise<TrivyProbeResult> {
  const existing = await probeTrivy({
    stateRoot: options.stateRoot,
    baseEnv: options.baseEnv,
  });
  if (existing.available) {
    return existing;
  }

  if (!options.autoInstall) {
    return existing;
  }

  const requestedVersion = (options.version ?? DEFAULT_TRIVY_VERSION)
    .replace(/^v/i, '')
    .trim();
  if (BLOCKED_TRIVY_VERSIONS.has(requestedVersion)) {
    options.logger?.warn?.(
      `[trivy] Refusing to install blocked Trivy version v${requestedVersion} (CVE-2026-33634)`,
    );
    return existing;
  }

  const assetInfo = resolveTrivyAssetName(requestedVersion);
  if (!assetInfo) {
    options.logger?.warn?.(
      `[trivy] Unsupported platform/arch for automatic Trivy install: ${process.platform}/${process.arch}`,
    );
    return existing;
  }

  const binDir = path.join(options.stateRoot, 'bin');
  const targetBin = path.join(binDir, assetInfo.binaryName);
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentmesh-trivy-'));

  try {
    const baseUrl = `https://github.com/aquasecurity/trivy/releases/download/v${requestedVersion}`;
    const checksumsUrl = `${baseUrl}/trivy_${requestedVersion}_checksums.txt`;
    const archiveUrl = `${baseUrl}/${assetInfo.assetName}`;

    options.logger?.info?.(
      `[trivy] Installing pinned Trivy v${requestedVersion} into ${binDir}...`,
    );

    const checksumRes = await fetch(checksumsUrl);
    if (!checksumRes.ok) {
      throw new Error(`Failed to fetch Trivy checksums: HTTP ${checksumRes.status}`);
    }
    const checksumsText = await checksumRes.text();
    const expectedSha = parseTrivyChecksumFile(checksumsText, assetInfo.assetName);
    if (!expectedSha) {
      throw new Error(`Checksum not found for ${assetInfo.assetName}`);
    }

    const archiveRes = await fetch(archiveUrl);
    if (!archiveRes.ok) {
      throw new Error(`Failed to download ${assetInfo.assetName}: HTTP ${archiveRes.status}`);
    }
    const archiveBuf = Buffer.from(await archiveRes.arrayBuffer());
    const actualSha = createHash('sha256').update(archiveBuf).digest('hex').toLowerCase();
    if (actualSha !== expectedSha) {
      throw new Error(
        `SHA256 mismatch for ${assetInfo.assetName}: expected ${expectedSha}, got ${actualSha}`,
      );
    }

    const archivePath = path.join(tmpDir, assetInfo.assetName);
    await fs.writeFile(archivePath, archiveBuf);

    const extractDir = path.join(tmpDir, 'extract');
    await fs.mkdir(extractDir, { recursive: true });

    if (assetInfo.archiveType === 'tar.gz') {
      const tarRes = await execInProcessGroup(
        'tar',
        ['-xzf', archivePath, '-C', extractDir],
        { timeoutMs: 60_000 },
      );
      if (tarRes.exitCode !== 0) {
        throw new Error(`tar extraction failed: ${tarRes.stderr}`);
      }
    } else {
      const psRes = await execInProcessGroup(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `Expand-Archive -LiteralPath '${archivePath.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(/'/g, "''")}' -Force`,
        ],
        { timeoutMs: 60_000 },
      );
      if (psRes.exitCode !== 0) {
        throw new Error(`Expand-Archive failed: ${psRes.stderr}`);
      }
    }

    await fs.mkdir(binDir, { recursive: true });
    const extractedBin = path.join(extractDir, assetInfo.binaryName);
    await fs.copyFile(extractedBin, targetBin);
    if (process.platform !== 'win32') {
      await fs.chmod(targetBin, 0o755);
    }

    // Prepend binDir to process.env.PATH for subsequent probes & scans
    const currentPath = process.env.PATH ?? '';
    if (!currentPath.split(path.delimiter).includes(binDir)) {
      process.env.PATH = currentPath ? `${binDir}${path.delimiter}${currentPath}` : binDir;
    }

    return await probeTrivy({ stateRoot: options.stateRoot, baseEnv: process.env });
  } catch (err) {
    options.logger?.warn?.(
      `[trivy] Automatic Trivy install failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return existing;
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
