/**
 * UATENV-D38 review G1: a platform-operator write must not trip the audit gate.
 *
 * The post-hoc mutation audit records a row under the caller's tenant claim. A
 * platform operator's claim is `platform`, which the Postgres audit store cannot
 * hold: `audit_chain_lock_head` casts the bound tenant to uuid and raises 22P02
 * (db/sql/292), and `audit_log_entries.tenant_id` is a uuid FK to tenants
 * (db/sql/100). That raw error counts as an audit outage, so in production one
 * 2xx platform write refused every tenant's sensitive writes with 503 for 5 s
 * and lost its own audit row.
 *
 * No reserved platform audit tenant exists yet, so platform-operator writes stay
 * refused at tenant resolution (as before UATENV-D38) and only the console's
 * reads pass. The recorder below enforces uuid tenant ids the way pg does; the
 * in-memory store used elsewhere accepts any string, which hid the defect.
 *
 * D36 (owner decision 2026-11-30): the reserved platform audit tenant now
 * exists; each refused write attempt records one `platform_console` row under
 * it (never under `platform`) and still no domain mutation row.
 */
import { PLATFORM_AUDIT_TENANT_ID } from '@proctira/common';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { authHeaders, createTestConfig, TEST_TENANT_ID } from './__tests__/gateway-test-kit.js';
import { buildApp } from './app.js';

delete process.env['DATABASE_URL'];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

