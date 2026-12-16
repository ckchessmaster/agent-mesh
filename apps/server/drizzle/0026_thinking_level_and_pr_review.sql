-- Feature 1: optional provider-scoped thinking / reasoning effort.
ALTER TABLE "provider_accounts" ADD COLUMN IF NOT EXISTS "thinking_level" text;

-- Feature 2: attached read-only PR review sessions spawned by the Ship lifecycle.
ALTER TABLE "sessions" ADD COLUMN IF NOT EXISTS "session_kind" text NOT NULL DEFAULT 'standard';

ALTER TABLE "ship_runs" ADD COLUMN IF NOT EXISTS "review_session_id" text REFERENCES "sessions"("id") ON DELETE SET NULL;
ALTER TABLE "ship_runs" ADD COLUMN IF NOT EXISTS "review_fix_attempts" integer NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS "idx_sessions_session_kind" ON "sessions" ("session_kind");
CREATE INDEX IF NOT EXISTS "idx_ship_runs_review_session_id" ON "ship_runs" ("review_session_id");