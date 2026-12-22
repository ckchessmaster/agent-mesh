import { describe, expect, it } from 'vitest';
import {
  InMemoryMcpKeyStore,
  McpKeyConflictError,
  McpKeyValidationError,
} from './mcp-key-store.js';

const READ_ONLY = ['memories:read', 'skills:read'] as const;

describe('InMemoryMcpKeyStore', () => {
  const setup = () => ({ store: new InMemoryMcpKeyStore() });

  it('creates a key with the amm_ prefix and verifies it', async () => {
    const { store } = setup();
    const { mcpKey, key } = await store.create('Agent One', { scopes: READ_ONLY });
    expect(key.startsWith('amm_')).toBe(true);
    expect(mcpKey.name).toBe('Agent One');
    expect(mcpKey.keyPrefix.startsWith('amm_')).toBe(true);
    expect(mcpKey.scopes).toEqual([...READ_ONLY]);
    expect(mcpKey.allowedProjectIds).toBeNull();
    expect(mcpKey.enabled).toBe(true);
    expect(mcpKey.revokedAt).toBeNull();

    const verified = await store.verifyKey(key);
    expect(verified?.id).toBe(mcpKey.id);

    // The raw key is never persisted on the DTO.
    const listed = await store.list();
    expect(JSON.stringify(listed)).not.toContain(key);
    expect(JSON.stringify(listed)).not.toContain('keyHash');
  });

  it('rejects duplicate names with 409', async () => {
    const { store } = setup();
    await store.create('Dup', { scopes: READ_ONLY });
    await expect(store.create('dup', { scopes: READ_ONLY })).rejects.toBeInstanceOf(
      McpKeyConflictError,
    );
  });

  it('rejects empty and unknown scopes', async () => {
    const { store } = setup();
    await expect(store.create('No scopes', { scopes: [] })).rejects.toBeInstanceOf(
      McpKeyValidationError,
    );
    await expect(
      store.create('Bad scope', { scopes: ['memories:read', 'bogus:scope'] }),
    ).rejects.toBeInstanceOf(McpKeyValidationError);
    await expect(
      store.update('missing', { scopes: [] }),
    ).resolves.toBeNull();
  });

  it('normalizes empty project allowlists to null (all projects)', async () => {
    const { store } = setup();
    const { mcpKey } = await store.create('All', {
      scopes: READ_ONLY,
      allowedProjectIds: [],
    });
    expect(mcpKey.allowedProjectIds).toBeNull();

    const scoped = await store.create('Scoped', {
      scopes: READ_ONLY,
      allowedProjectIds: ['proj-1', 'proj-1', ' proj-2 '],
    });
    expect(scoped.mcpKey.allowedProjectIds).toEqual(['proj-1', 'proj-2']);
  });

  it('does not authenticate disabled, revoked, or expired keys', async () => {
    const { store } = setup();
    const disabled = await store.create('Disabled', { scopes: READ_ONLY, enabled: false });
    expect(await store.verifyKey(disabled.key)).toBeNull();

    const revoked = await store.create('Revoked', { scopes: READ_ONLY });
    await store.update(revoked.mcpKey.id, { revoked: true });
    expect(await store.verifyKey(revoked.key)).toBeNull();
    const revokedDto = await store.getById(revoked.mcpKey.id);
    expect(revokedDto?.revokedAt).toBeTruthy();
    expect(revokedDto?.enabled).toBe(false);

    const expired = await store.create('Expired', {
      scopes: READ_ONLY,
      expiresAt: new Date('2026-01-01T00:00:00Z'),
    });
    expect(await store.verifyKey(expired.key, new Date('2026-06-01T00:00:00Z'))).toBeNull();
    expect(await store.verifyKey(expired.key, new Date('2025-06-01T00:00:00Z'))).not.toBeNull();
  });

  it('never verifies keys without the amm_ prefix', async () => {
    const { store } = setup();
    // Even if an `am_...` inference key hash somehow collided, the prefix gate
    // must reject it before any lookup.
    expect(await store.verifyKey('am_notanmcpkey')).toBeNull();
    expect(await store.verifyKey('amm_')).toBeNull();
    expect(await store.verifyKey('')).toBeNull();
  });

  it('updates scopes, projects, expiry, and deletes keys', async () => {
    const { store } = setup();
    const { mcpKey } = await store.create('Mutable', { scopes: READ_ONLY });

    const updated = await store.update(mcpKey.id, {
      name: 'Mutable II',
      scopes: ['memories:read', 'sessions:write'],
      allowedProjectIds: ['proj-9'],
      expiresAt: new Date('2027-01-01T00:00:00Z'),
    });
    expect(updated?.name).toBe('Mutable II');
    expect(updated?.scopes).toEqual(['memories:read', 'sessions:write']);
    expect(updated?.allowedProjectIds).toEqual(['proj-9']);
    expect(updated?.expiresAt).toBe('2027-01-01T00:00:00.000Z');

    expect(await store.delete(mcpKey.id)).toBe(true);
    expect(await store.delete(mcpKey.id)).toBe(false);
    expect(await store.getById(mcpKey.id)).toBeNull();
  });

  it('records usage best-effort', async () => {
    const { store } = setup();
    const { mcpKey } = await store.create('Used', { scopes: READ_ONLY });
    expect((await store.getById(mcpKey.id))?.lastUsedAt).toBeNull();
    await store.recordUsage(mcpKey.id);
    expect((await store.getById(mcpKey.id))?.lastUsedAt).toBeTruthy();
    // Unknown ids are a no-op.
    await expect(store.recordUsage('nope')).resolves.toBeUndefined();
  });
});