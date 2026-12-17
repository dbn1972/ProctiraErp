#!/usr/bin/env bash
# Link the UAT portal users, the UAT teacher and the UAT nurse to Sunrise records, so the parent
# and student portals show data, uat-teacher can mark attendance for its classes and uat-nurse
# can work with health records at Mayur Vihar.
#   uatenv-link-portal-users.sh
# The gateway creates a local user id for a Keycloak user on that user's first login, so this
#   1. signs uat-parent, uat-student, uat-teacher and uat-nurse in once through the gateway
#      password route
#      (POST /api/v1/auth/password; credentials read in-process from uat-users.tsv, never on argv);
#   2. reads their local user ids from control_plane_documents (auth.keycloak_users);
#   3. as the migrator, with app.tenant_id bound to Sunrise, adds uat-parent to the student's
#      custody household and an active parent_child_links row (uat-parent ->
#      UATENV_PORTAL_STUDENT_ID), and sets that student's custom_data.user_id to the
#      uat-student local id (the PRC-H075 self-binding the student portal reads);
#   4. UATENV-D39: sets staff.user_id of the UAT teacher staff row (UAT-only seed,
#      uatenv-detail-records.sql) to the uat-teacher local id, then checks the PRC-M172
#      predicate: that row holds an ACTIVE, current assignment for at least one class.
#   4b. AIT-T12-001: sets staff.user_id and custom_data.userId (the key the health package
#      reads) of the UAT nurse staff row (uatenv-detail-records.sql) to the uat-nurse local id,
#      then checks the W1-SEC-04 health scope: that row holds an ACTIVE, current assignment at
#      Mayur Vihar.
#   5. UAT X2: only while the provider emulators are on (UATENV_EMULATORS=1), puts a guardian
#      entry for uat-parent's login email with phone UATENV_PORTAL_PARENT_PHONE (E.164,
#      default a fictional +91 number) on the portal student, so SMS to uat-parent has a
#      phone on file. Without emulators the entry is removed, so real MSG91 keys never text
#      the fictional number. The phone is never printed.
# Idempotent. Run after the apps are healthy (deploy apps stage, reset-data) and after the
# UAT seed (uatenv-seed.sh or uatenv-seed-detail-records.sh).
set -euo pipefail
# shellcheck source=uatenv-lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/uatenv-lib.sh"
load_env_file "$UATENV_SEC/ops.env"
TENANT_ID="${UATENV_PORTAL_TENANT_ID:-00000000-0000-4000-8000-00000000a501}"
STUDENT_ID="${UATENV_PORTAL_STUDENT_ID:-00000000-0000-4000-8000-00000000a5b1}"
GATEWAY="${UATENV_GATEWAY_DIRECT:-http://127.0.0.1:29030}"
USERS_FILE="$UATENV_SEC/uat-users.tsv"
[[ -r "$USERS_FILE" ]] || uatenv_die "missing $USERS_FILE (run the keycloak stage first)"
PARENT_PHONE="${UATENV_PORTAL_PARENT_PHONE:-+919000030001}"
[[ "$PARENT_PHONE" =~ ^\+[1-9][0-9]{7,14}$ ]] ||
  uatenv_die "UATENV_PORTAL_PARENT_PHONE must be E.164 (+ then 8-15 digits)"
EMULATORS="${UATENV_EMULATORS:-$(env_file_get "$UATENV_SEC/uatenv.env" UATENV_EMULATORS 2>/dev/null || true)}"
[[ "$EMULATORS" == "1" ]] || EMULATORS=0

