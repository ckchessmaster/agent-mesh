-- AgentMesh v3 Global GitHub PATs Migration
-- Idempotent DDL for K8s startup safety.

CREATE TABLE IF NOT EXISTS github_pats (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  encrypted_token TEXT NOT NULL,
  is_default BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_github_pats_single_default
  ON github_pats (is_default)
  WHERE is_default = TRUE;

ALTER TABLE repos
  ADD COLUMN IF NOT EXISTS github_pat_id TEXT REFERENCES github_pats(id) ON DELETE SET NULL;

ALTER TABLE repos
  ADD COLUMN IF NOT EXISTS github_pat_mode TEXT NOT NULL DEFAULT 'default';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_repos_github_pat_mode'
  ) THEN
    ALTER TABLE repos
      ADD CONSTRAINT chk_repos_github_pat_mode
      CHECK (github_pat_mode IN ('default', 'specific', 'none'));
  END IF;
END $$;

-- Migrate any existing per-repo encrypted_github_pat rows into named global PATs.
INSERT INTO github_pats (id, name, encrypted_token, is_default, created_at, updated_at)
SELECT
  'migrated-' || r.id,
  'Migrated (' || r.slug || ')',
  r.encrypted_github_pat,
  FALSE,
  r.created_at,
  NOW()
FROM repos r
WHERE r.encrypted_github_pat IS NOT NULL
  AND r.github_pat_id IS NULL
ON CONFLICT DO NOTHING;

UPDATE repos r
SET
  github_pat_id = 'migrated-' || r.id,
  github_pat_mode = 'specific',
  encrypted_github_pat = NULL,
  updated_at = NOW()
WHERE r.encrypted_github_pat IS NOT NULL
  AND r.github_pat_id IS NULL
  AND EXISTS (
    SELECT 1 FROM github_pats p WHERE p.id = 'migrated-' || r.id
  );
