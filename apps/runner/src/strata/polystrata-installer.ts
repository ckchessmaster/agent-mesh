import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  RunnerGpuInfo,
  StrataCatalogFamily,
  StrataCatalogModel,
  StrataDiskFreeEntry,
  StrataExportFileEntry,
  StrataInstallJobStatus,
} from '@agentmesh/shared';
import {
  execInProcessGroup,
  killProcessTree,
  type ExecInProcessGroupResult,
} from '../process/kill-tree.js';
import { detectHostGpus } from './gpu-detect.js';
import type { PolyStrataBootstrap } from './polystrata-bootstrap.js';
import { rewriteConfigDataDir } from './polystrata-transfer.js';

export interface InstallModelParams {
  family: string;
  model: string;
  contextTokens?: number;
  vision?: 'yes' | 'no' | 'gpu' | 'cpu';
  kv?: string;
  dataDir?: string;
  gpu?: number;
  gpus?: string;
  port?: number;
  host?: string;
}

export interface RemoveModelParams {
  model: string;
  deleteFiles?: boolean;
  dataDir?: string;
}

export interface PullModelParams {
  model: string;
  sourceRunnerId: string;
  sourceHostname: string;
  sourceUrls: string[];
  token: string;
  sourceDataDir: string;
  targetDataDir?: string;
  totalBytes: number;
  files: StrataExportFileEntry[];
}

export interface PolyStrataInstallerOptions {
  bootstrap: PolyStrataBootstrap;
  polystrataDir: string;
  stateRoot: string;
  defaultDataDir: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  execImpl?: (
    command: string,
    args: readonly string[],
    options?: { timeoutMs?: number; cwd?: string; env?: NodeJS.ProcessEnv },
  ) => Promise<ExecInProcessGroupResult>;
  spawnImpl?: typeof spawn;
  killTreeImpl?: typeof killProcessTree;
  fileExistsImpl?: (filePath: string) => Promise<boolean>;
  readFileImpl?: (filePath: string) => Promise<string>;
  appendFileImpl?: (filePath: string, content: string) => Promise<void>;
  readDirImpl?: (dirPath: string) => Promise<string[]>;
  mkdirImpl?: (dirPath: string) => Promise<void>;
  rmImpl?: (targetPath: string, opts?: { recursive?: boolean; force?: boolean }) => Promise<void>;
  statfsImpl?: (targetPath: string) => Promise<{ bavail: number; bsize: number }>;
  detectGpusImpl?: () => Promise<RunnerGpuInfo[]>;
  fetchImpl?: typeof fetch;
  nowImpl?: () => Date;
  progressThrottleMs?: number;
}

const SAFE_MODEL_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,255}$/;
const SAFE_FAMILY_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

export function isValidPolyStrataModelId(model: string): boolean {
  if (!model || !SAFE_MODEL_ID_RE.test(model)) return false;
  if (model.includes('..') || model.includes('/') || model.includes('\\')) return false;
  return true;
}

export function isValidPolyStrataFamilyId(family: string): boolean {
  if (!family || !SAFE_FAMILY_ID_RE.test(family)) return false;
  if (family.includes('..') || family.includes('/') || family.includes('\\')) return false;
  return true;
}

export function isSubpathStrictlyInside(
  parentDir: string,
  candidatePath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const pathImpl = platform === 'win32' ? path.win32 : path.posix;
  const normParent = pathImpl.resolve(parentDir);
  const normCandidate = pathImpl.resolve(candidatePath);
  const compareParent = platform === 'win32' ? normParent.toLowerCase() : normParent;
  const compareCandidate = platform === 'win32' ? normCandidate.toLowerCase() : normCandidate;
  const rel = pathImpl.relative(compareParent, compareCandidate);
  return Boolean(rel && rel !== '.' && !rel.startsWith('..') && !pathImpl.isAbsolute(rel));
}

