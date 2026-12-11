import { useState } from 'react';
import type { MemoryCategory, MemoryDto, MemoryScope } from '@agentmesh/shared';
import { Brain, Loader2, Pin, X } from 'lucide-react';
import { apiClient } from '../api/client';
import type { ProjectDto } from '../api/types';

export interface MemoryModalProps {
  projects: ProjectDto[];
  /** Existing memory to edit; omit/null for create mode. */
  memory?: MemoryDto | null;
  /** Locks scope + project (used when embedded in a project dashboard). */
  lockedProjectId?: string | null;
  defaultScope?: MemoryScope;
  defaultProjectId?: string | null;
  onClose: () => void;
  onSaved: (memory: MemoryDto) => void;
}

const CATEGORY_OPTIONS: Array<{ value: MemoryCategory; label: string }> = [
  { value: 'preference', label: 'Preference' },
  { value: 'architecture', label: 'Architecture' },
  { value: 'convention', label: 'Convention' },
  { value: 'fact', label: 'Fact' },
  { value: 'workflow', label: 'Workflow' },
  { value: 'troubleshooting', label: 'Troubleshooting' },
  { value: 'other', label: 'Other' },
];

function parseTagsInput(raw: string): string[] {
  return raw
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);
}

export function MemoryModal({
  projects,
  memory = null,
  lockedProjectId = null,
  defaultScope = 'global',
  defaultProjectId = null,
  onClose,
  onSaved,
}: MemoryModalProps) {
  const isEditing = Boolean(memory);

  const [title, setTitle] = useState(() => memory?.title ?? '');
  const [content, setContent] = useState(() => memory?.content ?? '');
  const [scope, setScope] = useState<MemoryScope>(() => {
    if (memory) return memory.scope;
    if (lockedProjectId) return 'project';
    return defaultScope;
  });
  const [projectId, setProjectId] = useState<string>(() => {
    if (lockedProjectId) return lockedProjectId;
    if (memory?.projectId) return memory.projectId;
    return defaultProjectId ?? '';
  });
  const [category, setCategory] = useState<MemoryCategory>(() => memory?.category ?? 'other');
  const [tagsInput, setTagsInput] = useState(() => (memory?.tags ?? []).join(', '));
  const [pinned, setPinned] = useState(() => memory?.pinned ?? false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const effectiveProjectId = scope === 'project' ? projectId.trim() : '';

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim()) {
      setError('Title is required.');
      return;
    }
    if (!content.trim()) {
      setError('Memory content is required.');
      return;
    }
    if (scope === 'project' && !effectiveProjectId) {
      setError('Select a project for project-scoped memories.');
      return;
    }

    setSaving(true);
    setError(null);
    try {
      const tags = parseTagsInput(tagsInput);
      const saved = isEditing && memory
        ? await apiClient.updateMemory(memory.id, {
            title: title.trim(),
            content: content.trim(),
            category,
            tags,
            pinned,
            scope,
            projectId: scope === 'project' ? effectiveProjectId : null,
          })
        : await apiClient.createMemory({
            scope,
            projectId: scope === 'project' ? effectiveProjectId : null,
            title: title.trim(),
            content: content.trim(),
            category,
            tags,
            pinned,
          });
      onSaved(saved);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save memory');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/70 p-0 backdrop-blur-xs sm:items-center sm:p-4">
      <div className="safe-bottom max-h-[92dvh] w-full max-w-2xl overflow-y-auto rounded-t-2xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-4 shadow-2xl sm:rounded-2xl sm:p-5">
        <div className="mb-4 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <div className="flex h-8 w-8 items-center justify-center rounded-xl border border-violet-600/35 dark:border-violet-500/35 bg-violet-500/15 text-violet-700 dark:text-violet-400">
              <Brain className="h-4 w-4" />
            </div>
            <div>
              <h3 className="text-base font-semibold text-[var(--text-primary)]">
                {isEditing ? 'Edit Memory' : 'New Memory'}
              </h3>
              <p className="text-[11px] text-[var(--text-secondary)]">
                Persistent knowledge injected into sessions and searchable by models.
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--bg-elevated)]"
            aria-label="Close modal"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3.5 text-xs">
          <div>
            <label
              htmlFor="memory-title"
              className="mb-1 block font-medium text-[var(--text-secondary)]"
            >
              Title
            </label>
            <input
              id="memory-title"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              maxLength={200}
              placeholder="e.g. Prefers pnpm over npm in this repo"
              className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-[var(--text-primary)] focus:border-violet-500 focus:outline-none"
            />
          </div>

          <div>
            <label
              htmlFor="memory-content"
              className="mb-1 block font-medium text-[var(--text-secondary)]"
            >
              Content (Markdown)
            </label>
            <textarea
              id="memory-content"
              value={content}
              onChange={(e) => setContent(e.target.value)}
              rows={7}
              maxLength={32_000}
              placeholder="Durable knowledge: facts, preferences, conventions, architecture notes, troubleshooting lessons…"
              className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 font-mono text-[11px] text-[var(--text-primary)] focus:border-violet-500 focus:outline-none"
            />
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div>
              <label
                htmlFor="memory-scope"
                className="mb-1 block font-medium text-[var(--text-secondary)]"
              >
                Scope
              </label>
              <select
                id="memory-scope"
                value={scope}
                disabled={Boolean(lockedProjectId)}
                onChange={(e) => setScope(e.target.value as MemoryScope)}
                className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-[var(--text-primary)] focus:border-violet-500 focus:outline-none disabled:opacity-60"
              >
                <option value="global">Global (all projects)</option>
                <option value="project">Project</option>
              </select>
            </div>

            {scope === 'project' && (
              <div>
                <label
                  htmlFor="memory-project"
                  className="mb-1 block font-medium text-[var(--text-secondary)]"
                >
                  Project
                </label>
                <select
                  id="memory-project"
                  value={projectId}
                  disabled={Boolean(lockedProjectId)}
                  onChange={(e) => setProjectId(e.target.value)}
                  className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-[var(--text-primary)] focus:border-violet-500 focus:outline-none disabled:opacity-60"
                >
                  <option value="">Select a project…</option>
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </div>
            )}

            <div>
              <label
                htmlFor="memory-category"
                className="mb-1 block font-medium text-[var(--text-secondary)]"
              >
                Category
              </label>
              <select
                id="memory-category"
                value={category}
                onChange={(e) => setCategory(e.target.value as MemoryCategory)}
                className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-[var(--text-primary)] focus:border-violet-500 focus:outline-none"
              >
                {CATEGORY_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div>
            <label
              htmlFor="memory-tags"
              className="mb-1 block font-medium text-[var(--text-secondary)]"
            >
              Tags (comma-separated)
            </label>
            <input
              id="memory-tags"
              value={tagsInput}
              onChange={(e) => setTagsInput(e.target.value)}
              placeholder="e.g. git, conventions, deployment"
              className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-[var(--text-primary)] focus:border-violet-500 focus:outline-none"
            />
          </div>

          <label className="flex items-start gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 px-3 py-2 text-[var(--text-primary)]">
            <input
              type="checkbox"
              checked={pinned}
              onChange={(e) => setPinned(e.target.checked)}
              className="mt-0.5 accent-violet-600"
            />
            <Pin className="mt-0.5 h-3.5 w-3.5 shrink-0 text-violet-700 dark:text-violet-400" />
            <span className="min-w-0">
              <span className="block font-medium">Pin this memory</span>
              <span className="block text-[11px] text-[var(--text-muted)]">
                Pinned memories are always injected into session prompts and protected from model
                deletion.
              </span>
            </span>
          </label>

          {error && (
            <div className="rounded-xl border border-rose-600/35 dark:border-rose-500/35 bg-rose-500/10 px-3 py-2 text-rose-700 dark:text-rose-400">
              {error}
            </div>
          )}

          <div className="flex justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={onClose}
              className="rounded-xl border border-[var(--border-strong)] px-3 py-1.5 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving}
              className="inline-flex items-center gap-1.5 rounded-xl bg-violet-600 px-3.5 py-1.5 font-medium text-white hover:bg-violet-500 disabled:opacity-50"
            >
              {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              {isEditing ? 'Save Changes' : 'Create Memory'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}