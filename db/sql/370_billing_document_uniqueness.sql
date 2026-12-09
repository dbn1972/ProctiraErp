-- PRC-M184: billing writes were racy on control_plane_documents (022), whose
-- only key is (collection, id). Plan-name uniqueness, "one live subscription
-- per tenant" and "one usage counter per (tenant, metric, period)" were
-- check-then-insert in BillingService, so two concurrent requests could create
-- two plans with one name, two live subscriptions for one tenant, or two usage
-- counters that each accepted increments up to the quota.
--
--   control_plane_documents_billing_plan_name_uidx
--     (lower(data->>'name')) WHERE collection = 'billing.plans'
--     Plans are platform-owned (tenant_id NULL); names are unique ignoring case,
--     matching BillingService/findPlanByName.
--   control_plane_documents_billing_live_sub_uidx
--     (tenant_id) WHERE collection = 'billing.subscriptions'
--                   AND data->>'status' IN ('active', 'trial', 'suspended')
--     The statuses findActiveSubscription treats as current.
--   control_plane_documents_billing_usage_period_uidx
--     (tenant_id, metric, periodStart, periodEnd) WHERE collection = 'billing.usage'
--     The key getOrCreateUsage looks up (ISO-8601 strings as written by the app).
--
-- The repository maps a violation (DocumentUniqueConflictError) to the same 409
-- the service pre-check returns, or re-reads the winner for the usage counter.
--
-- control_plane_documents is FORCE RLS (022). Each preflight reads under
-- app.platform_admin = '1', which the tenant_isolation policy admits (the 263
-- pattern), so FORCE is never lifted. Any duplicate group fails the migration
-- with a count; no row is changed. The index builds are not subject to RLS.
--
-- Non-transactional (CONCURRENTLY): apply-sql.sh runs it statement by statement
-- via schema_migration_phases; every statement is idempotent (drop an INVALID
-- leftover, build, assert valid and unique).
-- Rollback (future forward migration):
--   DROP INDEX IF EXISTS control_plane_documents_billing_plan_name_uidx;
--   DROP INDEX IF EXISTS control_plane_documents_billing_live_sub_uidx;
--   DROP INDEX IF EXISTS control_plane_documents_billing_usage_period_uidx;

DO $m184_preflight$
DECLARE
  n bigint;
BEGIN
  PERFORM set_config('app.platform_admin', '1', true);
  SELECT count(*) INTO n FROM (SELECT lower(data->>'name') FROM control_plane_documents WHERE collection = 'billing.plans' GROUP BY 1 HAVING count(*) > 1) d;
  IF n > 0 THEN
    RAISE EXCEPTION 'PRC-M184: % billing plan name(s) are used by more than one plan; reconcile before re-running', n;
  END IF;
  SELECT count(*) INTO n FROM (SELECT tenant_id FROM control_plane_documents WHERE collection = 'billing.subscriptions' AND (data->>'status') IN ('active', 'trial', 'suspended') GROUP BY 1 HAVING count(*) > 1) d;
  IF n > 0 THEN
    RAISE EXCEPTION 'PRC-M184: % tenant(s) have more than one active/trial/suspended subscription; reconcile before re-running', n;
  END IF;
  SELECT count(*) INTO n FROM (SELECT tenant_id, data->>'metric', data->>'periodStart', data->>'periodEnd' FROM control_plane_documents WHERE collection = 'billing.usage' GROUP BY 1, 2, 3, 4 HAVING count(*) > 1) d;
  IF n > 0 THEN
    RAISE EXCEPTION 'PRC-M184: % (tenant, metric, period) usage group(s) have more than one usage document; reconcile before re-running', n;
  END IF;
END
$m184_preflight$;
DO $m184_0_drop_invalid$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_index i ON i.indexrelid = c.oid
     WHERE n.nspname = 'public'
       AND c.relname = 'control_plane_documents_billing_plan_name_uidx'
       AND NOT i.indisvalid
  ) THEN
    DROP INDEX IF EXISTS public.control_plane_documents_billing_plan_name_uidx;
  END IF;
END
$m184_0_drop_invalid$;
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS control_plane_documents_billing_plan_name_uidx
  ON control_plane_documents (lower(data->>'name'))
  WHERE collection = 'billing.plans';
DO $m184_0_assert$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_index i ON i.indexrelid = c.oid
     WHERE n.nspname = 'public'
       AND c.relname = 'control_plane_documents_billing_plan_name_uidx'
       AND i.indisvalid
       AND i.indisunique
  ) THEN
    RAISE EXCEPTION 'PRC-M184: control_plane_documents_billing_plan_name_uidx missing or INVALID';
  END IF;
END
$m184_0_assert$;
DO $m184_1_drop_invalid$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_index i ON i.indexrelid = c.oid
     WHERE n.nspname = 'public'
       AND c.relname = 'control_plane_documents_billing_live_sub_uidx'
       AND NOT i.indisvalid
  ) THEN
    DROP INDEX IF EXISTS public.control_plane_documents_billing_live_sub_uidx;
  END IF;
END
$m184_1_drop_invalid$;
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS control_plane_documents_billing_live_sub_uidx
  ON control_plane_documents (tenant_id)
  WHERE collection = 'billing.subscriptions' AND (data->>'status') IN ('active', 'trial', 'suspended');
DO $m184_1_assert$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_index i ON i.indexrelid = c.oid
     WHERE n.nspname = 'public'
       AND c.relname = 'control_plane_documents_billing_live_sub_uidx'
       AND i.indisvalid
       AND i.indisunique
  ) THEN
    RAISE EXCEPTION 'PRC-M184: control_plane_documents_billing_live_sub_uidx missing or INVALID';
  END IF;
END
$m184_1_assert$;
DO $m184_2_drop_invalid$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_index i ON i.indexrelid = c.oid
     WHERE n.nspname = 'public'
       AND c.relname = 'control_plane_documents_billing_usage_period_uidx'
       AND NOT i.indisvalid
  ) THEN
    DROP INDEX IF EXISTS public.control_plane_documents_billing_usage_period_uidx;
  END IF;
END
$m184_2_drop_invalid$;
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS control_plane_documents_billing_usage_period_uidx
  ON control_plane_documents (tenant_id, (data->>'metric'), (data->>'periodStart'), (data->>'periodEnd'))
  WHERE collection = 'billing.usage';
DO $m184_2_assert$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_index i ON i.indexrelid = c.oid
     WHERE n.nspname = 'public'
       AND c.relname = 'control_plane_documents_billing_usage_period_uidx'
       AND i.indisvalid
       AND i.indisunique
  ) THEN
    RAISE EXCEPTION 'PRC-M184: control_plane_documents_billing_usage_period_uidx missing or INVALID';
  END IF;
END
$m184_2_assert$;
