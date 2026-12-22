import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  ProviderQuotaProbeTarget,
  ProviderQuotaSnapshot,
  ProviderQuotaUnit,
  ProviderQuotaWindow,
} from '@agentmesh/shared';
import { isValidCommandToken } from '../config.js';
import {
  findExecutableInPath,
  isBinaryInAllowSet,
  stripWindowsExecutableExtension,
} from '../process/path-resolver.js';
import { buildCompanionVaultEnv } from './auth-bundle.js';
import {
  buildHarnessAuthEnv,
  defaultExecFile,
  findStoredCopilotToken,
  type ExecFileFn,
} from './cli-discovery.js';
import { isSupportedCopilotToken } from './copilot-adapter.js';

export const DEFAULT_AGY_CLOUD_CODE_ENDPOINT = 'https://daily-cloudcode-pa.googleapis.com';
export const DEFAULT_COPILOT_USER_URL = 'https://api.github.com/copilot_internal/user';
export const DEFAULT_CLAUDE_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
export const DEFAULT_CODEX_USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage';
const VERIFIED_AGY_VERSION = '1.5.20';
const AGY_REFRESH_MARGIN_MS = 120_000;
const DEFAULT_TIMEOUT_MS = 8_000;

export interface ProbeProviderQuotasOptions {
  targets: readonly ProviderQuotaProbeTarget[];
  stateRoot: string;
  allowedWrapperBinaries?: readonly string[];
  resolveCompanionVaultKeys?: (binary: string) => readonly string[];
  baseEnv?: NodeJS.ProcessEnv;
  homeDir?: string;
  fetchImpl?: typeof fetch;
  execFileImpl?: ExecFileFn;
  timeoutMs?: number;
  now?: () => Date;
}

interface JsonRecord {
  [key: string]: unknown;
}

function asRecord(value: unknown): JsonRecord | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonRecord)
    : null;
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function clampPct(value: number): number {
  const clamped = Math.max(0, Math.min(100, value));
  return Math.round(clamped * 10) / 10;
}

function normalizeIsoTimestamp(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    // Support both epoch seconds and epoch milliseconds
    const ms = value < 1e12 ? value * 1000 : value;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  // Normalize Go nanosecond RFC3339 fractions to milliseconds for safe Date parsing
  const normalized = trimmed.replace(/\.(\d{3})\d+/, '.$1');
  const d = new Date(normalized);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

async function fetchJsonWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<{ status: number; ok: boolean; data: unknown }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort('Quota probe timeout'), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      ...init,
      signal: controller.signal,
    });
    const data = await response.json().catch(() => null);
    return { status: response.status, ok: response.ok, data };
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Antigravity (agy)
// ---------------------------------------------------------------------------

interface AgyOAuthToken {
  accessToken: string;
  expiryMs: number | null;
}

interface AgyRawQuotaGroup {
  family: 'gemini' | '3p' | 'other';
  displayName: string;
  windows: ProviderQuotaWindow[];
}

interface AgyRawProbeResult {
  supported: boolean;
  plan: string | null;
  groups: AgyRawQuotaGroup[];
  checkedAt: string;
  error?: string | null;
}

function parseAgyTokenContent(raw: string): AgyOAuthToken | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('{')) {
    try {
      const parsed = asRecord(JSON.parse(trimmed));
      const tokenObj = asRecord(parsed?.token) ?? parsed;
      const accessToken =
        asNonEmptyString(tokenObj?.access_token) ??
        asNonEmptyString(tokenObj?.accessToken);
      if (!accessToken) return null;
      const expiryIso = normalizeIsoTimestamp(tokenObj?.expiry ?? parsed?.expiry);
      const expiryMs = expiryIso ? new Date(expiryIso).getTime() : null;
      return { accessToken, expiryMs };
    } catch {
      return null;
    }
  }
  return { accessToken: trimmed, expiryMs: null };
}

