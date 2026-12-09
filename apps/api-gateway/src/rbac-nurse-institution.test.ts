/**
 * AIT-T12-007: the nurse's health forms list the schools. The nurse could not list
 * institutions, so "Log nurse visit" showed "No schools loaded" and could not be saved.
 * The gateway now grants the nurse institution read/list only (school structure, not
 * personal data), as it does for the registrar's admissions lookups; health writes stay
 * school-bound in the health package.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import type { GatewayConfig } from './config.js';
import { createGatewayRbacRegistry } from './rbac-registry.js';
delete process.env['DATABASE_URL'];
const TENANT_ID = '550e8400-e29b-41d4-a716-446655440000';
const SCHOOL_A = '6f1c2d3e-4b5a-4c6d-8e7f-901234567890';
const RBAC_DENY = 'No role assignment grants';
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
    },
  };
}
describe('AIT-T12-007 nurse school list', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = await buildApp({ config: createTestConfig() });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });
  const call = (method: 'GET' | 'POST', url: string) =>
    app.inject({
      method,
      url,
      headers: {
        authorization: `Bearer ${app.jwt.sign({
          sub: 'nurse-user',
          tenantId: TENANT_ID,
          email: 'nurse@test.com',
          displayName: 'nurse',
          roles: [{ roleId: 'nurse', roleName: 'Nurse', areaId: 'root' }],
          areas: [],
          institutions: [SCHOOL_A],
          jti: 'jti-nurse',
          sessionId: 'sess-nurse',
        })}`,
        'x-tenant-id': TENANT_ID,
      },
      ...(method === 'POST' ? { payload: {} } : {}),
    });
  it('the registry grants the nurse institution read/list and no institution write', () => {
    const registry = createGatewayRbacRegistry();
    expect(registry.roleHasPermission('nurse', 'institution', 'list')).toBe(true);
    expect(registry.roleHasPermission('nurse', 'institution', 'read')).toBe(true);
    for (const action of ['create', 'update', 'delete'] as const) {
      expect(registry.roleHasPermission('nurse', 'institution', action)).toBe(false);
    }
  });
  it('the nurse passes the RBAC hook on GET /institutions and is refused a write', async () => {
    const list = await call('GET', '/api/v1/institutions?pageSize=100');
    expect(list.statusCode).toBe(200);
    const write = await call('POST', '/api/v1/institutions');
    expect(write.statusCode).toBe(403);
    expect(String(write.json().message)).toContain(RBAC_DENY);
  });
});
