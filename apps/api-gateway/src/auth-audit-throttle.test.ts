/**
 * #805 security N3: successful-refresh audit rows are throttled across all
 * gateway replicas (Redis `SET NX PX`), not per replica. #805 S-N2: every
 * audited auth event increments `auth_audit_events_total{outcome}`.
 */
import Fastify, { type FastifyInstance } from 'fastify';
import { MetricsRegistry } from '@proctira/observability';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AUTH_AUDIT_EVENTS_METRIC,
  REFRESH_AUDIT_INTERVAL_MS,
  registerAuthAudit,
  type AuthAuditRecord,
} from './auth-audit.js';
import {
  REFRESH_SLOT_KEY_PREFIX,
  createMemoryRefreshThrottle,
  createRedisRefreshThrottle,
  createRefreshAuditThrottle,
  type RefreshAuditThrottle,
  type RefreshThrottleRedis,
} from './auth-audit-throttle.js';

const TENANT = '7c9e6679-7425-50de-a3b7-5a5c0e3c8b11';
const USER = '0d8e2f5a-1b3c-5d4e-8f60-718293a4b5c6';

function jwt(payload: Record<string, unknown>): string {
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
  return `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64(payload)}.sig`;
}

/** In-process stand-in for one Redis server shared by several gateways. */
class FakeRedis implements RefreshThrottleRedis {
  readonly store = new Map<string, number>();
  failing = false;
  disconnected = false;
  constructor(private readonly now: () => number = Date.now) {}
  async set(key: string, _value: string, _px: 'PX', ttlMs: number, _nx: 'NX') {
    if (this.failing) throw new Error('connect ECONNREFUSED 127.0.0.1:6379');
    const expiresAt = this.store.get(key);
    if (expiresAt !== undefined && expiresAt > this.now()) return null;
    this.store.set(key, this.now() + ttlMs);
    return 'OK' as const;
  }
  async del(key: string) {
    if (this.failing) throw new Error('connect ECONNREFUSED 127.0.0.1:6379');
    return this.store.delete(key) ? 1 : 0;
  }
  disconnect() {
    this.disconnected = true;
  }
}

type Sink = { recordAudit: (input: AuthAuditRecord) => Promise<unknown> };

const apps: FastifyInstance[] = [];

async function gateway(opts: {
  sink: Sink | undefined;
  throttle?: RefreshAuditThrottle;
  metrics?: MetricsRegistry;
}): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  if (opts.metrics) app.decorate('metrics', opts.metrics);
  registerAuthAudit(app, () => opts.sink, opts.throttle ? { throttle: opts.throttle } : {});
  app.post('/api/v1/auth/refresh', async (request, reply) => {
    const { refreshToken } = request.body as { refreshToken?: string };
    if (refreshToken === 'anonymous') {
      return reply.status(200).send({ accessToken: jwt({ sub: USER }) });
    }
    const tenant = refreshToken === 'platform' ? 'platform' : TENANT;
    return reply.status(200).send({ accessToken: jwt({ sub: USER, tenant_id: tenant }) });
  });
  await app.ready();
  apps.push(app);
  return app;
}

function refresh(app: FastifyInstance, refreshToken = 'kc') {
  return app.inject({ method: 'POST', url: '/api/v1/auth/refresh', payload: { refreshToken } });
}

function collectingSink(): Sink & { rows: AuthAuditRecord[] } {
  const rows: AuthAuditRecord[] = [];
  return {
    rows,
    async recordAudit(input) {
      rows.push(input);
    },
  };
}

async function counterValues(metrics: MetricsRegistry): Promise<Record<string, number>> {
  const metric = metrics.registry.getSingleMetric(AUTH_AUDIT_EVENTS_METRIC);
  if (!metric) return {};
  const data = await metric.get();
  return Object.fromEntries(data.values.map((v) => [String(v.labels['outcome']), v.value]));
}

afterEach(async () => {
  while (apps.length > 0) await apps.pop()!.close();
});