async function readAgyOAuthToken(
  env: NodeJS.ProcessEnv,
  homeDir: string,
): Promise<{ token: AgyOAuthToken | null; fromFile: boolean }> {
  const envRaw = asNonEmptyString(env.ANTIGRAVITY_OAUTH_TOKEN);
  if (envRaw) {
    return { token: parseAgyTokenContent(envRaw), fromFile: false };
  }
  const tokenPath = path.join(homeDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
  try {
    const content = await fs.readFile(tokenPath, 'utf8');
    return { token: parseAgyTokenContent(content), fromFile: true };
  } catch {
    return { token: null, fromFile: false };
  }
}

async function resolveAgyUserAgent(
  env: NodeJS.ProcessEnv,
  execFileImpl: ExecFileFn,
): Promise<string> {
  try {
    const res = await execFileImpl('agy', ['--version'], {
      env,
      timeoutMs: 4_000,
    });
    const match = (res.stdout || res.stderr).match(/\d+(?:\.\d+)+/);
    if (match?.[0]) {
      return `antigravity/cli/${match[0]}`;
    }
  } catch {
    // Fall back to verified version
  }
  return `antigravity/cli/${VERIFIED_AGY_VERSION}`;
}

function detectAgyGroupFamily(
  displayName: string,
  bucketIds: string[],
): 'gemini' | '3p' | 'other' {
  for (const id of bucketIds) {
    const lower = id.toLowerCase();
    if (lower.startsWith('gemini')) return 'gemini';
    if (lower.startsWith('3p')) return '3p';
  }
  const nameLower = displayName.toLowerCase();
  if (nameLower.includes('gemini')) return 'gemini';
  if (
    nameLower.includes('claude') ||
    nameLower.includes('gpt') ||
    nameLower.includes('third') ||
    nameLower.includes('3p')
  ) {
    return '3p';
  }
  return 'other';
}

function formatAgyWindowLabel(windowKey: string | undefined, displayName: string | undefined): string {
  if (windowKey === '5h') return '5h';
  if (windowKey === 'weekly') return 'Weekly';
  return displayName || windowKey || 'Limit';
}

function parseAgyQuotaGroups(
  summaryData: unknown,
  perModelData: unknown,
): AgyRawQuotaGroup[] {
  const summary = asRecord(summaryData);
  const rawGroups = Array.isArray(summary?.groups) ? summary.groups : [];
  const groups: AgyRawQuotaGroup[] = [];

  for (const entry of rawGroups) {
    const grp = asRecord(entry);
    if (!grp) continue;
    const displayName = asNonEmptyString(grp.displayName) ?? 'Models';
    const buckets = Array.isArray(grp.buckets) ? grp.buckets : [];
    const bucketIds: string[] = [];
    const windows: ProviderQuotaWindow[] = [];

    for (let i = 0; i < buckets.length; i += 1) {
      const bucket = asRecord(buckets[i]);
      if (!bucket) continue;
      if (bucket.disabled === true) continue;

      const bucketId = asNonEmptyString(bucket.bucketId) ?? `${displayName.toLowerCase()}-${i}`;
      bucketIds.push(bucketId);

      const remainingObj = asRecord(bucket.remaining);
      const frac = asFiniteNumber(
        bucket.remainingFraction ?? remainingObj?.remainingFraction,
      );
      if (frac === null || frac < 0 || frac > 1) continue;

      const windowKey = asNonEmptyString(bucket.window);
      const windowLabel = formatAgyWindowLabel(windowKey, asNonEmptyString(bucket.displayName));
      windows.push({
        id: bucketId,
        label: `${displayName} · ${windowLabel}`,
        remainingPct: clampPct(frac * 100),
        unit: 'percent',
        unlimited: false,
        resetsAt: normalizeIsoTimestamp(bucket.resetTime),
      });
    }

    groups.push({
      family: detectAgyGroupFamily(displayName, bucketIds),
      displayName,
      windows,
    });
  }

  // Fallback for Starter accounts where retrieveUserQuotaSummary omits Gemini
  const hasGeminiGroup = groups.some((g) => g.family === 'gemini' && g.windows.length > 0);
  if (!hasGeminiGroup) {
    const perModel = asRecord(perModelData);
    const modelBuckets = Array.isArray(perModel?.buckets) ? perModel.buckets : [];
    let tightest: { frac: number; resetTime: string | null } | null = null;

    for (const entry of modelBuckets) {
      const bucket = asRecord(entry);
      if (!bucket) continue;
      const modelId = asNonEmptyString(bucket.modelId);
      if (!modelId || !modelId.toLowerCase().startsWith('gemini-')) continue;
      const frac = asFiniteNumber(bucket.remainingFraction);
      if (frac === null || frac < 0 || frac > 1) continue;
      if (!tightest || frac < tightest.frac) {
        tightest = { frac, resetTime: normalizeIsoTimestamp(bucket.resetTime) };
      }
    }

    if (tightest) {
      groups.push({
        family: 'gemini',
        displayName: 'Gemini',
        windows: [
          {
            id: 'gemini-model-limit',
            label: 'Gemini models',
            remainingPct: clampPct(tightest.frac * 100),
            unit: 'percent',
            unlimited: false,
            resetsAt: tightest.resetTime,
          },
        ],
      });
    }
  }

  return groups;
}

function projectAgySnapshot(
  providerId: string,
  modelId: string | null | undefined,
  raw: AgyRawProbeResult,
): ProviderQuotaSnapshot {
  if (!raw.supported || raw.error) {
    return {
      providerId,
      source: 'agy',
      supported: raw.supported,
      plan: raw.plan,
      windows: [],
      checkedAt: raw.checkedAt,
      ...(raw.error ? { error: raw.error } : {}),
    };
  }

  let selectedGroups = raw.groups;
  const trimmedModel = modelId?.trim().toLowerCase();
  if (trimmedModel) {
    const targetFamily: 'gemini' | '3p' = trimmedModel.startsWith('gemini') ? 'gemini' : '3p';
    const matching = raw.groups.filter((g) => g.family === targetFamily);
    if (matching.length > 0) {
      selectedGroups = matching;
    }
  }

  const windows = selectedGroups.flatMap((g) => g.windows);

  return {
    providerId,
    source: 'agy',
    supported: true,
    plan: raw.plan,
    windows,
    checkedAt: raw.checkedAt,
  };
}

function parseAgyCliUsageJson(rawStdout: string): AgyRawQuotaGroup[] | null {
  const trimmed = rawStdout.trim();
  if (!trimmed) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }

  const root = asRecord(parsed);
  if (!root) return null;
  const status = asNonEmptyString(root.status)?.toUpperCase();
  if (status && status !== 'SUCCESS') {
    return null;
  }

  const commandRec = asRecord(root.command);
  const dataRec = asRecord(commandRec?.data) ?? asRecord(root.data);
  const rawGroups = Array.isArray(dataRec?.groups) ? dataRec.groups : null;
  if (!rawGroups || rawGroups.length === 0) {
    return null;
  }

  const groups: AgyRawQuotaGroup[] = [];
  for (const entry of rawGroups) {
    const grp = asRecord(entry);
    if (!grp) continue;
    const displayName = asNonEmptyString(grp.name) ?? asNonEmptyString(grp.displayName) ?? 'Models';
    const buckets = Array.isArray(grp.buckets) ? grp.buckets : [];
    const bucketIds: string[] = [];
    const windows: ProviderQuotaWindow[] = [];

    for (let i = 0; i < buckets.length; i += 1) {
      const bucket = asRecord(buckets[i]);
      if (!bucket) continue;
      if (bucket.disabled === true) continue;

      const bucketId =
        asNonEmptyString(bucket.id) ??
        asNonEmptyString(bucket.bucketId) ??
        `${displayName.toLowerCase()}-${i}`;
      bucketIds.push(bucketId);

      const frac = asFiniteNumber(bucket.remaining_fraction ?? bucket.remainingFraction);
      if (frac === null || frac < 0 || frac > 1) continue;

      const windowKey = asNonEmptyString(bucket.window);
      const windowLabel = formatAgyWindowLabel(
        windowKey,
        asNonEmptyString(bucket.name) ?? asNonEmptyString(bucket.displayName),
      );
      windows.push({
        id: bucketId,
        label: `${displayName} · ${windowLabel}`,
        remainingPct: clampPct(frac * 100),
        unit: 'percent',
        unlimited: false,
        resetsAt: normalizeIsoTimestamp(bucket.reset_time ?? bucket.resetTime),
      });
    }

    groups.push({
      family: detectAgyGroupFamily(displayName, bucketIds),
      displayName,
      windows,
    });
  }

  return groups.some((g) => g.windows.length > 0) ? groups : null;
}

