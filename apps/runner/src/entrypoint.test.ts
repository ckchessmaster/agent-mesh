import { describe, expect, it } from 'vitest';
import { detectIsEntryPoint } from './index.js';

describe('detectIsEntryPoint', () => {
  it('returns true when standaloneBinary define flag is enabled even with non-matching argv1', () => {
    expect(
      detectIsEntryPoint({
        standaloneBinary: true,
        isSea: false,
        argv1: 'C:\\AgentMesh\\runner\\other.js',
        metaMain: false,
        metaUrl: 'file:///B:/~BUN/root/index.ts',
      }),
    ).toBe(true);
  });

  it('returns true when running inside Node SEA', () => {
    expect(
      detectIsEntryPoint({
        standaloneBinary: false,
        isSea: true,
        argv1: '/usr/local/bin/agentmesh-runner',
        metaMain: false,
      }),
    ).toBe(true);
  });

  it('returns true for Bun compiled virtual filesystem paths', () => {
    expect(
      detectIsEntryPoint({
        standaloneBinary: false,
        isSea: false,
        argv1: 'B:\\~BUN\\root\\agentmesh-runner.exe',
        metaMain: false,
      }),
    ).toBe(true);

    expect(
      detectIsEntryPoint({
        standaloneBinary: false,
        isSea: false,
        argv1: '/$bunfs/root/agentmesh-runner',
        metaMain: false,
      }),
    ).toBe(true);
  });

  it('honors explicit metaMain boolean when provided', () => {
    expect(
      detectIsEntryPoint({
        standaloneBinary: false,
        isSea: false,
        argv1: '/workspaces/apps/runner/dist/other.js',
        metaMain: true,
      }),
    ).toBe(true);

    expect(
      detectIsEntryPoint({
        standaloneBinary: false,
        isSea: false,
        argv1: '/workspaces/apps/runner/dist/index.js',
        metaMain: false,
        metaUrl: 'file:///workspaces/apps/runner/dist/index.js',
      }),
    ).toBe(false);
  });

  it('matches resolved paths between metaUrl and argv1 including case-insensitive win32 paths', () => {
    expect(
      detectIsEntryPoint({
        standaloneBinary: false,
        isSea: false,
        argv1: '/workspaces/apps/runner/dist/index.js',
        metaUrl: 'file:///workspaces/apps/runner/dist/index.js',
        platform: 'linux',
      }),
    ).toBe(true);

    expect(
      detectIsEntryPoint({
        standaloneBinary: false,
        isSea: false,
        argv1: '/workspaces/apps/Runner/Dist/Index.js',
        metaUrl: 'file:///workspaces/apps/runner/dist/index.js',
        platform: 'win32',
      }),
    ).toBe(true);
  });

  it('returns false when imported as a module without matching argv1', () => {
    expect(
      detectIsEntryPoint({
        standaloneBinary: false,
        isSea: false,
        argv1: '/workspaces/apps/runner/src/entrypoint.test.ts',
        metaUrl: 'file:///workspaces/apps/runner/src/index.ts',
        platform: 'linux',
      }),
    ).toBe(false);

    expect(
      detectIsEntryPoint({
        standaloneBinary: false,
        isSea: false,
        argv1: '',
        metaUrl: 'file:///workspaces/apps/runner/src/index.ts',
      }),
    ).toBe(false);
  });
});
