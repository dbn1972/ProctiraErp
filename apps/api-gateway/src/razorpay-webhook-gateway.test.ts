/**
 * PR A T1.7 — the gateway mounts the signed Razorpay webhook only when fees run live
 * with the full Razorpay config, lets it through the JWT/tenant/RBAC hooks (the HMAC
 * signature is its credential), and keeps every other fees route authenticated.
 */
import { createHmac } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { buildApp } from './app.js';
import type { GatewayConfig } from './config.js';
import { findUninventoriedMutatingRoutes } from './mutating-route-authz.js';

delete process.env['DATABASE_URL'];

const WEBHOOK = '/api/v1/fees/webhooks/razorpay';
const WEBHOOK_SECRET = 'gateway-test-webhook-secret';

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
      institutions: {
        prefix: '/institutions',
        target: 'http://localhost:3002',
        healthCheck: '/health',
      },
      students: { prefix: '/students', target: 'http://localhost:3003', healthCheck: '/health' },
    },
  };
}

function sign(raw: string): string {
  return createHmac('sha256', WEBHOOK_SECRET).update(raw).digest('hex');
}

describe('PR A T1.7 Razorpay webhook through the gateway (fees live + Razorpay config)', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    vi.stubEnv('PROVIDER_MODE_FEES', 'live');
    vi.stubEnv('RAZORPAY_KEY_ID', 'rzp_test_gateway');
    vi.stubEnv('RAZORPAY_KEY_SECRET', 'gateway-test-key-secret');
    vi.stubEnv('RAZORPAY_WEBHOOK_SECRET', WEBHOOK_SECRET);
    app = await buildApp({ config: createTestConfig() });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    vi.unstubAllEnvs();
  });

  it('an unsigned POST reaches the handler and is refused 401 INVALID_SIGNATURE', async () => {
    const res = await app.inject({
      method: 'POST',
      url: WEBHOOK,
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ event: 'payment.captured', payload: {} }),
    });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ code: 'INVALID_SIGNATURE' });
  });

  it('a signed payment.failed is acknowledged 200 without settling', async () => {
    const raw = JSON.stringify({ entity: 'event', event: 'payment.failed', payload: {} });
    const res = await app.inject({
      method: 'POST',
      url: WEBHOOK,
      headers: { 'content-type': 'application/json', 'x-razorpay-signature': sign(raw) },
      payload: raw,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ received: true, settled: false, idempotent: false });
  });

  it('other fees mutations still require a JWT', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/fees/invoices',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ title: 'x' }),
    });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('the mounted webhook and the parent online-payment route are inventory-covered', () => {
    const registered = app.mutatingRouteAuthzRegistry?.getRegistered() ?? [];
    const paths = registered.map((r) => `${r.method} ${r.path}`);
    expect(paths).toContain(`POST ${WEBHOOK}`);
    expect(paths.some((p) => p.endsWith('/fees/invoices/:id/online-payment'))).toBe(true);
    expect(findUninventoriedMutatingRoutes(registered)).toEqual([]);
  });
});

describe('PR A T1.7 Razorpay webhook absent by default', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    vi.stubEnv('PROVIDER_MODE_FEES', '');
    vi.stubEnv('RAZORPAY_WEBHOOK_SECRET', '');
    app = await buildApp({ config: createTestConfig() });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    vi.unstubAllEnvs();
  });

  it('is 404 without fees live + Razorpay config', async () => {
    const raw = JSON.stringify({ entity: 'event', event: 'payment.failed', payload: {} });
    const res = await app.inject({
      method: 'POST',
      url: WEBHOOK,
      headers: { 'content-type': 'application/json', 'x-razorpay-signature': sign(raw) },
      payload: raw,
    });
    expect(res.statusCode).toBe(404);
  });
});
