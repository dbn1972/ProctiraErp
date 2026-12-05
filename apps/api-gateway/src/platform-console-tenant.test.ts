/**
 * UATENV-D38 (E3F-N1): the admin console's reads for the platform operator.
 *
 * The console (`apps/admin-console/src/lib/api/gateway.ts`) sends the operator's
 * token (tenant claim `platform`) with `X-Tenant-ID: platform` and
 * `X-Platform-Admin: true`. Every one of its platform reads answered 401
 * TENANT_RESOLUTION_FAILED. These cases replay the console's exact requests.
 *
 * The tenant-scoped refusals below must keep holding: a `platform` claim never
 * resolves to a tenant, and the console headers grant nothing on their own
 * (W1-SEC-01).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from './app.js';
import type { GatewayConfig } from './config.js';

delete process.env['DATABASE_URL'];

function createTestConfig(): GatewayConfig {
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
      auth: { prefix: '/auth', target: 'http://127.0.0.1:1', healthCheck: '/health' },
    },
  };
}

function payload(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    sub: 'uat-platform-operator',
    tenantId: 'platform',
    email: 'operator@example.test',
    displayName: 'Platform Operator',
    roles: [{ roleId: 'platform_admin', roleName: 'platform_admin', areaId: null }],
    areas: [],
    institutions: [],
    jti: 'd38-jti',
    sessionId: 'd38-session',
    ...overrides,
  };
}

/**
 * The five reads behind the console's overview, tenants, plugins, break-glass, health and
 * audit screens: the only families where a platform token skips tenant resolution.
 */
const CONSOLE_READS = [
  '/api/v1/tenants',
  '/api/v1/plugins',
  '/api/v1/break-glass',
  '/api/v1/health/system',
  '/api/v1/audit',
] as const;

describe('UATENV-D38 admin-console platform reads', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = await buildApp({ config: createTestConfig() });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });

  const consoleGet = (url: string, token: string) =>
    app.inject({
      method: 'GET',
      url,
      headers: {
        authorization: `Bearer ${token}`,
        'x-tenant-id': 'platform',
        'x-platform-admin': 'true',
        accept: 'application/json',
      },
    });

  it.each(CONSOLE_READS)('platform operator reads %s with the console headers', async (url) => {
    const response = await consoleGet(url, app.jwt.sign(payload({})));
    expect(response.statusCode).toBe(200);
  });

  it('the platform operator token is still refused on tenant-scoped data', async () => {
    const token = app.jwt.sign(payload({}));
    for (const url of ['/api/v1/students', '/api/v1/institutions']) {
      const response = await consoleGet(url, token);
      expect(response.statusCode, url).toBe(401);
      expect(response.json().code, url).toBe('TENANT_RESOLUTION_FAILED');
    }
  });

  // The tenant audit-log API binds every row to the caller's tenant (PRC-L280), so a
  // platform-tenant token has no tenant to read or write there, even though the coarse
  // segment map gives `audit-logs` the `platform` resource.
  it.each([
    ['GET', '/api/v1/audit-logs'],
    ['GET', '/api/v1/audit-logs/chain/verify'],
    ['POST', '/api/v1/audit-logs'],
    ['PUT', '/api/v1/audit-logs/retention'],
  ] as const)('the platform operator token is refused on %s %s', async (method, url) => {
    const response = await app.inject({
      method,
      url,
      headers: {
        authorization: `Bearer ${app.jwt.sign(payload({}))}`,
        'x-tenant-id': 'platform',
        'x-platform-admin': 'true',
        'content-type': 'application/json',
      },
      ...(method === 'GET' ? {} : { payload: {} }),
    });
    expect(response.statusCode).toBe(401);
    expect(response.json().code).toBe('TENANT_RESOLUTION_FAILED');
  });

  // Review G2: only the five console families above skip tenant resolution. The other
  // `platform`-resource families keep refusing a tenantless platform token at the
  // gateway until the owner approves them with their own tests.
  it.each([
    ['GET', '/api/v1/billing/invoices'],
    ['POST', '/api/v1/billing/invoices'],
    ['GET', '/api/v1/tenant-lifecycle'],
    ['POST', '/api/v1/tenant-lifecycle/550e8400-e29b-41d4-a716-446655440000/suspend'],
    // /api/v1/privacy/*: refused with 403 PLATFORM_PRIVACY_DENIED before tenant
    // resolution (owner Deny, AIT-T01-001); see platform-privacy-deny.test.ts.
    ['GET', '/api/v1/providers'],
    ['GET', '/api/v1/admin/users'],
    ['POST', '/api/v1/developer/submissions/sub-1/review'],
    ['POST', '/api/v1/developer/docs'],
    ['GET', '/api/v1/plans'],
    ['GET', '/api/v1/themes'],
    ['GET', '/api/v1/platform/health'],
    ['GET', '/api/v1/platform/audit'],
    ['GET', '/api/v1/health/system/details'],
  ] as const)(
    'the platform operator token is refused outside the console families: %s %s',
    async (method, url) => {
      const response = await app.inject({
        method,
        url,
        headers: {
          authorization: `Bearer ${app.jwt.sign(payload({}))}`,
          'x-tenant-id': 'platform',
          'x-platform-admin': 'true',
          'content-type': 'application/json',
        },
        ...(method === 'GET' ? {} : { payload: {} }),
      });
      expect(response.statusCode).toBe(401);
      expect(response.json().code).toBe('TENANT_RESOLUTION_FAILED');
    },
  );

  it('a token with no tenant claim gains nothing from X-Tenant-ID: platform (W1-SEC-01)', async () => {
    const { tenantId: _omit, ...noTenant } = payload({});
    const response = await consoleGet('/api/v1/tenants', app.jwt.sign(noTenant));
    expect(response.statusCode).toBe(401);
    expect(response.json().code).toBe('TENANT_RESOLUTION_FAILED');
  });

  it('a platform-tenant token without a platform role is refused', async () => {
    const token = app.jwt.sign(
      payload({ roles: [{ roleId: 'admin', roleName: 'Administrator', areaId: null }] }),
    );
    const response = await consoleGet('/api/v1/tenants', token);
    expect(response.statusCode).toBe(401);
    expect(response.json().code).toBe('TENANT_RESOLUTION_FAILED');
  });

  it('a tenant administrator gets no platform data from the console headers', async () => {
    const token = app.jwt.sign(
      payload({
        sub: 'tenant-admin',
        tenantId: '550e8400-e29b-41d4-a716-446655440000',
        roles: [{ roleId: 'admin', roleName: 'Administrator', areaId: null }],
      }),
    );
    for (const url of CONSOLE_READS) {
      const response = await consoleGet(url, token);
      expect(response.statusCode, url).toBe(403);
    }
  });
});
