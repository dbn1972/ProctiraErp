-- PRC-M301: enforce quiz time limits from a server-recorded attempt start.
--
-- lms_assignments.time_limit_minutes (026) was stored but never enforced: the
-- server never knew when a learner opened a timed quiz, so a submission any
-- time later was accepted.
--
-- POST /lms/assignments/:id/attempts/start now records one start per
-- (tenant, assignment, student); a second call returns the same start, so the
-- clock cannot be reset. deadline_at = started_at + time limit (NULL when the
-- quiz has no limit). Submitting a timed quiz requires a start and is refused
-- once now > deadline_at plus a short grace.
--
-- Tenant table: tenant FK, assignment FK (ON DELETE CASCADE, as lms_submissions),
-- tenant-composite FK to students, FORCE RLS on app_tenant_uuid() (308 shape),
-- 361 guard, legal-hold delete guard for the student link (314 pattern).
-- Runtime class dml.
--
-- Rollback (forward migration): DROP TABLE IF EXISTS lms_quiz_attempt_starts;

CREATE TABLE IF NOT EXISTS lms_quiz_attempt_starts (
  id             UUID PRIMARY KEY,
  tenant_id      UUID NOT NULL REFERENCES tenants (id),
  assignment_id  UUID NOT NULL REFERENCES lms_assignments (id) ON DELETE CASCADE,
  student_id     UUID NOT NULL,
  institution_id UUID,
  started_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  deadline_at    TIMESTAMPTZ,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT lms_quiz_attempt_starts_one_per_student UNIQUE (tenant_id, assignment_id, student_id),
  CONSTRAINT lms_quiz_attempt_starts_deadline_after_start
    CHECK (deadline_at IS NULL OR deadline_at > started_at),
  CONSTRAINT lms_quiz_attempt_starts_student_fk FOREIGN KEY (tenant_id, student_id)
    REFERENCES students (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS lms_quiz_attempt_starts_tenant_student_idx
  ON lms_quiz_attempt_starts (tenant_id, student_id);

COMMENT ON TABLE lms_quiz_attempt_starts IS
  'PRC-M301: server-recorded start of a quiz attempt; deadline_at enforces time_limit_minutes on submit.';

ALTER TABLE lms_quiz_attempt_starts ENABLE ROW LEVEL SECURITY;
ALTER TABLE lms_quiz_attempt_starts FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON lms_quiz_attempt_starts;
CREATE POLICY tenant_isolation ON lms_quiz_attempt_starts
  FOR ALL
  USING (tenant_id = app_tenant_uuid())
  WITH CHECK (tenant_id = app_tenant_uuid());

-- 361: every RLS-enabled table gets the reserved-platform-tenant guard.
SELECT platform_tenant_guard_apply_all();

-- 314: deleting a held student's rows is refused.
DROP TRIGGER IF EXISTS trg_privacy_lh_student_student_id ON lms_quiz_attempt_starts;
CREATE TRIGGER trg_privacy_lh_student_student_id
  BEFORE DELETE ON lms_quiz_attempt_starts
  FOR EACH ROW EXECUTE FUNCTION privacy_block_delete_on_legal_hold('student', 'student_id');
