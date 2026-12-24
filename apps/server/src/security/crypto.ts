import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';

const ALGORITHM = 'aes-256-gcm';
const KEY_BYTES = 32;
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;
const FORMAT_VERSION = 'v1';

const HEX_64_REGEX = /^[0-9a-fA-F]{64}$/;
const BASE64_REGEX = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * Parses and validates a 32-byte AES-256 encryption key from a Buffer,
 * 64-character hex string, or base64-encoded 32-byte string.
 */
export function parseEncryptionKey(key: string | Buffer): Buffer {
  if (Buffer.isBuffer(key)) {
    if (key.length !== KEY_BYTES) {
      throw new Error(`Encryption key must be exactly ${KEY_BYTES} bytes, got ${key.length}`);
    }
    return key;
  }

  const trimmed = key.trim();
  if (!trimmed) {
    throw new Error('Encryption key must not be empty');
  }

  if (HEX_64_REGEX.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }

  if (BASE64_REGEX.test(trimmed)) {
    const decoded = Buffer.from(trimmed, 'base64');
    if (decoded.length === KEY_BYTES) {
      return decoded;
    }
  }

  throw new Error(
    `Encryption key must be a 32-byte hex string (64 hex chars) or base64-encoded 32-byte value`,
  );
}

/**
 * Encrypts a UTF-8 plaintext string using AES-256-GCM.
 * Format: `v1:<iv_b64>:<tag_b64>:<ct_b64>`
 */
export function encryptSecret(plaintext: string, key: string | Buffer): string {
  const keyBuf = parseEncryptionKey(key);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, keyBuf, iv, {
    authTagLength: AUTH_TAG_BYTES,
  });

  const ciphertext = Buffer.concat([
    cipher.update(plaintext, 'utf8'),
    cipher.final(),
  ]);
  const authTag = cipher.getAuthTag();

  return [
    FORMAT_VERSION,
    iv.toString('base64'),
    authTag.toString('base64'),
    ciphertext.toString('base64'),
  ].join(':');
}

/**
 * Decrypts a versioned AES-256-GCM ciphertext (`v1:<iv_b64>:<tag_b64>:<ct_b64>`).
 * Throws if format is invalid, auth tag verification fails, or key is wrong.
 */
export function decryptSecret(ciphertext: string, key: string | Buffer): string {
  const keyBuf = parseEncryptionKey(key);
  const parts = ciphertext.split(':');
  if (parts.length !== 4) {
    throw new Error('Invalid encrypted secret format: expected 4 colon-separated segments');
  }

  const [version, ivB64, tagB64, ctB64] = parts;
  if (version !== FORMAT_VERSION) {
    throw new Error(`Unsupported encrypted secret version: ${version}`);
  }
  if (!ivB64 || !tagB64 || ctB64 === undefined) {
    throw new Error('Invalid encrypted secret format: missing segment');
  }

  const iv = Buffer.from(ivB64, 'base64');
  const authTag = Buffer.from(tagB64, 'base64');
  const encrypted = Buffer.from(ctB64, 'base64');

  if (iv.length !== IV_BYTES) {
    throw new Error(`Invalid IV length: expected ${IV_BYTES} bytes, got ${iv.length}`);
  }
  if (authTag.length !== AUTH_TAG_BYTES) {
    throw new Error(
      `Invalid auth tag length: expected ${AUTH_TAG_BYTES} bytes, got ${authTag.length}`,
    );
  }

  const decipher = createDecipheriv(ALGORITHM, keyBuf, iv, {
    authTagLength: AUTH_TAG_BYTES,
  });
  decipher.setAuthTag(authTag);

  const decrypted = Buffer.concat([
    decipher.update(encrypted),
    decipher.final(),
  ]);
  return decrypted.toString('utf8');
}

/**
 * Serializes a JSON-compatible value and encrypts it with AES-256-GCM.
 */
export function encryptJson<T>(value: T, key: string | Buffer): string {
  return encryptSecret(JSON.stringify(value), key);
}

/**
 * Decrypts and parses a JSON payload encrypted with `encryptJson`.
 */
export function decryptJson<T = unknown>(ciphertext: string, key: string | Buffer): T {
  const plaintext = decryptSecret(ciphertext, key);
  return JSON.parse(plaintext) as T;
}

/**
 * Derives a domain-separated 32-byte subkey from a master key using HKDF-SHA256.
 * Use distinct `info` labels per token/purpose so signatures cannot be replayed
 * across unrelated subsystems.
 */
export function deriveSubkey(masterKey: string | Buffer, info: string): Buffer {
  const keyBuf = parseEncryptionKey(masterKey);
  return Buffer.from(hkdfSync('sha256', keyBuf, Buffer.alloc(0), info, KEY_BYTES));
}

/**
 * Returns true if the input matches the `v1:<iv>:<tag>:<ct>` envelope structure.
 */
export function isEncryptedSecret(value: string): boolean {
  const parts = value.split(':');
  return parts.length === 4 && parts[0] === FORMAT_VERSION && Boolean(parts[1]) && Boolean(parts[2]);
}
