import { ShipPolicySchema } from '@agentmesh/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  EmptyBatchError,
  GitHubApiError,
  InvalidCloneUrlError,
  fetchGitHubIssues,
} from '../batch/index.js';
import type { BatchDispatcher } from '../batch/index.js';
import type { RepoStore } from '../repos/repo-service.js';
import {
  RepoNotFoundError,
  SessionNotFoundError,
} from '../sessions/session-orchestrator.js';

const ListIssuesQuerySchema = z.object({
  milestone: z.string().min(1).optional(),
  label: z.string().min(1).optional(),
  state: z.enum(['open', 'closed', 'all']).default('open'),
  perPage: z.coerce.number().int().min(1).max(100).optional(),
  page: z.coerce.number().int().min(1).optional(),
});

const BatchIssueInputSchema = z.object({
  number: z.number().int().positive(),
  title: z.string().min(1).max(300),
  body: z.string().optional(),
  labels: z.array(z.string()).optional(),
  milestone: z.string().nullable().optional(),
  htmlUrl: z.string().optional(),
});

const ParsedMilestoneTaskSchema = z.object({
  key: z.string().min(1).max(100),
  title: z.string().min(1).max(300),
  body: z.string(),
});

const BatchCommonFieldsSchema = z.object({
  projectId: z.string().min(1).nullable().optional(),
  parentSessionId: z.string().min(1).nullable().optional(),
  batchTitle: z.string().min(1).max(200).optional(),
  routingOverride: z.string().min(1).nullable().optional(),
  shipPolicy: ShipPolicySchema.partial().nullable().optional(),
  homelabContextEnabled: z.boolean().optional(),
  computerUse: z.boolean().optional(),
  autoStart: z.boolean().default(true),
  maxConcurrency: z.number().int().min(1).max(32).optional(),
  promptPrefix: z.string().optional(),
});

const IssuesBatchBodySchema = BatchCommonFieldsSchema.extend({
  mode: z.literal('issues'),
  issues: z.array(BatchIssueInputSchema).min(1),
});

const MilestoneMarkdownBatchBodySchema = BatchCommonFieldsSchema.extend({
  mode: z.literal('milestone_markdown'),
  markdown: z.string().min(1).optional(),
  milestoneMarkdown: z.string().min(1).optional(),
  tasks: z.array(ParsedMilestoneTaskSchema).min(1).optional(),
  includeCompleted: z.boolean().optional(),
});

export const CreateBatchSessionsBodySchema = z
  .discriminatedUnion('mode', [
    IssuesBatchBodySchema,
    MilestoneMarkdownBatchBodySchema,
  ])
  .superRefine((data, ctx) => {
    if (
      data.mode === 'milestone_markdown' &&
      !data.markdown &&
      !data.milestoneMarkdown &&
      (!data.tasks || data.tasks.length === 0)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['markdown'],
        message: 'Either markdown or a non-empty tasks array is required',
      });
    }
  });

export type CreateBatchSessionsBody = z.infer<typeof CreateBatchSessionsBodySchema>;

export interface BatchRoutesDeps {
  batchDispatcher: BatchDispatcher;
  repoStore: RepoStore;
  masterKey?: Buffer;
  fetchFn?: typeof fetch;
  githubApiBaseUrl?: string;
}

export function registerBatchRoutes(app: FastifyInstance, deps: BatchRoutesDeps): void {
  app.get<{ Params: { repoId: string } }>(
    '/api/repos/:repoId/issues',
    async (request, reply) => {
      const repo = await deps.repoStore.getById(request.params.repoId);
      if (!repo) {
        return reply.code(404).send({
          error: 'not_found',
          message: `Repository "${request.params.repoId}" not found`,
        });
      }

      const query = ListIssuesQuerySchema.parse(request.query ?? {});
      const pat = await deps.repoStore.getDecryptedGithubPat(repo.id);

      try {
        const issues = await fetchGitHubIssues({
          cloneUrl: repo.cloneUrl,
          pat,
          milestone: query.milestone,
          label: query.label,
          state: query.state,
          perPage: query.perPage,
          page: query.page,
          apiBaseUrl: deps.githubApiBaseUrl,
          fetchFn: deps.fetchFn,
        });
        return { issues };
      } catch (err) {
        if (err instanceof InvalidCloneUrlError) {
          return reply.code(400).send({
            error: 'invalid_clone_url',
            message: err.message,
          });
        }
        if (err instanceof GitHubApiError) {
          return reply.code(502).send({
            error: 'github_api_error',
            upstreamStatus: err.httpStatus,
            message: err.message,
          });
        }
        throw err;
      }
    },
  );

  app.post<{ Params: { repoId: string } }>(
    '/api/repos/:repoId/batch-sessions',
    async (request, reply) => {
      const parsed = CreateBatchSessionsBodySchema.parse(request.body);
      const normalized =
        parsed.mode === 'milestone_markdown'
          ? {
              ...parsed,
              markdown: parsed.markdown ?? parsed.milestoneMarkdown,
            }
          : parsed;
      try {
        const result = await deps.batchDispatcher.dispatchBatch(
          request.params.repoId,
          normalized,
        );
        return reply.code(201).send(result);
      } catch (err) {
        if (err instanceof RepoNotFoundError || err instanceof SessionNotFoundError) {
          return reply.code(404).send({
            error: 'not_found',
            message: err.message,
          });
        }
        if (err instanceof EmptyBatchError) {
          return reply.code(400).send({
            error: 'empty_batch',
            message: err.message,
          });
        }
        throw err;
      }
    },
  );
}
