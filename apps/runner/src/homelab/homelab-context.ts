import { execInProcessGroup } from '../process/kill-tree.js';

export const DEFAULT_LOKI_URL = 'http://loki-gateway.monitoring.svc.cluster.local';

export interface HomelabConfig {
  enabled: boolean;
  allowedNamespaces: string[];
  lokiUrl?: string;
  prometheusUrl?: string;
}

export interface HomelabContextPromptOptions {
  homelabContextEnabled: boolean;
  allowedNamespaces: readonly string[];
  lokiUrl?: string;
  prometheusUrl?: string;
}

export interface HomelabCommandValidationResult {
  allowed: boolean;
  reason?: string;
  verb?: string;
  namespace?: string;
}

export interface QueryLokiLogsOptions {
  lokiUrl?: string;
  query: string;
  since?: string | number;
  limit?: number;
  maxOutputBytes?: number;
  direction?: 'forward' | 'backward';
  nowMs?: number;
  fetchFn?: typeof fetch;
  signal?: AbortSignal;
}

export interface LokiLogEntry {
  timestamp: string;
  timestampNs: string;
  labels: Record<string, string>;
  line: string;
}

export interface QueryLokiLogsResult {
  query: string;
  entries: LokiLogEntry[];
  formatted: string;
  truncated: boolean;
}

export interface HomelabCommandOutput {
  exitCode: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
}

export type HomelabExecFn = (
  command: string,
  args: readonly string[],
  options: { timeoutMs: number },
) => Promise<{ exitCode: number; stdout: string; stderr: string }>;

const ALLOWED_KUBECTL_VERBS = new Set(['get', 'describe', 'logs', 'top', 'events']);

const FORBIDDEN_RESOURCE_BASES = new Set([
  'secret',
  'secrets',
  'externalsecret',
  'externalsecrets',
  'sealedsecret',
  'sealedsecrets',
  'secretstore',
  'secretstores',
  'clustersecretstore',
  'clustersecretstores',
  'serviceaccount',
  'serviceaccounts',
  'sa',
  'role',
  'roles',
  'rolebinding',
  'rolebindings',
  'clusterrole',
  'clusterroles',
  'clusterrolebinding',
  'clusterrolebindings',
  'tokenrequest',
  'tokenrequests',
  'tokenreview',
  'tokenreviews',
  'certificatesigningrequest',
  'certificatesigningrequests',
  'csr',
]);

const FORBIDDEN_FLAGS = new Set([
  '-A',
  '--all-namespaces',
  '--kubeconfig',
  '--token',
  '--server',
  '-s',
  '--as',
  '--as-group',
  '--as-uid',
  '--certificate-authority',
  '--client-certificate',
  '--client-key',
  '--username',
  '--password',
  '-f',
  '--filename',
  '-k',
  '--kustomize',
  '--raw',
  '--subresource',
]);

const FLAGS_WITH_VALUE = new Set([
  '-n',
  '--namespace',
  '-o',
  '--output',
  '-l',
  '--selector',
  '--field-selector',
  '--sort-by',
  '--tail',
  '--since',
  '--since-time',
  '--limit-bytes',
  '-c',
  '--container',
  '--context',
  '--request-timeout',
  '--chunk-size',
  '--for',
  '--types',
]);

const K8S_NAMESPACE_RE = /^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$/;

function normalizeAllowedNamespaces(namespaces: readonly string[]): string[] {
  const unique = new Set<string>();
  for (const ns of namespaces) {
    const trimmed = ns.trim();
    if (trimmed && K8S_NAMESPACE_RE.test(trimmed)) {
      unique.add(trimmed);
    }
  }
  return Array.from(unique);
}

/**
 * Loads homelab troubleshooting configuration from environment variables.
 */
