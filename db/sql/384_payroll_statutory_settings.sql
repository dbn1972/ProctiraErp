-- Statutory reports PR-B6 (wf_6a659dd0b86d0e37): per-tenant payroll statutory
-- settings, versioned and effective-dated.
--
-- Central EPF, ESI and TDS rates live in versioned rule files in the staff
-- package (packages/backend/staff/src/statutory/rules/*.json). What varies by
-- school is held here: the Professional Tax slab table per state code (the
-- owner named no state, so nothing is shipped and PT stays "not configured"
-- until a school enters its own table), the ESI switch (off by default,
-- because coverage of educational institutions depends on the state), the EPF
-- "restrict to ceiling" choice, the TDS deductor details and the bonus switch.
--
--   payroll_statutory_settings
--     version         1, 2, 3 ... per tenant (assigned in the insert statement)
--     effective_from  the settings apply to payroll months starting on or after
--                     this date; the latest effective_from <= the month start wins,
--                     and among versions with that date the highest version wins.
--                     Several versions may share an effective_from, so a mistaken
--                     version is corrected by appending a later one for the same
--                     month (review B6-SEM-1); the row a posted month used stays
--                     on record and the run names it by version number.
--     settings        JSONB object validated by the API (statutory-schemas.ts)
--
-- Append-only: a change is a new version, so a posted payroll month can always
-- name the version it used. The runtime class is append_only (SELECT, INSERT;
-- db/runtime-table-privileges.json) and a trigger refuses UPDATE and DELETE for
-- every role, including the owner (the 083 append-only pattern).
--
-- No rows are inserted: there are no default rates.
--
-- Tenant table: tenant FK, FORCE RLS on app_tenant_uuid() (308 shape), 361
-- guard, tenant-first unique keys. Retained under the payroll statutory
-- retention class in the privacy tenant-data registry.
--
-- Rollback (forward migration; N-1 code never reads this table):
--   DROP TABLE IF EXISTS payroll_statutory_settings;
--   DROP FUNCTION IF EXISTS payroll_statutory_settings_append_only();
CREATE TABLE IF NOT EXISTS payroll_statutory_settings (
  id             UUID PRIMARY KEY,
  tenant_id      UUID NOT NULL REFERENCES tenants (id),
  version        INTEGER NOT NULL,
  effective_from DATE NOT NULL,
  settings       JSONB NOT NULL DEFAULT '{}'::jsonb,
  note           TEXT,
  created_by     TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT payroll_statutory_settings_version_positive CHECK (version > 0),
  CONSTRAINT payroll_statutory_settings_settings_object CHECK (jsonb_typeof(settings) = 'object'),
  CONSTRAINT payroll_statutory_settings_note_length CHECK (note IS NULL OR char_length(note) <= 500),
  CONSTRAINT payroll_statutory_settings_tenant_version_key UNIQUE (tenant_id, version)
);
-- Lookup for "version in force for a month" (effective_from DESC, version DESC).
CREATE INDEX IF NOT EXISTS payroll_statutory_settings_tenant_effective_idx
  ON payroll_statutory_settings (tenant_id, effective_from DESC, version DESC);
COMMENT ON TABLE payroll_statutory_settings IS
  'PR-B6: per-tenant payroll statutory settings (PT slabs per state, ESI/EPF/TDS/bonus switches); append-only versions, effective-dated. No default rows.';

CREATE OR REPLACE FUNCTION payroll_statutory_settings_append_only()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'payroll_statutory_settings is append-only (% refused): add a new version', TG_OP
    USING ERRCODE = 'check_violation';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_payroll_statutory_settings_append_only ON payroll_statutory_settings;
CREATE TRIGGER trg_payroll_statutory_settings_append_only
  BEFORE UPDATE OR DELETE ON payroll_statutory_settings
  FOR EACH ROW EXECUTE FUNCTION payroll_statutory_settings_append_only();

ALTER TABLE payroll_statutory_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE payroll_statutory_settings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON payroll_statutory_settings;
CREATE POLICY tenant_isolation ON payroll_statutory_settings
  FOR ALL
  USING (tenant_id = app_tenant_uuid())
  WITH CHECK (tenant_id = app_tenant_uuid());
-- 361: every RLS-enabled table gets the reserved-platform-tenant guard.
SELECT platform_tenant_guard_apply_all();
