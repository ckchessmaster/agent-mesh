import { describe, expect, it } from 'vitest';
import {
  deriveNpxPackageName,
  isSafeRelativeSkillPath,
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

  it('rejects shell metacharacters, command substitution, and newlines', () => {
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
      'npx foo\nrm -rf /',
      'npx "unclosed',
    ];
    for (const cmd of bad) {
      expect(() => parseNpxSkillCommand(cmd), `expected rejection for: ${cmd}`).toThrow(
        NpxCommandParseError,
      );
    }
  });
});

describe('slugifySkillName & isSafeRelativeSkillPath', () => {
  it('slugifies names into safe directory segments', () => {
    expect(slugifySkillName('Modern Web Guidance!')).toBe('modern-web-guidance');
    expect(slugifySkillName('   ')).toBe('skill');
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
