CREATE TABLE IF NOT EXISTS pods (
  id UUID PRIMARY KEY,
  name VARCHAR(100) NOT NULL,
  ssh_host VARCHAR(255) NOT NULL,
  ssh_port INTEGER NOT NULL CHECK (ssh_port BETWEEN 1 AND 65535),
  ssh_username VARCHAR(80) NOT NULL,
  credential_type VARCHAR(20) NOT NULL,
  secret_ciphertext TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS pod_addresses (
  pod_id UUID NOT NULL REFERENCES pods(id) ON DELETE CASCADE,
  address VARCHAR(60) NOT NULL,
  role VARCHAR(20) NOT NULL,
  PRIMARY KEY (pod_id, address)
);
CREATE TABLE IF NOT EXISTS audit_events (
  id UUID PRIMARY KEY,
  at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  event VARCHAR(80) NOT NULL,
  pod_id UUID,
  details VARCHAR(255) NOT NULL
);
CREATE INDEX IF NOT EXISTS audit_events_at_idx ON audit_events(at DESC);

-- A login session has an opaque random cookie; only its SHA-256 hash is stored
-- here, so browser logins survive backend restarts without persisting admin tokens.
CREATE TABLE IF NOT EXISTS admin_sessions (
  id_hash VARCHAR(64) PRIMARY KEY,
  csrf_token VARCHAR(64) NOT NULL,
  admin_fingerprint VARCHAR(64) NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS admin_sessions_expires_idx ON admin_sessions(expires_at);

ALTER TABLE pods ADD COLUMN IF NOT EXISTS ssh_fingerprint VARCHAR(80);
CREATE TABLE IF NOT EXISTS command_jobs (
  id UUID PRIMARY KEY,
  pod_id UUID NOT NULL REFERENCES pods(id) ON DELETE RESTRICT,
  command_ciphertext TEXT NOT NULL,
  purpose VARCHAR(2000) NOT NULL,
  status VARCHAR(30) NOT NULL DEFAULT 'PENDING',
  timeout_seconds INTEGER NOT NULL,
  output_ciphertext TEXT,
  exit_code INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS command_jobs_running_pod ON command_jobs(pod_id) WHERE status = 'RUNNING';

CREATE TABLE IF NOT EXISTS assistant_preferences (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  display_name VARCHAR(80) NOT NULL,
  language VARCHAR(10) NOT NULL,
  noise_mode VARCHAR(20) NOT NULL,
  allow_interruptions BOOLEAN NOT NULL,
  work_conversation BOOLEAN NOT NULL
);

-- Autonomous background operation: off by default at every level. The global
-- switch is a kill switch - when false, no scheduled run starts regardless of
-- any pod's individual toggle.
ALTER TABLE pods ADD COLUMN IF NOT EXISTS autonomous_enabled BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE pods ADD COLUMN IF NOT EXISTS autonomous_last_run TIMESTAMPTZ;
ALTER TABLE assistant_preferences ADD COLUMN IF NOT EXISTS autonomous_background_enabled BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE assistant_preferences ADD COLUMN IF NOT EXISTS autonomous_interval_minutes INTEGER NOT NULL DEFAULT 30;

-- Reviewable history of what happened in each unattended check-in, since there
-- is no pre-approval gate for autonomous-enabled pods.
CREATE TABLE IF NOT EXISTS autonomous_runs (
  id UUID PRIMARY KEY,
  pod_id UUID NOT NULL REFERENCES pods(id) ON DELETE CASCADE,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ,
  summary VARCHAR(4000)
);
CREATE INDEX IF NOT EXISTS autonomous_runs_pod_idx ON autonomous_runs(pod_id, started_at DESC);

-- Persistent recall across conversations and autonomous check-ins.
CREATE TABLE IF NOT EXISTS memories (
  id UUID PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  pod_id UUID REFERENCES pods(id) ON DELETE SET NULL,
  source VARCHAR(20) NOT NULL,
  content VARCHAR(2000) NOT NULL
);
CREATE INDEX IF NOT EXISTS memories_pod_idx ON memories(pod_id, created_at DESC);
CREATE INDEX IF NOT EXISTS memories_created_idx ON memories(created_at DESC);
