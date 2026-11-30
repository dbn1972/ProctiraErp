-- AIT-T03-002: payroll reverse-and-replace on a posted month always failed.
--
-- db/sql/083 keeps a posted staff_payroll_runs row immutable: a correction
-- inserts a 'reversal' row (reverses_run_id = the original) and a new
-- 'posted' replacement row (replaces_run_id = the original), and the original
-- stays status='posted'. db/sql/246 (PRC-M207) then made (tenant_id, month)
-- unique over every status='posted' row, so the replacement insert always
-- raised 23505 staff_payroll_runs_posted_once_uidx and the correction rolled
-- back. A posted payroll month could never be corrected.
--
-- This file replaces 246's index with two guards that together keep one
-- current posted run per (tenant_id, month):
--   * staff_payroll_runs_original_posted_once_uidx: one original posted run
--     (replaces_run_id IS NULL) per (tenant_id, month), the PRC-M207
--     double-post guard;
--   * staff_payroll_runs_replaces_once_uidx: each run is replaced at most
--     once. With 083's staff_payroll_runs_reverses_once_uidx (each run is
--     reversed at most once) every month is a single chain
--     original -> replacement -> replacement ..., whose only unreversed
--     posted row is the current run.
-- Both new indexes are built before 246's index is dropped, so there is no
-- window without a double-post guard.
--
-- Non-transactional file: CONCURRENTLY builds on an existing table, applied
-- statement by statement through apply-sql.sh's schema_migration_phases
-- ledger. Every statement is idempotent (resumable).
--
-- Data safety: no row is changed. The preflight refuses to build over data
-- that would violate the new indexes (counts only) so an operator can
-- reconcile first; any such data would already break 246's index, so none is
-- expected.
-- Rollback (forward migration): recreate 246's index
-- (CREATE UNIQUE INDEX CONCURRENTLY staff_payroll_runs_posted_once_uidx ON
-- staff_payroll_runs (tenant_id, month) WHERE status = 'posted') after
-- confirming no month has a replacement run, then drop the two new indexes.
-- 1) Preflight: refuse to build over duplicates. Lift FORCE RLS for the
--    owner scan and restore it in the same block (atomic DO block).
DO $ait_t03_002_preflight$
DECLARE
  was_forced boolean;
  duplicate_originals bigint;
  duplicate_replacements bigint;
BEGIN
  IF to_regclass('public.staff_payroll_runs') IS NULL THEN
    RAISE NOTICE 'AIT-T03-002: staff_payroll_runs missing; skipping';
    RETURN;
  END IF;
  SELECT relforcerowsecurity INTO was_forced
    FROM pg_class WHERE oid = 'public.staff_payroll_runs'::regclass;
  IF was_forced THEN
    ALTER TABLE staff_payroll_runs NO FORCE ROW LEVEL SECURITY;
  END IF;
  SELECT count(*) INTO duplicate_originals
    FROM (
      SELECT 1
        FROM staff_payroll_runs
       WHERE status = 'posted' AND replaces_run_id IS NULL
       GROUP BY tenant_id, month
      HAVING count(*) > 1
    ) d;
  SELECT count(*) INTO duplicate_replacements
    FROM (
      SELECT 1
        FROM staff_payroll_runs
       WHERE replaces_run_id IS NOT NULL
       GROUP BY replaces_run_id
      HAVING count(*) > 1
    ) d;
  IF was_forced THEN
    ALTER TABLE staff_payroll_runs FORCE ROW LEVEL SECURITY;
  END IF;
  IF duplicate_originals > 0 OR duplicate_replacements > 0 THEN
    RAISE EXCEPTION
      'AIT-T03-002: % tenant/month group(s) with duplicate original posted runs and % run(s) '
      'replaced more than once; reconcile them before re-running',
      duplicate_originals, duplicate_replacements;
  END IF;
END
$ait_t03_002_preflight$;
-- 2) Drop invalid leftovers from an interrupted CONCURRENTLY build before
--    rebuilding (resume path). Plain DROP of an INVALID index is safe.
DO $ait_t03_002_drop_invalid$
DECLARE
  idx text;
BEGIN
  FOREACH idx IN ARRAY ARRAY[
    'staff_payroll_runs_original_posted_once_uidx',
    'staff_payroll_runs_replaces_once_uidx'
  ] LOOP
    IF EXISTS (
      SELECT 1
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_index i ON i.indexrelid = c.oid
       WHERE n.nspname = 'public' AND c.relname = idx AND NOT i.indisvalid
    ) THEN
      RAISE NOTICE 'dropping invalid % before rebuild', idx;
      EXECUTE format('DROP INDEX IF EXISTS public.%I', idx);
    END IF;
  END LOOP;
END
$ait_t03_002_drop_invalid$;
-- 3) One original posted run per (tenant_id, month) (PRC-M207 guard).
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS staff_payroll_runs_original_posted_once_uidx
  ON staff_payroll_runs (tenant_id, month)
  WHERE status = 'posted' AND replaces_run_id IS NULL;
-- 4) Each run is replaced at most once.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS staff_payroll_runs_replaces_once_uidx
  ON staff_payroll_runs (replaces_run_id)
  WHERE replaces_run_id IS NOT NULL;
-- 5) Both new guards present AND valid AND unique, or fail (skip when table
--    absent). Runs before the old index is dropped.
DO $ait_t03_002_assert_new$
BEGIN
  IF to_regclass('public.staff_payroll_runs') IS NULL THEN
    RETURN;
  END IF;
  IF (
    SELECT count(*)
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_index i ON i.indexrelid = c.oid
     WHERE n.nspname = 'public'
       AND c.relname IN (
         'staff_payroll_runs_original_posted_once_uidx',
         'staff_payroll_runs_replaces_once_uidx'
       )
       AND i.indisvalid
       AND i.indisunique
  ) <> 2 THEN
    RAISE EXCEPTION 'AIT-T03-002: payroll posted-chain unique indexes missing or INVALID';
  END IF;
END
$ait_t03_002_assert_new$;
-- 6) Drop 246's index, which blocked every replacement run.
DROP INDEX CONCURRENTLY IF EXISTS staff_payroll_runs_posted_once_uidx;
-- 7) The old index is gone.
DO $ait_t03_002_assert_dropped$
BEGIN
  IF to_regclass('public.staff_payroll_runs_posted_once_uidx') IS NOT NULL THEN
    RAISE EXCEPTION 'AIT-T03-002: staff_payroll_runs_posted_once_uidx still present';
  END IF;
END
$ait_t03_002_assert_dropped$;
