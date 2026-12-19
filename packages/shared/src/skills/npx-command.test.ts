import { describe, expect, it } from 'vitest';
import {
  CompanionFileSchema,
  CompanionFilesArraySchema,
} from '../schemas/domain.js';
import {
  buildSkillAssetDirKey,
  decodeAndMeasureBase64Bytes,
  deriveNpxPackageName,
  isSafeRelativeSkillPath,
  MAX_SKILL_COMPANION_FILE_BYTES,
  MAX_SKILL_COMPANION_FILES_PER_SKILL,
  NpxCommandParseError,
  parseNpxSkillCommand,
  slugifySkillName,
} from './npx-command.js';

describe('parseNpxSkillCommand', () => {
  it('parses standard npx install commands and injects --yes', () => {
    const parsed = parseNpxSkillCommand('npx modern-web-guidance@latest install');
    expect(parsed.args).toEqual(['--yes', 'modern-web-guidance@latest', 'install']);
    expect(parsed.command).toBe('npx modern-web-guidance@latest install');
    expect(parsed.packageName).toBe('modern-web-guidance');
  });

  it('does not duplicate --yes or -y when already provided', () => {
    expect(parseNpxSkillCommand('npx -y foo-skill install').args).toEqual([
      '-y',
      'foo-skill',
      'install',
    ]);
    expect(parseNpxSkillCommand('npx --yes foo-skill install').args).toEqual([
      '--yes',
      'foo-skill',
      'install',
    ]);
  });

  it('supports quoted arguments without invoking a shell', () => {
    const parsed = parseNpxSkillCommand('npx skills add "owner/my repo" --tag \'v1.0\'');
    expect(parsed.args).toEqual(['--yes', 'skills', 'add', 'owner/my repo', '--tag', 'v1.0']);
    expect(parsed.packageName).toBe('owner/my repo');
  });

  it('derives readable names for scoped packages, skills add, and GitHub URLs', () => {
    expect(deriveNpxPackageName(['--yes', '@acme/web-skills@2.1.0', 'init'])).toBe(
      '@acme/web-skills',
    );
    expect(
      deriveNpxPackageName(['--yes', 'skills', 'add', 'GoogleChrome/modern-web-guidance']),
    ).toBe('GoogleChrome/modern-web-guidance');
    expect(
      deriveNpxPackageName([
        '--yes',
        'skills',
        'add',
        'https://github.com/GoogleChrome/modern-web-guidance.git',
      ]),
    ).toBe('GoogleChrome/modern-web-guidance');
    expect(deriveNpxPackageName(['--yes', '-p', '@scope/pkg@latest', 'my-bin'])).toBe(
      '@scope/pkg',
    );
  });

  it('rejects non-npx commands and empty arguments', () => {
    expect(() => parseNpxSkillCommand('')).toThrow(NpxCommandParseError);
    expect(() => parseNpxSkillCommand('npx')).toThrow(NpxCommandParseError);
    expect(() => parseNpxSkillCommand('bash -c "echo hi"')).toThrow(NpxCommandParseError);
    expect(() => parseNpxSkillCommand('npm install foo')).toThrow(NpxCommandParseError);
  });

  it('rejects shell metacharacters, command substitution, and newlines (including inside single quotes)', () => {
    const bad = [
      'npx foo; rm -rf /',
      'npx foo && cat /etc/passwd',
      'npx foo || echo fail',
      'npx foo | head',
      'npx foo > out.txt',
      'npx foo < in.txt',
      'npx foo `whoami`',
      'npx foo $(whoami)',
      'npx foo "$(id)"',
      "npx foo '; rm -rf /'",
      "npx foo '$(whoami)'",
      "npx foo 'a&b'",
      "npx foo 'a|b'",
      "npx foo '%TEMP%'",
      "npx foo 'a^b'",
      'npx foo\nrm -rf /',
      'npx "unclosed',
    ];
    for (const cmd of bad) {
      expect(() => parseNpxSkillCommand(cmd), `expected rejection for: ${cmd}`).toThrow(
        NpxCommandParseError,
      );
    }
  });

  it('rejects dangerous npx/npm code-execution flags', () => {
    const bad = [
      'npx -c "echo pwn"',
      'npx --call "echo pwn"',
      'npx --call="echo pwn"',
      'npx --node-options "--require=./evil.js" foo',
      'npx --node-options="--require=./evil.js" foo',
      'npx --shell=/bin/sh foo',
      'npx --script-shell=/bin/sh foo',
      'npx -yc "echo pwn"',
      'npx -cfoo',
      'npx foo --call bar',
    ];
    for (const cmd of bad) {
      expect(() => parseNpxSkillCommand(cmd), `expected rejection for: ${cmd}`).toThrow(
        NpxCommandParseError,
      );
    }
  });
});

