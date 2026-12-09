-- PRC-L152: staff identity-number uniqueness must ignore soft-deleted rows.
--
-- 001 declares UNIQUE (tenant_id, identity_number) on staff
-- (staff_tenant_id_identity_number_key). Staff DELETE is a soft delete
-- (deleted_at, PRC-L157), so an archived record kept its identity number
-- reserved forever: re-hiring that person, or correcting a record by archiving
-- it and creating a new one, failed with a raw unique violation.
--
--   staff_tenant_identity_number_live_uidx
--     UNIQUE (tenant_id, identity_number) WHERE deleted_at IS NULL
--
-- replaces the full constraint, so live staff stay unique per tenant and
-- archived rows no longer block. The service now pre-checks the tenant's live
-- staff (409 ConflictError) instead of relying on the database error; this
-- index is the race backstop.
--
-- Order (each step idempotent, non-transactional because of CONCURRENTLY;
-- apply-sql.sh runs it statement by statement through the phase ledger):
--   1. Preflight: live duplicates cannot exist while 001's constraint is in
--      place, but a database that already dropped it is checked anyway. FORCE
--      ROW LEVEL SECURITY is lifted and restored inside the DO block. Any live
--      duplicate fails the migration with a count; nothing is deleted.
--   2. Drop an INVALID leftover of the new index, build it CONCURRENTLY,
--      assert it is valid and unique.
--   3. Only then drop staff_tenant_id_identity_number_key (brief ACCESS
--      EXCLUSIVE, catalog-only; no rewrite).
--
-- Rollback (forward migration; fails if two live-or-archived rows now share a
-- number): ALTER TABLE staff ADD CONSTRAINT staff_tenant_id_identity_number_key
--   UNIQUE (tenant_id, identity_number); DROP INDEX staff_tenant_identity_number_live_uidx;
DO $l152_preflight$
DECLARE
  was_forced boolean;
  dupes bigint;
BEGIN
  SELECT relforcerowsecurity INTO was_forced FROM pg_class WHERE oid = 'public.staff'::regclass;
  IF was_forced THEN
    ALTER TABLE staff NO FORCE ROW LEVEL SECURITY;
  END IF;
  SELECT count(*) INTO dupes
    FROM (
      SELECT 1 FROM staff
       WHERE deleted_at IS NULL
       GROUP BY tenant_id, identity_number
      HAVING count(*) > 1
    ) d;
  IF was_forced THEN
    ALTER TABLE staff FORCE ROW LEVEL SECURITY;
  END IF;
  IF dupes > 0 THEN
    RAISE EXCEPTION
      'PRC-L152: % (tenant, identity_number) group(s) have more than one live staff row; '
      'reconcile them before re-running', dupes;
  END IF;
END
$l152_preflight$;
DO $l152_drop_invalid$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_index i ON i.indexrelid = c.oid
     WHERE n.nspname = 'public'
       AND c.relname = 'staff_tenant_identity_number_live_uidx'
       AND NOT i.indisvalid
  ) THEN
    DROP INDEX IF EXISTS public.staff_tenant_identity_number_live_uidx;
  END IF;
END
$l152_drop_invalid$;
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS staff_tenant_identity_number_live_uidx
  ON staff (tenant_id, identity_number)
  WHERE deleted_at IS NULL;
DO $l152_assert$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_index i ON i.indexrelid = c.oid
     WHERE n.nspname = 'public'
       AND c.relname = 'staff_tenant_identity_number_live_uidx'
       AND i.indisvalid
       AND i.indisunique
  ) THEN
    RAISE EXCEPTION 'PRC-L152: staff_tenant_identity_number_live_uidx missing or INVALID';
  END IF;
END
$l152_assert$;
ALTER TABLE staff DROP CONSTRAINT IF EXISTS staff_tenant_id_identity_number_key;
