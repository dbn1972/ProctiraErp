-- PRC-M462 (owner decision 2026-11-21): one live instance per (definition,
-- entity).
--
-- workflow_instances (025) had no uniqueness on the entity, so two POSTs for
-- the same application could start two ACTIVE approval runs of one definition.
--
--   workflow_instances_one_active_uidx
--     (tenant_id, workflow_definition_id, entity_type, entity_id) WHERE status = 'ACTIVE'
--
-- A COMPLETED or CANCELLED instance does not block a new run. WorkflowService
-- checks first and returns 409; the repository maps a 23505 from a concurrent
-- create to the same 409.
--
-- Non-transactional file (CONCURRENTLY): apply-sql.sh runs it statement by
-- statement through the schema_migration_phases ledger and records the file
-- after the last phase. Every statement is idempotent.
--   1. Preflight with FORCE ROW LEVEL SECURITY lifted and restored inside one
--      DO block: any (definition, entity) with more than one ACTIVE instance
--      fails the migration with a count. No row is changed; an operator
--      cancels the duplicate runs first:
--        SELECT tenant_id, workflow_definition_id, entity_type, entity_id, count(*)
--          FROM workflow_instances WHERE status = 'ACTIVE'
--         GROUP BY 1, 2, 3, 4 HAVING count(*) > 1;
--   2. Drop an INVALID leftover, build CONCURRENTLY, assert valid and unique.
--
-- Rollback (forward migration): DROP INDEX IF EXISTS workflow_instances_one_active_uidx;
DO $m462_active_preflight$
DECLARE
  was_forced boolean;
  dupes bigint;
BEGIN
  SELECT relforcerowsecurity INTO was_forced
    FROM pg_class WHERE oid = 'public.workflow_instances'::regclass;
  IF was_forced THEN
    ALTER TABLE workflow_instances NO FORCE ROW LEVEL SECURITY;
  END IF;
  SELECT count(*) INTO dupes
    FROM (
      SELECT 1 FROM workflow_instances
       WHERE status = 'ACTIVE'
       GROUP BY tenant_id, workflow_definition_id, entity_type, entity_id
      HAVING count(*) > 1
    ) d;
  IF was_forced THEN
    ALTER TABLE workflow_instances FORCE ROW LEVEL SECURITY;
  END IF;
  IF dupes > 0 THEN
    RAISE EXCEPTION
      'PRC-M462: % (definition, entity) pair(s) have more than one ACTIVE workflow instance; '
      'cancel the duplicates before re-running', dupes;
  END IF;
END
$m462_active_preflight$;
DO $m462_active_drop_invalid$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_index i ON i.indexrelid = c.oid
     WHERE n.nspname = 'public'
       AND c.relname = 'workflow_instances_one_active_uidx'
       AND NOT i.indisvalid
  ) THEN
    DROP INDEX IF EXISTS public.workflow_instances_one_active_uidx;
  END IF;
END
$m462_active_drop_invalid$;
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS workflow_instances_one_active_uidx
  ON workflow_instances (tenant_id, workflow_definition_id, entity_type, entity_id)
  WHERE status = 'ACTIVE';
DO $m462_active_assert$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_index i ON i.indexrelid = c.oid
     WHERE n.nspname = 'public'
       AND c.relname = 'workflow_instances_one_active_uidx'
       AND i.indisvalid
       AND i.indisunique
  ) THEN
    RAISE EXCEPTION 'PRC-M462: workflow_instances_one_active_uidx missing or INVALID';
  END IF;
END
$m462_active_assert$;