describe('N3: refresh audit throttle is cluster-wide with Redis', () => {
  it('two gateways sharing one Redis write one refresh row per user per hour', async () => {
    const redis = new FakeRedis();
    const sink = collectingSink();
    const a = await gateway({ sink, throttle: createRedisRefreshThrottle(redis) });
    const b = await gateway({ sink, throttle: createRedisRefreshThrottle(redis) });
    for (let i = 0; i < 3; i += 1) {
      expect((await refresh(a, `kc-a-${i}`)).statusCode).toBe(200);
      expect((await refresh(b, `kc-b-${i}`)).statusCode).toBe(200);
    }
    expect(sink.rows.filter((r) => r.entityId === 'auth.refresh')).toHaveLength(1);
    const [key] = [...redis.store.keys()];
    expect(key).toBe(`${REFRESH_SLOT_KEY_PREFIX}${TENANT}:${USER}`);
    const ttl = redis.store.get(key!)! - Date.now();
    expect(ttl).toBeGreaterThan(REFRESH_AUDIT_INTERVAL_MS - 60_000);
    expect(ttl).toBeLessThanOrEqual(REFRESH_AUDIT_INTERVAL_MS);
  });

  it('a new window writes the next row', async () => {
    let now = 1_000_000;
    const redis = new FakeRedis(() => now);
    const sink = collectingSink();
    const a = await gateway({ sink, throttle: createRedisRefreshThrottle(redis) });
    await refresh(a);
    await refresh(a);
    now += REFRESH_AUDIT_INTERVAL_MS + 1;
    await refresh(a);
    expect(sink.rows).toHaveLength(2);
  });

  it('a failed audit write releases the slot so the next refresh retries', async () => {
    const redis = new FakeRedis();
    let fail = true;
    const rows: AuthAuditRecord[] = [];
    const sink: Sink = {
      async recordAudit(input) {
        if (fail) throw new Error('db down');
        rows.push(input);
      },
    };
    const a = await gateway({ sink, throttle: createRedisRefreshThrottle(redis) });
    await refresh(a);
    expect(redis.store.size).toBe(0);
    fail = false;
    await refresh(a);
    expect(rows).toHaveLength(1);
  });

  it('a Redis error falls back to the in-memory window and never blocks sign-in', async () => {
    const redis = new FakeRedis();
    redis.failing = true;
    const onError = vi.fn();
    const sink = collectingSink();
    const a = await gateway({ sink, throttle: createRedisRefreshThrottle(redis, { onError }) });
    for (let i = 0; i < 3; i += 1) {
      expect((await refresh(a, `kc-${i}`)).statusCode).toBe(200);
    }
    // Bounded by the per-replica memory window: still one row, not three.
    expect(sink.rows).toHaveLength(1);
    expect(onError).toHaveBeenCalled();
  });

  it('picks Redis only when REDIS_URL is set, and closes the client it created', async () => {
    expect(createRefreshAuditThrottle({}).mode).toBe('memory');
    expect(createRefreshAuditThrottle({ REDIS_URL: '  ' }).mode).toBe('memory');
    const redis = new FakeRedis();
    const createClient = vi.fn(() => redis);
    const throttle = createRefreshAuditThrottle(
      { REDIS_URL: 'redis://127.0.0.1:6379' },
      { createClient },
    );
    expect(throttle.mode).toBe('redis');
    expect(createClient).toHaveBeenCalledWith('redis://127.0.0.1:6379');
    await throttle.close();
    expect(redis.disconnected).toBe(true);
  });

  it('memory mode keeps the per-replica window', async () => {
    let now = 0;
    const throttle = createMemoryRefreshThrottle(() => now);
    expect(await throttle.claimRefreshSlot('k', 1000)).toBe(true);
    expect(await throttle.claimRefreshSlot('k', 1000)).toBe(false);
    now = 1000;
    expect(await throttle.claimRefreshSlot('k', 1000)).toBe(true);
  });

  it('memory mode stays bounded', async () => {
    const throttle = createMemoryRefreshThrottle(() => 0, 3);
    for (const key of ['a', 'b', 'c', 'd']) {
      expect(await throttle.claimRefreshSlot(key, 1000)).toBe(true);
    }
    // 'a' was evicted as the oldest entry, so it can claim again.
    expect(await throttle.claimRefreshSlot('a', 1000)).toBe(true);
    expect(await throttle.claimRefreshSlot('d', 1000)).toBe(false);
  });
});

describe('S-N2: auth_audit_events_total{outcome}', () => {
  it('counts stored, log_only and failed events', async () => {
    const metrics = new MetricsRegistry('api-gateway-test');
    const sink = collectingSink();
    const ok = await gateway({ sink, metrics, throttle: createMemoryRefreshThrottle() });
    await refresh(ok); // stored
    await refresh(ok); // throttled: no row, not counted
    await refresh(ok, 'platform'); // D36: stored under the reserved platform audit tenant
    await refresh(ok, 'anonymous'); // no verified tenant: no audit chain
    expect(await counterValues(metrics)).toEqual({ stored: 2, log_only: 1 });

    const failingSink: Sink = {
      async recordAudit() {
        throw new Error('db down');
      },
    };
    const broken = await gateway({
      sink: failingSink,
      metrics,
      throttle: createMemoryRefreshThrottle(),
    });
    await refresh(broken);
    const missing = await gateway({
      sink: undefined,
      metrics,
      throttle: createMemoryRefreshThrottle(),
    });
    await refresh(missing);
    expect(await counterValues(metrics)).toEqual({ stored: 2, log_only: 1, failed: 2 });
  });

  it('registers nothing when the app has no metrics registry', async () => {
    const sink = collectingSink();
    const app = await gateway({ sink, throttle: createMemoryRefreshThrottle() });
    expect((await refresh(app)).statusCode).toBe(200);
    expect(sink.rows).toHaveLength(1);
  });
});
