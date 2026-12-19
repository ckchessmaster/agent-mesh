import { useEffect, useMemo, useRef, useState } from 'react';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal as XTerm } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronRight,
  FileCode2,
  Loader2,
  Package,
  Play,
  Terminal,
  X,
} from 'lucide-react';
import { apiClient } from '../api/client';
import type {
  CustomSkillTriggerMode,
  HarvestedSkillCandidate,
  NpxSkillCommitResponse,
  ProjectDto,
} from '../api/types';
import { TerminalKeyBar } from './TerminalKeyBar';
import { attachTerminalKeyHandler } from '../utils/terminal-keys';

export interface InstallNpxSkillModalProps {
  projects: ProjectDto[];
  defaultProjectId?: string | null;
  npxSkillInstallAvailable: boolean;
  onClose: () => void;
  onInstalled: (result: NpxSkillCommitResponse) => void;
  /** Optional initial display state (primarily for SSR/tests). */
  initialState?: {
    step?: ModalStep;
    terminalStatus?: 'connecting' | 'running' | 'exited' | 'error';
    terminalExitCode?: number | null;
    command?: string;
  };
}

type ModalStep = 'command' | 'running' | 'terminal' | 'preview';
type InstallMode = 'auto' | 'interactive';

const EXAMPLE_COMMANDS = [
  'npx modern-web-guidance@latest install',
  'npx skills add GoogleChrome/modern-web-guidance',
];

type NpxWsFrame =
  | { type: 'meta'; command: string; packageName: string; runnerId: string; stagingId: string }
  | { type: 'output'; data: string }
  | {
      type: 'harvested';
      source?: 'manual' | 'exit';
      command: string;
      packageName: string;
      ok: boolean;
      skills: HarvestedSkillCandidate[];
      error?: string | null;
    }
  | { type: 'exit'; exitCode?: number | null; signal?: string | null }
  | { type: 'error'; message: string };

