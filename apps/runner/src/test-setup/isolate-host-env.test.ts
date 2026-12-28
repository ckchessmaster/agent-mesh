import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

function isInsideDir(candidate: string | undefined, parent: string): boolean {
  if (!candidate) return false;
  const resolvedCandidate = path.resolve(candidate);
  const resolvedParent = path.resolve(parent);
  return (
    resolvedCandidate === resolvedParent ||
    resolvedCandidate.startsWith(resolvedParent + path.sep)
  );
}

describe('isolate-host-env Vitest sandbox', () => {
  it('redirects all credential/state env vars into os.tmpdir()', () => {
    const tmpRoot = os.tmpdir();
    const vars = [
      'HOME',
      'USERPROFILE',
      'XDG_CONFIG_HOME',
      'APPDATA',
      'LOCALAPPDATA',
      'STATE_ROOT',
    ] as const;

    for (const name of vars) {
      const val = process.env[name];
      expect(val, `${name} should be defined`).toBeTruthy();
      expect(isInsideDir(val, tmpRoot), `${name} (${val}) must be inside ${tmpRoot}`).toBe(true);
      expect(val).not.toBe('/home/node');
      expect(val).not.toBe('/root');
      expect(val).not.toBe('/workspaces/.state');
    }
  });
});