uatenv_log "provisioning local identities for uat-parent, uat-student, uat-teacher and uat-nurse (gateway password login)"
USERS_FILE="$USERS_FILE" GATEWAY="$GATEWAY" python3 - <<'PY'
import csv, json, os, sys, urllib.request, urllib.error
rows = list(csv.DictReader(open(os.environ["USERS_FILE"]), delimiter="\t"))
for prefix in ("uat-parent@", "uat-student@", "uat-teacher@", "uat-nurse@"):
    row = next((r for r in rows if r["username"].startswith(prefix)), None)
    if row is None:
        sys.exit(f"{prefix} user missing from uat-users.tsv")
    req = urllib.request.Request(
        os.environ["GATEWAY"] + "/api/v1/auth/password",
        data=json.dumps({"username": row["username"], "password": row["password"]}).encode(),
        headers={"content-type": "application/json"}, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=30) as res:
            status = res.status
    except urllib.error.HTTPError as e:
        status = e.code
    print(f"  {prefix.rstrip('@')}: gateway password login HTTP {status}")
    if status != 200:
        sys.exit(1)
PY

uatenv_psql "$MIGRATOR_DATABASE_URL" -q -At -v ON_ERROR_STOP=1 \
  -v tenant_id="$TENANT_ID" -v student_id="$STUDENT_ID" \
  -v parent_phone="$PARENT_PHONE" -v emulators="$EMULATORS" <<'SQL'
BEGIN;
SELECT set_config('app.tenant_id', :'tenant_id', true) \g /dev/null
CREATE TEMP TABLE uatenv_portal_ids ON COMMIT DROP AS
SELECT split_part(id, ':', 2) AS email, data->>'id' AS user_id
  FROM control_plane_documents
 WHERE collection = 'auth.keycloak_users'
   AND tenant_id::text = :'tenant_id'
   AND split_part(id, ':', 2) IN ('uat-parent@proctira-uat.test', 'uat-student@proctira-uat.test',
                                  'uat-teacher@proctira-uat.test', 'uat-nurse@proctira-uat.test');
DO $$
BEGIN
  IF (SELECT count(*) FROM uatenv_portal_ids WHERE user_id IS NOT NULL) <> 4 THEN
    RAISE EXCEPTION 'uat-parent / uat-student / uat-teacher / uat-nurse local identities not found';
  END IF;
END $$;
-- The parent portal serves a link only when the parent is an active member of a household
-- that holds active custody of the student (fail closed otherwise), so join that household.
CREATE TEMP TABLE uatenv_custody ON COMMIT DROP AS
SELECT household_id FROM guardian_student_custody
 WHERE tenant_id = :'tenant_id'::uuid AND student_id = :'student_id'::uuid AND status = 'active'
 ORDER BY created_at LIMIT 1;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM uatenv_custody) THEN
    RAISE EXCEPTION 'portal student has no active custody household';
  END IF;
END $$;
INSERT INTO guardian_household_members (id, tenant_id, household_id, parent_user_id, role, status)
SELECT gen_random_uuid(), :'tenant_id'::uuid, c.household_id, p.user_id, 'guardian', 'active'
  FROM uatenv_portal_ids p CROSS JOIN uatenv_custody c
 WHERE p.email = 'uat-parent@proctira-uat.test'
ON CONFLICT (tenant_id, household_id, parent_user_id) DO UPDATE SET status = 'active';
INSERT INTO parent_child_links (id, tenant_id, parent_user_id, student_id, relationship, status,
                                is_primary, can_consent_medical, can_view_fees, household_id)
SELECT gen_random_uuid(), :'tenant_id'::uuid, p.user_id, :'student_id'::uuid, 'guardian', 'active',
       true, true, true, c.household_id
  FROM uatenv_portal_ids p CROSS JOIN uatenv_custody c
 WHERE p.email = 'uat-parent@proctira-uat.test'
ON CONFLICT (tenant_id, parent_user_id, student_id)
  DO UPDATE SET status = 'active', household_id = EXCLUDED.household_id;
UPDATE students s
   SET custom_data = coalesce(s.custom_data, '{}'::jsonb) || jsonb_build_object('user_id', p.user_id)
  FROM uatenv_portal_ids p
 WHERE p.email = 'uat-student@proctira-uat.test'
   AND s.tenant_id = :'tenant_id'::uuid AND s.id = :'student_id'::uuid;
