ALTER TABLE "projects" ADD COLUMN IF NOT EXISTS "required_labels" jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE "projects" ADD COLUMN IF NOT EXISTS "use_worktrees" boolean NOT NULL DEFAULT true;