export function loadHomelabConfig(env: NodeJS.ProcessEnv = process.env): HomelabConfig {
  const enabledRaw = (env['HOMELAB_CONTEXT_ENABLED'] ?? '').trim().toLowerCase();
  const enabled = enabledRaw === 'true' || enabledRaw === '1' || enabledRaw === 'yes';
  const rawNamespaces = (env['HOMELAB_ALLOWED_NAMESPACES'] ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  const allowedNamespaces = normalizeAllowedNamespaces(rawNamespaces);
  const lokiUrl = env['HOMELAB_LOKI_URL']?.trim() || undefined;
  const prometheusUrl = env['HOMELAB_PROMETHEUS_URL']?.trim() || undefined;

  return {
    enabled,
    allowedNamespaces,
    ...(lokiUrl ? { lokiUrl } : {}),
    ...(prometheusUrl ? { prometheusUrl } : {}),
  };
}

function isForbiddenResourceToken(token: string): string | null {
  // Handle comma-separated resource lists (e.g. `pods,secrets`)
  const parts = token.split(',');
  for (const part of parts) {
    const trimmed = part.trim().toLowerCase();
    if (!trimmed) continue;
    // Strip resource/name (`secrets/my-secret`) and API group (`secrets.v1`, `externalsecrets.external-secrets.io`)
    const beforeSlash = trimmed.split('/')[0] ?? '';
    const baseName = beforeSlash.split('.')[0] ?? '';
    if (FORBIDDEN_RESOURCE_BASES.has(baseName)) {
      return baseName;
    }
  }
  return null;
}

/**
 * Validates that a `kubectl` argument list is strictly read-only, never accesses
 * secrets or privileged RBAC resources, and stays strictly within `allowedNamespaces`.
 */
export function validateHomelabCommand(
  rawArgs: readonly string[],
  allowedNamespaces: readonly string[] = [],
): HomelabCommandValidationResult {
  const namespaces = normalizeAllowedNamespaces(allowedNamespaces);
  if (namespaces.length === 0) {
    return {
      allowed: false,
      reason: 'No allowed homelab namespaces configured',
    };
  }

  const trimmedArgs = rawArgs.map((a) => a.trim()).filter((a) => a.length > 0);
  if (trimmedArgs.length === 0) {
    return { allowed: false, reason: 'Empty kubectl command' };
  }

  // Strip optional leading `kubectl` binary token
  let startIdx = 0;
  const firstToken = trimmedArgs[0] ?? '';
  if (firstToken === 'kubectl' || firstToken.endsWith('/kubectl')) {
    startIdx = 1;
  }

  const args = trimmedArgs.slice(startIdx);
  if (args.length === 0) {
    return { allowed: false, reason: 'Missing kubectl verb' };
  }

  let verb: string | undefined;
  let namespace: string | undefined;
  const positionalArgs: string[] = [];

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;

    // Reject `--` passthrough (e.g. `exec -- sh` or arbitrary subcommands)
    if (token === '--') {
      return { allowed: false, reason: 'Command passthrough "--" is not allowed' };
    }

    // Handle flags
    if (token.startsWith('-')) {
      const eqIdx = token.indexOf('=');
      const flagName = eqIdx >= 0 ? token.slice(0, eqIdx) : token;
      const inlineValue = eqIdx >= 0 ? token.slice(eqIdx + 1) : undefined;

      if (FORBIDDEN_FLAGS.has(flagName)) {
        return {
          allowed: false,
          reason: `Flag "${flagName}" is not permitted in read-only homelab mode`,
        };
      }

      // Compact -n<namespace> form (e.g. `-nbudget-app`)
      if (flagName.startsWith('-n') && flagName.length > 2 && eqIdx < 0) {
        const compactNs = flagName.slice(2);
        if (namespace && namespace !== compactNs) {
          return { allowed: false, reason: 'Multiple conflicting namespace flags' };
        }
        namespace = compactNs;
        continue;
      }

      if (flagName === '-n' || flagName === '--namespace') {
        let nsValue = inlineValue;
        if (nsValue === undefined) {
          i += 1;
          nsValue = args[i];
        }
        if (!nsValue || nsValue.startsWith('-')) {
          return { allowed: false, reason: 'Missing value for namespace flag' };
        }
        if (namespace && namespace !== nsValue) {
          return { allowed: false, reason: 'Multiple conflicting namespace flags' };
        }
        namespace = nsValue;
        continue;
      }

      // Skip value argument of known safe value-bearing flags
      if (FLAGS_WITH_VALUE.has(flagName) && inlineValue === undefined) {
        i += 1;
        if (i >= args.length) {
          return { allowed: false, reason: `Missing value for flag "${flagName}"` };
        }
      }
      continue;
    }

    if (!verb) {
      verb = token.toLowerCase();
    } else {
      positionalArgs.push(token);
    }
  }

  if (!verb) {
    return { allowed: false, reason: 'Missing kubectl verb' };
  }

  if (!ALLOWED_KUBECTL_VERBS.has(verb)) {
    return {
      allowed: false,
      verb,
      reason: `kubectl verb "${verb}" is not allowed (permitted: get, describe, logs, top, events)`,
    };
  }

  if (!namespace) {
    return {
      allowed: false,
      verb,
      reason: 'An explicit namespace (-n/--namespace) is required',
    };
  }

  if (!namespaces.includes(namespace)) {
    return {
      allowed: false,
      verb,
      namespace,
      reason: `Namespace "${namespace}" is not in allowedNamespaces (${namespaces.join(', ')})`,
    };
  }

  // Enforce resource safety for resource-targeted verbs
  if (verb === 'get' || verb === 'describe') {
    if (positionalArgs.length === 0) {
      return {
        allowed: false,
        verb,
        namespace,
        reason: `kubectl ${verb} requires a resource type`,
      };
    }

    for (const arg of positionalArgs) {
      const forbidden = isForbiddenResourceToken(arg);
      if (forbidden) {
        return {
          allowed: false,
          verb,
          namespace,
          reason: `Access to resource "${forbidden}" is forbidden in read-only homelab mode`,
        };
      }
    }
  } else if (verb === 'top') {
    const target = positionalArgs[0]?.toLowerCase();
    if (!target || !['pod', 'pods', 'po'].includes(target)) {
      return {
        allowed: false,
        verb,
        namespace,
        reason: 'kubectl top is restricted to pods within allowed namespaces',
      };
    }
  } else if (verb === 'logs') {
    if (positionalArgs.length === 0) {
      return {
        allowed: false,
        verb,
        namespace,
        reason: 'kubectl logs requires a pod or workload target',
      };
    }
    const forbidden = isForbiddenResourceToken(positionalArgs[0]!);
    if (forbidden) {
      return {
        allowed: false,
        verb,
        namespace,
        reason: `Access to resource "${forbidden}" is forbidden`,
      };
    }
  }

  return {
    allowed: true,
    verb,
    namespace,
  };
}

