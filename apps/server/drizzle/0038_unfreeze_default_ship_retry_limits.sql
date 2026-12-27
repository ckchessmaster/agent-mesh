-- Unfreeze legacy hardcoded default ship retry limits.
-- Pre-v3.29.3, ShipRunner.startShip() persisted the full effective policy into
-- sessions.ship_policy, freezing the hardcoded defaults maxCiFixAttempts = 3
-- and maxReviewFixAttempts = 2 so global Settings overrides never applied.
-- Strip only the legacy default values; intentional non-default per-session
-- API overrides (e.g. maxCiFixAttempts: 5, maxReviewFixAttempts: 0 or 4) are
-- preserved. Idempotent and safe to re-run.

UPDATE "sessions"
SET "ship_policy" = "ship_policy" - 'maxCiFixAttempts'
WHERE "ship_policy" IS NOT NULL
  AND jsonb_typeof("ship_policy") = 'object'
  AND "ship_policy"->'maxCiFixAttempts' = '3'::jsonb;

UPDATE "sessions"
SET "ship_policy" = "ship_policy" - 'maxReviewFixAttempts'
WHERE "ship_policy" IS NOT NULL
  AND jsonb_typeof("ship_policy") = 'object'
  AND "ship_policy"->'maxReviewFixAttempts' = '2'::jsonb;