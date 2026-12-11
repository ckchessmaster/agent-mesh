import os from 'node:os';
import { describe, expect, it, vi } from 'vitest';
import { StrataTelemetryCollector } from './strata-telemetry.js';

describe('StrataTelemetryCollector', () => {
  it('queries /metrics with Bearer auth and maps hardware, engine, and live fields', async () => {
    const fetchCalls: Array<{ url: string; auth?: string }> = [];
    const fetchImpl = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      fetchCalls.push({ url, auth: headers.get('authorization') ?? undefined });
      if (url.endsWith('/metrics')) {
        return new Response(
          JSON.stringify({
            engine: {
              model: 'qwen4-35b-a3b-gsq-rco-iq2_s',
              max_context: 262144,
              expert_cache_mib: 1741,
            },
            hardware: {
              gpu_util: 42,
              gpu_mem_used: 7_978_524_672,
              gpu_mem_total: 8_589_934_592,
              gpu_temp: 55,
              gpu_power: 115.42,
              gpu_power_limit: 200.0,
              gpu_pcie_rx_mb: 33.24,
              gpu_pcie_tx_mb: 5.58,
              cpu: 24.6,
              ram_used: 32 * 1024 * 1024 * 1024,
              ram_total: 48 * 1024 * 1024 * 1024,
              disk_read_mb: 1.25,
              disk_write_mb: 0.62,
              tok_s: 0.0,
              prefill_tok_s_mean: 0.0,
            },
            hardware_static: {
              gpu_name: 'NVIDIA GeForce RTX 3060 Ti',
            },
            live: {
              state: 'generating',
              prompt_tokens: 16384,
              tok_s: 78.44,
              prefill_tok_s_mean: 1210.5,
            },
          }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          },
        );
      }
      return new Response('not found', { status: 404 });
    });

    const collector = new StrataTelemetryCollector({
      runnerId: 'chris-desktop',
      send: vi.fn(),
      resolveEndpoint: async () => ({ port: 8080, apiKey: 'sk-strata-key' }),
      fetchImpl: fetchImpl as unknown as typeof fetch,
      nowImpl: () => Date.parse('2026-12-10T23:00:00.000Z'),
    });

    const sample = await collector.collect('default');

    expect(fetchCalls).toEqual([
      { url: 'http://127.0.0.1:8080/metrics', auth: 'Bearer sk-strata-key' },
    ]);
    expect(sample).toMatchObject({
      instanceId: 'default',
      capturedAt: '2026-12-10T23:00:00.000Z',
      modelId: 'qwen4-35b-a3b-gsq-rco-iq2_s',
      gpu: {
        name: 'NVIDIA GeForce RTX 3060 Ti',
        loadPct: 42,
        vramUsedMb: 7608.9,
        vramTotalMb: 8192,
        tempC: 55,
        powerW: 115.4,
        powerLimitW: 200,
        pcieRxMbPerSec: 33.2,
        pcieTxMbPerSec: 5.6,
      },
      cpuLoadPct: 25,
      memoryUsedMb: 32768,
      memoryTotalMb: 49152,
      diskReadMbPerSec: 1.3,
      diskWriteMbPerSec: 0.6,
      expertsCachedMb: 1741,
      contextTokens: 16384,
      contextWindowTokens: 262144,
      decodeTokensPerSec: 78.4,
      prefillTokensPerSec: 1210.5,
    });
  });

  it('falls back to nvidia-smi and os.cpus tick delta on Windows when /metrics is unavailable', async () => {
    let tick = 0;
    const fakeCpus = (): os.CpuInfo[] => {
      tick += 1;
      return [
        {
          model: 'Ryzen',
          speed: 3800,
          times: {
            user: tick === 1 ? 100 : 150,
            nice: 0,
            sys: tick === 1 ? 50 : 100,
            idle: tick === 1 ? 850 : 950,
            irq: 0,
          },
        },
      ];
    };

    const collector = new StrataTelemetryCollector({
      runnerId: 'chris-desktop',
      send: vi.fn(),
      resolvePort: async () => null,
      platform: 'win32',
      cpusImpl: fakeCpus,
      execImpl: vi.fn(async () => ({
        exitCode: 0,
        stdout: 'NVIDIA GeForce RTX 3060 Ti, 15, 7500, 8192, 45, 30.5, 200.0\n',
        stderr: '',
        timedOut: false,
      })),
    });

    const first = await collector.collect('default');
    expect(first.cpuLoadPct).toBe(0);
    expect(first.gpu).toMatchObject({
      name: 'NVIDIA GeForce RTX 3060 Ti',
      loadPct: 15,
      vramUsedMb: 7500,
      vramTotalMb: 8192,
      tempC: 45,
      powerW: 30.5,
      powerLimitW: 200,
    });

    const second = await collector.collect('default');
    // deltaTotal = (150+100+950) - (100+50+850) = 200; deltaIdle = 100 => 50%
    expect(second.cpuLoadPct).toBe(50);
  });
});
