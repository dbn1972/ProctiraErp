/**
 * #805 M6: `buildAuthAuditRecord` must take the tenant only from verified
 * sources (the verified request JWT, the user or the access token the gateway
 * itself returns). `request.tenantId` is resolved from the X-Tenant-ID header
 * (or host) for unauthenticated requests outside `authExcludePaths`, so a newly
 * classified auth route there could have written anonymous rows into whatever
 * tenant the caller named.
 *
 * The app below reproduces that request shape: a hook resolves
 * `request.tenantId` from the header the way the tenant middleware does, and
 * `POST /api/v1/auth/new-thing` is an auth route the classifier has never seen
 * (`auth.other`).
 */
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildAuthAuditRecord, registerAuthAudit, type AuthAuditRecord } from './auth-audit.js';
import { createMemoryRefreshThrottle } from './auth-audit-throttle.js';

const CLAIMED_TENANT = '550e8400-e29b-41d4-a716-446655440000';
const VERIFIED_TENANT = '7c9e6679-7425-50de-a3b7-5a5c0e3c8b11';

let app: FastifyInstance;
let sinkCalls: AuthAuditRecord[];
let logMessages: string[];

beforeEach(async () => {
  logMessages = [];
  const stream = {
    write(line: string) {
      logMessages.push((JSON.parse(line) as { msg: string }).msg);
    },
  };
  app = Fastify({ logger: { level: 'info', stream } });
  sinkCalls = [];
  app.decorateRequest('tenantId', undefined);
  // Header-derived tenant, as the tenant middleware resolves it before auth.
  app.addHook('onRequest', async (request) => {
    const header = request.headers['x-tenant-id'];
    (request as unknown as { tenantId?: string }).tenantId =
      typeof header === 'string' ? header : undefined;
  });
  registerAuthAudit(
    app,
    () => ({
      async recordAudit(input: AuthAuditRecord) {
        sinkCalls.push(input);
      },
    }),
    { throttle: createMemoryRefreshThrottle() },
  );
  app.post('/api/v1/auth/new-thing', async (_request, reply) =>
    reply.status(200).send({ ok: true }),
  );
  await app.ready();
});

afterEach(async () => {
  await app.close();
});

describe('#805 M6: the auth audit tenant never comes from the X-Tenant-ID header', () => {
  it('an unauthenticated request naming a tenant writes no row into that tenant', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/new-thing',
      headers: { 'x-tenant-id': CLAIMED_TENANT },
      payload: {},
    });
    expect(res.statusCode).toBe(200);
    expect(sinkCalls).toEqual([]);
    // It takes the existing log-only path instead.
    expect(logMessages).toContain('auth event without a tenant audit chain (UATENV-D36)');
  });

  // D36: the fallback is `anonymous` (log-only), not `platform`, which now maps
  // to the reserved platform audit tenant and would be stored.
  it('buildAuthAuditRecord ignores request.tenantId and falls back to "anonymous"', () => {
    const request = {
      tenantId: CLAIMED_TENANT,
      ip: '203.0.113.9',
      id: 'req-1',
      method: 'POST',
      routeOptions: { url: '/api/v1/auth/new-thing' },
    } as never;
    const record = buildAuthAuditRecord(request, 'auth.other', 200, '{"ok":true}');
    expect(record.tenantId).toBe('anonymous');
  });

  it('a verified JWT tenant still wins over the header', () => {
    const request = {
      tenantId: CLAIMED_TENANT,
      user: { sub: 'user-1', tenantId: VERIFIED_TENANT },
      ip: '203.0.113.9',
      id: 'req-2',
      method: 'POST',
      routeOptions: { url: '/api/v1/auth/new-thing' },
    } as never;
    const record = buildAuthAuditRecord(request, 'auth.other', 200, '{"ok":true}');
    expect(record.tenantId).toBe(VERIFIED_TENANT);
    expect(record.userId).toBe('user-1');
  });
});
