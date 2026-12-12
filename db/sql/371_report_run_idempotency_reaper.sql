-- PRC-L144: report generation idempotency and stale-run reaping.
--
-- POST /reports/generate wrote a 'running' report_runs row, then the blob, then
-- the artifact row, then the completed run, each in its own transaction. A
-- crash or a failed write left the run 'running' forever (or the blob without
-- an artifact), and a client retry generated the report a second time.
--
-- The service now commits the artifact row and the completed run in one
-- transaction (and removes the blob if that commit fails). This file adds the
-- state the other two fixes need:
--
--   report_runs.requested_by     actor that started the run (keys are per actor)
--   report_runs.idempotency_key  client Idempotency-Key header (NULL = none)
--   report_runs.request_hash     sha256 of the canonical request, so a reused
--                                key with a different request is refused
--
--   report_runs_idempotency_uidx (tenant_id, requested_by, idempotency_key)
--     WHERE idempotency_key IS NOT NULL AND status <> 'failed'
--     One live run per key: a retry returns that run instead of generating
--     again. A failed run leaves the index, so the same key can be retried.
--   report_runs_running_created_idx (created_at) WHERE status = 'running'
--     Lets the scheduler's stale-run reaper find runs stuck in 'running'.
--
-- The columns are nullable with no default (catalogue-only ALTER). The two
-- indexes are built CONCURRENTLY, so apply-sql.sh runs this file statement by
-- statement through the schema_migration_phases ledger. Every statement is
-- idempotent. No existing row has a key, so the unique index cannot fail.
--
-- Rollback (forward migration):
--   DROP INDEX IF EXISTS report_runs_idempotency_uidx;
--   DROP INDEX IF EXISTS report_runs_running_created_idx;
--   ALTER TABLE report_runs DROP COLUMN IF EXISTS request_hash,
--     DROP COLUMN IF EXISTS idempotency_key, DROP COLUMN IF EXISTS requested_by;

ALTER TABLE report_runs ADD COLUMN IF NOT EXISTS requested_by TEXT;
ALTER TABLE report_runs ADD COLUMN IF NOT EXISTS idempotency_key TEXT;
ALTER TABLE report_runs ADD COLUMN IF NOT EXISTS request_hash TEXT;

COMMENT ON COLUMN report_runs.requested_by IS
  'PRC-L144: actor that started the run; Idempotency-Key scope is (tenant, actor).';
COMMENT ON COLUMN report_runs.idempotency_key IS
  'PRC-L144: client Idempotency-Key for POST /reports/generate (NULL when none was sent).';
COMMENT ON COLUMN report_runs.request_hash IS
  'PRC-L144: sha256 of the canonical generate request; a reused key with another request is refused.';

DO $l144_drop_invalid$
DECLARE
  idx text;
BEGIN
  FOREACH idx IN ARRAY ARRAY['report_runs_idempotency_uidx', 'report_runs_running_created_idx'] LOOP
    IF EXISTS (
      SELECT 1
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_index i ON i.indexrelid = c.oid
       WHERE n.nspname = 'public'
         AND c.relname = idx
         AND NOT i.indisvalid
    ) THEN
      EXECUTE format('DROP INDEX IF EXISTS public.%I', idx);
    END IF;
  END LOOP;
END
$l144_drop_invalid$;

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS report_runs_idempotency_uidx
  ON report_runs (tenant_id, requested_by, idempotency_key)
  WHERE idempotency_key IS NOT NULL AND status <> 'failed';

CREATE INDEX CONCURRENTLY IF NOT EXISTS report_runs_running_created_idx
  ON report_runs (created_at)
  WHERE status = 'running';

DO $l144_assert$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_index i ON i.indexrelid = c.oid
     WHERE n.nspname = 'public'
       AND c.relname = 'report_runs_idempotency_uidx'
       AND i.indisvalid
       AND i.indisunique
  ) THEN
    RAISE EXCEPTION 'PRC-L144: report_runs_idempotency_uidx missing or INVALID';
  END IF;
  IF NOT EXISTS (
    SELECT 1
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_index i ON i.indexrelid = c.oid
     WHERE n.nspname = 'public'
       AND c.relname = 'report_runs_running_created_idx'
       AND i.indisvalid
  ) THEN
    RAISE EXCEPTION 'PRC-L144: report_runs_running_created_idx missing or INVALID';
  END IF;
END
$l144_assert$;
