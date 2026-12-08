-- D36 (owner decision 2026-11-30): the reserved platform audit tenant never
-- satisfies a tenant-scoped RLS check for school data.
--
-- 360 added the reserved tenants row ffffffff-ffff-4fff-bfff-00000000d036
-- (is_platform) so platform-operator audit rows have a keyed audit chain. The
-- existing permissive tenant policies would treat a session bound to that id
-- like any tenant: it could insert school rows under it, and combined with the
-- app.platform_admin escape branch it would read every tenant's rows.
--
-- This migration adds one RESTRICTIVE policy, platform_tenant_never_school_data,
-- to every RLS-enabled table except the audit tables (which must accept the
-- platform audit rows) and tenants itself (which holds the reserved row):
--
--   USING / WITH CHECK  NOT (SELECT app_tenant_is_platform_audit())
--                       [AND tenant_id IS DISTINCT FROM app_platform_audit_tenant_uuid()]
--                       (uuid tenant_id; text tenant_id compares lower(tenant_id::text))
--
-- A RESTRICTIVE policy ANDs with every permissive policy, so behaviour for every
-- real tenant (and for the platform-admin scope without the reserved GUC) is
-- unchanged; only the reserved tenant is refused. The tenant helpers
-- app_tenant_id() / app_tenant_uuid() are not changed, because the audit chain
-- definer functions (292) read app_tenant_id() and must keep working for the
-- reserved tenant on the exempt audit tables.
--
-- The helper reads both GUC names (app.tenant_id and the legacy
-- app.current_tenant_id, like app_tenant_id() in 071), trimmed and lower-cased
-- (like DR4-7 in 292). It does not cast the GUC to uuid (PRC-L294).
--
-- Later migrations that enable RLS on a new table must call
--   SELECT platform_tenant_guard_apply_all();
-- (the tenant-isolation live gate fails on an unguarded RLS table).
--
-- Locks: CREATE POLICY takes ACCESS EXCLUSIVE on each table inside this one
-- transaction, as 071 and 308 did. apply-sql's MIGRATION_LOCK_TIMEOUT aborts
-- cleanly on contention and the file is rerun-safe (policies are created only
-- where missing).
--
-- Rollback: a later migration may DROP POLICY platform_tenant_never_school_data
-- on each table and drop the three functions; no data is changed here.
CREATE OR REPLACE FUNCTION app_tenant_is_platform_audit()
RETURNS boolean
LANGUAGE sql
STABLE
PARALLEL SAFE
AS $$
  SELECT lower(btrim(COALESCE(current_setting('app.tenant_id', true), '')))
           = 'ffffffff-ffff-4fff-bfff-00000000d036'
      OR lower(btrim(COALESCE(current_setting('app.current_tenant_id', true), '')))
           = 'ffffffff-ffff-4fff-bfff-00000000d036';
$$;
COMMENT ON FUNCTION app_tenant_is_platform_audit() IS
  'D36: true when either tenant GUC is bound to the reserved platform audit tenant (case/space-insensitive).';

-- The reserved id as uuid. IMMUTABLE so the planner folds it to a constant;
-- policies call it instead of carrying a '…'::uuid literal, which the PRC-L294
-- catalog checks (240's self-check, rls-malformed-guc-safe-deny) treat as a
-- tenant-GUC uuid cast.
CREATE OR REPLACE FUNCTION app_platform_audit_tenant_uuid()
RETURNS uuid
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $$
  SELECT 'ffffffff-ffff-4fff-bfff-00000000d036'::uuid;
$$;
COMMENT ON FUNCTION app_platform_audit_tenant_uuid() IS
  'D36: the reserved platform audit tenant id (constant).';

-- Policies run as the querying role.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'proctira_app') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION app_tenant_is_platform_audit() TO proctira_app';
    EXECUTE 'GRANT EXECUTE ON FUNCTION app_platform_audit_tenant_uuid() TO proctira_app';
  END IF;
  EXECUTE 'GRANT EXECUTE ON FUNCTION app_tenant_is_platform_audit() TO PUBLIC';
  EXECUTE 'GRANT EXECUTE ON FUNCTION app_platform_audit_tenant_uuid() TO PUBLIC';
