/**
 * PRC-M443 on a migrated Postgres as the runtime app role (RLS on): after a
 * device is deactivated the vehicle can register a replacement (db/sql/376
 * replaced UNIQUE (tenant_id, vehicle_id) with a partial unique index on active
 * rows), rotation persists the new hash, and the database still refuses a
 * second ACTIVE device on one vehicle.
 *
 * Fails closed when CI=true or REQUIRE_LIVE_TESTS=1 and DATABASE_URL is unset (W3-TEST-03).
 */
import { randomUUID } from 'node:crypto';
import { withPgTenant } from '@proctira/database';
import { ensurePgTestTenant } from '@proctira/database/test-fixtures';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashDeviceKey } from './device-key.js';
import { PgTransportRepository } from './pg-transport-repository.js';
import { TransportService } from './transport-service.js';
const SUITE = 'device-key-lifecycle.live.test';
const DATABASE_URL = process.env['DATABASE_URL']?.trim() || undefined;
const liveRequired =
  process.env['ALLOW_LIVE_TEST_SKIP'] !== '1' &&
  (process.env['REQUIRE_LIVE_TESTS'] === '1' ||
    process.env['CI'] === 'true' ||
    process.env['CI'] === '1');
if (!DATABASE_URL && liveRequired) {
  throw new Error(`[W3-TEST-03] Live suite "${SUITE}" has no DATABASE_URL.`);
}
if (!DATABASE_URL) console.warn(`WARNING: [W3-TEST-03] ${SUITE} skipped (no DATABASE_URL).`);
describe.skipIf(!DATABASE_URL)('PRC-M443 device key lifecycle (live)', () => {
  let pool: pg.Pool;
  let repo: PgTransportRepository;
  let service: TransportService;
  beforeAll(() => {
    pool = new pg.Pool({ connectionString: DATABASE_URL });
    repo = new PgTransportRepository(pool);
    service = new TransportService(repo);
  });
  afterAll(async () => {
    await pool.end();
  });
  async function seedVehicle(tenantId: string) {
    await ensurePgTestTenant(pool, tenantId);
    const vehicle = await service.createVehicle(tenantId, {
      registrationNumber: `KA-${randomUUID().slice(0, 8)}`,
      capacity: 40,
    });
    return vehicle.id;
  }
  it('deactivate frees the vehicle for a new device; ids are not reused', async () => {
    const tenantId = randomUUID();
    const vehicleId = await seedVehicle(tenantId);
    const first = await service.registerVehicleDevice(tenantId, vehicleId);
    const off = await service.deactivateVehicleDevice(tenantId, vehicleId, 'officer-443');
    expect(off).toMatchObject({ isActive: false, deactivatedBy: 'officer-443' });
    expect(off.deactivatedAt).toBeInstanceOf(Date);
    const second = await service.registerVehicleDevice(tenantId, vehicleId);
    expect(second.deviceId).not.toBe(first.deviceId);
    await expect(
      service.registerVehicleDevice(tenantId, await seedVehicle(tenantId), {
        deviceId: first.deviceId,
      }),
    ).rejects.toThrow(/already/);
    await expect(
      service.ingestGpsBatch(tenantId, first.deviceKey, {
        deviceId: first.deviceId,
        pings: [{ pingId: 'p1', latitude: 12.9, longitude: 77.5 }],
      }),
    ).rejects.toThrow(/invalid device key/i);
    const ok = await service.ingestGpsBatch(tenantId, second.deviceKey, {
      deviceId: second.deviceId,
      pings: [{ pingId: 'p1', latitude: 12.9, longitude: 77.5 }],
    });
    expect(ok.data).toHaveLength(1);
  });
  it('rotate persists a new hash and refuses the old key', async () => {
    const tenantId = randomUUID();
    const vehicleId = await seedVehicle(tenantId);
    const reg = await service.registerVehicleDevice(tenantId, vehicleId);
    const rot = await service.rotateVehicleDeviceKey(tenantId, vehicleId);
    const row = await repo.findDeviceByVehicleId(vehicleId, tenantId);
    expect(row?.deviceKeyHash).toBe(hashDeviceKey(rot.deviceKey));
    expect(row?.keyRotatedAt).toBeInstanceOf(Date);
    await expect(
      service.ingestGpsBatch(tenantId, reg.deviceKey, {
        deviceId: reg.deviceId,
        pings: [{ pingId: 'p1', latitude: 12.9, longitude: 77.5 }],
      }),
    ).rejects.toThrow(/invalid device key/i);
  });
  it('the database still refuses a second active device on one vehicle', async () => {
    const tenantId = randomUUID();
    const vehicleId = await seedVehicle(tenantId);
    await service.registerVehicleDevice(tenantId, vehicleId);
    await expect(
      withPgTenant(pool, tenantId, (client) =>
        client.query(
          `INSERT INTO transport_vehicle_devices
             (id, tenant_id, vehicle_id, device_id, device_key_hash, is_active)
           VALUES ($1, $2, $3, $4, 'x', true)`,
          [randomUUID(), tenantId, vehicleId, `bus-${randomUUID()}`],
        ),
      ),
    ).rejects.toMatchObject({ code: '23505' });
  });
});