export const CATALOG_PROBE_SCRIPT = `
import json, sys
sys.path.insert(0, sys.argv[1])
import setup

models_raw = getattr(setup, "MODELS", {})
contexts_raw = getattr(setup, "CONTEXTS", {})
poly_contexts = getattr(setup, "POLY_CONTEXTS", None)

def fmt_ctx(c):
    if isinstance(c, int) and c % 1024 == 0:
        return f"{c // 1024}k"
    return str(c)

def build_model_entry(mid, m_info, fmeta):
    m_info = m_info if isinstance(m_info, dict) else {}
    return {
        "id": str(mid),
        "label": m_info.get("label") or m_info.get("name") or str(mid),
        "quant": m_info.get("quant"),
        "downloadGb": m_info.get("download_gb") or m_info.get("size_gb"),
        "ramGb": m_info.get("ram_gb") or m_info.get("min_ram_gb"),
        "vision": bool(m_info.get("vision", fmeta.get("vision", False))),
    }

all_entries = []
seen_fids = set()
for tbl_name in ("FAMILIES", "QWEN4_FAMILIES", "OWN_PATH_FAMILIES", "HY4_FAMILIES"):
    tbl = getattr(setup, tbl_name, None)
    if not isinstance(tbl, dict):
        continue
    for fid, fmeta in tbl.items():
        if not isinstance(fmeta, dict) or str(fid) in seen_fids:
            continue
        seen_fids.add(str(fid))
        all_entries.append((str(fid), fmeta))

title_counts = {}
for _, fmeta in all_entries:
    t = str(fmeta.get("title") or fmeta.get("name") or "")
    if t:
        title_counts[t] = title_counts.get(t, 0) + 1

out = []
for fid, fmeta in all_entries:
    f_models = []
    raw_m = fmeta.get("models")
    if isinstance(raw_m, dict):
        for mid, m_info in raw_m.items():
            f_models.append(build_model_entry(mid, m_info, fmeta))
    elif isinstance(raw_m, list):
        for entry in raw_m:
            if isinstance(entry, str):
                m_info = models_raw.get(entry, {}) if isinstance(models_raw, dict) else {}
                f_models.append(build_model_entry(entry, m_info, fmeta))
            elif isinstance(entry, dict) and entry.get("id"):
                f_models.append(build_model_entry(entry["id"], entry, fmeta))
    elif isinstance(models_raw, dict):
        for mid, m_info in models_raw.items():
            if not isinstance(m_info, dict):
                continue
            fams = m_info.get("families")
            in_tuple = isinstance(fams, (list, tuple, set)) and fid in fams
            in_default = fams is None and m_info.get("family") is None and fid in ("qwen", "swift")
            if in_tuple or in_default or m_info.get("family") == fid:
                f_models.append(build_model_entry(mid, m_info, fmeta))

    ctxs = fmeta.get("contexts")
    if ctxs is None and isinstance(contexts_raw, dict):
        ctxs = contexts_raw.get(fid)
    if ctxs is None:
        if fmeta.get("engine") == "poly" and isinstance(poly_contexts, (list, tuple)) and not fid.startswith("qwen4"):
            ctxs = poly_contexts
        elif isinstance(contexts_raw, (list, tuple)):
            ctxs = contexts_raw
    ctx_list = [fmt_ctx(c) for c in ctxs] if isinstance(ctxs, (list, tuple)) else ["32k", "128k", "256k"]

    base_title = str(fmeta.get("title") or fmeta.get("name") or fid)
    display_name = f"{base_title} ({fid})" if title_counts.get(base_title, 0) > 1 else base_title
    out.append({
        "id": fid,
        "name": display_name,
        "description": fmeta.get("description") or fmeta.get("summary") or fmeta.get("about"),
        "contexts": ctx_list,
        "defaultContext": fmeta.get("default_context"),
        "vision": bool(fmeta.get("vision", False)),
        "configTag": fmeta.get("tag") if isinstance(fmeta.get("tag"), str) else "",
        "models": f_models,
    })

print(json.dumps({"families": out}))
`.trim();

/** Parses one JSONL line emitted by `setup.py --output jsonl` and applies it to `job`. */
export function applySetupJsonlLine(
  job: StrataInstallJobStatus,
  rawLine: string,
  nowIso: string,
): { updated: StrataInstallJobStatus; immediate: boolean } {
  const trimmed = rawLine.trim();
  if (!trimmed) {
    return { updated: job, immediate: false };
  }
  let event: Record<string, unknown>;
  try {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { updated: job, immediate: false };
    }
    event = parsed as Record<string, unknown>;
  } catch {
    // Non-JSON diagnostic line; keep as message without failing
    return {
      updated: { ...job, message: trimmed.slice(0, 300), updatedAt: nowIso },
      immediate: false,
    };
  }

  const eventType =
    typeof event.event === 'string'
      ? event.event
      : typeof event.type === 'string'
        ? event.type
        : '';
  const next: StrataInstallJobStatus = { ...job, updatedAt: nowIso };

  switch (eventType) {
    case 'step': {
      next.step =
        typeof event.step === 'string'
          ? event.step
          : typeof event.n === 'number' || typeof event.n === 'string'
            ? String(event.n)
            : next.step;
      next.stepTitle =
        typeof event.title === 'string'
          ? event.title
          : typeof event.step_title === 'string'
            ? event.step_title
            : next.stepTitle;
      if (typeof event.message === 'string') {
        next.message = event.message;
      }
      return { updated: next, immediate: true };
    }
    case 'progress': {
      if (typeof event.label === 'string') next.progressLabel = event.label;
      if (typeof event.done_bytes === 'number' && Number.isFinite(event.done_bytes)) {
        next.doneBytes = Math.max(0, event.done_bytes);
      }
      if (typeof event.total_bytes === 'number' && Number.isFinite(event.total_bytes)) {
        next.totalBytes = Math.max(0, event.total_bytes);
      }
      if (typeof event.message === 'string') next.message = event.message;
      return { updated: next, immediate: false };
    }
    case 'ok':
    case 'warning': {
      if (typeof event.message === 'string') {
        next.message = event.message;
      }
      return { updated: next, immediate: false };
    }
    case 'error': {
      const msg =
        typeof event.error === 'string'
          ? event.error
          : typeof event.message === 'string'
            ? event.message
            : 'PolyStrata setup reported an error';
      next.error = msg;
      next.message = msg;
      if (typeof event.hint === 'string') {
        next.hint = event.hint;
      }
      return { updated: next, immediate: true };
    }
    case 'done': {
      const exitCode = typeof event.exit_code === 'number' ? event.exit_code : 0;
      if (exitCode === 0) {
        next.state = 'completed';
        next.step = 'done';
        next.stepTitle = next.stepTitle ?? 'Completed';
      } else {
        next.state = 'failed';
        next.error = next.error ?? `setup.py exited with code ${exitCode}`;
      }
      if (typeof event.message === 'string') {
        next.message = event.message;
      }
      return { updated: next, immediate: true };
    }
    default: {
      if (typeof event.message === 'string') {
        next.message = event.message;
      }
      return { updated: next, immediate: false };
    }
  }
}

