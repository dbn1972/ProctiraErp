/**
 * D36 (owner decision 2026-11-30): platform-operator console reads and write
 * attempts are audited under the reserved platform audit tenant, and the
 * production mutation audit gate never trips because of them.
 *
 * Production mode, own app per case (a tripped gate cannot leak). The recorder
 * enforces uuid tenant ids the way Postgres does.
 */
import { PLATFORM_AUDIT_TENANT_ID } from '@proctira/common';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { authHeaders, createTestConfig, TEST_TENANT_ID } from './__tests__/gateway-test-kit.js';
import { buildApp } from './app.js';

delete process.env['DATABASE_URL'];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OPERATOR_EMAIL = 'operator@example.test';

type Recorded = {
  tenantId: string;
  entityType: string;
  entityId: string;
  operation: string;
  userId: string;
  userName: string;
  metadata: Record<string, unknown> | null | undefined;
};

describe('D36: platform console audit rows under the reserved platform audit tenant', () => {
  let app: FastifyInstance;
  let recorded: Recorded[];
  let failReserved: boolean;
  const savedEnv = process.env['NODE_ENV'];

  beforeEach(async () => {
    app = await buildApp({ config: createTestConfig() });
    await app.ready();
    recorded = [];
    failReserved = false;
    vi.spyOn(app.auditService, 'recordAudit').mockImplementation(async (input) => {
      if (!UUID.test(input.tenantId)) {
        throw Object.assign(new Error(`invalid input syntax for type uuid: "${input.tenantId}"`), {
          code: '22P02',
        });
      }
      if (failReserved && input.tenantId === PLATFORM_AUDIT_TENANT_ID) {
        throw Object.assign(new Error('connection terminated'), { code: '57P01' });
      }
      recorded.push({
        tenantId: input.tenantId,
        entityType: input.entityType,
        entityId: input.entityId,
        operation: input.operation,
        userId: input.userId,
        userName: input.userName,
        metadata: input.metadata as Record<string, unknown> | null | undefined,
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
      email: OPERATOR_EMAIL,
      displayName: 'Platform Operator',
      roles: [{ roleId: 'platform_admin', roleName: 'platform_admin', areaId: null }],
      areas: [],
      institutions: [],
      jti: 'd36-console-jti',
      sessionId: 'd36-console-session',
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

  const consoleRows = () => recorded.filter((r) => r.entityType === 'platform_console');

  async function nextTenantWrite() {
    return app.inject({
      method: 'POST',
      url: '/api/v1/students',
      headers: authHeaders(app, { roles: ['admin'] }),
      payload: student,
    });
  }

  it('a platform console read writes one reserved-tenant row without the operator email', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/tenants?page=1',
      headers: operatorHeaders(),
    });
    expect(response.statusCode).toBe(200);
    const rows = consoleRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      tenantId: PLATFORM_AUDIT_TENANT_ID,
      entityType: 'platform_console',
      operation: 'CREATE',
      userId: 'uat-platform-operator',
      userName: 'uat-platform-operator',
    });
    expect(rows[0]!.metadata).toMatchObject({
      action: 'platform.console.read',
      outcome: 'success',
      statusCode: 200,
      method: 'GET',
      path: '/api/v1/tenants',
    });
    expect(JSON.stringify(rows[0])).not.toContain(OPERATOR_EMAIL);
    expect(recorded.filter((r) => r.tenantId === 'platform')).toEqual([]);
  });

  it('a refused platform write is audited as refused and does not trip the gate', async () => {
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
    expect(recorded).toEqual([
      expect.objectContaining({
        tenantId: PLATFORM_AUDIT_TENANT_ID,
        entityType: 'platform_console',
        entityId: '/api/v1/break-glass',
        metadata: expect.objectContaining({
          action: 'platform.console.write',
          outcome: 'refused',
          statusCode: 401,
          method: 'POST',
        }),
      }),
    ]);

    const next = await nextTenantWrite();
    expect(next.statusCode).toBe(201);
    expect(next.headers['x-audit-status']).toBeUndefined();
  });

  it('a failing platform audit write changes neither the platform response nor the gate', async () => {
    failReserved = true;
    const read = await app.inject({
      method: 'GET',
      url: '/api/v1/tenants',
      headers: operatorHeaders(),
    });
    expect(read.statusCode).toBe(200);
    // A write family still refused at tenant resolution (PRT-T09-1 admits only the
    // tenant lifecycle writes).
    const write = await app.inject({
      method: 'POST',
      url: '/api/v1/plugins/plugin-1/approve',
      headers: operatorHeaders(),
      payload: { reason: 'D36 audit failure check, no state change.' },
    });
    expect(write.statusCode).toBe(401);
    expect(consoleRows()).toEqual([]);

    const next = await nextTenantWrite();
    expect(next.statusCode).toBe(201);
    expect(next.headers['x-audit-status']).toBeUndefined();
  });

  it('a school-tenant request writes no console row', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/students',
      headers: authHeaders(app, { roles: ['admin'] }),
    });
    expect(response.statusCode).toBe(200);
    expect(consoleRows()).toEqual([]);
  });
});
