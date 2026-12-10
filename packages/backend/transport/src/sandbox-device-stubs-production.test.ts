/**
 * PRC-M445 (topic 17, owner-approved 2026-10-27): the G-602 sandbox GPS ping and
 * attendance-on-bus endpoints keep their data in a per-process memory store, so
 * they stay off in production. Durable device ingest (POST /transport/gps) is
 * unaffected.
 */
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InMemoryTransportRepository } from './in-memory-repository.js';
import { sandboxDeviceStubsEnabled, transportPlugin } from './transport-plugin.js';

const tenantId = '550e8400-e29b-41d4-a716-446655440000';
const vehicleId = '6a1c2b3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify();
  app.decorateRequest('tenantId', '');
  app.addHook('onRequest', async (request) => {
    (request as { tenantId?: string; user?: { sub?: string; roles: string[] } }).tenantId =
      tenantId;
    (request as { tenantId?: string; user?: { sub?: string; roles: string[] } }).user = {
      sub: 'test-user',
      roles: ['transport_officer'],
    };
  });
  await app.register(transportPlugin, {
    repository: new InMemoryTransportRepository(),
    gpsRetentionSweep: { enabled: false },
  });
  await app.ready();
  return app;
}

describe('sandbox GPS / attendance-on-bus production gate (PRC-M445)', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
    vi.unstubAllEnvs();
  });

  it('does not serve the sandbox endpoints under NODE_ENV=production', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('PROVIDER_MODE', '');
    vi.stubEnv('ALLOW_SANDBOX_PROVIDERS', '');
    app = await buildApp();

    const ping = await app.inject({
      method: 'POST',
      url: `/transport/vehicles/${vehicleId}/gps`,
      payload: { latitude: 12.97, longitude: 77.59 },
    });
    expect(ping.statusCode).toBe(404);
    const pings = await app.inject({ method: 'GET', url: `/transport/vehicles/${vehicleId}/gps` });
    expect(pings.statusCode).toBe(404);
    const board = await app.inject({
      method: 'POST',
      url: '/transport/attendance-on-bus',
      payload: { vehicleId, studentId: tenantId, eventType: 'board' },
    });
    expect(board.statusCode).toBe(404);
    const boarded = await app.inject({ method: 'GET', url: '/transport/attendance-on-bus' });
    expect(boarded.statusCode).toBe(404);
  });

  it('serves them in production only with an explicit sandbox opt-in', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('ALLOW_SANDBOX_PROVIDERS', '1');
    app = await buildApp();

    const boarded = await app.inject({ method: 'GET', url: '/transport/attendance-on-bus' });
    expect(boarded.statusCode).toBe(200);
    expect(boarded.json().mode).toBe('sandbox');
  });

  it('keeps them outside production', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    app = await buildApp();

    const boarded = await app.inject({ method: 'GET', url: '/transport/attendance-on-bus' });
    expect(boarded.statusCode).toBe(200);
  });

  it('resolves the gate from env, with an explicit override winning', () => {
    expect(sandboxDeviceStubsEnabled({ NODE_ENV: 'production' })).toBe(false);
    expect(sandboxDeviceStubsEnabled({ NODE_ENV: 'production', PROVIDER_MODE: 'sandbox' })).toBe(
      true,
    );
    expect(sandboxDeviceStubsEnabled({ NODE_ENV: 'test' })).toBe(true);
    expect(sandboxDeviceStubsEnabled({ NODE_ENV: 'production' }, true)).toBe(true);
    expect(sandboxDeviceStubsEnabled({ NODE_ENV: 'development' }, false)).toBe(false);
  });
});
