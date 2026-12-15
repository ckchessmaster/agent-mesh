import fs from 'node:fs/promises';
import path from 'node:path';
import type { RunnerGpuInfo } from '@agentmesh/shared';
import { execInProcessGroup, type ExecInProcessGroupResult } from '../process/kill-tree.js';

const GPU_CACHE_TTL_MS = 5 * 60_000;

export type GpuExecFn = (
  command: string,
  args: readonly string[],
  options?: { timeoutMs?: number; cwd?: string },
) => Promise<ExecInProcessGroupResult>;

export interface DetectHostGpusOptions {
  platform?: NodeJS.Platform;
  execImpl?: GpuExecFn;
  readFileImpl?: (filePath: string) => Promise<string>;
  readDirImpl?: (dirPath: string) => Promise<string[]>;
  nowImpl?: () => number;
  force?: boolean;
}

let cachedDefaultGpus: { gpus: RunnerGpuInfo[]; detectedAt: number } | null = null;

/** Clears the in-process GPU detection cache (intended for tests). */
export function clearGpuDetectCache(): void {
  cachedDefaultGpus = null;
}

function defaultExec(
  command: string,
  args: readonly string[],
  options: { timeoutMs?: number; cwd?: string } = {},
): Promise<ExecInProcessGroupResult> {
  return execInProcessGroup(command, args, {
    timeoutMs: options.timeoutMs ?? 4_000,
    cwd: options.cwd,
    graceMs: 1_000,
  });
}

export function parseNvidiaSmiGpuList(stdout: string): RunnerGpuInfo[] {
  const gpus: RunnerGpuInfo[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(',').map((p) => p.trim());
    if (parts.length < 2) continue;
    const name = parts[0];
    if (!name) continue;
    const vramRaw = Number.parseFloat(parts[1] ?? '');
    const vramMb = Number.isFinite(vramRaw) && vramRaw >= 0 ? Math.round(vramRaw) : null;
    gpus.push({ vendor: 'nvidia', name, vramMb });
  }
  return gpus;
}

export function parseRocmSmiCsv(stdout: string): RunnerGpuInfo[] {
  const gpus: RunnerGpuInfo[] = [];
  const lines = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return gpus;

  const headerParts = lines[0]!.toLowerCase().split(',').map((h) => h.trim());
  const hasHeader = headerParts.some((h) => h.includes('card') || h.includes('device') || h.includes('vram'));
  const startIdx = hasHeader ? 1 : 0;

  for (let i = startIdx; i < lines.length; i += 1) {
    const cols = lines[i]!.split(',').map((c) => c.trim());
    if (cols.length < 2) continue;
    const name = cols.find((c, idx) => idx > 0 && /[a-zA-Z]/.test(c)) ?? cols[1] ?? '';
    if (!name) continue;
    let vramMb: number | null = null;
    for (const col of cols) {
      if (/^\d+$/.test(col)) {
        const num = Number.parseInt(col, 10);
        if (num > 64 * 1024 * 1024) {
          vramMb = Math.round(num / (1024 * 1024));
        } else if (num > 0) {
          vramMb = num;
        }
      }
    }
    gpus.push({ vendor: 'amd', name, vramMb });
  }
  return gpus;
}

export function parseWindowsVideoControllersJson(stdout: string): RunnerGpuInfo[] {
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [];
  }
  const items = Array.isArray(parsed) ? parsed : [parsed];
  const gpus: RunnerGpuInfo[] = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const name = typeof record.Name === 'string' ? record.Name.trim() : '';
    if (!name) continue;
    const lower = name.toLowerCase();
    // Only consider discrete AMD/Radeon GPUs on the Windows fallback path
    if (!lower.includes('amd') && !lower.includes('radeon')) continue;
    const adapterRam =
      typeof record.AdapterRAM === 'number' && Number.isFinite(record.AdapterRAM) && record.AdapterRAM > 0
        ? Math.round(record.AdapterRAM / (1024 * 1024))
        : null;
    gpus.push({ vendor: 'amd', name, vramMb: adapterRam });
  }
  return gpus;
}

