-- PRT-T10-2 / AIT-T08-007: durable Idempotency-Key for the fee-invoice and
-- circular create routes.
--
-- The gateway keeps the Idempotency-Key record in Redis. A 5xx after the
-- handler committed releases the lock without caching, and a Redis restart
-- loses the record, so a retry with the same key wrote the invoice or circular
-- a second time (t08 chaos:postgres:stop / chaos:redis:kill
-- replay-exactly-once). The row now carries the key, written in the same
-- transaction as the row:
--
--   parent_fee_invoices.idempotency_key, comms_circulars.idempotency_key
--     TEXT NULL: SHA-256 hex of "<caller subject>\n<Idempotency-Key>" (the
--     gateway scopes its record by tenant and subject the same way). NULL for
--     rows created without a key (bulk invoices, imports, older rows).
--   uq_parent_fee_invoices_tenant_idempotency, uq_comms_circulars_tenant_idempotency
--     UNIQUE (tenant_id, idempotency_key) WHERE idempotency_key IS NOT NULL
--     (the parent_fee_payments pattern, db/sql/057). The service re-reads the
--     winner on a 23505 and returns it.
--
-- Locks: ADD COLUMN without a default is a catalog-only change (ACCESS
-- EXCLUSIVE held for milliseconds; apply-sql.sh sets lock_timeout). The
-- indexes are built CONCURRENTLY, so writes continue during the build. The
-- columns are new and all NULL, so there are no duplicates to preflight.
--
-- Non-transactional file (CONCURRENTLY): apply-sql.sh runs it statement by
-- statement through the schema_migration_phases ledger and records the file
-- after the last phase. Every statement is idempotent (drop an INVALID
-- leftover, build, assert valid and unique).
--
-- Rollback (forward migration):
--   DROP INDEX IF EXISTS uq_parent_fee_invoices_tenant_idempotency;
--   DROP INDEX IF EXISTS uq_comms_circulars_tenant_idempotency;
--   ALTER TABLE parent_fee_invoices DROP COLUMN IF EXISTS idempotency_key;
--   ALTER TABLE comms_circulars DROP COLUMN IF EXISTS idempotency_key;
ALTER TABLE parent_fee_invoices ADD COLUMN IF NOT EXISTS idempotency_key TEXT;
ALTER TABLE comms_circulars ADD COLUMN IF NOT EXISTS idempotency_key TEXT;
DO $prt_t10_2_drop_invalid$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_index i ON i.indexrelid = c.oid
     WHERE n.nspname = 'public'
       AND c.relname IN (
         'uq_parent_fee_invoices_tenant_idempotency',
         'uq_comms_circulars_tenant_idempotency'
       )
       AND NOT i.indisvalid
  ) THEN
    DROP INDEX IF EXISTS public.uq_parent_fee_invoices_tenant_idempotency;
    DROP INDEX IF EXISTS public.uq_comms_circulars_tenant_idempotency;
  END IF;
END
$prt_t10_2_drop_invalid$;
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS uq_parent_fee_invoices_tenant_idempotency
  ON parent_fee_invoices (tenant_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS uq_comms_circulars_tenant_idempotency
  ON comms_circulars (tenant_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
DO $prt_t10_2_assert$
DECLARE
  valid_count integer;
BEGIN
  SELECT count(*) INTO valid_count
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_index i ON i.indexrelid = c.oid
   WHERE n.nspname = 'public'
     AND c.relname IN (
       'uq_parent_fee_invoices_tenant_idempotency',
       'uq_comms_circulars_tenant_idempotency'
     )
     AND i.indisvalid
     AND i.indisunique;
  IF valid_count <> 2 THEN
    RAISE EXCEPTION 'PRT-T10-2: idempotency unique indexes missing or INVALID (% of 2 valid)',
      valid_count;
  END IF;
END
$prt_t10_2_assert$;