/**
 * Boolean convenience wrapper around `validateHomelabCommand`.
 */
export function isAllowedHomelabCommand(
  args: readonly string[],
  allowedNamespacesOrConfig: readonly string[] | Pick<HomelabConfig, 'allowedNamespaces'> = [],
): boolean {
  const namespaces =
    'allowedNamespaces' in allowedNamespacesOrConfig
      ? allowedNamespacesOrConfig.allowedNamespaces
      : allowedNamespacesOrConfig;
  return validateHomelabCommand(args, namespaces).allowed;
}

/**
 * Produces a concise (~500–650 byte) system instruction block injected into the
 * turn prompt ONLY when `homelabContextEnabled` is true and at least one allowed
 * namespace is configured.
 */
export function buildHomelabContextPrompt(opts: HomelabContextPromptOptions): string {
  if (!opts.homelabContextEnabled) {
    return '';
  }

  const namespaces = normalizeAllowedNamespaces(opts.allowedNamespaces);
  if (namespaces.length === 0) {
    return '';
  }

  const nsList = namespaces.join(', ');
  const lokiEndpoint = opts.lokiUrl?.trim() || DEFAULT_LOKI_URL;
  const lines = [
    '[Homelab Read-Only K8s Context]',
    `Allowed namespaces: ${nsList}`,
    'kubectl (read-only ONLY, always pass -n <ns>; never mutate or read secrets):',
    '  kubectl get|describe|logs|top pods|events -n <ns>',
    'Runner CLI helpers:',
    '  homelab-pods <ns>',
    '  homelab-logs <ns> <pod|deploy/name> [tail=100]',
    `  homelab-loki '<LogQL>' [since=15m]  (Loki: ${lokiEndpoint})`,
  ];

  if (opts.prometheusUrl?.trim()) {
    lines.push(`Prometheus: ${opts.prometheusUrl.trim()}`);
  }

  return lines.join('\n');
}

/**
 * Alias for `buildHomelabContextPrompt` for orchestrator/runner wiring clarity.
 */
export const buildHomelabSystemNote = buildHomelabContextPrompt;

// ---------------------------------------------------------------------------
// Loki Query Helper
// ---------------------------------------------------------------------------

