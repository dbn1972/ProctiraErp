-- PRC-L118: link hostels to an institution (owner rule DR49, 2026-10-27:
-- "Hostels and library items are linked to an institution, and the
-- institution filter applies").
--
-- 008's hostels table has no institution column, so GET /hostel?institutionId=
-- kept every row whose institutionId was null, which was every row: the
-- filter was a no-op.
--
--   hostels.institution_id UUID NULL
--   hostels_institution_id_tenant_fk (tenant_id, institution_id)
--     -> institutions (tenant_id, id)   (254's institutions_tenant_id_id_uidx)
--
-- The composite FK keeps a hostel inside its own tenant's institutions (the
-- 255 pattern; RI runs as the owner without RLS, so an id-only FK would accept
-- another tenant's institution). ON DELETE NO ACTION: institutions are
-- soft-deleted, there is no hard DELETE path.
--
-- Data safety: ADD COLUMN without a default is metadata-only. Existing hostels
-- keep institution_id NULL (the migration cannot know which school a legacy
-- hostel belongs to); an operator links them later. NULL rows never match an
-- institution filter. ADD CONSTRAINT ... NOT VALID checks only new writes;
-- VALIDATE then scans the table with FORCE ROW LEVEL SECURITY lifted and
-- restored in the same transaction (every existing row is NULL, so it cannot
-- fail). No index: hostels is a handful of rows per tenant and list queries
-- already lead with tenant_id (idx_hostels_tenant_status).
--
-- Rollback (forward migration):
--   ALTER TABLE hostels DROP CONSTRAINT IF EXISTS hostels_institution_id_tenant_fk;
--   ALTER TABLE hostels DROP COLUMN IF EXISTS institution_id;
ALTER TABLE hostels ADD COLUMN IF NOT EXISTS institution_id UUID;
DO $l118_fk$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.hostels'::regclass
       AND conname = 'hostels_institution_id_tenant_fk'
  ) THEN
    ALTER TABLE hostels
      ADD CONSTRAINT hostels_institution_id_tenant_fk
      FOREIGN KEY (tenant_id, institution_id) REFERENCES institutions (tenant_id, id) NOT VALID;
  END IF;
END
$l118_fk$;
DO $l118_validate$
DECLARE
  was_forced boolean;
BEGIN
  SELECT relforcerowsecurity INTO was_forced FROM pg_class WHERE oid = 'public.hostels'::regclass;
  IF was_forced THEN
    ALTER TABLE hostels NO FORCE ROW LEVEL SECURITY;
  END IF;
  ALTER TABLE hostels VALIDATE CONSTRAINT hostels_institution_id_tenant_fk;
  IF was_forced THEN
    ALTER TABLE hostels FORCE ROW LEVEL SECURITY;
  END IF;
END
$l118_validate$;
COMMENT ON COLUMN hostels.institution_id IS
  'PRC-L118 (DR49): institution the hostel belongs to; same-tenant via '
  'hostels_institution_id_tenant_fk. NULL = legacy, not yet linked (never matches an institution filter).';
INSERT INTO schema_migrations (filename)
VALUES ('363_hostel_institution_link.sql')
ON CONFLICT (filename) DO NOTHING;