SELECT 'parent links: ' || count(*) FROM parent_child_links l JOIN uatenv_portal_ids p
    ON p.user_id = l.parent_user_id WHERE l.status = 'active';
SELECT 'student self-binding rows: ' || count(*) FROM students s JOIN uatenv_portal_ids p
    ON s.custom_data->>'user_id' = p.user_id WHERE s.tenant_id = :'tenant_id'::uuid;
-- UAT X2: the gateway SMS phone lookup reads a guardian entry on an actively linked student
-- whose contactEmail is the login email. Replace the fixed-id UAT entry: drop it, then add it
-- back only while the emulators are on (fictional number; no real SMS can reach it).
UPDATE students s
   SET custom_data = coalesce(s.custom_data, '{}'::jsonb) || jsonb_build_object('__profile',
         coalesce(s.custom_data->'__profile', '{}'::jsonb) || jsonb_build_object('guardians',
           coalesce((SELECT jsonb_agg(g)
                       FROM jsonb_array_elements(
                              CASE WHEN jsonb_typeof(s.custom_data->'__profile'->'guardians') = 'array'
                                   THEN s.custom_data->'__profile'->'guardians'
                                   ELSE '[]'::jsonb END) AS g
                      WHERE g->>'id' IS DISTINCT FROM '00000000-0000-4000-8000-00000000a5c1'),
                    '[]'::jsonb)
           || CASE WHEN :'emulators' = '1' THEN jsonb_build_array(jsonb_build_object(
                'id', '00000000-0000-4000-8000-00000000a5c1', 'firstName', 'UAT',
                'lastName', 'Parent', 'relationship', 'guardian',
                'contactEmail', 'uat-parent@proctira-uat.test', 'contactPhone', :'parent_phone'))
              ELSE '[]'::jsonb END)),
       updated_at = now()
 WHERE s.tenant_id = :'tenant_id'::uuid AND s.id = :'student_id'::uuid;
SELECT 'guardian contact rows: ' || count(*) FROM students s
 CROSS JOIN LATERAL jsonb_array_elements(
   CASE WHEN jsonb_typeof(s.custom_data->'__profile'->'guardians') = 'array'
        THEN s.custom_data->'__profile'->'guardians' ELSE '[]'::jsonb END) AS g
 WHERE s.tenant_id = :'tenant_id'::uuid AND s.id = :'student_id'::uuid
   AND g->>'id' = '00000000-0000-4000-8000-00000000a5c1';
-- UATENV-D39: PRC-M172 matches the caller's local user id against staff.user_id (one staff row
-- per user per tenant, uq_staff_user_id_per_tenant). Link uat-teacher to the UAT teacher row
-- only (fixed id 00000d390001 from uatenv-detail-records.sql); a different staff row already
-- holding that id is reported, never repointed.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM staff WHERE id = '00000000-0000-4000-8000-00000d390001'
                    AND deleted_at IS NULL) THEN
    RAISE EXCEPTION 'UAT teacher staff row missing: run uatenv-seed-detail-records.sh first';
  END IF;
END $$;
UPDATE staff s
   SET user_id = p.user_id::uuid, updated_at = now()
  FROM uatenv_portal_ids p
 WHERE p.email = 'uat-teacher@proctira-uat.test'
   AND s.tenant_id = :'tenant_id'::uuid AND s.id = '00000000-0000-4000-8000-00000d390001'
   AND s.user_id IS DISTINCT FROM p.user_id::uuid
   AND NOT EXISTS (SELECT 1 FROM staff o WHERE o.tenant_id = s.tenant_id
                      AND o.user_id = p.user_id::uuid AND o.id <> s.id);
DO $$
DECLARE
  classes int;
