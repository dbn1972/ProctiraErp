/**
 * UAT X4 — a guardian registers, lists and deletes only their own push device
 * through the full gateway (RBAC hook + mutating-route inventory + the
 * notification package). Before AIT-T01-010 (#835) the only inventory rule that
 * matched `POST /api/v1/notifications/devices` was `notification.staff`, so a
 * guardian got 403 "No role assignment grants 'create' on 'notification'".
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';

import { buildApp } from './app.js';
import type { GatewayConfig } from './config.js';

delete process.env['DATABASE_URL'];

const TENANT_A = '550e8400-e29b-41d4-a716-446655440000';
const TENANT_B = '11111111-1111-4111-8111-111111111111';
const DEVICES = '/api/v1/notifications/devices';

type Role = { roleId: string; roleName: string; areaId: string | null };

const GUARDIAN: Role = { roleId: 'guardian', roleName: 'Guardian', areaId: null };
const PARENT: Role = { roleId: 'parent', roleName: 'Parent', areaId: null };

function createTestConfig(): GatewayConfig {
  return {
    port: 0,
    host: '127.0.0.1',
    env: 'test',
    rateLimiting: { windowMs: 60000, maxRequests: 1000 },
    cors: {
      origins: ['http://localhost:3000'],
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      credentials: true,
    },
    jwt: {
      secret: 'test-secret-key-for-testing-only',
      issuer: 'proctira-test',
      audience: 'proctira-test-api',
      accessTokenExpiresIn: '15m',
    },
    tenant: { baseDomain: 'proctira.org', headerName: 'x-tenant-id' },
    services: {
      auth: { prefix: '/auth', target: 'http://127.0.0.1:1', healthCheck: '/health' },
      institutions: {
        prefix: '/institutions',
        target: 'http://localhost:3002',
        healthCheck: '/health',
      },
      students: { prefix: '/students', target: 'http://localhost:3003', healthCheck: '/health' },
    },
  };
}

interface DeviceDto {
  id: string;
  platform: string;
  pushToken: string;
}

describe('UAT X4: guardian push device self-registration', () => {
  let app: FastifyInstance;

  function token(sub: string, tenantId: string, role: Role = GUARDIAN): string {
    return app.jwt.sign({
      sub,
      tenantId,
      email: `${sub}@example.test`,
      displayName: sub,
      roles: [role],
      areas: [],
      institutions: [],
      jti: `jti-${sub}-${tenantId}`,
      sessionId: `session-${sub}-${tenantId}`,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);
  }

  function auth(jwt: string, extra: Record<string, string> = {}) {
    return { authorization: `Bearer ${jwt}`, ...extra };
  }

  async function register(jwt: string, body: Record<string, unknown>, extra = {}) {
    return app.inject({ method: 'POST', url: DEVICES, headers: auth(jwt, extra), payload: body });
  }

  async function list(jwt: string): Promise<DeviceDto[]> {
    const res = await app.inject({ method: 'GET', url: DEVICES, headers: auth(jwt) });
    expect(res.statusCode).toBe(200);
    return (res.json() as { data: DeviceDto[] }).data;
  }

  beforeAll(async () => {
    app = await buildApp({ config: createTestConfig() });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it('a guardian registers their own device (201) and lists it', async () => {
    const jwt = token('guardian-a', TENANT_A);
    const res = await register(jwt, { platform: 'android', pushToken: 'tok-a' });
    expect(res.statusCode, res.body).toBe(201);
    const created = res.json() as DeviceDto;
    expect(created.pushToken).toBe('tok-a');

    const devices = await list(jwt);
    expect(devices.map((d) => d.id)).toEqual([created.id]);
  });

  it('a parent role registers their own device (201)', async () => {
    const jwt = token('parent-p', TENANT_A, PARENT);
    const res = await register(jwt, { platform: 'ios', pushToken: 'tok-p' });
    expect(res.statusCode, res.body).toBe(201);
    expect((await list(jwt)).map((d) => d.pushToken)).toEqual(['tok-p']);
  });

  it('guardian B cannot register, see or delete guardian A device', async () => {
    const jwtA = token('guardian-a', TENANT_A);
    const jwtB = token('guardian-b', TENANT_A);
    const aDevice = (await list(jwtA)).find((d) => d.pushToken === 'tok-a');
    expect(aDevice).toBeDefined();

    const spoof = await register(jwtB, {
      platform: 'android',
      pushToken: 'tok-b',
      userId: 'guardian-a',
    });
    expect(spoof.statusCode).toBe(400);
    expect((spoof.json() as { code: string }).code).toBe('VALIDATION_ERROR');

    expect((await list(jwtB)).map((d) => d.id)).not.toContain(aDevice!.id);

    const del = await app.inject({
      method: 'DELETE',
      url: `${DEVICES}/${aDevice!.id}`,
      headers: auth(jwtB),
    });
    expect(del.statusCode).toBe(404);
    expect((await list(jwtA)).map((d) => d.id)).toContain(aDevice!.id);
  });

  it('a push token has one owner: re-registration by B removes it from A', async () => {
    const jwtA = token('guardian-a', TENANT_A);
    const jwtB = token('guardian-b', TENANT_A);
    const res = await register(jwtB, { platform: 'android', pushToken: 'tok-a' });
    expect(res.statusCode, res.body).toBe(201);

    expect((await list(jwtA)).map((d) => d.pushToken)).not.toContain('tok-a');
    expect((await list(jwtB)).map((d) => d.pushToken)).toContain('tok-a');

    // Give tok-a back to A for the cross-tenant cases below.
    expect((await register(jwtA, { platform: 'android', pushToken: 'tok-a' })).statusCode).toBe(
      201,
    );
  });

  it('the same user id in another tenant cannot see or delete the device', async () => {
    const jwtA = token('guardian-a', TENANT_A);
    const jwtOther = token('guardian-a', TENANT_B);
    const aDevice = (await list(jwtA)).find((d) => d.pushToken === 'tok-a');
    expect(aDevice).toBeDefined();

    expect(await list(jwtOther)).toEqual([]);
    const del = await app.inject({
      method: 'DELETE',
      url: `${DEVICES}/${aDevice!.id}`,
      headers: auth(jwtOther),
    });
    expect(del.statusCode).toBe(404);
    expect((await list(jwtA)).map((d) => d.id)).toContain(aDevice!.id);
  });

  it('an x-tenant-id header cannot move a registration into another tenant', async () => {
    const jwtA = token('guardian-a', TENANT_A);
    const jwtOther = token('guardian-a', TENANT_B);
    const res = await register(
      jwtOther,
      { platform: 'web', pushToken: 'tok-x' },
      { 'x-tenant-id': TENANT_A },
    );
    expect(res.statusCode, res.body).toBe(201);

    expect((await list(jwtA)).map((d) => d.pushToken)).not.toContain('tok-x');
    expect((await list(jwtOther)).map((d) => d.pushToken)).toEqual(['tok-x']);
  });

  it('a guardian still cannot use the staff send path (403)', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/notifications/send',
      headers: auth(token('guardian-a', TENANT_A)),
      payload: {},
    });
    expect(res.statusCode).toBe(403);
  });

  it('device registration without a token is 401', async () => {
    const res = await app.inject({
      method: 'POST',
      url: DEVICES,
      payload: { platform: 'android', pushToken: 'tok-anon' },
    });
    expect(res.statusCode).toBe(401);
  });
});
