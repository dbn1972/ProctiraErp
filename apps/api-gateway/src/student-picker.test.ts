/**
 * AIT-T12-004/005/006: the bursar, librarian and warden pick a student through
 * GET /<domain>/student-picker (minimal fields, school-scoped) instead of GET /students,
 * which they may not read.
 *
 * The gateway runs without DATABASE_URL here; the picker's SQL runs against a mocked
 * shared pool that records the query parameters.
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
import { mayUseStudentPicker } from './student-picker.js';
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
describe('AIT-T12-004/005/006 domain student pickers', () => {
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
  it('the bursar, librarian and warden still have no student grant', () => {
    const registry = createGatewayRbacRegistry();
    for (const roleId of ['bursar', 'librarian', 'warden']) {
      expect(registry.roleHasPermission(roleId, 'student', 'read')).toBe(false);
      expect(registry.roleHasPermission(roleId, 'student', 'list')).toBe(false);
    }
    expect(mayUseStudentPicker({ roles: ['bursar'] }, 'fees')).toBe(true);
    expect(mayUseStudentPicker({ roles: ['librarian'] }, 'library')).toBe(true);
    expect(mayUseStudentPicker({ roles: ['warden'] }, 'hostel')).toBe(true);
  });
  it('each domain writer lists minimal student rows of its own school', async () => {
    pg.rows = [
      {
        id: 'stu-1',
        first_name: 'Asha',
        last_name: 'Rao',
        admission_number: 'ADM-1',
        class_name: '8-A',
        total: '1',
      },
    ];
    for (const [roleId, domain] of [
      ['bursar', 'fees'],
      ['librarian', 'library'],
      ['warden', 'hostel'],
    ] as const) {
      pg.calls = [];
      const res = await call(roleId, `/api/v1/${domain}/student-picker?search=as&pageSize=50`);
      expect(res.statusCode, `${roleId} ${res.body}`).toBe(200);
      expect(res.json()).toEqual({
        data: [
          {
            id: 'stu-1',
            firstName: 'Asha',
            lastName: 'Rao',
            admissionNumber: 'ADM-1',
            className: '8-A',
          },
        ],
        meta: { page: 1, pageSize: 50, totalItems: 1, totalPages: 1 },
      });
      expect(pg.calls).toHaveLength(1);
      expect(pg.calls[0]?.tenantId).toBe(TENANT_ID);
      expect(pg.calls[0]?.params).toEqual([TENANT_ID, [SCHOOL_A], '%as%', 50, 0]);
    }
  });
  it('selects no national ID, date of birth, contact or custom data', async () => {
    await call('bursar', '/api/v1/fees/student-picker');
    const sql = pg.calls[0]?.sql ?? '';
    for (const column of ['national_id', 'date_of_birth', 'custom_data', 'email', 'phone']) {
      expect(sql).not.toContain(column);
    }
  });
  it('a school-bound caller asking for another school gets nothing', async () => {
    const res = await call('bursar', `/api/v1/fees/student-picker?institutionId=${SCHOOL_B}`);
    expect([200, 403]).toContain(res.statusCode);
    if (res.statusCode === 200) {
      expect(res.json().data).toEqual([]);
      expect(pg.calls).toEqual([]);
    }
  });
  it('portal principals and roles without a domain write are refused', async () => {
    for (const [roleId, url] of [
      ['parent', '/api/v1/fees/student-picker'],
      ['guardian', '/api/v1/library/student-picker'],
      ['student', '/api/v1/hostel/student-picker'],
      ['teacher', '/api/v1/fees/student-picker'],
      ['bursar', '/api/v1/library/student-picker'],
      ['librarian', '/api/v1/hostel/student-picker'],
    ] as const) {
      const res = await call(roleId, url);
      expect(res.statusCode, `${roleId} ${url}`).toBe(403);
    }
    expect(pg.calls).toEqual([]);
  });
  it('refuses a bad query', async () => {
    for (const q of ['pageSize=500', 'page=0', 'institutionId=not-a-uuid']) {
      const res = await call('bursar', `/api/v1/fees/student-picker?${q}`, []);
      expect(res.statusCode, q).toBe(400);
    }
  });
});
