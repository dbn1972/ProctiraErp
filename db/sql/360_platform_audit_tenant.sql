-- D36 (owner decision 2026-11-30): reserved platform audit tenant.
--
-- Platform operators sign in with the JWT tenant claim 'platform', which is not
-- a uuid and has no tenants row, so their sign-in, refresh and console audit
-- events could not be written to the per-tenant keyed audit chain (the chain's
-- tenant_id is a uuid with a validated FK to tenants(id), db/sql/100, 291-296).
--
-- This migration adds one fixed, well-known tenants row for those audit rows:
--   id   ffffffff-ffff-4fff-bfff-00000000d036  (@proctira/common PLATFORM_AUDIT_TENANT_ID)
--   slug _platform-audit  (leading underscore: never a valid DNS label, so the
--        public host resolver can never resolve it)
--   is_platform true
--
-- Invariants:
--   * The row holds no school data. Only audit_log_entries / audit_chain_heads /
--     audit_chain_cutover / audit_ingest_queue rows may reference it; 361 adds a
--     RESTRICTIVE policy on every other RLS table so a session bound to this
--     tenant never reads or writes school data.
--   * tenants_platform_reserved_chk: is_platform is true for exactly this id and
--     false for every other row, so no school tenant can be marked platform and
--     the reserved row cannot be unmarked.
--   * The application hides the row from every tenant list and lookup
--     (pg-tenant-repository filters NOT is_platform).
--
-- tenants is Prisma-owned (mirrorOk). is_platform is SQL-only, like legal_hold
-- (067); a CHECK is not representable in Prisma.
--
-- PRC-M205: tools/scripts/check-migration-tenant-inserts.mjs accepts this one
-- INSERT by content (reserved id + is_platform true, single row), not by an
-- allowlist entry.
--
-- Locks: ADD COLUMN with a constant default is metadata-only on PG 11+. The
-- CHECK is added NOT VALID and validated with FORCE RLS lifted for the scan and
-- restored in the same transaction (114 pattern). Idempotent: rerunning is a
-- no-op.
--
-- Rollback: forward-only. Audit rows written under this tenant are append-only
-- (the audit triggers refuse DELETE), so the row cannot be removed once used;
-- treat it as permanent. A later migration may drop the constraint.
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS is_platform boolean NOT NULL DEFAULT false;
COMMENT ON COLUMN tenants.is_platform IS
  'D36: true only for the reserved platform audit tenant (ffffffff-ffff-4fff-bfff-00000000d036). '
  'Holds platform-operator audit rows only; never a school tenant.';

-- tenants is FORCE RLS and the migrator is NOBYPASSRLS: bind the row's own id
-- so tenant_isolation (021) admits the insert without the platform-admin escape.
SELECT set_config('app.tenant_id', 'ffffffff-ffff-4fff-bfff-00000000d036', true);
INSERT INTO tenants (id, name, slug, status, timezone, config, is_platform)
VALUES ('ffffffff-ffff-4fff-bfff-00000000d036', 'Proctira platform audit (reserved)', '_platform-audit', 'active', 'UTC', '{}'::jsonb, true)
ON CONFLICT (id) DO NOTHING;
SELECT set_config('app.tenant_id', '', true);

ALTER TABLE tenants DROP CONSTRAINT IF EXISTS tenants_platform_reserved_chk;
ALTER TABLE tenants
  ADD CONSTRAINT tenants_platform_reserved_chk
  CHECK (is_platform = (id = 'ffffffff-ffff-4fff-bfff-00000000d036'::uuid)) NOT VALID;

DO $d36_validate$
DECLARE
  was_forced boolean;
  bad_rows bigint;
  platform_rows bigint;
  reserved_ok boolean;
BEGIN
  SELECT relforcerowsecurity INTO was_forced
    FROM pg_class WHERE oid = 'public.tenants'::regclass;
  IF was_forced THEN
    ALTER TABLE tenants NO FORCE ROW LEVEL SECURITY;
  END IF;
  SELECT count(*) INTO bad_rows
    FROM tenants
   WHERE is_platform IS DISTINCT FROM (id = 'ffffffff-ffff-4fff-bfff-00000000d036'::uuid);
  IF bad_rows <> 0 THEN
    RAISE EXCEPTION 'D36: % tenants row(s) violate tenants_platform_reserved_chk', bad_rows;
  END IF;
  ALTER TABLE tenants VALIDATE CONSTRAINT tenants_platform_reserved_chk;
  SELECT count(*) INTO platform_rows FROM tenants WHERE is_platform;
  SELECT EXISTS (
    SELECT 1 FROM tenants
     WHERE id = 'ffffffff-ffff-4fff-bfff-00000000d036'::uuid
       AND is_platform AND slug = '_platform-audit' AND deleted_at IS NULL
  ) INTO reserved_ok;
  IF was_forced THEN
    ALTER TABLE tenants FORCE ROW LEVEL SECURITY;
  END IF;
  IF platform_rows <> 1 OR NOT reserved_ok THEN
    RAISE EXCEPTION 'D36: expected exactly one reserved platform audit tenant, found % (reserved row present: %)',
      platform_rows, reserved_ok;
  END IF;
END
$d36_validate$;

INSERT INTO schema_migrations (filename)
VALUES ('360_platform_audit_tenant.sql')
ON CONFLICT (filename) DO NOTHING;
