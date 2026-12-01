export interface ParsedOwnerRepo {
  owner: string;
  repo: string;
}

export interface GitHubIssueItem {
  number: number;
  title: string;
  body: string;
  labels: string[];
  milestone: string | null;
  htmlUrl: string;
}

export interface FetchGitHubIssuesOptions {
  cloneUrl: string;
  pat?: string | null;
  milestone?: string;
  label?: string;
  state?: 'open' | 'closed' | 'all';
  perPage?: number;
  page?: number;
  apiBaseUrl?: string;
  fetchFn?: typeof fetch;
}

export interface ParsedMilestoneTask {
  key: string;
  title: string;
  body: string;
}

export interface ParseMilestoneMarkdownOptions {
  includeCompleted?: boolean;
}

export class InvalidCloneUrlError extends Error {
  readonly statusCode = 400;
  constructor(cloneUrl: string) {
    super(`Could not extract GitHub owner/repo from clone URL: "${cloneUrl}"`);
    this.name = 'InvalidCloneUrlError';
  }
}

export class GitHubApiError extends Error {
  readonly httpStatus: number;
  constructor(httpStatus: number, message: string) {
    super(message);
    this.name = 'GitHubApiError';
    this.httpStatus = httpStatus;
  }
}

const VALID_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

function cleanRepoSegment(raw: string): string {
  return raw.replace(/\.git$/i, '').trim();
}

/**
 * Parses `owner` and `repo` from HTTPS, HTTP, or SSH git clone URLs.
 * Supports:
 * - `https://github.com/owner/repo.git`
 * - `https://user:token@github.com/owner/repo`
 * - `git@github.com:owner/repo.git`
 * - `ssh://git@github.com/owner/repo.git`
 */
export function parseOwnerRepo(cloneUrl: string): ParsedOwnerRepo {
  const trimmed = cloneUrl.trim().replace(/\/+$/, '');
  if (!trimmed) {
    throw new InvalidCloneUrlError(cloneUrl);
  }

  // SCP-style SSH URL: git@github.com:owner/repo(.git)
  const scpMatch = /^[^@\s/]+@[^:\s/]+:([^/\s]+)\/([^/\s]+)$/.exec(trimmed);
  if (scpMatch) {
    const owner = scpMatch[1]?.trim() ?? '';
    const repo = cleanRepoSegment(scpMatch[2] ?? '');
    if (owner && repo && VALID_SEGMENT_RE.test(owner) && VALID_SEGMENT_RE.test(repo)) {
      return { owner, repo };
    }
    throw new InvalidCloneUrlError(cloneUrl);
  }

  // Standard URL: https://..., http://..., ssh://..., git://...
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(trimmed);
  } catch {
    throw new InvalidCloneUrlError(cloneUrl);
  }

  if (!['https:', 'http:', 'ssh:', 'git:'].includes(parsedUrl.protocol)) {
    throw new InvalidCloneUrlError(cloneUrl);
  }

  const segments = parsedUrl.pathname
    .split('/')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  if (segments.length < 2) {
    throw new InvalidCloneUrlError(cloneUrl);
  }

  const owner = segments[segments.length - 2] ?? '';
  const repo = cleanRepoSegment(segments[segments.length - 1] ?? '');

  if (!owner || !repo || !VALID_SEGMENT_RE.test(owner) || !VALID_SEGMENT_RE.test(repo)) {
    throw new InvalidCloneUrlError(cloneUrl);
  }

  return { owner, repo };
}

interface RawGitHubLabel {
  name?: unknown;
}

interface RawGitHubMilestone {
  title?: unknown;
  number?: unknown;
}

interface RawGitHubIssue {
  number?: unknown;
  title?: unknown;
  body?: unknown;
  labels?: unknown;
  milestone?: unknown;
  html_url?: unknown;
  pull_request?: unknown;
}

function normalizeLabels(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const labels: string[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && item.trim()) {
      labels.push(item.trim());
    } else if (item && typeof item === 'object') {
      const name = (item as RawGitHubLabel).name;
      if (typeof name === 'string' && name.trim()) {
        labels.push(name.trim());
      }
    }
  }
  return labels;
}