const DURATION_RE = /^(\d+)\s*(ms|s|m|h|d)$/i;

function parseSinceDurationMs(since: string | number | undefined): number {
  if (since === undefined) {
    return 15 * 60 * 1000;
  }
  if (typeof since === 'number') {
    if (!Number.isFinite(since) || since <= 0) {
      throw new Error(`Invalid Loki "since" duration: ${String(since)}`);
    }
    return Math.floor(since);
  }
  const match = DURATION_RE.exec(since.trim());
  if (!match) {
    throw new Error(
      `Invalid Loki "since" duration "${since}". Expected format like "15m", "1h", "30s", or "2d".`,
    );
  }
  const amount = Number.parseInt(match[1] ?? '0', 10);
  const unit = (match[2] ?? 'm').toLowerCase();
  if (amount <= 0) {
    throw new Error(`Invalid Loki "since" duration "${since}"`);
  }
  switch (unit) {
    case 'ms':
      return amount;
    case 's':
      return amount * 1000;
    case 'm':
      return amount * 60 * 1000;
    case 'h':
      return amount * 60 * 60 * 1000;
    case 'd':
      return amount * 24 * 60 * 60 * 1000;
    default:
      throw new Error(`Unsupported duration unit "${unit}"`);
  }
}

interface RawLokiStream {
  stream?: Record<string, string>;
  values?: Array<[string, string]>;
}

interface RawLokiResponse {
  status?: string;
  data?: {
    resultType?: string;
    result?: RawLokiStream[];
  };
}

function nsStringToIso(nsStr: string): string {
  try {
    const ms = Number(BigInt(nsStr) / 1_000_000n);
    if (Number.isFinite(ms)) {
      return new Date(ms).toISOString();
    }
  } catch {
    // Fallback below
  }
  return new Date().toISOString();
}

/**
 * Queries Loki's `/loki/api/v1/query_range` endpoint and returns bounded,
 * human-readable log entries suitable for LLM troubleshooting turns.
 */
export async function queryLokiLogs(
  options: QueryLokiLogsOptions,
): Promise<QueryLokiLogsResult> {
  const query = options.query.trim();
  if (!query) {
    throw new Error('Loki LogQL query must not be empty');
  }

  const baseUrl = (options.lokiUrl?.trim() || DEFAULT_LOKI_URL).replace(/\/+$/, '');
  const endpoint = baseUrl.endsWith('/loki/api/v1/query_range')
    ? baseUrl
    : `${baseUrl}/loki/api/v1/query_range`;

  const durationMs = parseSinceDurationMs(options.since);
  const limit = Math.max(1, Math.min(500, options.limit ?? 100));
  const maxOutputBytes = Math.max(256, options.maxOutputBytes ?? 16 * 1024);
  const direction = options.direction ?? 'backward';
  const nowMs = options.nowMs ?? Date.now();

  const endNs = (BigInt(Math.floor(nowMs)) * 1_000_000n).toString();
  const startNs = (BigInt(Math.max(0, Math.floor(nowMs - durationMs))) * 1_000_000n).toString();

  const params = new URLSearchParams({
    query,
    start: startNs,
    end: endNs,
    limit: String(limit),
    direction,
  });

  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const response = await fetchFn(`${endpoint}?${params.toString()}`, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal: options.signal,
  });

  if (!response.ok) {
    const bodyText = await response.text().catch(() => '');
    throw new Error(
      `Loki query failed with HTTP ${response.status}${bodyText ? `: ${bodyText.slice(0, 200)}` : ''}`,
    );
  }

  const payload = (await response.json()) as RawLokiResponse;
  const streams = payload.data?.result ?? [];

  const entries: LokiLogEntry[] = [];
  for (const stream of streams) {
    const labels = stream.stream ?? {};
    for (const pair of stream.values ?? []) {
      const tsNs = pair[0];
      const line = pair[1];
      if (typeof tsNs !== 'string' || typeof line !== 'string') continue;
      entries.push({
        timestamp: nsStringToIso(tsNs),
        timestampNs: tsNs,
        labels,
        line,
      });
    }
  }

  entries.sort((a, b) => {
    const diff = BigInt(a.timestampNs) - BigInt(b.timestampNs);
    if (diff === 0n) return 0;
    return direction === 'backward' ? (diff > 0n ? -1 : 1) : diff > 0n ? 1 : -1;
  });

  const boundedEntries = entries.slice(0, limit);
  const formattedLines: string[] = [];
  let byteCount = 0;
  let truncated = entries.length > limit;

  for (const entry of boundedEntries) {
    const podLabel = entry.labels['pod'] ?? entry.labels['app'] ?? entry.labels['container'] ?? '';
    const prefix = podLabel ? `${entry.timestamp} [${podLabel}] ` : `${entry.timestamp} `;
    const lineText = `${prefix}${entry.line}`;
    const lineBytes = Buffer.byteLength(lineText, 'utf8') + 1;

    if (byteCount + lineBytes > maxOutputBytes) {
      truncated = true;
      break;
    }
    formattedLines.push(lineText);
    byteCount += lineBytes;
  }

  let formatted = formattedLines.join('\n');
  if (truncated) {
    formatted = formatted ? `${formatted}\n... [truncated]` : '... [truncated]';
  }

  return {
    query,
    entries: boundedEntries,
    formatted,
    truncated,
  };
}

