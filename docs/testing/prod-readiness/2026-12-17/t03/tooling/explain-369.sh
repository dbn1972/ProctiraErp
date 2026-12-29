#!/usr/bin/env bash
# EXPLAIN ANALYZE of the 369 preflight count at full volume and on one tenant / half a
# tenant (one institution), to measure how the runtime scales with rows per tenant.
# Superuser session (bypasses RLS like the owner with FORCE lifted); read-only.
set -uo pipefail
source /home/ec2-user/ProctiraErp/.agents/tasks/ProctiraErp-prod-readiness-tests-2026-12-17/t03-migration-rehearsal/bin/env.sh
Q_BASE="SELECT count(*)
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
          OR (a.room_id IS NOT NULL AND a.room_id = b.room_id))"
T1=58ef294a-22c1-4b2b-82cd-7468e4ca7b8c
INST1="(SELECT id FROM institutions WHERE tenant_id = '$T1' ORDER BY code LIMIT 1)"
run() {
  echo "### $1"
  local t0; t0=$(date +%s.%N)
  psql "$SUPER_DB_URL" -X -q -v ON_ERROR_STOP=1 -c "SET default_transaction_read_only = on" -c "EXPLAIN (ANALYZE, BUFFERS, TIMING OFF) $2"
  echo "wall_s=$(echo "$(date +%s.%N) - $t0" | bc)"
}
psql "$SUPER_DB_URL" -X -At -c "SELECT 'section_meetings rows', count(*) FROM section_meetings"
run "full volume (2 tenants x 33,200 meetings)" "$Q_BASE"
run "one tenant (33,200 meetings)" "$Q_BASE AND a.tenant_id = '$T1'"
run "one institution of one tenant (16,600 meetings)" "$Q_BASE AND a.tenant_id = '$T1' AND sa.institution_id = $INST1 AND a.section_id IN (SELECT id FROM sections WHERE institution_id = $INST1) AND b.section_id IN (SELECT id FROM sections WHERE institution_id = $INST1)"
echo EXPLAIN-DONE
