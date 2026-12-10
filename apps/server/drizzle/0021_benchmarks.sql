-- Benchmarks subsystem: suites, runs, cells, and hidden session linkage.
ALTER TABLE "sessions" ADD COLUMN IF NOT EXISTS "benchmark_cell_id" text;
CREATE INDEX IF NOT EXISTS "idx_sessions_benchmark_cell_id" ON "sessions" ("benchmark_cell_id");

CREATE TABLE IF NOT EXISTS "benchmark_suites" (
  "id" text PRIMARY KEY NOT NULL,
  "name" text NOT NULL,
  "description" text DEFAULT '' NOT NULL,
  "mode" text NOT NULL,
  "targets_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "config_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "judge_config_json" jsonb,
  "tags" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
CREATE INDEX IF NOT EXISTS "idx_benchmark_suites_mode" ON "benchmark_suites" ("mode");

CREATE TABLE IF NOT EXISTS "benchmark_runs" (
  "id" text PRIMARY KEY NOT NULL,
  "suite_id" text REFERENCES "benchmark_suites"("id") ON DELETE SET NULL,
  "name" text NOT NULL,
  "mode" text NOT NULL,
  "status" text DEFAULT 'queued' NOT NULL,
  "config_snapshot_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "summary_json" jsonb,
  "winner_cell_id" text,
  "started_at" timestamp with time zone,
  "finished_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
CREATE INDEX IF NOT EXISTS "idx_benchmark_runs_suite_id" ON "benchmark_runs" ("suite_id");
CREATE INDEX IF NOT EXISTS "idx_benchmark_runs_status" ON "benchmark_runs" ("status");
CREATE INDEX IF NOT EXISTS "idx_benchmark_runs_created_at" ON "benchmark_runs" ("created_at");

CREATE TABLE IF NOT EXISTS "benchmark_cells" (
  "id" text PRIMARY KEY NOT NULL,
  "run_id" text NOT NULL REFERENCES "benchmark_runs"("id") ON DELETE CASCADE,
  "target_id" text NOT NULL,
  "target_label" text NOT NULL,
  "provider_id" text NOT NULL,
  "model_id" text NOT NULL,
  "strata_runner_id" text,
  "strata_instance_id" text,
  "strata_preset" text,
  "prompt_id" text NOT NULL,
  "prompt_label" text NOT NULL,
  "context_length" integer DEFAULT 0 NOT NULL,
  "repeat_index" integer DEFAULT 0 NOT NULL,
  "status" text DEFAULT 'queued' NOT NULL,
  "session_id" text REFERENCES "sessions"("id") ON DELETE SET NULL,
  "output_text" text,
  "diff_summary_json" jsonb,
  "verify_output_json" jsonb,
  "metrics_json" jsonb,
  "judge_result_json" jsonb,
  "human_review_json" jsonb,
  "error" text,
  "started_at" timestamp with time zone,
  "finished_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
CREATE INDEX IF NOT EXISTS "idx_benchmark_cells_run_id" ON "benchmark_cells" ("run_id");
CREATE INDEX IF NOT EXISTS "idx_benchmark_cells_status" ON "benchmark_cells" ("status");
CREATE INDEX IF NOT EXISTS "idx_benchmark_cells_session_id" ON "benchmark_cells" ("session_id");
