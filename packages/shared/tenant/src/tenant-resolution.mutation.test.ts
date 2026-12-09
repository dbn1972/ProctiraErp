/**
 * AI test program t14 (mutation testing): kills surviving mutants in tenant
 * resolution and the Fastify tenant plugin. Each case pins one tenant-identity
 * decision the existing tests left unchecked: a foreign host never yields a
 * slug, an authenticated request never falls back to the client header, the
 * trusted slug lookup refuses a missing/non-UUID tenant, the JWT/host
 * conflict check passes the same tenant, and a database error is not masked
 * as a 401.
 */
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { describe, expect, it, vi } from 'vitest';

import { tenantPlugin, type TenantPluginOptions } from './fastify-plugin.js';
import { resolveTenantId, TenantResolutionError } from './tenant-resolution.js';

const T1 = '550e8400-e29b-41d4-a716-446655440000';
const T2 = '660e8400-e29b-41d4-a716-446655440000';

function req(o: {
  user?: Record<string, unknown>;
  headers?: Record<string, string>;
  hostname?: string;
}) {
  return {
    user: o.user,
    headers: o.headers ?? {},
    hostname: o.hostname ?? 'localhost',
    url: '/test',
  } as unknown as FastifyRequest;
}

describe('t14 resolveTenantId', () => {
  it('never takes a slug from a host outside the base domain', () => {
    expect(() =>
      resolveTenantId(req({ hostname: 'acme.example.com' }), { baseDomain: 'proctira.org' }),
    ).toThrow(TenantResolutionError);
  });

  it('never takes a slug from an IP host, even one that ends with the base domain', () => {
    expect(() =>
      resolveTenantId(req({ hostname: '10.20.30.40' }), { baseDomain: '20.30.40' }),
    ).toThrow(/No tenant identifier/);
  });

  it('refuses an authenticated request without a JWT tenant that sends a header, even with a slug host', () => {
    expect(() =>
      resolveTenantId(
        req({ user: { sub: 'u' }, headers: { 'x-tenant-id': T1 }, hostname: 'acme.proctira.org' }),
        { baseDomain: 'proctira.org' },
      ),
    ).toThrow(/X-Tenant-ID is not trusted/);
  });

  it('with the authenticated rule disabled, still validates the JWT claim and prefers it over the header', () => {
    const opts = { requireJwtTenantWhenAuthenticated: false };
    expect(() => resolveTenantId(req({ user: { tenantId: 'not-a-uuid' } }), opts)).toThrow(
      /Invalid tenant ID format in JWT claim/,
    );
    expect(
      resolveTenantId(req({ user: { tenantId: T1 }, headers: { 'x-tenant-id': T2 } }), opts),
    ).toEqual({ tenantId: T1, source: 'jwt' });
  });

  it('ignores a non-string JWT tenant claim', () => {
    expect(
      resolveTenantId(req({ user: { tenantId: 42 }, headers: { 'x-tenant-id': 'h' } }), {
        requireJwtTenantWhenAuthenticated: false,
        requireUuid: false,
      }),
    ).toEqual({ tenantId: 'h', source: 'header' });
  });
});

async function app(
  opts: TenantPluginOptions,
  user?: Record<string, unknown>,
): Promise<FastifyInstance> {
  const a = Fastify();
  if (user) {
    a.addHook('onRequest', async (request) => {
      (request as unknown as { user: Record<string, unknown> }).user = user;
    });
  }
  await a.register(tenantPlugin, { baseDomain: 'proctira.org', ...opts });
  a.get('/test', async (request) => ({ tenantId: request.tenantId, source: request.tenantSource }));
  return a;
}

const db =
  (findUnique?: unknown, extra: Record<string, unknown> = {}) =>
  () =>
    ({
      $executeRawUnsafe: vi.fn(),
      ...(findUnique === undefined ? {} : { tenant: { findUnique } }),
      ...extra,
    }) as never;

