import type { AuthVaultBundleFile, AuthVaultScopeType } from '../schemas/domain.js';

export type AipSessionInvalidReason =
  | 'invalid_json'
  | 'not_object'
  | 'missing_access_token'
  | 'missing_refresh_token'
  | 'invalid_expires_at'
  | 'invalid_credential_store'
  | 'signed_out'
  | 'revoked_empty_refresh';

export type AipSessionValidationResult =
  | { valid: true; status: 'signed_in' }
  | {
      valid: false;
      reason: AipSessionInvalidReason;
      detail: string;
      /**
       * True when the file itself fails `aip`'s storage decoder (causing
       * `aip: credential corrupt storage` on `status`/`token`/`logout`/`login`).
       * False for clean `signed_out` or revoked empty-refresh records that `aip`
       * can still open but must never be synced across the Auth Vault.
       */
      corruptForCli: boolean;
    };

export type AuthVaultBundleValidationResult =
  | { valid: true }
  | {
      valid: false;
      file: string;
      reason: AipSessionInvalidReason;
      detail: string;
      corruptForCli: boolean;
    };

const utf8Decoder = new TextDecoder('utf-8', { fatal: false });

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function decodeBase64ToBytes(contentBase64: string): Uint8Array | null {
  try {
    const binary = globalThis.atob(contentBase64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

/**
 * Validates raw `aip` `session.json` bytes against the live `aip` binary's
 * `decodeCredentials` / `validCredentialSession` storage contract.
 */
export function validateAipSessionJson(
  raw: string | Uint8Array,
  options: { nowMs?: number } = {},
): AipSessionValidationResult {
  const text = typeof raw === 'string' ? raw : utf8Decoder.decode(raw);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {
      valid: false,
      reason: 'invalid_json',
      detail: 'aip session.json is not valid JSON',
      corruptForCli: true,
    };
  }

  if (!isPlainObject(parsed)) {
    return {
      valid: false,
      reason: 'not_object',
      detail: 'aip session.json must be a JSON object',
      corruptForCli: true,
    };
  }

  if ('credential_store' in parsed && parsed.credential_store !== undefined) {
    const store = parsed.credential_store;
    if (!isPlainObject(store)) {
      return {
        valid: false,
        reason: 'invalid_credential_store',
        detail: 'aip credential_store must be an object',
        corruptForCli: true,
      };
    }
    if (store.version !== undefined && store.version !== 1) {
      return {
        valid: false,
        reason: 'invalid_credential_store',
        detail: `aip credential_store.version must be 1 (got ${String(store.version)})`,
        corruptForCli: true,
      };
    }
    if (store.state === 'signed_out') {
      if (
        parsed.access_token === '' &&
        parsed.refresh_token === '' &&
        parsed.expires_at === 0
      ) {
        return {
          valid: false,
          reason: 'signed_out',
          detail: 'aip session is signed out',
          corruptForCli: false,
        };
      }
      return {
        valid: false,
        reason: 'invalid_credential_store',
        detail: 'aip signed_out record has unexpected token/expiry fields',
        corruptForCli: true,
      };
    }
    if (store.state !== undefined && store.state !== 'signed_in') {
      return {
        valid: false,
        reason: 'invalid_credential_store',
        detail: `aip credential_store.state is invalid (${String(store.state)})`,
        corruptForCli: true,
      };
    }
  }

  if (typeof parsed.access_token !== 'string' || parsed.access_token.trim().length === 0) {
    return {
      valid: false,
      reason: 'missing_access_token',
      detail: 'aip session.json is missing a non-empty string access_token',
      corruptForCli: true,
    };
  }

  if (typeof parsed.refresh_token !== 'string') {
    return {
      valid: false,
      reason: 'missing_refresh_token',
      detail: 'aip session.json is missing string refresh_token',
      corruptForCli: true,
    };
  }

  if (
    typeof parsed.expires_at !== 'number' ||
    !Number.isFinite(parsed.expires_at) ||
    parsed.expires_at < 0
  ) {
    return {
      valid: false,
      reason: 'invalid_expires_at',
      detail: 'aip session.json expires_at must be a finite non-negative number',
      corruptForCli: true,
    };
  }

  const nowMs = options.nowMs ?? Date.now();
  if (
    parsed.refresh_token.trim().length === 0 &&
    (parsed.expires_at === 0 || parsed.expires_at * 1000 <= nowMs)
  ) {
    return {
      valid: false,
      reason: 'revoked_empty_refresh',
      detail: 'aip session has empty refresh_token and expired/zero expires_at (revoked)',
      corruptForCli: false,
    };
  }

  return { valid: true, status: 'signed_in' };
}

/**
 * Returns true if a vault-relative file path points to an `aip` `session.json` file.
 */
export function isAipSessionRelativePath(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
  return normalized === '.config/aip/session.json' || normalized === '.aip/session.json';
}

/**
 * Validates known credential files inside an Auth Vault bundle payload.
 * Non-`aip` companions and unrelated config files are left untouched.
 */
export function validateAuthVaultBundleFiles(
  bundle: {
    scopeType: AuthVaultScopeType;
    scopeKey: string;
    files: readonly AuthVaultBundleFile[];
  },
  options: { nowMs?: number } = {},
): AuthVaultBundleValidationResult {
  if (bundle.scopeType !== 'companion') {
    return { valid: true };
  }

  for (const file of bundle.files) {
    if (!isAipSessionRelativePath(file.relativePath)) {
      continue;
    }
    const bytes = decodeBase64ToBytes(file.contentBase64);
    if (!bytes) {
      return {
        valid: false,
        file: file.relativePath,
        reason: 'invalid_json',
        detail: 'aip session.json contentBase64 could not be decoded',
        corruptForCli: true,
      };
    }
    const result = validateAipSessionJson(bytes, options);
    if (!result.valid) {
      return {
        valid: false,
        file: file.relativePath,
        reason: result.reason,
        detail: result.detail,
        corruptForCli: result.corruptForCli,
      };
    }
  }

  return { valid: true };
}