export class PolyStrataInstaller {
  private readonly bootstrap: PolyStrataBootstrap;
  private readonly polystrataDir: string;
  private readonly stateRoot: string;
  private readonly defaultDataDir: string;
  private readonly platform: NodeJS.Platform;
  private readonly env: NodeJS.ProcessEnv;
  private readonly execImpl: NonNullable<PolyStrataInstallerOptions['execImpl']>;
  private readonly spawnImpl: typeof spawn;
  private readonly killTreeImpl: typeof killProcessTree;
  private readonly fileExistsImpl: (filePath: string) => Promise<boolean>;
  private readonly readFileImpl: (filePath: string) => Promise<string>;
  private readonly appendFileImpl: (filePath: string, content: string) => Promise<void>;
  private readonly readDirImpl: (dirPath: string) => Promise<string[]>;
  private readonly mkdirImpl: (dirPath: string) => Promise<void>;
  private readonly rmImpl: (targetPath: string, opts?: { recursive?: boolean; force?: boolean }) => Promise<void>;
  private readonly statfsImpl: (targetPath: string) => Promise<{ bavail: number; bsize: number }>;
  private readonly detectGpusImpl: () => Promise<RunnerGpuInfo[]>;
  private readonly fetchImpl: typeof fetch;
  private readonly nowImpl: () => Date;
  private readonly progressThrottleMs: number;

  private activeChild: { jobId: string; child: ChildProcess; cancelRequested: boolean } | null = null;
  private activePull: { jobId: string; controller: AbortController; cancelRequested: boolean } | null = null;
  private activeJob: StrataInstallJobStatus | null = null;

  constructor(options: PolyStrataInstallerOptions) {
    this.bootstrap = options.bootstrap;
    this.polystrataDir = options.polystrataDir;
    this.stateRoot = options.stateRoot;
    this.defaultDataDir = options.defaultDataDir;
    this.platform = options.platform ?? process.platform;
    this.env = options.env ?? process.env;
    this.execImpl =
      options.execImpl ??
      ((cmd, args, opts) =>
        execInProcessGroup(cmd, args, {
          timeoutMs: opts?.timeoutMs ?? 20_000,
          cwd: opts?.cwd,
          env: opts?.env,
          graceMs: 1_500,
        }));
    this.spawnImpl = options.spawnImpl ?? spawn;
    this.killTreeImpl = options.killTreeImpl ?? killProcessTree;
    this.fileExistsImpl =
      options.fileExistsImpl ??
      (async (p) => {
        try {
          await fs.access(p, fsSync.constants.F_OK);
          return true;
        } catch {
          return false;
        }
      });
    this.readFileImpl = options.readFileImpl ?? ((p) => fs.readFile(p, 'utf8'));
    this.appendFileImpl =
      options.appendFileImpl ??
      (async (p, content) => {
        await fs.mkdir(path.dirname(p), { recursive: true });
        await fs.appendFile(p, content, 'utf8');
      });
    this.readDirImpl = options.readDirImpl ?? ((d) => fs.readdir(d));
    this.mkdirImpl =
      options.mkdirImpl ?? (async (d) => { await fs.mkdir(d, { recursive: true }); });
    this.rmImpl =
      options.rmImpl ??
      (async (p, opts) => {
        await fs.rm(p, opts);
      });
    this.statfsImpl =
      options.statfsImpl ??
      (async (p) => {
        const s = await fs.statfs(p);
        return { bavail: Number(s.bavail), bsize: Number(s.bsize) };
      });
    this.detectGpusImpl =
      options.detectGpusImpl ?? (() => detectHostGpus({ platform: this.platform }));
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.nowImpl = options.nowImpl ?? (() => new Date());
    this.progressThrottleMs = options.progressThrottleMs ?? 1_000;
  }

  private get pathApi(): typeof path.posix {
    return this.platform === 'win32' ? path.win32 : path.posix;
  }

  private get terminalDir(): string {
    return this.pathApi.join(this.polystrataDir, 'terminal');
  }

  private get installLogPath(): string {
    return this.pathApi.join(this.stateRoot, 'polystrata-install.log');
  }

  getActiveJob(): StrataInstallJobStatus | null {
    return this.activeJob;
  }

