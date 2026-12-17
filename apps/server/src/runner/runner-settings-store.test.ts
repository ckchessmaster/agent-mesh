import { describe, expect, it } from 'vitest';
import { InMemoryRunnerSettingsStore } from './runner-settings-store.js';

describe('InMemoryRunnerSettingsStore', () => {
  it('stores, updates, lists, and clears maxConcurrentTurns per runnerId', async () => {
    const store = new InMemoryRunnerSettingsStore();

    expect(await store.get('homelab-runner-1')).toBeNull();
    expect(await store.list()).toEqual([]);

    const saved = await store.setMaxConcurrentTurns('homelab-runner-1', 12);
    expect(saved.runnerId).toBe('homelab-runner-1');
    expect(saved.maxConcurrentTurns).toBe(12);

    const fetched = await store.get('homelab-runner-1');
    expect(fetched?.maxConcurrentTurns).toBe(12);

    const cleared = await store.setMaxConcurrentTurns('homelab-runner-1', null);
    expect(cleared.maxConcurrentTurns).toBeNull();

    const list = await store.list();
    expect(list).toHaveLength(1);
    expect(list[0]?.maxConcurrentTurns).toBeNull();
  });

  it('rejects out-of-range maxConcurrentTurns values', async () => {
    const store = new InMemoryRunnerSettingsStore();
    await expect(store.setMaxConcurrentTurns('r1', 0)).rejects.toThrow();
    await expect(store.setMaxConcurrentTurns('r1', 65)).rejects.toThrow();
    await expect(store.setMaxConcurrentTurns('r1', Number.NaN)).rejects.toThrow();
  });
});
