import { randomUUID } from 'node:crypto';
import type { ShipPolicy } from '@agentmesh/shared';
import type { ProjectStore } from '../projects/project-store.js';
import type { RepoStore } from '../repos/repo-service.js';
import {
  RepoNotFoundError,
  SessionNotFoundError,
} from '../sessions/session-orchestrator.js';
import type {
  ExecuteAutopilotInput,
  SendMessageResult,
} from '../sessions/session-orchestrator.js';
import type { SessionDto, SessionStore } from '../sessions/session-store.js';
import { parseMilestoneMarkdown } from './issue-parser.js';
import type { GitHubIssueItem, ParsedMilestoneTask } from './issue-parser.js';

export interface BatchIssueInput {
  number: number;
  title: string;
  body?: string;
  labels?: string[];
  milestone?: string | null;
  htmlUrl?: string;
}

export interface BatchCommonOptions {
  projectId?: string | null;
  parentSessionId?: string | null;
  batchTitle?: string;
  routingOverride?: string | null;
  shipPolicy?: Partial<ShipPolicy> | null;
  homelabContextEnabled?: boolean;
  computerUse?: boolean;
  autoStart?: boolean;
  maxConcurrency?: number;
  promptPrefix?: string;
}

export interface IssuesBatchInput extends BatchCommonOptions {
  mode: 'issues';
  issues: BatchIssueInput[];
}

export interface MilestoneMarkdownBatchInput extends BatchCommonOptions {
  mode: 'milestone_markdown';
  markdown?: string;
  tasks?: ParsedMilestoneTask[];
  includeCompleted?: boolean;
}

export type BatchDispatchInput = IssuesBatchInput | MilestoneMarkdownBatchInput;

export interface BatchDispatchResult {
  batchId: string;
  parentSessionId: string;
  sessions: SessionDto[];
}

export interface BatchSessionOrchestrator {
  executeInAutopilot(
    sessionId: string,
    input?: ExecuteAutopilotInput,
  ): Promise<SendMessageResult>;
  waitForSessionIdle?(sessionId: string): Promise<void>;
}

export interface BatchDispatcherOptions {
  sessionStore: SessionStore;
  repoStore: RepoStore;
  projectStore?: ProjectStore;
  sessionOrchestrator: BatchSessionOrchestrator;
  defaultMaxConcurrency?: number;
}

export class EmptyBatchError extends Error {
  readonly statusCode = 400;
  constructor(message = 'Batch request produced zero actionable work items') {
    super(message);
    this.name = 'EmptyBatchError';
  }
}

interface NormalizedWorkItem {
  kind: 'issue' | 'milestone_task';
  issueNumber?: number;
  key: string;
  title: string;
  specMarkdown: string;
}

function slugifySegment(input: string, maxLength = 36): string {
  const slug = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength)
    .replace(/-+$/, '');
  return slug;
}

function buildIssueSpecMarkdown(issue: BatchIssueInput): string {
  const lines: string[] = [`# Issue #${issue.number}: ${issue.title.trim()}`];
  const meta: string[] = [];
  if (issue.htmlUrl) meta.push(`- **URL:** ${issue.htmlUrl}`);
  if (issue.milestone) meta.push(`- **Milestone:** ${issue.milestone}`);
  if (issue.labels && issue.labels.length > 0) {
    meta.push(`- **Labels:** ${issue.labels.join(', ')}`);
  }
  if (meta.length > 0) {
    lines.push('', ...meta);
  }
  const body = issue.body?.trim();
  if (body) {
    lines.push('', '## Description', '', body);
  }
  return lines.join('\n');
}

function buildMilestoneTaskSpecMarkdown(task: ParsedMilestoneTask): string {
  const lines: string[] = [`# ${task.key}: ${task.title.trim()}`];
  const body = task.body.trim();
  if (body) {
    lines.push('', '## Task Details', '', body);
  }
  return lines.join('\n');
}