function normalizeMilestone(raw: unknown): string | null {
  if (typeof raw === 'string' && raw.trim()) {
    return raw.trim();
  }
  if (raw && typeof raw === 'object') {
    const title = (raw as RawGitHubMilestone).title;
    if (typeof title === 'string' && title.trim()) {
      return title.trim();
    }
  }
  return null;
}

/**
 * Fetches issues from GitHub REST API `/repos/{owner}/{repo}/issues`,
 * filtering out pull requests and returning normalized issue items.
 */
export async function fetchGitHubIssues(
  options: FetchGitHubIssuesOptions,
): Promise<GitHubIssueItem[]> {
  const { owner, repo } = parseOwnerRepo(options.cloneUrl);
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const apiBase = (options.apiBaseUrl ?? 'https://api.github.com').replace(/\/+$/, '');
  const state = options.state ?? 'open';
  const perPage = Math.max(1, Math.min(100, options.perPage ?? 100));

  const params = new URLSearchParams();
  params.set('state', state);
  params.set('per_page', String(perPage));
  if (options.page !== undefined) {
    params.set('page', String(Math.max(1, options.page)));
  }
  if (options.label && options.label.trim().length > 0) {
    params.set('labels', options.label.trim());
  }

  const trimmedMilestone = options.milestone?.trim();
  const isDirectMilestoneParam =
    trimmedMilestone !== undefined &&
    trimmedMilestone.length > 0 &&
    /^(\d+|\*|none)$/i.test(trimmedMilestone);

  if (isDirectMilestoneParam && trimmedMilestone) {
    params.set('milestone', trimmedMilestone);
  }

  const url = `${apiBase}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues?${params.toString()}`;
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'AgentMesh-v3',
  };
  if (options.pat && options.pat.trim().length > 0) {
    headers['Authorization'] = `Bearer ${options.pat.trim()}`;
  }

  const response = await fetchFn(url, {
    method: 'GET',
    headers,
  });

  if (!response.ok) {
    let detail = `GitHub API returned HTTP ${response.status}`;
    try {
      const errorBody = (await response.json()) as { message?: unknown };
      if (typeof errorBody?.message === 'string' && errorBody.message.trim()) {
        detail = `GitHub API error (${response.status}): ${errorBody.message.trim()}`;
      }
    } catch {
      // Ignore unparseable error response bodies
    }
    throw new GitHubApiError(response.status, detail);
  }

  const payload = (await response.json()) as unknown;
  if (!Array.isArray(payload)) {
    throw new GitHubApiError(502, 'GitHub API returned unexpected non-array payload');
  }

  const issues: GitHubIssueItem[] = [];
  for (const raw of payload) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as RawGitHubIssue;

    // GitHub's /issues endpoint includes PRs with a `pull_request` property; exclude them
    if (item.pull_request !== undefined && item.pull_request !== null) {
      continue;
    }

    if (typeof item.number !== 'number' || typeof item.title !== 'string') {
      continue;
    }

    const milestone = normalizeMilestone(item.milestone);
    if (
      trimmedMilestone &&
      !isDirectMilestoneParam &&
      milestone?.toLowerCase() !== trimmedMilestone.toLowerCase()
    ) {
      continue;
    }

    issues.push({
      number: item.number,
      title: item.title.trim(),
      body: typeof item.body === 'string' ? item.body : '',
      labels: normalizeLabels(item.labels),
      milestone,
      htmlUrl: typeof item.html_url === 'string' ? item.html_url : '',
    });
  }

  return issues;
}

// ---------------------------------------------------------------------------
// Milestone / Spec Markdown Parser
// ---------------------------------------------------------------------------

interface HeadingBlock {
  level: number;
  text: string;
  sectionTrail: string[];
  bodyLines: string[];
}

