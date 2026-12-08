-- PRC-L327: link library items to an institution (owner rule DR49,
-- 2026-10-27: "Hostels and library items are linked to an institution, and
-- the institution filter applies").
--
-- 009's library_items has no institution column, so PRC-M294 had to drop the
-- GET /library/items?institutionId= filter (it matched every item).
--
--   library_items.institution_id UUID NULL
--   library_items_institution_id_tenant_fk (tenant_id, institution_id)
--     -> institutions (tenant_id, id)   (254's institutions_tenant_id_id_uidx)
--   library_items_tenant_institution_idx (tenant_id, institution_id, title, id)
--     WHERE institution_id IS NOT NULL   (the filtered, title-ordered page)
--
-- The composite FK keeps an item inside its own tenant's institutions (the 255
-- pattern). ON DELETE NO ACTION: institutions are soft-deleted only.
--
-- Data safety: ADD COLUMN without a default is metadata-only. Existing items
-- keep institution_id NULL (the migration cannot know which school owns a
-- legacy item); NULL rows never match an institution filter. ADD CONSTRAINT
-- ... NOT VALID checks only new writes; VALIDATE scans with FORCE ROW LEVEL
-- SECURITY lifted and restored in the same DO block (every existing row is
-- NULL, so it cannot fail).
--
-- Non-transactional file (CONCURRENTLY): apply-sql.sh runs it statement by
-- statement through the schema_migration_phases ledger and records the file
-- after the last phase. Every statement is idempotent; an interrupted index
-- build leaves an INVALID index, which is dropped and rebuilt on retry, and
-- the final block asserts it is valid.
--
-- Rollback (forward migration):
--   DROP INDEX IF EXISTS library_items_tenant_institution_idx;
--   ALTER TABLE library_items DROP CONSTRAINT IF EXISTS library_items_institution_id_tenant_fk;
--   ALTER TABLE library_items DROP COLUMN IF EXISTS institution_id;
ALTER TABLE library_items ADD COLUMN IF NOT EXISTS institution_id UUID;
DO $l327_fk$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.library_items'::regclass
       AND conname = 'library_items_institution_id_tenant_fk'
  ) THEN
    ALTER TABLE library_items
      ADD CONSTRAINT library_items_institution_id_tenant_fk
      FOREIGN KEY (tenant_id, institution_id) REFERENCES institutions (tenant_id, id) NOT VALID;
  END IF;
END
$l327_fk$;
DO $l327_validate$
DECLARE
  was_forced boolean;
BEGIN
  SELECT relforcerowsecurity INTO was_forced
    FROM pg_class WHERE oid = 'public.library_items'::regclass;
  IF was_forced THEN
    ALTER TABLE library_items NO FORCE ROW LEVEL SECURITY;
  END IF;
  ALTER TABLE library_items VALIDATE CONSTRAINT library_items_institution_id_tenant_fk;
  IF was_forced THEN
    ALTER TABLE library_items FORCE ROW LEVEL SECURITY;
  END IF;
END
$l327_validate$;
COMMENT ON COLUMN library_items.institution_id IS
  'PRC-L327 (DR49): institution the item belongs to; same-tenant via '
  'library_items_institution_id_tenant_fk. NULL = legacy, not yet linked (never matches an institution filter).';
DO $l327_drop_invalid$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_index i ON i.indexrelid = c.oid
     WHERE n.nspname = 'public'
       AND c.relname = 'library_items_tenant_institution_idx'
       AND NOT i.indisvalid
  ) THEN
    DROP INDEX IF EXISTS public.library_items_tenant_institution_idx;
  END IF;
END
$l327_drop_invalid$;
CREATE INDEX CONCURRENTLY IF NOT EXISTS library_items_tenant_institution_idx
  ON library_items (tenant_id, institution_id, title, id)
  WHERE institution_id IS NOT NULL;
DO $l327_assert$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_index i ON i.indexrelid = c.oid
     WHERE n.nspname = 'public'
       AND c.relname = 'library_items_tenant_institution_idx'
       AND i.indisvalid
  ) THEN
    RAISE EXCEPTION 'PRC-L327: library_items_tenant_institution_idx missing or INVALID';
  END IF;
END
$l327_assert$;
