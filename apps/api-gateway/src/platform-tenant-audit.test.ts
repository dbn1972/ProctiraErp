/**
 * AIT-T01-001 (lane-1 security review B1): a platform-tenant operator write must not
 * commit without an audit row.
 *
 * The Postgres audit store binds the audit tenant as a uuid (`audit_chain_lock_head`,
 * db/sql/292; uuid `tenant_id` columns with a tenants FK, db/sql/100), so an audit row
 * for the tenant claim `platform` can never land. In production a committed write whose
 * audit fails trips the audit gate, and every tenant's next security-sensitive write is
 * refused with 503 AUDIT_UNAVAILABLE (PRC-M014). Until the audit path has a platform
 * scope, platform-tenant writes keep tenant resolution (401) and commit nothing.
 */
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { authHeaders, createTestConfig, OTHER_TENANT_ID } from './__tests__/gateway-test-kit.js';
import { buildApp } from './app.js';

delete process.env['DATABASE_URL'];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const JUSTIFICATION = 'AIT-T01-001 B1: investigating a reported data issue for the tenant';
const operator = { sub: 'platform-operator', tenantId: 'platform', roles: ['platform_admin'] };

describe('AIT-T01-001: platform-tenant operator writes and the mutation audit', () => {
  let app: FastifyInstance;
  const savedEnv = process.env['NODE_ENV'];
  let recordAudit: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    // Own app instance per test so a tripped audit gate cannot leak between tests.
    app = await buildApp({ config: createTestConfig() });
    await app.ready();
    // Mirror the Postgres audit store: a non-uuid audit tenant fails the uuid cast.
    const original = app.auditService.recordAudit.bind(app.auditService);
    recordAudit = vi
      .spyOn(app.auditService, 'recordAudit')
      .mockImplementation(async (input: Parameters<typeof original>[0]) => {
        if (!UUID_RE.test(String(input.tenantId))) {
          throw new Error('invalid input syntax for type uuid');
        }
        return original(input);
      });
    process.env['NODE_ENV'] = 'production';
  });

  afterEach(async () => {
    process.env['NODE_ENV'] = savedEnv;
    vi.restoreAllMocks();
    await app.close();
  });

  it('POST /api/v1/break-glass is refused before the handler, so nothing commits unaudited', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/break-glass',
      headers: { ...authHeaders(app, operator), 'content-type': 'application/json' },
      payload: {
        targetTenantId: OTHER_TENANT_ID,
        justification: JUSTIFICATION,
        scope: 'read',
        durationMinutes: 30,
      },
    });
    expect(response.statusCode).toBe(401);
    expect(response.json().code).toBe('TENANT_RESOLUTION_FAILED');
    expect(response.headers['x-audit-status']).toBeUndefined();
    // Every audit row the gateway attempted carries a uuid tenant.
    for (const [input] of recordAudit.mock.calls) {
      expect(String((input as { tenantId: unknown }).tenantId)).toMatch(UUID_RE);
    }
    // No break-glass request was committed (the operator can still read the list).
    const list = await app.inject({
      method: 'GET',
      url: '/api/v1/break-glass',
      headers: authHeaders(app, operator),
    });
    expect(list.statusCode).toBe(200);
    const items = (list.json() as { items: Array<{ justification?: string }> }).items;
    expect(items.some((row) => row.justification === JUSTIFICATION)).toBe(false);
  });

  it("does not trip the audit gate for another tenant's next sensitive write", async () => {
    await app.inject({
      method: 'POST',
      url: '/api/v1/break-glass',
      headers: { ...authHeaders(app, operator), 'content-type': 'application/json' },
      payload: {
        targetTenantId: OTHER_TENANT_ID,
        justification: JUSTIFICATION,
        scope: 'read',
        durationMinutes: 30,
      },
    });
    const next = await app.inject({
      method: 'POST',
      url: '/api/v1/students',
      headers: authHeaders(app, { roles: ['admin'] }),
      payload: {
        firstName: 'Ada',
        lastName: 'Lovelace',
        dateOfBirth: '2010-01-01',
        gender: 'female',
      },
    });
    expect(next.statusCode).toBe(201);
    expect(next.headers['x-audit-status']).toBeUndefined();
  });
});
