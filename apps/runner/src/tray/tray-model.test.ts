import { describe, expect, it } from 'vitest';
import type { RunnerStrataStatus } from '@agentmesh/shared';
import {
  MAX_WINDOWS_NOTIFY_ICON_TOOLTIP_LENGTH,
  buildTrayStateSnapshot,
  computeTrayIconState,
  deriveWebUiUrl,
  formatTrayTooltip,
  isStrataInstanceRunning,
  shouldConfirmBeforeExit,
  truncateTooltip,
} from './tray-model.js';

function makeStrataStatus(overrides: Partial<RunnerStrataStatus> = {}): RunnerStrataStatus {
  return {
    instanceId: 'default',
    displayName: 'PolyStrata',
    installed: true,
    state: 'stopped',
    port: 8080,
    modelId: null,
    configuredModel: 'qwen-4b',
    installedModels: ['qwen-4b', 'llama-3b'],
    autoStartEnabled: false,
    idleStopMinutes: 0,
    lastError: null,
    ...overrides,
  } as RunnerStrataStatus;
}

describe('tray-model', () => {
  describe('computeTrayIconState', () => {
    it('returns error when draining', () => {
      expect(
        computeTrayIconState({
          connected: true,
          draining: true,
          activeTurnCount: 2,
        }),
      ).toBe('error');
    });

    it('returns reconnecting when disconnected', () => {
      expect(
        computeTrayIconState({
          connected: false,
          draining: false,
          activeTurnCount: 0,
        }),
      ).toBe('reconnecting');
    });

    it('returns error when Strata has an error while connected', () => {
      expect(
        computeTrayIconState({
          connected: true,
          draining: false,
          activeTurnCount: 0,
          hasStrataError: true,
        }),
      ).toBe('error');
    });

    it('returns busy when turns are active', () => {
      expect(
        computeTrayIconState({
          connected: true,
          draining: false,
          activeTurnCount: 3,
        }),
      ).toBe('busy');
    });

    it('returns connected when idle and healthy', () => {
      expect(
        computeTrayIconState({
          connected: true,
          draining: false,
          activeTurnCount: 0,
        }),
      ).toBe('connected');
    });
  });

  describe('deriveWebUiUrl', () => {
    it('converts ws/wss runner URLs to http/https origins', () => {
      expect(deriveWebUiUrl('wss://agents.example.com/ws/runner')).toBe(
        'https://agents.example.com',
      );
      expect(deriveWebUiUrl('ws://127.0.0.1:3001/ws/runner')).toBe('http://127.0.0.1:3001');
    });

    it('returns null for empty or invalid URLs', () => {
      expect(deriveWebUiUrl('')).toBeNull();
      expect(deriveWebUiUrl(null)).toBeNull();
      expect(deriveWebUiUrl('not-a-url')).toBeNull();
    });
  });

  describe('isStrataInstanceRunning', () => {
    it('treats active and transitional states as running', () => {
      for (const state of [
        'running',
        'starting',
        'switching_model',
        'installing_model',
        'bootstrapping',
        'stopping',
      ]) {
        expect(isStrataInstanceRunning(state)).toBe(true);
      }
      for (const state of ['stopped', 'uninstalled', 'unloaded', 'error', null]) {
        expect(isStrataInstanceRunning(state)).toBe(false);
      }
    });
  });

  describe('truncateTooltip / formatTrayTooltip', () => {
    it('caps tooltip length at 63 characters with ellipsis', () => {
      // .NET Framework 4.x (PowerShell 5.1) NotifyIcon.Text throws for
      // strings >= 64 chars; the hard cap must match.
      expect(MAX_WINDOWS_NOTIFY_ICON_TOOLTIP_LENGTH).toBe(63);
      const long = 'a'.repeat(200);
      const result = truncateTooltip(long);
      expect(result.length).toBe(MAX_WINDOWS_NOTIFY_ICON_TOOLTIP_LENGTH);
      expect(result.endsWith('…')).toBe(true);
    });

    it('formats concise status tooltip', () => {
      const tip = formatTrayTooltip({
        runnerId: 'win-pc',
        version: '3.2.1',
        connected: true,
        draining: false,
        activeTurnCount: 1,
        hasRunningStrata: true,
      });
      expect(tip).toBe('AgentMesh: win-pc · 1 active turn · Strata active · v3.2.1');
    });

    // Regression (tray worker crash on active turns): the full tooltip for
    // 'Chloe Laptop' + v3.31.2 with an active turn is 65 chars, which throws
    // ArgumentOutOfRangeException under .NET Framework 4.x and kills the
    // tray worker. Every realistic state must stay <= 63 chars.
    describe('63-char NotifyIcon.Text budget (Chloe Laptop / v3.31.2)', () => {
      const base = {
        runnerId: 'Chloe Laptop',
        version: '3.31.2',
      };

      it('keeps the full idle format when it fits (61 chars)', () => {
        const tip = formatTrayTooltip({
          ...base,
          connected: true,
          draining: false,
          activeTurnCount: 0,
          hasRunningStrata: true,
        });
        expect(tip).toBe('AgentMesh: Chloe Laptop · Connected · Strata active · v3.31.2');
        expect(tip.length).toBe(61);
      });

      it('compacts the extra note for an active turn, preserving the full version', () => {
        const tip = formatTrayTooltip({
          ...base,
          connected: true,
          draining: false,
          activeTurnCount: 1,
          hasRunningStrata: true,
        });
        expect(tip).toBe('AgentMesh: Chloe Laptop · 1 active turn · Strata · v3.31.2');
        expect(tip.length).toBeLessThanOrEqual(MAX_WINDOWS_NOTIFY_ICON_TOOLTIP_LENGTH);
        expect(tip).toContain('v3.31.2');
      });

      it('stays within budget for 2 active turns', () => {
        const tip = formatTrayTooltip({
          ...base,
          connected: true,
          draining: false,
          activeTurnCount: 2,
          hasRunningStrata: true,
        });
        expect(tip.length).toBeLessThanOrEqual(MAX_WINDOWS_NOTIFY_ICON_TOOLTIP_LENGTH);
        expect(tip).toContain('v3.31.2');
      });

      it('stays within budget while draining', () => {
        const tip = formatTrayTooltip({
          ...base,
          connected: true,
          draining: true,
          activeTurnCount: 0,
          hasRunningStrata: true,
        });
        expect(tip.length).toBeLessThanOrEqual(MAX_WINDOWS_NOTIFY_ICON_TOOLTIP_LENGTH);
        expect(tip).toContain('Chloe Laptop');
        expect(tip).toContain('v3.31.2');
      });

      it('stays within budget while reconnecting', () => {
        const tip = formatTrayTooltip({
          ...base,
          connected: false,
          draining: false,
          activeTurnCount: 0,
          hasRunningStrata: true,
        });
        expect(tip.length).toBeLessThanOrEqual(MAX_WINDOWS_NOTIFY_ICON_TOOLTIP_LENGTH);
        expect(tip).toContain('v3.31.2');
      });

      it('stays within budget with a Strata error note', () => {
        const tip = formatTrayTooltip({
          ...base,
          connected: true,
          draining: false,
          activeTurnCount: 0,
          hasRunningStrata: true,
          errorNote: 'Strata error (PolyStrata)',
        });
        expect(tip.length).toBeLessThanOrEqual(MAX_WINDOWS_NOTIFY_ICON_TOOLTIP_LENGTH);
        expect(tip).toContain('v3.31.2');
      });

      it('hard-truncates with ellipsis for a very long runner ID', () => {
        const tip = formatTrayTooltip({
          runnerId: 'x'.repeat(100),
          version: '3.31.2',
          connected: true,
          draining: false,
          activeTurnCount: 1,
          hasRunningStrata: true,
        });
        expect(tip.length).toBe(MAX_WINDOWS_NOTIFY_ICON_TOOLTIP_LENGTH);
        expect(tip.endsWith('…')).toBe(true);
      });
    });
  });

  describe('buildTrayStateSnapshot', () => {
    it('builds sorted models and detects running Strata', () => {
      const snap = buildTrayStateSnapshot({
        runnerId: 'win-pc',
        version: '3.0.0',
        connected: true,
        draining: false,
        activeTurnCount: 0,
        serverWsUrl: 'wss://agents.example.com/ws/runner',
        logFilePath: 'C:\\AgentMesh\\runner.log',
        runnerDir: 'C:\\AgentMesh',
        autostartInstalled: true,
        autostartSupported: true,
        strataStatuses: [makeStrataStatus({ state: 'running', modelId: 'qwen-4b' })],
        clearingRam: false,
        pendingActionLabel: null,
      });
      expect(snap.hasRunningStrata).toBe(true);
      expect(snap.webUiUrl).toBe('https://agents.example.com');
      expect(snap.strataInstances[0]?.installedModels).toEqual(['llama-3b', 'qwen-4b']);
      expect(snap.iconState).toBe('connected');
    });
  });

  describe('shouldConfirmBeforeExit', () => {
    it('returns null when no active turns', () => {
      expect(shouldConfirmBeforeExit(0, 'quit')).toBeNull();
    });

    it('returns confirmation copy when turns are active', () => {
      const q = shouldConfirmBeforeExit(2, 'quit_and_stop_strata');
      expect(q?.title).toBe('Quit AgentMesh Runner?');
      expect(q?.message).toContain('2 active turns');
      expect(q?.message).toContain('Stopping Strata');
    });
  });
});
