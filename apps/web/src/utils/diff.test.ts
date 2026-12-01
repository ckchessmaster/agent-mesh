import { describe, expect, it } from 'vitest';
import { parseUnifiedDiff } from './diff';

describe('parseUnifiedDiff', () => {
  it('returns empty array for blank input', () => {
    expect(parseUnifiedDiff('')).toEqual([]);
    expect(parseUnifiedDiff('   \n')).toEqual([]);
  });

  it('parses multi-file unified diffs with line numbers and counts', () => {
    const patch = [
      'diff --git a/src/a.ts b/src/a.ts',
      'index 1111111..2222222 100644',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1,3 +1,4 @@',
      ' const x = 1;',
      '-const y = 2;',
      '+const y = 20;',
      '+const z = 30;',
      ' export { x, y };',
      'diff --git a/src/b.ts b/src/b.ts',
      '--- /dev/null',
      '+++ b/src/b.ts',
      '@@ -0,0 +1,2 @@',
      '+export const added = true;',
      '+export const count = 2;',
    ].join('\n');

    const files = parseUnifiedDiff(patch);
    expect(files).toHaveLength(2);

    expect(files[0]?.path).toBe('src/a.ts');
    expect(files[0]?.additions).toBe(2);
    expect(files[0]?.deletions).toBe(1);

    const addedLine = files[0]?.lines.find((l) => l.content === '+const y = 20;');
    expect(addedLine).toMatchObject({ type: 'add', oldLine: null, newLine: 2 });

    const removedLine = files[0]?.lines.find((l) => l.content === '-const y = 2;');
    expect(removedLine).toMatchObject({ type: 'del', oldLine: 2, newLine: null });

    expect(files[1]?.path).toBe('src/b.ts');
    expect(files[1]?.additions).toBe(2);
    expect(files[1]?.deletions).toBe(0);
  });
});
