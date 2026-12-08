-- =============================================================================
-- Production-like synthetic volume for ONE tenant (restore drill at volume,
-- release rehearsal). Driven by tools/scripts/seed-prodlike-volume.sh, which
-- runs this file once per tenant as the MIGRATOR with the tenant GUC bound,
-- so FORCE RLS WITH CHECK policies and every tenant FK hold.
--
-- psql variables (set by the runner):
--   tenant_id   uuid of the tenant to create
--   slug        tenant slug (prodlike-<n>)
--   students    students in the tenant (SCALE=1: 2000, split over 2 institutions)
--   days        school days of student_attendance (SCALE=1: 180)
--
-- Per tenant at SCALE=1: 1 area, 2 institutions, 1 academic year + 3 terms,
-- 10 grades, 40 classes, 8 subjects, 2,000 students each with a guardian
-- household (+ member + custody), 2,000 enrolments, 180 days of attendance
-- (360,000 rows), 4 fee invoices per student with a succeeded payment on 75%
-- of them, and 3 terms x 8 subjects of marks (48,000 grade_entries).
-- Synthetic only: names are "Prodlike Student <n>", no real personal data.
-- The whole tenant is one transaction; a re-run for an existing slug is a no-op.
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;
SELECT set_config('app.tenant_id', :'tenant_id', true);

-- Re-run guard: skip a tenant that is already seeded.
SELECT EXISTS (SELECT 1 FROM tenants WHERE slug = :'slug') AS already_seeded \gset
\if :already_seeded
  \echo seed-prodlike-volume: tenant :slug already present, skipping
  COMMIT;
  \quit
\endif

INSERT INTO tenants (id, name, slug, status, timezone)
VALUES (:'tenant_id', 'Prodlike Tenant ' || :'slug', :'slug', 'active', 'Asia/Kolkata');

INSERT INTO geographic_areas (tenant_id, name, code, level, path, lft, rgt)
VALUES (:'tenant_id', 'Prodlike District', 'PL-DIST', 0, 'PL-DIST', 1, 2);

INSERT INTO institutions (tenant_id, name, code, area_id, type, sector, ownership)
SELECT :'tenant_id', 'Prodlike School ' || i, 'PL-SCH-' || i,
       (SELECT id FROM geographic_areas WHERE tenant_id = :'tenant_id' AND code = 'PL-DIST'),
       'school', 'k12', 'private'
FROM generate_series(1, 2) AS i;

INSERT INTO academic_periods (tenant_id, name, code, start_date, end_date, kind)
VALUES (:'tenant_id', 'Prodlike Year', 'PL-YEAR', DATE '2026-04-01', DATE '2027-03-31', 'year');
INSERT INTO academic_periods (tenant_id, name, code, start_date, end_date, kind, parent_id)
SELECT :'tenant_id', 'Prodlike Term ' || t, 'PL-TERM-' || t,
       DATE '2026-04-01' + (t - 1) * 120, DATE '2026-04-01' + t * 120 - 1, 'term',
       (SELECT id FROM academic_periods WHERE tenant_id = :'tenant_id' AND code = 'PL-YEAR')
FROM generate_series(1, 3) AS t;

INSERT INTO grades (tenant_id, name, code, "order")
SELECT :'tenant_id', 'Grade ' || g, 'PL-G' || g, g FROM generate_series(1, 10) AS g;

INSERT INTO subjects (tenant_id, name, code)
SELECT :'tenant_id', 'Subject ' || s, 'PL-SUB-' || s FROM generate_series(1, 8) AS s;

-- 2 institutions x 10 grades x 2 sections = 40 classes.
INSERT INTO classes (tenant_id, institution_id, grade_id, academic_period_id, name, capacity)
SELECT :'tenant_id', inst.id, g.id,
       (SELECT id FROM academic_periods WHERE tenant_id = :'tenant_id' AND code = 'PL-YEAR'),
       g.code || '-' || sec, 60
FROM institutions inst
CROSS JOIN grades g
CROSS JOIN (VALUES ('A'), ('B')) AS s(sec)
WHERE inst.tenant_id = :'tenant_id' AND g.tenant_id = :'tenant_id';

CREATE TEMP TABLE pl_class ON COMMIT DROP AS
SELECT row_number() OVER (ORDER BY c.institution_id, c.name) - 1 AS idx,
       c.id, c.institution_id, c.grade_id, c.academic_period_id
FROM classes c WHERE c.tenant_id = :'tenant_id';

CREATE TEMP TABLE pl_student ON COMMIT DROP AS
SELECT n, gen_random_uuid() AS id FROM generate_series(1, :students) AS n;

INSERT INTO students (id, tenant_id, first_name, last_name, date_of_birth, gender, admission_number)
SELECT s.id, :'tenant_id', 'Prodlike', 'Student ' || s.n,
       DATE '2010-01-01' + (s.n % 3000), CASE WHEN s.n % 2 = 0 THEN 'female' ELSE 'male' END,
       'PL-' || lpad(s.n::text, 6, '0')
