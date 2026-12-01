-- AgentMesh v3 Initial PostgreSQL Schema Migration
-- Idempotent DDL for K8s startup safety.

CREATE TABLE IF NOT EXISTS repos (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  clone_url TEXT NOT NULL,
  default_branch TEXT NOT NULL DEFAULT 'main',
  encrypted_github_pat TEXT,
  default_routing_preset TEXT,
  homelab_namespaces JSONB NOT NULL DEFAULT '[]'::jsonb,
  release_config JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS provider_accounts (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  harness_type TEXT NOT NULL,
  base_url TEXT,
  model_id TEXT NOT NULL,
  encrypted_creds TEXT,
  schedule_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  quota_config_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  health_state TEXT NOT NULL DEFAULT 'healthy',
  cooldown_until TIMESTAMPTZ,
  last_error TEXT,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_provider_accounts_harness_enabled
  ON provider_accounts (harness_type, enabled);

CREATE TABLE IF NOT EXISTS routing_policies (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  is_default BOOLEAN NOT NULL DEFAULT FALSE,
  tiers_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  phase_map_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  escalation_config_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  work_hours_override TEXT NOT NULL DEFAULT 'auto'
    CHECK (work_hours_override IN ('auto', 'force_on', 'force_off')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  parent_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'interactive',
  phase TEXT NOT NULL DEFAULT 'chat',
  status TEXT NOT NULL DEFAULT 'idle',
  routing_override TEXT,
  active_provider_id TEXT REFERENCES provider_accounts(id) ON DELETE SET NULL,
  native_session_map JSONB NOT NULL DEFAULT '{}'::jsonb,
  branch_name TEXT,
  worktree_path TEXT,
  homelab_context_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  ship_policy JSONB,
  queued_prompts JSONB NOT NULL DEFAULT '[]'::jsonb,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_sessions_repo_id ON sessions (repo_id);
CREATE INDEX IF NOT EXISTS idx_sessions_parent_session_id ON sessions (parent_session_id);
CREATE INDEX IF NOT EXISTS idx_sessions_status ON sessions (status);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  attachments JSONB NOT NULL DEFAULT '[]'::jsonb,
  provider_id TEXT,
  model_id TEXT,
  tool_events JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_messages_session_id_created_at
  ON messages (session_id, created_at);

CREATE TABLE IF NOT EXISTS session_artifacts (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'custom',
  content TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_session_artifacts_session_id_name
  ON session_artifacts (session_id, name);

CREATE TABLE IF NOT EXISTS usage_ledger (
  id TEXT PRIMARY KEY,
  session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  provider_id TEXT NOT NULL,
  model_id TEXT NOT NULL,
  phase TEXT NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd DOUBLE PRECISION NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  outcome TEXT NOT NULL DEFAULT 'success',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_usage_ledger_session_id ON usage_ledger (session_id);
CREATE INDEX IF NOT EXISTS idx_usage_ledger_provider_created
  ON usage_ledger (provider_id, created_at);

CREATE TABLE IF NOT EXISTS ship_runs (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  pr_number INTEGER,
  pr_url TEXT,
  branch_name TEXT NOT NULL,
  ci_status TEXT NOT NULL DEFAULT 'unknown',
  ci_fix_attempts INTEGER NOT NULL DEFAULT 0,
  merged_at TIMESTAMPTZ,
  release_tag TEXT,
  release_url TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ship_runs_session_id ON ship_runs (session_id);

CREATE TABLE IF NOT EXISTS push_subscriptions (
  id TEXT PRIMARY KEY,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  user_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