async function probeAgyRaw(
  env: NodeJS.ProcessEnv,
  homeDir: string,
  fetchImpl: typeof fetch,
  execFileImpl: ExecFileFn,
  timeoutMs: number,
  now: Date,
): Promise<AgyRawProbeResult> {
  const checkedAt = now.toISOString();

  // Prefer native `agy usage --output-format json` (available in agy v1.5.31+)
  try {
    const cliRes = await execFileImpl('agy', ['usage', '--output-format', 'json'], {
      env,
      timeoutMs,
    });
    if (cliRes.exitCode === 0) {
      const cliGroups = parseAgyCliUsageJson(cliRes.stdout);
      if (cliGroups) {
        return {
          supported: true,
          plan: null,
          groups: cliGroups,
          checkedAt,
        };
      }
    }
  } catch {
    // Fall back to direct Cloud Code RPC probing for older agy binaries
  }

  let { token, fromFile } = await readAgyOAuthToken(env, homeDir);
  if (!token) {
    return { supported: false, plan: null, groups: [], checkedAt };
  }

  let refreshed = false;
  const refreshTokenViaCli = async (): Promise<AgyOAuthToken | null> => {
    if (!fromFile || refreshed) return null;
    refreshed = true;
    await execFileImpl('agy', ['models'], { env, timeoutMs: 15_000 }).catch(() => undefined);
    const reread = await readAgyOAuthToken(env, homeDir);
    return reread.token;
  };

  if (token.expiryMs !== null && token.expiryMs - now.getTime() < AGY_REFRESH_MARGIN_MS) {
    const nextToken = await refreshTokenViaCli();
    if (nextToken) {
      token = nextToken;
    } else if (token.expiryMs <= now.getTime()) {
      return {
        supported: true,
        plan: null,
        groups: [],
        checkedAt,
        error: 'agy OAuth token expired',
      };
    }
  }

  const endpoint = (
    asNonEmptyString(env.AGY_CLOUD_CODE_ENDPOINT) ?? DEFAULT_AGY_CLOUD_CODE_ENDPOINT
  ).replace(/\/+$/, '');
  const userAgent = await resolveAgyUserAgent(env, execFileImpl);

  const postRpc = async (method: string, accessToken: string, body: Record<string, unknown>) =>
    fetchJsonWithTimeout(
      fetchImpl,
      `${endpoint}/v1internal:${method}`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'User-Agent': userAgent,
        },
        body: JSON.stringify(body),
      },
      timeoutMs,
    );

  try {
    let loadRes = await postRpc('loadCodeAssist', token.accessToken, {
      metadata: { ideType: 'ANTIGRAVITY' },
    });

    if (loadRes.status === 401 && fromFile && !refreshed) {
      const nextToken = await refreshTokenViaCli();
      if (nextToken) {
        token = nextToken;
        loadRes = await postRpc('loadCodeAssist', token.accessToken, {
          metadata: { ideType: 'ANTIGRAVITY' },
        });
      }
    }

    if (!loadRes.ok) {
      return {
        supported: true,
        plan: null,
        groups: [],
        checkedAt,
        error: `Cloud Code loadCodeAssist returned HTTP ${loadRes.status}`,
      };
    }

    const loadRec = asRecord(loadRes.data);
    const paidTier = asRecord(loadRec?.paidTier);
    const currentTier = asRecord(loadRec?.currentTier);
    const plan =
      asNonEmptyString(paidTier?.name) ??
      asNonEmptyString(currentTier?.name) ??
      null;
    const project = asNonEmptyString(loadRec?.cloudaicompanionProject);
    const projectBody = project ? { project } : {};

    const summaryRes = await postRpc('retrieveUserQuotaSummary', token.accessToken, projectBody);
    if (!summaryRes.ok) {
      return {
        supported: true,
        plan,
        groups: [],
        checkedAt,
        error: `Cloud Code retrieveUserQuotaSummary returned HTTP ${summaryRes.status}`,
      };
    }

    let groups = parseAgyQuotaGroups(summaryRes.data, null);
    if (!groups.some((g) => g.family === 'gemini' && g.windows.length > 0)) {
      const perModelRes = await postRpc('retrieveUserQuota', token.accessToken, projectBody).catch(
        () => null,
      );
      if (perModelRes?.ok) {
        groups = parseAgyQuotaGroups(summaryRes.data, perModelRes.data);
      }
    }

    return {
      supported: true,
      plan,
      groups,
      checkedAt,
    };
  } catch (err) {
    return {
      supported: true,
      plan: null,
      groups: [],
      checkedAt,
      error: err instanceof Error ? err.message : 'Failed to query agy quota',
    };
  }
}

