/**
 * PR-B7 — payroll returns at the gateway (`/api/v1/staff/payroll-returns/*`, RBAC resource
 * `payroll-return`). End to end through the gateway RBAC hook and the staff package guard
 * (in-memory stores, no DATABASE_URL):
 *
 * | roles                                            | payroll-returns | payroll register |
 * | accountant, bursar, finance_officer              | 200 / 409       | 403 (no staff)   |
 * | hr_officer, staff_admin, admin, principal        | 200 / 409       | unchanged        |
 * | registrar, admissions_officer                    | 403 (gateway)   | unchanged        |
 * | teacher, staff, parent, student                  | 403 (gateway)   | 403              |
 *
 * An unposted month answers 409 from the package, which proves the request passed both
 * gates; 403 proves a gate refused it.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { PAYROLL_RETURN_RESOURCE, type PermissionAction } from '@proctira/auth';
import { buildApp } from './app.js';
import type { GatewayConfig } from './config.js';
import { CREDENTIAL_HARD_DENY_RESOURCES } from './credential-principals.js';
import { createGatewayRbacRegistry, resourceForApiPath } from './rbac-registry.js';

delete process.env['DATABASE_URL'];

const TENANT_A = '550e8400-e29b-41d4-a716-446655440000';
const ACTIONS: PermissionAction[] = ['read', 'list', 'create', 'update', 'delete', 'manage'];
const READERS = [
  'accountant',
  'bursar',
  'finance_officer',
  'hr_officer',
  'staff_admin',
  'admin',
  'principal',
] as const;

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

describe('payroll-return resource in the gateway registry (PR-B7)', () => {
  const registry = createGatewayRbacRegistry();

  it('resolves /staff/payroll-returns/* to payroll-return and leaves /staff alone', () => {
    expect(resourceForApiPath('/api/v1/staff/payroll-returns/epf-ecr')).toBe(
      PAYROLL_RETURN_RESOURCE,
    );
    expect(resourceForApiPath('/api/v1/staff/payroll-returns/epf-ecr/summary?month=2026-10')).toBe(
      PAYROLL_RETURN_RESOURCE,
    );
    expect(resourceForApiPath('/api/v1/staff/payroll/export')).toBe('staff');
    expect(resourceForApiPath('/api/v1/staff')).toBe('staff');
  });

  it('grants read and list only to HR, finance and the school admins', () => {
    for (const roleId of READERS) {
      for (const action of ACTIONS) {
        expect(
          registry.roleHasPermission(roleId, PAYROLL_RETURN_RESOURCE, action),
          `${roleId} ${action}`,
        ).toBe(action === 'read' || action === 'list');
      }
    }
    for (const roleId of [
      'registrar',
      'admissions_officer',
      'teacher',
      'staff',
      'guardian',
      'parent',
      'student',
      'nurse',
    ]) {
      expect(registry.roleHasPermission(roleId, PAYROLL_RETURN_RESOURCE, 'read'), roleId).toBe(
        false,
      );
    }
    expect(registry.roleHasPermission('accountant', 'staff', 'read')).toBe(false);
  });

  it('API keys can never reach payroll returns', () => {
    expect(CREDENTIAL_HARD_DENY_RESOURCES.has(PAYROLL_RETURN_RESOURCE)).toBe(true);
  });
});

describe('payroll returns through the gateway hook and the staff package guard (PR-B7)', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = await buildApp({ config: createTestConfig() });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });

  function bearer(roleIds: readonly string[]): string {
    return app.jwt.sign({
      sub: `user-${roleIds.join('-')}`,
      tenantId: TENANT_A,
      email: 'payroll@example.com',
      displayName: 'Payroll User',
      roles: roleIds.map((roleId) => ({ roleId, roleName: roleId, areaId: 'root' })),
      areas: [],
      institutions: [],
      jti: `jti-pr-${roleIds.join('-')}`,
      sessionId: `session-pr-${roleIds.join('-')}`,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);
  }

  async function get(url: string, roleIds: readonly string[]) {
    return app.inject({
      method: 'GET',
      url,
      headers: { authorization: `Bearer ${bearer(roleIds)}`, 'x-tenant-id': TENANT_A },
    });
  }

  const ECR = '/api/v1/staff/payroll-returns/epf-ecr?month=2001-01';

  it('the finance, HR and admin roles pass both gates (unposted month -> 409)', async () => {
    for (const roleId of READERS) {
      const res = await get(ECR, [roleId]);
      expect(res.statusCode, `${roleId}: ${res.body}`).toBe(409);
      expect(res.json()).toMatchObject({ code: 'PAYROLL_NOT_POSTED' });
    }
  });

  it('registrar, admissions officer, teachers, office staff and portal roles get 403', async () => {
    for (const roleId of [
      'registrar',
      'admissions_officer',
      'teacher',
      'staff',
      'parent',
      'student',
    ]) {
      expect((await get(ECR, [roleId])).statusCode, roleId).toBe(403);
    }
  });

  it('the accountant still cannot read the payroll register or the HR records', async () => {
    expect(
      (await get('/api/v1/staff/payroll/export?month=2001-01', ['accountant'])).statusCode,
    ).toBe(403);
    expect((await get('/api/v1/staff/contracts', ['accountant'])).statusCode).toBe(403);
    expect((await get('/api/v1/staff', ['accountant'])).statusCode).toBe(403);
  });
});
