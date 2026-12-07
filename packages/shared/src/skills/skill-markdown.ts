function stripQuotes(value: string): string {
  const trimmed = value.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    if (trimmed.includes('\\')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (typeof parsed === 'string') {
          return parsed.trim();
        }
      } catch {
        // Fall back to simple quote stripping below
      }
    }
    return trimmed.slice(1, -1).trim();
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

/**
 * Parses YAML frontmatter from SKILL.md / command Markdown files, supporting
 * single-line scalars and YAML folded/literal multiline strings (`>`, `>-`, `|`, `|-`).
 */
export function parseSkillFrontmatter(raw: string): {
  name?: string;
  description?: string;
  body: string;
} {
  const normalized = raw.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) {
    return { body: normalized.trim() };
  }

  const endIdx = normalized.indexOf('\n---', 4);
  if (endIdx < 0) {
    return { body: normalized.trim() };
  }

  const fmBlock = normalized.slice(4, endIdx);
  const body = normalized.slice(endIdx + 4).replace(/^\n+/, '').trim();
  const lines = fmBlock.split('\n');

  const fields: Record<string, string> = {};
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? '';
    const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!match) {
      i += 1;
      continue;
    }

    const key = match[1]!;
    const rest = match[2]!.trim();

    if (rest === '>' || rest === '>-' || rest === '|' || rest === '|-') {
      const multiline: string[] = [];
      i += 1;
      while (i < lines.length) {
        const nextLine = lines[i] ?? '';
        if (nextLine.trim() === '' || /^\s+/.test(nextLine)) {
          multiline.push(nextLine.trim());
          i += 1;
        } else {
          break;
        }
      }
      const joined =
        rest.startsWith('|')
          ? multiline.join('\n').trim()
          : multiline.filter((l) => l.length > 0).join(' ').trim();
      fields[key] = joined;
      continue;
    }

    fields[key] = stripQuotes(rest);
    i += 1;
  }

  return {
    name: fields.name || undefined,
    description: fields.description || undefined,
    body,
  };
}

function formatYamlScalar(value: string): string {
  const trimmed = value.trim();
  if (/[:#"'\[\]{}>|*&!%@`]|^-/.test(trimmed) || trimmed.includes('\n')) {
    return JSON.stringify(trimmed);
  }
  return trimmed;
}

/**
 * Serializes a skill into a portable `SKILL.md` document with YAML frontmatter.
 */
export function formatSkillMarkdown(input: {
  name: string;
  description?: string | null;
  content: string;
}): string {
  const name = input.name.trim();
  const desc = input.description?.trim() ?? '';
  const body = input.content.trim();

  const fmLines: string[] = ['---', `name: ${formatYamlScalar(name)}`];
  if (desc) {
    if (desc.includes('\n')) {
      fmLines.push('description: |-');
      for (const line of desc.split(/\r?\n/)) {
        fmLines.push(`  ${line}`);
      }
    } else {
      fmLines.push(`description: ${formatYamlScalar(desc)}`);
    }
  }
  fmLines.push('---', '');

  return `${fmLines.join('\n')}\n${body}\n`;
}
