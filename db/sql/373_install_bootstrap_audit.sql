-- PRC-L569: install configure/finalize mutations record an actor and an audit event.
--
-- The install plugin's configure and finalize routes changed the bootstrap run
-- without recording who did it, from where, or whether it succeeded. The service
-- now takes the request context (actor = fingerprint of the install token that
-- passed the gate, client IP, User-Agent) on every mutation and:
--   - stamps the run with who started it and who finalized it;
--   - appends one install_bootstrap_events row per configure/finalize attempt,
--     including refused and failed ones (no adapter config or secret is stored).
--
-- install_bootstrap_events is an append-only ledger: runtime class append_only
-- (SELECT, INSERT; no UPDATE/DELETE), platform scope like install_bootstrap_runs
-- (372). run_id is NULL for an attempt refused before any run existed.
--
-- Rollback (forward migration):
--   DROP TABLE IF EXISTS install_bootstrap_events;
--   ALTER TABLE install_bootstrap_runs DROP COLUMN IF EXISTS started_by, ...;

ALTER TABLE install_bootstrap_runs ADD COLUMN IF NOT EXISTS started_by TEXT;
ALTER TABLE install_bootstrap_runs ADD COLUMN IF NOT EXISTS started_ip TEXT;
ALTER TABLE install_bootstrap_runs ADD COLUMN IF NOT EXISTS started_user_agent TEXT;
ALTER TABLE install_bootstrap_runs ADD COLUMN IF NOT EXISTS completed_by TEXT;
ALTER TABLE install_bootstrap_runs ADD COLUMN IF NOT EXISTS completed_ip TEXT;
ALTER TABLE install_bootstrap_runs ADD COLUMN IF NOT EXISTS completed_user_agent TEXT;

CREATE TABLE IF NOT EXISTS install_bootstrap_events (
  id         UUID PRIMARY KEY,
  run_id     UUID REFERENCES install_bootstrap_runs (id),
  action     TEXT NOT NULL CHECK (action IN ('install.configure', 'install.finalize')),
  step       TEXT CHECK (step IN ('cdn', 'database', 'storage', 'cache', 'queue')),
  outcome    TEXT NOT NULL CHECK (outcome IN ('succeeded', 'failed', 'refused')),
  actor      TEXT NOT NULL CHECK (char_length(actor) BETWEEN 1 AND 200),
  ip         TEXT CHECK (ip IS NULL OR char_length(ip) <= 100),
  user_agent TEXT CHECK (user_agent IS NULL OR char_length(user_agent) <= 512),
  detail     TEXT CHECK (detail IS NULL OR char_length(detail) <= 1000),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT install_bootstrap_events_step_matches_action CHECK (
    (action = 'install.configure' AND step IS NOT NULL)
    OR (action = 'install.finalize' AND step IS NULL)
  )
);

CREATE INDEX IF NOT EXISTS install_bootstrap_events_run_idx
  ON install_bootstrap_events (run_id, created_at);
CREATE INDEX IF NOT EXISTS install_bootstrap_events_created_idx
  ON install_bootstrap_events (created_at DESC);

COMMENT ON TABLE install_bootstrap_events IS
  'PRC-L569: append-only audit of install configure/finalize attempts (actor, IP, User-Agent, outcome).';
COMMENT ON COLUMN install_bootstrap_events.actor IS
  'PRC-L569: install-token:<sha256 prefix> of the token that passed the install gate.';

ALTER TABLE install_bootstrap_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE install_bootstrap_events FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS platform_admin_only ON install_bootstrap_events;
CREATE POLICY platform_admin_only ON install_bootstrap_events
  FOR ALL
  USING (current_setting('app.platform_admin', true) = '1')
  WITH CHECK (current_setting('app.platform_admin', true) = '1');

-- 361: every RLS-enabled table gets the reserved-platform-tenant guard.
SELECT platform_tenant_guard_apply_all();