const FENCE_RE = /^\s*(`{3,}|~{3,})/;
const HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
const CHECKBOX_RE = /^(\s*)[-*+]\s+\[([ xX])\]\s+(.+)$/;

/**
 * Matches explicit task/item headings like:
 * - `TASK-1.1: Implement CSV import`
 * - `TASK-1.1 Implement CSV import`
 * - `M5-2 - Add reconciliation`
 * - `Item 1: Budget alerts`
 * - `Task 3: Run migrations`
 * - `Step 2 - Add tests`
 * - `1.2 Add auth middleware`
 * - `1. Setup database`
 */
const EXPLICIT_TASK_HEADING_RE =
  /^((?:(?:TASK|ITEM|TICKET|STORY|FEAT|FIX|BUG|STEP|M\d+)[-_.\s]*\d+(?:\.\d+)*)|(?:(?:TASK|ITEM|STEP)\s*[:\-–—])|(?:\d+\.\d+)|(?:\d+[.)]))\s*[:\-–—]?\s*(.+)$/i;

/**
 * Matches an optional task key prefix at the start of a checkbox item:
 * e.g. `TASK-1.1: Do thing` or `M5-2 - Do thing`
 */
const INLINE_TASK_KEY_RE =
  /^((?:TASK|ITEM|TICKET|STORY|FEAT|FIX|BUG|M\d+)[-_.]\d+(?:\.\d+)*)\s*[:\-–—]?\s*(.+)$/i;

function extractExplicitTaskHeading(headingText: string): { key: string; title: string } | null {
  const match = EXPLICIT_TASK_HEADING_RE.exec(headingText.trim());
  if (!match) return null;

  const rawKey = (match[1] ?? '').trim();
  const rawTitle = (match[2] ?? '').trim();
  if (!rawTitle) return null;

  const cleanedKey = rawKey
    .replace(/[:\-–—.)]+$/g, '')
    .replace(/\s+/g, '-')
    .toUpperCase();

  return {
    key: cleanedKey || 'TASK',
    title: rawTitle,
  };
}

function makeUniqueKey(candidate: string, used: Set<string>): string {
  const normalized = candidate.trim() || 'task';
  if (!used.has(normalized.toLowerCase())) {
    used.add(normalized.toLowerCase());
    return normalized;
  }
  let suffix = 2;
  while (used.has(`${normalized}-${suffix}`.toLowerCase())) {
    suffix += 1;
  }
  const unique = `${normalized}-${suffix}`;
  used.add(unique.toLowerCase());
  return unique;
}

function splitMarkdownIntoHeadings(lines: readonly string[]): {
  preamble: string[];
  headings: HeadingBlock[];
} {
  const preamble: string[] = [];
  const headings: HeadingBlock[] = [];
  const stack: Array<{ level: number; text: string }> = [];

  let activeFence: string | null = null;
  let current: HeadingBlock | null = null;

  for (const line of lines) {
    const fenceMatch = FENCE_RE.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1] ?? '```';
      if (!activeFence) {
        activeFence = marker[0] ?? '`';
      } else if (marker[0] === activeFence) {
        activeFence = null;
      }
      if (current) {
        current.bodyLines.push(line);
      } else {
        preamble.push(line);
      }
      continue;
    }

    if (!activeFence) {
      const headingMatch = HEADING_RE.exec(line);
      if (headingMatch) {
        const level = (headingMatch[1] ?? '#').length;
        const text = (headingMatch[2] ?? '').trim();

        while (stack.length > 0 && (stack[stack.length - 1]?.level ?? 0) >= level) {
          stack.pop();
        }
        const sectionTrail = stack.map((item) => item.text);
        stack.push({ level, text });

        current = {
          level,
          text,
          sectionTrail,
          bodyLines: [],
        };
        headings.push(current);
        continue;
      }
    }

    if (current) {
      current.bodyLines.push(line);
    } else {
      preamble.push(line);
    }
  }

  return { preamble, headings };
}

