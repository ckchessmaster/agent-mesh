import { describe, expect, it } from 'vitest';
import {
  clearGpuDetectCache,
  detectHostGpus,
  parseNvidiaSmiGpuList,
  parseRocmSmiCsv,
  parseWindowsVideoControllersJson,
} from './gpu-detect.js';

describe('gpu-detect', () => {
  it('parses nvidia-smi CSV output', () => {
    const gpus = parseNvidiaSmiGpuList(
      'NVIDIA GeForce RTX 3060 Ti, 8192\nNVIDIA RTX 4090, 24564\n',
    );
    expect(gpus).toEqual([
      { vendor: 'nvidia', name: 'NVIDIA GeForce RTX 3060 Ti', vramMb: 8192 },
      { vendor: 'nvidia', name: 'NVIDIA RTX 4090', vramMb: 24564 },
    ]);
  });

  it('parses rocm-smi CSV and Windows VideoController JSON', () => {
    const rocm = parseRocmSmiCsv(
      'device, Card series, VRAM Total Memory (B)\ncard0, Radeon RX 7900 XTX, 25769803776\n',
    );
    expect(rocm).toEqual([
      { vendor: 'amd', name: 'Radeon RX 7900 XTX', vramMb: 24576 },
    ]);

    const win = parseWindowsVideoControllersJson(
      JSON.stringify([
        { Name: 'Microsoft Basic Display Adapter', AdapterRAM: 0 },
        { Name: 'AMD Radeon RX 7800 XT', AdapterRAM: 17179869184 },
      ]),
    );
    expect(win).toEqual([
      { vendor: 'amd', name: 'AMD Radeon RX 7800 XT', vramMb: 16384 },
    ]);
  });

  it('detects Linux KFD AMD GPUs and falls back cleanly to [] on CPU-only hosts', async () => {
    clearGpuDetectCache();
    const kfdGpus = await detectHostGpus({
      platform: 'linux',
      execImpl: async () => ({
        exitCode: 1,
        signal: null,
        stdout: '',
        stderr: 'not found',
        timedOut: false,
        aborted: false,
      }),
      readDirImpl: async (dirPath) => {
        if (dirPath === '/sys/class/kfd/kfd/topology/nodes') return ['0', '1'];
        if (dirPath === '/sys/class/kfd/kfd/topology/nodes/1/mem_banks') return ['0'];
        throw new Error('ENOENT');
      },
      readFileImpl: async (filePath) => {
        if (filePath.endsWith('/nodes/0/properties')) return 'simd_count 0\ngfx_target_version 0\n';
        if (filePath.endsWith('/nodes/1/properties')) return 'simd_count 96\ngfx_target_version 110000\n';
        if (filePath.endsWith('/nodes/1/name')) return 'Navi 31\n';
        if (filePath.endsWith('/mem_banks/0/properties')) {
          return `heap_type 1\nsize_in_bytes ${24 * 1024 * 1024 * 1024}\n`;
        }
        throw new Error('ENOENT');
      },
    });
    expect(kfdGpus).toEqual([{ vendor: 'amd', name: 'AMD Navi 31', vramMb: 24576 }]);

    const empty = await detectHostGpus({
      platform: 'linux',
      execImpl: async () => {
        throw new Error('ENOENT');
      },
      readDirImpl: async () => {
        throw new Error('ENOENT');
      },
      readFileImpl: async () => {
        throw new Error('ENOENT');
      },
    });
    expect(empty).toEqual([]);
  });
});