const get = (a: FastifyInstance, host: string) =>
  a.inject({ method: 'GET', url: '/test', headers: { host } });

describe('t14 tenant plugin: trusted slug lookup', () => {
  const authed = { sub: 'u' };

  it('looks up the slug by default for an authenticated subdomain request', async () => {
    const a = await app({ getDbClient: db(vi.fn().mockResolvedValue({ id: T1 })) }, authed);
    const r = await get(a, 'acme.proctira.org');
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ tenantId: T1, source: 'subdomain' });
  });

  it('refuses when lookup is disabled even if a finder would resolve the slug', async () => {
    const findUnique = vi.fn().mockResolvedValue({ id: T1 });
    const a = await app({ resolveSlugToId: false, getDbClient: db(findUnique) }, authed);
    expect((await get(a, 'acme.proctira.org')).statusCode).toBe(401);
    expect(findUnique).not.toHaveBeenCalled();
  });

  it('refuses when no finder is available (no tenant model, or no findUnique)', async () => {
    for (const client of [db(), db(undefined, { tenant: {} })]) {
      const a = await app({ getDbClient: client }, authed);
      expect((await get(a, 'acme.proctira.org')).statusCode).toBe(401);
    }
  });

  it('refuses an unknown slug and a lookup that returns a non-UUID id', async () => {
    for (const row of [null, { id: 'acme' }]) {
      const a = await app({ getDbClient: db(vi.fn().mockResolvedValue(row)) }, authed);
      const r = await get(a, 'acme.proctira.org');
      expect(r.statusCode).toBe(401);
      expect(r.json().code).toBe('TENANT_RESOLUTION_FAILED');
    }
  });

  it('maps an anonymous slug through the finder, or keeps the slug when lookup is off', async () => {
    const on = await app({ getDbClient: db(vi.fn().mockResolvedValue({ id: T1 })) });
    expect((await get(on, 'acme.proctira.org')).json()).toEqual({
      tenantId: T1,
      source: 'subdomain',
    });
    const off = await app({ resolveSlugToId: false, getDbClient: db(vi.fn()) });
    expect((await get(off, 'acme.proctira.org')).json()).toEqual({
      tenantId: 'acme',
      source: 'subdomain',
    });
  });

  it('does not mask a database failure as a 401', async () => {
    const a = await app(
      { getDbClient: db(vi.fn().mockRejectedValue(new Error('db down'))) },
      authed,
    );
    expect((await get(a, 'acme.proctira.org')).statusCode).toBe(500);
  });
});

describe('t14 tenant plugin: JWT tenant vs host slug', () => {
  const jwt = { sub: 'u', tenantId: T1 };

  it('accepts a host slug that maps to the same tenant as the JWT', async () => {
    const a = await app({ getDbClient: db(vi.fn().mockResolvedValue({ id: T1 })) }, jwt);
    expect((await get(a, 'acme.proctira.org')).json()).toEqual({ tenantId: T1, source: 'jwt' });
  });

  it('skips the host check for a foreign host, a nested slug, or with lookup disabled', async () => {
    for (const [host, opts] of [
      ['acme.example.com', {}],
      ['a.b.proctira.org', {}],
      ['other.proctira.org', { resolveSlugToId: false }],
    ] as const) {
      const findUnique = vi.fn().mockResolvedValue({ id: T2 });
      const a = await app({ ...opts, getDbClient: db(findUnique) }, jwt);
      const r = await get(a, host);
      expect(r.statusCode, host).toBe(200);
      expect(findUnique, host).not.toHaveBeenCalled();
    }
  });

  it('ignores a host slug the finder does not know or that maps to a non-UUID id', async () => {
    for (const row of [null, { id: 'not-a-uuid' }]) {
      const a = await app({ getDbClient: db(vi.fn().mockResolvedValue(row)) }, jwt);
      expect((await get(a, 'other.proctira.org')).statusCode).toBe(200);
    }
  });
});