describe('decodeAndMeasureBase64Bytes & CompanionFile validation', () => {
  it('validates base64 syntax and computes exact decoded byte length', () => {
    expect(decodeAndMeasureBase64Bytes('')).toBe(0);
    expect(decodeAndMeasureBase64Bytes(Buffer.from('hi', 'utf8').toString('base64'))).toBe(2);
    expect(decodeAndMeasureBase64Bytes(Buffer.from('hello', 'utf8').toString('base64'))).toBe(5);
    expect(decodeAndMeasureBase64Bytes('not base64!')).toBeNull();
    expect(decodeAndMeasureBase64Bytes('YWJj\n')).toBeNull();
    expect(decodeAndMeasureBase64Bytes('abc')).toBeNull();
  });

  it('enforces per-file limit, matching sizeBytes, file count, and total size caps', () => {
    const valid = {
      relativePath: 'notes.txt',
      contentBase64: Buffer.from('hello', 'utf8').toString('base64'),
      sizeBytes: 5,
    };
    expect(CompanionFileSchema.safeParse(valid).success).toBe(true);

    // Mismatched sizeBytes
    expect(CompanionFileSchema.safeParse({ ...valid, sizeBytes: 999 }).success).toBe(false);

    // Oversized single file
    const bigBuf = Buffer.alloc(MAX_SKILL_COMPANION_FILE_BYTES + 1, 0x41);
    expect(
      CompanionFileSchema.safeParse({
        relativePath: 'big.bin',
        contentBase64: bigBuf.toString('base64'),
        sizeBytes: bigBuf.length,
      }).success,
    ).toBe(false);

    // Total size > 2 MB across 5 x 500 KB files
    const chunk = Buffer.alloc(500 * 1024, 0x41);
    const chunkB64 = chunk.toString('base64');
    const tooLargeTotal = Array.from({ length: 5 }, (_, i) => ({
      relativePath: `f${i}.bin`,
      contentBase64: chunkB64,
      sizeBytes: chunk.length,
    }));
    expect(CompanionFilesArraySchema.safeParse(tooLargeTotal).success).toBe(false);

    // File count > MAX_SKILL_COMPANION_FILES_PER_SKILL
    const tooManyFiles = Array.from({ length: MAX_SKILL_COMPANION_FILES_PER_SKILL + 1 }, (_, i) => ({
      relativePath: `f${i}.txt`,
      contentBase64: valid.contentBase64,
      sizeBytes: valid.sizeBytes,
    }));
    expect(CompanionFilesArraySchema.safeParse(tooManyFiles).success).toBe(false);
  });
});

describe('slugifySkillName & isSafeRelativeSkillPath', () => {
  it('slugifies names into safe directory segments', () => {
    expect(slugifySkillName('Modern Web Guidance!')).toBe('modern-web-guidance');
    expect(slugifySkillName('   ')).toBe('skill');
  });

  it('builds collision-free asset directory keys scoped by skill id within 120 chars', () => {
    const a = buildSkillAssetDirKey({ id: '11111111-1111-4111-8111-111111111111', name: 'Web Guide!' });
    const b = buildSkillAssetDirKey({ id: '22222222-2222-4222-8222-222222222222', name: 'Web Guide?' });
    expect(a).not.toBe(b);
    expect(a).toBe('web-guide--11111111-1111-4111-8111-111111111111');
    expect(b).toBe('web-guide--22222222-2222-4222-8222-222222222222');

    const longKey = buildSkillAssetDirKey({
      id: '33333333-3333-4333-8333-333333333333',
      name: 'a'.repeat(200),
    });
    expect(longKey.length).toBeLessThanOrEqual(120);
    expect(longKey.endsWith('--33333333-3333-4333-8333-333333333333')).toBe(true);
  });

  it('accepts safe relative paths and rejects traversal/absolute paths', () => {
    expect(isSafeRelativeSkillPath('references/guide.md')).toBe(true);
    expect(isSafeRelativeSkillPath('scripts/check.js')).toBe(true);
    expect(isSafeRelativeSkillPath('../secret.txt')).toBe(false);
    expect(isSafeRelativeSkillPath('a/../../b')).toBe(false);
    expect(isSafeRelativeSkillPath('/etc/passwd')).toBe(false);
    expect(isSafeRelativeSkillPath('C:\\Windows\\System32\\cmd.exe')).toBe(false);
  });
});
