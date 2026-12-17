-- PRC-L350: marks, weights and grade-scale bounds are stored as exact NUMERIC.
--
-- 20260612 created these as DOUBLE PRECISION, so sums and comparisons drifted
-- (0.1 + 0.2 <> 0.3 in the database) and a stored 33.33 weight was not 33.33.
-- They become NUMERIC(10,4): up to 999999.9999, four decimals.
--
--   examination_academic_records.score
--   grading_schemes.min_value, max_value
--   assessment_items.weight, max_score, min_score
--   assessment_results.score
--
-- Conversion review: double -> numeric(10,4) rounds to four decimals (marks
-- and weights are entered with at most two). A value of 1,000,000 or more
-- does not fit and fails the migration instead of being truncated; no row is
-- changed in that case (the file runs in one transaction). The type change
-- rewrites each table under ACCESS EXCLUSIVE (waived in
-- tools/scripts/migration-ddl-hazard-waiver.json: per-tenant marks and scheme
-- tables, brief window).
--
-- Rollback (forward migration; loses nothing at four decimals):
--   ALTER TABLE ... ALTER COLUMN ... TYPE DOUBLE PRECISION;
ALTER TABLE "examination_academic_records"
  ALTER COLUMN "score" TYPE NUMERIC(10, 4) USING round("score"::numeric, 4);
ALTER TABLE "grading_schemes"
  ALTER COLUMN "min_value" TYPE NUMERIC(10, 4) USING round("min_value"::numeric, 4);
ALTER TABLE "grading_schemes"
  ALTER COLUMN "max_value" TYPE NUMERIC(10, 4) USING round("max_value"::numeric, 4);
ALTER TABLE "assessment_items"
  ALTER COLUMN "weight" TYPE NUMERIC(10, 4) USING round("weight"::numeric, 4);
ALTER TABLE "assessment_items"
  ALTER COLUMN "max_score" TYPE NUMERIC(10, 4) USING round("max_score"::numeric, 4);
ALTER TABLE "assessment_items"
  ALTER COLUMN "min_score" TYPE NUMERIC(10, 4) USING round("min_score"::numeric, 4);
ALTER TABLE "assessment_results"
  ALTER COLUMN "score" TYPE NUMERIC(10, 4) USING round("score"::numeric, 4);
