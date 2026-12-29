-- PRC-L555: a board grading scale's bands are contiguous and cover 0-100.
--
-- 270 stopped two bands of one scale from overlapping, but a scale could still
-- leave a gap (a percentage that maps to no band) or stop short of 0 or 100.
-- Owner decision 2026-11-21: contiguous integer bands covering [0,100] with no
-- gaps per board scale; the board confirms the scales during UAT.
--
-- Rule, for every grading scale that has at least one band (ordered by
-- min_percent; percentages are NUMERIC(5,2)):
--   * every band starts on a whole percentage (min_percent has no fraction);
--   * the lowest band starts at 0 and the highest band ends at 100;
--   * each band starts 0.01 after the previous band ends (e.g. 0-32.99 /
--     33-40.99 / ... / 91-100), so there is no gap. Overlaps stay with 270.
-- A scale with no bands is allowed (scale created first, bands added later,
-- or every band removed). Every board scale seeded by db/seeds/002, 003 and
-- 006 already meets the rule.
--
-- Fix: a DEFERRABLE INITIALLY DEFERRED constraint trigger (the 023/320
-- pattern). At COMMIT it re-checks each scale whose bands the transaction
-- inserted, updated (old and new scale) or deleted, and raises 23514 so the
-- whole transaction rolls back. A scale is therefore written in one
-- transaction. No application path writes grading_scale_bands (gradebook only
-- reads); seeds and fixtures write whole scales.
--
-- Existing rows are not re-checked or changed. The file reports (NOTICE) how
-- many existing scales break the rule, with FORCE RLS lifted for the owner
-- scan and restored in the same transaction; they are checked again when one
-- of their bands is next written. Operator query:
--   SELECT grading_scale_id, grading_scale_band_coverage_problem(grading_scale_id)
--     FROM (SELECT DISTINCT grading_scale_id FROM grading_scale_bands) s
--    WHERE grading_scale_band_coverage_problem(grading_scale_id) IS NOT NULL;
--
-- RLS: the trigger reads the scale's bands as the writing role, so it sees
-- the tenant bound in app.tenant_id at COMMIT (the runtime and seed paths
-- bind the row's tenant).
--
-- Rollback (forward migration):
--   DROP TRIGGER IF EXISTS trg_grading_scale_bands_coverage ON grading_scale_bands;
--   DROP FUNCTION IF EXISTS grading_scale_bands_coverage();
--   DROP FUNCTION IF EXISTS grading_scale_band_coverage_problem(uuid);
CREATE OR REPLACE FUNCTION grading_scale_band_coverage_problem(p_scale uuid) RETURNS text AS $$
DECLARE
  band_count  bigint;
  lowest      numeric;
  highest     numeric;
  fractional  bigint;
  gaps        bigint;
BEGIN
  WITH b AS (
    SELECT min_percent, max_percent,
           lead(min_percent) OVER (ORDER BY min_percent, max_percent) AS next_min
      FROM grading_scale_bands
     WHERE grading_scale_id = p_scale
  )
  SELECT count(*), min(min_percent), max(max_percent),
         count(*) FILTER (WHERE min_percent <> trunc(min_percent)),
         count(*) FILTER (WHERE next_min IS NOT NULL AND next_min <> max_percent + 0.01)
    INTO band_count, lowest, highest, fractional, gaps
    FROM b;
  IF band_count = 0 THEN
    RETURN NULL;
  END IF;
  IF lowest <> 0 OR highest <> 100 THEN
    RETURN format('bands cover %s-%s, not 0-100', lowest, highest);
  END IF;
  IF fractional > 0 THEN
    RETURN format('%s band(s) do not start on a whole percentage', fractional);
  END IF;
  IF gaps > 0 THEN
    RETURN format('%s gap(s) between consecutive bands', gaps);
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql STABLE;
CREATE OR REPLACE FUNCTION grading_scale_bands_coverage() RETURNS trigger AS $$
DECLARE
  problem text;
BEGIN
  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    problem := grading_scale_band_coverage_problem(NEW.grading_scale_id);
    IF problem IS NOT NULL THEN
      RAISE EXCEPTION 'grading scale % bands must be contiguous and cover 0-100: %',
        NEW.grading_scale_id, problem
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    problem := grading_scale_band_coverage_problem(OLD.grading_scale_id);
    IF problem IS NOT NULL THEN
      RAISE EXCEPTION 'grading scale % bands must be contiguous and cover 0-100: %',
        OLD.grading_scale_id, problem
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS trg_grading_scale_bands_coverage ON grading_scale_bands;
CREATE CONSTRAINT TRIGGER trg_grading_scale_bands_coverage
  AFTER INSERT OR UPDATE OR DELETE ON grading_scale_bands
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION grading_scale_bands_coverage();
DO $l555_coverage_report$
DECLARE
  was_forced boolean;
  bad_scales bigint;
BEGIN
  SELECT relforcerowsecurity INTO was_forced FROM pg_class WHERE oid = 'public.grading_scale_bands'::regclass;
  IF was_forced THEN
    ALTER TABLE grading_scale_bands NO FORCE ROW LEVEL SECURITY;
  END IF;
  SELECT count(*) INTO bad_scales
    FROM (SELECT DISTINCT grading_scale_id FROM grading_scale_bands) s
   WHERE grading_scale_band_coverage_problem(s.grading_scale_id) IS NOT NULL;
  IF was_forced THEN
    ALTER TABLE grading_scale_bands FORCE ROW LEVEL SECURITY;
  END IF;
  RAISE NOTICE 'PRC-L555: % existing grading scale(s) do not meet the 0-100 coverage rule', bad_scales;
END
$l555_coverage_report$;