// ---------------------------------------------------------------------------
// HomelabDiagnostics Service
// ---------------------------------------------------------------------------

export interface HomelabDiagnosticsOptions {
  config: HomelabConfig;
  execFn?: HomelabExecFn;
  fetchFn?: typeof fetch;
}

/**
 * Runner-side helper encapsulating read-only K8s diagnostics, command validation,
 * Loki queries, and per-turn system note generation.
 */
export class HomelabDiagnostics {
  private readonly config: HomelabConfig;
  private readonly execFn: HomelabExecFn;
  private readonly fetchFn?: typeof fetch;

  constructor(options: HomelabDiagnosticsOptions) {
    this.config = {
      enabled: options.config.enabled,
      allowedNamespaces: normalizeAllowedNamespaces(options.config.allowedNamespaces),
      ...(options.config.lokiUrl ? { lokiUrl: options.config.lokiUrl } : {}),
      ...(options.config.prometheusUrl ? { prometheusUrl: options.config.prometheusUrl } : {}),
    };
    this.execFn =
      options.execFn ??
      (async (command, args, execOpts) => {
        const res = await execInProcessGroup(command, [...args], {
          timeoutMs: execOpts.timeoutMs,
          graceMs: 500,
        });
        return {
          exitCode: res.exitCode ?? 1,
          stdout: res.stdout,
          stderr: res.stderr,
        };
      });
    this.fetchFn = options.fetchFn;
  }

  isEnabled(): boolean {
    return this.config.enabled && this.config.allowedNamespaces.length > 0;
  }

  getAllowedNamespaces(): readonly string[] {
    return this.config.allowedNamespaces;
  }

  buildSystemNote(sessionHomelabEnabled = true): string {
    return buildHomelabContextPrompt({
      homelabContextEnabled: this.config.enabled && sessionHomelabEnabled,
      allowedNamespaces: this.config.allowedNamespaces,
      lokiUrl: this.config.lokiUrl,
      prometheusUrl: this.config.prometheusUrl,
    });
  }

  validateCommand(args: readonly string[]): HomelabCommandValidationResult {
    return validateHomelabCommand(args, this.config.allowedNamespaces);
  }

  isAllowedCommand(args: readonly string[]): boolean {
    return this.validateCommand(args).allowed;
  }

  async runKubectl(
    args: readonly string[],
    options: { timeoutMs?: number; maxOutputBytes?: number } = {},
  ): Promise<HomelabCommandOutput> {
    if (!this.isEnabled()) {
      throw new Error('Homelab K8s diagnostics are disabled on this runner');
    }

    const validation = this.validateCommand(args);
    if (!validation.allowed) {
      throw new Error(`Blocked homelab kubectl command: ${validation.reason ?? 'disallowed'}`);
    }

    const strippedArgs =
      args[0] === 'kubectl' || args[0]?.endsWith('/kubectl') ? args.slice(1) : args;

    const maxBytes = Math.max(256, options.maxOutputBytes ?? 32 * 1024);
    const res = await this.execFn('kubectl', strippedArgs, {
      timeoutMs: options.timeoutMs ?? 15_000,
    });

    const stdoutBuf = Buffer.from(res.stdout, 'utf8');
    const truncated = stdoutBuf.byteLength > maxBytes;
    const stdout = truncated
      ? `${stdoutBuf.subarray(0, maxBytes).toString('utf8')}\n... [truncated]`
      : res.stdout;

    return {
      exitCode: res.exitCode,
      stdout,
      stderr: res.stderr,
      truncated,
    };
  }

