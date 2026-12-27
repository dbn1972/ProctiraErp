-- PRC-M462 (owner decision 2026-11-21): workflow definition edits create a new
-- version, live instances keep theirs, and a definition is deleted only when it
-- has no live instances.
--
-- Before: PUT /workflow-engine/definitions/:id rewrote states/transitions in
-- place, so a live instance mid-approval was evaluated against states it never
-- entered; DELETE hard-deleted the row (or failed on the instances FK).
--
--   workflow_definitions.version     INT NOT NULL DEFAULT 1, the current version
--   workflow_definitions.deleted_at  soft delete; hidden from reads
--   workflow_definition_versions     (tenant_id, definition_id, version) PK:
--                                    immutable states / transitions /
--                                    escalation_rules of every version
--   workflow_instances.definition_version
--                                    INT NOT NULL DEFAULT 1, the version the
--                                    instance runs; FK (tenant_id,
--                                    workflow_definition_id, definition_version)
--                                    -> workflow_definition_versions
--
-- Backfill: every existing definition gets its current content as version 1,
-- and every existing instance runs version 1 (the default). The backfill and
-- the VALIDATE of the NOT VALID check and FK run with FORCE ROW LEVEL SECURITY
-- lifted for the owner and restored and asserted in the same block (under
-- FORCE the owner's INSERT ... SELECT and VALIDATE scans see no rows). No row
-- is deleted or rewritten.
--
-- The runtime role may SELECT and INSERT versions (the repository appends one
-- per structural edit) but not UPDATE or DELETE them (runtime class
-- append_only).
--
-- One live instance per (definition, entity) is 383 (unique index built
-- CONCURRENTLY).
--
-- Rollback (forward migration):
--   ALTER TABLE workflow_instances DROP CONSTRAINT IF EXISTS workflow_instances_definition_version_fk;
--   ALTER TABLE workflow_instances DROP COLUMN IF EXISTS definition_version;
--   DROP TABLE IF EXISTS workflow_definition_versions;
--   ALTER TABLE workflow_definitions DROP COLUMN IF EXISTS deleted_at, DROP COLUMN IF EXISTS version;
ALTER TABLE workflow_definitions ADD COLUMN IF NOT EXISTS version INT NOT NULL DEFAULT 1;
ALTER TABLE workflow_definitions ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
DO $m462_def_version_check$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.workflow_definitions'::regclass
       AND conname = 'workflow_definitions_version_check'
  ) THEN
    ALTER TABLE workflow_definitions
      ADD CONSTRAINT workflow_definitions_version_check CHECK (version >= 1) NOT VALID;
  END IF;
END
$m462_def_version_check$;

CREATE TABLE IF NOT EXISTS workflow_definition_versions (
  tenant_id        UUID NOT NULL REFERENCES tenants (id),
  definition_id    UUID NOT NULL REFERENCES workflow_definitions (id) ON DELETE RESTRICT,
  version          INT NOT NULL CHECK (version >= 1),
  states           JSONB NOT NULL DEFAULT '[]'::jsonb,
  transitions      JSONB NOT NULL DEFAULT '[]'::jsonb,
  escalation_rules JSONB,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT workflow_definition_versions_pkey PRIMARY KEY (tenant_id, definition_id, version)
);
COMMENT ON TABLE workflow_definition_versions IS
  'PRC-M462: immutable structure of each workflow definition version; instances pin one.';
ALTER TABLE workflow_definition_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE workflow_definition_versions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON workflow_definition_versions;
CREATE POLICY tenant_isolation ON workflow_definition_versions
  FOR ALL
  USING (tenant_id = app_tenant_uuid() OR current_setting('app.platform_admin', true) = '1')
  WITH CHECK (tenant_id = app_tenant_uuid() OR current_setting('app.platform_admin', true) = '1');

ALTER TABLE workflow_instances ADD COLUMN IF NOT EXISTS definition_version INT NOT NULL DEFAULT 1;
DO $m462_instance_version_fk$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.workflow_instances'::regclass
       AND conname = 'workflow_instances_definition_version_fk'
  ) THEN
    ALTER TABLE workflow_instances
      ADD CONSTRAINT workflow_instances_definition_version_fk
      FOREIGN KEY (tenant_id, workflow_definition_id, definition_version)
      REFERENCES workflow_definition_versions (tenant_id, definition_id, version) NOT VALID;
  END IF;
END
$m462_instance_version_fk$;

DO $m462_backfill$
DECLARE
  rel text;
  lifted text[] := ARRAY[]::text[];
  backfilled bigint;
BEGIN
  IF current_setting('lock_timeout') IN ('0', '0ms')
     OR current_setting('statement_timeout') IN ('0', '0ms') THEN
    RAISE EXCEPTION 'PRC-M462: lock_timeout and statement_timeout must be non-zero; apply through tools/scripts/apply-sql.sh';
  END IF;
  FOREACH rel IN ARRAY ARRAY['workflow_definitions', 'workflow_definition_versions', 'workflow_instances'] LOOP
    IF EXISTS (SELECT 1 FROM pg_class WHERE oid = ('public.' || rel)::regclass AND relforcerowsecurity) THEN
      EXECUTE format('ALTER TABLE public.%I NO FORCE ROW LEVEL SECURITY', rel);
      lifted := lifted || rel;
    END IF;
  END LOOP;

  INSERT INTO workflow_definition_versions
         (tenant_id, definition_id, version, states, transitions, escalation_rules, created_at)
  SELECT d.tenant_id, d.id, d.version, d.states, d.transitions, d.escalation_rules, d.updated_at
    FROM workflow_definitions d
  ON CONFLICT (tenant_id, definition_id, version) DO NOTHING;
  GET DIAGNOSTICS backfilled = ROW_COUNT;

  EXECUTE 'ALTER TABLE workflow_definitions VALIDATE CONSTRAINT workflow_definitions_version_check';
  EXECUTE 'ALTER TABLE workflow_instances VALIDATE CONSTRAINT workflow_instances_definition_version_fk';

  FOREACH rel IN ARRAY lifted LOOP
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', rel);
  END LOOP;
  IF EXISTS (
    SELECT 1 FROM pg_class
     WHERE relname = ANY (ARRAY['workflow_definitions', 'workflow_definition_versions', 'workflow_instances'])
       AND relnamespace = 'public'::regnamespace
       AND NOT relforcerowsecurity
  ) THEN
    RAISE EXCEPTION 'PRC-M462: FORCE ROW LEVEL SECURITY was not restored on the workflow tables';
  END IF;
  RAISE NOTICE 'PRC-M462: backfilled % definition version row(s)', backfilled;
END
$m462_backfill$;

SELECT platform_tenant_guard_apply_all();
