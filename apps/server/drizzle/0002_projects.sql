-- AgentMesh v3 Projects Migration
-- Idempotent DDL for K8s startup safety.

-- Preserve any leftover AgentMesh v2 `projects` table (which lacks v3's `slug` column)
-- by renaming it out of the way before creating the v3 `projects` table.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.tables
    WHERE table_schema = current_schema()
      AND table_name = 'projects'
  ) AND NOT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'projects'
      AND column_name = 'slug'
  ) THEN
    IF EXISTS (
      SELECT 1
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = current_schema()
        AND c.relname = 'projects_pkey'
    ) THEN
      ALTER INDEX projects_pkey RENAME TO projects_v2_legacy_pkey;
    END IF;
    IF NOT EXISTS (
      SELECT 1
      FROM information_schema.tables
      WHERE table_schema = current_schema()
        AND table_name = 'projects_v2_legacy'
    ) THEN
      ALTER TABLE projects RENAME TO projects_v2_legacy;
    ELSE
      ALTER TABLE projects RENAME TO projects_v2_legacy_dup;
    END IF;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  icon TEXT NOT NULL DEFAULT 'folder',
  color TEXT NOT NULL DEFAULT '#6366f1',
  instructions TEXT NOT NULL DEFAULT '',
  links JSONB NOT NULL DEFAULT '[]'::jsonb,
  default_routing_preset TEXT,
  homelab_namespaces JSONB NOT NULL DEFAULT '[]'::jsonb,
  pinned BOOLEAN NOT NULL DEFAULT FALSE,
  archived_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS project_repos (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  is_primary BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (project_id, repo_id)
);

CREATE INDEX IF NOT EXISTS idx_project_repos_repo_id ON project_repos (repo_id);

CREATE TABLE IF NOT EXISTS project_files (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  filename TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  storage_key TEXT NOT NULL,
  sha256 TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_project_files_project_id ON project_files (project_id);

CREATE TABLE IF NOT EXISTS project_artifacts (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'custom',
  content TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  source_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_project_artifacts_project_id_name
  ON project_artifacts (project_id, name);

CREATE TABLE IF NOT EXISTS project_env_vars (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  encrypted_value TEXT NOT NULL,
  is_secret BOOLEAN NOT NULL DEFAULT TRUE,
  description TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_project_env_vars_project_id_key
  ON project_env_vars (project_id, key);

-- Update sessions to support optional repo_id, optional project_id, pinning, archiving, and context selection.
ALTER TABLE sessions
  ALTER COLUMN repo_id DROP NOT NULL;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_constraint c
    JOIN pg_class t ON c.conrelid = t.oid
    WHERE t.relname = 'sessions'
      AND c.conname = 'sessions_repo_id_fkey'
      AND c.confdeltype = 'c'
  ) THEN
    ALTER TABLE sessions DROP CONSTRAINT sessions_repo_id_fkey;
    ALTER TABLE sessions
      ADD CONSTRAINT sessions_repo_id_fkey
      FOREIGN KEY (repo_id) REFERENCES repos(id) ON DELETE SET NULL;
  END IF;
END $$;

ALTER TABLE sessions
  ADD COLUMN IF NOT EXISTS project_id TEXT REFERENCES projects(id) ON DELETE SET NULL;

ALTER TABLE sessions
  ADD COLUMN IF NOT EXISTS pinned BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE sessions
  ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ;

ALTER TABLE sessions
  ADD COLUMN IF NOT EXISTS project_context_selection JSONB NOT NULL DEFAULT '{"fileIds":[],"artifactIds":[],"envKeys":[]}'::jsonb;

CREATE INDEX IF NOT EXISTS idx_sessions_project_id ON sessions (project_id);
CREATE INDEX IF NOT EXISTS idx_sessions_archived_at ON sessions (archived_at);

-- Auto-create one Project per existing Repo, link the Repo, and assign its existing sessions.
INSERT INTO projects (
  id,
  slug,
  name,
  description,
  icon,
  color,
  instructions,
  links,
  default_routing_preset,
  homelab_namespaces,
  created_at,
  updated_at
)
SELECT
  'proj-' || r.id,
  r.slug,
  r.name,
  '',
  'folder',
  '#6366f1',
  '',
  '[]'::jsonb,
  r.default_routing_preset,
  r.homelab_namespaces,
  r.created_at,
  NOW()
FROM repos r
WHERE NOT EXISTS (
  SELECT 1 FROM projects p WHERE p.id = 'proj-' || r.id OR p.slug = r.slug
)
ON CONFLICT DO NOTHING;

INSERT INTO project_repos (project_id, repo_id, is_primary, created_at)
SELECT
  'proj-' || r.id,
  r.id,
  TRUE,
  NOW()
FROM repos r
WHERE EXISTS (SELECT 1 FROM projects p WHERE p.id = 'proj-' || r.id)
ON CONFLICT DO NOTHING;

UPDATE sessions s
SET
  project_id = 'proj-' || s.repo_id,
  updated_at = NOW()
WHERE s.project_id IS NULL
  AND s.repo_id IS NOT NULL
  AND EXISTS (SELECT 1 FROM projects p WHERE p.id = 'proj-' || s.repo_id);
