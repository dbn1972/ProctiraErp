/**
 * PRC-L286 — billing on live Postgres (runtime role, FORCE RLS on
 * control_plane_documents): cross-tenant isolation, no side effects from
 * denied requests, and denied quota requests under concurrency.
 *
 * The plan-name / subscribe / quota / plan-change races themselves are in
 * billing-concurrency.live.test.ts (PRC-M184).
 */
import { randomUUID } from 'node:crypto';
import {
  DocumentOwnershipConflictError,
  getSharedPgPool,
  PgDocumentCollection,
  withPgTenant,
} from '@proctira/database';
import { ensurePgTestTenant } from '@proctira/database/test-fixtures';
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { SubscriptionEntity, UsageEntity } from './billing-repository.js';
import { BillingService } from './billing-service.js';
import { PgBillingRepository } from './pg-billing-repository.js';
import { registerBillingRoutes } from './routes.js';

const pool = getSharedPgPool();

async function tenant(): Promise<string> {
  const id = randomUUID();
  await ensurePgTestTenant(pool!, id);
  return id;
}

async function docs(collection: string, tenantId: string) {
  const res = await withPgTenant(pool!, tenantId, (client) =>
    client.query(
      `SELECT id, data, updated_at FROM control_plane_documents
        WHERE collection = $1 AND tenant_id = $2 ORDER BY created_at`,
      [collection, tenantId],
    ),
  );
  return res.rows as Array<{ id: string; data: Record<string, unknown>; updated_at: Date }>;
}

describe.skipIf(!pool)('PRC-L286 billing isolation and denied side effects (live)', () => {
  const repo = pool ? new PgBillingRepository(pool) : null;
  const service = repo ? new BillingService(repo) : null;
  let app: FastifyInstance;

  async function activePlan(tier: 'starter' | 'professional', limit: number) {
    const plan = await service!.createPlan({
      name: `L286 ${tier} ${randomUUID().slice(0, 8)}`,
      tier,
      features: [{ featureKey: 'core', enabled: true }],
      quotas: [{ metric: 'api_calls', limit }],
    } as never);
    return service!.updatePlan(plan.id, { status: 'active' } as never);
  }

  async function call(roles: string[], method: 'POST', url: string, payload: unknown) {
    return app.inject({
      method,
      url,
      payload: payload as Record<string, unknown>,
      headers: { 'x-test-roles': roles.join(',') },
    });
  }

  beforeAll(async () => {
    app = Fastify({ logger: false });
    app.addHook('onRequest', async (request) => {
      const roles = String(request.headers['x-test-roles'] ?? '')
        .split(',')
        .filter(Boolean);
      (request as { user?: { roles?: unknown } }).user = { roles };
    });
    await registerBillingRoutes(app, { billingService: service!, prefix: '/billing' });
    await app.ready();
  });

  afterAll(async () => {
    await app?.close();
  });

  it("a tenant-bound read or write never reaches another tenant's billing documents", async () => {
    const a = await tenant();
    const b = await tenant();
    const plan = await activePlan('starter', 5);
    const subA = await service!.subscribeTenant({ tenantId: a, planId: plan.id } as never);
    await service!.enforceQuota(a, 'api_calls', 1);

    // Repository reads scoped to B see nothing of A.
    expect(await repo!.findActiveSubscription(b)).toBeNull();
    expect(await repo!.findSubscriptionsByTenant(b)).toEqual([]);
    expect(await repo!.findEntitlementsByTenant(b)).toEqual([]);
    expect(await repo!.findEntitlement(b, 'core')).toBeNull();
    expect(await repo!.getUsageByTenant(b, subA.currentPeriodStart, subA.currentPeriodEnd)).toEqual(
      [],
    );

    // RLS itself (not only the SQL predicate): bound to B, A's rows are invisible.
    const leaked = await withPgTenant(pool!, b, (client) =>
      client.query(
        `SELECT count(*)::int AS n FROM control_plane_documents
          WHERE collection LIKE 'billing.%' AND tenant_id = $1`,
        [a],
      ),
    );
    expect((leaked.rows[0] as { n: number }).n).toBe(0);

    // A write addressed to A's subscription id under B's tenant is refused, A unchanged.
    const subs = new PgDocumentCollection<SubscriptionEntity>(pool!, 'billing.subscriptions');
    await expect(subs.put(subA.id, { ...subA, status: 'cancelled' }, b)).rejects.toBeInstanceOf(
      DocumentOwnershipConflictError,
    );
    expect((await repo!.findSubscriptionById(subA.id))?.status).toBe(subA.status);
  });

  it('a request denied by RBAC writes nothing', async () => {
    const name = `L286 denied ${randomUUID().slice(0, 8)}`;
    const res = await call(['teacher'], 'POST', '/billing/plans', {
      name,
      tier: 'starter',
      features: [],
      quotas: [],
    });
    expect(res.statusCode).toBe(403);
    expect(await repo!.findPlanByName(name)).toBeNull();
  });

  it('a subscribe denied by a business rule leaves no subscription or entitlement', async () => {
    const t = await tenant();
    const draft = await service!.createPlan({
      name: `L286 draft ${randomUUID().slice(0, 8)}`,
      tier: 'starter',
      features: [{ featureKey: 'core', enabled: true }],
      quotas: [],
    } as never);
    const res = await call(['platform_admin'], 'POST', '/billing/subscriptions', {
      tenantId: t,
      planId: draft.id,
    });
    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    expect(await docs('billing.subscriptions', t)).toEqual([]);
    expect(await docs('billing.entitlements', t)).toEqual([]);
  });

  it('a downgrade denied by the tier rule leaves the subscription untouched', async () => {
    const t = await tenant();
    const starter = await activePlan('starter', 5);
    const pro = await activePlan('professional', 5);
    const sub = await service!.subscribeTenant({ tenantId: t, planId: pro.id } as never);
    const before = await docs('billing.subscriptions', t);
    const res = await call(['platform_admin'], 'POST', `/billing/subscriptions/${sub.id}/upgrade`, {
      newPlanId: starter.id,
    });
    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    expect(await docs('billing.subscriptions', t)).toEqual(before);
  });

  it('denied quota requests never move the counter, even when concurrent', async () => {
    const t = await tenant();
    const plan = await activePlan('starter', 2);
    await service!.subscribeTenant({ tenantId: t, planId: plan.id } as never);
    const results = await Promise.all(
      Array.from({ length: 6 }, () => service!.enforceQuota(t, 'api_calls', 1)),
    );
    expect(results.filter((r) => r.allowed)).toHaveLength(2);
    const [counter] = await docs('billing.usage', t);
    expect((counter!.data as unknown as UsageEntity).used).toBe(2);
    const settled = counter!.updated_at;
    const denied = await service!.enforceQuota(t, 'api_calls', 1);
    expect(denied.allowed).toBe(false);
    const [after] = await docs('billing.usage', t);
    expect((after!.data as unknown as UsageEntity).used).toBe(2);
    expect(after!.updated_at).toEqual(settled);
  });
});
