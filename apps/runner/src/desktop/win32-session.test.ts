import { describe, expect, it, vi } from 'vitest';
import {
  computeShouldKeepAwake,
  Win32SessionMonitor,
  type Win32SessionRequest,
  type Win32SessionResponse,
  type Win32SessionTransport,
} from './win32-session.js';

function createMockSessionTransport(
  handler: (req: Win32SessionRequest) => Omit<Win32SessionResponse, 'id'>,
): { transport: Win32SessionTransport; requests: Win32SessionRequest[] } {
  const requests: Win32SessionRequest[] = [];
  const responseHandlers = new Set<(res: Win32SessionResponse) => void>();
  const exitHandlers = new Set<
    (code: number | null, signal: NodeJS.Signals | null, stderr: string) => void
  >();

  const transport: Win32SessionTransport = {
    send(req) {
      requests.push(req);
      const reply = handler(req);
      queueMicrotask(() => {
        for (const h of responseHandlers) {
          h({ id: req.id, ...reply });
        }
      });
    },
    onResponse(h) {
      responseHandlers.add(h);
      return () => responseHandlers.delete(h);
    },
    onExit(h) {
      exitHandlers.add(h);
      return () => exitHandlers.delete(h);
    },
    dispose: vi.fn(async () => {}),
  };

  return { transport, requests };
}

describe('Win32SessionMonitor & keep-awake policy', () => {
  it('computes keep-awake state accurately for every RUNNER_KEEP_AWAKE policy', () => {
    expect(
      computeShouldKeepAwake({
        policy: 'accepting_work',
        acceptingWork: true,
        computerUseActive: false,
      }),
    ).toBe(true);
    expect(
      computeShouldKeepAwake({
        policy: 'accepting_work',
        acceptingWork: false,
        computerUseActive: true,
      }),
    ).toBe(false);

    expect(
      computeShouldKeepAwake({
        policy: 'computer_use',
        acceptingWork: true,
        computerUseActive: false,
      }),
    ).toBe(false);
    expect(
      computeShouldKeepAwake({
        policy: 'computer_use',
        acceptingWork: false,
        computerUseActive: true,
      }),
    ).toBe(true);

    expect(
      computeShouldKeepAwake({
        policy: 'always',
        acceptingWork: false,
        computerUseActive: false,
      }),
    ).toBe(true);
    expect(
      computeShouldKeepAwake({
        policy: 'off',
        acceptingWork: true,
        computerUseActive: true,
      }),
    ).toBe(false);
  });

  it('sends deduplicated set_keep_awake commands, queries desktop lock state, and disposes cleanly', async () => {
    let locked = false;
    const { transport, requests } = createMockSessionTransport((req) => {
      if (req.op === 'is_locked') {
        return { ok: true, result: { locked } };
      }
      if (req.op === 'set_keep_awake') {
        return { ok: true, result: { enabled: req.params.enabled } };
      }
      return { ok: true, result: { disposed: true } };
    });

    const monitor = new Win32SessionMonitor({
      platform: 'win32',
      transportFactory: () => transport,
    });

    expect(monitor.isSupported).toBe(true);
    expect(await monitor.isDesktopLocked()).toBe(false);
    locked = true;
    expect(await monitor.isDesktopLocked()).toBe(true);

    await monitor.setKeepAwake(true);
    await monitor.setKeepAwake(true); // deduplicated
    await monitor.setKeepAwake(false);

    const keepAwakeCalls = requests.filter((r) => r.op === 'set_keep_awake');
    expect(keepAwakeCalls).toHaveLength(2);
    expect(keepAwakeCalls[0]?.params.enabled).toBe(true);
    expect(keepAwakeCalls[1]?.params.enabled).toBe(false);

    await monitor.dispose();
    expect(requests.some((r) => r.op === 'dispose')).toBe(true);
    expect(transport.dispose).toHaveBeenCalledTimes(1);
  });

  it('acts as a safe no-op on non-win32 platforms', async () => {
    const monitor = new Win32SessionMonitor({ platform: 'linux' });
    expect(monitor.isSupported).toBe(false);
    expect(await monitor.isDesktopLocked()).toBe(false);
    await expect(monitor.setKeepAwake(true)).resolves.toBeUndefined();
    await expect(monitor.dispose()).resolves.toBeUndefined();
  });
});
