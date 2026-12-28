import type { ClassifiedHarnessError } from './types.js';

export interface ClassifyHarnessErrorInput {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  aborted: boolean;
  abortReason?: unknown;
  stderr: string;
  stdout: string;
  parsedError?: string | null;
  baseUrl?: string | null;
  spawnError?: Error | null;
  resumingSessionId?: string | null;
}

const MISSING_SESSION_PATTERNS: readonly RegExp[] = [
  /\bconversation\s+(?:"[^"]+"\s+|'[^']+'\s+)?not\s+found\b/i,
  /\bno\s+conversation\s+found\s+with\s+(?:session\s+)?id\b/i,
  /\b(?:session|thread|conversation)\s+(?:"[^"]+"\s+|'[^']+'\s+|id\s+[^\s]+\s+)?(?:not\s+found|does\s+not\s+exist|missing)\b/i,
  /\bcould\s+not\s+find\s+(?:session|conversation|thread)\b/i,
  /\bno\s+rollout\s+found\s+for\s+thread\b/i,
  /\bfailed\s+to\s+read\s+session\b/i,
  // Copilot CLI reports wiped/unreadable session state as
  // "Session '<id>' was found but could not be loaded. Error: Session file is
  // corrupted or incompatible" — the resume target is unusable either way.
  /\b(?:session|conversation|thread)\b[^\n]{0,80}?\b(?:was\s+found\s+but\s+could\s+not\s+be\s+loaded|could\s+not\s+be\s+loaded|failed\s+to\s+load)\b/i,
  /\b(?:session|conversation|thread)\b[^\n]{0,80}?\b(?:corrupted|incompatible)\b/i,
];

export function isMissingNativeSessionText(text: string | null | undefined): boolean {
  if (!text) return false;
  return MISSING_SESSION_PATTERNS.some((pattern) => pattern.test(text));
}

const CORRUPT_STATE_PATTERNS: readonly RegExp[] = [
  /\bdatabase\s+disk\s+image\s+is\s+malformed\b/i,
  /\bsqlite\s+quick\s+check\s+detected\s+corruption\b/i,
  /\bsqlite(?:_corrupt|\s+error)?\b[^\n]*\b(?:corrupt(?:ed|ion)?|malformed)\b/i,
  /\bfile\s+is\s+not\s+a\s+database\b/i,
];

export function isCorruptStateErrorText(text: string | null | undefined): boolean {
  if (!text) return false;
  return CORRUPT_STATE_PATTERNS.some((pattern) => pattern.test(text));
}

const VRAM_EXHAUSTED_PATTERNS: readonly RegExp[] = [
  // Strata / llama.cpp dynamic attention cache growth failures (HTTP 400),
  // e.g. "not enough VRAM to grow the attention cache to 180224 rows ..."
  /\bnot\s+enough\s+(?:vram|video\s+memory)\b/i,
  /\bgrow\s+the\s+attention\s+cache\b/i,
  /\bvram\b[^\n]{0,80}?(?:exhausted|out\s+of|insufficient|allocation\s+failed|failed\s+to\s+allocate)/i,
  /\bkv[\s_-]?cache\b[^\n]{0,60}?(?:full|exhausted|overflow|out\s+of\s+memory|allocation\s+failed)/i,
  /\bcuda\s+out\s+of\s+memory\b/i,
  /\bout\s+of\s+(?:video\s+memory|vram)\b/i,
  /\bfailed\s+to\s+(?:allocate|reserve)\b[^\n]{0,60}?\b(?:vram|kv[\s_-]?cache|attention\s+cache)\b/i,
];

export function isVramExhaustedText(text: string | null | undefined): boolean {
  if (!text) return false;
  return VRAM_EXHAUSTED_PATTERNS.some((pattern) => pattern.test(text));
}

const CONTEXT_OVERFLOW_PATTERNS: readonly RegExp[] = [
  /\bprompt\s+is\s+too\s+long\b/i,
  /\bcontext[_\s]+length[_\s]+exceeded\b/i,
  /\bmaximum\s+context\s+length\b/i,
  /\bexceeds?[^\n]{0,60}?\bcontext\s+(?:window|limit|length)\b/i,
  /\bcontext\s+(?:window|length)\s+(?:is\s+)?exceed(?:ed|s)\b/i,
  /\btoo\s+many\s+tokens\b/i,
  /\binput\s+is\s+too\s+long\b/i,
  /\brequest\s+(?:is\s+)?too\s+large\b[^\n]{0,80}?\bcontext\b/i,
];

export function isContextOverflowText(text: string | null | undefined): boolean {
  if (!text) return false;
  return CONTEXT_OVERFLOW_PATTERNS.some((pattern) => pattern.test(text));
}

