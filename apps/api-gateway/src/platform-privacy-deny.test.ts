/**
 * AIT-T01-001 remainder, owner decision "Deny" (2026-11-30): platform operators
 * get no personal-data or DSAR content. Every /api/v1/privacy route answers a
 * platform principal with 403 PLATFORM_PRIVACY_DENIED (before: 401 "tenant
 * required" from tenant resolution, which read as a missing tenant rather than
 * a refusal). School-tenant privacy access is unchanged.
 */
import { PLATFORM_AUDIT_TENANT_ID } from '@proctira/common';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { authHeaders, createTestConfig } from './__tests__/gateway-test-kit.js';
import { buildApp } from './app.js';

delete process.env['DATABASE_URL'];

const ID = '0f8fad5b-d9cb-469f-a165-70867728950e';

/** The 17 t01 `api:uat-platform-operator:* /api/v1/privacy/*` cases. */
const PRIVACY_ROUTES = [
  ['GET', '/api/v1/privacy/capabilities'],
  ['GET', '/api/v1/privacy/correction-requests'],
  ['GET', `/api/v1/privacy/correction-requests/${ID}`],
  ['GET', '/api/v1/privacy/erasure-requests'],
  ['GET', `/api/v1/privacy/erasure-requests/${ID}`],
  ['GET', '/api/v1/privacy/legal-holds'],
  ['GET', '/api/v1/privacy/tenant-offboard'],
  ['GET', `/api/v1/privacy/tenant-offboard/${ID}`],
  ['POST', '/api/v1/privacy/correction-requests'],
  ['POST', `/api/v1/privacy/correction-requests/${ID}/apply`],
  ['POST', `/api/v1/privacy/correction-requests/${ID}/transition`],
  ['POST', '/api/v1/privacy/erasure-requests'],
  ['POST', `/api/v1/privacy/erasure-requests/${ID}/execute`],
  ['POST', `/api/v1/privacy/erasure-requests/${ID}/transition`],
  ['POST', '/api/v1/privacy/legal-holds'],
  ['POST', `/api/v1/privacy/legal-holds/${ID}/release`],
  ['POST', '/api/v1/privacy/tenant-offboard'],
] as const;

describe('AIT-T01-001 Deny: platform operators get no privacy/DSAR content', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = await buildApp({ config: createTestConfig() });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });

  const platformHeaders = (tenantId: string) => ({
    authorization: `Bearer ${app.jwt.sign({
      sub: 'uat-platform-operator',
      tenantId,
      email: 'operator@example.test',
      displayName: 'Platform Operator',
      roles: [{ roleId: 'platform_admin', roleName: 'platform_admin', areaId: null }],
      areas: [],
      institutions: [],
      jti: 'privacy-deny-jti',
      sessionId: 'privacy-deny-session',
    })}`,
    'x-tenant-id': tenantId,
    'x-platform-admin': 'true',
    'content-type': 'application/json',
  });

  const payload = { reason: 'Platform privacy deny probe.', subjectType: 'student', subjectId: ID };

  it.each(PRIVACY_ROUTES)(
    'platform token: %s %s → 403 PLATFORM_PRIVACY_DENIED',
    async (method, url) => {
      const response = await app.inject({
        method,
        url,
        headers: platformHeaders('platform'),
        ...(method === 'POST' ? { payload } : {}),
      });
      expect(response.statusCode).toBe(403);
      const body = response.json();
      expect(body.code).toBe('PLATFORM_PRIVACY_DENIED');
      expect(body).not.toHaveProperty('data');
      expect(body).not.toHaveProperty('items');
    },
  );

  it.each(PRIVACY_ROUTES)('reserved-tenant token: %s %s → 403', async (method, url) => {
    const response = await app.inject({
      method,
      url,
      headers: platformHeaders(PLATFORM_AUDIT_TENANT_ID),
      ...(method === 'POST' ? { payload } : {}),
    });
    expect(response.statusCode).toBe(403);
    expect(response.json().code).toBe('PLATFORM_PRIVACY_DENIED');
  });

  it('platform DSAR export stays refused at tenant resolution with no export body', async () => {
    const response = await app.inject({
      method: 'POST',
      url: `/api/v1/audit-logs/dsar/${ID}/export`,
      headers: platformHeaders('platform'),
      payload: {},
    });
    expect(response.statusCode).toBe(401);
    const body = response.json();
    expect(body.code).toBe('TENANT_RESOLUTION_FAILED');
    expect(body).not.toHaveProperty('data');
    expect(body).not.toHaveProperty('entries');
  });

  it('a school-tenant privacy role still reads legal holds (no regression)', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/privacy/legal-holds',
      headers: authHeaders(app, { roles: ['super-admin'] }),
    });
    expect(response.statusCode).toBe(200);
  });
});