FROM pl_student s;

INSERT INTO enrollments (tenant_id, student_id, institution_id, grade_id, class_id, academic_period_id, status)
SELECT :'tenant_id', s.id, c.institution_id, c.grade_id, c.id, c.academic_period_id, 'ENROLLED'
FROM pl_student s JOIN pl_class c ON c.idx = s.n % 40;

-- Guardians: one household per student, one member, sole custody.
CREATE TEMP TABLE pl_household ON COMMIT DROP AS
SELECT s.n, s.id AS student_id, gen_random_uuid() AS id FROM pl_student s;
INSERT INTO guardian_households (id, tenant_id, label)
SELECT h.id, :'tenant_id', 'Prodlike household ' || h.n FROM pl_household h;
INSERT INTO guardian_household_members (id, tenant_id, household_id, parent_user_id, role)
SELECT gen_random_uuid(), :'tenant_id', h.id, 'prodlike-parent-' || :'slug' || '-' || h.n, 'primary'
FROM pl_household h;
INSERT INTO guardian_student_custody (id, tenant_id, student_id, household_id, custody_type)
SELECT gen_random_uuid(), :'tenant_id', h.student_id, h.id, 'sole' FROM pl_household h;

-- Attendance: :days school days (Mon-Fri from 2026-06-01), one row per student per day.
INSERT INTO student_attendance (tenant_id, student_id, institution_id, class_id, academic_period_id, date, status, recorded_by)
SELECT :'tenant_id', s.id, c.institution_id, c.id, c.academic_period_id, d.day,
       CASE WHEN (s.n + d.k) % 20 = 0 THEN 'ABSENT' WHEN (s.n + d.k) % 33 = 0 THEN 'LATE' ELSE 'PRESENT' END,
       '00000000-0000-4000-8000-00000000a11e'::uuid
FROM pl_student s
JOIN pl_class c ON c.idx = s.n % 40
CROSS JOIN (
  SELECT row_number() OVER (ORDER BY day) AS k, day
  FROM (
    SELECT day::date AS day FROM generate_series(DATE '2026-06-01', DATE '2027-03-31', INTERVAL '1 day') AS day
    WHERE extract(isodow FROM day) < 6
  ) wd
  ORDER BY day
  LIMIT :days
) d;

-- Fees: 4 invoices per student; a succeeded payment for 75% of the invoices.
CREATE TEMP TABLE pl_invoice ON COMMIT DROP AS
SELECT s.n, q.q, s.id AS student_id, c.id AS class_id, c.grade_id, gen_random_uuid() AS id
FROM pl_student s JOIN pl_class c ON c.idx = s.n % 40 CROSS JOIN generate_series(1, 4) AS q(q);
INSERT INTO parent_fee_invoices (id, tenant_id, student_id, title, amount_cents, status, due_at, class_id, grade_id, invoice_number)
SELECT i.id, :'tenant_id', i.student_id, 'Quarter ' || i.q || ' tuition', 1250000,
       CASE WHEN (i.n + i.q) % 4 <> 0 THEN 'paid' ELSE 'open' END,
       TIMESTAMPTZ '2026-04-15' + (i.q - 1) * INTERVAL '3 months', i.class_id, i.grade_id,
       'PL-' || :'slug' || '-' || i.n || '-' || i.q
FROM pl_invoice i;
INSERT INTO parent_fee_payments (id, invoice_id, tenant_id, payer_user_id, amount_cents, method, status, paid_at, idempotency_key)
SELECT gen_random_uuid(), i.id, :'tenant_id', 'prodlike-parent-' || :'slug' || '-' || i.n, 1250000,
       CASE WHEN i.n % 3 = 0 THEN 'upi' WHEN i.n % 3 = 1 THEN 'card' ELSE 'cash' END,
       'succeeded', TIMESTAMPTZ '2026-04-20' + (i.q - 1) * INTERVAL '3 months', 'pl-pay-' || i.id
FROM pl_invoice i WHERE (i.n + i.q) % 4 <> 0;

-- Marks: 3 terms x 8 subjects per student, published (report-card ready).
INSERT INTO grade_entries (tenant_id, student_id, assessment_code, numeric_score, letter_grade, entered_at, published_at, metadata)
SELECT :'tenant_id', s.id, 'PL-TERM-' || t || ':PL-SUB-' || sub,
       40 + ((s.n * 7 + t * 13 + sub * 17) % 61),
       NULL, TIMESTAMPTZ '2026-07-31' + (t - 1) * INTERVAL '4 months',
       TIMESTAMPTZ '2026-08-05' + (t - 1) * INTERVAL '4 months',
       jsonb_build_object('workflowStatus', 'PUBLISHED', 'seed', 'prodlike')
FROM pl_student s CROSS JOIN generate_series(1, 3) AS t CROSS JOIN generate_series(1, 8) AS sub;

COMMIT;
\echo seed-prodlike-volume: tenant :slug seeded
