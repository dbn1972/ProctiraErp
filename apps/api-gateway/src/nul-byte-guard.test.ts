/**
 * AIT-T09-005 — a NUL (U+0000) character in a query parameter or JSON string
 * field is refused with 400 VALIDATION_ERROR before it reaches a route or
 * Postgres (where it used to fail the statement and surface as 500).
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import type { GatewayConfig } from './config.js';

delete process.env['DATABASE_URL'];

const TENANT_ID = '550e8400-e29b-41d4-a716-446655440000';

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

describe('NUL byte guard (AIT-T09-005)', () => {
  let app: FastifyInstance;
  let auth: Record<string, string>;

  beforeAll(async () => {
    app = await buildApp({ config: createTestConfig() });
    await app.ready();
    const token = app.jwt.sign({
      sub: 'admin-user',
      tenantId: TENANT_ID,
      email: 'admin@test.com',
      displayName: 'admin',
      roles: [{ roleId: 'admin', roleName: 'admin', areaId: 'root' }],
      areas: [],
      institutions: [],
      jti: 'jti-admin',
      sessionId: 'sess-admin',
    });
    auth = { authorization: `Bearer ${token}` };
  }, 30_000);

  afterAll(async () => {
    await app?.close();
  });

  it.each([
    ['/api/v1/examinations?search=a%00b', 'query.search'],
    ['/api/v1/grading-schemes?name=%00', 'query.name'],
  ])('GET %s → 400 naming %s', async (url, field) => {
    const res = await app.inject({ method: 'GET', url, headers: auth });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({
      code: 'VALIDATION_ERROR',
      statusCode: 400,
      errors: [{ field, rule: 'no_nul' }],
    });
  });

  it.each([
    ['/api/v1/areas', { name: 'North\u0000', level: 1 }, 'body.name'],
    [
      '/api/v1/communication/campaigns',
      { title: 'Notice', channels: ['email'], meta: { tags: ['ok', 'x\u0000'] } },
      'body.meta.tags.1',
    ],
  ])('POST %s with a NUL in a JSON string → 400', async (url, payload, field) => {
    const res = await app.inject({ method: 'POST', url, headers: auth, payload });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({
      code: 'VALIDATION_ERROR',
      errors: [{ field, rule: 'no_nul' }],
    });
  });

  it('leaves requests without a NUL alone', async () => {
    const res = await app.inject({ method: 'GET', url: '/health/live' });
    expect(res.statusCode).toBe(200);
    const list = await app.inject({
      method: 'GET',
      url: '/api/v1/examinations?search=ab',
      headers: auth,
    });
    expect(list.statusCode).not.toBe(400);
  });
});
