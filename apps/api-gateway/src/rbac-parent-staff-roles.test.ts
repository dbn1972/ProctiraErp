/**
 * PRC-M319 — `/api/v1/parent-portal/staff/*` (custody provisioning and staff messaging)
 * at the gateway. Owner decision 2026-11-21: school admin (`admin`) and registrar only,
 * not finance staff.
 *
 * The path maps to its own `parent-staff` resource (reads and the mutating inventory), so
 * the portal self-service `parent` grants every guardian holds never reach it. End to end
 * through the gateway RBAC hook and the package guard: registrar and admin get 201; bursar,
 * finance_officer, accountant, principal, teacher, guardian, parent and student get 403.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { PermissionAction } from '@proctira/auth';
import { buildApp } from './app.js';
import type { GatewayConfig } from './config.js';
import { resolveExactMutatingAuthz } from './mutating-route-authz.js';
import {
  createGatewayRbacRegistry,
  PARENT_STAFF_RESOURCE,
  resourceForApiPath,
} from './rbac-registry.js';
delete process.env['DATABASE_URL'];
const TENANT_A = '550e8400-e29b-41d4-a716-446655440000';
const ALLOWED = ['admin', 'registrar'] as const;
const DENIED = [
  'bursar',
  'finance_officer',
  'accountant',
  'principal',
  'teacher',
  'staff',
  'nurse',
  'guardian',
  'parent',
  'student',
] as const;
const ACTIONS: PermissionAction[] = ['read', 'list', 'create', 'update', 'delete'];
function createTestConfig(): GatewayConfig {
  return {
    port: 0,
    host: '127.0.0.1',
    env: 'test',
    rateLimiting: { windowMs: 60000, maxRequests: 10000 },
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

describe('parent-portal staff resource in the gateway registry (PRC-M319)', () => {
  const registry = createGatewayRbacRegistry();

  it('maps /parent-portal/staff reads and writes to parent-staff, other portal paths to parent', () => {
    expect(resourceForApiPath('/api/v1/parent-portal/staff/households')).toBe(
      PARENT_STAFF_RESOURCE,
    );
    expect(resourceForApiPath('/api/v1/parent-portal/staff/messages/threads')).toBe(
      PARENT_STAFF_RESOURCE,
    );
    expect(resourceForApiPath('/api/v1/parent-portal/messages/threads')).toBe('parent');
    expect(
      resolveExactMutatingAuthz('POST', '/api/v1/parent-portal/staff/custody-restrictions'),
    ).toMatchObject({ resource: PARENT_STAFF_RESOURCE, action: 'create' });
    expect(resolveExactMutatingAuthz('POST', '/api/v1/parent-portal/children/links')).toMatchObject(
      { resource: 'parent', action: 'create' },
    );
  });

  it('grants parent-staff to admin and registrar only', () => {
    for (const roleId of ALLOWED) {
      for (const action of ACTIONS) {
        expect(registry.roleHasPermission(roleId, PARENT_STAFF_RESOURCE, action), roleId).toBe(
          true,
        );
      }
    }
    for (const roleId of DENIED) {
      for (const action of ACTIONS) {
        expect(
          registry.roleHasPermission(roleId, PARENT_STAFF_RESOURCE, action),
          `${roleId} ${action}`,
        ).toBe(false);
      }
    }
    // Wildcard holders pass the gateway; the package guard (isProvisioningStaff) refuses them.
    const holders = registry
      .getAllRoles()
      .filter((role) =>
        role.permissions.some(
          (p) =>
            p.resource === PARENT_STAFF_RESOURCE || (p.resource === '*' && p.action === 'manage'),
        ),
      )
      .map((role) => role.roleId)
      .sort();
    expect(holders).toEqual(['admin', 'platform_admin', 'registrar', 'super-admin']);
  });

  it('gives the registrar no portal self-service parent grant', () => {
    for (const action of ACTIONS) {
      expect(registry.roleHasPermission('registrar', 'parent', action), action).toBe(false);
    }
  });
});

describe('parent-portal staff routes through the gateway hook and the package guard', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildApp({ config: createTestConfig() });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  function bearer(roleId: string): string {
    return app.jwt.sign({
      sub: `user-${roleId}`,
      tenantId: TENANT_A,
      email: `${roleId}@example.com`,
      displayName: roleId,
      roles: [{ roleId, roleName: roleId, areaId: 'root' }],
      areas: [],
      institutions: [],
      jti: `jti-parent-staff-${roleId}`,
      sessionId: `session-parent-staff-${roleId}`,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);
  }

  async function createHousehold(roleId: string) {
    return app.inject({
      method: 'POST',
      url: '/api/v1/parent-portal/staff/households',
      headers: {
        authorization: `Bearer ${bearer(roleId)}`,
        'x-tenant-id': TENANT_A,
        'content-type': 'application/json',
      },
      payload: { label: `Household ${roleId}` },
    });
  }

  it.each(ALLOWED)('%s creates a household (201)', async (roleId) => {
    const res = await createHousehold(roleId);
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json()).toMatchObject({ tenantId: TENANT_A, status: 'active' });
  });

  it.each(DENIED)('%s is refused (403)', async (roleId) => {
    const res = await createHousehold(roleId);
    expect(res.statusCode, res.body).toBe(403);
  });

  it('registrar reads staff threads for a student (200) and a guardian is refused (403)', async () => {
    const url =
      '/api/v1/parent-portal/staff/messages/threads?studentId=33333333-3333-4333-8333-333333333333';
    const ok = await app.inject({
      method: 'GET',
      url,
      headers: { authorization: `Bearer ${bearer('registrar')}`, 'x-tenant-id': TENANT_A },
    });
    expect(ok.statusCode, ok.body).toBe(200);
    const denied = await app.inject({
      method: 'GET',
      url,
      headers: { authorization: `Bearer ${bearer('guardian')}`, 'x-tenant-id': TENANT_A },
    });
    expect(denied.statusCode, denied.body).toBe(403);
  });
});
