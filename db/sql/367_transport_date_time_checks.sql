-- PRC-M506: campus-ops transport columns store wall-clock times and calendar
-- dates as TEXT (006) with no database check, so any writer that skipped the
-- API pattern (HH:MM / YYYY-MM-DD) could store '25:99', 'tomorrow' or
-- '2026-02-30'.
--
-- This file is expand-only: it adds CHECK constraints on the existing TEXT
-- columns, so the previous release keeps working during a rolling deploy.
--   transport_routes_departure_time_chk / _return_time_chk     HH:MM[:SS]
--   transport_stops_pickup_time_chk / _dropoff_time_chk        HH:MM[:SS]
--   transport_vehicles_insurance_expiry_chk                    YYYY-MM-DD, a real date
--   transport_vehicles_last_service_date_chk                   YYYY-MM-DD, a real date
-- NULL stays allowed (the columns are optional). Changing the column types to
-- TIME / DATE is a contract-phase change (docs/operations/migration-deploy-
-- procedure.md): it needs a release whose code reads both shapes first, so it
-- is left for a later migration.
--
-- Data safety: each CHECK is added NOT VALID (new writes only), then a
-- preflight counts existing violations with FORCE ROW LEVEL SECURITY lifted and
-- restored in the same transaction and fails the migration with the table,
-- column and count (no row is changed); only then VALIDATE. A value that passes
-- the format check but is not a real date (2026-02-30) makes VALIDATE fail with
-- 22008, which also rolls the whole file back.
--
-- Rollback (forward migration): ALTER TABLE ... DROP CONSTRAINT IF EXISTS <name>
-- for the six constraints.
DO $m506_add$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'transport_routes_departure_time_chk') THEN
    ALTER TABLE transport_routes ADD CONSTRAINT transport_routes_departure_time_chk
      CHECK (departure_time IS NULL OR departure_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9])?$') NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'transport_routes_return_time_chk') THEN
    ALTER TABLE transport_routes ADD CONSTRAINT transport_routes_return_time_chk
      CHECK (return_time IS NULL OR return_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9])?$') NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'transport_stops_pickup_time_chk') THEN
    ALTER TABLE transport_stops ADD CONSTRAINT transport_stops_pickup_time_chk
      CHECK (pickup_time IS NULL OR pickup_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9])?$') NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'transport_stops_dropoff_time_chk') THEN
    ALTER TABLE transport_stops ADD CONSTRAINT transport_stops_dropoff_time_chk
      CHECK (dropoff_time IS NULL OR dropoff_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9])?$') NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'transport_vehicles_insurance_expiry_chk') THEN
    ALTER TABLE transport_vehicles ADD CONSTRAINT transport_vehicles_insurance_expiry_chk
      CHECK (insurance_expiry IS NULL OR (
        insurance_expiry ~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$'
        AND to_char(to_date(insurance_expiry, 'YYYY-MM-DD'), 'YYYY-MM-DD') = insurance_expiry)) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'transport_vehicles_last_service_date_chk') THEN
    ALTER TABLE transport_vehicles ADD CONSTRAINT transport_vehicles_last_service_date_chk
      CHECK (last_service_date IS NULL OR (
        last_service_date ~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$'
        AND to_char(to_date(last_service_date, 'YYYY-MM-DD'), 'YYYY-MM-DD') = last_service_date)) NOT VALID;
  END IF;
END
$m506_add$;
DO $m506_validate$
DECLARE
  spec record;
  was_forced boolean;
  bad bigint;
BEGIN
  FOR spec IN
    SELECT * FROM (VALUES
      ('transport_routes', 'departure_time', 'transport_routes_departure_time_chk',
       '^([01][0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9])?$'),
      ('transport_routes', 'return_time', 'transport_routes_return_time_chk',
       '^([01][0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9])?$'),
      ('transport_stops', 'pickup_time', 'transport_stops_pickup_time_chk',
       '^([01][0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9])?$'),
      ('transport_stops', 'dropoff_time', 'transport_stops_dropoff_time_chk',
       '^([01][0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9])?$'),
      ('transport_vehicles', 'insurance_expiry', 'transport_vehicles_insurance_expiry_chk',
       '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$'),
      ('transport_vehicles', 'last_service_date', 'transport_vehicles_last_service_date_chk',
       '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$')
    ) AS s(tbl, col, con, pattern)
  LOOP
    SELECT relforcerowsecurity INTO was_forced
      FROM pg_class WHERE oid = format('public.%I', spec.tbl)::regclass;
    IF was_forced THEN
      EXECUTE format('ALTER TABLE %I NO FORCE ROW LEVEL SECURITY', spec.tbl);
    END IF;
    EXECUTE format('SELECT count(*) FROM %I WHERE %I IS NOT NULL AND %I !~ %L',
                   spec.tbl, spec.col, spec.col, spec.pattern)
      INTO bad;
    IF bad > 0 THEN
      RAISE EXCEPTION
        'PRC-M506: %.% has % value(s) in the wrong format; fix them before re-running',
        spec.tbl, spec.col, bad;
    END IF;
    EXECUTE format('ALTER TABLE %I VALIDATE CONSTRAINT %I', spec.tbl, spec.con);
    IF was_forced THEN
      EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', spec.tbl);
    END IF;
  END LOOP;
END
$m506_validate$;
INSERT INTO schema_migrations (filename)
VALUES ('367_transport_date_time_checks.sql')
ON CONFLICT (filename) DO NOTHING;
