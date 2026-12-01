import { useState } from 'react';
import type { SessionMode, ShipPolicyMode } from '@agentmesh/shared';
import { Loader2, MessageSquarePlus, Rocket, Server, Sparkles, X } from 'lucide-react';
import { apiClient } from '../api/client';
import type { ProviderStatusItem, RepoDto, SessionDto } from '../api/types';
import { buildRoutingOptions } from '../utils/composer';

export interface NewSessionModalProps {
  repos: RepoDto[];
  defaultRepoId: string | null;
  providerStatuses: ProviderStatusItem[];
  onClose: () => void;
  onCreated: (session: SessionDto) => void;
  onRequestAddRepo: () => void;
}

export function NewSessionModal({
  repos,
  defaultRepoId,
  providerStatuses,
  onClose,
  onCreated,
  onRequestAddRepo,
}: NewSessionModalProps) {
  const [repoId, setRepoId] = useState(defaultRepoId ?? repos[0]?.id ?? '');
  const [title, setTitle] = useState('');
  const [mode, setMode] = useState<SessionMode>('interactive');
  const [routingOverride, setRoutingOverride] = useState<string>('');
  const [shipMode, setShipMode] = useState<ShipPolicyMode>('pr_only');
  const [homelabEnabled, setHomelabEnabled] = useState(false);
  const [initialMessage, setInitialMessage] = useState('');
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const routingOptions = buildRoutingOptions(providerStatuses);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!repoId) {
      setError('Select or register a repository first.');
      return;
    }
    setCreating(true);
    setError(null);

    try {
      const trimmedInitial = initialMessage.trim();
      const formattedInitial =
        trimmedInitial && mode === 'grill_me' && !trimmedInitial.startsWith('/grill-me')
          ? `/grill-me ${trimmedInitial}`
          : trimmedInitial || undefined;

      const res = await apiClient.createSession({
        repoId,
        title: title.trim() || undefined,
        mode,
        phase: mode === 'grill_me' ? 'grill_me' : mode === 'autopilot' ? 'implement' : 'chat',
        routingOverride: routingOverride || null,
        homelabContextEnabled: homelabEnabled,
        shipPolicy: { mode: shipMode },
        initialMessage: formattedInitial,
      });
      onCreated(res.session);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create session');
    } finally {
      setCreating(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs">
      <div className="w-full max-w-lg rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-5 shadow-2xl">
        <div className="mb-4 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <MessageSquarePlus className="h-5 w-5 text-indigo-400" />
            <h3 className="text-base font-semibold text-[var(--text-primary)]">New Session</h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--bg-elevated)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {repos.length === 0 ? (
          <div className="space-y-4 py-4 text-center">
            <p className="text-sm text-[var(--text-secondary)]">
              Register a repository before creating your first coding session.
            </p>
            <button
              type="button"
              onClick={() => {
                onClose();
                onRequestAddRepo();
              }}
              className="rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-500"
            >
              Register Repository
            </button>
          </div>
        ) : (
          <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3.5 text-xs">
            {error && (
              <div className="rounded-xl border border-rose-500/35 bg-rose-500/10 p-2.5 text-rose-400">
                {error}
              </div>
            )}

            <div className="grid grid-cols-2 gap-3">
              <label className="block">
                <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                  Repository *
                </span>
                <select
                  value={repoId}
                  onChange={(e) => setRepoId(e.target.value)}
                  className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-[var(--text-primary)]"
                >
                  {repos.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.name}
                    </option>
                  ))}
                </select>
              </label>

              <label className="block">
                <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                  Title (optional)
                </span>
                <input
                  type="text"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="Auto-named from first message"
                  className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-[var(--text-primary)]"
                />
              </label>
            </div>

            <div>
              <span className="mb-1.5 block font-medium text-[var(--text-secondary)]">Mode</span>
              <div className="grid grid-cols-3 gap-2">
                {[
                  { value: 'interactive' as const, label: 'Chat', icon: MessageSquarePlus },
                  { value: 'grill_me' as const, label: '/grill-me', icon: Sparkles },
                  { value: 'autopilot' as const, label: 'Autopilot', icon: Rocket },
                ].map((opt) => {
                  const Icon = opt.icon;
                  const active = mode === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      onClick={() => setMode(opt.value)}
                      className={`flex items-center justify-center gap-1.5 rounded-xl border py-2 font-medium transition ${
                        active
                          ? 'border-indigo-500 bg-indigo-500/15 text-indigo-400'
                          : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)]'
                      }`}
                    >
                      <Icon className="h-3.5 w-3.5" />
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <label className="block">
                <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                  Routing Tier / Model
                </span>
                <select
                  value={routingOverride}
                  onChange={(e) => setRoutingOverride(e.target.value)}
                  className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-[var(--text-primary)]"
                >
                  {routingOptions.map((opt) => (
                    <option key={opt.value ?? 'auto'} value={opt.value ?? ''}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>

              <label className="block">
                <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                  Ship Policy
                </span>
                <select
                  value={shipMode}
                  onChange={(e) => setShipMode(e.target.value as ShipPolicyMode)}
                  className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-[var(--text-primary)]"
                >
                  <option value="pr_only">PR Only</option>
                  <option value="auto_merge">Auto-Merge on Green</option>
                  <option value="merge_and_release">Merge + Release</option>
                </select>
              </label>
            </div>

            <label className="flex items-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 px-3 py-2 text-[var(--text-primary)]">
              <input
                type="checkbox"
                checked={homelabEnabled}
                onChange={(e) => setHomelabEnabled(e.target.checked)}
                className="accent-indigo-600"
              />
              <Server className="h-3.5 w-3.5 text-emerald-400" />
              <span>Enable Homelab K8s (RO) context</span>
            </label>

            <label className="block">
              <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                Initial Prompt (optional)
              </span>
              <textarea
                rows={3}
                value={initialMessage}
                onChange={(e) => setInitialMessage(e.target.value)}
                placeholder="Start working right away or leave blank to chat interactively…"
                className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] p-3 text-[var(--text-primary)] focus:border-indigo-500 focus:outline-none"
              />
            </label>

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={onClose}
                className="rounded-xl border border-[var(--border-strong)] px-3.5 py-2 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={creating}
                className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
              >
                {creating && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                Create Session
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
