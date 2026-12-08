/**
 * AI test program t14 (mutation testing): kills surviving mutants in the shell
 * JWKS verifier and the RBAC evaluator. Each case pins one access decision the
 * existing tests left unchecked: audience forms without azp, JWKS key filters
 * (use / alg / kid), crit and kid headers, exp and nbf boundaries, config
 * loading, and RBAC institution scope / empty-role handling.
 */
import { generateKeyPairSync, sign as nodeSign, type KeyObject } from 'node:crypto';

import { describe, expect, it, vi } from 'vitest';

import {
  createJwksVerifier,
  JwksTokenError,
  loadJwksVerifierConfig,
  verifyShellAccessToken,
} from './jwks-verifier.js';
import {
  evaluatePermission,
  hasPermission,
  InMemoryAreaHierarchyResolver,
  RbacPermissionRegistry,
} from './rbac.js';
import type { AuthUser } from './types.js';

const ISSUER = 'https://idp.test/realms/proctira';
const CLIENT_ID = 'proctira-gateway';
const NOW = 1_700_000_000;
const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');

function jwk(publicKey: KeyObject, extra: Record<string, unknown>): Record<string, unknown> {
  return { ...publicKey.export({ format: 'jwk' }), ...extra };
}

function signed(payload: Record<string, unknown>, header: Record<string, unknown> = {}): string {
  const input = `${b64({ alg: 'RS256', typ: 'JWT', kid: 'rsa-1', ...header })}.${b64(payload)}`;
  return `${input}.${nodeSign('sha256', Buffer.from(input), rsa.privateKey).toString('base64url')}`;
}

const claims = (extra: Record<string, unknown> = {}) => ({
  iss: ISSUER,
  sub: 'user-1',
  exp: NOW + 300,
  ...extra,
});

function verifier(keys: unknown[] = [jwk(rsa.publicKey, { kid: 'rsa-1', use: 'sig' })]) {
  const fetcher = vi.fn(async () => new Response(JSON.stringify({ keys }), { status: 200 }));
  return createJwksVerifier({
    issuer: ISSUER,
    jwksUri: `${ISSUER}/certs`,
    clientId: CLIENT_ID,
    fetcher: fetcher as unknown as typeof fetch,
  });
}

async function outcome(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'accepted';
  } catch (e) {
    if (e instanceof JwksTokenError) return e.code;
    throw e;
  }
}

const at = { nowSeconds: NOW };

describe('t14 JWKS verifier: audience without azp', () => {
  it('accepts a string aud equal to the client id', async () => {
    expect(await outcome(verifier().verify(signed(claims({ aud: CLIENT_ID })), at))).toBe(
      'accepted',
    );
  });

  it('refuses an aud array that does not name the client and no azp', async () => {
    expect(await outcome(verifier().verify(signed(claims({ aud: ['account'] })), at))).toBe(
      'audience_mismatch',
    );
    expect(
      await outcome(verifier().verify(signed(claims({ aud: ['account', CLIENT_ID] })), at)),
    ).toBe('accepted');
  });
});

describe('t14 JWKS verifier: key set filters and headers', () => {
  it('ignores an encryption key, a key with a mismatched alg and a key without kid', async () => {
    for (const key of [
      jwk(rsa.publicKey, { kid: 'rsa-1', use: 'enc' }),
      jwk(rsa.publicKey, { kid: 'rsa-1', alg: 'ES256' }),
      jwk(rsa.publicKey, {}),
    ]) {
      expect(await outcome(verifier([key]).verify(signed(claims({ azp: CLIENT_ID })), at))).toBe(
        'unknown_key',
      );
    }
    // Positive control: a key without `use` and with the matching alg is accepted.
    expect(
      await outcome(
        verifier([jwk(rsa.publicKey, { kid: 'rsa-1', alg: 'RS256' })]).verify(
          signed(claims({ azp: CLIENT_ID })),
          at,
        ),
      ),
    ).toBe('accepted');
  });

  it('refuses a crit header and a missing or empty kid', async () => {
    const v = verifier();
    expect(await outcome(v.verify(signed(claims({ azp: CLIENT_ID }), { crit: ['b64'] }), at))).toBe(
      'unsupported_alg',
    );
    expect(await outcome(v.verify(signed(claims({ azp: CLIENT_ID }), { kid: '' }), at))).toBe(
      'unknown_key',
    );
    expect(await outcome(v.verify(signed(claims({ azp: CLIENT_ID }), { kid: 7 }), at))).toBe(
      'unknown_key',
    );
  });
});

