-- Specific runner targeting for projects and sessions.
--
-- `preferred_runner` holds one of:
--   NULL              -> Auto (existing priority / load / label routing)
--   'role:pooled'     -> any online runner with role === 'pooled'
--   'runner:<runnerId>' -> that exact runner (hard pin, no fallback)
--
-- `sessions.last_runner_id` records the runner that most recently ran a turn so the
-- UI can warn about worktree locality when a target changes. It is deliberately
-- persisted rather than kept only in the hub's in-memory sessionRunnerMap, which
-- resets on control-plane restart.
--
-- Idempotent and safe to re-run.

ALTER TABLE "projects"
  ADD COLUMN IF NOT EXISTS "preferred_runner" TEXT;

ALTER TABLE "sessions"
  ADD COLUMN IF NOT EXISTS "preferred_runner" TEXT,
  ADD COLUMN IF NOT EXISTS "last_runner_id" TEXT;

-- Normalize blank values to NULL so "Auto" has exactly one representation.
UPDATE "projects" SET "preferred_runner" = NULL WHERE btrim("preferred_runner") = '';
UPDATE "sessions" SET "preferred_runner" = NULL WHERE btrim("preferred_runner") = '';
UPDATE "sessions" SET "last_runner_id" = NULL WHERE btrim("last_runner_id") = '';