const STANDALONE_QUOTA_RATE_LIMIT_PATTERNS: readonly RegExp[] = [
  /\bindividual\s+quota\s+reached\b/i,
  /\bquota\s+(?:exceeded|exhausted|reached|limit(?:ed)?)\b/i,
  /\busage\s+(?:limit|quota)\s+(?:reached|exceeded|exhausted)\b/i,
  /\b(?:limit|cap)\s+(?:reached|exceeded)\b[^\n]{0,60}?\b(?:quota|usage|credits)\b/i,
  /\binsufficient\s+(?:quota|credits)\b/i,
  /\bout\s+of\s+credits\b/i,
  /\brate[\s_-]?limit\s+(?:exceeded|reached|hit)\b/i,
  /\btoo\s+many\s+requests\b/i,
];

/**
 * Detects high-confidence standalone quota / rate-limit notices emitted by CLI
 * harnesses as normal assistant text (e.g. `agy acp` printing
 * "⚠️ Individual quota reached. ... Resets in 50h21m18s." then exiting 0).
 *
 * Strictly guarded to avoid false positives when an agent merely discusses
 * quota/rate limits in a normal reply: the whole message must be short
 * (<= 600 chars, <= 6 non-empty lines) and contain no markdown code fences.
 */
export function isStandaloneQuotaOrRateLimitText(
  text: string | null | undefined,
): boolean {
  if (!text) return false;
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 600) return false;
  if (trimmed.includes('```') || trimmed.includes('~~~')) return false;
  const nonEmptyLines = trimmed.split(/\r?\n/).filter((line) => line.trim().length > 0);
  if (nonEmptyLines.length === 0 || nonEmptyLines.length > 6) return false;
  return STANDALONE_QUOTA_RATE_LIMIT_PATTERNS.some((pattern) => pattern.test(trimmed));
}

const CORRUPT_DB_PATH_RE =
  /\bdatabase=(?:"([^"\r\n]+\.(?:sqlite3?|db))"|'([^'\r\n]+\.(?:sqlite3?|db))'|([^\s"'`]+\.(?:sqlite3?|db)))/gi;

export function extractCorruptDatabasePaths(text: string | null | undefined): string[] {
  if (!text) return [];
  const found = new Set<string>();
  let match: RegExpExecArray | null;
  CORRUPT_DB_PATH_RE.lastIndex = 0;
  while ((match = CORRUPT_DB_PATH_RE.exec(text)) !== null) {
    const candidate = (match[1] ?? match[2] ?? match[3] ?? '').trim();
    if (candidate) {
      found.add(candidate);
    }
  }
  return [...found];
}

function extractHttpStatus(text: string): number | null {
  const patterns = [
    /\bhttp(?:\s+status)?\s*[:/]?\s*(401|402|403|408|429|500|502|503|504|529)\b/i,
    /\bstatus(?:\s+code)?\s*[:=]?\s*(401|402|403|408|429|500|502|503|504|529)\b/i,
    /\berror\s*[:=]?\s*(401|402|403|429|500|502|503|504|529)\b/i,
    /"status"\s*:\s*(401|402|403|429|500|502|503|504|529)\b/,
    /\b(429)\s+too\s+many\s+requests\b/i,
    /\b(503)\s+service\s+unavailable\b/i,
    /\b(502)\s+bad\s+gateway\b/i,
    /\b(504)\s+gateway\s+timeout\b/i,
    /\b(401)\s+unauthorized\b/i,
    /\b(403)\s+forbidden\b/i,
    /\b(402)\s+payment\s+required\b/i,
  ];

  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (match?.[1]) {
      return Number.parseInt(match[1], 10);
    }
  }
  return null;
}

const CLI_USAGE_HEADER_RE = /^\s*(?:usage(?:\s+of\b|:)|available\s+(?:sub)?commands:|commands:)/i;

