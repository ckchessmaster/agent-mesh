import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  InMemoryCliAuthVaultStore,
  InvalidAuthVaultBundleError,
} from './cli-auth-vault-store.js';

function aipSessionB64(tok: string): string {
  return Buffer.from(
    JSON.stringify({
      access_token: tok,
      refresh_token: `refresh_${tok}`,
      expires_at: 4_102_444_800,
    }),
  ).toString('base64');
}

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

  it('rejects stale refresh upserts via optimistic CAS unless force=true', async () => {
    const store = new InMemoryCliAuthVaultStore(randomBytes(32));
    const v1 = await store.upsertBundle({
      scopeType: 'companion',
      scopeKey: 'aip',
      contentHash: 'h1',
      files: [{ relativePath: '.config/aip/session.json', contentBase64: aipSessionB64('v1') }],
    });
    expect(v1.metadata.version).toBe(1);

    const v2 = await store.upsertBundle({
      scopeType: 'companion',
      scopeKey: 'aip',
      contentHash: 'h2',
      expectedVersion: 1,
      files: [{ relativePath: '.config/aip/session.json', contentBase64: aipSessionB64('v2') }],
    });
    expect(v2.changed).toBe(true);
    expect(v2.metadata.version).toBe(2);

    // Stale refresh claiming baseVersion=1 must be rejected
    const stale = await store.upsertBundle({
      scopeType: 'companion',
      scopeKey: 'aip',
      contentHash: 'h-stale',
      expectedVersion: 1,
      files: [{ relativePath: '.config/aip/session.json', contentBase64: aipSessionB64('stale') }],
    });
    expect(stale.changed).toBe(false);
    expect(stale.rejectedReason).toBe('stale_version');
    expect(stale.metadata.version).toBe(2);

    // Explicit login/capture (force=true) always wins
    const forced = await store.upsertBundle({
      scopeType: 'companion',
      scopeKey: 'aip',
      contentHash: 'h-login',
      expectedVersion: 1,
      force: true,
      files: [{ relativePath: '.config/aip/session.json', contentBase64: aipSessionB64('fresh') }],
    });
    expect(forced.changed).toBe(true);
    expect(forced.rejectedReason).toBeNull();
    expect(forced.metadata.version).toBe(3);
  });

  it('rejects corrupt, signed_out, and revoked aip session payloads', async () => {
    const store = new InMemoryCliAuthVaultStore(randomBytes(32));
    const badPayloads = [
      '{"access":"v3"}',
      JSON.stringify({
        credential_store: { version: 1, state: 'signed_out' },
        access_token: '',
        refresh_token: '',
        expires_at: 0,
      }),
      JSON.stringify({
        access_token: 'tok',
        refresh_token: '',
        expires_at: 0,
      }),
    ];
    for (const payload of badPayloads) {
      await expect(
        store.upsertBundle({
          scopeType: 'companion',
          scopeKey: 'aip',
          contentHash: `bad-${payload.length}`,
          files: [
            {
              relativePath: '.config/aip/session.json',
              contentBase64: Buffer.from(payload).toString('base64'),
            },
          ],
        }),
      ).rejects.toBeInstanceOf(InvalidAuthVaultBundleError);
    }
    expect(await store.listMetadata()).toHaveLength(0);
  });
});
