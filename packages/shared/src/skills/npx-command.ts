export const MAX_SKILL_COMPANION_TOTAL_BYTES = 2 * 1024 * 1024; // 2 MB per skill
export const MAX_SKILL_COMPANION_FILE_BYTES = 512 * 1024; // 512 KB per file
export const MAX_SKILL_COMPANION_FILES_PER_SKILL = 64;
export const MAX_SKILL_COMPANION_BASE64_LENGTH =
  Math.ceil(MAX_SKILL_COMPANION_FILE_BYTES / 3) * 4;
export const MAX_SKILLS_PER_PACKAGE_COMMIT = 20;
export const MAX_NPX_SKILL_COMMIT_BODY_BYTES = 16 * 1024 * 1024; // 16 MiB
export const MAX_NPX_SKILL_ARGS = 64;
export const MAX_NPX_SKILL_COMMAND_LENGTH = 2000;

const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/**
 * Validates canonical base64 (without whitespace) and returns its decoded byte length,
 * or `null` if invalid. Works identically in Node and browser runtimes.
 */
export function decodeAndMeasureBase64Bytes(contentBase64: string): number | null {
  if (contentBase64.length === 0) return 0;
  if (contentBase64.length % 4 !== 0) return null;
  if (!BASE64_RE.test(contentBase64)) return null;
  const padding = contentBase64.endsWith('==') ? 2 : contentBase64.endsWith('=') ? 1 : 0;
  return (contentBase64.length / 4) * 3 - padding;
}

export interface ParsedNpxSkillCommand {
  /** Arguments to pass directly to the `npx` binary (always includes `--yes` or `-y`). */
  args: string[];
  /** Sanitized display command string (normalized spacing, always starts with `npx `). */
  command: string;
  /** Human-readable package display name (e.g. `modern-web-guidance` or `owner/repo`). */
  packageName: string;
}

export class NpxCommandParseError extends Error {
  readonly code = 'INVALID_NPX_COMMAND';
  readonly statusCode = 400;
  constructor(message: string) {
    super(message);
    this.name = 'NpxCommandParseError';
  }
}