export function InstallNpxSkillModal({
  projects,
  defaultProjectId = null,
  npxSkillInstallAvailable,
  onClose,
  onInstalled,
  initialState,
}: InstallNpxSkillModalProps) {
  const [step, setStep] = useState<ModalStep>(initialState?.step ?? 'command');
  const [command, setCommand] = useState(initialState?.command ?? '');
  const [installMode, setInstallMode] = useState<InstallMode>('auto');
  const [projectId, setProjectId] = useState<string>(defaultProjectId ?? '');
  const [triggerMode, setTriggerMode] = useState<CustomSkillTriggerMode>('auto');
  const [packageName, setPackageName] = useState('');
  const [candidates, setCandidates] = useState<HarvestedSkillCandidate[]>([]);
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(new Set());
  const [stdout, setStdout] = useState('');
  const [stderr, setStderr] = useState('');
  const [showLogs, setShowLogs] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [committing, setCommitting] = useState(false);
  const [terminalStatus, setTerminalStatus] = useState<'connecting' | 'running' | 'exited' | 'error'>(
    initialState?.terminalStatus ?? 'connecting',
  );
  const [terminalExitCode, setTerminalExitCode] = useState<number | null>(
    initialState?.terminalExitCode ?? null,
  );
  const [harvesting, setHarvesting] = useState(false);

  const termContainerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<XTerm | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const wsRef = useRef<WebSocket | null>(null);

  const closeWs = () => {
    const ws = wsRef.current;
    wsRef.current = null;
    if (ws && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN)) {
      try {
        ws.close(1000, 'Closed by user');
      } catch {
        // ignore
      }
    }
  };

  useEffect(() => {
    return () => {
      closeWs();
      termRef.current?.dispose();
      termRef.current = null;
    };
  }, []);

  const commandTrimmed = command.trim();
  const isCommandValid = useMemo(() => {
    return /^npx(?:\.cmd)?\s+\S+/i.test(commandTrimmed);
  }, [commandTrimmed]);

  const applyHarvestedCandidates = (
    pkgName: string,
    skills: HarvestedSkillCandidate[],
    outText = '',
    errText = '',
  ) => {
    setPackageName(pkgName);
    setCandidates(skills);
    setSelectedPaths(new Set(skills.map((s) => s.sourcePath)));
    setStdout(outText);
    setStderr(errText);
    setStep('preview');
  };

  const handleRunAutomated = async () => {
    if (!isCommandValid) {
      setError('Enter a command starting with "npx" followed by a package name.');
      return;
    }
    setError(null);
    setStep('running');
    try {
      const res = await apiClient.previewNpxSkill(commandTrimmed);
      setCommand(res.command);
      if (!res.ok) {
        setStdout(res.stdout);
        setStderr(res.stderr);
        setError(res.error || `npx command exited with code ${res.exitCode}.`);
        setShowLogs(Boolean(res.stdout || res.stderr));
        setStep('command');
        return;
      }
      if (res.skills.length === 0) {
        setStdout(res.stdout);
        setStderr(res.stderr);
        setError(
          'The command completed, but no SKILL.md files were found. Try Interactive terminal mode if the CLI expects prompts or flags.',
        );
        setShowLogs(Boolean(res.stdout || res.stderr));
        setStep('command');
        return;
      }
      applyHarvestedCandidates(res.packageName, res.skills, res.stdout, res.stderr);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to run npx command.');
      setStep('command');
    }
  };

  const startInteractiveTerminal = () => {
    if (!isCommandValid) {
      setError('Enter a command starting with "npx" followed by a package name.');
      return;
    }
    setError(null);
    setHarvesting(false);
    setTerminalStatus('connecting');
    setTerminalExitCode(null);
    setStep('terminal');
  };

  useEffect(() => {
    if (step !== 'terminal' || !termContainerRef.current) return;

    const term = new XTerm({
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
      fontSize: 12,
      cursorBlink: true,
      theme: {
        background: '#09090b',
        foreground: '#e4e4e7',
        cursor: '#818cf8',
      },
    });
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(termContainerRef.current);
    try {
      fitAddon.fit();
    } catch {
      // ignore initial fit failures when hidden
    }
    termRef.current = term;
    fitRef.current = fitAddon;

    const cols = term.cols || 100;
    const rows = term.rows || 28;
    const wsUrl = apiClient.buildNpxSkillInstallWsUrl({
      command: commandTrimmed,
      cols,
      rows,
    });
    const ws = new WebSocket(wsUrl);
    wsRef.current = ws;

    let gotHarvest = false;
    let terminalExited = false;

    ws.onopen = () => {
      setTerminalStatus('running');
      term.focus();
    };

    ws.onmessage = (event) => {
      let frame: NpxWsFrame;
      try {
        frame = JSON.parse(String(event.data)) as NpxWsFrame;
      } catch {
        return;
      }

      if (frame.type === 'meta') {
        setPackageName(frame.packageName);
        setCommand(frame.command);
      } else if (frame.type === 'output') {
        term.write(frame.data);
      } else if (frame.type === 'harvested') {
        setHarvesting(false);
        if (!frame.ok) {
          setError(frame.error || 'Failed to harvest skills from staging directory.');
          return;
        }
        if (frame.skills.length === 0) {
          if (frame.source === 'manual' || !terminalExited) {
            setError(
              'No SKILL.md files found yet. Finish the installer steps above and try again, or wait for the command to exit.',
            );
          } else {
            setError('Terminal exited cleanly, but no SKILL.md files were discovered.');
          }
          return;
        }
        gotHarvest = true;
        closeWs();
        applyHarvestedCandidates(frame.packageName, frame.skills);
      } else if (frame.type === 'exit') {
        terminalExited = true;
        setHarvesting(false);
        setTerminalStatus('exited');
        setTerminalExitCode(frame.exitCode ?? null);
        if (!gotHarvest && frame.exitCode && frame.exitCode !== 0) {
          setError(`npx command exited with code ${frame.exitCode}.`);
        }
      } else if (frame.type === 'error') {
        setHarvesting(false);
        setTerminalStatus('error');
        setError(frame.message);
      }
    };

    ws.onerror = () => {
      setHarvesting(false);
      setTerminalStatus('error');
      setError('WebSocket connection to interactive terminal failed.');
    };

    ws.onclose = () => {
      if (wsRef.current === ws) {
        wsRef.current = null;
      }
      setHarvesting(false);
      setTerminalStatus((prev) => (prev === 'connecting' || prev === 'running' ? 'exited' : prev));
    };

    const dataDisposable = term.onData((data) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'input', data }));
      }
    });

    // Attach custom key handler for better keyboard forwarding
    const detachKeyHandler = attachTerminalKeyHandler(
      {
        attachCustomKeyEventHandler: term.attachCustomKeyEventHandler.bind(term),
        hasSelection: term.hasSelection.bind(term),
      },
      (data) => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'input', data }));
        }
      },
    );

    const handleResize = () => {
      try {
        fitAddon.fit();
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
        }
      } catch {
        // ignore
      }
    };

    window.addEventListener('resize', handleResize);
    return () => {
      window.removeEventListener('resize', handleResize);
      dataDisposable.dispose();
      detachKeyHandler();
      closeWs();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step]);

  const handleToggleCandidate = (sourcePath: string) => {
    setSelectedPaths((prev) => {
      const next = new Set(prev);
      if (next.has(sourcePath)) {
        next.delete(sourcePath);
      } else {
        next.add(sourcePath);
      }
      return next;
    });
  };

  const handleCommit = async () => {
    const selected = candidates.filter((c) => selectedPaths.has(c.sourcePath));
    if (selected.length === 0) {
      setError('Select at least one skill to install.');
      return;
    }
    setCommitting(true);
    setError(null);
    try {
      const res = await apiClient.commitNpxSkill({
        command: commandTrimmed,
        packageName: packageName.trim() || undefined,
        projectId: projectId || null,
        defaultTriggerMode: triggerMode,
        selectedSkills: selected,
      });
      onInstalled(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to install selected skills.');
    } finally {
      setCommitting(false);
    }
  };

  const selectedCount = candidates.filter((c) => selectedPaths.has(c.sourcePath)).length;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-3 backdrop-blur-sm sm:p-4">
      <div className="flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-4 py-3 sm:px-5">
          <div className="flex items-center gap-2">
            <Package className="h-4 w-4 text-indigo-700 dark:text-indigo-400" />
            <h3 className="text-sm font-semibold text-[var(--text-primary)]">
              Install Skill via npx
            </h3>
          </div>
          <button
            type="button"
            onClick={() => {
              closeWs();
              onClose();
            }}
            className="rounded-lg p-1 text-[var(--text-muted)] transition hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body */}
        <div className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-5">
          {!npxSkillInstallAvailable && step === 'command' && (
            <div className="mb-4 flex items-start gap-2 rounded-xl border border-amber-600/35 dark:border-amber-500/35 bg-amber-500/10 p-3 text-xs text-amber-800 dark:text-amber-300">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>
                No online pooled runner with <code className="font-mono">npx</code> is currently
                connected. Local workstation runners without <code className="font-mono">npx</code>{' '}
                are never used for package installs.
              </span>
            </div>
          )}

          {error && (
            <div className="mb-4 rounded-xl border border-rose-600/35 dark:border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-700 dark:text-rose-400">
              {error}
            </div>
          )}

          {step === 'command' && (
            <div className="space-y-4">
              <div>
                <label className="mb-1.5 block text-xs font-medium text-[var(--text-primary)]">
                  npx command
                </label>
                <input
                  type="text"
                  value={command}
                  onChange={(e) => setCommand(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && isCommandValid && npxSkillInstallAvailable) {
                      void (installMode === 'auto'
                        ? handleRunAutomated()
                        : startInteractiveTerminal());
                    }
                  }}
                  placeholder="npx modern-web-guidance@latest install"
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2 font-mono text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-indigo-500 focus:outline-none"
                />
                <div className="mt-2 flex flex-wrap items-center gap-1.5">
                  <span className="text-[11px] text-[var(--text-muted)]">Examples:</span>
                  {EXAMPLE_COMMANDS.map((example) => (
                    <button
                      key={example}
                      type="button"
                      onClick={() => setCommand(example)}
                      className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-0.5 font-mono text-[10px] text-[var(--text-secondary)] transition hover:border-indigo-500/40 hover:text-[var(--text-primary)]"
                    >
                      {example}
                    </button>
                  ))}
                </div>
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1.5 block text-xs font-medium text-[var(--text-primary)]">
                    Scope
                  </label>
                  <select
                    value={projectId}
                    onChange={(e) => setProjectId(e.target.value)}
                    className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2 text-xs text-[var(--text-primary)] focus:border-indigo-500 focus:outline-none"
                  >
                    <option value="">Global (all projects)</option>
                    {projects.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="mb-1.5 block text-xs font-medium text-[var(--text-primary)]">
                    Default trigger mode
                  </label>
                  <select
                    value={triggerMode}
                    onChange={(e) => setTriggerMode(e.target.value as CustomSkillTriggerMode)}
                    className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2 text-xs text-[var(--text-primary)] focus:border-indigo-500 focus:outline-none"
                  >
                    <option value="auto">Auto-trigger (via MCP catalog)</option>
                    <option value="manual">Manual (/command only)</option>
                    <option value="always">Always inject in prompt</option>
                  </select>
                </div>
              </div>

              <div>
                <label className="mb-1.5 block text-xs font-medium text-[var(--text-primary)]">
                  Execution mode
                </label>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => setInstallMode('auto')}
                    className={`flex items-center gap-2 rounded-xl border p-2.5 text-left transition ${
                      installMode === 'auto'
                        ? 'border-indigo-500 bg-indigo-500/10 text-[var(--text-primary)]'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)]'
                    }`}
                  >
                    <Play className="h-3.5 w-3.5 shrink-0 text-indigo-500" />
                    <div className="min-w-0">
                      <div className="text-xs font-medium">Automated</div>
                      <div className="truncate text-[10px] text-[var(--text-muted)]">
                        Non-interactive harvest
                      </div>
                    </div>
                  </button>

                  <button
                    type="button"
                    onClick={() => setInstallMode('interactive')}
                    className={`flex items-center gap-2 rounded-xl border p-2.5 text-left transition ${
                      installMode === 'interactive'
                        ? 'border-indigo-500 bg-indigo-500/10 text-[var(--text-primary)]'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)]'
                    }`}
                  >
                    <Terminal className="h-3.5 w-3.5 shrink-0 text-indigo-500" />
                    <div className="min-w-0">
                      <div className="text-xs font-medium">Interactive terminal</div>
                      <div className="truncate text-[10px] text-[var(--text-muted)]">
                        For wizard flags like --choose
                      </div>
                    </div>
                  </button>
                </div>
              </div>

              {(stdout || stderr) && (
                <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]">
                  <button
                    type="button"
                    onClick={() => setShowLogs((v) => !v)}
                    className="flex w-full items-center gap-1.5 px-3 py-2 text-xs font-medium text-[var(--text-secondary)]"
                  >
                    {showLogs ? (
                      <ChevronDown className="h-3.5 w-3.5" />
                    ) : (
                      <ChevronRight className="h-3.5 w-3.5" />
                    )}
                    Command output
                  </button>
                  {showLogs && (
                    <pre className="max-h-48 overflow-auto border-t border-[var(--border-subtle)] p-3 font-mono text-[11px] text-[var(--text-secondary)]">
                      {[stdout, stderr].filter(Boolean).join('\n')}
                    </pre>
                  )}
                </div>
              )}
            </div>
          )}

          {step === 'running' && (
            <div className="flex flex-col items-center justify-center gap-3 py-12 text-center">
              <Loader2 className="h-7 w-7 animate-spin text-indigo-500" />
              <div>
                <p className="text-sm font-medium text-[var(--text-primary)]">
                  Running <code className="font-mono text-xs">{commandTrimmed}</code>
                </p>
                <p className="mt-1 text-xs text-[var(--text-secondary)]">
                  Executing inside an isolated staging workspace on a pooled runner and harvesting
                  generated <code className="font-mono">SKILL.md</code> files…
                </p>
              </div>
            </div>
          )}

          {step === 'terminal' && (
            <div className="space-y-3">
              <div className="flex items-center justify-between text-xs text-[var(--text-secondary)]">
                <span className="truncate font-mono">{commandTrimmed}</span>
                <span className="shrink-0 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-0.5 text-[10px]">
                  {terminalStatus === 'connecting'
                    ? 'Connecting…'
                    : terminalStatus === 'running'
                      ? 'Running'
                      : terminalStatus === 'exited'
                        ? `Exited (${terminalExitCode ?? '?'})`
                        : 'Error'}
                </span>
              </div>
              <div
                ref={termContainerRef}
                className="h-72 w-full overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[#09090b] p-2"
              />
              <TerminalKeyBar
                onSendInput={(sequence) => {
                  const ws = wsRef.current;
                  if (ws && ws.readyState === WebSocket.OPEN) {
                    ws.send(JSON.stringify({ type: 'input', data: sequence }));
                  }
                  termRef.current?.focus();
                }}
                disabled={terminalStatus !== 'running'}
              />
              <p className="text-[11px] text-[var(--text-muted)]">
                Interact with any installer prompts above. When the command exits with code 0,
                AgentMesh will automatically harvest discovered skills for preview.
              </p>
            </div>
          )}

          {step === 'preview' && (
            <div className="space-y-4">
              <div>
                <label className="mb-1.5 block text-xs font-medium text-[var(--text-primary)]">
                  Package name
                </label>
                <input
                  type="text"
                  value={packageName}
                  onChange={(e) => setPackageName(e.target.value)}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2 text-xs text-[var(--text-primary)] focus:border-indigo-500 focus:outline-none"
                />
                <p className="mt-1 font-mono text-[10px] text-[var(--text-muted)]">
                  {commandTrimmed}
                </p>
              </div>

              <div>
                <div className="mb-2 flex items-center justify-between">
                  <span className="text-xs font-medium text-[var(--text-primary)]">
                    Discovered skills ({selectedCount}/{candidates.length} selected)
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      if (selectedPaths.size === candidates.length) {
                        setSelectedPaths(new Set());
                      } else {
                        setSelectedPaths(new Set(candidates.map((c) => c.sourcePath)));
                      }
                    }}
                    className="text-[11px] font-medium text-indigo-600 dark:text-indigo-400 hover:underline"
                  >
                    {selectedPaths.size === candidates.length ? 'Deselect all' : 'Select all'}
                  </button>
                </div>

                <div className="space-y-2">
                  {candidates.map((cand) => {
                    const checked = selectedPaths.has(cand.sourcePath);
                    return (
                      <label
                        key={cand.sourcePath}
                        className={`flex cursor-pointer items-start gap-3 rounded-xl border p-3 transition ${
                          checked
                            ? 'border-indigo-500/50 bg-indigo-500/5'
                            : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)]'
                        }`}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => handleToggleCandidate(cand.sourcePath)}
                          className="mt-0.5 h-3.5 w-3.5 accent-indigo-600"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-xs font-semibold text-[var(--text-primary)]">
                              {cand.name}
                            </span>
                            {cand.companionFiles.length > 0 && (
                              <span className="rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]">
                                +{cand.companionFiles.length} companion file
                                {cand.companionFiles.length === 1 ? '' : 's'}
                              </span>
                            )}
                          </div>
                          {cand.description && (
                            <p className="mt-0.5 line-clamp-2 text-[11px] text-[var(--text-secondary)]">
                              {cand.description}
                            </p>
                          )}
                          <div className="mt-1 flex items-center gap-1 font-mono text-[10px] text-[var(--text-muted)]">
                            <FileCode2 className="h-3 w-3 shrink-0" />
                            <span className="truncate">{cand.sourcePath}</span>
                          </div>
                        </div>
                      </label>
                    );
                  })}
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-4 py-3 sm:px-5">
          <div className="flex items-center gap-2">
            {step === 'preview' && (
              <button
                type="button"
                onClick={() => setStep('command')}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-elevated)]"
              >
                Back
              </button>
            )}
            {step === 'terminal' && (
              <button
                type="button"
                onClick={() => {
                  closeWs();
                  setStep('command');
                }}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-elevated)]"
              >
                Back
              </button>
            )}
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                closeWs();
                onClose();
              }}
              className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-elevated)]"
            >
              Cancel
            </button>

            {step === 'command' && (
              <button
                type="button"
                disabled={!isCommandValid || !npxSkillInstallAvailable}
                onClick={() =>
                  void (installMode === 'auto'
                    ? handleRunAutomated()
                    : startInteractiveTerminal())
                }
                className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-3.5 py-1.5 text-xs font-semibold text-white transition hover:bg-indigo-500 disabled:opacity-50"
              >
                {installMode === 'auto' ? (
                  <>
                    <Play className="h-3.5 w-3.5" />
                    Preview Skills
                  </>
                ) : (
                  <>
                    <Terminal className="h-3.5 w-3.5" />
                    Open Terminal
                  </>
                )}
              </button>
            )}

            {step === 'terminal' && terminalStatus === 'running' && (
              <button
                type="button"
                disabled={harvesting}
                onClick={() => {
                  const ws = wsRef.current;
                  if (!ws || ws.readyState !== WebSocket.OPEN) {
                    setTerminalStatus('exited');
                    setError('Terminal connection is already closed.');
                    return;
                  }
                  setError(null);
                  setHarvesting(true);
                  ws.send(JSON.stringify({ type: 'harvest' }));
                }}
                className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-3.5 py-1.5 text-xs font-semibold text-white transition hover:bg-indigo-500 disabled:opacity-50"
              >
                {harvesting ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Check className="h-3.5 w-3.5" />
                )}
                {harvesting ? 'Harvesting…' : 'Harvest Skills'}
              </button>
            )}

            {step === 'preview' && (
              <button
                type="button"
                disabled={selectedCount === 0 || committing}
                onClick={() => void handleCommit()}
                className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-3.5 py-1.5 text-xs font-semibold text-white transition hover:bg-indigo-500 disabled:opacity-50"
              >
                {committing ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Check className="h-3.5 w-3.5" />
                )}
                Install {selectedCount} Skill{selectedCount === 1 ? '' : 's'}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
