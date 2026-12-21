ALTER TABLE "projects" ADD COLUMN IF NOT EXISTS "security_scan_enabled" boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS "security_scans" (
  "id" text PRIMARY KEY NOT NULL,
  "project_id" text NOT NULL REFERENCES "projects"("id") ON DELETE CASCADE,
  "repo_id" text REFERENCES "repos"("id") ON DELETE CASCADE,
  "runner_id" text,
  "trigger_type" text NOT NULL CHECK ("trigger_type" IN ('scheduled', 'manual')),
  "status" text NOT NULL CHECK ("status" IN ('queued', 'running', 'completed', 'failed')),
  "commit_sha" text,
  "scanner" text NOT NULL DEFAULT 'trivy',
  "scanner_version" text,
  "summary_json" jsonb,
  "error_message" text,
  "started_at" timestamp with time zone,
  "completed_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE INDEX IF NOT EXISTS "idx_security_scans_project_created"
  ON "security_scans" ("project_id", "created_at" DESC);
CREATE INDEX IF NOT EXISTS "idx_security_scans_status"
  ON "security_scans" ("status");

CREATE TABLE IF NOT EXISTS "security_findings" (
  "id" text PRIMARY KEY NOT NULL,
  "project_id" text NOT NULL REFERENCES "projects"("id") ON DELETE CASCADE,
  "repo_id" text REFERENCES "repos"("id") ON DELETE CASCADE,
  "fingerprint" text NOT NULL,
  "category" text NOT NULL CHECK ("category" IN ('vuln', 'secret', 'misconfig')),
  "severity" text NOT NULL CHECK ("severity" IN ('critical', 'high', 'medium', 'low', 'unknown')),
  "status" text NOT NULL DEFAULT 'open' CHECK ("status" IN ('open', 'in_progress', 'ignored', 'resolved')),
  "rule_id" text NOT NULL,
  "title" text NOT NULL,
  "description" text,
  "file_path" text,
  "start_line" integer,
  "package_name" text,
  "installed_ver" text,
  "fixed_ver" text,
  "redacted_snippet" text,
  "last_scan_id" text REFERENCES "security_scans"("id") ON DELETE SET NULL,
  "session_id" text,
  "first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
  "last_seen_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS "uq_security_findings_project_fingerprint"
  ON "security_findings" ("project_id", "fingerprint");
CREATE INDEX IF NOT EXISTS "idx_security_findings_project_status_severity"
  ON "security_findings" ("project_id", "status", "severity");
CREATE INDEX IF NOT EXISTS "idx_security_findings_project_repo"
  ON "security_findings" ("project_id", "repo_id");