function buildBatchPlanMarkdown(
  batchId: string,
  mode: BatchDispatchInput['mode'],
  children: Array<{ session: SessionDto; key: string }>,
): string {
  const lines = [
    `# Batch Run ${batchId}`,
    '',
    `- **Mode:** ${mode}`,
    `- **Child Sessions:** ${children.length}`,
    '',
    '## Spawned Sessions',
    '',
  ];
  for (const child of children) {
    lines.push(
      `- **${child.key}** — ${child.session.title} (\`${child.session.branchName ?? 'n/a'}\`, session \`${child.session.id}\`)`,
    );
  }
  return lines.join('\n');
}

export class BatchDispatcher {
  private readonly defaultMaxConcurrency: number;
  private readonly activeBatches = new Map<string, Promise<void>>();

  constructor(private readonly deps: BatchDispatcherOptions) {
    this.defaultMaxConcurrency = Math.max(1, deps.defaultMaxConcurrency ?? 4);
  }

  /**
   * Spawns parallel isolated child sessions for either selected GitHub issues
   * or parsed Milestone Markdown tasks, pre-populates each child's `spec.md`,
   * and optionally fans out execution with bounded concurrency.
   */
  async dispatchBatch(
    repoId: string,
    input: BatchDispatchInput,
  ): Promise<BatchDispatchResult> {
    const repo = await this.deps.repoStore.getById(repoId);
    if (!repo) {
      throw new RepoNotFoundError(repoId);
    }

    const workItems = this.normalizeWorkItems(input);
    if (workItems.length === 0) {
      throw new EmptyBatchError(
        input.mode === 'issues'
          ? 'At least one GitHub issue must be provided'
          : 'Milestone Markdown did not contain any actionable tasks',
      );
    }

    const project =
      input.projectId && this.deps.projectStore
        ? await this.deps.projectStore.getById(input.projectId)
        : null;

    const batchId = `batch-${randomUUID().slice(0, 8)}`;
    const autoStart = input.autoStart ?? true;
    const maxConcurrency = Math.max(
      1,
      Math.min(workItems.length, input.maxConcurrency ?? this.defaultMaxConcurrency),
    );
    const effectiveRoutingOverride =
      input.routingOverride !== undefined
        ? input.routingOverride
        : project?.defaultRoutingPreset ?? repo.defaultRoutingPreset ?? null;
    const homelabContextEnabled = input.homelabContextEnabled ?? false;
    const computerUse = input.computerUse ?? false;
    const shipPolicy = input.shipPolicy ?? null;

    // Resolve or create the lightweight parent tracking session
    let parentSession: SessionDto;
    if (input.parentSessionId) {
      const existingParent = await this.deps.sessionStore.getById(input.parentSessionId);
      if (!existingParent) {
        throw new SessionNotFoundError(input.parentSessionId);
      }
      parentSession = existingParent;
    } else {
      const defaultTitle =
        input.mode === 'issues'
          ? `Batch: ${workItems.length} GitHub issue${workItems.length === 1 ? '' : 's'}`
          : `Batch: ${workItems.length} milestone task${workItems.length === 1 ? '' : 's'}`;
      parentSession = await this.deps.sessionStore.create({
        projectId: input.projectId ?? null,
        repoId: repo.id,
        parentSessionId: null,
        title: input.batchTitle?.trim() || defaultTitle,
        mode: 'autopilot',
        phase: 'triage',
        status: 'idle',
        routingOverride: effectiveRoutingOverride,
        branchName: null,
        worktreePath: null,
        homelabContextEnabled,
        computerUse,
        shipPolicy,
      });
    }

    // Spawn N child sessions with guaranteed-unique branches, worktree paths, and spec.md artifacts
    const usedBranches = new Set<string>();
    const spawned: Array<{ session: SessionDto; item: NormalizedWorkItem }> = [];

    for (const item of workItems) {
      const childId = randomUUID();
      const shortId = childId.slice(0, 8);
      const branchName = this.allocateUniqueBranchName(item, shortId, usedBranches);
      const worktreePath = `/workspaces/sessions/${childId}`;
      const childTitle =
        item.kind === 'issue'
          ? `#${item.issueNumber} ${item.title}`
          : `${item.key}: ${item.title}`;

      const childSession = await this.deps.sessionStore.create({
        id: childId,
        projectId: input.projectId ?? parentSession.projectId ?? null,
        repoId: repo.id,
        parentSessionId: parentSession.id,
        title: childTitle.slice(0, 200),
        mode: 'autopilot',
        phase: 'implement',
        status: 'idle',
        routingOverride: effectiveRoutingOverride,
        branchName,
        worktreePath,
        homelabContextEnabled,
        computerUse,
        shipPolicy,
      });

      await this.deps.sessionStore.upsertArtifact(childSession.id, 'spec.md', {
        kind: 'spec',
        content: item.specMarkdown,
      });

      spawned.push({ session: childSession, item });
    }

    await this.deps.sessionStore.upsertArtifact(parentSession.id, 'plan.md', {
      kind: 'plan',
      content: buildBatchPlanMarkdown(
        batchId,
        input.mode,
        spawned.map(({ session, item }) => ({ session, key: item.key })),
      ),
    });

    if (!autoStart) {
      return {
        batchId,
        parentSessionId: parentSession.id,
        sessions: spawned.map((entry) => entry.session),
      };
    }

    // Mark overflow sessions beyond initial concurrency window as queued
    const sessionsById = new Map<string, SessionDto>();
    for (let idx = 0; idx < spawned.length; idx += 1) {
      const entry = spawned[idx]!;
      if (idx >= maxConcurrency) {
        const queued =
          (await this.deps.sessionStore.update(entry.session.id, { status: 'queued' })) ??
          entry.session;
        sessionsById.set(entry.session.id, queued);
      } else {
        sessionsById.set(entry.session.id, entry.session);
      }
    }

    const autopilotOptionsFor = (item: NormalizedWorkItem): ExecuteAutopilotInput => ({
      routingOverride: effectiveRoutingOverride,
      prompt: input.promptPrefix?.trim()
        ? `${input.promptPrefix.trim()}\n\nImplement ${item.key}: ${item.title}`
        : `Implement ${item.key}: ${item.title}`,
    });

    // Immediately dispatch up to `maxConcurrency` initial sessions so callers
    // observe active sessions right away without waiting for long-running turns.
    const initialSlice = spawned.slice(0, maxConcurrency);
    const remainingQueue = spawned.slice(maxConcurrency);

    const startedInitialIds: string[] = [];
    for (const entry of initialSlice) {
      try {
        const dispatched = await this.deps.sessionOrchestrator.executeInAutopilot(
          entry.session.id,
          autopilotOptionsFor(entry.item),
        );
        sessionsById.set(entry.session.id, dispatched.session);
        startedInitialIds.push(entry.session.id);
      } catch {
        const errored =
          (await this.deps.sessionStore.update(entry.session.id, { status: 'error' })) ??
          entry.session;
        sessionsById.set(entry.session.id, errored);
      }
    }

    // Drain active turns + remaining queued work in a bounded background worker pool
    const batchPromise = this.drainBoundedQueue(
      startedInitialIds,
      remainingQueue,
      autopilotOptionsFor,
    ).finally(() => {
      if (this.activeBatches.get(batchId) === batchPromise) {
        this.activeBatches.delete(batchId);
      }
    });
    this.activeBatches.set(batchId, batchPromise);

    return {
      batchId,
      parentSessionId: parentSession.id,
      sessions: spawned.map((entry) => sessionsById.get(entry.session.id) ?? entry.session),
    };
  }