// ---------------------------------------------------------------------------
// GitHub Copilot
// ---------------------------------------------------------------------------

const COPILOT_SNAPSHOT_LABELS: Record<string, string> = {
  premium_interactions: 'Premium requests',
  chat: 'Chat',
  completions: 'Completions',
};

async function probeCopilotRaw(
  env: NodeJS.ProcessEnv,
  homeDir: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  now: Date,
): Promise<Omit<ProviderQuotaSnapshot, 'providerId'>> {
  const checkedAt = now.toISOString();
  let token: string | null = isSupportedCopilotToken(env.COPILOT_GITHUB_TOKEN)
    ? env.COPILOT_GITHUB_TOKEN!.trim()
    : null;

  if (!token) {
    const copilotHome = env.COPILOT_HOME || path.join(homeDir, '.copilot');
    token = await findStoredCopilotToken(copilotHome);
  }

  if (!token) {
    return {
      source: 'copilot',
      supported: false,
      windows: [],
      checkedAt,
    };
  }

  try {
    const res = await fetchJsonWithTimeout(
      fetchImpl,
      DEFAULT_COPILOT_USER_URL,
      {
        method: 'GET',
        headers: {
          Authorization: `token ${token}`,
          Accept: 'application/json',
          'User-Agent': 'AgentMesh/3.0',
          'X-GitHub-Api-Version': '2022-11-28',
        },
      },
      timeoutMs,
    );

    if (!res.ok) {
      return {
        source: 'copilot',
        supported: true,
        windows: [],
        checkedAt,
        error: `GitHub Copilot API returned HTTP ${res.status}`,
      };
    }

    const data = asRecord(res.data);
    const plan =
      asNonEmptyString(data?.copilot_plan) ??
      asNonEmptyString(data?.access_type_sku) ??
      null;
    const defaultReset = normalizeIsoTimestamp(
      data?.quota_reset_date_utc ?? data?.quota_reset_date,
    );

    const snapshotsObj = asRecord(data?.quota_snapshots);
    const windows: ProviderQuotaWindow[] = [];

    if (snapshotsObj) {
      const orderedKeys = [
        'premium_interactions',
        ...Object.keys(snapshotsObj).filter((k) => k !== 'premium_interactions'),
      ];

      for (const key of orderedKeys) {
        const snap = asRecord(snapshotsObj[key]);
        if (!snap) continue;
        const unlimited = Boolean(snap.unlimited);
        // Show premium_interactions always; skip other buckets when unlimited to keep cards concise
        if (unlimited && key !== 'premium_interactions') {
          continue;
        }

        const entitlement = asFiniteNumber(snap.entitlement);
        const remaining = asFiniteNumber(snap.remaining);
        const pctRaw = asFiniteNumber(snap.percent_remaining);
        const used =
          entitlement !== null && remaining !== null
            ? Math.max(0, entitlement - remaining)
            : null;
        const remainingPct = unlimited
          ? 100
          : pctRaw !== null
            ? clampPct(pctRaw)
            : entitlement !== null && entitlement > 0 && remaining !== null
              ? clampPct((remaining / entitlement) * 100)
              : null;

        windows.push({
          id: key,
          label: COPILOT_SNAPSHOT_LABELS[key] ?? key.replace(/_/g, ' '),
          remainingPct,
          used: unlimited ? null : used,
          remaining: unlimited ? null : remaining,
          limit: unlimited ? null : entitlement,
          unit: entitlement !== null ? 'requests' : 'percent',
          unlimited,
          resetsAt: normalizeIsoTimestamp(snap.timestamp_utc) ?? defaultReset,
        });
      }
    }

    return {
      source: 'copilot',
      supported: true,
      plan,
      windows,
      checkedAt,
    };
  } catch (err) {
    return {
      source: 'copilot',
      supported: true,
      windows: [],
      checkedAt,
      error: err instanceof Error ? err.message : 'Failed to query Copilot quota',
    };
  }
}

// ---------------------------------------------------------------------------
// Claude Code (OAuth)
// ---------------------------------------------------------------------------

async function readClaudeOAuthCreds(
  env: NodeJS.ProcessEnv,
  homeDir: string,
): Promise<{ accessToken: string; subscriptionType: string | null } | null> {
  const claudeDir = env.CLAUDE_CONFIG_DIR || path.join(homeDir, '.claude');
  const credsPath = path.join(claudeDir, '.credentials.json');
  try {
    const raw = await fs.readFile(credsPath, 'utf8');
    const parsed = asRecord(JSON.parse(raw));
    const oauth = asRecord(parsed?.claudeAiOauth);
    const accessToken = asNonEmptyString(oauth?.accessToken);
    if (!accessToken) return null;
    const subscriptionType = asNonEmptyString(oauth?.subscriptionType) ?? null;
    return { accessToken, subscriptionType };
  } catch {
    return null;
  }
}

