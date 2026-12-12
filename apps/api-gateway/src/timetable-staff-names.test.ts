/**
 * AIT-T12-008: a teacher (no `staff` grant) names the teachers in the school timetable
 * through GET /timetable/staff-names (id + first/last name only, school-scoped) instead of
 * GET /staff, which their role may not read.
 *
 * The gateway runs without DATABASE_URL here; the read's SQL runs against a mocked shared
 * pool that records the query parameters.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
const pg = vi.hoisted(() => ({
  calls: [] as Array<{ tenantId: string; sql: string; params: unknown[] }>,
  rows: [] as Array<Record<string, unknown>>,
  enabled: false,
}));
vi.mock('@proctira/database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@proctira/database')>();
  return {
    ...actual,
    getSharedPgPool: (...args: Parameters<typeof actual.getSharedPgPool>) =>
      pg.enabled ? ({} as never) : actual.getSharedPgPool(...args),
    withPgTenant: async (
      pool: unknown,
      tenantId: string,
      fn: (client: { query: (sql: string, params: unknown[]) => unknown }) => unknown,
    ) => {
      if (!pg.enabled) return actual.withPgTenant(pool as never, tenantId, fn as never);
      return fn({
        query: async (sql: string, params: unknown[]) => {
          pg.calls.push({ tenantId, sql, params });
          return { rows: pg.rows };
        },
      });
    },
  };
});
import { buildApp } from './app.js';
import type { GatewayConfig } from './config.js';
import { createGatewayRbacRegistry } from './rbac-registry.js';
delete process.env['DATABASE_URL'];
const TENANT_ID = '550e8400-e29b-41d4-a716-446655440000';
const SCHOOL_A = '6f1c2d3e-4b5a-4c6d-8e7f-901234567890';
const SCHOOL_B = '7a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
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
describe('AIT-T12-008 timetable staff names', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = await buildApp({ config: createTestConfig() });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(() => {
    pg.calls = [];
    pg.rows = [];
    pg.enabled = true;
  });
  const call = (roleId: string, url: string, institutions: string[] = [SCHOOL_A]) =>
    app.inject({
      method: 'GET',
      url,
      headers: {
        authorization: `Bearer ${app.jwt.sign({
          sub: `${roleId}-user`,
          tenantId: TENANT_ID,
          email: `${roleId}@test.com`,
          displayName: roleId,
          roles: [{ roleId, roleName: roleId, areaId: 'root' }],
          areas: [],
          institutions,
          jti: `jti-${roleId}`,
          sessionId: `sess-${roleId}`,
        })}`,
        'x-tenant-id': TENANT_ID,
      },
    });
  const url = (institutionId: string = SCHOOL_A) =>
    `/api/v1/timetable/staff-names?institutionId=${institutionId}`;

  it('the teacher still has no staff grant', () => {
    const registry = createGatewayRbacRegistry();
    expect(registry.roleHasPermission('teacher', 'staff', 'read')).toBe(false);
    expect(registry.roleHasPermission('teacher', 'staff', 'list')).toBe(false);
    expect(registry.roleHasPermission('teacher', 'timetable', 'list')).toBe(true);
  });

  it('a teacher lists only id and names of the school staff', async () => {
    pg.rows = [{ id: 'st-1', first_name: 'Meera', last_name: 'Iyer', identity_number: 'X' }];
    const res = await call('teacher', url());
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ data: [{ id: 'st-1', firstName: 'Meera', lastName: 'Iyer' }] });
    expect(Object.keys(res.json().data[0]).sort()).toEqual(['firstName', 'id', 'lastName']);
    expect(pg.calls).toHaveLength(1);
    expect(pg.calls[0]?.tenantId).toBe(TENANT_ID);
    expect(pg.calls[0]?.params).toEqual([TENANT_ID, SCHOOL_A]);
  });

  it('selects no contact, identity, birth date or custom data and scopes to active assignments', async () => {
    await call('teacher', url());
    const sql = pg.calls[0]?.sql ?? '';
    for (const column of [
      'identity_number',
      'date_of_birth',
      'custom_data',
      'email',
      'phone',
      's.*',
    ]) {
      expect(sql).not.toContain(column);
    }
    expect(sql).toContain('staff_assignments');
    expect(sql).toContain("a.status = 'ACTIVE'");
    expect(sql).toContain('s.deleted_at IS NULL');
    expect(sql).toContain('s.tenant_id = $1::uuid');
    expect(sql).toContain('a.tenant_id = $1::uuid');
  });

  it('guardian, parent and student principals are refused', async () => {
    for (const roleId of ['guardian', 'parent', 'student']) {
      const res = await call(roleId, url());
      expect(res.statusCode, `${roleId} ${res.body}`).toBe(403);
    }
    expect(pg.calls).toEqual([]);
  });

  it('a school-bound caller asking for another school is refused', async () => {
    const res = await call('teacher', url(SCHOOL_B));
    expect(res.statusCode, res.body).toBe(403);
    expect(pg.calls).toEqual([]);
  });

  it('refuses a missing or malformed institution id', async () => {
    // A school-bound caller's missing id is filled with their primary school (G-805), so the
    // missing case is checked for a caller without an `institutions` claim.
    for (const path of [
      '/api/v1/timetable/staff-names',
      '/api/v1/timetable/staff-names?institutionId=not-a-uuid',
    ]) {
      const res = await call('teacher', path, []);
      expect(res.statusCode, path).toBe(400);
    }
    expect(pg.calls).toEqual([]);
  });

  it('a school-bound caller without an id gets their own school', async () => {
    const res = await call('teacher', '/api/v1/timetable/staff-names');
    expect(res.statusCode, res.body).toBe(200);
    expect(pg.calls[0]?.params).toEqual([TENANT_ID, SCHOOL_A]);
  });

  it('answers an empty list without a database', async () => {
    pg.enabled = false;
    const res = await call('teacher', url());
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ data: [] });
  });
});
