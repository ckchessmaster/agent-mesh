import { useCallback, useEffect, useMemo, useState, type ReactElement } from 'react';
import { AlertCircle, Lock, RotateCcw, Save } from 'lucide-react';
import { apiClient } from '../api/client';
import {
  SYSTEM_SETTINGS_SECTIONS,
  type PatchSystemSettingsInput,
  type SystemSettingKey,
  type SystemSettingSection,
  type SystemSettingsResponse,
} from '../api/types';

type FieldKind = 'int' | 'number' | 'bool' | 'string' | 'stringList';

interface FieldMeta {
  label: string;
  kind: FieldKind;
  /** Friendly unit hint appended to helper text (e.g. "ms", "MiB"). */
  unit?: 'ms' | 'bytes' | 'minutes' | 'hours' | 'mb';
  description?: string;
}

export const FIELD_META: Record<SystemSettingKey, FieldMeta> = {
  mcpMaxBatchSize: { label: 'Max batch size', kind: 'int', description: 'JSON-RPC batch entries per /mcp request' },
  mcpRateLimitMax: { label: 'Per-key rate limit', kind: 'int', description: 'Requests per minute per MCP key' },
  mcpIpRateLimitMax: { label: 'Per-IP rate limit', kind: 'int', description: 'Pre-auth requests per minute per client IP' },
  mcpAuthFailRateLimitMax: { label: 'Auth-fail lockout limit', kind: 'int', description: 'Failed /mcp auth attempts per minute per IP' },
  mcpTestTimeoutMs: { label: 'MCP test probe timeout', kind: 'int', unit: 'ms', description: 'Runner-side "Test connection" budget' },
  mcpDelegatedDiscoveryTimeoutMs: { label: 'Discovery timeout', kind: 'int', unit: 'ms' },
  mcpDelegatedCallTimeoutMs: { label: 'Tool call timeout', kind: 'int', unit: 'ms' },
  mcpDelegatedMaxResponseBytes: { label: 'Max response bytes', kind: 'int', unit: 'bytes' },
  mcpDelegatedCacheTtlMs: { label: 'Tool cache TTL', kind: 'int', unit: 'ms', description: '0 disables caching' },
  maxAttachmentBytes: {
    label: 'Max attachment size',
    kind: 'int',
    unit: 'bytes',
    description:
      'Uploads above the nginx client_max_body_size (30m on /api/) are still rejected at the edge.',
  },
  turnInactivityTimeoutMs: { label: 'Turn inactivity timeout', kind: 'int', unit: 'ms' },
  turnMaxWallClockMs: { label: 'Turn wall-clock cap', kind: 'int', unit: 'ms' },
  handoffMaxBytes: { label: 'Handoff brief budget', kind: 'int', unit: 'bytes' },
  mcpApprovalTimeoutMs: {
    label: 'MCP approval wait timeout',
    kind: 'int',
    unit: 'ms',
    description:
      'How long a gated MCP tool call waits for your approval before it fails closed.',
  },
  memoryPromptBudgetChars: { label: 'Memory prompt budget', kind: 'int', description: 'Characters injected per turn' },
  memoryPromptMaxItems: { label: 'Memory prompt max items', kind: 'int' },
  securityAuditIntervalMs: {
    label: 'Security audit poll interval',
    kind: 'int',
    unit: 'ms',
    description:
      'How often the server checks whether opted-in projects are due for their daily 03:00 UTC scan.',
  },
  apiAuthFailRateLimitMax: {
    label: 'Web API auth-fail lockout limit',
    kind: 'int',
    description:
      'Failed Web/REST auth attempts per minute per IP (valid OIDC JWTs bypass)',
  },
  shipPollIntervalMs: { label: 'Ship poll interval', kind: 'int', unit: 'ms' },
  shipMaxCiFixAttempts: {
    label: 'Max CI fix attempts',
    kind: 'int',
    description: 'Automated fix retries for CI failures and merge conflicts (0 disables)',
  },
  shipMaxReviewFixAttempts: {
    label: 'Max PR review fix attempts',
    kind: 'int',
    description: 'Automated fix retries when PR review requests changes (0 disables)',
  },
  shipMaxBranchUpdateAttempts: {
    label: 'Max branch update attempts',
    kind: 'int',
    description: 'Automatic GitHub update-branch calls when PR is behind base',
  },
  shipMaxMergeDeferralMs: { label: 'Max merge deferral', kind: 'int', unit: 'ms' },
  authentikAuthorizationFlowSlug: { label: 'Authorization flow slug', kind: 'string' },
  authentikInvalidationFlowSlug: { label: 'Invalidation flow slug', kind: 'string' },
  authentikSigningKeyName: {
    label: 'Signing key name',
    kind: 'string',
    description: 'Clear to fall back to the env/default (unset).',
  },
  authentikPropertyMappingNames: { label: 'Property mapping names', kind: 'stringList', description: 'One name per line' },
  runnerMinFreeDiskMb: { label: 'Min free disk', kind: 'int', unit: 'mb', description: 'Server-side runner eligibility floor' },
  runnerUpdateGithubRepo: { label: 'Runner update repo', kind: 'string', description: 'owner/repo' },
  runnerWorktreeTtlHours: { label: 'Worktree TTL', kind: 'number', unit: 'hours' },
  runnerWorktreeGcIntervalMs: { label: 'Worktree GC interval', kind: 'int', unit: 'ms', description: '0 disables periodic GC' },
  runnerHeartbeatIntervalMs: { label: 'Heartbeat interval', kind: 'int', unit: 'ms' },
  runnerGitAuthorName: { label: 'Git author name', kind: 'string' },
  runnerGitAuthorEmail: { label: 'Git author email', kind: 'string' },
  runnerAutoManageHarnesses: { label: 'Auto-manage harnesses', kind: 'bool' },
  runnerHarnessUpdateIntervalHours: { label: 'Harness update interval', kind: 'number', unit: 'hours' },
  runnerPlaywrightIdleTimeoutMs: { label: 'Playwright idle timeout', kind: 'int', unit: 'ms' },
};

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    const mi = bytes / (1024 * 1024);
    return `${Number.isInteger(mi) ? mi : mi.toFixed(1)} MiB`;
  }
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KiB`;
  return `${bytes} B`;
}

export function friendlyValue(key: SystemSettingKey, value: unknown): string {
  const meta = FIELD_META[key];
  if (typeof value === 'number') {
    switch (meta.unit) {
      case 'bytes':
        return formatBytes(value);
      case 'ms':
        return value >= 60_000
          ? `${Math.round((value / 60_000) * 10) / 10} min`
          : `${value} ms`;
      case 'minutes':
        return `${value} min`;
      case 'hours':
        return `${value} h`;
      case 'mb':
        return `${value} MB`;
      default:
        return String(value);
    }
  }
  if (typeof value === 'boolean') return value ? 'enabled' : 'disabled';
  if (Array.isArray(value)) return value.length > 0 ? value.join(', ') : '(none)';
  if (value === null || value === undefined || value === '') return '(unset)';
  return String(value);
}

function sourceBadge(source: 'db' | 'env' | 'default'): { label: string; className: string } {
  switch (source) {
    case 'db':
      return {
        label: 'DB override',
        className: 'bg-indigo-500/15 text-indigo-700 dark:text-indigo-400',
      };
    case 'env':
      return {
        label: 'Env',
        className: 'bg-sky-500/15 text-sky-700 dark:text-sky-400',
      };
    default:
      return {
        label: 'Default',
        className: 'bg-[var(--bg-subtle)] text-[var(--text-muted)]',
      };
  }
}

export function draftFromValue(value: unknown): string {
  if (Array.isArray(value)) return value.join('\n');
  if (value === null || value === undefined) return '';
  return String(value);
}

export function parseDraftValue(
  key: SystemSettingKey,
  raw: string,
): number | string | boolean | string[] | null | { error: string } {
  const meta = FIELD_META[key];
  const trimmed = raw.trim();
  switch (meta.kind) {
    case 'int':
    case 'number': {
      if (trimmed === '') return { error: `${meta.label} is required` };
      const num = Number(trimmed);
      if (!Number.isFinite(num)) return { error: `${meta.label} must be a number` };
      if (meta.kind === 'int' && !Number.isInteger(num)) {
        return { error: `${meta.label} must be an integer` };
      }
      return num;
    }
    case 'bool':
      return trimmed === 'true';
    case 'stringList':
      return raw
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
    case 'string':
      // Clearing the signing-key input removes the override (back to unset).
      if (trimmed === '' && key === 'authentikSigningKeyName') return null;
      if (trimmed === '') return { error: `${meta.label} is required` };
      return trimmed;
  }
}

export function SettingsView() {
  const [response, setResponse] = useState<SystemSettingsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [draft, setDraft] = useState<Partial<Record<SystemSettingKey, string>>>({});
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<SystemSettingKey, string>>>({});
  const [saveSuccess, setSaveSuccess] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiClient.getSettings();
      setResponse(res);
      setDraft({});
      setFieldErrors({});
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Failed to load settings');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const dirtyKeys = useMemo<SystemSettingKey[]>(() => {
    if (!response) return [];
    return (Object.keys(draft) as SystemSettingKey[]).filter((key) => {
      if (!(key in draft)) return false;
      return draft[key] !== draftFromValue(response.values[key]);
    });
  }, [draft, response]);

  const applyResponse = (res: SystemSettingsResponse): void => {
    setResponse(res);
    setDraft({});
    setFieldErrors({});
  };

  const handleSave = async (): Promise<void> => {
    if (!response) return;
    setSaveError(null);
    setSaveSuccess(false);
    const errors: Partial<Record<SystemSettingKey, string>> = {};
    const patch: PatchSystemSettingsInput = {};
    for (const key of dirtyKeys) {
      const parsed = parseDraftValue(key, draft[key] ?? '');
      if (typeof parsed === 'object' && parsed !== null && 'error' in parsed) {
        errors[key] = parsed.error;
      } else {
        (patch as Record<string, unknown>)[key] = parsed;
      }
    }
    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors);
      return;
    }
    setFieldErrors({});
    setSaving(true);
    try {
      const res = await apiClient.updateSettings(patch);
      applyResponse(res);
      setSaveSuccess(true);
      window.setTimeout(() => setSaveSuccess(false), 4000);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : 'Failed to save settings');
    } finally {
      setSaving(false);
    }
  };

  const handleResetField = async (key: SystemSettingKey): Promise<void> => {
    setSaveError(null);
    setSaving(true);
    try {
      const res = await apiClient.updateSettings({ [key]: null } as PatchSystemSettingsInput);
      applyResponse(res);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : `Failed to reset ${key}`);
    } finally {
      setSaving(false);
    }
  };

  const handleResetSection = async (section: SystemSettingSection): Promise<void> => {
    if (!window.confirm(`Reset all settings in "${section.replace(/_/g, ' ')}" to env/default values?`)) {
      return;
    }
    setSaveError(null);
    setSaving(true);
    try {
      const res = await apiClient.resetSettings({ section });
      applyResponse(res);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : 'Failed to reset section');
    } finally {
      setSaving(false);
    }
  };

  const renderField = (key: SystemSettingKey) => {
    if (!response) return null;
    const meta = FIELD_META[key];
    const value = response.values[key];
    const source = response.sources[key] ?? 'default';
    const fallbackSource = response.fallbackSources[key] ?? 'default';
    const hasOverride = source === 'db';
    const isDirty = draft[key] !== undefined && draft[key] !== draftFromValue(value);
    const badge = sourceBadge(source);
    const draftValue = draft[key] ?? draftFromValue(value);

    const setDraftValue = (next: string): void => {
      setDraft((prev) => ({ ...prev, [key]: next }));
      setSaveSuccess(false);
    };

    let input: ReactElement;
    if (meta.kind === 'bool') {
      input = (
        <label className="flex cursor-pointer items-center gap-2 text-xs text-[var(--text-primary)]">
          <input
            type="checkbox"
            checked={draftValue === 'true'}
            onChange={(event) => setDraftValue(event.target.checked ? 'true' : 'false')}
            className="accent-indigo-600"
            aria-label={meta.label}
          />
          {draftValue === 'true' ? 'Enabled' : 'Disabled'}
        </label>
      );
    } else if (meta.kind === 'stringList') {
      input = (
        <textarea
          value={draftValue}
          onChange={(event) => setDraftValue(event.target.value)}
          rows={3}
          aria-label={meta.label}
          className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 font-mono text-xs text-[var(--text-primary)]"
        />
      );
    } else {
      input = (
        <input
          type={meta.kind === 'string' ? 'text' : 'number'}
          step={meta.kind === 'number' ? 'any' : '1'}
          value={draftValue}
          onChange={(event) => setDraftValue(event.target.value)}
          aria-label={meta.label}
          className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-sm text-[var(--text-primary)] sm:text-xs"
        />
      );
    }

    const fieldError = fieldErrors[key];

    return (
      <div
        key={key}
        data-testid={`settings-field-${key}`}
        className={`rounded-xl border p-3 ${
          isDirty
            ? 'border-indigo-500/50 bg-indigo-500/5'
            : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40'
        }`}
      >
        <div className="mb-1.5 flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <span className="truncate text-xs font-medium text-[var(--text-primary)]">
              {meta.label}
            </span>
            <span
              className={`shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium ${badge.className}`}
            >
              {badge.label}
            </span>
          </div>
          {hasOverride && (
            <button
              type="button"
              onClick={() => void handleResetField(key)}
              disabled={saving}
              aria-label={`Reset ${meta.label}`}
              title={`Reset ${meta.label} to env/default`}
              className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-lg text-[var(--text-muted)] transition hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)] disabled:opacity-50"
            >
              <RotateCcw className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
        {input}
        <p className="mt-1 text-[11px] text-[var(--text-muted)]">
          {fallbackSource === 'env' ? 'Env' : 'Default'}:{' '}
          {friendlyValue(key, response.envDefaults[key])}
          {meta.unit !== undefined && typeof value === 'number' ? (
            <span className="opacity-70"> · now {friendlyValue(key, value)}</span>
          ) : null}
          {meta.description ? <span className="opacity-80"> — {meta.description}</span> : null}
        </p>
        {fieldError && (
          <p className="mt-1 text-[11px] text-rose-600 dark:text-rose-400" role="alert">
            {fieldError}
          </p>
        )}
      </div>
    );
  };

  if (loading && !response) {
    return (
      <div className="min-h-0 min-w-0 flex-1 overflow-y-auto bg-[var(--bg-canvas)] p-6 text-sm text-[var(--text-muted)]">
        Loading settings…
      </div>
    );
  }

  if (loadError && !response) {
    return (
      <div className="min-h-0 min-w-0 flex-1 overflow-y-auto bg-[var(--bg-canvas)] p-6">
        <div className="flex items-center gap-2 rounded-xl border border-rose-600/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-700 dark:text-rose-400">
          <AlertCircle className="h-4 w-4 shrink-0" />
          <span>{loadError}</span>
        </div>
      </div>
    );
  }

  if (!response) return <div />;

  const sectionHasOverride = (section: SystemSettingSection): boolean =>
    SECTION_KEYS_FOR(section).some((key) => response.sources[key] === 'db');

  return (
    <div className="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain bg-[var(--bg-canvas)]">
      <div className="mx-auto w-full max-w-4xl space-y-6 p-3 pb-24 sm:p-4">
        <header>
          <h1 className="text-base font-semibold text-[var(--text-primary)]">Settings</h1>
          <p className="mt-1 text-xs text-[var(--text-muted)]">
            Global runtime settings. Overrides persist in the database and apply live; security
            policy stays locked in Helm/env.
          </p>
        </header>

        {saveError && (
          <div
            className="flex items-center gap-2 rounded-xl border border-rose-600/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-700 dark:text-rose-400"
            role="alert"
          >
            <AlertCircle className="h-4 w-4 shrink-0" />
            <span>{saveError}</span>
          </div>
        )}
        {saveSuccess && (
          <div className="rounded-xl border border-emerald-600/35 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-700 dark:text-emerald-400">
            Settings saved.
          </div>
        )}

        {SYSTEM_SETTINGS_SECTIONS.map((section) => (
          <section
            key={section.id}
            aria-label={section.label}
            data-testid={`settings-section-${section.id}`}
            className="space-y-3"
          >
            <div className="flex items-center justify-between gap-2">
              <div>
                <h2 className="text-sm font-semibold text-[var(--text-primary)]">{section.label}</h2>
                <p className="text-[11px] text-[var(--text-muted)]">{section.description}</p>
              </div>
              {sectionHasOverride(section.id) && (
                <button
                  type="button"
                  onClick={() => void handleResetSection(section.id)}
                  disabled={saving}
                  className="shrink-0 rounded-lg border border-[var(--border-strong)] px-2 py-1 text-[11px] text-[var(--text-secondary)] transition hover:bg-[var(--bg-subtle)] disabled:opacity-50"
                >
                  Reset section
                </button>
              )}
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              {section.keys.map((key) => renderField(key))}
            </div>
          </section>
        ))}

        <section aria-label="Locked (Helm / Env)" data-testid="settings-section-locked" className="space-y-3">
          <div className="flex items-center gap-2">
            <Lock className="h-4 w-4 text-[var(--text-muted)]" />
            <div>
              <h2 className="text-sm font-semibold text-[var(--text-primary)]">Locked (Helm / Env)</h2>
              <p className="text-[11px] text-[var(--text-muted)]">
                Security and infrastructure policy — read-only, changed via deployment config.
              </p>
            </div>
          </div>
          <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 p-3">
            {response.locked.length === 0 ? (
              <p className="text-xs text-[var(--text-muted)]">No locked values reported.</p>
            ) : (
              <ul className="space-y-1.5">
                {response.locked.map((entry) => (
                  <li
                    key={entry.key}
                    className="flex items-center justify-between gap-2 text-xs"
                  >
                    <span className="text-[var(--text-secondary)]">{entry.label}</span>
                    <span className="rounded-full bg-[var(--bg-subtle)] px-2 py-0.5 font-mono text-[11px] text-[var(--text-primary)]">
                      {entry.value === null ? 'unset' : String(entry.value)}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            {response.updatedAt && (
              <p className="mt-2 text-[11px] text-[var(--text-muted)]">
                Last changed {new Date(response.updatedAt).toLocaleString()}
                {response.updatedBy ? ` by ${response.updatedBy}` : ''}.
              </p>
            )}
          </div>
        </section>
      </div>

      {/* Sticky save bar */}
      <div className="sticky bottom-0 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2.5 sm:px-4">
        <div className="mx-auto flex max-w-4xl items-center justify-between gap-3">
          <span className="text-xs text-[var(--text-muted)]" data-testid="settings-dirty-count">
            {dirtyKeys.length === 0
              ? 'No unsaved changes'
              : `${dirtyKeys.length} unsaved change${dirtyKeys.length === 1 ? '' : 's'}`}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                setDraft({});
                setFieldErrors({});
                setSaveError(null);
              }}
              disabled={dirtyKeys.length === 0 || saving}
              className="rounded-lg border border-[var(--border-strong)] px-3 py-1.5 text-xs text-[var(--text-secondary)] transition hover:bg-[var(--bg-subtle)] disabled:opacity-50"
            >
              Discard
            </button>
            <button
              type="button"
              onClick={() => void handleSave()}
              disabled={dirtyKeys.length === 0 || saving}
              data-testid="settings-save"
              className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-indigo-500 disabled:opacity-50"
            >
              <Save className="h-3.5 w-3.5" />
              {saving ? 'Saving…' : 'Save changes'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

function SECTION_KEYS_FOR(section: SystemSettingSection): readonly SystemSettingKey[] {
  const descriptor = SYSTEM_SETTINGS_SECTIONS.find((s) => s.id === section);
  return descriptor?.keys ?? [];
}