  /**
   * Awaits completion of a specific batch's bounded dispatch queue, or all active batches.
   */
  async waitForBatchIdle(batchId?: string): Promise<void> {
    if (batchId) {
      const pending = this.activeBatches.get(batchId);
      if (pending) {
        await pending;
      }
      return;
    }
    await Promise.all(Array.from(this.activeBatches.values()));
  }

  private async drainBoundedQueue(
    activeInitialIds: readonly string[],
    remainingQueue: Array<{ session: SessionDto; item: NormalizedWorkItem }>,
    autopilotOptionsFor: (item: NormalizedWorkItem) => ExecuteAutopilotInput,
  ): Promise<void> {
    let nextIdx = 0;

    const worker = async (initialSessionId: string): Promise<void> => {
      let currentSessionId: string | null = initialSessionId;

      while (currentSessionId) {
        try {
          if (this.deps.sessionOrchestrator.waitForSessionIdle) {
            await this.deps.sessionOrchestrator.waitForSessionIdle(currentSessionId);
          }
        } catch {
          // Keep draining remaining queued sessions even if one session fails
        }

        const nextEntry = remainingQueue[nextIdx];
        nextIdx += 1;
        if (!nextEntry) {
          currentSessionId = null;
          break;
        }

        try {
          await this.deps.sessionOrchestrator.executeInAutopilot(
            nextEntry.session.id,
            autopilotOptionsFor(nextEntry.item),
          );
          currentSessionId = nextEntry.session.id;
        } catch {
          await this.deps.sessionStore.update(nextEntry.session.id, { status: 'error' });
          currentSessionId = nextEntry.session.id;
        }
      }
    };

    if (activeInitialIds.length === 0 && remainingQueue.length > 0) {
      for (const entry of remainingQueue) {
        try {
          await this.deps.sessionOrchestrator.executeInAutopilot(
            entry.session.id,
            autopilotOptionsFor(entry.item),
          );
          if (this.deps.sessionOrchestrator.waitForSessionIdle) {
            await this.deps.sessionOrchestrator.waitForSessionIdle(entry.session.id);
          }
        } catch {
          await this.deps.sessionStore.update(entry.session.id, { status: 'error' });
        }
      }
      return;
    }

    await Promise.all(activeInitialIds.map((id) => worker(id)));
  }

