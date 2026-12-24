import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  decryptJson,
  decryptSecret,
  deriveSubkey,
  encryptJson,
  encryptSecret,
  isEncryptedSecret,
  parseEncryptionKey,
} from './crypto.js';

describe('AES-256-GCM secret encryption', () => {
  const keyBuf = randomBytes(32);
  const keyHex = keyBuf.toString('hex');
  const keyB64 = keyBuf.toString('base64');

  it('round-trips plaintext across Buffer, hex, and base64 keys', () => {
    const plaintext = 'ghp_superSecretToken_1234567890_🚀';
    const ctFromHex = encryptSecret(plaintext, keyHex);

    expect(isEncryptedSecret(ctFromHex)).toBe(true);
    expect(ctFromHex.startsWith('v1:')).toBe(true);
    expect(ctFromHex.split(':')).toHaveLength(4);

    expect(decryptSecret(ctFromHex, keyBuf)).toBe(plaintext);
    expect(decryptSecret(ctFromHex, keyHex)).toBe(plaintext);
    expect(decryptSecret(ctFromHex, keyB64)).toBe(plaintext);
  });

  it('round-trips empty string and generates unique IVs per call', () => {
    const ct1 = encryptSecret('same-secret', keyHex);
    const ct2 = encryptSecret('same-secret', keyHex);
    expect(ct1).not.toBe(ct2);
    expect(decryptSecret(ct1, keyHex)).toBe('same-secret');
    expect(decryptSecret(ct2, keyHex)).toBe('same-secret');

    const emptyCt = encryptSecret('', keyHex);
    expect(decryptSecret(emptyCt, keyHex)).toBe('');
  });

  it('detects tampering in ciphertext, auth tag, and IV', () => {
    const encrypted = encryptSecret('sensitive-credential-value', keyBuf);
    const [version, ivB64, tagB64, ctB64] = encrypted.split(':') as [
      string,
      string,
      string,
      string,
    ];

    const flipFirstByte = (b64: string) => {
      const buf = Buffer.from(b64, 'base64');
      buf[0] = (buf[0] ?? 0) ^ 0xff;
      return buf.toString('base64');
    };

    const tamperedCt = [version, ivB64, tagB64, flipFirstByte(ctB64)].join(':');
    const tamperedTag = [version, ivB64, flipFirstByte(tagB64), ctB64].join(':');
    const tamperedIv = [version, flipFirstByte(ivB64), tagB64, ctB64].join(':');

    expect(() => decryptSecret(tamperedCt, keyBuf)).toThrow();
    expect(() => decryptSecret(tamperedTag, keyBuf)).toThrow();
    expect(() => decryptSecret(tamperedIv, keyBuf)).toThrow();
  });

  it('fails decryption with a wrong key', () => {
    const encrypted = encryptSecret('my-provider-api-key', keyBuf);
    const wrongKey = randomBytes(32);

    expect(() => decryptSecret(encrypted, wrongKey)).toThrow();
  });

  it('rejects malformed envelopes and invalid key lengths', () => {
    expect(() => parseEncryptionKey('too-short')).toThrow();
    expect(() => parseEncryptionKey(randomBytes(16))).toThrow();
    expect(() => decryptSecret('v2:aaa:bbb:ccc', keyBuf)).toThrow(/Unsupported encrypted secret version/);
    expect(() => decryptSecret('not-valid', keyBuf)).toThrow(/Invalid encrypted secret format/);
  });

  it('round-trips structured JSON credentials via encryptJson / decryptJson', () => {
    const creds = {
      apiKey: 'sk-ant-api03-secret',
      orgId: 'org_12345',
      headers: { 'x-custom': 'enabled' },
    };

    const encrypted = encryptJson(creds, keyHex);
    expect(encrypted).not.toContain('sk-ant-api03-secret');
    expect(decryptJson<typeof creds>(encrypted, keyB64)).toEqual(creds);
  });

  it('derives distinct domain-separated 32-byte subkeys via HKDF', () => {
    const a = deriveSubkey(keyBuf, 'agentmesh-memory-turn-token-v1');
    const b = deriveSubkey(keyBuf, 'agentmesh-strata-proxy-token-v1');
    const aAgain = deriveSubkey(keyHex, 'agentmesh-memory-turn-token-v1');

    expect(a.length).toBe(32);
    expect(b.length).toBe(32);
    expect(a.equals(b)).toBe(false);
    expect(a.equals(keyBuf)).toBe(false);
    expect(a.equals(aAgain)).toBe(true);
  });
});
