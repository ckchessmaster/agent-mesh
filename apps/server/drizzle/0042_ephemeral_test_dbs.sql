ALTER TABLE projects
  ADD COLUMN IF NOT EXISTS ephemeral_db_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS ephemeral_db_env_var text NOT NULL DEFAULT 'TEST_DATABASE_URL';

CREATE TABLE IF NOT EXISTS ephemeral_db_leases (
  id text PRIMARY KEY,
  db_name text NOT NULL UNIQUE,
  role_name text NOT NULL UNIQUE,
  session_id text REFERENCES sessions(id) ON DELETE SET NULL,
  project_id text REFERENCES projects(id) ON DELETE SET NULL,
  runner_id text,
  endpoint_type text NOT NULL CHECK (endpoint_type IN ('in_cluster', 'lan')),
  template_name text,
  status text NOT NULL CHECK (status IN ('active', 'dropping', 'dropped', 'drop_failed')),
  last_error text,
  drop_attempts integer NOT NULL DEFAULT 0,
  last_used_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  dropped_at timestamptz
);

CREATE INDEX IF NOT EXISTS idx_ephemeral_db_leases_status_expires
  ON ephemeral_db_leases (status, expires_at);

CREATE INDEX IF NOT EXISTS idx_ephemeral_db_leases_session_id
  ON ephemeral_db_leases (session_id);

CREATE INDEX IF NOT EXISTS idx_ephemeral_db_leases_project_status
  ON ephemeral_db_leases (project_id, status);
