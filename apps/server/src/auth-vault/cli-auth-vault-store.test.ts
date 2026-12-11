import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { InMemoryCliAuthVaultStore } from './cli-auth-vault-store.js';

describe('CliAuthVaultStore', () => {
  it('encrypts bundles at rest, deduplicates identical content hashes, and bumps version on change', async () => {
    const key = randomBytes(32);
    const store = new InMemoryCliAuthVaultStore(key);

    const first = await store.upsertBundle({
      scopeType: 'harness',
      scopeKey: 'claude',
      cliProfile: 'work',
      contentHash: 'hash-v1',
      sourceRunnerId: 'k8s-runner-1',
      sourcePlatform: 'linux',
      accountHint: 'dev@acme.com',
      files: [
        {
          relativePath: '.credentials.json',
          contentBase64: Buffer.from('{"claudeAiOauth":{"accessToken":"tok1"}}').toString('base64'),
          mode: 0o600,
        },
      ],
    });

    expect(first.changed).toBe(true);
    expect(first.metadata.version).toBe(1);
    expect(first.metadata.accountHint).toBe('dev@acme.com');
    expect(first.metadata.fileCount).toBe(1);

    // Metadata list never includes secret file payloads
    const list = await store.listMetadata();
    expect(list).toHaveLength(1);
    expect((list[0] as unknown as Record<string, unknown>).files).toBeUndefined();
    expect((list[0] as unknown as Record<string, unknown>).encryptedBundle).toBeUndefined();

    // Idempotent upsert with same contentHash does not bump version
    const same = await store.upsertBundle({
      scopeType: 'harness',
      scopeKey: 'claude',
      cliProfile: 'work',
      contentHash: 'hash-v1',
      files: [
        {
          relativePath: '.credentials.json',
          contentBase64: Buffer.from('{"claudeAiOauth":{"accessToken":"tok1"}}').toString('base64'),
        },
      ],
    });
    expect(same.changed).toBe(false);
    expect(same.metadata.version).toBe(1);

    // Updated contentHash bumps version and updates decrypted payload
    const updated = await store.upsertBundle({
      scopeType: 'harness',
      scopeKey: 'claude',
      cliProfile: 'work',
      contentHash: 'hash-v2',
      files: [
        {
          relativePath: '.credentials.json',
          contentBase64: Buffer.from('{"claudeAiOauth":{"accessToken":"tok2"}}').toString('base64'),
        },
      ],
    });
    expect(updated.changed).toBe(true);
    expect(updated.metadata.version).toBe(2);

    const decrypted = await store.getDecryptedBundle('harness', 'claude', 'work');
    expect(decrypted?.version).toBe(2);
    expect(decrypted?.files[0]?.relativePath).toBe('.credentials.json');
    expect(Buffer.from(decrypted!.files[0]!.contentBase64, 'base64').toString('utf8')).toContain('tok2');

    // Delete returns removed metadata
    const deleted = await store.deleteBundle(updated.metadata.id);
    expect(deleted?.id).toBe(updated.metadata.id);
    expect(await store.listMetadata()).toHaveLength(0);
    expect(await store.deleteBundle('non-existent')).toBeNull();
  });
});
