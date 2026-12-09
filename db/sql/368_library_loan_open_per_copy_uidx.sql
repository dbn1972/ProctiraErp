-- PRC-M506: one open loan per library copy.
--
-- library_loans (009, copy_id from 039) had no uniqueness on the copy, so
-- nothing in the database stopped two open loans of the same physical copy.
-- Checkout claims the copy (library_copies.status available -> on_loan,
-- AIT-T05-002), but a writer that skips that claim could still lend one copy
-- twice.
--
--   library_loans_open_per_copy_uidx (tenant_id, copy_id)
--     WHERE copy_id IS NOT NULL AND status IN ('checked_out', 'overdue')
--
-- mirrors the app rule exactly: a returned loan does not block the next one,
-- and item-level loans without a copy (legacy, copy_id NULL) are unconstrained.
-- The repository maps the 23505 to ConflictError (409).
--
-- Non-transactional file (CONCURRENTLY): apply-sql.sh runs it statement by
-- statement through the schema_migration_phases ledger and records the file
-- after the last phase. Every statement is idempotent.
--   1. Preflight with FORCE ROW LEVEL SECURITY lifted and restored inside one
--      DO block: any copy with more than one open loan fails the migration with
--      a count. No row is changed; an operator returns the duplicate loan first.
--   2. Drop an INVALID leftover, build CONCURRENTLY, assert valid and unique.
--
-- Rollback (forward migration): DROP INDEX IF EXISTS library_loans_open_per_copy_uidx;
DO $m506_loan_preflight$
DECLARE
  was_forced boolean;
  dupes bigint;
BEGIN
  SELECT relforcerowsecurity INTO was_forced
    FROM pg_class WHERE oid = 'public.library_loans'::regclass;
  IF was_forced THEN
    ALTER TABLE library_loans NO FORCE ROW LEVEL SECURITY;
  END IF;
  SELECT count(*) INTO dupes
    FROM (
      SELECT 1 FROM library_loans
       WHERE copy_id IS NOT NULL AND status IN ('checked_out', 'overdue')
       GROUP BY tenant_id, copy_id
      HAVING count(*) > 1
    ) d;
  IF was_forced THEN
    ALTER TABLE library_loans FORCE ROW LEVEL SECURITY;
  END IF;
  IF dupes > 0 THEN
    RAISE EXCEPTION
      'PRC-M506: % library cop(y/ies) have more than one open loan; return the duplicates '
      'before re-running', dupes;
  END IF;
END
$m506_loan_preflight$;
DO $m506_loan_drop_invalid$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_index i ON i.indexrelid = c.oid
     WHERE n.nspname = 'public'
       AND c.relname = 'library_loans_open_per_copy_uidx'
       AND NOT i.indisvalid
  ) THEN
    DROP INDEX IF EXISTS public.library_loans_open_per_copy_uidx;
  END IF;
END
$m506_loan_drop_invalid$;
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS library_loans_open_per_copy_uidx
  ON library_loans (tenant_id, copy_id)
  WHERE copy_id IS NOT NULL AND status IN ('checked_out', 'overdue');
DO $m506_loan_assert$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_index i ON i.indexrelid = c.oid
     WHERE n.nspname = 'public'
       AND c.relname = 'library_loans_open_per_copy_uidx'
       AND i.indisvalid
       AND i.indisunique
  ) THEN
    RAISE EXCEPTION 'PRC-M506: library_loans_open_per_copy_uidx missing or INVALID';
  END IF;
END
$m506_loan_assert$;
