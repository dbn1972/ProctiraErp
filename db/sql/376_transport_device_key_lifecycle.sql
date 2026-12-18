-- PRC-M443: GPS device keys can be rotated and deactivated, and a vehicle can
-- get a new device after its old one is deactivated.
--
-- transport_vehicle_devices (045) had UNIQUE (tenant_id, vehicle_id) over every
-- row, active or not, and no route to rotate or deactivate a key. A leaked key
-- stayed valid for ever, and a deactivated device row would still block
-- registering a replacement on the same vehicle.
--
--   key_rotated_at   last POST /transport/vehicles/:id/device/rotate
--   deactivated_at   POST /transport/vehicles/:id/device/deactivate
--   deactivated_by   actor id of that call
--   transport_vehicle_devices_active_vehicle_uidx (tenant_id, vehicle_id) WHERE is_active
--
-- One ACTIVE device per vehicle stays enforced. Deactivated rows are kept for
-- audit and no longer block re-registration. UNIQUE (tenant_id, device_id)
-- stays over all rows: a device id is never reused, because GPS pings are
-- deduplicated by (tenant_id, device_id, ping_id) and a reused id could swallow
-- a new device's pings as replays of the old one's.
--
-- Non-transactional file (CONCURRENTLY): apply-sql.sh runs it statement by
-- statement through the schema_migration_phases ledger. Every statement is
-- idempotent. ADD COLUMN without a default is metadata-only. The full
-- constraint is dropped only after the partial index is valid, so there is no
-- window without the one-active-device rule. No row is changed.
--
-- Rollback (forward migration; fails if a vehicle has a deactivated and an
-- active device):
--   ALTER TABLE transport_vehicle_devices
--     ADD CONSTRAINT transport_vehicle_devices_tenant_id_vehicle_id_key UNIQUE (tenant_id, vehicle_id);
--   DROP INDEX IF EXISTS transport_vehicle_devices_active_vehicle_uidx;
ALTER TABLE transport_vehicle_devices
  ADD COLUMN IF NOT EXISTS key_rotated_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS deactivated_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS deactivated_by TEXT;
DO $m443_device_drop_invalid$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_index i ON i.indexrelid = c.oid
     WHERE n.nspname = 'public'
       AND c.relname = 'transport_vehicle_devices_active_vehicle_uidx'
       AND NOT i.indisvalid
  ) THEN
    DROP INDEX IF EXISTS public.transport_vehicle_devices_active_vehicle_uidx;
  END IF;
END
$m443_device_drop_invalid$;
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS transport_vehicle_devices_active_vehicle_uidx
  ON transport_vehicle_devices (tenant_id, vehicle_id)
  WHERE is_active;
DO $m443_device_assert$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_index i ON i.indexrelid = c.oid
     WHERE n.nspname = 'public'
       AND c.relname = 'transport_vehicle_devices_active_vehicle_uidx'
       AND i.indisvalid
       AND i.indisunique
  ) THEN
    RAISE EXCEPTION 'PRC-M443: transport_vehicle_devices_active_vehicle_uidx missing or not valid/unique'
      USING HINT = 'Run DROP INDEX CONCURRENTLY IF EXISTS public.transport_vehicle_devices_active_vehicle_uidx; then re-apply this file.';
  END IF;
END
$m443_device_assert$;
ALTER TABLE transport_vehicle_devices
  DROP CONSTRAINT IF EXISTS transport_vehicle_devices_tenant_id_vehicle_id_key;
