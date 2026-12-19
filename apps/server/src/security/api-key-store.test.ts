import { describe, expect, it } from 'vitest';
import { InMemoryApiKeyStore } from './api-key-store.js';
import { ApiKeyConflictError } from './api-key-store.js';

describe('InMemoryApiKeyStore', () => {
  it('creates keys with the am_ prefix, hashed at rest, and returns the raw key once', async () => {
    const store = new InMemoryApiKeyStore();
    const { apiKey, key } = await store.create('Laptop App');

    expect(apiKey.id).toMatch(/^akey_/);
    expect(apiKey.name).toBe('Laptop App');
    expect(apiKey.enabled).toBe(true);
    expect(apiKey.revokedAt).toBeNull();
    expect(apiKey.lastUsedAt).toBeNull();
    expect(apiKey.allowedProviderIds).toBeNull();
    expect(apiKey.allowedModels).toBeNull();
    expect(key.startsWith('am_')).toBe(true);
    expect(apiKey.keyPrefix.startsWith('am_')).toBe(true);
    expect(apiKey.keyPrefix).not.toContain(key);
    // The DTO must never expose the hash or the raw key.
    expect(JSON.stringify(apiKey)).not.toContain(key);
  });

  it('verifies raw keys and rejects unknown keys', async () => {
    const store = new InMemoryApiKeyStore();
    const { apiKey, key } = await store.create('Verifier');

    const verified = await store.verifyKey(key);
    expect(verified?.id).toBe(apiKey.id);
    expect(verified?.name).toBe('Verifier');

    expect(await store.verifyKey('am_not_a_real_key')).toBeNull();
    expect(await store.verifyKey('')).toBeNull();
    expect(await store.verifyKey('   ')).toBeNull();
  });

  it('enforces unique names (case-insensitive) with a conflict error', async () => {
    const store = new InMemoryApiKeyStore();
    await store.create('Deploy Bot');
    await expect(store.create('deploy bot')).rejects.toBeInstanceOf(ApiKeyConflictError);
  });

  it('never authenticates disabled or revoked keys', async () => {
    const store = new InMemoryApiKeyStore();
    const disabled = await store.create('Disabled', { enabled: false });
    expect(await store.verifyKey(disabled.key)).toBeNull();

    const enabled = await store.create('Will Revoke');
    const revoked = await store.update(enabled.apiKey.id, { revoked: true });
    expect(revoked?.revokedAt).toBeTruthy();
    expect(revoked?.enabled).toBe(false);
    expect(await store.verifyKey(enabled.key)).toBeNull();
  });

  it('normalizes scope allowlists: trims, dedupes, and maps empty arrays to null', async () => {
    const store = new InMemoryApiKeyStore();
    const { apiKey } = await store.create('Scoped', {
      allowedProviderIds: [' p1 ', 'p1', 'p2', ''],
      allowedModels: [],
    });
    expect(apiKey.allowedProviderIds).toEqual(['p1', 'p2']);
    expect(apiKey.allowedModels).toBeNull();

    const cleared = await store.update(apiKey.id, { allowedProviderIds: null });
    expect(cleared?.allowedProviderIds).toBeNull();
  });

  it('updates name, enabled, and scopes, and records usage', async () => {
    const store = new InMemoryApiKeyStore();
    const { apiKey, key } = await store.create('Original');

    const updated = await store.update(apiKey.id, {
      name: 'Renamed',
      enabled: false,
      allowedModels: ['qwen4-35b'],
    });
    expect(updated?.name).toBe('Renamed');
    expect(updated?.enabled).toBe(false);
    expect(updated?.allowedModels).toEqual(['qwen4-35b']);
    // Disabling blocks authentication even though the key itself is valid.
    expect(await store.verifyKey(key)).toBeNull();

    await store.update(apiKey.id, { enabled: true });
    expect((await store.verifyKey(key))?.id).toBe(apiKey.id);

    await store.recordUsage(apiKey.id);
    const listed = await store.list();
    expect(listed[0]?.lastUsedAt).toBeTruthy();
  });

  it('deletes keys', async () => {
    const store = new InMemoryApiKeyStore();
    const { apiKey, key } = await store.create('Doomed');
    expect(await store.delete(apiKey.id)).toBe(true);
    expect(await store.delete(apiKey.id)).toBe(false);
    expect(await store.verifyKey(key)).toBeNull();
    expect(await store.getById(apiKey.id)).toBeNull();
  });

  it('lists keys sorted by name', async () => {
    const store = new InMemoryApiKeyStore();
    await store.create('zeta');
    await store.create('alpha');
    const listed = await store.list();
    expect(listed.map((k) => k.name)).toEqual(['alpha', 'zeta']);
  });
});