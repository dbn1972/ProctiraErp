-- PRC-M206 (residual): subject-code uniqueness must ignore soft-deleted rows.
--
-- 029 declares UNIQUE (tenant_id, code) on subjects (subjects_tenant_id_code_key)
-- while SubjectService.delete is a soft delete (deleted_at). An archived subject
-- therefore kept its code reserved: re-creating "MATH" after archiving the old
-- MATH failed, and the service pre-check (findUnique on tenantId_code) matched the
-- archived row and returned 409.
--
--   subjects_tenant_code_live_uidx UNIQUE (tenant_id, code) WHERE deleted_at IS NULL
--
-- replaces the full constraint: live subjects stay unique per tenant, archived
-- ones no longer block. The service pre-check now looks at live subjects only.
--
-- Order (each step idempotent, non-transactional because of CONCURRENTLY;
-- apply-sql.sh runs it statement by statement through the phase ledger):
--   1. Preflight for live duplicates (impossible while 029's constraint exists,
--      checked anyway) with FORCE ROW LEVEL SECURITY lifted and restored in the
--      DO block. Any live duplicate fails the migration with a count; nothing
--      is deleted.
--   2. Drop an INVALID leftover, build the index CONCURRENTLY, assert valid.
--   3. Only then drop subjects_tenant_id_code_key (catalog-only, brief lock).
--
-- Rollback (forward migration; fails if an archived and a live subject now
-- share a code): ALTER TABLE subjects ADD CONSTRAINT subjects_tenant_id_code_key
--   UNIQUE (tenant_id, code); DROP INDEX subjects_tenant_code_live_uidx;
DO $m206_preflight$
DECLARE
  was_forced boolean;
  dupes bigint;
BEGIN
  SELECT relforcerowsecurity INTO was_forced FROM pg_class WHERE oid = 'public.subjects'::regclass;
  IF was_forced THEN
    ALTER TABLE subjects NO FORCE ROW LEVEL SECURITY;
  END IF;
  SELECT count(*) INTO dupes
    FROM (
      SELECT 1 FROM subjects
       WHERE deleted_at IS NULL
       GROUP BY tenant_id, code
      HAVING count(*) > 1
    ) d;
  IF was_forced THEN
    ALTER TABLE subjects FORCE ROW LEVEL SECURITY;
  END IF;
  IF dupes > 0 THEN
    RAISE EXCEPTION
      'PRC-M206: % (tenant, code) group(s) have more than one live subject; '
      'reconcile them before re-running', dupes;
  END IF;
END
$m206_preflight$;
DO $m206_drop_invalid$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_index i ON i.indexrelid = c.oid
     WHERE n.nspname = 'public'
       AND c.relname = 'subjects_tenant_code_live_uidx'
       AND NOT i.indisvalid
  ) THEN
    DROP INDEX IF EXISTS public.subjects_tenant_code_live_uidx;
  END IF;
END
$m206_drop_invalid$;
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS subjects_tenant_code_live_uidx
  ON subjects (tenant_id, code)
  WHERE deleted_at IS NULL;
DO $m206_assert$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_index i ON i.indexrelid = c.oid
     WHERE n.nspname = 'public'
       AND c.relname = 'subjects_tenant_code_live_uidx'
       AND i.indisvalid
       AND i.indisunique
  ) THEN
    RAISE EXCEPTION 'PRC-M206: subjects_tenant_code_live_uidx missing or INVALID';
  END IF;
END
$m206_assert$;
ALTER TABLE subjects DROP CONSTRAINT IF EXISTS subjects_tenant_id_code_key;