  private async listInstalledConfigModelNames(): Promise<Set<string>> {
    const installed = new Set<string>();
    try {
      const entries = await this.readDirImpl(this.terminalDir);
      for (const entry of entries) {
        if (
          entry.startsWith('strata-') &&
          entry.endsWith('.json') &&
          !entry.endsWith('.shared-settings.json') &&
          !entry.endsWith('.bak')
        ) {
          installed.add(entry.slice('strata-'.length, -'.json'.length));
        }
      }
    } catch {
      // terminal dir missing
    }
    return installed;
  }

  private async probeFreeMb(targetPath: string): Promise<number | null> {
    const candidates = [targetPath, this.pathApi.dirname(targetPath)];
    for (const candidate of candidates) {
      try {
        const stats = await this.statfsImpl(candidate);
        const bytes = stats.bavail * stats.bsize;
        if (Number.isFinite(bytes) && bytes >= 0) {
          return Math.floor(bytes / (1024 * 1024));
        }
      } catch {
        // try parent
      }
    }
    return null;
  }

  private async collectDiskFreeEntries(dataDir: string): Promise<StrataDiskFreeEntry[]> {
    const entries: StrataDiskFreeEntry[] = [];
    const seen = new Set<string>();
    const candidates = [dataDir, this.stateRoot];
    if (this.platform === 'win32') {
      for (const letter of ['C', 'D', 'E', 'F', 'G']) {
        candidates.push(`${letter}:\\`);
      }
    }
    for (const candidate of candidates) {
      if (!candidate || seen.has(candidate)) continue;
      seen.add(candidate);
      const freeMb = await this.probeFreeMb(candidate);
      if (freeMb !== null) {
        entries.push({ path: candidate, freeMb });
      }
    }
    return entries;
  }

