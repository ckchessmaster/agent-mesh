ALTER TABLE "security_findings"
  ADD COLUMN IF NOT EXISTS "resolved_at" timestamp with time zone;

ALTER TABLE "security_findings"
  ADD COLUMN IF NOT EXISTS "resolved_reason" text
  CHECK ("resolved_reason" IS NULL OR "resolved_reason" IN ('scan', 'manual'));

CREATE INDEX IF NOT EXISTS "idx_security_findings_session_status"
  ON "security_findings" ("session_id", "status")
  WHERE "session_id" IS NOT NULL;