async function probeClaudeRaw(
  env: NodeJS.ProcessEnv,
  homeDir: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  now: Date,
): Promise<Omit<ProviderQuotaSnapshot, 'providerId'>> {
  const checkedAt = now.toISOString();
  const creds = await readClaudeOAuthCreds(env, homeDir);
  if (!creds) {
    return {
      source: 'claude',
      supported: false,
      windows: [],
      checkedAt,
    };
  }

  try {
    const res = await fetchJsonWithTimeout(
      fetchImpl,
      DEFAULT_CLAUDE_USAGE_URL,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${creds.accessToken}`,
          Accept: 'application/json',
          'anthropic-beta': 'oauth-2025-04-20',
          'User-Agent': 'claude-code',
        },
      },
      timeoutMs,
    );

    if (!res.ok) {
      return {
        source: 'claude',
        supported: true,
        plan: creds.subscriptionType,
        windows: [],
        checkedAt,
        error: `Claude OAuth usage API returned HTTP ${res.status}`,
      };
    }

    const data = asRecord(res.data);
    const windows: ProviderQuotaWindow[] = [];

    const utilizationKeys: Array<[string, string]> = [
      ['five_hour', '5h session'],
      ['seven_day', '7d weekly'],
      ['seven_day_opus', '7d Opus'],
      ['seven_day_sonnet', '7d Sonnet'],
    ];

    for (const [key, label] of utilizationKeys) {
      const rec = asRecord(data?.[key]);
      if (!rec) continue;
      const util = asFiniteNumber(rec.utilization);
      if (util === null) continue;
      windows.push({
        id: key,
        label,
        remainingPct: clampPct(100 - util),
        unit: 'percent',
        unlimited: false,
        resetsAt: normalizeIsoTimestamp(rec.resets_at),
      });
    }

    const extra = asRecord(data?.extra_usage);
    if (extra && extra.is_enabled === true) {
      const monthlyLimitCents = asFiniteNumber(extra.monthly_limit);
      const usedCreditsCents = asFiniteNumber(extra.used_credits);
      const util = asFiniteNumber(extra.utilization);
      const limitUsd = monthlyLimitCents !== null ? Math.round(monthlyLimitCents) / 100 : null;
      const usedUsd = usedCreditsCents !== null ? Math.round(usedCreditsCents) / 100 : null;
      const remainingUsd =
        limitUsd !== null && usedUsd !== null ? Math.max(0, limitUsd - usedUsd) : null;
      const remainingPct =
        util !== null
          ? clampPct(100 - util)
          : limitUsd !== null && limitUsd > 0 && remainingUsd !== null
            ? clampPct((remainingUsd / limitUsd) * 100)
            : null;

      if (limitUsd !== null || remainingPct !== null) {
        windows.push({
          id: 'extra_usage',
          label: 'Extra usage',
          remainingPct,
          used: usedUsd,
          remaining: remainingUsd,
          limit: limitUsd,
          unit: limitUsd !== null ? 'usd' : 'percent',
          unlimited: false,
          resetsAt: normalizeIsoTimestamp(extra.resets_at),
        });
      }
    }

    return {
      source: 'claude',
      supported: true,
      plan: creds.subscriptionType,
      windows,
      checkedAt,
    };
  } catch (err) {
    return {
      source: 'claude',
      supported: true,
      plan: creds.subscriptionType,
      windows: [],
      checkedAt,
      error: err instanceof Error ? err.message : 'Failed to query Claude quota',
    };
  }
}

// ---------------------------------------------------------------------------
// OpenAI Codex (ChatGPT OAuth)
// ---------------------------------------------------------------------------

async function readCodexOAuthCreds(
  env: NodeJS.ProcessEnv,
  homeDir: string,
): Promise<{ accessToken: string; accountId: string | null } | null> {
  const codexDir = env.CODEX_HOME || path.join(homeDir, '.codex');
  const authPath = path.join(codexDir, 'auth.json');
  try {
    const raw = await fs.readFile(authPath, 'utf8');
    const parsed = asRecord(JSON.parse(raw));
    const tokens = asRecord(parsed?.tokens);
    const accessToken = asNonEmptyString(tokens?.access_token);
    if (!accessToken) return null;
    const accountId = asNonEmptyString(tokens?.account_id) ?? null;
    return { accessToken, accountId };
  } catch {
    return null;
  }
}

function formatCodexWindowLabel(seconds: number | null, fallback: string): string {
  if (seconds === null || seconds <= 0) return fallback;
  if (seconds % 86_400 === 0) {
    const days = seconds / 86_400;
    return `${days}d window`;
  }
  if (seconds % 3_600 === 0) {
    const hours = seconds / 3_600;
    return `${hours}h window`;
  }
  return fallback;
}

async function probeCodexRaw(
  env: NodeJS.ProcessEnv,
  homeDir: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  now: Date,
): Promise<Omit<ProviderQuotaSnapshot, 'providerId'>> {
  const checkedAt = now.toISOString();
  const creds = await readCodexOAuthCreds(env, homeDir);
  if (!creds) {
    return {
      source: 'codex',
      supported: false,
      windows: [],
      checkedAt,
    };
  }

  try {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${creds.accessToken}`,
      Accept: 'application/json',
      'User-Agent': 'codex-cli',
    };
    if (creds.accountId) {
      headers['ChatGPT-Account-Id'] = creds.accountId;
    }

    const res = await fetchJsonWithTimeout(
      fetchImpl,
      DEFAULT_CODEX_USAGE_URL,
      { method: 'GET', headers },
      timeoutMs,
    );

    if (!res.ok) {
      return {
        source: 'codex',
        supported: true,
        windows: [],
        checkedAt,
        error: `Codex usage API returned HTTP ${res.status}`,
      };
    }

    const data = asRecord(res.data);
    const plan = asNonEmptyString(data?.plan_type) ?? null;
    const rateLimit = asRecord(data?.rate_limit);
    const windows: ProviderQuotaWindow[] = [];

    const parseRateWindow = (id: string, fallbackLabel: string, rawWin: unknown) => {
      const win = asRecord(rawWin);
      if (!win) return;
      const usedPct = asFiniteNumber(win.used_percent);
      if (usedPct === null) return;
      const limitSeconds = asFiniteNumber(win.limit_window_seconds);
      const resetAfterSeconds = asFiniteNumber(win.reset_after_seconds);
      const resetsAt =
        normalizeIsoTimestamp(win.reset_at) ??
        (resetAfterSeconds !== null && resetAfterSeconds > 0
          ? new Date(now.getTime() + resetAfterSeconds * 1000).toISOString()
          : null);

      windows.push({
        id,
        label: formatCodexWindowLabel(limitSeconds, fallbackLabel),
        remainingPct: clampPct(100 - usedPct),
        unit: 'percent',
        unlimited: false,
        resetsAt,
      });
    };

    parseRateWindow('primary_window', 'Primary window', rateLimit?.primary_window);
    parseRateWindow('secondary_window', 'Secondary window', rateLimit?.secondary_window);

    const credits = asRecord(data?.credits);
    if (credits) {
      if (credits.unlimited === true) {
        windows.push({
          id: 'credits',
          label: 'Credits',
          remainingPct: 100,
          unit: 'credits',
          unlimited: true,
        });
      } else {
        const balance = asFiniteNumber(credits.balance);
        if (balance !== null && (credits.has_credits === true || balance > 0)) {
          windows.push({
            id: 'credits',
            label: 'Credits',
            remaining: balance,
            unit: 'credits',
            unlimited: false,
          });
        }
      }
    }

    return {
      source: 'codex',
      supported: true,
      plan,
      windows,
      checkedAt,
    };
  } catch (err) {
    return {
      source: 'codex',
      supported: true,
      windows: [],
      checkedAt,
      error: err instanceof Error ? err.message : 'Failed to query Codex quota',
    };
  }
}

