-- AgentMesh Primary Dashboard & Analytics v1
-- Adds billing tier (`cost_tier`), structured failure/fallback tracking,
-- phase timing & session activity heartbeats (preventing false stalled flags),
-- and composite date indexes for 7d/30d/90d Analytics queries.
-- Idempotent and safe to re-run.

-- 1. Billing tier on provider_accounts
ALTER TABLE "provider_accounts"
  ADD COLUMN IF NOT EXISTS "cost_tier" TEXT NOT NULL DEFAULT 'metered';

-- Backfill existing provider accounts conservatively
UPDATE "provider_accounts"
SET "cost_tier" = 'local'
WHERE "cost_tier" = 'metered'
  AND (
    "kind" = 'strata'
    OR (
      "base_url" IS NOT NULL
      AND "base_url" ~* '^https?://(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.|100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.|\[\:\:1\]|[^/:]+\.(local|internal|svc|cluster\.local|ts\.net)(:|/|$))'
    )
  );

UPDATE "provider_accounts"
SET "cost_tier" = 'subscription'
WHERE "cost_tier" = 'metered'
  AND "kind" = 'cli'
  AND ("base_url" IS NULL OR btrim("base_url") = '');

-- 2. Structured failure/fallback tracking on usage_ledger
ALTER TABLE "usage_ledger"
  ADD COLUMN IF NOT EXISTS "failure_reason" TEXT,
  ADD COLUMN IF NOT EXISTS "is_failover" BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS "fallback_from_provider_id" TEXT,
  ADD COLUMN IF NOT EXISTS "runner_id" TEXT;

UPDATE "usage_ledger"
SET "failure_reason" = CASE
  WHEN "outcome" = '429_quota' THEN 'rate_limit'
  WHEN "outcome" = '503_failover' THEN 'crash'
  WHEN "outcome" = 'error' THEN 'crash'
  ELSE "failure_reason"
END
WHERE "failure_reason" IS NULL
  AND "outcome" IN ('429_quota', '503_failover', 'error');

UPDATE "usage_ledger"
SET "is_failover" = TRUE
WHERE "is_failover" = FALSE
  AND "outcome" IN ('429_quota', '503_failover');

-- 3. Phase timing & heartbeat-backed activity timestamp on sessions
ALTER TABLE "sessions"
  ADD COLUMN IF NOT EXISTS "phase_entered_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ADD COLUMN IF NOT EXISTS "last_activity_at" TIMESTAMPTZ NOT NULL DEFAULT NOW();

UPDATE "sessions"
SET
  "phase_entered_at" = COALESCE("updated_at", "created_at", NOW()),
  "last_activity_at" = COALESCE("updated_at", "created_at", NOW())
WHERE "phase_entered_at" IS NOT NULL
  AND "last_activity_at" IS NOT NULL
  AND "updated_at" < "phase_entered_at";

-- 4. Append-only session phase/status transition events
CREATE TABLE IF NOT EXISTS "session_phase_events" (
  "id" TEXT PRIMARY KEY,
  "session_id" TEXT NOT NULL REFERENCES "sessions"("id") ON DELETE CASCADE,
  "phase" TEXT NOT NULL,
  "status" TEXT NOT NULL,
  "entered_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "exited_at" TIMESTAMPTZ,
  "duration_ms" INTEGER
);

-- 5. Composite indexes for 7d/30d/90d Analytics & Action Queue responsiveness
CREATE INDEX IF NOT EXISTS "idx_usage_ledger_created_at"
  ON "usage_ledger" ("created_at");

CREATE INDEX IF NOT EXISTS "idx_usage_ledger_phase_created"
  ON "usage_ledger" ("phase", "created_at");

CREATE INDEX IF NOT EXISTS "idx_usage_ledger_session_created"
  ON "usage_ledger" ("session_id", "created_at");

CREATE INDEX IF NOT EXISTS "idx_sessions_status_last_activity"
  ON "sessions" ("status", "last_activity_at")
  WHERE "archived_at" IS NULL;

CREATE INDEX IF NOT EXISTS "idx_ship_runs_created_at"
  ON "ship_runs" ("created_at");

CREATE INDEX IF NOT EXISTS "idx_ship_runs_status_updated"
  ON "ship_runs" ("status", "updated_at");

CREATE INDEX IF NOT EXISTS "idx_session_phase_events_session_entered"
  ON "session_phase_events" ("session_id", "entered_at");

CREATE INDEX IF NOT EXISTS "idx_session_phase_events_entered_at"
  ON "session_phase_events" ("entered_at");