  async queryLogs(
    options: Omit<QueryLokiLogsOptions, 'lokiUrl' | 'fetchFn'> & { lokiUrl?: string },
  ): Promise<QueryLokiLogsResult> {
    if (!this.isEnabled()) {
      throw new Error('Homelab K8s diagnostics are disabled on this runner');
    }
    return queryLokiLogs({
      ...options,
      lokiUrl: options.lokiUrl ?? this.config.lokiUrl ?? DEFAULT_LOKI_URL,
      fetchFn: this.fetchFn,
    });
  }
}

// ---------------------------------------------------------------------------
// Shell Helper Script Templates for Dockerfile.runner (`/usr/local/bin/`)
// ---------------------------------------------------------------------------

export const HOMELAB_HELPER_SCRIPTS: Record<
  'homelab-pods' | 'homelab-logs' | 'homelab-loki',
  string
> = {
  'homelab-pods': `#!/usr/bin/env bash
set -euo pipefail

NS="\${1:-}"
if [[ -z "$NS" ]]; then
  echo "Usage: homelab-pods <namespace>" >&2
  exit 2
fi

ALLOWED="\${HOMELAB_ALLOWED_NAMESPACES:-}"
if [[ -z "$ALLOWED" ]] || [[ ",$ALLOWED," != *",$NS,"* ]]; then
  echo "Error: namespace '$NS' is not in HOMELAB_ALLOWED_NAMESPACES ($ALLOWED)" >&2
  exit 1
fi

echo "=== Pods in $NS ==="
kubectl get pods -n "$NS" -o wide
echo ""
echo "=== Recent Warning Events in $NS ==="
kubectl get events -n "$NS" --field-selector type=Warning --sort-by='.lastTimestamp' | tail -n 20 || true
`,

  'homelab-logs': `#!/usr/bin/env bash
set -euo pipefail

NS="\${1:-}"
TARGET="\${2:-}"
TAIL="\${3:-100}"

if [[ -z "$NS" || -z "$TARGET" ]]; then
  echo "Usage: homelab-logs <namespace> <pod|deploy/name> [tail=100]" >&2
  exit 2
fi

ALLOWED="\${HOMELAB_ALLOWED_NAMESPACES:-}"
if [[ -z "$ALLOWED" ]] || [[ ",$ALLOWED," != *",$NS,"* ]]; then
  echo "Error: namespace '$NS' is not in HOMELAB_ALLOWED_NAMESPACES ($ALLOWED)" >&2
  exit 1
fi

kubectl logs -n "$NS" "$TARGET" --tail="$TAIL" --timestamps
`,

  'homelab-loki': `#!/usr/bin/env bash
set -euo pipefail

QUERY="\${1:-}"
SINCE="\${2:-15m}"
LIMIT="\${3:-100}"
LOKI_URL="\${HOMELAB_LOKI_URL:-${DEFAULT_LOKI_URL}}"

if [[ -z "$QUERY" ]]; then
  echo "Usage: homelab-loki '<LogQL>' [since=15m] [limit=100]" >&2
  exit 2
fi

END_NS="$(date +%s)000000000"
UNIT="\${SINCE: -1}"
VAL="\${SINCE%?}"
case "$UNIT" in
  s) SECS="$VAL" ;;
  m) SECS="$((VAL * 60))" ;;
  h) SECS="$((VAL * 3600))" ;;
  d) SECS="$((VAL * 86400))" ;;
  *) echo "Invalid since duration: $SINCE (use s/m/h/d)" >&2; exit 2 ;;
esac
START_NS="$(( $(date +%s) - SECS ))000000000"

curl -fsS --get "\${LOKI_URL%/}/loki/api/v1/query_range" \\
  --data-urlencode "query=$QUERY" \\
  --data-urlencode "start=$START_NS" \\
  --data-urlencode "end=$END_NS" \\
  --data-urlencode "limit=$LIMIT" \\
  --data-urlencode "direction=backward" \\
  | head -c 16384
`,
};
