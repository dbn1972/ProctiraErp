-- AIT-T10-009 / PRC-M214 — retention purge for consent records (decision D5).
--
-- D5 (draft, counsel to confirm) keeps consent records for the life of the
-- relationship + 3 years. parent_consents and student_consents are append-only
-- (090: DELETE rejected), so no code could ever enforce that period.
--
-- This migration adds:
--
--   * privacy_purge_expired_consents(p_years integer, p_limit integer):
--     SECURITY DEFINER. Requires a bound tenant (app.tenant_id). Deletes every
--     consent row (all versions) of the bound tenant's students whose
--     relationship with the school ended more than p_years years ago, at most
--     p_limit students per call. Returns the number of rows deleted.
--       - Relationship end: the student has no ENROLLED enrolment, and the end
--         date is the later of the last enrolment exited_at and
--         students.deleted_at. A student with neither is never purged.
--       - Legal hold wins (D5, PRC-M203): nothing is deleted while
--         tenants.legal_hold or an active tenant-scope hold is set; a student
--         under a subject hold, or with a parent consent given by a guardian
--         under a subject hold, keeps every consent row. The 313/314
--         legal-hold delete triggers stay in place as a second guard.
--   * The 090 reject-delete triggers allow a DELETE only inside this function
--     (transaction-local app.privacy_consent_purge flag AND current_user =
--     table owner, which only the SECURITY DEFINER function is). Every other
--     DELETE stays rejected.
--   * EXECUTE: revoked from PUBLIC, granted to proctira_app.
--
-- 090 is checksum-locked; CREATE OR REPLACE replaces its reject-delete trigger
-- functions. Additive and idempotent.
--
-- Rollback (future forward migration): re-run the 090 bodies of
-- parent_consents_reject_delete() and student_consents_reject_delete(), then
--   DROP FUNCTION privacy_purge_expired_consents(integer, integer);
--   DROP FUNCTION privacy_consent_purge_allowed(oid);
-- Purged consent rows are not restorable.
CREATE OR REPLACE FUNCTION privacy_consent_purge_allowed(p_relid oid)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $$
  SELECT COALESCE(current_setting('app.privacy_consent_purge', true), '') <> ''
     AND current_user = (SELECT pg_get_userbyid(c.relowner) FROM pg_class c WHERE c.oid = p_relid);
$$;
COMMENT ON FUNCTION privacy_consent_purge_allowed(oid) IS
  'AIT-T10-009: true only inside privacy_purge_expired_consents (flag set and running as the table owner).';
CREATE OR REPLACE FUNCTION parent_consents_reject_delete()
RETURNS TRIGGER AS $$
BEGIN
  IF privacy_consent_purge_allowed(TG_RELID) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'parent_consents is append-only (DELETE rejected)'
    USING ERRCODE = 'integrity_constraint_violation';
END;
$$ LANGUAGE plpgsql;
CREATE OR REPLACE FUNCTION student_consents_reject_delete()
RETURNS TRIGGER AS $$
BEGIN
  IF privacy_consent_purge_allowed(TG_RELID) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'student_consents is append-only (DELETE rejected)'
    USING ERRCODE = 'integrity_constraint_violation';
END;
$$ LANGUAGE plpgsql;
CREATE OR REPLACE FUNCTION privacy_purge_expired_consents(p_years integer, p_limit integer)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_bound text := NULLIF(btrim(app_tenant_id()), '');
  v_tenant uuid;
  v_cutoff date;
  v_retention_expired uuid[];
  v_parent integer := 0;
  v_student integer := 0;
