/**
 * X3 (D-UFG-06): anonymous POST /api/v1/auth/forgot-password. Always the same 202 answer;
 * Keycloak emails a reset link only for exactly one enabled user with that email bound to the
 * request's tenant; per-IP limit and per tenant+email cooldown; the email is never logged.
 */
import { Writable } from 'node:stream';

import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';

import { MemoryPasswordThrottleState, type PasswordThrottleState } from './password-throttle.js';
import { registerKeycloakAuthRoutes, type KeycloakRouteConfig } from './routes.js';
import {
  FORGOT_PASSWORD_COOLDOWN_MS,
  FORGOT_PASSWORD_DAILY_LIMIT,
  hashedEmailKey,
  KeycloakPasswordReset,
  KeycloakUserActions,
  loadKeycloakUserActionsConfig,
  type KeycloakRealmUser,
  type UserActionsFetch,
} from './user-actions.js';

const ISSUER = 'http://localhost:8180/realms/proctira';
const TENANT = '7a1f2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const OTHER_TENANT = '1b2c3d4e-5f6a-4b7c-8d9e-0f1a2b3c4d5e';
const SLUG = 'sunrise';
const EMAIL = 'parent.one@school.test';
const ADMIN = { baseUrl: 'http://kc:8080', realm: 'proctira', clientId: 'adm', clientSecret: 's' };

/** Stub Keycloak admin API: token, users?email=, execute-actions-email. */
function keycloakStub(users: KeycloakRealmUser[]) {
  const calls: Array<{ method: string; url: string; body?: string }> = [];
  const fetchImpl: UserActionsFetch = async (url, init) => {
    calls.push({ method: init.method, url, body: init.body });
    const json = (value: unknown, status = 200) => ({
      status,
      ok: status >= 200 && status < 300,
      headers: { get: () => null },
      json: async () => value,
    });
    if (url.endsWith('/protocol/openid-connect/token')) return json({ access_token: 'svc' });
    if (init.method === 'GET' && url.includes('/users?')) {
      const email = new URL(url).searchParams.get('email');
      return json(users.filter((u) => u.email === email));
    }
    if (init.method === 'PUT' && url.includes('/execute-actions-email')) return json(null, 204);
    return json({}, 500);
  };
  const emailCalls = () => calls.filter((c) => c.url.includes('/execute-actions-email'));
  return { fetchImpl, calls, emailCalls };
}

const resolveTenant = async (hint: string) =>
  hint === SLUG || hint === TENANT ? TENANT : hint === 'other' ? OTHER_TENANT : null;

function logSink() {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      lines.push(String(chunk));
      cb();
    },
  });
  return { lines, stream };
}

async function buildApp(
  users: KeycloakRealmUser[],
  extra: Partial<KeycloakRouteConfig> = {},
  withPort = true,
) {
  const kc = keycloakStub(users);
  const log = logSink();
  const app = Fastify({ logger: { level: 'trace', stream: log.stream } });
  const reset = new KeycloakPasswordReset({
    actions: new KeycloakUserActions(ADMIN, kc.fetchImpl),
    resolveTenant,
  });
  await registerKeycloakAuthRoutes(app, {
    issuer: ISSUER,
    clientId: 'proctira-gateway',
    realm: 'proctira',
    jwksUri: `${ISSUER}/protocol/openid-connect/certs`,
    redirectUri: 'http://localhost:3200/api/v1/auth/callback',
    ...(withPort ? { passwordReset: reset } : {}),
    ...extra,
  });
  await app.ready();
  return { app, kc, log };
}

