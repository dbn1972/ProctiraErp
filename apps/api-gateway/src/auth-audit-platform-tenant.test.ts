/**
 * D36 (owner decision 2026-11-30): platform-operator sign-in and refresh rows
 * are written under the reserved platform audit tenant (db/sql/360) instead of
 * being log-only. Anonymous events (failed sign-in, bad refresh, SSO callback)
 * stay log-only: their tenant would come from attacker-controlled input.
 *
 * The sink is the real AuditService over the in-memory repository, with the
 * Postgres column rule (tenant must be a uuid) applied in front of it.
 */
import Fastify, { type FastifyInstance } from 'fastify';
import { AuditService, InMemoryAuditRepository } from '@proctira/backend-audit';
import { PLATFORM_AUDIT_TENANT_ID } from '@proctira/common';
import { MetricsRegistry } from '@proctira/observability';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AUTH_AUDIT_EVENTS_METRIC, registerAuthAudit, type AuthAuditRecord } from './auth-audit.js';
import { createMemoryRefreshThrottle } from './auth-audit-throttle.js';

const TENANT = '7c9e6679-7425-50de-a3b7-5a5c0e3c8b11';
const USER = '0d8e2f5a-1b3c-5d4e-8f60-718293a4b5c6';
const EMAIL = 'teacher@sunrise.example';
const OPS_EMAIL = 'ops@proctira.test';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function jwt(payload: Record<string, unknown>): string {
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
  return `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64(payload)}.sig`;
}
const tenantAccess = () => jwt({ sub: USER, tenant_id: TENANT, email: EMAIL });
const platformAccess = () => jwt({ sub: 'op-kc-1', tenant_id: 'platform', email: OPS_EMAIL });

let app: FastifyInstance;
let repo: InMemoryAuditRepository;
let sinkCalls: AuthAuditRecord[];
let logs: Array<{ msg: string; obj: Record<string, unknown> }>;
let metrics: MetricsRegistry;

async function buildAuthApp(): Promise<FastifyInstance> {
  logs = [];
  const stream = {
    write(line: string) {
      const parsed = JSON.parse(line) as Record<string, unknown> & { msg: string };
      logs.push({ msg: parsed.msg, obj: parsed });
    },
  };
  const instance = Fastify({ logger: { level: 'info', stream } });
  metrics = new MetricsRegistry('api-gateway-test');
  instance.decorate('metrics', metrics);
  repo = new InMemoryAuditRepository();
  const service = new AuditService(repo);
  sinkCalls = [];
  const sink = {
    async recordAudit(input: AuthAuditRecord) {
      sinkCalls.push(input);
      if (!UUID.test(input.tenantId)) {
        throw new Error(`invalid input syntax for type uuid: "${input.tenantId}"`);
      }
      return service.recordAudit(input);
    },
  };
  registerAuthAudit(instance, () => sink, { throttle: createMemoryRefreshThrottle() });
  instance.post('/api/v1/auth/password', async (request, reply) => {
    const body = request.body as { username?: string; password?: string };
    if (body.password !== 'right') {
      return reply.status(401).send({ code: 'INVALID_CREDENTIALS', message: 'Invalid' });
    }
    const platform = body.username === OPS_EMAIL;
    return reply.status(200).send({
      provider: 'keycloak',
      accessToken: platform ? platformAccess() : tenantAccess(),
      refreshToken: 'kc-refresh',
      user: platform
        ? { userId: 'op-1', tenantId: 'platform', email: OPS_EMAIL }
        : { userId: USER, tenantId: TENANT, email: EMAIL },
    });
  });
  instance.post('/api/v1/auth/refresh', async (request, reply) => {
    const { refreshToken } = request.body as { refreshToken?: string };
    if (refreshToken === 'bad') return reply.status(401).send({ code: 'KEYCLOAK_REFRESH_FAILED' });
    return reply.status(200).send({
      provider: 'keycloak',
      accessToken: refreshToken?.startsWith('platform') ? platformAccess() : tenantAccess(),
      refreshToken: 'rotated',
    });
  });
  instance.get('/api/v1/auth/callback', async (_request, reply) =>
    reply.redirect('https://sunrise.example/api/auth/callback?ticket=good', 302),
  );
  await instance.ready();
  return instance;
}

async function rowsFor(tenantId: string) {
  return (await repo.query({ tenantId, page: 1, pageSize: 100, sortOrder: 'asc' })).data;
}

async function storedCount(): Promise<number> {
  const metric = metrics.registry.getSingleMetric(AUTH_AUDIT_EVENTS_METRIC);
  if (!metric) return 0;
  const data = await metric.get();
  return data.values.find((v) => v.labels['outcome'] === 'stored')?.value ?? 0;
}

beforeEach(async () => {
  app = await buildAuthApp();
});
afterEach(async () => {
  await app.close();
});

describe('D36: platform-operator auth rows under the reserved platform audit tenant', () => {
  it('platform password sign-in stores one row under the reserved tenant, no secrets', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/password',
      payload: { username: OPS_EMAIL, password: 'right' },
    });
    expect(res.statusCode).toBe(200);
    const rows = await rowsFor(PLATFORM_AUDIT_TENANT_ID);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      tenantId: PLATFORM_AUDIT_TENANT_ID,
      entityType: 'auth',
      entityId: 'auth.login.password',
      operation: 'CREATE',
      userId: 'op-kc-1',
      userName: 'op-kc-1',
    });
    const serialized = JSON.stringify(rows[0]);
    expect(serialized).not.toContain(OPS_EMAIL);
    expect(serialized).not.toContain('right');
    expect(serialized).not.toContain('kc-refresh');
    expect(sinkCalls.map((c) => c.tenantId)).not.toContain('platform');
    expect(await storedCount()).toBe(1);
  });

  it('platform refresh stores one auth.refresh row; repeats within the hour are throttled', async () => {
    for (let i = 0; i < 4; i += 1) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/refresh',
        payload: { refreshToken: `platform-${i}` },
      });
      expect(res.statusCode).toBe(200);
    }
    const rows = (await rowsFor(PLATFORM_AUDIT_TENANT_ID)).filter(
      (r) => r.entityId === 'auth.refresh',
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ operation: 'CREATE', userId: 'op-kc-1' });
    expect(await storedCount()).toBe(1);
  });

  it('anonymous events stay log-only and never reach the sink', async () => {
    await app.inject({
      method: 'POST',
      url: '/api/v1/auth/password',
      payload: { username: OPS_EMAIL, password: 'wrong' },
    });
    await app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      payload: { refreshToken: 'bad' },
    });
    await app.inject({ method: 'GET', url: '/api/v1/auth/callback?code=c&state=s' });
    expect(sinkCalls).toEqual([]);
    const logOnly = logs.filter((l) => l.msg.includes('auth event without a tenant'));
    expect(logOnly).toHaveLength(3);
    expect(JSON.stringify(logOnly)).not.toContain(OPS_EMAIL);
    expect(JSON.stringify(logOnly)).not.toContain('wrong');
    expect(logOnly.map((l) => (l.obj['authAudit'] as Record<string, unknown>)['tenantId'])).toEqual(
      ['anonymous', 'anonymous', 'anonymous'],
    );
  });

  it('a school sign-in still stores under the school tenant', async () => {
    await app.inject({
      method: 'POST',
      url: '/api/v1/auth/password',
      payload: { username: EMAIL, password: 'right' },
    });
    expect(await rowsFor(TENANT)).toHaveLength(1);
    expect(await rowsFor(PLATFORM_AUDIT_TENANT_ID)).toHaveLength(0);
  });
});
