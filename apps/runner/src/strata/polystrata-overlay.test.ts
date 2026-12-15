import { describe, expect, it } from 'vitest';
import { buildAndWriteOverlayConfig } from './polystrata-overlay.js';

describe('polystrata-overlay', () => {
  it('writes overlay JSON in stateRoot without mutating base PolyStrata config', async () => {
    const baseContent = JSON.stringify({
      family: 'qwen4exp',
      model: 'qwen4-35b-a3b',
      host: '0.0.0.0',
      port: 8080,
      api_key: 'sk-local',
      args: ['--max-context', '131072', '--gpu-layers', 'auto'],
    });
    const written = new Map<string, string>();

    const { overlay } = await buildAndWriteOverlayConfig({
      baseConfigPath: '/state/polystrata/terminal/strata-qwen4-35b-a3b.json',
      overlayPath: '/state/polystrata-overlay-default.json',
      model: 'qwen4-35b-a3b',
      expectedAccess: 'local',
      port: 8081,
      configuredContextTokens: 524_288,
      switchOnRequest: true,
      platform: 'linux',
      readFileImpl: async () => baseContent,
      writeFileImpl: async (p, c) => {
        written.set(p, c);
      },
    });

    expect(written.has('/state/polystrata/terminal/strata-qwen4-35b-a3b.json')).toBe(false);
    expect(overlay.host).toBe('127.0.0.1');
    expect(overlay.port).toBe(8081);
    expect(overlay.switch_on_request).toBe(true);
    expect(overlay.open_browser).toBe(false);
    expect(overlay.args).toEqual([
      '--max-context',
      '524288',
      '--gpu-layers',
      'auto',
      '--rope-scaling',
      'yarn',
      '--rope-scale',
      '2',
    ]);
  });
});
