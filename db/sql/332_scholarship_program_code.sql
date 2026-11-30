-- PRC-M482: scholarship programmes get a real programme code column.
--
-- 016's scholarship_programs has no code. The web client stored the code as a
-- "Code: X" line inside description and parsed it back, so editing the
-- description dropped or duplicated the code. Fix (owner topic 10 Option A:
-- additive fields): a nullable `code` column, upper-case letters, digits and
-- hyphens, 1-32 characters, starting with a letter or digit. 333 adds the
-- per-tenant unique index online.
--
-- Data safety: ADD COLUMN without a default is metadata-only (no rewrite).
-- Every existing row has code NULL, so the CHECK validation cannot fail.
-- Codes still embedded in legacy descriptions are not parsed here: two rows
-- of one tenant could carry the same embedded code and would then break
-- 333's unique index. The web client reads a legacy "Code:" line as a
-- fallback and writes it to this column on the next save of that programme.
-- The validation scan lifts FORCE ROW LEVEL SECURITY and restores it in the
-- same transaction (the 100/117/325 pattern). Idempotent.
--
-- Rollback (forward migration): DROP INDEX scholarship_programs_tenant_code_uidx;
-- ALTER TABLE scholarship_programs DROP COLUMN code (drops any stored codes).
ALTER TABLE scholarship_programs ADD COLUMN IF NOT EXISTS code TEXT;

ALTER TABLE scholarship_programs
  DROP CONSTRAINT IF EXISTS scholarship_programs_code_format_chk;
ALTER TABLE scholarship_programs
  ADD CONSTRAINT scholarship_programs_code_format_chk
  CHECK (code IS NULL OR code ~ '^[A-Z0-9][A-Z0-9-]{0,31}$') NOT VALID;

DO $m482$
DECLARE
  was_forced boolean;
BEGIN
  SELECT relforcerowsecurity INTO was_forced
    FROM pg_class WHERE oid = 'public.scholarship_programs'::regclass;
  IF was_forced THEN
    ALTER TABLE scholarship_programs NO FORCE ROW LEVEL SECURITY;
  END IF;
  ALTER TABLE scholarship_programs VALIDATE CONSTRAINT scholarship_programs_code_format_chk;
  IF was_forced THEN
    ALTER TABLE scholarship_programs FORCE ROW LEVEL SECURITY;
  END IF;
END
$m482$;

COMMENT ON COLUMN scholarship_programs.code IS
  'PRC-M482: programme code (upper-case A-Z, 0-9, hyphen; unique per tenant via 333).';

INSERT INTO schema_migrations (filename)
VALUES ('332_scholarship_program_code.sql')
ON CONFLICT (filename) DO NOTHING;
