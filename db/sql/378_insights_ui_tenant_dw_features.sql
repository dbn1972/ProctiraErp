-- PRC-M196: data-warehouse indicators and map features are per tenant.
--
-- insights_ui_indicators and insights_ui_geo_features (020) have no tenant_id,
-- so every tenant read the same rows. These two tables replace them for reads:
--
--   insights_ui_tenant_indicators    (tenant_id, id) PK, UNIQUE (tenant_id, code)
--   insights_ui_tenant_geo_features  (tenant_id, institution_id) PK
--
-- Tenant FK, FORCE RLS on app_tenant_uuid() (308 shape), 361 platform guard.
-- Runtime class dml (db/runtime-table-privileges.json). latest_value is
-- NUMERIC (an indicator value, not a float measurement).
--
-- The old global tables are left in place and unread (no data is moved or
-- deleted: their rows have no tenant to move to). Dropping them is a later
-- forward migration.
--
-- Rollback (forward migration):
--   DROP TABLE IF EXISTS insights_ui_tenant_geo_features;
--   DROP TABLE IF EXISTS insights_ui_tenant_indicators;
CREATE TABLE IF NOT EXISTS insights_ui_tenant_indicators (
  tenant_id    UUID NOT NULL REFERENCES tenants (id),
  id           TEXT NOT NULL,
  code         TEXT NOT NULL,
  name         TEXT NOT NULL,
  category     TEXT NOT NULL,
  unit         TEXT NOT NULL,
  latest_value NUMERIC,
  trend        TEXT CHECK (trend IS NULL OR trend IN ('UP', 'DOWN', 'FLAT')),
  last_updated TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT insights_ui_tenant_indicators_pkey PRIMARY KEY (tenant_id, id),
  CONSTRAINT insights_ui_tenant_indicators_code_uniq UNIQUE (tenant_id, code)
);
CREATE TABLE IF NOT EXISTS insights_ui_tenant_geo_features (
  tenant_id      UUID NOT NULL REFERENCES tenants (id),
  institution_id TEXT NOT NULL,
  name           TEXT NOT NULL,
  latitude       DOUBLE PRECISION NOT NULL CHECK (latitude >= -90 AND latitude <= 90),
  longitude      DOUBLE PRECISION NOT NULL CHECK (longitude >= -180 AND longitude <= 180),
  type           TEXT NOT NULL,
  enrolment      INT NOT NULL DEFAULT 0 CHECK (enrolment >= 0),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT insights_ui_tenant_geo_features_pkey PRIMARY KEY (tenant_id, institution_id)
);
COMMENT ON TABLE insights_ui_tenant_indicators IS
  'PRC-M196: per-tenant data-warehouse indicators (replaces the global insights_ui_indicators for reads).';
COMMENT ON TABLE insights_ui_tenant_geo_features IS
  'PRC-M196: per-tenant map features (replaces the global insights_ui_geo_features for reads).';
ALTER TABLE insights_ui_tenant_indicators ENABLE ROW LEVEL SECURITY;
ALTER TABLE insights_ui_tenant_indicators FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON insights_ui_tenant_indicators;
CREATE POLICY tenant_isolation ON insights_ui_tenant_indicators
  FOR ALL
  USING (tenant_id = app_tenant_uuid())
  WITH CHECK (tenant_id = app_tenant_uuid());
ALTER TABLE insights_ui_tenant_geo_features ENABLE ROW LEVEL SECURITY;
ALTER TABLE insights_ui_tenant_geo_features FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON insights_ui_tenant_geo_features;
CREATE POLICY tenant_isolation ON insights_ui_tenant_geo_features
  FOR ALL
  USING (tenant_id = app_tenant_uuid())
  WITH CHECK (tenant_id = app_tenant_uuid());
SELECT platform_tenant_guard_apply_all();
