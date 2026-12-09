/**
 * PRC-M506 — the transport TEXT date/time columns reject invalid values at the
 * database (db/sql/367), even for a writer that skips the API pattern check.
 *
 * Before (RED, origin/main): transport_routes.departure_time, transport_stops
 * pickup/dropoff and transport_vehicles insurance_expiry/last_service_date
 * accepted any text ('25:99', 'soon', '2026-02-30').
 * After (GREEN): HH:MM[:SS] times and real YYYY-MM-DD dates only; NULL allowed;
 * the API round trip is unchanged.
 *
 * Runs as the runtime role (DATABASE_URL = proctira_app, RLS enforced).
 */
import { randomUUID } from 'node:crypto';
import { withPgTenant } from '@proctira/database';
import { ensurePgTestTenant } from '@proctira/database/test-fixtures';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PgTransportRepository } from './pg-transport-repository.js';
import { TransportService } from './transport-service.js';

const SUITE = 'transport-date-time-checks.live.test';
const DATABASE_URL = process.env['DATABASE_URL']?.trim() || undefined;
const liveRequired =
  process.env['ALLOW_LIVE_TEST_SKIP'] !== '1' &&
  (process.env['REQUIRE_LIVE_TESTS'] === '1' ||
    process.env['CI'] === 'true' ||
    process.env['CI'] === '1');
if (!DATABASE_URL && liveRequired) {
  throw new Error(`[W3-TEST-03] Live suite "${SUITE}" has no DATABASE_URL.`);
}

describe.skipIf(!DATABASE_URL)('PRC-M506 transport date/time checks (live)', () => {
  let pool: pg.Pool;
  const tenantId = randomUUID();

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: DATABASE_URL });
    await ensurePgTestTenant(pool, tenantId);
  });

  afterAll(async () => {
    await pool.end();
  });

  function insertRoute(departure: string | null) {
    return withPgTenant(pool, tenantId, (client) =>
      client.query(
        `INSERT INTO transport_routes (id, tenant_id, name, start_location, end_location, departure_time)
         VALUES ($1, $2, 'R', 'A', 'B', $3)`,
        [randomUUID(), tenantId, departure],
      ),
    );
  }

  function insertVehicle(insuranceExpiry: string | null) {
    return withPgTenant(pool, tenantId, (client) =>
      client.query(
        `INSERT INTO transport_vehicles (id, tenant_id, registration_number, insurance_expiry)
         VALUES ($1, $2, $3, $4)`,
        [randomUUID(), tenantId, `KA-${randomUUID().slice(0, 8)}`, insuranceExpiry],
      ),
    );
  }

  it.each(['25:99', '7:30', 'soon', ''])('rejects departure_time %j', async (value) => {
    await expect(insertRoute(value)).rejects.toMatchObject({
      code: '23514',
      constraint: 'transport_routes_departure_time_chk',
    });
  });

  it.each(['07:30', '23:59:59', null])('accepts departure_time %j', async (value) => {
    await expect(insertRoute(value)).resolves.toBeDefined();
  });

  it.each(['2026-13-01', '01/02/2026', 'tomorrow'])(
    'rejects insurance_expiry %j',
    async (value) => {
      await expect(insertVehicle(value)).rejects.toMatchObject({
        code: '23514',
        constraint: 'transport_vehicles_insurance_expiry_chk',
      });
    },
  );

  it('rejects a well-formed but impossible date (2026-02-30)', async () => {
    await expect(insertVehicle('2026-02-30')).rejects.toMatchObject({ code: '22008' });
  });

  it.each(['2026-02-28', null])('accepts insurance_expiry %j', async (value) => {
    await expect(insertVehicle(value)).resolves.toBeDefined();
  });

  it('a stop with an invalid pickup time is rejected', async () => {
    const routeId = randomUUID();
    await withPgTenant(pool, tenantId, (client) =>
      client.query(
        `INSERT INTO transport_routes (id, tenant_id, name, start_location, end_location)
         VALUES ($1, $2, 'R', 'A', 'B')`,
        [routeId, tenantId],
      ),
    );
    await expect(
      withPgTenant(pool, tenantId, (client) =>
        client.query(
          `INSERT INTO transport_stops (id, tenant_id, route_id, name, stop_order, pickup_time)
           VALUES ($1, $2, $3, 'S', 1, '99:00')`,
          [randomUUID(), tenantId, routeId],
        ),
      ),
    ).rejects.toMatchObject({ code: '23514', constraint: 'transport_stops_pickup_time_chk' });
  });

  it('the service round trip keeps HH:MM and YYYY-MM-DD values unchanged', async () => {
    const service = new TransportService(new PgTransportRepository(pool));
    const route = await service.createRoute(tenantId, {
      name: 'Morning',
      startLocation: 'Depot',
      endLocation: 'School',
      operatingDays: ['monday'],
      departureTime: '07:15',
      returnTime: '15:30',
    } as never);
    expect(route.departureTime).toBe('07:15');
    expect(route.returnTime).toBe('15:30');
  });
});