describe('UATENV-D38 G1: platform-operator writes and the production audit gate', () => {
  let app: FastifyInstance;
  let recorded: Array<{ tenantId: string; entityType: string; operation: string }>;
  const savedEnv = process.env['NODE_ENV'];

  beforeEach(async () => {
    // Own app per case so a tripped gate cannot leak between cases.
    app = await buildApp({
      config: createTestConfig(),
      tenantAdminProvisioner: {
        provisionTenantAdmin: async ({ tenantId }) => ({ adminUserId: `admin-of-${tenantId}` }),
      },
    });
    await app.ready();
    recorded = [];
    vi.spyOn(app.auditService, 'recordAudit').mockImplementation(async (input) => {
      if (!UUID.test(input.tenantId)) {
        // What node-postgres surfaces for `'platform'::uuid`: a raw error, not an AppError.
        throw Object.assign(new Error('invalid input syntax for type uuid: "platform"'), {
          code: '22P02',
        });
      }
      recorded.push({
        tenantId: input.tenantId,
        entityType: input.entityType,
        operation: input.operation,
      });
      return undefined as never;
    });
    process.env['NODE_ENV'] = 'production';
  });

  afterEach(async () => {
    process.env['NODE_ENV'] = savedEnv;
    vi.restoreAllMocks();
    await app.close();
  });

  const operatorHeaders = () => ({
    authorization: `Bearer ${app.jwt.sign({
      sub: 'uat-platform-operator',
      tenantId: 'platform',
      email: 'operator@example.test',
      displayName: 'Platform Operator',
      roles: [{ roleId: 'platform_admin', roleName: 'platform_admin', areaId: null }],
      areas: [],
      institutions: [],
      jti: 'g1-jti',
      sessionId: 'g1-session',
    })}`,
    'x-tenant-id': 'platform',
    'x-platform-admin': 'true',
    'content-type': 'application/json',
  });

  const student = {
    firstName: 'Ada',
    lastName: 'Lovelace',
    dateOfBirth: '2010-01-01',
    gender: 'female',
  };

  it('a valid platform POST /api/v1/break-glass is refused before the handler and does not trip the gate', async () => {
    const breakGlass = await app.inject({
      method: 'POST',
      url: '/api/v1/break-glass',
      headers: operatorHeaders(),
      payload: {
        targetTenantId: TEST_TENANT_ID,
        justification: 'Customer-approved support case 4421 for UAT.',
        scope: 'read',
        durationMinutes: 30,
      },
    });
    expect(breakGlass.statusCode).toBe(401);
    expect(breakGlass.json().code).toBe('TENANT_RESOLUTION_FAILED');
    expect(breakGlass.headers['x-audit-status']).toBeUndefined();

    const next = await app.inject({
      method: 'POST',
      url: '/api/v1/students',
      headers: authHeaders(app, { roles: ['admin'] }),
      payload: student,
    });
    expect(next.statusCode).toBe(201);
    expect(next.headers['x-audit-status']).toBeUndefined();
    expect(recorded).toEqual([
      { tenantId: PLATFORM_AUDIT_TENANT_ID, entityType: 'platform_console', operation: 'CREATE' },
      { tenantId: TEST_TENANT_ID, entityType: expect.any(String), operation: 'CREATE' },
    ]);
  });

  it.each([
    ['POST', '/api/v1/plugins/plugin-1/approve'],
    ['POST', '/api/v1/break-glass/bg_1/approve'],
    ['DELETE', '/api/v1/tenants/550e8400-e29b-41d4-a716-446655440000'],
  ] as const)('the platform operator token is refused on %s %s', async (method, url) => {
    const response = await app.inject({
      method,
      url,
      headers: operatorHeaders(),
      payload: { reason: 'UAT G1 refusal check, no state change.' },
    });
    expect(response.statusCode).toBe(401);
    expect(response.json().code).toBe('TENANT_RESOLUTION_FAILED');
    expect(recorded).toEqual([
      { tenantId: PLATFORM_AUDIT_TENANT_ID, entityType: 'platform_console', operation: 'CREATE' },
    ]);
  });

  // PRT-T09-1 (decision PRT-T09-D09, confirm at E4): the console's tenant lifecycle writes
  // are admitted for a full platform_admin and audited under the reserved platform tenant.
  const newTenant = {
    name: 'Fresh Install School',
    slug: 'fresh-install-school',
    plan: 'pilot',
    region: 'ap-south-1',
    admin: {
      firstName: 'Asha',
      lastName: 'Rao',
      email: 'principal@fresh-install.example',
      password: 'Temporary-Pass-123',
    },
  };

  it('a platform operator creates and suspends a tenant; audit rows land under the reserved tenant', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/tenants',
      headers: operatorHeaders(),
      payload: newTenant,
    });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ slug: 'fresh-install-school', status: 'active' });
    expect(created.headers['x-audit-status']).toBeUndefined();
    const tenantId = created.json().id as string;

    const suspended = await app.inject({
      method: 'POST',
      url: `/api/v1/tenants/${tenantId}/suspend`,
      headers: operatorHeaders(),
      payload: { reason: 'T9 suspension check for the fresh install.' },
    });
    expect(suspended.statusCode).toBe(200);
    expect(suspended.json()).toMatchObject({ id: tenantId, status: 'suspended' });

    // The gate did not trip: a school's sensitive write right after still commits.
    const next = await app.inject({
      method: 'POST',
      url: '/api/v1/students',
      headers: authHeaders(app, { roles: ['admin'] }),
      payload: student,
    });
    expect(next.statusCode).toBe(201);
    expect(next.headers['x-audit-status']).toBeUndefined();
    expect(recorded.filter((r) => r.tenantId !== PLATFORM_AUDIT_TENANT_ID)).toEqual([
      { tenantId: TEST_TENANT_ID, entityType: expect.any(String), operation: 'CREATE' },
    ]);
    expect(
      recorded.filter(
        (r) => r.tenantId === PLATFORM_AUDIT_TENANT_ID && r.entityType !== 'platform_console',
      ),
    ).toHaveLength(2);
  });

  it('a narrower platform role (billing, which may read tenants) is refused on tenant create', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/tenants',
      headers: {
        ...operatorHeaders(),
        authorization: `Bearer ${app.jwt.sign({
          sub: 'uat-platform-billing',
          tenantId: 'platform',
          email: 'billing@example.test',
          displayName: 'Platform Billing',
          roles: [{ roleId: 'billing', roleName: 'billing', areaId: null }],
          areas: [],
          institutions: [],
          jti: 't09-jti',
          sessionId: 't09-session',
        })}`,
      },
      payload: newTenant,
    });
    expect(response.statusCode).toBe(401);
    expect(response.json().code).toBe('TENANT_RESOLUTION_FAILED');
  });
});
