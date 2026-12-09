-- PRC-M396 (residual): database guard for cross-bell-schedule meeting clashes.
--
-- Already on main: the section's real institutionId is authoritative, the
-- check-then-insert runs under an advisory lock (createMeetingAtomic), and 232's
-- unique indexes stop a teacher/room being booked twice in the SAME bell period.
-- Not covered until now: two meetings in DIFFERENT bell periods whose wall-clock
-- windows overlap (two bell schedules, PRC-M398). The app checks that case, but
-- its advisory lock is keyed on the bell period, so two concurrent writers
-- targeting overlapping periods of different schedules both passed, and a writer
-- that skips the service was never checked at all.
--
-- An EXCLUDE constraint would need academic_period_id / institution_id and the
-- period times on section_meetings (they live on sections and bell_periods), and
-- the 2026-10-27 decision was not to denormalise. This file adds a trigger
-- instead, with exactly the app's rule (timetable-service assertNoClashAgainst +
-- clash-helper detectMeetingClashes):
--   a new or changed active, non-deleted meeting clashes with another active,
--   non-deleted meeting of the same tenant, institution and academic period
--   (through sections) on the same day_of_week when the two bell periods are the
--   same period or their [start_time, end_time) windows overlap (both periods
--   not deleted), and they share the teacher (both non-null), the section, or
--   the room (both non-null).
-- Active = status not in cancelled / inactive / deleted / archived
-- (case-insensitive). The API accepts only active / inactive / cancelled for a
-- meeting; 'archived' exists only in demo seed data (db/seeds/006 keeps an
-- archived meeting in an ARCHIVED section), and an archived meeting is not live.
--
-- Concurrency: the trigger takes pg_advisory_xact_lock on (tenant, institution)
-- before reading, so two writers in one school serialise; under READ COMMITTED
-- each statement in the function sees rows committed before the lock was
-- granted. A clash raises SQLSTATE 23P01 (exclusion_violation) naming
-- CONSTRAINT section_meetings_no_clash; the repository maps it to the same 409
-- TIMETABLE_CLASH the service check returns. App locks (per bell period) are
-- always taken before this one, and a batch takes all of them first, so the two
-- lock families cannot form a cycle.
--
-- Data safety: a preflight (FORCE ROW LEVEL SECURITY lifted and restored in the
-- same transaction) counts existing clashing pairs and fails the migration with
-- the count; no row is changed. The trigger never modifies data.
--
-- Rollback (forward migration):
--   DROP TRIGGER IF EXISTS trg_section_meetings_no_clash ON section_meetings;
--   DROP FUNCTION IF EXISTS section_meetings_assert_no_clash();
DO $m396_preflight$
DECLARE
  t text;
  forced text[] := ARRAY[]::text[];
  pairs bigint;
BEGIN
  -- The count joins three FORCE RLS tables; lift FORCE on each (owner reads
  -- every tenant) and restore exactly the ones that were forced.
  FOREACH t IN ARRAY ARRAY['section_meetings', 'sections', 'bell_periods']
  LOOP
    IF (SELECT relforcerowsecurity FROM pg_class WHERE oid = format('public.%I', t)::regclass) THEN
      forced := forced || t;
      EXECUTE format('ALTER TABLE %I NO FORCE ROW LEVEL SECURITY', t);
    END IF;
  END LOOP;
  SELECT count(*) INTO pairs
    FROM section_meetings a
    JOIN sections sa ON sa.id = a.section_id
    JOIN bell_periods pa ON pa.id = a.bell_period_id
    JOIN section_meetings b
      ON b.tenant_id = a.tenant_id AND b.day_of_week = a.day_of_week AND b.id > a.id
    JOIN sections sb ON sb.id = b.section_id
    JOIN bell_periods pb ON pb.id = b.bell_period_id
   WHERE a.deleted_at IS NULL AND b.deleted_at IS NULL
     AND lower(a.status) NOT IN ('cancelled', 'inactive', 'deleted', 'archived')
     AND lower(b.status) NOT IN ('cancelled', 'inactive', 'deleted', 'archived')
     AND sb.institution_id = sa.institution_id
     AND sb.academic_period_id = sa.academic_period_id
     AND (a.bell_period_id = b.bell_period_id
          OR (pa.deleted_at IS NULL AND pb.deleted_at IS NULL
              AND pa.start_time < pb.end_time AND pb.start_time < pa.end_time))
     AND ((a.teacher_staff_id IS NOT NULL AND a.teacher_staff_id = b.teacher_staff_id)
          OR a.section_id = b.section_id
          OR (a.room_id IS NOT NULL AND a.room_id = b.room_id));
  FOREACH t IN ARRAY forced
  LOOP
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
  END LOOP;
  IF pairs > 0 THEN
    RAISE EXCEPTION
      'PRC-M396: % pair(s) of active section meetings already clash; reconcile them before re-running',
      pairs;
  END IF;
