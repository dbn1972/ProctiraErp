-- T3 lane-local supplement (not product code). Fills the tables that migrations
-- 334-375 scan, validate or index but tools/scripts/seed-prodlike-volume.sql leaves
-- empty, at the PRT-A01 largest-tenant size (25,000 students, here 2 institutions
-- of 12,500). Runs as the migrator with app.tenant_id bound (FORCE RLS WITH CHECK
-- holds), one transaction per tenant. Synthetic only.
--
-- Per tenant: 1,700 staff; 830 rooms; 2 bell schedules x 8 periods; 830 sections;
-- 33,200 section_meetings (830 x 5 days x 8 periods, no teacher/room/section clash);
-- 60,000 library_items, 120,000 library_copies, 150,000 library_loans (7,500 open,
-- one per copy); 20,000 report_runs; 20 hostels; 150 transport_routes, 3,000 stops,
-- 150 vehicles.
\set ON_ERROR_STOP on
BEGIN;
SELECT set_config('app.tenant_id', :'tenant_id', true) \g /dev/null

SELECT EXISTS (SELECT 1 FROM staff WHERE tenant_id = :'tenant_id'::uuid AND identity_number = 'PLS-000001') AS done \gset
\if :done
  \echo seed-supplement: tenant :tenant_id already supplemented
  COMMIT;
  \quit
\endif

CREATE TEMP TABLE sx_inst ON COMMIT DROP AS
SELECT row_number() OVER (ORDER BY i.code) - 1 AS k, i.id
  FROM institutions i WHERE i.tenant_id = :'tenant_id'::uuid;
SELECT id AS year_id FROM academic_periods WHERE tenant_id = :'tenant_id'::uuid AND code = 'PL-YEAR' \gset

-- Staff: 850 per institution (index 0..1699).
CREATE TEMP TABLE sx_staff ON COMMIT DROP AS
SELECT n, gen_random_uuid() AS id FROM generate_series(0, 1699) AS n;
INSERT INTO staff (id, tenant_id, first_name, last_name, date_of_birth, identity_number)
SELECT s.id, :'tenant_id', 'Prodlike', 'Staff ' || s.n, DATE '1975-01-01' + (s.n % 9000),
       'PLS-' || lpad((s.n + 1)::text, 6, '0')
  FROM sx_staff s;

-- Rooms and sections: 415 per institution.
CREATE TEMP TABLE sx_section ON COMMIT DROP AS
SELECT i.k AS ik, i.id AS institution_id, s AS si, gen_random_uuid() AS id, gen_random_uuid() AS room_id
  FROM sx_inst i CROSS JOIN generate_series(0, 414) AS s;
INSERT INTO rooms (id, tenant_id, institution_id, code, name)
SELECT room_id, :'tenant_id', institution_id, 'PLR-' || si, 'Room ' || si FROM sx_section;
INSERT INTO sections (id, tenant_id, institution_id, academic_period_id, code, name, status, default_room_id)
SELECT id, :'tenant_id', institution_id, :'year_id', 'PLSEC-' || si, 'Section ' || si, 'PUBLISHED', room_id
  FROM sx_section;

-- Bell schedule per institution, 8 non-overlapping 45-minute periods from 08:00.
CREATE TEMP TABLE sx_bell ON COMMIT DROP AS
SELECT i.k AS ik, i.id AS institution_id, gen_random_uuid() AS id FROM sx_inst i;
INSERT INTO bell_schedules (id, tenant_id, institution_id, academic_period_id, code, name)
SELECT id, :'tenant_id', institution_id, :'year_id', 'PL-BELL', 'Prodlike bells' FROM sx_bell;
CREATE TEMP TABLE sx_period ON COMMIT DROP AS
SELECT b.ik, b.id AS schedule_id, p, gen_random_uuid() AS id FROM sx_bell b CROSS JOIN generate_series(0, 7) AS p;
INSERT INTO bell_periods (id, tenant_id, bell_schedule_id, code, name, period_order, start_time, end_time)
SELECT id, :'tenant_id', schedule_id, 'P' || (p + 1), 'Period ' || (p + 1), p + 1,
       TIME '08:00' + make_interval(mins => p * 50), TIME '08:45' + make_interval(mins => p * 50)
  FROM sx_period;

-- Meetings: teacher = staff[ik*850 + (si + p*101) mod 850] -> one section per teacher per period.
INSERT INTO section_meetings (tenant_id, section_id, bell_period_id, day_of_week, room_id, teacher_staff_id, status)
SELECT :'tenant_id', s.id, bp.id, d, s.room_id, st.id, 'active'
  FROM sx_section s
  JOIN sx_period bp ON bp.ik = s.ik
  CROSS JOIN generate_series(1, 5) AS d
  JOIN sx_staff st ON st.n = s.ik * 850 + ((s.si + bp.p * 101) % 850);

