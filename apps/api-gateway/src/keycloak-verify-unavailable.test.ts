/**
 * AIT-T08-003 — in Keycloak mode, a dependency outage during token
 * verification (identity store / identity cache / revocation store down) is
 * answered 503 IDENTITY_UNAVAILABLE, not 401. Fail-closed either way: no
 * request is served. Invalid tokens stay 401.
 */
import { generateKeyPairSync, sign } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  InMemoryKeycloakIdentityStore,
  type AccessTokenRevocationStore,
} from '@proctira/backend-auth';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from './app.js';
import type { GatewayConfig } from './config.js';

vi.setConfig({ testTimeout: 30_000 });
delete process.env['DATABASE_URL'];

const ISSUER = 'https://keycloak.test/realms/proctira';
const KEYCLOAK_ENV = {
  KEYCLOAK_ISSUER: ISSUER,
  KEYCLOAK_CLIENT_ID: 'proctira-gateway',
  KEYCLOAK_CLIENT_SECRET: 'test-secret',
} as const;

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
  } as unknown as GatewayConfig;
}

function signed(payload: Record<string, unknown>, pem: string): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'k1' })).toString(
    'base64url',
  );
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = sign('RSA-SHA256', Buffer.from(`${header}.${body}`), pem).toString('base64url');
  return `${header}.${body}.${sig}`;
}

const saved: Record<string, string | undefined> = {};
let app: FastifyInstance | undefined;

afterEach(async () => {
  if (app) {
    await app.close();
    app = undefined;
  }
  vi.restoreAllMocks();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

async function keycloakGateway(revocationStore?: AccessTokenRevocationStore) {
  for (const [key, value] of Object.entries(KEYCLOAK_ENV)) {
    saved[key] = process.env[key];
    process.env[key] = value;
  }
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = publicKey.export({ format: 'jwk' });
  vi.spyOn(globalThis, 'fetch').mockImplementation(
    async () =>
      new Response(JSON.stringify({ keys: [{ ...jwk, kid: 'k1', kty: 'RSA' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  );
  app = await buildApp({
    config: config(),
    ...(revocationStore ? { accessTokenRevocationStore: revocationStore } : {}),
  });
  await app.ready();
  const pem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
  const now = Math.floor(Date.now() / 1000);
  const token = signed(
    {
      sub: 'kc-1',
      iss: ISSUER,
      azp: 'proctira-gateway',
      exp: now + 600,
      email: 'teacher@school.test',
      email_verified: true,
      jti: 'j1',
      sid: 's1',
    },
    pem,
  );
  return { app, token };
}

describe('Keycloak-mode token verification during a dependency outage (AIT-T08-003)', () => {
  it('identity store down → 503 IDENTITY_UNAVAILABLE, not 401', async () => {
    vi.spyOn(InMemoryKeycloakIdentityStore.prototype, 'findIdentity').mockRejectedValue(
      new Error('ECONNREFUSED'),
    );
    const { app: gw, token } = await keycloakGateway();
    const res = await gw.inject({
      method: 'GET',
      url: '/api/v1/services',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ code: 'IDENTITY_UNAVAILABLE', statusCode: 503 });
  });

  it('revocation store down → 503 IDENTITY_UNAVAILABLE, not 401', async () => {
    const down: AccessTokenRevocationStore = {
      revoke: vi.fn().mockRejectedValue(new Error('Stream is not writeable')),
      isRevoked: vi.fn().mockRejectedValue(new Error('Stream is not writeable')),
    } as unknown as AccessTokenRevocationStore;
    vi.spyOn(InMemoryKeycloakIdentityStore.prototype, 'findIdentity').mockResolvedValue({
      userId: 'u-1',
      tenantId: '550e8400-e29b-41d4-a716-446655440000',
      email: 'teacher@school.test',
      displayName: 'Teacher',
    } as never);
    const { app: gw, token } = await keycloakGateway(down);
    const res = await gw.inject({
      method: 'GET',
      url: '/api/v1/services',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ code: 'IDENTITY_UNAVAILABLE', statusCode: 503 });
  });

  it('an invalid token is still 401', async () => {
    const { app: gw } = await keycloakGateway();
    const res = await gw.inject({
      method: 'GET',
      url: '/api/v1/services',
      headers: { authorization: 'Bearer not-a-token' },
    });
    expect(res.statusCode).toBe(401);
  });
});