  private normalizeWorkItems(input: BatchDispatchInput): NormalizedWorkItem[] {
    if (input.mode === 'issues') {
      return input.issues.map((issue) => ({
        kind: 'issue',
        issueNumber: issue.number,
        key: `issue-${issue.number}`,
        title: issue.title.trim(),
        specMarkdown: buildIssueSpecMarkdown(issue),
      }));
    }

    const tasks =
      input.tasks && input.tasks.length > 0
        ? input.tasks
        : input.markdown
          ? parseMilestoneMarkdown(input.markdown, {
              includeCompleted: input.includeCompleted,
            })
          : [];

    return tasks.map((task) => ({
      kind: 'milestone_task',
      key: task.key.trim() || 'task',
      title: task.title.trim(),
      specMarkdown: buildMilestoneTaskSpecMarkdown(task),
    }));
  }

  private allocateUniqueBranchName(
    item: NormalizedWorkItem,
    shortId: string,
    usedBranches: Set<string>,
  ): string {
    let base: string;
    if (item.kind === 'issue' && item.issueNumber !== undefined) {
      const slug = slugifySegment(item.title, 32) || shortId;
      base = `mesh/issue-${item.issueNumber}-${slug}`;
    } else {
      const slug = slugifySegment(`${item.key}-${item.title}`, 24);
      base = slug ? `mesh/batch-${shortId}-${slug}` : `mesh/batch-${shortId}`;
    }

    if (!usedBranches.has(base)) {
      usedBranches.add(base);
      return base;
    }

    let suffix = 2;
    let candidate = `${base}-${shortId}`;
    while (usedBranches.has(candidate)) {
      candidate = `${base}-${shortId}-${suffix}`;
      suffix += 1;
    }
    usedBranches.add(candidate);
    return candidate;
  }
}

export type { GitHubIssueItem, ParsedMilestoneTask };
