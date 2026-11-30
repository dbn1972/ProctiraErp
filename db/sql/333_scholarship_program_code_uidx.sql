-- PRC-M482: one programme code per tenant (online index build for 332's column).
--
-- Non-transactional file: CONCURRENTLY build on an existing table. Every
-- statement is idempotent (apply-sql.sh phase ledger), and apply-sql.sh
-- records the file only after the last phase. The column is new (332) and
-- NULL on every existing row, so no row can violate the index; an interrupted
-- build leaves an INVALID index, which is dropped and rebuilt on retry, and
-- the final block asserts it is valid.
--
-- Rollback (forward migration): DROP INDEX scholarship_programs_tenant_code_uidx.
DO $m482_drop_invalid$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_index i ON i.indexrelid = c.oid
     WHERE n.nspname = 'public'
       AND c.relname = 'scholarship_programs_tenant_code_uidx'
       AND NOT i.indisvalid
  ) THEN
    DROP INDEX IF EXISTS public.scholarship_programs_tenant_code_uidx;
  END IF;
END
$m482_drop_invalid$;

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS scholarship_programs_tenant_code_uidx
  ON scholarship_programs (tenant_id, code)
  WHERE code IS NOT NULL;

DO $m482_assert$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_index i ON i.indexrelid = c.oid
     WHERE n.nspname = 'public'
       AND c.relname = 'scholarship_programs_tenant_code_uidx'
       AND i.indisvalid
       AND i.indisunique
  ) THEN
    RAISE EXCEPTION 'PRC-M482: scholarship_programs_tenant_code_uidx missing or INVALID';
  END IF;
END
$m482_assert$;