  async getCatalog(options: { dataDir?: string } = {}): Promise<{
    ok: boolean;
    families: StrataCatalogFamily[];
    defaultDataDir: string;
    diskFreeByPath: StrataDiskFreeEntry[];
    gpus: RunnerGpuInfo[];
    error?: string;
  }> {
    const dataDir = options.dataDir?.trim() || this.defaultDataDir;
    const [gpus, diskFreeByPath, installedSet] = await Promise.all([
      this.detectGpusImpl().catch(() => []),
      this.collectDiskFreeEntries(dataDir),
      this.listInstalledConfigModelNames(),
    ]);

    const venvPython = await this.bootstrap.resolveVenvPython();
    if (!venvPython || !(await this.fileExistsImpl(this.bootstrap.setupPyPath))) {
      return {
        ok: false,
        families: [],
        defaultDataDir: dataDir,
        diskFreeByPath,
        gpus,
        error: 'PolyStrata is not installed on this runner yet',
      };
    }

    try {
      const res = await this.execImpl(
        venvPython,
        ['-c', CATALOG_PROBE_SCRIPT, this.terminalDir],
        {
          timeoutMs: 15_000,
          cwd: this.terminalDir,
          env: {
            ...this.env,
            PYTHONUTF8: '1',
            PYTHONIOENCODING: 'utf-8',
          },
        },
      );
      if (res.exitCode !== 0 || res.timedOut) {
        return {
          ok: false,
          families: [],
          defaultDataDir: dataDir,
          diskFreeByPath,
          gpus,
          error: (res.stderr || res.stdout || `Catalog probe exited with ${res.exitCode}`).trim(),
        };
      }

      const parsed = JSON.parse(res.stdout.trim()) as { families?: unknown[] };
      const installedLower = new Set(Array.from(installedSet, (s) => s.toLowerCase()));
      const families: StrataCatalogFamily[] = [];
      for (const rawFam of parsed.families ?? []) {
        if (!rawFam || typeof rawFam !== 'object') continue;
        const f = rawFam as Record<string, unknown>;
        const fid = typeof f.id === 'string' ? f.id : '';
        if (!fid) continue;
        const configTag = typeof f.configTag === 'string' ? f.configTag : '';
        const models: StrataCatalogModel[] = [];
        for (const rawModel of Array.isArray(f.models) ? f.models : []) {
          if (!rawModel || typeof rawModel !== 'object') continue;
          const m = rawModel as Record<string, unknown>;
          const mid = typeof m.id === 'string' ? m.id : '';
          if (!mid) continue;
          const taggedLower = `${configTag}${mid}`.toLowerCase();
          models.push({
            id: mid,
            ...(typeof m.label === 'string' ? { label: m.label } : {}),
            ...(typeof m.quant === 'string' || m.quant === null ? { quant: m.quant as string | null } : {}),
            ...(typeof m.downloadGb === 'number' ? { downloadGb: m.downloadGb } : {}),
            ...(typeof m.ramGb === 'number' ? { ramGb: m.ramGb } : {}),
            vision: Boolean(m.vision),
            installed:
              installedSet.has(mid) ||
              installedLower.has(taggedLower) ||
              (!configTag && installedLower.has(mid.toLowerCase())),
          });
        }
        families.push({
          id: fid,
          name: typeof f.name === 'string' && f.name ? f.name : fid,
          ...(typeof f.description === 'string' ? { description: f.description } : {}),
          contexts: Array.isArray(f.contexts)
            ? f.contexts.filter((c): c is string => typeof c === 'string')
            : [],
          ...(typeof f.defaultContext === 'string' ? { defaultContext: f.defaultContext } : {}),
          vision: Boolean(f.vision),
          models,
        });
      }

      return {
        ok: true,
        families,
        defaultDataDir: dataDir,
        diskFreeByPath,
        gpus,
      };
    } catch (err) {
      return {
        ok: false,
        families: [],
        defaultDataDir: dataDir,
        diskFreeByPath,
        gpus,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async cancelActiveJob(jobId?: string): Promise<{ ok: boolean; job: StrataInstallJobStatus | null; error?: string }> {
    const activePull = this.activePull;
    if (activePull) {
      if (jobId && activePull.jobId !== jobId) {
        return { ok: false, job: this.activeJob, error: `Job "${jobId}" is not currently active` };
      }
      activePull.cancelRequested = true;
      activePull.controller.abort();
      if (this.activeJob && this.activeJob.jobId === activePull.jobId) {
        this.activeJob = {
          ...this.activeJob,
          state: 'cancelled',
          message: 'Model transfer cancelled by user.',
          updatedAt: this.nowImpl().toISOString(),
        };
      }
      return { ok: true, job: this.activeJob };
    }

    const active = this.activeChild;
    if (!active) {
      return { ok: false, job: this.activeJob, error: 'No active PolyStrata install job' };
    }
    if (jobId && active.jobId !== jobId) {
      return { ok: false, job: this.activeJob, error: `Job "${jobId}" is not currently active` };
    }
    active.cancelRequested = true;
    const pid = active.child.pid;
    if (pid) {
      await this.killTreeImpl(pid, { graceMs: 2_000 }).catch(() => undefined);
    } else {
      try {
        active.child.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
    if (this.activeJob && this.activeJob.jobId === active.jobId) {
      this.activeJob = {
        ...this.activeJob,
        state: 'cancelled',
        message: 'Installation cancelled by user.',
        updatedAt: this.nowImpl().toISOString(),
      };
    }
    return { ok: true, job: this.activeJob };
  }

  async pullModel(
    params: PullModelParams,
    onProgress?: (job: StrataInstallJobStatus) => void,
  ): Promise<StrataInstallJobStatus> {
    if (this.activeChild || this.activePull) {
      throw new Error('Another PolyStrata installation or transfer job is already running');
    }
    if (!isValidPolyStrataModelId(params.model)) {
      throw new Error(`Invalid PolyStrata model name "${params.model}"`);
    }
    const venvPython = await this.bootstrap.resolveVenvPython();
    if (!venvPython || !(await this.fileExistsImpl(this.bootstrap.setupPyPath))) {
      throw new Error('PolyStrata is not bootstrapped yet. Run Install PolyStrata first.');
    }

    const targetDataDir = params.targetDataDir?.trim() || this.defaultDataDir;
    await this.mkdirImpl(targetDataDir);

    const startedAt = this.nowImpl().toISOString();
    const jobId = randomUUID();
    const controller = new AbortController();
    const pullRecord = { jobId, controller, cancelRequested: false };
    this.activePull = pullRecord;

    let currentJob: StrataInstallJobStatus = {
      jobId,
      kind: 'pull_model',
      state: 'running',
      model: params.model,
      step: 'connect',
      stepTitle: `Connecting to ${params.sourceHostname}`,
      doneBytes: 0,
      totalBytes: params.totalBytes,
      message: `Probing LAN addresses for ${params.sourceHostname}…`,
      startedAt,
      updatedAt: startedAt,
    };
    this.activeJob = currentJob;
    onProgress?.(currentJob);

    let lastEmittedMs = Date.now();
    const emit = (next: StrataInstallJobStatus, immediate: boolean) => {
      currentJob = next;
      this.activeJob = next;
      const nowMs = Date.now();
      if (immediate || nowMs - lastEmittedMs >= this.progressThrottleMs) {
        lastEmittedMs = nowMs;
        onProgress?.(next);
      }
    };

    try {
      let baseUrl: string | null = null;
      const authHeaders = { Authorization: `Bearer ${params.token}` };
      for (const candidate of params.sourceUrls) {
        if (pullRecord.cancelRequested) break;
        const clean = candidate.replace(/\/+$/, '');
        try {
          const probeSignal = AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(4_000),
          ]);
          const res = await this.fetchImpl(`${clean}/health`, {
            headers: authHeaders,
            signal: probeSignal,
          });
          if (res.ok) {
            baseUrl = clean;
            break;
          }
        } catch {
          // try next address
        }
      }

      if (pullRecord.cancelRequested) {
        const cancelled: StrataInstallJobStatus = {
          ...currentJob,
          state: 'cancelled',
          message: 'Model transfer cancelled.',
          updatedAt: this.nowImpl().toISOString(),
        };
        emit(cancelled, true);
        return cancelled;
      }

      if (!baseUrl) {
        throw new Error(
          `Could not reach ${params.sourceHostname} on LAN (tried ${params.sourceUrls.join(', ')}). Check that both machines are on the same network and Windows Firewall allows inbound connections to the runner.`,
        );
      }

      emit(
        {
          ...currentJob,
          step: 'download',
          stepTitle: `Transferring ${params.model} from ${params.sourceHostname}`,
          message: `Connected to ${baseUrl}; copying ${params.files.length} file(s)…`,
          updatedAt: this.nowImpl().toISOString(),
        },
        true,
      );

      let doneBytes = 0;
      const partPathsToCleanup: string[] = [];

      try {
        for (const file of params.files) {
          if (pullRecord.cancelRequested) {
            throw new Error('Transfer cancelled');
          }
          const relParts = file.relativePath.split('/').filter(Boolean);
          if (relParts.length === 0 || relParts.some((p) => p === '..' || p === '.')) {
            throw new Error(`Unsafe relative path in export manifest: ${file.relativePath}`);
          }

          const destPath =
            file.kind === 'config'
              ? this.pathApi.join(this.terminalDir, ...relParts)
              : this.pathApi.join(targetDataDir, ...relParts);

          const allowedParent = file.kind === 'config' ? this.terminalDir : targetDataDir;
          if (!isSubpathStrictlyInside(allowedParent, destPath, this.platform)) {
            throw new Error(`Refusing to write outside target directory: ${destPath}`);
          }

          await this.mkdirImpl(this.pathApi.dirname(destPath));

          if (file.kind === 'data') {
            try {
              const existingStat = await fs.stat(destPath);
              if (existingStat.isFile() && existingStat.size === file.sizeBytes) {
                doneBytes += file.sizeBytes;
                emit(
                  {
                    ...currentJob,
                    doneBytes,
                    progressLabel: file.relativePath,
                    message: `Verified existing ${file.relativePath} (skipping download)`,
                    updatedAt: this.nowImpl().toISOString(),
                  },
                  false,
                );
                continue;
              }
            } catch {
              // File does not exist yet; proceed with download
            }
          }

          const res = await this.fetchImpl(
            `${baseUrl}/file?id=${encodeURIComponent(file.id)}`,
            { headers: authHeaders, signal: controller.signal },
          );
          if (!res.ok) {
            throw new Error(
              `Failed to fetch ${file.relativePath} from ${baseUrl} (HTTP ${res.status})`,
            );
          }

          if (file.kind === 'config') {
            const rawText = await res.text();
            const rewritten = rewriteConfigDataDir(
              rawText,
              params.sourceDataDir,
              targetDataDir,
              this.platform,
            );
            await fs.writeFile(destPath, rewritten, 'utf8');
            doneBytes += file.sizeBytes;
            emit(
              {
                ...currentJob,
                doneBytes,
                progressLabel: file.relativePath,
                message: `Saved ${file.relativePath}`,
                updatedAt: this.nowImpl().toISOString(),
              },
              false,
            );
            continue;
          }

          const partPath = `${destPath}.part`;
          partPathsToCleanup.push(partPath);
          const writer = fsSync.createWriteStream(partPath);
          const reader = res.body?.getReader();
          if (!reader) {
            writer.close();
            throw new Error(`Empty response stream for ${file.relativePath}`);
          }

          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              if (value && value.byteLength > 0) {
                await new Promise<void>((resolve, reject) => {
                  const ok = writer.write(value, (err) => (err ? reject(err) : resolve()));
                  if (!ok) {
                    writer.once('drain', resolve);
                  }
                });
                doneBytes += value.byteLength;
                emit(
                  {
                    ...currentJob,
                    doneBytes,
                    progressLabel: file.relativePath,
                    message: `Copying ${file.relativePath}…`,
                    updatedAt: this.nowImpl().toISOString(),
                  },
                  false,
                );
              }
            }
            await new Promise<void>((resolve, reject) => {
              writer.end((err?: Error | null) => (err ? reject(err) : resolve()));
            });
            await fs.rename(partPath, destPath);
          } catch (err) {
            writer.destroy();
            await fs.rm(partPath, { force: true }).catch(() => undefined);
            throw err;
          }
        }
      } catch (err) {
        for (const p of partPathsToCleanup) {
          await fs.rm(p, { force: true }).catch(() => undefined);
        }
        throw err;
      }

      emit(
        {
          ...currentJob,
          doneBytes: params.totalBytes,
          step: 'engine',
          stepTitle: 'Verifying PolyStrata engine',
          message: 'Ensuring strata-poly engine binary is ready…',
          updatedAt: this.nowImpl().toISOString(),
        },
        true,
      );

      let engineWarning: string | null = null;
      try {
        const setupEnv = await this.bootstrap.resolveSetupEnv(venvPython);
        const updRes = await this.execImpl(
          venvPython,
          [this.bootstrap.setupPyPath, '--update', '--yes', '--no-start', '--output', 'jsonl'],
          { timeoutMs: 300_000, cwd: this.terminalDir, env: setupEnv },
        );
        if (updRes.exitCode !== 0 || updRes.timedOut) {
          engineWarning =
            'Model files transferred, but engine binary refresh failed (if offline, ensure strata-poly is installed).';
        }
      } catch {
        engineWarning = 'Model files transferred, but engine binary verification could not complete.';
      }

      const completed: StrataInstallJobStatus = {
        ...currentJob,
        state: 'completed',
        step: 'done',
        stepTitle: 'Model transferred',
        doneBytes: params.totalBytes,
        message:
          engineWarning ??
          `Model ${params.model} copied from ${params.sourceHostname}.`,
        ...(engineWarning ? { hint: engineWarning } : {}),
        updatedAt: this.nowImpl().toISOString(),
      };
      emit(completed, true);
      return completed;
    } catch (err) {
      const nowIso = this.nowImpl().toISOString();
      if (pullRecord.cancelRequested) {
        const cancelled: StrataInstallJobStatus = {
          ...currentJob,
          state: 'cancelled',
          message: 'Model transfer cancelled.',
          updatedAt: nowIso,
        };
        emit(cancelled, true);
        return cancelled;
      }
      const msg = err instanceof Error ? err.message : String(err);
      const failed: StrataInstallJobStatus = {
        ...currentJob,
        state: 'failed',
        error: msg,
        message: msg,
        updatedAt: nowIso,
      };
      emit(failed, true);
      return failed;
    } finally {
      if (this.activePull?.jobId === jobId) {
        this.activePull = null;
      }
    }
  }

  async installModel(
    params: InstallModelParams,
    onProgress?: (job: StrataInstallJobStatus) => void,
  ): Promise<StrataInstallJobStatus> {
    if (this.activeChild || this.activePull) {
      throw new Error('Another PolyStrata installation job is already running');
    }
    if (!isValidPolyStrataFamilyId(params.family)) {
      throw new Error(`Invalid PolyStrata model family "${params.family}"`);
    }
    if (!isValidPolyStrataModelId(params.model)) {
      throw new Error(`Invalid PolyStrata model name "${params.model}"`);
    }

    const venvPython = await this.bootstrap.resolveVenvPython();
    if (!venvPython || !(await this.fileExistsImpl(this.bootstrap.setupPyPath))) {
      throw new Error('PolyStrata is not bootstrapped yet. Run Bootstrap first.');
    }

    const dataDir = params.dataDir?.trim() || this.defaultDataDir;
    await this.mkdirImpl(dataDir);

    const args = [
      this.bootstrap.setupPyPath,
      '--setup',
      '--yes',
      '--no-start',
      '--output',
      'jsonl',
      '--family',
      params.family,
      '--model',
      params.model,
      '--data-dir',
      dataDir,
    ];
    if (params.contextTokens !== undefined) {
      args.push('--context', String(params.contextTokens));
    }
    if (params.vision !== undefined) {
      args.push('--vision', params.vision);
    }
    if (params.kv !== undefined && params.kv.trim()) {
      args.push('--kv', params.kv.trim());
    }
    if (params.port !== undefined) {
      args.push('--port', String(params.port));
    }
    if (params.host !== undefined && params.host.trim()) {
      args.push('--host', params.host.trim());
    }
    if (params.gpu !== undefined) {
      args.push('--gpu', String(params.gpu));
    }
    if (params.gpus !== undefined && params.gpus.trim()) {
      args.push('--gpus', params.gpus.trim());
    }

    const startedAt = this.nowImpl().toISOString();
    const jobId = randomUUID();
    let currentJob: StrataInstallJobStatus = {
      jobId,
      kind: 'install_model',
      state: 'running',
      family: params.family,
      model: params.model,
      step: 'starting',
      stepTitle: `Installing ${params.model}`,
      message: `Preparing installation in ${dataDir}…`,
      startedAt,
      updatedAt: startedAt,
    };
    this.activeJob = currentJob;
    onProgress?.(currentJob);

    let lastEmittedMs = Date.now();
    const emit = (next: StrataInstallJobStatus, immediate: boolean) => {
      currentJob = next;
      this.activeJob = next;
      const nowMs = Date.now();
      if (immediate || nowMs - lastEmittedMs >= this.progressThrottleMs) {
        lastEmittedMs = nowMs;
        onProgress?.(next);
      }
    };

    const resolvedEnv = await this.bootstrap.resolveSetupEnv(venvPython);
    const setupEnv = {
      ...this.env,
      ...resolvedEnv,
      PYTHONUTF8: '1',
      PYTHONIOENCODING: 'utf-8',
      PYTHONUNBUFFERED: '1',
    };
    const child = this.spawnImpl(venvPython, args, {
      cwd: this.terminalDir,
      env: setupEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const activeRecord = { jobId, child, cancelRequested: false };
    this.activeChild = activeRecord;

    let stdoutBuffer = '';
    const stderrChunks: string[] = [];

    child.stdout?.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      stdoutBuffer += text;
      let newlineIdx = stdoutBuffer.indexOf('\n');
      while (newlineIdx >= 0) {
        const line = stdoutBuffer.slice(0, newlineIdx);
        stdoutBuffer = stdoutBuffer.slice(newlineIdx + 1);
        const { updated, immediate } = applySetupJsonlLine(
          currentJob,
          line,
          this.nowImpl().toISOString(),
        );
        emit(updated, immediate);
        newlineIdx = stdoutBuffer.indexOf('\n');
      }
    });

    child.stderr?.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      stderrChunks.push(text);
      void this.appendFileImpl(this.installLogPath, text).catch(() => undefined);
    });

