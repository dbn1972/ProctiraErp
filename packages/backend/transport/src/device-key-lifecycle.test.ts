/**
 * PRC-M443: GPS device keys can be rotated and deactivated over HTTP. The old
 * key stops working at once, a deactivated device frees the vehicle for a new
 * registration, and device ids are never reused.
 */
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { InMemoryTransportRepository } from './in-memory-repository.js';
import { transportPlugin } from './transport-plugin.js';
import { TransportService } from './transport-service.js';

const TENANT = '550e8400-e29b-41d4-a716-446655440443';
const OFFICER = { sub: 'officer-443', roles: ['transport_officer'] };

async function buildApp(
  repository: InMemoryTransportRepository,
  user: { sub?: string; roles: string[] } = OFFICER,
): Promise<FastifyInstance> {
  const app = Fastify();
  app.decorateRequest('tenantId', '');
  app.addHook('onRequest', async (request) => {
    const r = request as { tenantId?: string; user?: { sub?: string; roles: string[] } };
    r.tenantId = TENANT;
    r.user = user;
  });
  await app.register(transportPlugin, { repository });
  await app.ready();
  return app;
}

const ping = (deviceId: string, pingId: string) => ({
  deviceId,
  pings: [{ pingId, latitude: 12.9, longitude: 77.5 }],
});

describe('GPS device key lifecycle (PRC-M443)', () => {
  let app: FastifyInstance | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  async function setup() {
    const repo = new InMemoryTransportRepository();
    const service = new TransportService(repo);
    const vehicle = await service.createVehicle(TENANT, {
      registrationNumber: 'KA-01-M443',
      capacity: 40,
    });
    app = await buildApp(repo);
    const reg = await app.inject({
      method: 'POST',
      url: `/transport/vehicles/${vehicle.id}/device`,
      payload: { deviceId: 'bus-m443-a' },
    });
    expect(reg.statusCode).toBe(201);
    return { repo, vehicle, device: reg.json() as { deviceId: string; deviceKey: string } };
  }

  const gps = (key: string, body: unknown) =>
    app!.inject({
      method: 'POST',
      url: '/transport/gps',
      headers: { 'x-transport-device-key': key },
      payload: body as Record<string, unknown>,
    });

  it('rotate issues a new key; the old key is refused and the new one works', async () => {
    const { vehicle, device } = await setup();
    const rot = await app!.inject({
      method: 'POST',
      url: `/transport/vehicles/${vehicle.id}/device/rotate`,
    });
    expect(rot.statusCode).toBe(200);
    const rotated = rot.json() as { deviceId: string; deviceKey: string; keyRotatedAt: string };
    expect(rotated.deviceId).toBe(device.deviceId);
    expect(rotated.deviceKey).not.toBe(device.deviceKey);
    expect(typeof rotated.keyRotatedAt).toBe('string');
    expect((await gps(device.deviceKey, ping(device.deviceId, 'p1'))).statusCode).toBe(404);
    expect((await gps(rotated.deviceKey, ping(device.deviceId, 'p2'))).statusCode).toBe(201);
  });

  it('deactivate refuses the key, records the actor and frees the vehicle', async () => {
    const { vehicle, device } = await setup();
    const off = await app!.inject({
      method: 'POST',
      url: `/transport/vehicles/${vehicle.id}/device/deactivate`,
    });
    expect(off.statusCode).toBe(200);
    expect(off.json()).toMatchObject({
      deviceId: device.deviceId,
      isActive: false,
      deactivatedBy: OFFICER.sub,
    });
    expect((await gps(device.deviceKey, ping(device.deviceId, 'p1'))).statusCode).toBe(404);
    const again = await app!.inject({
      method: 'POST',
      url: `/transport/vehicles/${vehicle.id}/device/deactivate`,
    });
    expect(again.statusCode).toBe(404);

    // The same device id is never reused; a new id registers on the same vehicle.
    const reuse = await app!.inject({
      method: 'POST',
      url: `/transport/vehicles/${vehicle.id}/device`,
      payload: { deviceId: device.deviceId },
    });
    expect(reuse.statusCode).toBe(409);
    const fresh = await app!.inject({
      method: 'POST',
      url: `/transport/vehicles/${vehicle.id}/device`,
      payload: { deviceId: 'bus-m443-b' },
    });
    expect(fresh.statusCode).toBe(201);
    const next = fresh.json() as { deviceId: string; deviceKey: string };
    expect((await gps(next.deviceKey, ping(next.deviceId, 'p1'))).statusCode).toBe(201);
  });

  it('rotate on a vehicle without an active device is 404', async () => {
    const { vehicle } = await setup();
    await app!.inject({
      method: 'POST',
      url: `/transport/vehicles/${vehicle.id}/device/deactivate`,
    });
    const rot = await app!.inject({
      method: 'POST',
      url: `/transport/vehicles/${vehicle.id}/device/rotate`,
    });
    expect(rot.statusCode).toBe(404);
  });

  it('a principal without transport roles cannot rotate or deactivate (403)', async () => {
    const { repo, vehicle } = await setup();
    await app!.close();
    app = await buildApp(repo, { sub: 'parent-1', roles: ['parent'] });
    for (const op of ['rotate', 'deactivate']) {
      const res = await app.inject({
        method: 'POST',
        url: `/transport/vehicles/${vehicle.id}/device/${op}`,
      });
      expect(res.statusCode).toBe(403);
    }
    const device = await repo.findDeviceByVehicleId(vehicle.id, TENANT);
    expect(device?.isActive).toBe(true);
  });
});