const FORBIDDEN_TOKEN_OPS = new Set([';', '&&', '||', '|', '>', '>>', '<', '<<', '&']);
const FORBIDDEN_TOKEN_CHARS_RE = /[;&|><`\r\n\0^%]/;

/**
 * Flags that allow arbitrary shell or Node code execution via `npx` / `npm`
 * and must never be accepted from user input.
 */
const FORBIDDEN_NPX_FLAGS = new Set([
  '-c',
  '--call',
  '--node-options',
  '--shell',
  '--script-shell',
]);

function assertSafeTokenContent(token: string): void {
  if (token.length === 0) {
    throw new NpxCommandParseError('Command must not contain empty arguments.');
  }
  if (FORBIDDEN_TOKEN_OPS.has(token)) {
    throw new NpxCommandParseError(`Shell operator "${token}" is not allowed.`);
  }
  if (FORBIDDEN_TOKEN_CHARS_RE.test(token)) {
    throw new NpxCommandParseError(
      `Argument "${token}" contains forbidden shell metacharacters.`,
    );
  }
  if (token.includes('$(')) {
    throw new NpxCommandParseError('Command substitution "$(" is not allowed.');
  }
}

/**
 * Validates already-tokenized `npx` arguments against forbidden code-execution
 * flags and shell metacharacters (used both at parse time and on the runner).
 */
export function validateNpxSkillArgs(args: readonly string[]): void {
  if (args.length === 0) {
    throw new NpxCommandParseError('Please specify a package after "npx".');
  }
  if (args.length > MAX_NPX_SKILL_ARGS) {
    throw new NpxCommandParseError(`Command has too many arguments (max ${MAX_NPX_SKILL_ARGS}).`);
  }

  let seenPositional = false;

  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i]!;
    assertSafeTokenContent(tok);

    if (tok === '--') {
      seenPositional = true;
      continue;
    }

    const eqIdx = tok.indexOf('=');
    const flagName = (eqIdx >= 0 ? tok.slice(0, eqIdx) : tok).toLowerCase();

    if (FORBIDDEN_NPX_FLAGS.has(flagName)) {
      throw new NpxCommandParseError(`Flag "${flagName}" is not allowed.`);
    }

    // Reject combined or attached short `-c` flags (e.g. `-yc`, `-cfoo`, `-c/bin/sh`) before the package positional
    if (!seenPositional && tok.startsWith('-') && !tok.startsWith('--') && tok.length > 1) {
      if (tok.slice(1).toLowerCase().startsWith('c') || (/^-[A-Za-z]+$/.test(tok) && tok.slice(1).toLowerCase().includes('c'))) {
        throw new NpxCommandParseError(`Flag "-c" (in "${tok}") is not allowed.`);
      }
      if (tok === '-p') {
        // Skip the package spec value for `-p <pkg>`
        i += 1;
        if (i < args.length) {
          assertSafeTokenContent(args[i]!);
        }
        continue;
      }
    }

    if (flagName === '--package' && eqIdx < 0) {
      i += 1;
      if (i < args.length) {
        assertSafeTokenContent(args[i]!);
      }
      continue;
    }

    if (!tok.startsWith('-')) {
      seenPositional = true;
    }
  }
}

/**
 * Tokenizes a command line safely without invoking a shell.
 * Rejects newlines, null bytes, unclosed quotes, and shell metacharacters.
 */
function tokenizeSafeCommand(raw: string): string[] {
  if (/[\r\n\0]/.test(raw)) {
    throw new NpxCommandParseError('Command must be a single line without control characters.');
  }

  const tokens: string[] = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  let tokenStarted = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    const next = raw[i + 1];

    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      } else {
        current += ch;
      }
      continue;
    }

    if (inDouble) {
      if (ch === '\\' && next !== undefined) {
        if (next === '"' || next === '\\' || next === '$' || next === '`') {
          current += next;
          i += 1;
          continue;
        }
      }
      if (ch === '`') {
        throw new NpxCommandParseError('Backtick command substitution is not allowed.');
      }
      if (ch === '$' && next === '(') {
        throw new NpxCommandParseError('Command substitution "$(" is not allowed.');
      }
      if (ch === '"') {
        inDouble = false;
      } else {
        current += ch;
      }
      continue;
    }

    // Outside quotes
    if (ch === ' ' || ch === '\t') {
      if (tokenStarted) {
        tokens.push(current);
        current = '';
        tokenStarted = false;
      }
      continue;
    }

    if (ch === ';') {
      throw new NpxCommandParseError('Shell operator ";" is not allowed.');
    }
    if (ch === '|') {
      throw new NpxCommandParseError(
        next === '|' ? 'Shell operator "||" is not allowed.' : 'Shell operator "|" is not allowed.',
      );
    }
    if (ch === '&') {
      throw new NpxCommandParseError(
        next === '&' ? 'Shell operator "&&" is not allowed.' : 'Shell operator "&" is not allowed.',
      );
    }
    if (ch === '>' || ch === '<') {
      throw new NpxCommandParseError(`Shell redirection "${ch}" is not allowed.`);
    }
    if (ch === '`') {
      throw new NpxCommandParseError('Backtick command substitution is not allowed.');
    }
    if (ch === '$' && next === '(') {
      throw new NpxCommandParseError('Command substitution "$(" is not allowed.');
    }

    if (ch === "'") {
      inSingle = true;
      tokenStarted = true;
      continue;
    }

    if (ch === '"') {
      inDouble = true;
      tokenStarted = true;
      continue;
    }

    if (ch === '\\' && next !== undefined) {
      current += next;
      tokenStarted = true;
      i += 1;
      continue;
    }

    current += ch;
    tokenStarted = true;
  }

  if (inSingle || inDouble) {
    throw new NpxCommandParseError('Command contains an unclosed quote.');
  }

  if (tokenStarted) {
    tokens.push(current);
  }

  return tokens;
}

function stripVersionSpec(spec: string): string {
  const trimmed = spec.trim();
  if (!trimmed) return trimmed;
  // Scoped npm package: @scope/name@version
  if (trimmed.startsWith('@')) {
    const slashIdx = trimmed.indexOf('/');
    if (slashIdx > 0) {
      const versionAt = trimmed.indexOf('@', slashIdx + 1);
      if (versionAt > slashIdx) {
        return trimmed.slice(0, versionAt);
      }
      return trimmed;
    }
  }
  // URL specs keep as-is
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }
  const versionAt = trimmed.indexOf('@');
  if (versionAt > 0) {
    return trimmed.slice(0, versionAt);
  }
  return trimmed;
}

function normalizeRepoDisplayName(rawSpec: string): string {
  const trimmed = rawSpec.trim().replace(/\.git$/i, '').replace(/\/+$/, '');
  const ghMatch = /^https?:\/\/(?:www\.)?github\.com\/([^/\s]+\/[^/\s]+)/i.exec(trimmed);
  if (ghMatch?.[1]) {
    return ghMatch[1].replace(/\.git$/i, '');
  }
  return stripVersionSpec(trimmed);
}

/**
 * Flags consumed by `npx` itself that take a separate value argument.
 */
const NPX_FLAGS_WITH_VALUE = new Set(['-p', '--package']);

/**
 * Derives a human-readable package display name from parsed `npx` arguments.
 * Examples:
 * - `['--yes', 'modern-web-guidance@latest', 'install']` -> `'modern-web-guidance'`
 * - `['--yes', '@scope/my-skill@1.2.3', 'init']` -> `'@scope/my-skill'`
 * - `['--yes', 'skills', 'add', 'GoogleChrome/modern-web-guidance']` -> `'GoogleChrome/modern-web-guidance'`
 * - `['--yes', 'skills', 'add', 'https://github.com/owner/repo']` -> `'owner/repo'`
 */
