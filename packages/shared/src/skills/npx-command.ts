export const MAX_SKILL_COMPANION_TOTAL_BYTES = 2 * 1024 * 1024; // 2 MB per skill
export const MAX_SKILL_COMPANION_FILE_BYTES = 512 * 1024; // 512 KB per file
export const MAX_NPX_SKILL_ARGS = 64;
export const MAX_NPX_SKILL_COMMAND_LENGTH = 2000;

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
const NPX_FLAGS_WITH_VALUE = new Set(['-p', '--package', '-c', '--call', '--node-options']);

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

  for (const tok of rawArgs) {
    if (tok.length === 0) {
      throw new NpxCommandParseError('Command must not contain empty arguments.');
    }
    if (FORBIDDEN_TOKEN_OPS.has(tok)) {
      throw new NpxCommandParseError(`Shell operator "${tok}" is not allowed.`);
    }
  }

  const hasYesFlag = rawArgs.some((t) => t === '-y' || t === '--yes');
  const spawnArgs = hasYesFlag ? [...rawArgs] : ['--yes', ...rawArgs];

  if (spawnArgs.length > MAX_NPX_SKILL_ARGS) {
    throw new NpxCommandParseError(`Command has too many arguments (max ${MAX_NPX_SKILL_ARGS}).`);
  }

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
