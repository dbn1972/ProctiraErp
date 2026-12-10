-- PRC-L132: PAL practice attempts are bound to server-issued items.
--
-- POST /lms/pal/students/:id/attempts took { skillId, correct } from the
-- learner and fed it straight into mastery, so a student could report any
-- number of "correct" answers for any skill.
--
-- A learner now asks for a practice item (POST .../practice-items); the server
-- picks an objective question-bank item tagged with the skill, records it here
-- and returns it without its answer key. The attempt carries the item id and
-- the answer; the server grades it, marks the item answered exactly once
-- (answered_at IS NULL guard) and derives `correct` and the response time.
-- Issuing is rate limited per student from issued_at. Staff can still record
-- an observed { skillId, correct } attempt.
--
-- Tenant table: tenant FK, skill and bank-question FKs (CASCADE, like their
-- other LMS children), tenant-composite student FK, FORCE RLS on
-- app_tenant_uuid() (308 shape), 361 guard, legal-hold delete guard for the
-- student link (314 pattern). Runtime class dml.
--
-- Rollback (forward migration): DROP TABLE IF EXISTS lms_practice_items;

CREATE TABLE IF NOT EXISTS lms_practice_items (
  id               UUID PRIMARY KEY,
  tenant_id        UUID NOT NULL REFERENCES tenants (id),
  student_id       UUID NOT NULL,
  skill_id         UUID NOT NULL REFERENCES lms_skills (id) ON DELETE CASCADE,
  bank_question_id UUID NOT NULL REFERENCES lms_question_bank (id) ON DELETE CASCADE,
  institution_id   UUID,
  issued_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at       TIMESTAMPTZ NOT NULL,
  answered_at      TIMESTAMPTZ,
  correct          BOOLEAN,
  CONSTRAINT lms_practice_items_expiry_after_issue CHECK (expires_at > issued_at),
  CONSTRAINT lms_practice_items_answer_pair CHECK ((answered_at IS NULL) = (correct IS NULL)),
  CONSTRAINT lms_practice_items_student_fk FOREIGN KEY (tenant_id, student_id)
    REFERENCES students (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS lms_practice_items_tenant_student_issued_idx
  ON lms_practice_items (tenant_id, student_id, issued_at DESC);

COMMENT ON TABLE lms_practice_items IS
  'PRC-L132: server-issued PAL practice items; an attempt must answer one (graded server-side, once).';

ALTER TABLE lms_practice_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE lms_practice_items FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON lms_practice_items;
CREATE POLICY tenant_isolation ON lms_practice_items
  FOR ALL
  USING (tenant_id = app_tenant_uuid())
  WITH CHECK (tenant_id = app_tenant_uuid());

-- 361: every RLS-enabled table gets the reserved-platform-tenant guard.
SELECT platform_tenant_guard_apply_all();

-- 314: deleting a held student's rows is refused.
DROP TRIGGER IF EXISTS trg_privacy_lh_student_student_id ON lms_practice_items;
CREATE TRIGGER trg_privacy_lh_student_student_id
  BEFORE DELETE ON lms_practice_items
  FOR EACH ROW EXECUTE FUNCTION privacy_block_delete_on_legal_hold('student', 'student_id');
