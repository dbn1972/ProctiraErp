/**
 * PRT-T02-3: Prometheus scrapes the gateway's /metrics with the W1-SEC-07
 * metrics bearer (METRICS_BEARER_TOKEN), which is not a JWT. The global auth
 * hook must leave /metrics and /slo to their own fail-closed guard
 * (authorizeMetricsAccess); before the fix every scrape got 500 because the
 * hook's 401 body did not match the /metrics 401 response schema.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import type { GatewayConfig } from './config.js';

delete process.env['DATABASE_URL'];

const METRICS_TOKEN = 'prt-t02-3-metrics-bearer-token-for-tests';

function config(): GatewayConfig {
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

describe('PRT-T02-3: gateway /metrics and /slo with the metrics bearer', () => {
  let app: FastifyInstance;
  const previousToken = process.env['METRICS_BEARER_TOKEN'];

  beforeAll(async () => {
    process.env['METRICS_BEARER_TOKEN'] = METRICS_TOKEN;
    app = await buildApp({ config: config() });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    if (previousToken === undefined) delete process.env['METRICS_BEARER_TOKEN'];
    else process.env['METRICS_BEARER_TOKEN'] = previousToken;
  });

  it('serves Prometheus text to a scrape with the correct bearer', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/metrics',
      headers: { authorization: `Bearer ${METRICS_TOKEN}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/plain/);
    expect(res.body).toContain('# HELP');
  });

  it('answers 401 (not 500) to a wrong bearer and to no bearer', async () => {
    for (const headers of [{ authorization: 'Bearer not-the-metrics-token' }, {}]) {
      const res = await app.inject({ method: 'GET', url: '/metrics', headers });
      expect(res.statusCode).toBe(401);
      expect(res.json()).toMatchObject({ error: 'Unauthorized' });
      expect(res.headers['www-authenticate']).toBe('Bearer realm="metrics"');
    }
  });

  it('does not let a platform JWT stand in for the metrics bearer', async () => {
    const jwt = app.jwt.sign({ sub: 'u-1', tenantId: '550e8400-e29b-41d4-a716-446655440000' });
    const res = await app.inject({
      method: 'GET',
      url: '/metrics',
      headers: { authorization: `Bearer ${jwt}` },
    });
    expect(res.statusCode).toBe(401);
  });

  it('applies the same guard to /slo', async () => {
    const ok = await app.inject({
      method: 'GET',
      url: '/slo',
      headers: { authorization: `Bearer ${METRICS_TOKEN}` },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ service: 'api-gateway' });

    const denied = await app.inject({
      method: 'GET',
      url: '/slo',
      headers: { authorization: 'Bearer not-the-metrics-token' },
    });
    expect(denied.statusCode).toBe(401);
    expect(denied.json()).toMatchObject({ error: 'Unauthorized' });
  });
});