async function detectLinuxKfdAmdGpus(
  readFileImpl: (filePath: string) => Promise<string>,
  readDirImpl: (dirPath: string) => Promise<string[]>,
): Promise<RunnerGpuInfo[]> {
  const nodesDir = '/sys/class/kfd/kfd/topology/nodes';
  let entries: string[];
  try {
    entries = await readDirImpl(nodesDir);
  } catch {
    return [];
  }

  const gpus: RunnerGpuInfo[] = [];
  for (const entry of entries.sort()) {
    if (!/^\d+$/.test(entry)) continue;
    const nodeDir = path.posix.join(nodesDir, entry);
    try {
      const props = await readFileImpl(path.posix.join(nodeDir, 'properties'));
      const simdMatch = /^simd_count\s+(\d+)/m.exec(props);
      const gfxMatch = /^gfx_target_version\s+(\d+)/m.exec(props);
      const simdCount = simdMatch ? Number.parseInt(simdMatch[1]!, 10) : 0;
      const gfxVersion = gfxMatch ? Number.parseInt(gfxMatch[1]!, 10) : 0;
      if (simdCount <= 0 || gfxVersion <= 0) continue;

      let name = `AMD ROCm GPU (gfx${gfxVersion})`;
      try {
        const nodeName = (await readFileImpl(path.posix.join(nodeDir, 'name'))).trim();
        if (nodeName) name = `AMD ${nodeName}`;
      } catch {
        // Optional node name file
      }

      let vramMb: number | null = null;
      try {
        const bankEntries = await readDirImpl(path.posix.join(nodeDir, 'mem_banks'));
        let totalBytes = 0;
        for (const bank of bankEntries) {
          const bankProps = await readFileImpl(
            path.posix.join(nodeDir, 'mem_banks', bank, 'properties'),
          );
          const heapMatch = /^heap_type\s+(\d+)/m.exec(bankProps);
          const sizeMatch = /^size_in_bytes\s+(\d+)/m.exec(bankProps);
          const heapType = heapMatch ? Number.parseInt(heapMatch[1]!, 10) : -1;
          const sizeBytes = sizeMatch ? Number.parseInt(sizeMatch[1]!, 10) : 0;
          // KFD heap_type 1 = FB_PUBLIC, 2 = FB_PRIVATE (VRAM)
          if ((heapType === 1 || heapType === 2) && Number.isFinite(sizeBytes) && sizeBytes > 0) {
            totalBytes += sizeBytes;
          }
        }
        if (totalBytes > 0) {
          vramMb = Math.round(totalBytes / (1024 * 1024));
        }
      } catch {
        // Optional mem_banks
      }

      gpus.push({ vendor: 'amd', name, vramMb });
    } catch {
      // Skip unreadable KFD node
    }
  }
  return gpus;
}

/**
 * Probes host GPUs (NVIDIA via `nvidia-smi`, AMD via ROCm KFD / `rocm-smi` / Windows WMI).
 * Never throws on headless or CPU-only hosts; returns `[]` when no discrete GPU is found.
 */
export async function detectHostGpus(
  options: DetectHostGpusOptions = {},
): Promise<RunnerGpuInfo[]> {
  const isDefaultCall =
    !options.platform && !options.execImpl && !options.readFileImpl && !options.readDirImpl;
  const now = options.nowImpl?.() ?? Date.now();
  if (isDefaultCall && !options.force && cachedDefaultGpus && now - cachedDefaultGpus.detectedAt < GPU_CACHE_TTL_MS) {
    return cachedDefaultGpus.gpus;
  }

  const platform = options.platform ?? process.platform;
  const execImpl = options.execImpl ?? defaultExec;
  const readFileImpl = options.readFileImpl ?? ((p: string) => fs.readFile(p, 'utf8'));
  const readDirImpl = options.readDirImpl ?? ((d: string) => fs.readdir(d));

  const detected: RunnerGpuInfo[] = [];

  try {
    const nvidia = await execImpl(
      'nvidia-smi',
      ['--query-gpu=name,memory.total', '--format=csv,noheader,nounits'],
      { timeoutMs: 3_000 },
    );
    if (nvidia.exitCode === 0 && !nvidia.timedOut) {
      detected.push(...parseNvidiaSmiGpuList(nvidia.stdout));
    }
  } catch {
    // nvidia-smi unavailable
  }

  if (detected.length === 0) {
    if (platform === 'win32') {
      try {
        const psRes = await execImpl(
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            'Get-CimInstance Win32_VideoController | Select-Object Name,AdapterRAM | ConvertTo-Json -Compress',
          ],
          { timeoutMs: 4_000 },
        );
        if (psRes.exitCode === 0 && !psRes.timedOut) {
          detected.push(...parseWindowsVideoControllersJson(psRes.stdout));
        }
      } catch {
        // PowerShell probe failed
      }
    } else {
      const kfdGpus = await detectLinuxKfdAmdGpus(readFileImpl, readDirImpl);
      if (kfdGpus.length > 0) {
        detected.push(...kfdGpus);
      } else {
        try {
          const rocm = await execImpl(
            'rocm-smi',
            ['--showproductname', '--showmeminfo', 'vram', '--csv'],
            { timeoutMs: 3_000 },
          );
          if (rocm.exitCode === 0 && !rocm.timedOut) {
            detected.push(...parseRocmSmiCsv(rocm.stdout));
          }
        } catch {
          // rocm-smi unavailable
        }
      }
    }
  }

  if (isDefaultCall) {
    cachedDefaultGpus = { gpus: detected, detectedAt: now };
  }
  return detected;
}