describe('t14 JWKS verifier: exp and nbf boundaries', () => {
  const v = verifier();
  const t = (extra: Record<string, unknown>) =>
    outcome(v.verify(signed(claims({ azp: CLIENT_ID, ...extra })), at));

  it('refuses exp equal to now and accepts exp one second ahead', async () => {
    expect(await t({ exp: NOW })).toBe('expired');
    expect(await t({ exp: NOW + 1 })).toBe('accepted');
  });

  it('allows nbf up to 30 s ahead and refuses 31 s ahead', async () => {
    expect(await t({ nbf: NOW + 30 })).toBe('accepted');
    expect(await t({ nbf: NOW + 31 })).toBe('not_yet_valid');
    expect(await t({ nbf: NOW - 600 })).toBe('accepted');
  });
});

describe('t14 JWKS verifier config', () => {
  it('refuses a config without issuer, JWKS URI or audience/client id', () => {
    expect(() => createJwksVerifier({ issuer: '', jwksUri: 'x', clientId: 'c' })).toThrow(/needs/);
    expect(() => createJwksVerifier({ issuer: 'i', jwksUri: '', clientId: 'c' })).toThrow(/needs/);
    expect(() => createJwksVerifier({ issuer: 'i', jwksUri: 'x', clientId: '  ' })).toThrow(
      /needs/,
    );
  });

  it('trims the configured audience and client id', async () => {
    const v = createJwksVerifier({
      issuer: ISSUER,
      jwksUri: `${ISSUER}/certs`,
      audience: ' proctira-api ',
      fetcher: (async () =>
        new Response(
          JSON.stringify({ keys: [jwk(rsa.publicKey, { kid: 'rsa-1' })] }),
        )) as unknown as typeof fetch,
    });
    expect(await outcome(v.verify(signed(claims({ aud: 'proctira-api' })), at))).toBe('accepted');
  });

  it('loads issuer and audience-only config from the env and trims values', () => {
    expect(
      loadJwksVerifierConfig({ KEYCLOAK_ISSUER: ' https://i.test/ ', KEYCLOAK_AUDIENCE: ' api ' }),
    ).toEqual({
      issuer: 'https://i.test/',
      jwksUri: 'https://i.test/protocol/openid-connect/certs',
      audience: 'api',
    });
    expect(
      loadJwksVerifierConfig({ KEYCLOAK_ISSUER: 'https://i.test', KEYCLOAK_AUDIENCE: '  ' }),
    ).toBeUndefined();
    expect(loadJwksVerifierConfig({ KEYCLOAK_CLIENT_ID: 'c' })).toBeUndefined();
  });
});

describe('t14 shell decode-only parsing', () => {
  it('refuses a token without three segments or without a payload', async () => {
    for (const token of ['a.b', 'a..c', 'a.b.c.d']) {
      const r = await verifyShellAccessToken(token, {});
      expect(r.ok).toBe(false);
    }
    const ok = await verifyShellAccessToken(`x.${b64({ sub: 'u' })}.y`, {});
    expect(ok).toEqual({ ok: true, claims: { sub: 'u' }, verified: false });
  });
});

describe('t14 RBAC evaluator', () => {
  const registry = new RbacPermissionRegistry([
    {
      roleId: 'teacher',
      roleName: 'Teacher',
      permissions: [{ resource: 'student', action: 'read' }],
    },
  ]);
  const areas = new InMemoryAreaHierarchyResolver([
    { id: 'ROOT', name: 'root', level: 0, parentId: null },
    { id: 'SCHOOL', name: 'school', level: 1, parentId: 'ROOT' },
  ] as never);
  const user = (roles: AuthUser['roles']) =>
    ({ sub: 'u', tenantId: 't', roles }) as unknown as AuthUser;

  it('grants a role without institution scope on a resource that names an institution', async () => {
    const r = await evaluatePermission(
      user([{ roleId: 'teacher', roleName: 'Teacher', areaId: 'ROOT' }]),
      'student',
      'read',
      registry,
      areas,
      { areaId: 'SCHOOL', institutionId: 'inst-b' },
    );
    expect(r.granted).toBe(true);
  });

  it('denies an institution-scoped role on another institution', async () => {
    const r = await evaluatePermission(
      user([{ roleId: 'teacher', roleName: 'Teacher', areaId: 'ROOT', institutionId: 'inst-a' }]),
      'student',
      'read',
      registry,
      areas,
      { institutionId: 'inst-b' },
    );
    expect(r.granted).toBe(false);
  });

  it('treats an area as within its own scope even when it is not in the hierarchy', async () => {
    expect(await areas.isDescendantOrSelf('UNLISTED', 'UNLISTED')).toBe(true);
    expect(await areas.isDescendantOrSelf('UNLISTED', 'ROOT')).toBe(false);
  });

  it('denies an unknown role id and a user with an empty role list', async () => {
    expect(registry.roleHasPermission('ghost', 'student', 'read')).toBe(false);
    expect(hasPermission(user([]), 'student', 'read', registry)).toBe(false);
    expect(
      hasPermission(user(undefined as unknown as AuthUser['roles']), 'student', 'read', registry),
    ).toBe(false);
    expect(new RbacPermissionRegistry().getAllRoles()).toEqual([]);
  });
});
