-- Add structured CI/CD pipeline stage telemetry to ship_runs.
ALTER TABLE "ship_runs" ADD COLUMN IF NOT EXISTS "pipeline_details" jsonb;
