-- Add structured visual artifact + headless capture telemetry to benchmark cells.
ALTER TABLE "benchmark_cells" ADD COLUMN IF NOT EXISTS "artifact_json" jsonb;
