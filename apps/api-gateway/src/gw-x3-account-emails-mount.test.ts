/**
 * X3 (D-UFG-06/07) through the composed gateway (Keycloak mode, stubbed JWKS and Keycloak admin
 * API): POST /api/v1/auth/forgot-password is anonymous and always 202, with per-browser IP
 * buckets behind the web BFF (B1); tenant invites are emailed through Keycloak after the answer,
 * and an address bound to another tenant gets the identical answer but no user and no email
 * (B2).
 */
import { generateKeyPairSync, sign } from 'node:crypto';
import { signedClientIpHeaders } from '@proctira/common/client-ip-forwarding';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestConfig } from './__tests__/gateway-test-kit.js';
import { buildApp } from './app.js';
delete process.env['DATABASE_URL'];
vi.mock('@proctira/backend-auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@proctira/backend-auth')>();
  return {
    ...actual,
    createKeycloakIdentityStore: () => {
      const store = new actual.InMemoryKeycloakIdentityStore();
      store.seedTenant({ id: '770e8400-e29b-41d4-a716-446655440078', slug: 'x3' });
      return store;
    },
  };
});
const ISSUER = 'https://keycloak.test/realms/proctira';
const KC_ADMIN = 'http://keycloak-admin.test';
const TENANT = '770e8400-e29b-41d4-a716-446655440078';
const OTHER_TENANT = '880e8400-e29b-41d4-a716-446655440088';
const BFF_KEY = 'b'.repeat(64);
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'x3', kty: 'RSA' };
function token(sub: string, roles: string[]): string {
  const now = Math.floor(Date.now() / 1000);
  const enc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
  const signed = `${enc({ alg: 'RS256', typ: 'JWT', kid: 'x3' })}.${enc({
    sub,
    iss: ISSUER,
    azp: 'proctira-gateway',
    exp: now + 600,
    iat: now,
    email: `${sub}@school.test`,
    email_verified: true,
    tenant_id: TENANT,
    realm_access: { roles },
    jti: `jti-${sub}`,
    sid: `sid-${sub}`,
  })}`;
  return `${signed}.${sign('RSA-SHA256', Buffer.from(signed), privateKey).toString('base64url')}`;
}
type RealmUser = {
  id: string;
  email: string;
  enabled: boolean;
  attributes: Record<string, string[]>;
};
const realmUsers: RealmUser[] = [];
const adminCalls: Array<{ method: string; url: string }> = [];
describe('X3 account emails through the gateway', () => {
  let app: FastifyInstance;
  const saved = { ...process.env };
  beforeAll(async () => {
    process.env['KEYCLOAK_ISSUER'] = ISSUER;
    process.env['KEYCLOAK_CLIENT_ID'] = 'proctira-gateway';
    process.env['KEYCLOAK_CLIENT_SECRET'] = 'test-secret';
    process.env['KEYCLOAK_ADMIN_URL'] = KC_ADMIN;
    process.env['KEYCLOAK_ADMIN_CLIENT_ID'] = 'proctira-admin-api';
    process.env['KEYCLOAK_ADMIN_CLIENT_SECRET'] = 'admin-secret';
    process.env['BFF_CLIENT_IP_HMAC_KEY'] = BFF_KEY;
    const realFetch = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/protocol/openid-connect/certs')) {
        return new Response(JSON.stringify({ keys: [jwk] }));
      }
      if (url.startsWith(KC_ADMIN)) {
        const method = init?.method ?? 'GET';
        adminCalls.push({ method, url });
        if (url.endsWith('/protocol/openid-connect/token')) {
          return new Response(JSON.stringify({ access_token: 'svc' }));
        }
        if (method === 'GET' && url.includes('/users?')) {
          const email = new URL(url).searchParams.get('email');
          return new Response(JSON.stringify(realmUsers.filter((u) => u.email === email)));
        }
        if (method === 'POST' && url.endsWith('/users')) {
          return new Response(null, {
            status: 201,
            headers: { location: `${KC_ADMIN}/admin/realms/proctira/users/kc-new` },
          });
        }
        if (method === 'PUT' && url.includes('/execute-actions-email')) {
          return new Response(null, { status: 204 });
        }
        return new Response('{}', { status: 500 });
      }
      return realFetch(input as never, init as never);
    });
    app = await buildApp({ config: createTestConfig() });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
    vi.unstubAllGlobals();
    process.env = saved;
  });
  beforeEach(() => {
    adminCalls.length = 0;
    realmUsers.length = 0;
  });
  const headers = () => ({
    authorization: `Bearer ${token('admin-1', ['admin'])}`,
    'content-type': 'application/json',
  });
  const emails = () => adminCalls.filter((c) => c.url.includes('/execute-actions-email'));
  async function settle() {
    for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
  }

  it('forgot-password is anonymous and answers 202 { accepted: true } (unknown tenant: no email)', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/forgot-password',
      payload: { email: 'someone@school.test', tenant: 'no-such-school' },
    });
    expect(res.statusCode, res.body).toBe(202);
    expect(res.json()).toEqual({ accepted: true });
    await settle();
    expect(emails()).toHaveLength(0);
  });

  it('forgot-password with an invalid body is 400, not 401', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/forgot-password',
      payload: { email: 'nope' },
    });
    expect(res.statusCode).toBe(400);
  });

  it('B1: browser IPs signed by the web BFF get separate per-IP buckets; unsigned or forged ones count as the BFF', async () => {
    const BFF = '10.77.0.5';
    const post = (email: string, extra: Record<string, string>) =>
      app.inject({
        method: 'POST',
        url: '/api/v1/auth/forgot-password',
        payload: { email, tenant: 'no-such-school' },
        remoteAddress: BFF,
        headers: extra,
      });
    const browserA = () => signedClientIpHeaders(BFF_KEY, '198.51.100.21');
    for (let i = 0; i < 5; i += 1) {
      expect((await post(`a${i}@school.test`, browserA())).statusCode).toBe(202);
    }
    expect((await post('a9@school.test', browserA())).statusCode).toBe(429);
    // A second browser through the same BFF is not affected by the first one's limit.
    expect(
      (await post('b0@school.test', signedClientIpHeaders(BFF_KEY, '198.51.100.22'))).statusCode,
    ).toBe(202);
    // A forged signature (other key) cannot choose a bucket: it counts against the BFF address.
    const forged = signedClientIpHeaders('f'.repeat(64), '198.51.100.23');
    for (let i = 0; i < 5; i += 1) {
      expect((await post(`f${i}@school.test`, forged)).statusCode).toBe(202);
    }
    expect((await post('f9@school.test', {})).statusCode).toBe(429);
  });

  it('invite of a new address: 201, emailSent true, Keycloak user created for the tenant and emailed after the answer', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/tenant/users/invite',
      headers: headers(),
      payload: { email: 'x3.new.teacher@school.test', displayName: 'X3 Teacher' },
    });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json()).toMatchObject({ emailSent: true });
    await settle();
    expect(adminCalls.some((c) => c.method === 'POST' && c.url.endsWith('/users'))).toBe(true);
    expect(emails()).toHaveLength(1);
  });

  it('B2: an address bound to another tenant gets the same invite answer as a new address, and no user or email', async () => {
    const invite = (email: string) =>
      app.inject({
        method: 'POST',
        url: '/api/v1/tenant/users/invite',
        headers: headers(),
        payload: { email, displayName: 'Same Name' },
      });
    const fresh = await invite('x3.fresh@school.test');
    await settle();
    adminCalls.length = 0;
    realmUsers.push({
      id: 'kc-other',
      email: 'x3.taken@school.test',
      enabled: true,
      attributes: { tenant_id: [OTHER_TENANT] },
    });
    const taken = await invite('x3.taken@school.test');
    expect(adminCalls).toHaveLength(0); // the answer did not wait for Keycloak
    expect(taken.statusCode).toBe(fresh.statusCode);
    const comparable = (body: Record<string, unknown>) => {
      const { id: _i, email: _e, inviteUrl: _u, expiresAt: _x, createdAt: _c, ...rest } = body;
      return rest;
    };
    expect(Object.keys(taken.json()).sort()).toEqual(Object.keys(fresh.json()).sort());
    expect(comparable(taken.json())).toEqual(comparable(fresh.json()));
    expect(taken.json()).toMatchObject({ emailSent: true });
    await settle();
    expect(emails()).toHaveLength(0);
    expect(adminCalls.some((c) => c.method === 'POST' && c.url.endsWith('/users'))).toBe(false);
  });
});
