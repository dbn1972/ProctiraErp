/**
 * D36: the reserved platform audit tenant is never a request tenant. A token
 * whose tenant claim is the reserved id must not open school routes, even with
 * a school role; school tokens are unaffected.
 */
import { PLATFORM_AUDIT_TENANT_ID } from '@proctira/common';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { authHeaders, createTestConfig, TEST_TENANT_ID } from './__tests__/gateway-test-kit.js';
import { buildApp } from './app.js';

delete process.env['DATABASE_URL'];

describe('D36: reserved platform audit tenant refused as a request tenant', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = await buildApp({ config: createTestConfig() });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });

  it.each([PLATFORM_AUDIT_TENANT_ID, PLATFORM_AUDIT_TENANT_ID.toUpperCase()])(
    'a token with tenant claim %s and role admin gets 401 on GET /api/v1/students',
    async (tenantId) => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/students',
        headers: authHeaders(app, { tenantId, roles: ['admin'] }),
      });
      expect(response.statusCode).toBe(401);
      expect(response.json().code).toBe('TENANT_RESOLUTION_FAILED');
    },
  );

  it('an x-tenant-id header naming the reserved tenant does not rebind a school token', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/students',
      headers: {
        ...authHeaders(app, { roles: ['admin'] }),
        'x-tenant-id': PLATFORM_AUDIT_TENANT_ID,
      },
    });
    expect(response.statusCode).toBe(200);
  });

  it('a school token keeps working', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/students',
      headers: authHeaders(app, { tenantId: TEST_TENANT_ID, roles: ['admin'] }),
    });
    expect(response.statusCode).toBe(200);
  });
});