export function deriveNpxPackageName(args: readonly string[]): string {
  // Collect positional args and `-p`/`--package` values
  const packageFlags: string[] = [];
  const positionals: string[] = [];

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (token === '--') {
      break;
    }
    if (token.startsWith('--package=')) {
      const val = token.slice('--package='.length).trim();
      if (val) packageFlags.push(val);
      continue;
    }
    if (NPX_FLAGS_WITH_VALUE.has(token)) {
      const next = args[i + 1];
      if (next && (token === '-p' || token === '--package')) {
        packageFlags.push(next);
      }
      i += 1;
      continue;
    }
    if (token.startsWith('-')) {
      continue;
    }
    positionals.push(token);
  }

  // Prefer explicit `-p` / `--package` if provided
  if (packageFlags.length > 0) {
    return normalizeRepoDisplayName(packageFlags[0]!);
  }

  // Handle `npx skills add <owner/repo|url> ...`
  const firstPos = positionals[0] ? stripVersionSpec(positionals[0]) : '';
  if (firstPos === 'skills' && positionals[1] === 'add' && positionals[2]) {
    return normalizeRepoDisplayName(positionals[2]);
  }
  if (firstPos === 'skills' && positionals[1] === 'install' && positionals[2]) {
    return normalizeRepoDisplayName(positionals[2]);
  }

  if (positionals.length > 0) {
    return normalizeRepoDisplayName(positionals[0]!);
  }

  return 'npx-skill';
}

function formatDisplayToken(token: string): string {
  if (/[\s"'\\]/.test(token)) {
    return JSON.stringify(token);
  }
  return token;
}

/**
 * Parses and validates a user-supplied `npx ...` skill install command.
 * Does NOT execute a shell; returns safe argv tokens for direct process spawn.
 */
export function parseNpxSkillCommand(raw: string): ParsedNpxSkillCommand {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new NpxCommandParseError('Please enter an npx command.');
  }
  if (trimmed.length > MAX_NPX_SKILL_COMMAND_LENGTH) {
    throw new NpxCommandParseError(
      `Command exceeds maximum length of ${MAX_NPX_SKILL_COMMAND_LENGTH} characters.`,
    );
  }

  const tokens = tokenizeSafeCommand(trimmed);
  if (tokens.length === 0) {
    throw new NpxCommandParseError('Please enter an npx command.');
  }

  const cmd = tokens[0]!;
  if (cmd !== 'npx' && cmd !== 'npx.cmd') {
    throw new NpxCommandParseError('Command must start with "npx".');
  }

  const rawArgs = tokens.slice(1);
  if (rawArgs.length === 0) {
    throw new NpxCommandParseError('Please specify a package after "npx".');
  }

  validateNpxSkillArgs(rawArgs);

  const hasYesFlag = rawArgs.some((t) => t === '-y' || t === '--yes');
  const spawnArgs = hasYesFlag ? [...rawArgs] : ['--yes', ...rawArgs];

  validateNpxSkillArgs(spawnArgs);

  const packageName = deriveNpxPackageName(spawnArgs);
  const command = ['npx', ...rawArgs.map(formatDisplayToken)].join(' ');

  return {
    args: spawnArgs,
    command,
    packageName,
  };
}

/**
 * Converts a skill name into a filesystem-safe slug for `$STATE_ROOT/.agents/skills/<slug>`.
 */
export function slugifySkillName(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 100);
  return slug || 'skill';
}

/**
 * Builds a collision-free, filesystem-safe directory key under
 * `$STATE_ROOT/.agents/skills/` for a custom skill's companion assets.
 * Scoping by the skill's unique `id` prevents cross-project overwrites/deletions
 * and collisions between distinct names that slugify identically.
 */
export function buildSkillAssetDirKey(skill: { id: string; name: string }): string {
  const idPart = slugifySkillName(skill.id).slice(0, 56);
  const maxNameLen = Math.max(1, 120 - idPart.length - 2);
  const namePart =
    slugifySkillName(skill.name).slice(0, maxNameLen).replace(/-+$/g, '') || 'skill';
  return `${namePart}--${idPart}`;
}

/**
 * Checks whether a relative path is safe (no absolute paths, drive letters, or `..` traversal).
 */
export function isSafeRelativeSkillPath(relativePath: string): boolean {
  if (!relativePath || relativePath.length > 512) return false;
  if (relativePath.startsWith('/') || relativePath.startsWith('\\')) return false;
  if (/^[a-zA-Z]:/.test(relativePath)) return false;
  if (relativePath.includes('\0')) return false;
  const segments = relativePath.split(/[\\/]/);
  return segments.every((seg) => seg.length > 0 && seg !== '.' && seg !== '..');
}
