import { useRef, useState } from 'react';
import {
  normalizeSlashCommand,
  parseSkillFrontmatter,
  RESERVED_SKILL_SLASH_COMMANDS,
  type CustomSkillModeHint,
  type CustomSkillTriggerMode,
} from '@agentmesh/shared';
import { Eye, FileText, Loader2, Sparkles, Upload, X } from 'lucide-react';
import { apiClient } from '../api/client';
import type { CustomSkill, ProjectDto, SkillInfo } from '../api/types';
import { MarkdownContent } from './MarkdownContent';

export interface CustomSkillModalProps {
  projects: ProjectDto[];
  defaultProjectId?: string | null;
  editingSkill?: SkillInfo | null;
  cloneFromSkill?: SkillInfo | null;
  onClose: () => void;
  onSaved: (result: { skill: CustomSkill; skillInfo: SkillInfo }) => void;
}

function getInitialSlashCommand(
  editingSkill?: SkillInfo | null,
  cloneFromSkill?: SkillInfo | null,
): string {
  if (editingSkill) {
    return editingSkill.slashCommand ?? '';
  }
  const clonedCmd = cloneFromSkill?.slashCommand?.trim();
  if (
    clonedCmd &&
    !(RESERVED_SKILL_SLASH_COMMANDS as readonly string[]).includes(clonedCmd.toLowerCase())
  ) {
    return clonedCmd;
  }
  return '';
}