async function settle() {
  for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

function forgot(
  app: Awaited<ReturnType<typeof buildApp>>['app'],
  body: Record<string, unknown>,
  ip = '10.0.0.1',
) {
  return app.inject({
    method: 'POST',
    url: '/api/v1/auth/forgot-password',
    payload: body,
    remoteAddress: ip,
  });
}

const member = (overrides: Partial<KeycloakRealmUser> = {}): KeycloakRealmUser => ({
  id: 'kc-user-1',
  email: EMAIL,
  enabled: true,
  attributes: { tenant_id: [TENANT] },
  ...overrides,
});

describe('POST /api/v1/auth/forgot-password (X3, D-UFG-06)', () => {
  it('a known enabled same-tenant user: 202 and one Keycloak execute-actions-email', async () => {
    const { app, kc } = await buildApp([member()]);
    const res = await forgot(app, { email: EMAIL, tenant: SLUG });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ accepted: true });
    await settle();
    const sent = kc.emailCalls();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toContain('/admin/realms/proctira/users/kc-user-1/execute-actions-email');
    expect(sent[0]!.url).toContain('lifespan=1800');
    expect(JSON.parse(sent[0]!.body ?? '[]')).toEqual(['UPDATE_PASSWORD']);
  });

  it.each([
    ['unknown email', [] as KeycloakRealmUser[], SLUG],
    ['other-tenant user', [member({ attributes: { tenant_id: [OTHER_TENANT] } })], SLUG],
    ['disabled user', [member({ enabled: false })], SLUG],
    ['two users with the email', [member(), member({ id: 'kc-user-2' })], SLUG],
    ['platform user', [member({ attributes: { tenant_id: ['platform'] } })], 'platform'],
    ['unknown tenant host', [member()], 'nowhere'],
  ])('%s: identical 202 body and no email', async (_name, users, tenant) => {
    const { app, kc } = await buildApp(users);
    const known = await buildApp([member()]);
    const res = await forgot(app, { email: EMAIL, tenant });
    const reference = await forgot(known.app, { email: EMAIL, tenant: SLUG });
    expect(res.statusCode).toBe(reference.statusCode);
    expect(res.body).toBe(reference.body);
    expect(res.headers['content-type']).toBe(reference.headers['content-type']);
    await settle();
    expect(kc.emailCalls()).toHaveLength(0);
  });

  it('without a configured reset port the answer is the same 202 and nothing is sent', async () => {
    const { app, kc } = await buildApp([member()], {}, false);
    const res = await forgot(app, { email: EMAIL, tenant: SLUG });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ accepted: true });
    await settle();
    expect(kc.calls).toHaveLength(0);
  });

  it('the answer is sent before any Keycloak call is made', async () => {
    const request = vi.fn(async () => 'sent');
    const { app } = await buildApp([], { passwordReset: { request } });
    const res = await forgot(app, { email: EMAIL, tenant: SLUG });
    expect(res.statusCode).toBe(202);
    expect(request).not.toHaveBeenCalled();
    await settle();
    expect(request).toHaveBeenCalledWith(SLUG, EMAIL);
  });

  it.each([
    [{}],
    [{ email: EMAIL }],
    [{ tenant: SLUG }],
    [{ email: 'not-an-email', tenant: SLUG }],
    [{ email: EMAIL, tenant: 'bad tenant!' }],
    [{ email: `${'a'.repeat(310)}@school.test`, tenant: SLUG }],
    [{ email: 42, tenant: SLUG }],
  ])('invalid body %j is 400', async (body) => {
    const { app, kc } = await buildApp([member()]);
    const res = await forgot(app, body);
    expect(res.statusCode).toBe(400);
    await settle();
    expect(kc.emailCalls()).toHaveLength(0);
  });

  it('cooldown: a second request within 60 s sends nothing and still answers 202', async () => {
    const { app, kc } = await buildApp([member()]);
    expect((await forgot(app, { email: EMAIL, tenant: SLUG }, '10.0.0.2')).statusCode).toBe(202);
    await settle();
    const again = await forgot(app, { email: EMAIL.toUpperCase(), tenant: SLUG }, '10.0.0.3');
    expect(again.statusCode).toBe(202);
    expect(again.json()).toEqual({ accepted: true });
    await settle();
    expect(kc.emailCalls()).toHaveLength(1);
  });

  it('per-IP limit: the sixth request from one IP in the window is 429, whatever the account', async () => {
    const { app } = await buildApp([]);
    for (let i = 0; i < 5; i += 1) {
      const res = await forgot(app, { email: `user${i}@school.test`, tenant: SLUG }, '10.0.0.9');
      expect(res.statusCode).toBe(202);
    }
    const blocked = await forgot(app, { email: 'user9@school.test', tenant: SLUG }, '10.0.0.9');
    expect(blocked.statusCode).toBe(429);
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
    // Another IP is unaffected.
    expect((await forgot(app, { email: EMAIL, tenant: SLUG }, '10.0.0.10')).statusCode).toBe(202);
  });

  it('B1: the per-IP bucket counts forgotPasswordClientIp, so two browsers behind one BFF do not share it', async () => {
    const { app } = await buildApp([], {
      forgotPasswordClientIp: (request) => String(request.headers['x-test-client'] ?? request.ip),
    });
    const viaBff = (client: string, i: number) =>
      app.inject({
        method: 'POST',
        url: '/api/v1/auth/forgot-password',
        payload: { email: `u${client}${i}@school.test`, tenant: SLUG },
        remoteAddress: '10.9.9.9', // the BFF's address for every call
        headers: { 'x-test-client': client },
      });
    for (let i = 0; i < 5; i += 1) expect((await viaBff('198.51.100.1', i)).statusCode).toBe(202);
    expect((await viaBff('198.51.100.1', 9)).statusCode).toBe(429);
    // Another browser through the same BFF still has its own budget.
    expect((await viaBff('198.51.100.2', 0)).statusCode).toBe(202);
  });

  it('a throttle store outage fails closed (503) without contacting Keycloak', async () => {
    const broken = {
      lockRemainingMs: async () => Promise.reject(new Error('redis down')),
      recordFailure: async () => undefined,
      clear: async () => undefined,
    };
    const { app, kc } = await buildApp([member()], { forgotPasswordThrottle: broken });
    const res = await forgot(app, { email: EMAIL, tenant: SLUG });
    expect(res.statusCode).toBe(503);
    await settle();
    expect(kc.calls).toHaveLength(0);
  });

  it('no log line contains the email (sent, unknown and Keycloak-error paths)', async () => {
    const failing = keycloakStub([]);
    const failingReset = new KeycloakPasswordReset({
      actions: new KeycloakUserActions(ADMIN, async (url, init) =>
        url.endsWith('/token')
          ? failing.fetchImpl(url, init)
          : { status: 500, ok: false, headers: { get: () => null }, json: async () => ({ EMAIL }) },
      ),
      resolveTenant,
    });
    for (const setup of [
      await buildApp([member()]),
      await buildApp([]),
      await buildApp([], { passwordReset: failingReset }),
    ]) {
      await forgot(setup.app, { email: EMAIL, tenant: SLUG });
      await settle();
      const logged = setup.log.lines.join('\n');
      expect(logged.length).toBeGreaterThan(0);
      expect(logged.toLowerCase()).not.toContain(EMAIL);
      expect(logged).not.toContain('parent.one');
    }
  });
});

