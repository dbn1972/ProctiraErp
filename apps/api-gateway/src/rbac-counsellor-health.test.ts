/**
 * AIT-T01-013 / AIT-T01-018 — the counsellor reads health records at the
 * gateway. The web (`HEALTH_RECORD_ROLES`), the health UI plugin
 * (`HEALTH_UI_ROLE_IDS`), the health package (`HEALTH_AUTHORIZED_ROLES`) and
 * PRC-H006/M273 all admit the counsellor, but the gateway registry gave it
 * `case:manage` only, so the RBAC hook refused GET /health/records. The grant
 * is read/list only; health writes stay refused and the discipline officer
 * (the other case worker) gets no health access.
 */
import { DEFAULT_ROLES } from '@proctira/auth';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import type { GatewayConfig } from './config.js';
import { createGatewayRbacRegistry } from './rbac-registry.js';

delete process.env['DATABASE_URL'];

const TENANT_ID = '550e8400-e29b-41d4-a716-446655440000';
const INSTITUTION_ID = '6f1c2d3e-4b5a-4c6d-8e7f-901234567890';
const RBAC_DENY = "No role assignment grants 'read' on 'health' within the requested area scope";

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

function bearer(app: FastifyInstance, roleId: string) {
  return app.jwt.sign({
    sub: `${roleId}-user`,
    tenantId: TENANT_ID,
    email: `${roleId}@test.com`,
    displayName: roleId,
    roles: [{ roleId, roleName: roleId, areaId: 'root' }],
    areas: [],
    institutions: [INSTITUTION_ID],
    jti: `jti-${roleId}`,
    sessionId: `sess-${roleId}`,
  });
}

describe('AIT-T01-013/018 counsellor health read', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = await buildApp({ config: createTestConfig() });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });

  const call = (roleId: string, method: 'GET' | 'POST', url: string) =>
    app.inject({
      method,
      url,
      headers: { authorization: `Bearer ${bearer(app, roleId)}`, 'x-tenant-id': TENANT_ID },
      ...(method === 'POST' ? { payload: {} } : {}),
    });

  it('the gateway registry grants the counsellor health read/list and case manage, no health write', () => {
    const registry = createGatewayRbacRegistry();
    const counsellor = registry.getRole('counsellor');
    expect(counsellor?.permissions).toEqual(
      expect.arrayContaining([
        { resource: 'case', action: 'manage' },
        { resource: 'health', action: 'read' },
        { resource: 'health', action: 'list' },
      ]),
    );
    const healthActions = (counsellor?.permissions ?? [])
      .filter((p) => p.resource === 'health')
      .map((p) => p.action)
      .sort();
    expect(healthActions).toEqual(['list', 'read']);
    const discipline = registry.getRole('discipline_officer');
    expect(discipline?.permissions.some((p) => p.resource === 'health')).toBe(false);
  });

  it('DEFAULT_ROLES mirrors the counsellor grant (catalogue, web and gateway agree)', () => {
    const counsellor = DEFAULT_ROLES.find((r) => r.roleId === 'counsellor');
    expect(counsellor?.permissions).toEqual(
      expect.arrayContaining([
        { resource: 'case', action: 'manage' },
        { resource: 'health', action: 'read' },
        { resource: 'health', action: 'list' },
      ]),
    );
  });

  it('counsellor passes the RBAC hook on GET /api/v1/health/records', async () => {
    const response = await call('counsellor', 'GET', '/api/v1/health/records');
    expect(response.statusCode).toBe(200);
  });

  it('counsellor is refused health writes by the RBAC hook', async () => {
    const response = await call('counsellor', 'POST', '/api/v1/health/records');
    expect(response.statusCode).toBe(403);
    expect(response.json().code).toBe('FORBIDDEN');
  });

  it('discipline officer is refused health reads and writes', async () => {
    const read = await call('discipline_officer', 'GET', '/api/v1/health/records');
    expect(read.statusCode).toBe(403);
    expect(read.json().message).toBe(RBAC_DENY);
    const write = await call('discipline_officer', 'POST', '/api/v1/health/records');
    expect(write.statusCode).toBe(403);
  });
});