function summarizeErrorMessage(input: ClassifyHarnessErrorInput): string {
  if (input.aborted) {
    if (typeof input.abortReason === 'string' && input.abortReason.trim()) {
      return input.abortReason.trim();
    }
    return 'Turn cancelled';
  }
  if (input.spawnError) {
    return input.spawnError.message;
  }
  if (input.parsedError && input.parsedError.trim()) {
    return input.parsedError.trim().slice(0, 600);
  }
  const stderrTrimmed = input.stderr.trim();
  if (stderrTrimmed) {
    const lines = stderrTrimmed.split(/\r?\n/).filter((l) => l.trim().length > 0);
    const usageIndex = lines.findIndex((l) => CLI_USAGE_HEADER_RE.test(l));
    if (usageIndex >= 0) {
      const start = usageIndex <= 3 ? 0 : Math.max(0, usageIndex - 2);
      return lines.slice(start, start + 6).join('\n').slice(0, 600);
    }
    return lines.slice(-6).join('\n').slice(0, 600);
  }
  const stdoutTrimmed = input.stdout.trim();
  if (stdoutTrimmed) {
    const lines = stdoutTrimmed.split(/\r?\n/).filter((l) => l.trim().length > 0);
    const filteredLines: string[] = [];
    for (const line of lines) {
      const trimmedLine = line.trim();
      if (trimmedLine.startsWith('{')) {
        try {
          const parsed = JSON.parse(trimmedLine) as Record<string, unknown> | null;
          if (parsed && typeof parsed === 'object' && parsed.jsonrpc === '2.0') {
            const errField = parsed.error;
            if (errField && typeof errField === 'object' && !Array.isArray(errField)) {
              const errMsg = (errField as Record<string, unknown>).message;
              if (typeof errMsg === 'string' && errMsg.trim().length > 0) {
                filteredLines.push(errMsg.trim());
              }
            } else if (typeof errField === 'string' && errField.trim().length > 0) {
              filteredLines.push(errField.trim());
            }
            continue;
          }
        } catch {
          // Not valid JSON; treat as plain stdout line
        }
      }
      filteredLines.push(line);
    }
    if (filteredLines.length > 0) {
      return filteredLines.slice(-4).join('\n').slice(0, 600);
    }
  }
  if (input.signal) {
    return `Process terminated by signal ${input.signal}`;
  }
  return `Process exited with code ${input.exitCode ?? 1}`;
}

/**
 * Classifies CLI subprocess failures from exit code, stderr, stdout, and parsed error text
 * into canonical AgentMesh v3 error codes + HTTP statuses so ModelRouter can trigger
 * instant 503 failover or 429 cooldown.
 */
