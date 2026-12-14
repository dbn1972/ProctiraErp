-- PRC-M626: durable install bootstrap run records without plaintext secrets.
--
-- @proctira/backend-install's DatabaseBootstrapStore wrote to
-- install_bootstrap_runs, but no migration created the table, and the record
-- carried the raw adapter configs: database and Redis passwords, S3/SQS access
-- keys, a RabbitMQ URL with its password.
--
-- The service now redacts every secret ('[REDACTED]') before it persists a run
-- and stores only the reference a configured secret sink returns
-- (secret_refs: "<step>.<field>" -> reference). This table is the target, and
-- its CHECK refuses a row that still carries a plain secret, so a writer that
-- skips the redaction fails instead of storing it:
--   - any "password", "accessKeyId" or "secretAccessKey" member, at any depth,
--     whose value is not '[REDACTED]';
--   - any "url" member with a user:password@ part whose password is not
--     '[REDACTED]'.
--
-- Platform scope (install runs before any tenant exists): no tenant_id; RLS
-- admits only app.platform_admin sessions (089 developer_portal_accounts
-- pattern). Runtime privilege class dml (db/runtime-table-privileges.json).
--
-- Rollback (forward migration): DROP TABLE IF EXISTS install_bootstrap_runs;

CREATE TABLE IF NOT EXISTS install_bootstrap_runs (
  id              UUID PRIMARY KEY,
  status          TEXT NOT NULL CHECK (status IN ('in_progress', 'completed', 'failed')),
  completed_steps JSONB NOT NULL DEFAULT '[]'::jsonb,
  adapter_configs JSONB NOT NULL DEFAULT '{}'::jsonb,
  secret_refs     JSONB NOT NULL DEFAULT '{}'::jsonb,
  started_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at    TIMESTAMPTZ,
  error           TEXT,
  CONSTRAINT install_bootstrap_runs_secret_refs_object CHECK (jsonb_typeof(secret_refs) = 'object'),
  CONSTRAINT install_bootstrap_runs_no_plain_secrets CHECK (
    NOT jsonb_path_exists(
      adapter_configs,
      'lax $.**.password ? (@ != "[REDACTED]")'
    )
    AND NOT jsonb_path_exists(
      adapter_configs,
      'lax $.**.accessKeyId ? (@ != "[REDACTED]")'
    )
    AND NOT jsonb_path_exists(
      adapter_configs,
      'lax $.**.secretAccessKey ? (@ != "[REDACTED]")'
    )
    AND NOT jsonb_path_exists(
      adapter_configs,
      'lax $.**.url ? (@ like_regex "://[^/@:]+:[^/@]+@" && !(@ like_regex ":\\[REDACTED\\]@"))'
    )
  )
);

CREATE INDEX IF NOT EXISTS install_bootstrap_runs_started_idx
  ON install_bootstrap_runs (started_at DESC);

COMMENT ON TABLE install_bootstrap_runs IS
  'PRC-M626: install bootstrap runs (platform scope). adapter_configs are redacted; secrets live behind secret_refs.';
COMMENT ON COLUMN install_bootstrap_runs.secret_refs IS
  'PRC-M626: "<step>.<field>" -> reference returned by the install secret sink (never the secret).';

ALTER TABLE install_bootstrap_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE install_bootstrap_runs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS platform_admin_only ON install_bootstrap_runs;
CREATE POLICY platform_admin_only ON install_bootstrap_runs
  FOR ALL
  USING (current_setting('app.platform_admin', true) = '1')
  WITH CHECK (current_setting('app.platform_admin', true) = '1');

-- 361: every RLS-enabled table gets the reserved-platform-tenant guard.
SELECT platform_tenant_guard_apply_all();