// ---------------------------------------------------------------------------
// Generic Companion / Wrapper Quota Probe
// ---------------------------------------------------------------------------

const ANSI_STRIP_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;

function parseScaledNumber(raw: string | undefined): number | null {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/[$,_\s]/g, '');
  const match = /^(\d+(?:\.\d+)?)([kmb])?$/i.exec(cleaned);
  if (!match?.[1]) return null;
  const base = Number(match[1]);
  if (!Number.isFinite(base)) return null;
  const suffix = match[2]?.toLowerCase();
  if (suffix === 'k') return base * 1_000;
  if (suffix === 'm') return base * 1_000_000;
  if (suffix === 'b') return base * 1_000_000_000;
  return base;
}

function inferQuotaUnit(text: string, fallback: ProviderQuotaUnit = 'requests'): ProviderQuotaUnit {
  const lower = text.toLowerCase();
  if (/\btoken/.test(lower)) return 'tokens';
  if (/\busd\b|\$/.test(lower)) return 'usd';
  if (/\bcredit/.test(lower)) return 'credits';
  if (/\brequest|\bcall|\bturn/.test(lower)) return 'requests';
  return fallback;
}

function buildGenericWindow(params: {
  label: string;
  unit: ProviderQuotaUnit;
  used: number | null;
  limit: number | null;
  remaining: number | null;
  remainingPct?: number | null;
}): ProviderQuotaWindow | null {
  let { used, limit, remaining } = params;
  let remainingPct = params.remainingPct ?? null;

  if (limit !== null && limit > 0) {
    if (used !== null && remaining === null) {
      remaining = Math.max(0, limit - used);
    } else if (remaining !== null && used === null) {
      used = Math.max(0, limit - remaining);
    }
    if (remainingPct === null && remaining !== null) {
      remainingPct = clampPct((remaining / limit) * 100);
    }
  }

  if (remainingPct === null && used === null && remaining === null && limit === null) {
    return null;
  }

  return {
    id: 'companion_usage',
    label: params.label,
    ...(remainingPct !== null ? { remainingPct: clampPct(remainingPct) } : {}),
    ...(used !== null ? { used } : {}),
    ...(remaining !== null ? { remaining } : {}),
    ...(limit !== null ? { limit } : {}),
    unit: params.unit,
    unlimited: false,
    resetsAt: null,
  };
}

/**
 * Parses generic usage/quota output from any companion CLI command.
 * Priority:
 *  1. Explicit `quotaRegex` (named groups `used`/`limit`/`remaining`/`remainingPct`/`usedPct`, or positional 1=used, 2=limit)
 *  2. JSON object with `used`/`limit`/`remaining`/`remainingPct`/`usedPct`
 *  3. Common text formats like `tokens used today: 0 of 100000000` or `12 / 100 requests`
 */