export function classifyHarnessError(
  input: ClassifyHarnessErrorInput,
): ClassifiedHarnessError {
  const message = summarizeErrorMessage(input);

  if (input.aborted) {
    return {
      errorCode: 'cancelled',
      httpStatus: null,
      retryable: false,
      message,
    };
  }

  const combined = [
    input.spawnError?.message ?? '',
    input.parsedError ?? '',
    input.stderr,
    input.stdout.slice(-4000),
  ]
    .filter(Boolean)
    .join('\n');

  const detectedStatus = extractHttpStatus(combined);

  // 1. Quota / billing / credit exhaustion (check before generic rate limit)
  if (
    detectedStatus === 402 ||
    /\b(insufficient[_\s-]?quota|quota\s+(?:exceeded|exhausted|reached|limit)|out\s+of\s+credits|credit\s+balance|billing\s+(?:limit|hard\s+limit|inactive)|payment\s+required|usage\s+limit\s+reached|premium\s+requests?\s+(?:exhausted|exceeded|limit))\b/i.test(
      combined,
    )
  ) {
    return {
      errorCode: 'quota_exhausted',
      httpStatus: detectedStatus ?? 429,
      retryable: true,
      message,
    };
  }

  // 2. Rate limiting (HTTP 429)
  if (
    detectedStatus === 429 ||
    /\b(rate[_\s-]?limit(?:ed|ing|_exceeded)?|too\s+many\s+requests|throttl(?:ed|ing)|retry[-\s]?after|requests?\s+per\s+minute|tokens?\s+per\s+minute)\b/i.test(
      combined,
    )
  ) {
    return {
      errorCode: 'rate_limited',
      httpStatus: 429,
      retryable: true,
      message,
    };
  }

  // 3. Companion / local proxy offline (ECONNREFUSED / unreachable local/custom endpoint)
  if (/\bcredential\s+identity\s+request\s+unavailable\b/i.test(combined)) {
    return {
      errorCode: 'companion_offline',
      httpStatus: 503,
      retryable: true,
      message,
    };
  }
  const isExplicitAuthStatus = detectedStatus === 401 || detectedStatus === 403;
  const isConnectionFailure =
    !isExplicitAuthStatus &&
    /(?:\b(?:ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ECONNRESET|ETIMEDOUT|ESOCKETTIMEDOUT|EPIPE|EAI_AGAIN|ENOTFOUND|connection\s+(?:refused|failed|reset|closed|timed\s+out|error)|error\s+(?:sending\s+request|trying\s+to\s+connect|connecting)|stream\s+disconnected|socket\s+hang\s+up|network\s+(?:error|unreachable|is\s+unreachable|timeout)|dns\s+(?:error|lookup\s+failed|resolution\s+failed)|failed\s+to\s+connect|could\s+not\s+connect|unable\s+to\s+connect|companion\s+offline|fetch\s+failed|request\s+timed\s+out|connect\s+timeout|timed\s+out\s+waiting)\b|reconnecting\.{0,3}\s+waiting\s+for\s+network)/i.test(
      combined,
    );
  const referencesLocalOrCompanion =
    Boolean(input.baseUrl) ||
    /\b(127\.0\.0\.1|localhost|11434|spence-ai|aip[_\s-]?companion|ollama)\b/i.test(combined);

  if (isConnectionFailure && referencesLocalOrCompanion) {
    return {
      errorCode: 'companion_offline',
      httpStatus: 503,
      retryable: true,
      message,
    };
  }

  // 4. Service unavailable / overloaded / 5xx gateway failures
  if (
    detectedStatus === 503 ||
    detectedStatus === 502 ||
    detectedStatus === 504 ||
    detectedStatus === 529 ||
    /\b(service\s+unavailable|overloaded(?:_error)?|bad\s+gateway|gateway\s+timeout|temporarily\s+unavailable|upstream\s+(?:unavailable|error|timeout)|model\s+is\s+overloaded|server\s+is\s+busy)\b/i.test(
      combined,
    ) ||
    isConnectionFailure
  ) {
    return {
      errorCode: 'service_unavailable',
      httpStatus: detectedStatus ?? 503,
      retryable: true,
      message,
    };
  }

  // 5. Auth failures (401 / 403 / invalid token / classic PAT rejection / revoked companion credentials)
  if (
    detectedStatus === 401 ||
    detectedStatus === 403 ||
    /\b(unauthorized|authentication\s+failed|authentication\s+required|re-?authentication\s+required|invalid[_\s-]?api[_\s-]?key|invalid[_\s-]?token|not\s+logged\s+in|not\s+authenticated|no\s+authentication\s+information|token\s+(?:expired|revoked|rejected|refused)|expired\s+token|refresh\s+token\s+(?:revoked|invalid|expired|rejected|refused)|identity\s+request\s+refused|credential\s+(?:revoked|invalid|expired|rejected|refused|unsafe\s+or\s+unavailable\s+(?:storage|lock)|corrupt\s+storage)|classic\s+personal\s+access\s+token|forbidden|bad\s+credentials|login\s+required)\b/i.test(
      combined,
    )
  ) {
    return {
      errorCode: 'auth_failed',
      httpStatus: detectedStatus ?? 401,
      retryable: false,
      message,
    };
  }

  // 5a. Corrupt local CLI SQLite state (e.g. Codex thread_history_1.sqlite malformed)
  if (isCorruptStateErrorText(combined)) {
    return {
      errorCode: 'corrupt_state',
      httpStatus: null,
      retryable: true,
      message,
    };
  }

  // 5b. Missing native CLI conversation/session when resuming
  if (input.resumingSessionId?.trim() && isMissingNativeSessionText(combined)) {
    return {
      errorCode: 'session_not_found',
      httpStatus: null,
      retryable: true,
      message,
    };
  }

  // 5c. Desktop / computer-use automation errors
  if (
    /\bDESKTOP_(?:UNSUPPORTED_PLATFORM|WINDOW_NOT_FOUND|ELEMENT_NOT_FOUND|ACTION_FAILED|VISION_FALLBACK_DISABLED|WORKER_TIMEOUT|CAPTURE_FAILED)\b/.test(
      combined,
    )
  ) {
    return {
      errorCode: 'desktop_error',
      httpStatus: null,
      retryable: false,
      message,
    };
  }

  // 5d. Model unavailable on this runner/account (eligible for runner-scoped failover)
  if (
    /\bmodel\s+(?:"[^"]+"|'[^']+'|[^\s]+)\s+(?:is\s+)?not\s+available\b/i.test(combined) ||
    /\bunknown\s+model\b/i.test(combined)
  ) {
    return {
      errorCode: 'model_unavailable',
      httpStatus: 400,
      retryable: true,
      message,
    };
  }

  // 5e. Local inference VRAM / KV-cache exhaustion (Strata / llama.cpp / vLLM / CUDA OOM).
  // Session-size dependent, not a host outage: retryable so the server can compact the
  // native session or fail over without a global provider cooldown.
  if (isVramExhaustedText(combined)) {
    return {
      errorCode: 'vram_exhausted',
      httpStatus: detectedStatus ?? 400,
      retryable: true,
      message,
    };
  }

  // 5f. Context-length overflow (provider context window exceeded, e.g. "prompt is too long")
  if (isContextOverflowText(combined)) {
    return {
      errorCode: 'context_overflow',
      httpStatus: detectedStatus ?? 400,
      retryable: true,
      message,
    };
  }

  // 6. Generic process error
  return {
    errorCode: 'process_error',
    httpStatus: detectedStatus,
    retryable: detectedStatus !== null && detectedStatus >= 500,
    message,
  };
}