function extractCheckboxTasks(
  lines: readonly string[],
  sectionContext: string[],
  includeCompleted: boolean,
  usedKeys: Set<string>,
  counter: { value: number },
): ParsedMilestoneTask[] {
  const tasks: ParsedMilestoneTask[] = [];
  let activeFence: string | null = null;

  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? '';
    const fenceMatch = FENCE_RE.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1] ?? '```';
      if (!activeFence) {
        activeFence = marker[0] ?? '`';
      } else if (marker[0] === activeFence) {
        activeFence = null;
      }
      i += 1;
      continue;
    }

    if (activeFence) {
      i += 1;
      continue;
    }

    const cbMatch = CHECKBOX_RE.exec(line);
    if (!cbMatch) {
      i += 1;
      continue;
    }

    const baseIndent = (cbMatch[1] ?? '').length;
    const isChecked = (cbMatch[2] ?? ' ').toLowerCase() === 'x';
    const rawItemText = (cbMatch[3] ?? '').trim();

    // Collect indented continuation lines / nested sub-bullets belonging to this checkbox
    const detailLines: string[] = [];
    let j = i + 1;
    let nestedFence: string | null = null;
    while (j < lines.length) {
      const nextLine = lines[j] ?? '';
      const nextFence = FENCE_RE.exec(nextLine);
      if (nextFence) {
        const marker = nextFence[1] ?? '```';
        if (!nestedFence) {
          nestedFence = marker[0] ?? '`';
        } else if (marker[0] === nestedFence) {
          nestedFence = null;
        }
        detailLines.push(nextLine);
        j += 1;
        continue;
      }

      if (nestedFence) {
        detailLines.push(nextLine);
        j += 1;
        continue;
      }

      if (nextLine.trim().length === 0) {
        const peek = lines[j + 1];
        if (peek !== undefined && peek.trim().length > 0) {
          const peekIndent = /^(\s*)/.exec(peek)?.[1]?.length ?? 0;
          if (peekIndent > baseIndent) {
            detailLines.push('');
            j += 1;
            continue;
          }
        }
        break;
      }

      const nextIndent = /^(\s*)/.exec(nextLine)?.[1]?.length ?? 0;
      if (nextIndent > baseIndent) {
        detailLines.push(nextLine);
        j += 1;
        continue;
      }

      break;
    }

    i = j;

    if (isChecked && !includeCompleted) {
      continue;
    }

    counter.value += 1;
    const inlineKeyMatch = INLINE_TASK_KEY_RE.exec(rawItemText);
    const keyCandidate = inlineKeyMatch?.[1]
      ? inlineKeyMatch[1].toUpperCase()
      : `task-${counter.value}`;
    const title = inlineKeyMatch?.[2] ? inlineKeyMatch[2].trim() : rawItemText;
    const key = makeUniqueKey(keyCandidate, usedKeys);

    const bodyParts: string[] = [];
    if (sectionContext.length > 0) {
      bodyParts.push(`Context: ${sectionContext.join(' > ')}`);
    }
    bodyParts.push(`- [${isChecked ? 'x' : ' '}] ${rawItemText}`);
    if (detailLines.length > 0) {
      bodyParts.push(detailLines.join('\n').trimEnd());
    }

    tasks.push({
      key,
      title,
      body: bodyParts.join('\n\n').trim(),
    });
  }

  return tasks;
}

/**
 * Parses structured Milestone / Spec Markdown into discrete actionable work items.
 * Supports:
 * 1. Explicit task headings (`## TASK-1.1 ...`, `### Item 1: ...`, `## 1.2 ...`)
 *    where nested checkboxes act as acceptance criteria inside that task's body.
 * 2. Checkbox task lists (`- [ ] ...`) under milestone/section headings (skipping `- [x]` by default).
 * 3. General section headings (`## Feature A`, `## Feature B`) when no explicit task keys
 *    or checkboxes are present.
 */
