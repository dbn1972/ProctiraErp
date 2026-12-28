-- PRC-M290 / PRC-M155 (owner decision 2026-11-21): institution type, sector and
-- ownership come from a catalogue with UUIDs, and stored free-text codes are
-- remapped to those UUIDs.
--
-- The API (packages/backend/institution/src/schemas.ts) has always required
-- UUIDs for typeId / sectorId / ownershipId, but no table backed them: the web
-- form offered hard-coded ids (apps/web/src/lib/institutions/lookups.ts) and
-- seeds / direct SQL stored codes such as 'school', 'private' or
-- 'Senior Secondary' in institutions.type / sector / ownership (VARCHAR(50)).
--
--   institution_lookup_catalogue   platform-global reference rows (no tenant_id,
--                                  no RLS; runtime class select_insert, like the
--                                  insights_ui platform catalogues). kind is
--                                  'type' | 'sector' | 'ownership'.
--
-- The ids the web form already offered are kept as the catalogue primary keys,
-- so institutions created through the UI need no remap. Three more types
-- (pre-primary, senior secondary, school) and one sector (government) cover
-- the values the repository seeds store.
--
-- Remap: a stored value is replaced by the catalogue id of the same kind when
-- it equals, after lower-casing and folding runs of space, '-' and '_' into one
-- space, the entry's code or name. version is bumped so a
-- client holding the old row gets a 409 on its next PUT. Values that match no
-- entry are left unchanged (nothing is deleted) and counted in a NOTICE; the
-- API validates every new or changed value against the catalogue, so such rows
-- only change when an operator or the user picks a catalogue value. List them:
--   SELECT i.tenant_id, i.id, i.type, i.sector, i.ownership FROM institutions i
--    WHERE NOT EXISTS (SELECT 1 FROM institution_lookup_catalogue c
--                       WHERE c.kind = 'type' AND c.id::text = i.type)
--       OR NOT EXISTS (SELECT 1 FROM institution_lookup_catalogue c
--                       WHERE c.kind = 'sector' AND c.id::text = i.sector)
--       OR NOT EXISTS (SELECT 1 FROM institution_lookup_catalogue c
--                       WHERE c.kind = 'ownership' AND c.id::text = i.ownership);
--
-- The columns stay VARCHAR(50) with no FK: direct SQL writers (demo seeds under
-- db/seeds, test fixtures) still write codes, and a type change would rewrite
-- the table. Tightening to UUID + FK is a later contract migration.
--
-- FORCE RLS is lifted on institutions for the owner around the remap and
-- restored in the same block (under FORCE the owner's UPDATE sees no rows).
--
-- Rollback (forward migration; the remap is not reversed, the old codes are
-- recoverable only from a backup):
--   DROP TABLE IF EXISTS institution_lookup_catalogue;
CREATE TABLE IF NOT EXISTS institution_lookup_catalogue (
  id         UUID PRIMARY KEY,
  kind       TEXT NOT NULL CHECK (kind IN ('type', 'sector', 'ownership')),
  code       TEXT NOT NULL CHECK (code ~ '^[a-z][a-z0-9_]{0,49}$'),
  name       TEXT NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 100),
  sort_order INT NOT NULL DEFAULT 0,
  active     BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT institution_lookup_catalogue_kind_code_uniq UNIQUE (kind, code)
);
COMMENT ON TABLE institution_lookup_catalogue IS
  'PRC-M290/PRC-M155: platform catalogue behind institutions.type/sector/ownership (UUID ids).';

INSERT INTO institution_lookup_catalogue (id, kind, code, name, sort_order)
VALUES
  ('00000000-0000-4000-8000-000000000013', 'type', 'pre_primary', 'Pre-Primary', 10),
  ('00000000-0000-4000-8000-000000000010', 'type', 'primary', 'Primary School', 20),
  ('00000000-0000-4000-8000-000000000011', 'type', 'secondary', 'Secondary School', 30),
  ('00000000-0000-4000-8000-000000000014', 'type', 'senior_secondary', 'Senior Secondary', 40),
  ('00000000-0000-4000-8000-000000000015', 'type', 'school', 'School', 50),
  ('00000000-0000-4000-8000-000000000012', 'type', 'university', 'University', 60),
  ('00000000-0000-4000-8000-000000000020', 'sector', 'public', 'Public', 10),
  ('00000000-0000-4000-8000-000000000023', 'sector', 'government', 'Government', 20),
  ('00000000-0000-4000-8000-000000000021', 'sector', 'private', 'Private', 30),
  ('00000000-0000-4000-8000-000000000022', 'sector', 'faith_based', 'Faith-based', 40),
  ('00000000-0000-4000-8000-000000000030', 'ownership', 'government', 'Government', 10),
  ('00000000-0000-4000-8000-000000000031', 'ownership', 'private', 'Private', 20),
  ('00000000-0000-4000-8000-000000000032', 'ownership', 'mixed', 'Mixed', 30)