export function parseGenericQuotaOutput(
  rawOutput: string,
  options: {
    quotaRegex?: string;
    quotaLabel?: string;
    quotaUnit?: ProviderQuotaUnit;
  } = {},
): ProviderQuotaWindow[] {
  const clean = rawOutput.replace(ANSI_STRIP_RE, '').trim();
  if (!clean) return [];

  // 1. Explicit regex override
  if (options.quotaRegex?.trim()) {
    try {
      const re = new RegExp(options.quotaRegex.trim(), 'im');
      const match = re.exec(clean);
      if (match) {
        const groups = match.groups ?? {};
        const hasNamed = Object.keys(groups).length > 0;
        const used = parseScaledNumber(hasNamed ? groups.used : match[1]);
        const limit = parseScaledNumber(hasNamed ? groups.limit : match[2]);
        const remaining = parseScaledNumber(groups.remaining);
        const remPctRaw = parseScaledNumber(groups.remainingPct ?? groups.remaining_pct);
        const usedPctRaw = parseScaledNumber(groups.usedPct ?? groups.used_pct);
        const remainingPct =
          remPctRaw !== null ? remPctRaw : usedPctRaw !== null ? 100 - usedPctRaw : null;
        const unit = options.quotaUnit ?? inferQuotaUnit(clean, 'tokens');
        const label = options.quotaLabel?.trim() || 'Usage';
        const win = buildGenericWindow({ label, unit, used, limit, remaining, remainingPct });
        return win ? [win] : [];
      }
      return [];
    } catch {
      return [];
    }
  }

  // 2. JSON output
  if (clean.startsWith('{')) {
    try {
      const parsed = asRecord(JSON.parse(clean));
      if (parsed) {
        const used = asFiniteNumber(parsed.used ?? parsed.tokens_used ?? parsed.tokensUsed);
        const limit = asFiniteNumber(
          parsed.limit ?? parsed.total ?? parsed.max ?? parsed.daily_limit ?? parsed.dailyLimit,
        );
        const remaining = asFiniteNumber(parsed.remaining);
        const remPct = asFiniteNumber(parsed.remainingPct ?? parsed.remaining_pct);
        const usedPct = asFiniteNumber(parsed.usedPct ?? parsed.used_pct ?? parsed.used_percent);
        const remainingPct = remPct !== null ? remPct : usedPct !== null ? 100 - usedPct : null;
        const unit =
          options.quotaUnit ??
          inferQuotaUnit(asNonEmptyString(parsed.unit) ?? clean, 'tokens');
        const label =
          options.quotaLabel?.trim() ||
          asNonEmptyString(parsed.label) ||
          'Usage';
        const win = buildGenericWindow({ label, unit, used, limit, remaining, remainingPct });
        if (win) return [win];
      }
    } catch {
      // Not valid JSON; fall through to text parsing
    }
  }

  // 3. Common text formats (line-by-line)
  const lines = clean.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const ratioRe =
    /^(?:([a-zA-Z0-9 _-]+?)\s*:\s*)?\$?(\d[\d,]*(?:\.\d+)?[kmb]?)\s*(?:of|\/)\s*\$?(\d[\d,]*(?:\.\d+)?[kmb]?)(?:\s+([a-zA-Z]+))?/i;

  for (const line of lines) {
    const match = ratioRe.exec(line);
    if (!match) continue;
    const rawPrefix = match[1]?.trim() ?? '';
    const used = parseScaledNumber(match[2]);
    const limit = parseScaledNumber(match[3]);
    const trailingWord = match[4]?.trim() ?? '';
    if (used === null || limit === null || limit <= 0) continue;

    const unit = options.quotaUnit ?? inferQuotaUnit(`${rawPrefix} ${trailingWord} ${line}`, 'requests');
    let label = options.quotaLabel?.trim();
    if (!label) {
      if (/today|daily/i.test(rawPrefix)) {
        label = unit === 'tokens' ? 'Daily tokens' : 'Daily usage';
      } else if (rawPrefix) {
        label = rawPrefix.charAt(0).toUpperCase() + rawPrefix.slice(1);
      } else if (unit === 'tokens') {
        label = 'Tokens';
      } else {
        label = 'Usage';
      }
    }

    const win = buildGenericWindow({
      label,
      unit,
      used,
      limit,
      remaining: null,
    });
    if (win) return [win];
  }

  return [];
}

function isQuotaBinaryAllowed(
  binary: string,
  allowedWrapperBinaries?: readonly string[],
): boolean {
  if (!allowedWrapperBinaries) return true;
  const allowSet = new Set<string>();
  for (const entry of allowedWrapperBinaries) {
    const trimmed = entry.trim();
    if (trimmed && trimmed !== '*') {
      allowSet.add(trimmed);
    }
  }
  return isBinaryInAllowSet(binary, allowSet);
}

