/**
 * UATENV-D40 (E3F-N3 / E2E-N1): a post-hoc UPDATE audit row must pass
 * AuditService validation, and a row the audit store refuses as invalid must
 * not trip the process-wide audit gate for unrelated writes. Real audit outages
 * still fail closed (see gw-mix1-audit-precheck.test.ts).
 */
import { ValidationError } from '@proctira/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { authHeaders, createTestConfig, TEST_TENANT_ID } from './__tests__/gateway-test-kit.js';
import { buildApp } from './app.js';
import { AUDIT_REJECTION_THRESHOLD, AuditRejectionBreaker } from './mutation-audit.js';
delete process.env['DATABASE_URL'];
const student = {
  firstName: 'Ada',
  lastName: 'Lovelace',
  dateOfBirth: '2010-01-01',
  gender: 'female',
};
describe('post-hoc UPDATE audit and the audit gate (UATENV-D40)', () => {
  const savedEnv = process.env['NODE_ENV'];
  afterEach(() => {
    process.env['NODE_ENV'] = savedEnv;
    vi.restoreAllMocks();
  });
  it('records the PUT as a valid UPDATE row and a following create still succeeds', async () => {
    const app = await buildApp({ config: createTestConfig() });
    await app.ready();
    try {
      process.env['NODE_ENV'] = 'production';
      const headers = authHeaders(app, { roles: ['admin'] });
      const created = await app.inject({
        method: 'POST',
        url: '/api/v1/students',
        headers,
        payload: student,
      });
      expect(created.statusCode).toBe(201);
      const id = created.json().id as string;
      const updated = await app.inject({
        method: 'PUT',
        url: `/api/v1/students/${id}`,
        headers,
        payload: { lastName: 'Byron' },
      });
      expect(updated.statusCode).toBe(200);
      expect(updated.headers['x-audit-status']).toBeUndefined();
      const rows = await app.auditService.queryAuditLogs({
        tenantId: TEST_TENANT_ID,
        entityId: id,
        operation: 'UPDATE',
      });
      expect(rows.data).toHaveLength(1);
      expect(rows.data[0]!.beforeValues).toMatchObject({
        capture: 'not-captured',
        source: 'gateway-post-hoc',
      });
      expect(rows.data[0]!.afterValues).toMatchObject({ changedFields: ['lastName'] });
      const next = await app.inject({
        method: 'POST',
        url: '/api/v1/students',
        headers,
        payload: student,
      });
      expect(next.statusCode).toBe(201);
    } finally {
      await app.close();
    }
  });
  it('an audit row refused as invalid input does not trip the gate or enter the retry queue', async () => {
    const app = await buildApp({ config: createTestConfig() });
    await app.ready();
    try {
      process.env['NODE_ENV'] = 'production';
      const headers = authHeaders(app, { roles: ['admin'] });
      const real = app.auditService.recordAudit.bind(app.auditService);
      const recordAudit = vi
        .spyOn(app.auditService, 'recordAudit')
        .mockRejectedValueOnce(new ValidationError('Invalid audit input'))
        .mockImplementation(real);
      const first = await app.inject({
        method: 'POST',
        url: '/api/v1/students',
        headers,
        payload: student,
      });
      expect(first.statusCode).toBe(201);
      expect(first.headers['x-audit-status']).toBe('rejected');
      expect(typeof first.headers['x-audit-request-id']).toBe('string');
      const next = await app.inject({
        method: 'POST',
        url: '/api/v1/students',
        headers,
        payload: student,
      });
      expect(next.statusCode).toBe(201);
      // One call per write: the refused row was not queued for retry.
      expect(recordAudit).toHaveBeenCalledTimes(2);
    } finally {
      await app.close();
    }
  });
  it('counts refused rows and fails closed once refusals pass the threshold (SEM-2)', async () => {
    const app = await buildApp({ config: createTestConfig() });
    await app.ready();
    try {
      process.env['NODE_ENV'] = 'production';
      const headers = authHeaders(app, { roles: ['admin'] });
      vi.spyOn(app.auditService, 'recordAudit').mockRejectedValue(
        new ValidationError('Invalid audit input'),
      );
      for (let i = 0; i < AUDIT_REJECTION_THRESHOLD; i++) {
        const res = await app.inject({
          method: 'POST',
          url: '/api/v1/students',
          headers,
          payload: student,
        });
        expect(res.statusCode).toBe(201);
        expect(res.headers['x-audit-status']).toBe('rejected');
      }
      expect(await app.metrics.metrics()).toMatch(
        new RegExp(
          `mutation_audit_rejected_rows_total\\{operation="CREATE",service="api-gateway"\\} ${AUDIT_REJECTION_THRESHOLD}`,
        ),
      );
      // A systematic row-shape regression must not keep losing audit rows behind 2xx.
      const refused = await app.inject({
        method: 'POST',
        url: '/api/v1/students',
        headers,
        payload: student,
      });
      expect(refused.statusCode).toBe(503);
      expect(refused.json()).toMatchObject({ code: 'AUDIT_UNAVAILABLE' });
    } finally {
      await app.close();
    }
  });
});
describe('AuditRejectionBreaker (SEM-2)', () => {
  it('trips at the threshold inside the window and drains after it', () => {
    let t = 0;
    const breaker = new AuditRejectionBreaker(3, 1000, () => t);
    expect(breaker.record()).toBe(false);
    t = 400;
    expect(breaker.record()).toBe(false);
    expect(breaker.tripped()).toBe(false);
    t = 800;
    expect(breaker.record()).toBe(true);
    expect(breaker.tripped()).toBe(true);
    // The first refusal leaves the window; two remain, below the threshold.
    t = 1001;
    expect(breaker.tripped()).toBe(false);
    t = 2000;
    expect(breaker.tripped()).toBe(false);
  });
  it('sparse refusals spread beyond the window never trip it', () => {
    let t = 0;
    const breaker = new AuditRejectionBreaker(2, 1000, () => t);
    for (let i = 0; i < 10; i++) {
      t = i * 1500;
      expect(breaker.record()).toBe(false);
    }
  });
});