describe('KeycloakPasswordReset outcomes', () => {
  it.each([
    ['sent', [member()], SLUG],
    ['no_match', [], SLUG],
    ['ambiguous', [member(), member({ id: 'kc-2' })], SLUG],
    ['other_tenant', [member({ attributes: { tenant_id: [OTHER_TENANT] } })], SLUG],
    ['disabled', [member({ enabled: false })], SLUG],
    ['tenant_unresolved', [member()], 'platform'],
  ])('%s', async (outcome, users, tenant) => {
    const kc = keycloakStub(users);
    const reset = new KeycloakPasswordReset({
      actions: new KeycloakUserActions(ADMIN, kc.fetchImpl),
      resolveTenant,
    });
    await expect(reset.request(tenant, EMAIL)).resolves.toBe(outcome);
    expect(kc.emailCalls()).toHaveLength(outcome === 'sent' ? 1 : 0);
  });
});

describe('KeycloakPasswordReset per-account limits (F4/F5/F6)', () => {
  function reset(users: KeycloakRealmUser[], limits?: PasswordThrottleState) {
    const kc = keycloakStub(users);
    const port = new KeycloakPasswordReset({
      actions: new KeycloakUserActions(ADMIN, kc.fetchImpl),
      resolveTenant,
      ...(limits ? { limits } : {}),
    });
    return { kc, port };
  }

  it('F4: the cooldown is keyed on the resolved tenant id (slug then UUID: one email)', async () => {
    const { kc, port } = reset([member()]);
    await expect(port.request(SLUG, EMAIL)).resolves.toBe('sent');
    await expect(port.request(TENANT, EMAIL)).resolves.toBe('cooldown');
    expect(kc.emailCalls()).toHaveLength(1);
  });

  it('F5: at most FORGOT_PASSWORD_DAILY_LIMIT requests per tenant + email per day, from any IP', async () => {
    let now = 1_800_000_000_000;
    const { kc, port } = reset([member()], new MemoryPasswordThrottleState({ now: () => now }));
    for (let i = 0; i < FORGOT_PASSWORD_DAILY_LIMIT; i += 1) {
      await expect(port.request(SLUG, EMAIL)).resolves.toBe('sent');
      now += FORGOT_PASSWORD_COOLDOWN_MS + 1_000;
    }
    await expect(port.request(SLUG, EMAIL)).resolves.toBe('daily_cap');
    expect(kc.emailCalls()).toHaveLength(FORGOT_PASSWORD_DAILY_LIMIT);
    now += 24 * 60 * 60 * 1000;
    await expect(port.request(SLUG, EMAIL)).resolves.toBe('sent');
  });

  it('unknown addresses are limited the same way and never reach Keycloak while limited', async () => {
    const { kc, port } = reset([]);
    await expect(port.request(SLUG, EMAIL)).resolves.toBe('no_match');
    const lookups = kc.calls.length;
    await expect(port.request(SLUG, EMAIL)).resolves.toBe('cooldown');
    expect(kc.calls).toHaveLength(lookups);
  });

  it('F6: bucket keys carry a hash of the email, never the address', async () => {
    const keys: string[] = [];
    const inner = new MemoryPasswordThrottleState();
    const spy: PasswordThrottleState = {
      lockRemainingMs: (key) => (keys.push(key), inner.lockRemainingMs(key)),
      recordFailure: (key, ...rest) => (keys.push(key), inner.recordFailure(key, ...rest)),
      clear: (key) => inner.clear(key),
    };
    const { port } = reset([member()], spy);
    await port.request(SLUG, EMAIL);
    expect(keys.length).toBeGreaterThan(0);
    for (const key of keys) {
      expect(key.toLowerCase()).not.toContain('parent.one');
      expect(key).toContain(`${TENANT}:${hashedEmailKey(EMAIL)}`);
    }
    expect(hashedEmailKey(EMAIL.toUpperCase())).toBe(hashedEmailKey(EMAIL));
  });

  it('a limits store error sends nothing (fail closed)', async () => {
    const broken: PasswordThrottleState = {
      lockRemainingMs: async () => Promise.reject(new Error('redis down')),
      recordFailure: async () => undefined,
      clear: async () => undefined,
    };
    const { kc, port } = reset([member()], broken);
    await expect(port.request(SLUG, EMAIL)).resolves.toBe('throttle_unavailable');
    expect(kc.emailCalls()).toHaveLength(0);
  });
});

describe('loadKeycloakUserActionsConfig', () => {
  it('needs all three admin names; realm defaults to proctira', () => {
    expect(loadKeycloakUserActionsConfig({})).toBeUndefined();
    expect(
      loadKeycloakUserActionsConfig({
        KEYCLOAK_ADMIN_URL: 'http://kc:8080/',
        KEYCLOAK_ADMIN_CLIENT_ID: 'proctira-admin-api',
      }),
    ).toBeUndefined();
    expect(
      loadKeycloakUserActionsConfig({
        KEYCLOAK_ADMIN_URL: 'http://kc:8080/',
        KEYCLOAK_ADMIN_CLIENT_ID: 'proctira-admin-api',
        KEYCLOAK_ADMIN_CLIENT_SECRET: 'x',
      }),
    ).toEqual({
      baseUrl: 'http://kc:8080',
      realm: 'proctira',
      clientId: 'proctira-admin-api',
      clientSecret: 'x',
    });
  });
});