END $$;

CREATE OR REPLACE FUNCTION platform_tenant_guard_apply_all()
RETURNS integer
LANGUAGE plpgsql
AS $fn$
DECLARE
  rel record;
  expr text;
  created integer := 0;
BEGIN
  FOR rel IN
    SELECT n.nspname AS schema_name,
           c.relname AS table_name,
           a.atttypid AS tenant_type
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      LEFT JOIN pg_attribute a
        ON a.attrelid = c.oid AND a.attname = 'tenant_id' AND a.attnum > 0 AND NOT a.attisdropped
     WHERE c.relrowsecurity
       AND c.relkind IN ('r', 'p')
       AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
       AND NOT (n.nspname = 'public' AND c.relname IN (
             'tenants', 'audit_log_entries', 'audit_log_archive', 'audit_retention_configs',
             'audit_chain_heads', 'audit_chain_cutover', 'audit_ingest_queue'))
       AND NOT EXISTS (
             SELECT 1 FROM pg_policy p
              WHERE p.polrelid = c.oid AND p.polname = 'platform_tenant_never_school_data')
     ORDER BY n.nspname, c.relname
  LOOP
    expr := 'NOT (SELECT app_tenant_is_platform_audit())';
    IF rel.tenant_type = 'uuid'::regtype THEN
      expr := expr || ' AND tenant_id IS DISTINCT FROM app_platform_audit_tenant_uuid()';
    ELSIF rel.tenant_type IS NOT NULL THEN
      expr := expr || ' AND lower(tenant_id::text) IS DISTINCT FROM ''ffffffff-ffff-4fff-bfff-00000000d036''';
    END IF;
    EXECUTE format(
      'CREATE POLICY platform_tenant_never_school_data ON %I.%I AS RESTRICTIVE FOR ALL TO PUBLIC USING (%s) WITH CHECK (%s)',
      rel.schema_name, rel.table_name, expr, expr);
    created := created + 1;
  END LOOP;
  RETURN created;
END
$fn$;
COMMENT ON FUNCTION platform_tenant_guard_apply_all() IS
  'D36: adds the RESTRICTIVE platform_tenant_never_school_data policy to every non-exempt RLS table that lacks it. '
  'Migrator-only; migrations that enable RLS on a new table call it.';
REVOKE EXECUTE ON FUNCTION platform_tenant_guard_apply_all() FROM PUBLIC;

SELECT platform_tenant_guard_apply_all();

DO $d36_guard_check$
DECLARE
  missing text;
  exempt_guarded text;
BEGIN
  SELECT string_agg(n.nspname || '.' || c.relname, ', ' ORDER BY n.nspname, c.relname)
    INTO missing
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE c.relrowsecurity
     AND c.relkind IN ('r', 'p')
     AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
     AND NOT (n.nspname = 'public' AND c.relname IN (
           'tenants', 'audit_log_entries', 'audit_log_archive', 'audit_retention_configs',
           'audit_chain_heads', 'audit_chain_cutover', 'audit_ingest_queue'))
     AND NOT EXISTS (
           SELECT 1 FROM pg_policy p
            WHERE p.polrelid = c.oid AND p.polname = 'platform_tenant_never_school_data'
              AND NOT p.polpermissive);
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'D36: RLS tables without the restrictive platform tenant guard: %', missing;
  END IF;
  SELECT string_agg(c.relname, ', ')
    INTO exempt_guarded
    FROM pg_policy p
    JOIN pg_class c ON c.oid = p.polrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE p.polname = 'platform_tenant_never_school_data'
     AND n.nspname = 'public'
     AND c.relname IN (
           'tenants', 'audit_log_entries', 'audit_log_archive', 'audit_retention_configs',
           'audit_chain_heads', 'audit_chain_cutover', 'audit_ingest_queue');
  IF exempt_guarded IS NOT NULL THEN
    RAISE EXCEPTION 'D36: exempt audit/tenants tables must not carry the platform tenant guard: %', exempt_guarded;
  END IF;
END
$d36_guard_check$;

INSERT INTO schema_migrations (filename)
VALUES ('361_platform_tenant_rls_guard.sql')
ON CONFLICT (filename) DO NOTHING;