async function probeCompanionQuotaRaw(
  target: ProviderQuotaProbeTarget,
  env: NodeJS.ProcessEnv,
  execFileImpl: ExecFileFn,
  timeoutMs: number,
  now: Date,
  allowedWrapperBinaries?: readonly string[],
): Promise<Omit<ProviderQuotaSnapshot, 'providerId'>> {
  const checkedAt = now.toISOString();
  const cmdTokens = target.quotaCommand;
  if (!cmdTokens || cmdTokens.length === 0) {
    return {
      source: 'companion',
      supported: false,
      windows: [],
      checkedAt,
    };
  }

  for (const token of cmdTokens) {
    if (!isValidCommandToken(token)) {
      return {
        source: 'companion',
        supported: true,
        windows: [],
        checkedAt,
        error: `Invalid quotaCommand token "${token}"`,
      };
    }
  }

  const [binary, ...args] = cmdTokens;
  if (!binary || !isQuotaBinaryAllowed(binary, allowedWrapperBinaries)) {
    return {
      source: 'companion',
      supported: true,
      windows: [],
      checkedAt,
      error: `Quota binary "${binary}" is not allowed by runner ALLOWED_WRAPPER_BINARIES`,
    };
  }

  const resolvedBinary =
    (await findExecutableInPath(binary, { baseEnv: env })) ?? binary;

  const res = await execFileImpl(resolvedBinary, args, { env, timeoutMs });
  if (res.errorCode === 'ENOENT' || res.exitCode === 127) {
    return {
      source: 'companion',
      supported: true,
      windows: [],
      checkedAt,
      error: `${binary} binary not found in PATH`,
    };
  }

  const combined = `${res.stdout}\n${res.stderr}`;
  if (res.exitCode !== 0) {
    const firstLine = combined.replace(ANSI_STRIP_RE, '').trim().split(/\r?\n/)[0]?.trim();
    return {
      source: 'companion',
      supported: true,
      windows: [],
      checkedAt,
      error: firstLine || `${binary} exited with code ${res.exitCode}`,
    };
  }

  const windows = parseGenericQuotaOutput(combined, {
    quotaRegex: target.quotaRegex,
    quotaLabel: target.quotaLabel,
    quotaUnit: target.quotaUnit,
  });

  return {
    source: 'companion',
    supported: true,
    plan: path.basename(binary),
    windows,
    checkedAt,
    ...(windows.length === 0 ? { error: null } : {}),
  };
}

// ---------------------------------------------------------------------------
// Public Batch Entrypoint
// ---------------------------------------------------------------------------

/**
 * Probes live upstream remaining quota for the requested CLI-backed provider targets.
 * Deduplicates upstream HTTP calls per `(harness, cliProfile)` within a single batch,
 * routes companion `quotaCommand` targets through the generic parser, and never leaks OAuth tokens.
 */
export async function probeProviderQuotas(
  options: ProbeProviderQuotasOptions,
): Promise<ProviderQuotaSnapshot[]> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const execFileImpl = options.execFileImpl ?? defaultExecFile;
  const baseEnv = options.baseEnv ?? process.env;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const now = options.now ? options.now() : new Date();
  const checkedAt = now.toISOString();

  const agyCache = new Map<string, Promise<AgyRawProbeResult>>();
  const genericCache = new Map<string, Promise<Omit<ProviderQuotaSnapshot, 'providerId'>>>();

  const results = await Promise.all(
    options.targets.map(async (target): Promise<ProviderQuotaSnapshot> => {
      // 0. Companion / custom quotaCommand takes precedence (even if baseUrl is set)
      if (target.quotaCommand && target.quotaCommand.length > 0) {
        const companionKey = `companion:${target.quotaCommand.join(' ')}:${target.quotaRegex ?? ''}:${target.quotaLabel ?? ''}:${target.quotaUnit ?? ''}`;
        let pending = genericCache.get(companionKey);
        if (!pending) {
          const cmdBin = target.quotaCommand[0]?.trim();
          const binaryKey = cmdBin ? stripWindowsExecutableExtension(path.basename(cmdBin)) : '';
          const vaultKeys = binaryKey
            ? (options.resolveCompanionVaultKeys?.(binaryKey) ?? [binaryKey])
            : [];
          // Always resolve companion vault env regardless of process.env.XDG_CONFIG_HOME
          // (K8s runner containers always set XDG_CONFIG_HOME=/home/node/.config).
          const companionEnv =
            vaultKeys.length > 0
              ? await buildCompanionVaultEnv(options.stateRoot, vaultKeys, baseEnv)
              : baseEnv;
          pending = probeCompanionQuotaRaw(
            target,
            companionEnv,
            execFileImpl,
            timeoutMs,
            now,
            options.allowedWrapperBinaries,
          );
          genericCache.set(companionKey, pending);
        }
        const raw = await pending;
        return {
          ...raw,
          providerId: target.providerId,
        };
      }

      // Custom baseUrl targets (local/on-prem proxies, OpenRouter, etc.) don't use CLI OAuth quota
      if (target.baseUrl?.trim()) {
        return {
          providerId: target.providerId,
          source: target.harness,
          supported: false,
          windows: [],
          checkedAt,
        };
      }

      const cliProfile = target.cliProfile?.trim() || null;
      const cacheKey = `${target.harness}:${cliProfile ?? ''}`;

      const env = await buildHarnessAuthEnv({
        harness: target.harness,
        cliProfile,
        stateRoot: options.stateRoot,
        baseEnv,
      });
      const homeDir = env.HOME || options.homeDir || os.homedir();

      if (target.harness === 'agy') {
        let pending = agyCache.get(cacheKey);
        if (!pending) {
          pending = probeAgyRaw(env, homeDir, fetchImpl, execFileImpl, timeoutMs, now);
          agyCache.set(cacheKey, pending);
        }
        const raw = await pending;
        return projectAgySnapshot(target.providerId, target.modelId, raw);
      }

      let pending = genericCache.get(cacheKey);
      if (!pending) {
        if (target.harness === 'copilot') {
          pending = probeCopilotRaw(env, homeDir, fetchImpl, timeoutMs, now);
        } else if (target.harness === 'claude') {
          pending = probeClaudeRaw(env, homeDir, fetchImpl, timeoutMs, now);
        } else {
          pending = probeCodexRaw(env, homeDir, fetchImpl, timeoutMs, now);
        }
        genericCache.set(cacheKey, pending);
      }

      const raw = await pending;
      return {
        ...raw,
        providerId: target.providerId,
      };
    }),
  );

  return results;
}
