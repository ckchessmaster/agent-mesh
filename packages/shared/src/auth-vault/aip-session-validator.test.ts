import { describe, expect, it } from 'vitest';
import {
  isAipSessionRelativePath,
  validateAipSessionJson,
  validateAuthVaultBundleFiles,
} from './aip-session-validator.js';

const NOW_MS = Date.UTC(2026, 11, 28, 0, 0, 0);
const FUTURE_EPOCH = Math.floor((NOW_MS + 3_600_000) / 1000);
const PAST_EPOCH = Math.floor((NOW_MS - 3_600_000) / 1000);

describe('validateAipSessionJson', () => {
  it('accepts valid legacy flat signed-in session JSON', () => {
    const res = validateAipSessionJson(
      JSON.stringify({
        access_token: 'tok-access',
        refresh_token: 'tok-refresh',
        expires_at: FUTURE_EPOCH,
      }),
      { nowMs: NOW_MS },
    );
    expect(res).toEqual({ valid: true, status: 'signed_in' });
  });

  it('accepts valid migrated credential_store signed_in session JSON', () => {
    const res = validateAipSessionJson(
      JSON.stringify({
        credential_store: { version: 1, state: 'signed_in' },
        access_token: 'tok-access',
        refresh_token: 'tok-refresh',
        expires_at: PAST_EPOCH,
      }),
      { nowMs: NOW_MS },
    );
    expect(res).toEqual({ valid: true, status: 'signed_in' });
  });

  it('accepts future-expiry session with empty refresh_token', () => {
    const res = validateAipSessionJson(
      new TextEncoder().encode(
        JSON.stringify({
          access_token: 'tok-access',
          refresh_token: '',
          expires_at: FUTURE_EPOCH,
        }),
      ),
      { nowMs: NOW_MS },
    );
    expect(res).toEqual({ valid: true, status: 'signed_in' });
  });

  it('rejects today outage fixture {"access":"v3"} as corruptForCli', () => {
    const res = validateAipSessionJson('{"access":"v3"}', { nowMs: NOW_MS });
    expect(res.valid).toBe(false);
    if (!res.valid) {
      expect(res.reason).toBe('missing_access_token');
      expect(res.corruptForCli).toBe(true);
    }
  });

  it('rejects empty object, malformed JSON, and non-object JSON', () => {
    expect(validateAipSessionJson('{}')).toMatchObject({
      valid: false,
      reason: 'missing_access_token',
      corruptForCli: true,
    });
    expect(validateAipSessionJson('{not json')).toMatchObject({
      valid: false,
      reason: 'invalid_json',
      corruptForCli: true,
    });
    expect(validateAipSessionJson('[]')).toMatchObject({
      valid: false,
      reason: 'not_object',
      corruptForCli: true,
    });
    expect(validateAipSessionJson('null')).toMatchObject({
      valid: false,
      reason: 'not_object',
      corruptForCli: true,
    });
  });

  it('rejects missing refresh_token, ISO-string expires_at, and negative expires_at', () => {
    expect(
      validateAipSessionJson(JSON.stringify({ access_token: 'a', expires_at: FUTURE_EPOCH })),
    ).toMatchObject({
      valid: false,
      reason: 'missing_refresh_token',
      corruptForCli: true,
    });
    expect(
      validateAipSessionJson(
        JSON.stringify({
          access_token: 'a',
          refresh_token: 'r',
          expires_at: '2026-12-28T00:00:00Z',
        }),
      ),
    ).toMatchObject({
      valid: false,
      reason: 'invalid_expires_at',
      corruptForCli: true,
    });
    expect(
      validateAipSessionJson(
        JSON.stringify({ access_token: 'a', refresh_token: 'r', expires_at: -1 }),
      ),
    ).toMatchObject({
      valid: false,
      reason: 'invalid_expires_at',
      corruptForCli: true,
    });
  });

  it('distinguishes clean signed_out from malformed signed_out', () => {
    expect(
      validateAipSessionJson(
        JSON.stringify({
          credential_store: { version: 1, state: 'signed_out' },
          access_token: '',
          refresh_token: '',
          expires_at: 0,
        }),
      ),
    ).toMatchObject({
      valid: false,
      reason: 'signed_out',
      corruptForCli: false,
    });

    expect(
      validateAipSessionJson(
        JSON.stringify({
          credential_store: { version: 1, state: 'signed_out' },
          access_token: 'stale',
          refresh_token: '',
          expires_at: 0,
        }),
      ),
    ).toMatchObject({
      valid: false,
      reason: 'invalid_credential_store',
      corruptForCli: true,
    });

    expect(
      validateAipSessionJson(
        JSON.stringify({
          credential_store: { version: 2, state: 'signed_in' },
          access_token: 'a',
          refresh_token: 'r',
          expires_at: FUTURE_EPOCH,
        }),
      ),
    ).toMatchObject({
      valid: false,
      reason: 'invalid_credential_store',
      corruptForCli: true,
    });
  });

  it('rejects revoked empty refresh_token with zero or past expires_at (non-corrupt)', () => {
    expect(
      validateAipSessionJson(
        JSON.stringify({ access_token: 'a', refresh_token: '', expires_at: 0 }),
        { nowMs: NOW_MS },
      ),
    ).toMatchObject({
      valid: false,
      reason: 'revoked_empty_refresh',
      corruptForCli: false,
    });

    expect(
      validateAipSessionJson(
        JSON.stringify({ access_token: 'a', refresh_token: '   ', expires_at: PAST_EPOCH }),
        { nowMs: NOW_MS },
      ),
    ).toMatchObject({
      valid: false,
      reason: 'revoked_empty_refresh',
      corruptForCli: false,
    });
  });
});

describe('isAipSessionRelativePath & validateAuthVaultBundleFiles', () => {
  it('matches .config/aip/session.json and .aip/session.json case-insensitively', () => {
    expect(isAipSessionRelativePath('.config/aip/session.json')).toBe(true);
    expect(isAipSessionRelativePath('.config\\aip\\session.json')).toBe(true);
    expect(isAipSessionRelativePath('./.aip/SESSION.JSON')).toBe(true);
    expect(isAipSessionRelativePath('.config/aip/config.json')).toBe(false);
    expect(isAipSessionRelativePath('.claude/.credentials.json')).toBe(false);
  });

  it('ignores non-aip files and harness bundles, rejects corrupt aip session files', () => {
    expect(
      validateAuthVaultBundleFiles({
        scopeType: 'harness',
        scopeKey: 'claude',
        files: [
          {
            relativePath: '.config/aip/session.json',
            contentBase64: Buffer.from('{"access":"v3"}').toString('base64'),
          },
        ],
      }),
    ).toEqual({ valid: true });

    expect(
      validateAuthVaultBundleFiles({
        scopeType: 'companion',
        scopeKey: 'other-cli',
        files: [
          {
            relativePath: '.other/config.json',
            contentBase64: Buffer.from('{"access":"v3"}').toString('base64'),
          },
        ],
      }),
    ).toEqual({ valid: true });

    expect(
      validateAuthVaultBundleFiles({
        scopeType: 'companion',
        scopeKey: 'aip',
        files: [
          {
            relativePath: '.config/aip/session.json',
            contentBase64: Buffer.from('{"access":"v3"}').toString('base64'),
          },
        ],
      }),
    ).toMatchObject({
      valid: false,
      file: '.config/aip/session.json',
      reason: 'missing_access_token',
      corruptForCli: true,
    });
  });
});