export function CustomSkillModal({
  projects,
  defaultProjectId = null,
  editingSkill = null,
  cloneFromSkill = null,
  onClose,
  onSaved,
}: CustomSkillModalProps) {
  const isEditing = Boolean(editingSkill?.customSkillId);
  const sourceSkill = editingSkill ?? cloneFromSkill;

  const [name, setName] = useState(() => {
    if (editingSkill) return editingSkill.name;
    if (cloneFromSkill) return `${cloneFromSkill.name} (Custom)`;
    return '';
  });
  const [description, setDescription] = useState(() => sourceSkill?.description ?? '');
  const [slashCommand, setSlashCommand] = useState(() =>
    getInitialSlashCommand(editingSkill, cloneFromSkill),
  );
  const [projectId, setProjectId] = useState<string>(
    () => editingSkill?.projectId ?? defaultProjectId ?? '',
  );
  const [modeHint, setModeHint] = useState<CustomSkillModeHint>(
    () => editingSkill?.modeHint ?? 'inherit',
  );
  const [triggerMode, setTriggerMode] = useState<CustomSkillTriggerMode>(
    () => editingSkill?.triggerMode ?? (editingSkill?.autoInject ? 'always' : 'auto'),
  );
  const [enabled, setEnabled] = useState(() => editingSkill?.enabled ?? true);
  const [content, setContent] = useState(() => sourceSkill?.content ?? '');
  const [editorTab, setEditorTab] = useState<'write' | 'preview'>('write');
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteRaw, setPasteRaw] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  let slashValidationError: string | null = null;
  if (slashCommand.trim()) {
    try {
      normalizeSlashCommand(slashCommand);
    } catch (err) {
      slashValidationError = err instanceof Error ? err.message : 'Invalid slash command';
    }
  }

  const applyImportedMarkdown = (raw: string, fallbackFilename?: string) => {
    const parsed = parseSkillFrontmatter(raw);
    if (parsed.name) {
      setName(parsed.name);
    } else if (!name.trim() && fallbackFilename) {
      setName(fallbackFilename.replace(/\.(md|markdown)$/i, ''));
    }
    if (parsed.description) {
      setDescription(parsed.description);
    }
    if (parsed.body) {
      setContent(parsed.body);
    } else if (raw.trim()) {
      setContent(raw.trim());
    }
  };

  const handleFileImport = async (file: File) => {
    const raw = await file.text();
    applyImportedMarkdown(raw, file.name);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) {
      setError('Skill name is required.');
      return;
    }
    if (!content.trim()) {
      setError('Skill Markdown body is required.');
      return;
    }
    if (slashValidationError) {
      setError(slashValidationError);
      return;
    }

    let normalizedSlash: string | null = null;
    if (slashCommand.trim()) {
      normalizedSlash = normalizeSlashCommand(slashCommand);
    }

    setSaving(true);
    setError(null);
    try {
      const payload = {
        name: name.trim(),
        description: description.trim(),
        slashCommand: normalizedSlash,
        projectId: projectId.trim() || null,
        modeHint,
        triggerMode,
        enabled,
        content: content.trim(),
      };

      const res =
        isEditing && editingSkill?.customSkillId
          ? await apiClient.updateCustomSkill(editingSkill.customSkillId, payload)
          : await apiClient.createCustomSkill(payload);
      onSaved(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save custom skill');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/70 p-0 backdrop-blur-xs sm:items-center sm:p-4">
      <div className="safe-bottom max-h-[92dvh] w-full max-w-2xl overflow-y-auto rounded-t-2xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-4 shadow-2xl sm:rounded-2xl sm:p-5">
        <div className="mb-4 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <div className="flex h-8 w-8 items-center justify-center rounded-xl border border-indigo-600/35 dark:border-indigo-500/35 bg-indigo-500/15 text-indigo-700 dark:text-indigo-400">
              <Sparkles className="h-4 w-4" />
            </div>
            <div>
              <h3 className="text-base font-semibold text-[var(--text-primary)]">
                {isEditing
                  ? 'Edit Custom Skill'
                  : cloneFromSkill
                    ? 'Clone as Custom Skill'
                    : 'New Custom Skill'}
              </h3>
              <p className="text-[11px] text-[var(--text-secondary)]">
                Works across all CLI harnesses via <code className="font-mono">/command</code> or
                auto-injection.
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

        {/* Import SKILL.md Toolbar */}
        <div className="mb-4 flex flex-wrap items-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2 text-xs">
          <span className="font-medium text-[var(--text-secondary)]">Import SKILL.md:</span>
          <input
            ref={fileInputRef}
            type="file"
            accept=".md,.markdown,text/markdown,text/plain"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) void handleFileImport(file);
              e.target.value = '';
            }}
          />
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]"
          >
            <Upload className="h-3 w-3 text-indigo-700 dark:text-indigo-400" />
            Upload .md File
          </button>
          <button
            type="button"
            onClick={() => setPasteOpen((p) => !p)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]"
          >
            <FileText className="h-3 w-3 text-indigo-700 dark:text-indigo-400" />
            {pasteOpen ? 'Hide Paste' : 'Paste SKILL.md'}
          </button>
        </div>

        {pasteOpen && (
          <div className="mb-4 space-y-2 rounded-xl border border-indigo-600/35 dark:border-indigo-500/35 bg-indigo-500/10 dark:bg-indigo-500/5 p-3 text-xs">
            <textarea
              rows={5}
              value={pasteRaw}
              onChange={(e) => setPasteRaw(e.target.value)}
              placeholder={'---\nname: security-audit\ndescription: Audit auth & secrets\n---\n\n# Security Audit\n...'}
              className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] p-2.5 font-mono text-xs text-[var(--text-primary)] focus:border-indigo-500 focus:outline-none"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  setPasteOpen(false);
                  setPasteRaw('');
                }}
                className="rounded-lg px-2.5 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={!pasteRaw.trim()}
                onClick={() => {
                  applyImportedMarkdown(pasteRaw);
                  setPasteOpen(false);
                  setPasteRaw('');
                }}
                className="rounded-lg bg-indigo-600 px-3 py-1 text-[11px] font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
              >
                Parse &amp; Fill Form
              </button>
            </div>
          </div>
        )}

        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3.5 text-xs">
          {error && (
            <div className="rounded-xl border border-rose-600/35 dark:border-rose-500/35 bg-rose-500/10 p-2.5 text-rose-700 dark:text-rose-400">
              {error}
            </div>
          )}

          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block">
              <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                Skill Name *
              </span>
              <input
                type="text"
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. Security Audit"
                className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-base text-[var(--text-primary)] focus:border-indigo-500 focus:outline-none sm:text-xs"
              />
            </label>

            <label className="block">
              <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                Slash Command (optional)
              </span>
              <input
                type="text"
                value={slashCommand}
                onChange={(e) => setSlashCommand(e.target.value)}
                placeholder="/security-audit"
                className={`w-full rounded-xl border bg-[var(--bg-elevated)] px-3 py-2 font-mono text-base text-[var(--text-primary)] focus:outline-none sm:text-xs ${
                  slashValidationError
                    ? 'border-rose-500 focus:border-rose-500'
                    : 'border-[var(--border-strong)] focus:border-indigo-500'
                }`}
              />
              {slashValidationError ? (
                <span className="mt-1 block text-[11px] text-rose-700 dark:text-rose-400">
                  {slashValidationError}
                </span>
              ) : (
                <span className="mt-1 block text-[10px] text-[var(--text-muted)]">
                  Reserved: {RESERVED_SKILL_SLASH_COMMANDS.join(', ')}
                </span>
              )}
            </label>
          </div>

          <label className="block">
            <span className="mb-1 block font-medium text-[var(--text-secondary)]">
              Description (optional)
            </span>
            <input
              type="text"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Short summary shown in Skills list and /autocomplete…"
              className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-base text-[var(--text-primary)] focus:border-indigo-500 focus:outline-none sm:text-xs"
            />
          </label>

          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block">
              <span className="mb-1 block font-medium text-[var(--text-secondary)]">Scope</span>
              <select
                value={projectId}
                onChange={(e) => setProjectId(e.target.value)}
                className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-base text-[var(--text-primary)] focus:border-indigo-500 focus:outline-none sm:text-xs"
              >
                <option value="">Global (all projects &amp; sessions)</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    Project: {p.name}
                  </option>
                ))}
              </select>
            </label>

            <label className="block">
              <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                Mode on Run
              </span>
              <select
                value={modeHint}
                onChange={(e) => setModeHint(e.target.value as CustomSkillModeHint)}
                className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-base text-[var(--text-primary)] focus:border-indigo-500 focus:outline-none sm:text-xs"
              >
                <option value="inherit">Keep current mode</option>
                <option value="grill_me">Plan (read-only)</option>
                <option value="autopilot">Chat (edits enabled)</option>
              </select>
            </label>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2.5">
            <label className="flex flex-wrap items-center gap-2">
              <span className="font-medium text-[var(--text-primary)]">Activation</span>
              <select
                aria-label="Activation"
                value={triggerMode}
                onChange={(e) => setTriggerMode(e.target.value as CustomSkillTriggerMode)}
                className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1 text-base text-[var(--text-primary)] focus:border-indigo-500 focus:outline-none sm:text-xs"
              >
                <option value="auto">Auto-trigger (when relevant)</option>
                <option value="manual">Manual (/slash only)</option>
                <option value="always">Always inject (every turn)</option>
              </select>
            </label>

            <label className="inline-flex cursor-pointer items-center gap-2">
              <input
                type="checkbox"
                checked={enabled}
                onChange={(e) => setEnabled(e.target.checked)}
                className="h-4 w-4 rounded border-[var(--border-strong)] accent-indigo-600"
              />
              <span className="font-medium text-[var(--text-primary)]">Enabled</span>
            </label>
          </div>

          {/* Markdown Body Editor with Write / Preview */}
          <div>
            <div className="mb-1.5 flex items-center justify-between">
              <span className="font-medium text-[var(--text-secondary)]">
                Skill Instructions (Markdown) *
              </span>
              <div className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-0.5">
                <button
                  type="button"
                  onClick={() => setEditorTab('write')}
                  className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium ${
                    editorTab === 'write'
                      ? 'bg-indigo-600 text-white'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <FileText className="h-3 w-3" />
                  Write
                </button>
                <button
                  type="button"
                  onClick={() => setEditorTab('preview')}
                  className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium ${
                    editorTab === 'preview'
                      ? 'bg-indigo-600 text-white'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <Eye className="h-3 w-3" />
                  Preview
                </button>
              </div>
            </div>

            {editorTab === 'write' ? (
              <textarea
                rows={9}
                required
                value={content}
                onChange={(e) => setContent(e.target.value)}
                placeholder={'# Instructions\nDescribe step-by-step instructions, checklists, and guardrails for the agent…'}
                className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] p-3 font-mono text-base text-[var(--text-primary)] focus:border-indigo-500 focus:outline-none sm:text-xs"
              />
            ) : (
              <div className="min-h-[180px] max-h-72 overflow-y-auto rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] p-3">
                {content.trim() ? (
                  <MarkdownContent content={content} />
                ) : (
                  <p className="text-[var(--text-muted)]">Nothing to preview yet.</p>
                )}
              </div>
            )}
          </div>

          <div className="flex items-center justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3.5 py-2 font-medium text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving || Boolean(slashValidationError)}
              className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
            >
              {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              {isEditing ? 'Save Changes' : 'Create Skill'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
