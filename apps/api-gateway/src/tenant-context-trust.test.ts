/**
 * W1-SEC-01 (COMPLETE) — tenant authorization scope must come from verified
 * JWT UUID claim or trusted slug→UUID lookup; client X-Tenant-ID and raw
 * hostname fallthrough must never grant tenant scope on authenticated routes.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

import { buildApp } from './app.js';
import { healthUiPlugin } from './health-ui-plugin.js';
import { HEALTH_DEMO_TENANT_ID } from './health-ui-seed.js';
import type { GatewayConfig } from './config.js';

delete process.env['DATABASE_URL'];

const TENANT_A = HEALTH_DEMO_TENANT_ID;
const TENANT_B = '11111111-1111-4111-8111-111111111111';

function createTestJwtPayload(overrides?: Record<string, unknown>) {
  return {
    sub: 'user-123',
    tenantId: '550e8400-e29b-41d4-a716-446655440000',
    email: 'test@example.com',
    displayName: 'Test User',
    roles: [{ roleId: 'admin', roleName: 'Administrator', areaId: null }],
    areas: [],
    institutions: [],
    jti: 'test-jti-123',
    sessionId: 'test-session-123',
    ...overrides,
  } as Record<string, unknown>;
}

function createTestConfig(overrides?: Partial<GatewayConfig>): GatewayConfig {
  return {
    port: 0,
    host: '127.0.0.1',
    env: 'test',
    rateLimiting: { windowMs: 60000, maxRequests: 100 },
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
      auth: {
        prefix: '/auth',
        target: 'http://127.0.0.1:1',
        healthCheck: '/health',
      },
    },
    ...overrides,
  };
}

describe('W1-SEC-01 (COMPLETE) tenant context trust', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildApp({ config: createTestConfig() });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it('rejects authenticated requests when JWT lacks tenantId and only X-Tenant-ID is supplied', async () => {
    const { tenantId: _omit, ...payloadWithoutTenant } = createTestJwtPayload();
    const token = app.jwt.sign(payloadWithoutTenant);

    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/institutions',
      headers: {
        authorization: `Bearer ${token}`,
        'x-tenant-id': TENANT_B,
      },
    });

    expect(response.statusCode).toBe(401);
    expect(response.json().code).toBe('TENANT_RESOLUTION_FAILED');
  });

  it('rejects authenticated requests when JWT lacks tenantId even if Host has a tenant subdomain', async () => {
    const { tenantId: _omit, ...payloadWithoutTenant } = createTestJwtPayload();
    const token = app.jwt.sign(payloadWithoutTenant);

    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/institutions',
      headers: {
        authorization: `Bearer ${token}`,
        host: 'ministry-edu.proctira.org',
      },
    });

    expect(response.statusCode).toBe(401);
    expect(response.json().code).toBe('TENANT_RESOLUTION_FAILED');
    // PRC-L584: the client message is generic (no tenant UUID/slug echo); the
    // detailed reason is logged server-side only.
    expect(String(response.json().message)).toBe('Tenant could not be resolved for this request.');
  });

  it('rejects authenticated requests with invalid (non-UUID) JWT tenantId', async () => {
    const token = app.jwt.sign(createTestJwtPayload({ tenantId: 'not-a-uuid' }));

    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/institutions',
      headers: {
        authorization: `Bearer ${token}`,
        host: 'ministry-edu.proctira.org',
      },
    });

    expect(response.statusCode).toBe(401);
    expect(response.json().code).toBe('TENANT_RESOLUTION_FAILED');
    // PRC-L584: the client message is generic (no tenant UUID/slug echo); the
    // detailed reason is logged server-side only.
    expect(String(response.json().message)).toBe('Tenant could not be resolved for this request.');
  });

  it('JWT-bound tenant is accepted on protected routes even when X-Tenant-ID mismatches', async () => {
    const jwtTenant = '550e8400-e29b-41d4-a716-446655440000';
    const token = app.jwt.sign(
      createTestJwtPayload({
        tenantId: jwtTenant,
        roles: [{ roleId: 'platform_admin', roleName: 'Platform Administrator', areaId: null }],
      }),
    );

    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/institutions',
      headers: {
        authorization: `Bearer ${token}`,
        'x-tenant-id': TENANT_B,
      },
    });

    // Spoofed header must not cause tenant-resolution failure; JWT UUID binds scope.
    expect(response.statusCode).not.toBe(401);
    expect(response.json()?.code).not.toBe('TENANT_RESOLUTION_FAILED');
    if (response.statusCode === 200) {
      expect(response.json().data).toBeInstanceOf(Array);
    }
  });

  it('health UI must not prefer X-Tenant-ID over JWT user.tenantId when request.tenantId is unset', async () => {
    const local = Fastify();
    local.addHook('onRequest', async (request) => {
      (request as { user?: { sub: string; tenantId: string; roles: unknown[] } }).user = {
        sub: 'u1',
        tenantId: TENANT_A,
        roles: [{ roleId: 'health_officer', roleName: 'HEALTH_OFFICER', areaId: 'area-1' }],
      };
    });
    await local.register(healthUiPlugin);
    await local.ready();

    const response = await local.inject({
      method: 'GET',
      url: '/health/records',
      headers: { 'x-tenant-id': TENANT_B },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as { data: unknown[] };
    expect(body.data.length).toBeGreaterThan(0);

    await local.close();
  });
});

describe('AIT-T01-001 platform-tenant operator on the platform control plane', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = await buildApp({ config: createTestConfig() });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });

  const platformToken = (roleId: string) =>
    app.jwt.sign(
      createTestJwtPayload({
        sub: `operator-${roleId}`,
        tenantId: 'platform',
        roles: [{ roleId, roleName: roleId, areaId: null }],
      }),
    );
  const call = (method: 'GET' | 'POST', url: string, token: string) =>
    app.inject({
      method,
      url,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(method === 'POST' ? { payload: {} } : {}),
    });

  it('platform_admin with the platform tenant claim lists tenants', async () => {
    const response = await call('GET', '/api/v1/tenants', platformToken('platform_admin'));
    expect(response.statusCode).not.toBe(401);
    expect(response.statusCode).toBeLessThan(500);
  });

  // Lane-1 review B1: a write's audit row needs a uuid tenant, so platform-tenant
  // writes keep tenant resolution (platform-tenant-audit.test.ts).
  it('platform_admin with the platform tenant claim is refused on POST /api/v1/break-glass', async () => {
    const response = await call('POST', '/api/v1/break-glass', platformToken('platform_admin'));
    expect(response.statusCode).toBe(401);
    expect(response.json().code).toBe('TENANT_RESOLUTION_FAILED');
  });

  it('a narrower platform role reaches its console area and is refused outside it', async () => {
    const opsSupport = platformToken('ops_support');
    const health = await call('GET', '/api/v1/platform/health', opsSupport);
    expect(health.statusCode).not.toBe(401);
    expect(health.statusCode).toBeLessThan(500);
    const tenants = await call('GET', '/api/v1/tenants', opsSupport);
    expect(tenants.statusCode).toBe(403);
  });

  it('the platform tenant claim is still refused on tenant routes', async () => {
    const response = await call('GET', '/api/v1/students', platformToken('platform_admin'));
    expect(response.statusCode).toBe(401);
    expect(response.json().code).toBe('TENANT_RESOLUTION_FAILED');
  });

  it('a platform-tenant token without a platform role is refused on platform routes', async () => {
    const response = await call('GET', '/api/v1/tenants', platformToken('admin'));
    expect(response.statusCode).toBe(401);
    expect(response.json().code).toBe('TENANT_RESOLUTION_FAILED');
  });

  it('a non-UUID tenant claim other than platform is still refused on platform routes', async () => {
    const token = app.jwt.sign(
      createTestJwtPayload({
        tenantId: 'not-a-uuid',
        roles: [{ roleId: 'platform_admin', roleName: 'platform_admin', areaId: null }],
      }),
    );
    const response = await call('GET', '/api/v1/tenants', token);
    expect(response.statusCode).toBe(401);
    expect(response.json().code).toBe('TENANT_RESOLUTION_FAILED');
  });
});

describe('AIT-T01-001: the platform tenant claim is refused on the tenant audit-log API', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = await buildApp({ config: createTestConfig() });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });

  // PRC-L280: /api/v1/audit-logs rows are bound to the caller's tenant, so a
  // platform-tenant token (no tenant) keeps tenant resolution there (401),
  // although the coarse segment map gives `audit-logs` the platform resource.
  for (const [method, url] of [
    ['GET', '/api/v1/audit-logs'],
    ['GET', '/api/v1/audit-logs/chain/verify'],
    ['POST', '/api/v1/audit-logs'],
    ['PUT', '/api/v1/audit-logs/retention'],
  ] as const) {
    it(`${method} ${url} → 401 TENANT_RESOLUTION_FAILED for a platform_admin platform token`, async () => {
      const token = app.jwt.sign(
        createTestJwtPayload({
          sub: 'operator-audit',
          tenantId: 'platform',
          roles: [{ roleId: 'platform_admin', roleName: 'platform_admin', areaId: null }],
        }),
      );
      const response = await app.inject({
        method,
        url,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        ...(method === 'GET' ? {} : { payload: {} }),
      });
      expect(response.statusCode).toBe(401);
      expect(response.json().code).toBe('TENANT_RESOLUTION_FAILED');
    });
  }
});