    const exitCode = await new Promise<number>((resolve, reject) => {
      child.once('error', (err) => reject(err));
      child.once('close', (code) => resolve(code ?? 1));
    }).finally(() => {
      if (this.activeChild?.jobId === jobId) {
        this.activeChild = null;
      }
    });

    if (stdoutBuffer.trim()) {
      const { updated } = applySetupJsonlLine(
        currentJob,
        stdoutBuffer,
        this.nowImpl().toISOString(),
      );
      currentJob = updated;
    }

    const nowIso = this.nowImpl().toISOString();
    if (activeRecord.cancelRequested) {
      currentJob = {
        ...currentJob,
        state: 'cancelled',
        message: 'Installation cancelled.',
        updatedAt: nowIso,
      };
    } else if (exitCode === 0 && currentJob.state !== 'failed') {
      currentJob = {
        ...currentJob,
        state: 'completed',
        step: 'done',
        stepTitle: 'Model installed',
        message: `Model ${params.model} installed successfully.`,
        updatedAt: nowIso,
      };
    } else {
      const stderrSummary = stderrChunks.join('').trim().split(/\r?\n/).slice(-3).join(' | ');
      const errMsg = currentJob.error ?? (stderrSummary || `setup.py exited with code ${exitCode}`);
      currentJob = {
        ...currentJob,
        state: 'failed',
        error: errMsg,
        message: errMsg,
        updatedAt: nowIso,
      };
    }