END
$m396_preflight$;
CREATE OR REPLACE FUNCTION section_meetings_assert_no_clash()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_institution uuid;
  v_period uuid;
  v_clash uuid;
BEGIN
  IF NEW.deleted_at IS NOT NULL OR lower(NEW.status) IN ('cancelled', 'inactive', 'deleted', 'archived') THEN
    RETURN NULL;
  END IF;
  SELECT s.institution_id, s.academic_period_id INTO v_institution, v_period
    FROM sections s
   WHERE s.id = NEW.section_id AND s.tenant_id = NEW.tenant_id;
  IF v_institution IS NULL THEN
    RETURN NULL;
  END IF;
  PERFORM pg_advisory_xact_lock(
    hashtext('section_meetings_no_clash|' || NEW.tenant_id::text || '|' || v_institution::text));
  SELECT m.id INTO v_clash
    FROM section_meetings m
    JOIN sections s ON s.id = m.section_id
    JOIN bell_periods pm ON pm.id = m.bell_period_id
    JOIN bell_periods pn ON pn.id = NEW.bell_period_id
   WHERE m.tenant_id = NEW.tenant_id
     AND m.id <> NEW.id
     AND m.day_of_week = NEW.day_of_week
     AND m.deleted_at IS NULL
     AND lower(m.status) NOT IN ('cancelled', 'inactive', 'deleted', 'archived')
     AND s.institution_id = v_institution
     AND s.academic_period_id = v_period
     AND (m.bell_period_id = NEW.bell_period_id
          OR (pm.deleted_at IS NULL AND pn.deleted_at IS NULL
              AND pm.start_time < pn.end_time AND pn.start_time < pm.end_time))
     AND ((NEW.teacher_staff_id IS NOT NULL AND m.teacher_staff_id = NEW.teacher_staff_id)
          OR m.section_id = NEW.section_id
          OR (NEW.room_id IS NOT NULL AND m.room_id = NEW.room_id))
   LIMIT 1;
  IF v_clash IS NOT NULL THEN
    RAISE EXCEPTION 'PRC-M396: section meeting % clashes with meeting % on day %',
        NEW.id, v_clash, NEW.day_of_week
      USING ERRCODE = 'exclusion_violation',
            CONSTRAINT = 'section_meetings_no_clash',
            TABLE = 'section_meetings';
  END IF;
  RETURN NULL;
END
$fn$;
COMMENT ON FUNCTION section_meetings_assert_no_clash() IS
  'PRC-M396: rejects a teacher/section/room clash across bell schedules (same tenant, institution, '
  'academic period, weekday, overlapping period window) with 23P01 section_meetings_no_clash.';
DROP TRIGGER IF EXISTS trg_section_meetings_no_clash ON section_meetings;
CREATE TRIGGER trg_section_meetings_no_clash
  AFTER INSERT OR UPDATE OF section_id, bell_period_id, day_of_week, teacher_staff_id, room_id,
    status, deleted_at
  ON section_meetings
  FOR EACH ROW
  EXECUTE FUNCTION section_meetings_assert_no_clash();
INSERT INTO schema_migrations (filename)
VALUES ('369_section_meeting_cross_bell_clash_guard.sql')
ON CONFLICT (filename) DO NOTHING;