BEGIN
  IF v_bound IS NULL THEN
    RAISE EXCEPTION 'privacy_purge_expired_consents: no tenant bound (app.tenant_id unset)'
      USING ERRCODE = '42501';
  END IF;
  IF p_years IS NULL OR p_years < 1 THEN
    RAISE EXCEPTION 'privacy_purge_expired_consents: retention years must be >= 1 (got %)', p_years
      USING ERRCODE = '22023';
  END IF;
  IF p_limit IS NULL OR p_limit < 1 THEN
    RAISE EXCEPTION 'privacy_purge_expired_consents: limit must be >= 1 (got %)', p_limit
      USING ERRCODE = '22023';
  END IF;
  SELECT t.id INTO v_tenant FROM tenants t WHERE t.id::text = lower(v_bound);
  IF v_tenant IS NULL THEN
    RETURN 0;
  END IF;
  -- Tenant-wide hold: delete nothing.
  IF COALESCE((SELECT t.legal_hold FROM tenants t WHERE t.id = v_tenant), false)
     OR EXISTS (SELECT 1 FROM privacy_legal_holds h
                 WHERE h.tenant_id = v_tenant AND h.active AND h.scope = 'tenant') THEN
    RETURN 0;
  END IF;
  v_cutoff := (now() - make_interval(years => p_years))::date;
  SELECT array_agg(x.id) INTO v_retention_expired
    FROM (
      SELECT s.id
        FROM students s
        LEFT JOIN LATERAL (
          SELECT bool_or(e.status::text = 'ENROLLED') AS enrolled, max(e.exited_at) AS exited_at
            FROM enrollments e
           WHERE e.tenant_id = s.tenant_id AND e.student_id = s.id
        ) en ON true
       WHERE s.tenant_id = v_tenant
         AND NOT COALESCE(en.enrolled, false)
         AND GREATEST(en.exited_at, s.deleted_at::date) < v_cutoff
         AND NOT EXISTS (
           SELECT 1 FROM privacy_legal_holds h
            WHERE h.tenant_id = v_tenant AND h.active AND h.scope = 'subject'
              AND privacy_subject_kind(h.subject_type) = 'student'
              AND h.subject_id = s.id::text)
         AND NOT EXISTS (
           SELECT 1 FROM parent_consents k
             JOIN privacy_legal_holds h
               ON h.tenant_id = k.tenant_id AND h.active AND h.scope = 'subject'
              AND privacy_subject_kind(h.subject_type) = 'guardian'
              AND h.subject_id = k.parent_user_id
            WHERE k.tenant_id = v_tenant AND k.student_id = s.id)
         AND (EXISTS (SELECT 1 FROM parent_consents c
                       WHERE c.tenant_id = v_tenant AND c.student_id = s.id)
              OR EXISTS (SELECT 1 FROM student_consents c
                          WHERE c.tenant_id = v_tenant AND c.student_id = s.id))
       ORDER BY s.id
       LIMIT p_limit
    ) x;
  IF v_retention_expired IS NULL THEN
    RETURN 0;
  END IF;
  PERFORM set_config('app.privacy_consent_purge', 'on', true);
  -- Every version of a chain goes in one statement, so the supersedes_id
  -- self-references are checked once the whole chain is gone.
  DELETE FROM parent_consents c
   WHERE c.tenant_id = v_tenant
     AND c.student_id = ANY (v_retention_expired);
  GET DIAGNOSTICS v_parent = ROW_COUNT;
  DELETE FROM student_consents c
   WHERE c.tenant_id = v_tenant
     AND c.student_id = ANY (v_retention_expired);
  GET DIAGNOSTICS v_student = ROW_COUNT;
  PERFORM set_config('app.privacy_consent_purge', '', true);
  RETURN v_parent + v_student;
END;
$$;
COMMENT ON FUNCTION privacy_purge_expired_consents(integer, integer) IS
  'AIT-T10-009 (D5): delete consent rows of the bound tenant''s students whose relationship ended more than p_years years ago (cutoff on the last exited_at / deleted_at), skipping legal holds; at most p_limit students per call (SECURITY DEFINER).';
REVOKE ALL ON FUNCTION privacy_purge_expired_consents(integer, integer) FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'proctira_app') THEN
    GRANT EXECUTE ON FUNCTION privacy_purge_expired_consents(integer, integer) TO proctira_app;
  END IF;
END $$;