ON CONFLICT (id) DO NOTHING;

DO $m290_remap$
DECLARE
  inst_forced boolean;
  remapped bigint;
  unmapped_type bigint;
  unmapped_sector bigint;
  unmapped_ownership bigint;
BEGIN
  IF to_regclass('public.institutions') IS NULL THEN
    RAISE NOTICE 'PRC-M290: institutions absent, skipping remap';
    RETURN;
  END IF;
  IF current_setting('lock_timeout') IN ('0', '0ms')
     OR current_setting('statement_timeout') IN ('0', '0ms') THEN
    RAISE EXCEPTION 'PRC-M290: lock_timeout and statement_timeout must be non-zero; apply through tools/scripts/apply-sql.sh';
  END IF;

  SELECT relforcerowsecurity INTO inst_forced FROM pg_class WHERE oid = 'public.institutions'::regclass;
  IF inst_forced THEN
    ALTER TABLE institutions NO FORCE ROW LEVEL SECURITY;
  END IF;

  WITH keys AS (
    SELECT c.kind, c.id::text AS id,
           lower(regexp_replace(btrim(k.key), '[[:space:]_-]+', ' ', 'g')) AS norm
      FROM institution_lookup_catalogue c
      CROSS JOIN LATERAL unnest(ARRAY[c.code, c.name]) AS k(key)
     WHERE c.active
  ),
  mapped AS (
    SELECT i.tenant_id, i.id,
           (SELECT k.id FROM keys k WHERE k.kind = 'type'
               AND k.norm = lower(regexp_replace(btrim(i.type), '[[:space:]_-]+', ' ', 'g'))
             ORDER BY k.id LIMIT 1) AS type_id,
           (SELECT k.id FROM keys k WHERE k.kind = 'sector'
               AND k.norm = lower(regexp_replace(btrim(i.sector), '[[:space:]_-]+', ' ', 'g'))
             ORDER BY k.id LIMIT 1) AS sector_id,
           (SELECT k.id FROM keys k WHERE k.kind = 'ownership'
               AND k.norm = lower(regexp_replace(btrim(i.ownership), '[[:space:]_-]+', ' ', 'g'))
             ORDER BY k.id LIMIT 1) AS ownership_id
      FROM institutions i
  )
  UPDATE institutions i
     SET type = COALESCE(m.type_id, i.type),
         sector = COALESCE(m.sector_id, i.sector),
         ownership = COALESCE(m.ownership_id, i.ownership),
         version = i.version + 1
    FROM mapped m
   WHERE i.tenant_id = m.tenant_id
     AND i.id = m.id
     AND (   (m.type_id IS NOT NULL AND m.type_id <> i.type)
          OR (m.sector_id IS NOT NULL AND m.sector_id <> i.sector)
          OR (m.ownership_id IS NOT NULL AND m.ownership_id <> i.ownership));
  GET DIAGNOSTICS remapped = ROW_COUNT;

  SELECT count(*) FILTER (WHERE NOT EXISTS (SELECT 1 FROM institution_lookup_catalogue c
                                             WHERE c.kind = 'type' AND c.id::text = i.type)),
         count(*) FILTER (WHERE NOT EXISTS (SELECT 1 FROM institution_lookup_catalogue c
                                             WHERE c.kind = 'sector' AND c.id::text = i.sector)),
         count(*) FILTER (WHERE NOT EXISTS (SELECT 1 FROM institution_lookup_catalogue c
                                             WHERE c.kind = 'ownership' AND c.id::text = i.ownership))
    INTO unmapped_type, unmapped_sector, unmapped_ownership
    FROM institutions i;

  IF inst_forced THEN
    ALTER TABLE institutions FORCE ROW LEVEL SECURITY;
  END IF;
  IF inst_forced AND NOT (SELECT relforcerowsecurity FROM pg_class WHERE oid = 'public.institutions'::regclass) THEN
    RAISE EXCEPTION 'PRC-M290: FORCE ROW LEVEL SECURITY was not restored on institutions';
  END IF;

  RAISE NOTICE 'PRC-M290: remapped % institution row(s); values outside the catalogue: type %, sector %, ownership %',
    remapped, unmapped_type, unmapped_sector, unmapped_ownership;
END
$m290_remap$;
