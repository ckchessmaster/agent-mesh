import { describe, expect, it } from 'vitest';
import { UNKNOWN_PROVIDER_LABEL, resolveProvider } from './providers';

const directory = new Map([
  ['55d4f105-9826-4e40-8529-19f7b879e469', { name: 'Beeline Copilot', harnessType: 'copilot' }],
  ['ae418118-60f6-40cb-a344-113eaf11c26b', { name: 'Spence AI' }],
]);

describe('resolveProvider', () => {
  it('resolves a known provider id to its friendly name and harness', () => {
    expect(resolveProvider(directory, '55d4f105-9826-4e40-8529-19f7b879e469')).toEqual({
      label: 'Beeline Copilot',
      harness: 'copilot',
    });
  });

  it('resolves a known provider id without harness info', () => {
    expect(resolveProvider(directory, 'ae418118-60f6-40cb-a344-113eaf11c26b')).toEqual({
      label: 'Spence AI',
      harness: null,
    });
  });

  it('falls back to Unknown provider for an id missing from the directory', () => {
    expect(resolveProvider(directory, 'deadbeef-0000-0000-0000-000000000000').label).toBe(
      UNKNOWN_PROVIDER_LABEL,
    );
  });

  it('falls back to Unknown provider for null, undefined, or empty ids', () => {
    expect(resolveProvider(directory, null).label).toBe(UNKNOWN_PROVIDER_LABEL);
    expect(resolveProvider(directory, undefined).label).toBe(UNKNOWN_PROVIDER_LABEL);
    expect(resolveProvider(directory, '').label).toBe(UNKNOWN_PROVIDER_LABEL);
  });

  it('falls back to Unknown provider when the directory is missing or empty', () => {
    expect(resolveProvider(undefined, '55d4f105-9826-4e40-8529-19f7b879e469').label).toBe(
      UNKNOWN_PROVIDER_LABEL,
    );
    expect(resolveProvider(new Map(), '55d4f105-9826-4e40-8529-19f7b879e469').label).toBe(
      UNKNOWN_PROVIDER_LABEL,
    );
  });
});