    this.activeJob = currentJob;
    onProgress?.(currentJob);
    return currentJob;
  }

  async removeModel(params: RemoveModelParams): Promise<{
    ok: boolean;
    removedConfigFiles: string[];
    removedDataDirs: string[];
    error?: string;
  }> {
    if (!isValidPolyStrataModelId(params.model)) {
      return {
        ok: false,
        removedConfigFiles: [],
        removedDataDirs: [],
        error: `Invalid model name "${params.model}"`,
      };
    }

    const configName = `strata-${params.model}.json`;
    const configPath = this.pathApi.join(this.terminalDir, configName);
    const dataDir = params.dataDir?.trim() || this.defaultDataDir;

    let parsedConfig: Record<string, unknown> | null = null;
    try {
      const raw = await this.readFileImpl(configPath);
      const obj = JSON.parse(raw);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        parsedConfig = obj as Record<string, unknown>;
      }
    } catch {
      // Config may already be missing or partial
    }

    const candidateFiles = [
      configPath,
      `${configPath}.bak`,
      this.pathApi.join(this.terminalDir, `strata-${params.model}.shared-settings.json`),
      this.pathApi.join(this.terminalDir, `run-${params.model}.bat`),
      this.pathApi.join(this.terminalDir, `run-${params.model}.sh`),
      this.pathApi.join(this.terminalDir, `strata-${params.model}.log`),
    ];

    const removedConfigFiles: string[] = [];
    for (const file of candidateFiles) {
      if (await this.fileExistsImpl(file)) {
        await this.rmImpl(file, { force: true });
        removedConfigFiles.push(file);
      }
    }

    const removedDataDirs: string[] = [];
    if (params.deleteFiles && parsedConfig) {
      const candidateWeightPaths = new Set<string>();
      for (const key of ['model_path', 'model_dir', 'pack_dir', 'weights_dir'] as const) {
        const val = parsedConfig[key];
        if (typeof val === 'string' && val.trim()) {
          candidateWeightPaths.add(val.trim());
        }
      }
      const args = Array.isArray(parsedConfig.args)
        ? parsedConfig.args.filter((v): v is string => typeof v === 'string')
        : typeof parsedConfig.args === 'string'
          ? parsedConfig.args.trim().split(/\s+/)
          : [];
      for (let i = 0; i < args.length; i += 1) {
        if ((args[i] === '--model' || args[i] === '-m') && i + 1 < args.length) {
          const val = args[i + 1]!;
          if (val.includes('/') || val.includes('\\')) {
            candidateWeightPaths.add(this.pathApi.dirname(val));
          }
        }
      }

      const allowedRoots = [
        this.pathApi.join(dataDir, 'models'),
        this.pathApi.join(dataDir, 'packs'),
      ];

      for (const candidate of candidateWeightPaths) {
        const resolved = this.pathApi.resolve(candidate);
        const isSafe = allowedRoots.some((root) =>
          isSubpathStrictlyInside(root, resolved, this.platform),
        );
        if (!isSafe) {
          return {
            ok: false,
            removedConfigFiles,
            removedDataDirs,
            error: `Refusing to delete weight path outside ${dataDir}/models or ${dataDir}/packs: ${resolved}`,
          };
        }
        if (await this.fileExistsImpl(resolved)) {
          await this.rmImpl(resolved, { recursive: true, force: true });
          removedDataDirs.push(resolved);
        }
      }
    }

    return { ok: true, removedConfigFiles, removedDataDirs };
  }
}