BEGIN
  SELECT count(DISTINCT a.class_id) INTO classes
    FROM uatenv_portal_ids p
    JOIN staff s ON s.user_id = p.user_id::uuid AND s.deleted_at IS NULL
    JOIN staff_assignments a ON a.staff_id = s.id AND a.tenant_id = s.tenant_id
   WHERE p.email = 'uat-teacher@proctira-uat.test'
     AND s.tenant_id = current_setting('app.tenant_id')::uuid
     AND s.id = '00000000-0000-4000-8000-00000d390001'
     AND a.status = 'ACTIVE' AND (a.end_date IS NULL OR a.end_date >= CURRENT_DATE)
     AND a.class_id IS NOT NULL;
  IF classes = 0 THEN
    RAISE EXCEPTION 'uat-teacher has no ACTIVE class assignment through the UAT teacher staff row (another staff row may hold its user id)';
  END IF;
  RAISE NOTICE 'uat-teacher linked: ACTIVE class assignments=%', classes;
END $$;
SELECT 'teacher staff links: ' || count(*) FROM staff s JOIN uatenv_portal_ids p
    ON s.user_id = p.user_id::uuid WHERE p.email = 'uat-teacher@proctira-uat.test';
-- AIT-T12-001: a school-bound nurse is scoped by its staff assignments (W1-SEC-04). Link
-- uat-nurse to the UAT nurse row only (fixed id 00000d390101 from uatenv-detail-records.sql):
-- the health package reads custom_data.userId, the staff screens and PRC-M172 read user_id, so
-- set both. A different staff row already holding that id is reported, never repointed.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM staff WHERE id = '00000000-0000-4000-8000-00000d390101'
                    AND deleted_at IS NULL) THEN
    RAISE EXCEPTION 'UAT nurse staff row missing: run uatenv-seed-detail-records.sh first';
  END IF;
END $$;
UPDATE staff s
   SET user_id = p.user_id::uuid,
       custom_data = coalesce(s.custom_data, '{}'::jsonb) || jsonb_build_object('userId', p.user_id),
       updated_at = now()
  FROM uatenv_portal_ids p
 WHERE p.email = 'uat-nurse@proctira-uat.test'
   AND s.tenant_id = :'tenant_id'::uuid AND s.id = '00000000-0000-4000-8000-00000d390101'
   AND (s.user_id IS DISTINCT FROM p.user_id::uuid
        OR s.custom_data->>'userId' IS DISTINCT FROM p.user_id)
   AND NOT EXISTS (SELECT 1 FROM staff o WHERE o.tenant_id = s.tenant_id
                      AND (o.user_id = p.user_id::uuid OR o.custom_data->>'userId' = p.user_id)
                      AND o.id <> s.id);
DO $$
DECLARE
  schools int;
BEGIN
  SELECT count(DISTINCT a.institution_id) INTO schools
    FROM uatenv_portal_ids p
    JOIN staff s ON s.user_id = p.user_id::uuid AND s.custom_data->>'userId' = p.user_id
                AND s.deleted_at IS NULL
    JOIN staff_assignments a ON a.staff_id = s.id AND a.tenant_id = s.tenant_id
   WHERE p.email = 'uat-nurse@proctira-uat.test'
     AND s.tenant_id = current_setting('app.tenant_id')::uuid
     AND s.id = '00000000-0000-4000-8000-00000d390101'
     AND a.institution_id = '00000000-0000-4000-8000-00000000a551'
     AND a.status = 'ACTIVE' AND (a.end_date IS NULL OR a.end_date >= CURRENT_DATE);
  IF schools = 0 THEN
    RAISE EXCEPTION 'uat-nurse has no ACTIVE institution assignment at Mayur Vihar through the UAT nurse staff row (another staff row may hold its user id)';
  END IF;
  RAISE NOTICE 'uat-nurse linked: ACTIVE institution assignments=%', schools;
END $$;
SELECT 'nurse staff links: ' || count(*) FROM staff s JOIN uatenv_portal_ids p
    ON s.user_id = p.user_id::uuid AND s.custom_data->>'userId' = p.user_id
 WHERE p.email = 'uat-nurse@proctira-uat.test';
COMMIT;
SQL
uatenv_log "portal users linked to student $STUDENT_ID; uat-teacher and uat-nurse linked to their UAT staff rows"
