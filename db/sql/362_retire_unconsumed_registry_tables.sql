-- PRC-L463: retire the forward-provisioned registry tables that have no
-- application consumer (owner topic 17 Option A, 2026-10-27).
--
--   student_merges          (063)  no student-merge writer or reader
--   search_index_documents  (065)  only the parked @proctira/search-index
--                                  package names it; no gateway consumer
--   transcript_signing_keys (076)  transcript signing derives key material
--                                  from env/KMS refs, never from this table
--
-- PR #650 only added comments, so the tables still looked like durable
-- registries and the runtime role could write to them. Retire them without
-- data loss: no DROP, no row is touched.
--   1. Preflight: count rows in each table with FORCE ROW LEVEL SECURITY
--      lifted and restored in the same transaction (the 100/117/325 pattern).
--      Any row fails the migration with a message, so nothing is hidden from
--      the runtime role that it could still read before. An operator must
--      export or reconcile those rows first.
--   2. Revoke every runtime (proctira_app) privilege. The catalogue
--      db/runtime-table-privileges.json classifies the three tables `denied`,
--      so the privilege sync at the end of apply-sql keeps them revoked.
--   3. COMMENT ON TABLE marks each table RETIRED.
--
-- Rollback (forward migration): set the catalogue class back to `dml` and
-- re-run apply-sql (the sync re-grants), then restore the old comments.
DO $l463_preflight$
DECLARE
  t text;
  was_forced boolean;
  n bigint;
BEGIN
  FOREACH t IN ARRAY ARRAY['student_merges', 'search_index_documents', 'transcript_signing_keys']
  LOOP
    IF to_regclass(format('public.%I', t)) IS NULL THEN
      RAISE NOTICE 'PRC-L463: % absent; skipping', t;
      CONTINUE;
    END IF;
    SELECT relforcerowsecurity INTO was_forced
      FROM pg_class WHERE oid = format('public.%I', t)::regclass;
    IF was_forced THEN
      EXECUTE format('ALTER TABLE %I NO FORCE ROW LEVEL SECURITY', t);
    END IF;
    EXECUTE format('SELECT count(*) FROM %I', t) INTO n;
    IF was_forced THEN
      EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    END IF;
    IF n > 0 THEN
      RAISE EXCEPTION
        'PRC-L463: % holds % row(s); export or reconcile them before retiring the table', t, n;
    END IF;
  END LOOP;
END
$l463_preflight$;
DO $l463_revoke$
DECLARE
  t text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'proctira_app') THEN
    RAISE NOTICE 'PRC-L463: proctira_app missing; privilege sync will apply the catalogue';
    RETURN;
  END IF;
  FOREACH t IN ARRAY ARRAY['student_merges', 'search_index_documents', 'transcript_signing_keys']
  LOOP
    IF to_regclass(format('public.%I', t)) IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON TABLE %I FROM proctira_app', t);
    END IF;
  END LOOP;
END
$l463_revoke$;
DO $l463_comment$
BEGIN
  IF to_regclass('public.student_merges') IS NOT NULL THEN
    COMMENT ON TABLE student_merges IS
      'RETIRED (PRC-L463, 362): no application consumer. Runtime role has no privileges; '
      'kept (empty) only so migrations stay replayable. Do not write to it.';
  END IF;
  IF to_regclass('public.search_index_documents') IS NOT NULL THEN
    COMMENT ON TABLE search_index_documents IS
      'RETIRED (PRC-L463, 362): no gateway consumer (parked search-index package only). '
      'Runtime role has no privileges; kept (empty) only so migrations stay replayable.';
  END IF;
  IF to_regclass('public.transcript_signing_keys') IS NOT NULL THEN
    COMMENT ON TABLE transcript_signing_keys IS
      'RETIRED (PRC-L463, 362): transcript signing reads key refs from env/KMS, not from '
      'this table. Runtime role has no privileges; kept (empty) for the transcript_issuances '
      'signing_key_id FK and migration replay.';
  END IF;
END
$l463_comment$;
INSERT INTO schema_migrations (filename)
VALUES ('362_retire_unconsumed_registry_tables.sql')
ON CONFLICT (filename) DO NOTHING;