export function parseMilestoneMarkdown(
  markdown: string,
  options: ParseMilestoneMarkdownOptions = {},
): ParsedMilestoneTask[] {
  const normalized = markdown.replace(/\r\n/g, '\n').trim();
  if (!normalized) {
    return [];
  }

  const includeCompleted = options.includeCompleted ?? false;
  const lines = normalized.split('\n');
  const { preamble, headings } = splitMarkdownIntoHeadings(lines);
  const usedKeys = new Set<string>();

  // Strategy 1: Explicit task/item headings (e.g. `## TASK-1.1 ...`, `### Item 1: ...`)
  const explicitTaskIndices: number[] = [];
  for (let idx = 0; idx < headings.length; idx += 1) {
    const heading = headings[idx];
    if (heading && heading.level >= 2 && extractExplicitTaskHeading(heading.text)) {
      explicitTaskIndices.push(idx);
    }
  }

  if (explicitTaskIndices.length > 0) {
    const tasks: ParsedMilestoneTask[] = [];
    for (let pos = 0; pos < explicitTaskIndices.length; pos += 1) {
      const startIdx = explicitTaskIndices[pos]!;
      const heading = headings[startIdx]!;
      const extracted = extractExplicitTaskHeading(heading.text)!;
      const key = makeUniqueKey(extracted.key, usedKeys);

      // Include any nested sub-headings (deeper level) under this task heading
      const bodyChunks: string[] = [];
      if (heading.sectionTrail.length > 0) {
        bodyChunks.push(`Context: ${heading.sectionTrail.join(' > ')}`);
      }
      const ownBody = heading.bodyLines.join('\n').trim();
      if (ownBody) {
        bodyChunks.push(ownBody);
      }

      const nextTaskIdx = explicitTaskIndices[pos + 1] ?? headings.length;
      for (let subIdx = startIdx + 1; subIdx < nextTaskIdx; subIdx += 1) {
        const sub = headings[subIdx]!;
        if (sub.level <= heading.level) {
          break;
        }
        const subPrefix = '#'.repeat(sub.level);
        const subBody = sub.bodyLines.join('\n').trim();
        bodyChunks.push(subBody ? `${subPrefix} ${sub.text}\n${subBody}` : `${subPrefix} ${sub.text}`);
      }

      tasks.push({
        key,
        title: extracted.title,
        body: bodyChunks.join('\n\n').trim() || extracted.title,
      });
    }
    return tasks;
  }

  // Strategy 2: Checkbox task lists (`- [ ] ...`) in preamble or under milestone sections
  const counter = { value: 0 };
  const checkboxTasks: ParsedMilestoneTask[] = [];

  checkboxTasks.push(
    ...extractCheckboxTasks(preamble, [], includeCompleted, usedKeys, counter),
  );
  for (const heading of headings) {
    const trail = [...heading.sectionTrail, heading.text];
    checkboxTasks.push(
      ...extractCheckboxTasks(heading.bodyLines, trail, includeCompleted, usedKeys, counter),
    );
  }

  if (checkboxTasks.length > 0) {
    return checkboxTasks;
  }

  // Check if markdown had ONLY completed checkboxes (e.g. all `- [x]`) and no other task content
  if (!includeCompleted) {
    const allCheckboxProbe = extractCheckboxTasks(lines, [], true, new Set(), { value: 0 });
    if (allCheckboxProbe.length > 0) {
      return [];
    }
  }

  // Strategy 3: General heading-based sections (split on deepest work-item heading level >= 2, or level 1)
  if (headings.length > 0) {
    const subHeadings = headings.filter((h) => h.level >= 2);
    const candidates = subHeadings.length > 0 ? subHeadings : headings;

    // Prefer leaf headings (headings that don't purely wrap deeper sibling headings)
    const leafCandidates = candidates.filter((heading, idx) => {
      const globalIdx = headings.indexOf(heading);
      const next = headings[globalIdx + 1];
      const hasBody = heading.bodyLines.some((l) => l.trim().length > 0);
      if (next && next.level > heading.level && !hasBody) {
        return false;
      }
      return idx >= 0;
    });

    const selected = leafCandidates.length > 0 ? leafCandidates : candidates;
    return selected.map((heading, idx) => {
      const key = makeUniqueKey(`task-${idx + 1}`, usedKeys);
      const bodyParts: string[] = [];
      if (heading.sectionTrail.length > 0) {
        bodyParts.push(`Context: ${heading.sectionTrail.join(' > ')}`);
      }
      const ownBody = heading.bodyLines.join('\n').trim();
      if (ownBody) {
        bodyParts.push(ownBody);
      }
      return {
        key,
        title: heading.text,
        body: bodyParts.join('\n\n').trim() || heading.text,
      };
    });
  }

  return [];
}