-- Library: 60,000 items x 2 copies; 150,000 loans, 7,500 open on distinct copies.
CREATE TEMP TABLE sx_item ON COMMIT DROP AS
SELECT n, gen_random_uuid() AS id FROM generate_series(0, 59999) AS n;
INSERT INTO library_items (id, tenant_id, title, copies, available)
SELECT id, :'tenant_id', 'Prodlike Title ' || n, 2, 2 FROM sx_item;
CREATE TEMP TABLE sx_copy ON COMMIT DROP AS
SELECT i.n * 2 + c AS cn, i.id AS item_id, gen_random_uuid() AS id
  FROM sx_item i CROSS JOIN generate_series(0, 1) AS c;
INSERT INTO library_copies (id, tenant_id, item_id, barcode)
SELECT id, :'tenant_id', item_id, 'PLB-' || lpad(cn::text, 7, '0') FROM sx_copy;
CREATE TEMP TABLE sx_stu ON COMMIT DROP AS
SELECT row_number() OVER (ORDER BY id) - 1 AS n, id FROM students WHERE tenant_id = :'tenant_id'::uuid;
SELECT count(*) AS stu_n FROM sx_stu \gset
INSERT INTO library_loans (id, tenant_id, item_id, copy_id, student_id, checkout_at, due_at, status)
SELECT gen_random_uuid(), :'tenant_id', c.item_id, c.id, st.id,
       TIMESTAMPTZ '2024-06-01' + make_interval(hours => l.n % 20000),
       TIMESTAMPTZ '2024-06-15' + make_interval(hours => l.n % 20000),
       CASE WHEN l.n < 7500 THEN (CASE WHEN l.n % 5 = 0 THEN 'overdue' ELSE 'checked_out' END) ELSE 'returned' END
  FROM generate_series(0, 149999) AS l(n)
  JOIN sx_copy c ON c.cn = (l.n * 16) % 120000 + (l.n * 16 / 120000) % 2
  JOIN sx_stu st ON st.n = l.n % :stu_n;

-- Report runs.
INSERT INTO report_runs (id, tenant_id, report_key, format, source, status, created_at)
SELECT gen_random_uuid(), :'tenant_id', 'prodlike.report.' || (n % 40),
       (ARRAY['csv', 'xlsx', 'pdf'])[1 + n % 3], CASE WHEN n % 4 = 0 THEN 'schedule' ELSE 'manual' END,
       CASE WHEN n % 50 = 0 THEN 'failed' WHEN n % 997 = 0 THEN 'running' ELSE 'completed' END,
       TIMESTAMPTZ '2026-04-01' + make_interval(mins => n * 13)
  FROM generate_series(0, 19999) AS n;

-- Hostels and transport.
INSERT INTO hostels (id, tenant_id, name, code, capacity)
SELECT gen_random_uuid(), :'tenant_id', 'Prodlike Hostel ' || n, 'PLH-' || n, 200 FROM generate_series(1, 20) AS n;
CREATE TEMP TABLE sx_route ON COMMIT DROP AS
SELECT n, gen_random_uuid() AS id FROM generate_series(1, 150) AS n;
INSERT INTO transport_routes (id, tenant_id, name, start_location, end_location, operating_days, departure_time, return_time)
SELECT id, :'tenant_id', 'Route ' || n, 'Depot', 'Campus', ARRAY['mon', 'tue', 'wed', 'thu', 'fri'],
       lpad((6 + n % 2)::text, 2, '0') || ':' || lpad((n % 60)::text, 2, '0'), '15:30'
  FROM sx_route;
INSERT INTO transport_stops (id, tenant_id, route_id, name, stop_order, pickup_time, dropoff_time)
SELECT gen_random_uuid(), :'tenant_id', r.id, 'Stop ' || s, s,
       '07:' || lpad((s * 2)::text, 2, '0'), '16:' || lpad((s * 2)::text, 2, '0')
  FROM sx_route r CROSS JOIN generate_series(1, 20) AS s;
INSERT INTO transport_vehicles (id, tenant_id, registration_number, capacity, insurance_expiry, last_service_date)
SELECT gen_random_uuid(), :'tenant_id', 'PL-VEH-' || n, 50, '2027-0' || (1 + n % 9) || '-15', '2026-0' || (1 + n % 9) || '-01'
  FROM generate_series(1, 150) AS n;

COMMIT;
\echo seed-supplement: tenant :tenant_id done
