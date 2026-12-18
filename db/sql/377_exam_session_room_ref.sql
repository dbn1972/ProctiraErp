-- PRC-M231: exam sessions point at the shared rooms table.
--
-- exam_sessions.room_id (036) is free text. The same room typed as its code
-- ('HALL-1') in one session and as its rooms.id in another was two different
-- rooms to the clash check and to 267's exclusion constraint, so the room
-- could be double-booked, and nothing tied a session to a real room.
--
--   room_ref_id UUID NULL                      the rooms row, when room_id names one
--   exam_sessions_room_ref_tenant_fk           (tenant_id, room_ref_id) -> rooms (tenant_id, id)
--   exam_sessions_room_ref_overlap_excl        no two sessions of one room overlap,
--                                              however room_id was spelled
--
-- Writers (PgExamOpsStore) resolve room_id to a room in the tenant by id or by
-- code, only when exactly one live room matches, and store it in room_ref_id.
-- room_id keeps the text the user entered, so existing screens and exports do
-- not change. Unmatched text (a hall that is not in rooms, or a code used in
-- two institutions) stays NULL in room_ref_id: operator backfill, listed by
--   SELECT id, room_id FROM exam_sessions WHERE room_ref_id IS NULL;
--
-- The FK is added NOT VALID. Backfill here sets room_ref_id only for those
-- unambiguous matches, then the FK is validated; FORCE RLS is lifted for the
-- owner around both and restored in the same block (the file runs in one
-- transaction; under FORCE the owner's VALIDATE scan would see no rows). The overlap preflight refuses to add the constraint over
-- existing clashes (no row is deleted). EXCLUDE has no NOT VALID, so the ADD is
-- a blocking build (waived in tools/scripts/migration-ddl-hazard-waiver.json,
-- as 267: exam_sessions is a small per-exam schedule table).
--
-- Rollback (forward migration):
--   ALTER TABLE exam_sessions DROP CONSTRAINT IF EXISTS exam_sessions_room_ref_overlap_excl;
--   ALTER TABLE exam_sessions DROP CONSTRAINT IF EXISTS exam_sessions_room_ref_tenant_fk;
--   ALTER TABLE exam_sessions DROP COLUMN IF EXISTS room_ref_id;
CREATE EXTENSION IF NOT EXISTS btree_gist;
ALTER TABLE exam_sessions ADD COLUMN IF NOT EXISTS room_ref_id UUID;
DO $m231_room_ref_fk$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.exam_sessions'::regclass
       AND conname = 'exam_sessions_room_ref_tenant_fk'
  ) THEN
    ALTER TABLE exam_sessions
      ADD CONSTRAINT exam_sessions_room_ref_tenant_fk
      FOREIGN KEY (tenant_id, room_ref_id) REFERENCES rooms (tenant_id, id) NOT VALID;
  END IF;
END
$m231_room_ref_fk$;
DO $m231_room_ref_backfill$
DECLARE
  sessions_forced boolean;
  rooms_forced boolean;
  overlap_count bigint;
BEGIN
  SELECT relforcerowsecurity INTO sessions_forced FROM pg_class WHERE oid = 'public.exam_sessions'::regclass;
  SELECT relforcerowsecurity INTO rooms_forced FROM pg_class WHERE oid = 'public.rooms'::regclass;
  IF sessions_forced THEN
    ALTER TABLE exam_sessions NO FORCE ROW LEVEL SECURITY;
  END IF;
  IF rooms_forced THEN
    ALTER TABLE rooms NO FORCE ROW LEVEL SECURITY;
  END IF;
  UPDATE exam_sessions s
     SET room_ref_id = m.room_uuid
    FROM (
      SELECT s2.id AS session_id, min(r.id::text)::uuid AS room_uuid
        FROM exam_sessions s2
        JOIN rooms r
          ON r.tenant_id = s2.tenant_id
         AND r.deleted_at IS NULL
         AND (r.id::text = s2.room_id OR r.code = s2.room_id)
       WHERE s2.room_ref_id IS NULL
       GROUP BY s2.id
      HAVING count(DISTINCT r.id) = 1
    ) m
   WHERE s.id = m.session_id;
  -- Validate with FORCE lifted: under FORCE RLS the owner's scan sees no rows (W1-DATA-18).
  EXECUTE 'ALTER TABLE exam_sessions VALIDATE CONSTRAINT exam_sessions_room_ref_tenant_fk';
  SELECT count(*) INTO overlap_count
    FROM exam_sessions a
    JOIN exam_sessions b
      ON a.tenant_id = b.tenant_id
     AND a.room_ref_id = b.room_ref_id
     AND a.id < b.id
     AND tsrange(a.session_date + a.start_time, a.session_date + a.end_time, '[)')
      && tsrange(b.session_date + b.start_time, b.session_date + b.end_time, '[)');
  IF sessions_forced THEN
    ALTER TABLE exam_sessions FORCE ROW LEVEL SECURITY;
  END IF;
  IF rooms_forced THEN
    ALTER TABLE rooms FORCE ROW LEVEL SECURITY;
  END IF;
  IF overlap_count > 0 THEN
    RAISE EXCEPTION
      'PRC-M231: % overlapping exam_sessions pair(s) book the same room under different room_id spellings; reconcile before re-running',
      overlap_count;
  END IF;
END
$m231_room_ref_backfill$;
ALTER TABLE exam_sessions DROP CONSTRAINT IF EXISTS exam_sessions_room_ref_overlap_excl;
ALTER TABLE exam_sessions
  ADD CONSTRAINT exam_sessions_room_ref_overlap_excl
  EXCLUDE USING gist (
    tenant_id WITH =,
    room_ref_id WITH =,
    tsrange(session_date + start_time, session_date + end_time, '[)') WITH &&
  ) WHERE (room_ref_id IS NOT NULL);
