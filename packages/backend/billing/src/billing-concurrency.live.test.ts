/**
 * PRC-M184 — billing writes are atomic under concurrency (live Postgres,
 * runtime role, control_plane_documents under FORCE RLS).
 *
 * Every race below parks all callers right after the service's pre-check read
 * (a barrier on the repository read), so each caller decides on the same
 * stale state. That is the window the finding describes.
 *
 * Before (RED, origin/main): PgDocumentCollection had no row lock and
 * control_plane_documents no partial unique index, so both plans with one
 * name, both live subscriptions, every quota increment and both plan changes
 * were accepted, and N concurrent increments left the counter at 1.
 * After (GREEN): db/sql/370 unique indexes + locked read-modify-write
 * (PgDocumentCollection.mutate) + compare-and-set subscription updates: one
 * winner per race, the losers get ConflictError, the quota is never exceeded and
 * no increment is lost.
 */
import { randomUUID } from 'node:crypto';
import { ConflictError } from '@proctira/common';
import { getSharedPgPool } from '@proctira/database';
import { ensurePgTestTenant } from '@proctira/database/test-fixtures';
import { describe, expect, it } from 'vitest';

import type { PlanEntity, SubscriptionEntity, UsageEntity } from './billing-repository.js';
import { BillingService } from './billing-service.js';
import { PgBillingRepository } from './pg-billing-repository.js';

const pool = getSharedPgPool();

/** Releases every parked caller once `parties` have arrived (or after 2 s). */
function barrier(parties: number) {
  let waiting: Array<() => void> = [];
  return () =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 2_000);
      waiting.push(() => {
        clearTimeout(timer);
        resolve();
      });
      if (waiting.length >= parties) {
        const all = waiting;
        waiting = [];
        all.forEach((go) => go());
      }
    });
}

/** Parks callers of the named read until all parties have read. */
class RacingRepository extends PgBillingRepository {
  constructor(
    private readonly parkOn: 'findPlanByName' | 'findActiveSubscription' | 'getOrCreateUsage',
    private readonly wait: () => Promise<void>,
  ) {
    super(pool!);
  }

  override async findPlanByName(name: string): Promise<PlanEntity | null> {
    const found = await super.findPlanByName(name);
    if (this.parkOn === 'findPlanByName') await this.wait();
    return found;
  }

  override async findActiveSubscription(tenantId: string): Promise<SubscriptionEntity | null> {
    const found = await super.findActiveSubscription(tenantId);
    if (this.parkOn === 'findActiveSubscription') await this.wait();
    return found;
  }

  override async getOrCreateUsage(
    tenantId: string,
    subscriptionId: string,
    metric: string,
    periodStart: Date,
    periodEnd: Date,
  ): Promise<UsageEntity> {
    const found = await super.getOrCreateUsage(
      tenantId,
      subscriptionId,
      metric,
      periodStart,
      periodEnd,
    );
    if (this.parkOn === 'getOrCreateUsage') await this.wait();
    return found;
  }
}

async function activePlan(
  service: BillingService,
  tier: 'starter' | 'professional' | 'enterprise',
  quotaLimit: number,
) {
  const plan = await service.createPlan({
    name: `M184 ${tier} ${randomUUID().slice(0, 8)}`,
    tier,
    features: [{ featureKey: 'core', enabled: true }],
    quotas: [{ metric: 'api_calls', limit: quotaLimit }],
  } as never);
  return service.updatePlan(plan.id, { status: 'active' } as never);
}

async function subscribedTenant(service: BillingService, quotaLimit: number) {
  const tenantId = randomUUID();
  await ensurePgTestTenant(pool!, tenantId);
  const plan = await activePlan(service, 'starter', quotaLimit);
  const sub = await service.subscribeTenant({ tenantId, planId: plan.id } as never);
  return { tenantId, plan, sub };
}

function outcome(results: PromiseSettledResult<unknown>[]) {
  const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
  return {
    fulfilled: results.length - rejected.length,
    conflicts: rejected.filter((r) => r.reason instanceof ConflictError).length,
    other: rejected.filter((r) => !(r.reason instanceof ConflictError)).map((r) => r.reason),
  };
}

describe('PRC-M184 billing concurrency (live)', () => {
  const plain = pool ? new BillingService(new PgBillingRepository(pool)) : null;

  it.skipIf(!pool)('two concurrent creates of one plan name: one plan, one 409', async () => {
    const service = new BillingService(new RacingRepository('findPlanByName', barrier(2)));
    const name = `M184 race ${randomUUID().slice(0, 8)}`;
    const input = { name, tier: 'starter', features: [], quotas: [] } as never;
    const result = outcome(
      await Promise.allSettled([service.createPlan(input), service.createPlan(input)]),
    );
    expect(result).toEqual({ fulfilled: 1, conflicts: 1, other: [] });
  });

  it.skipIf(!pool)('two concurrent subscribes of one tenant: one live subscription', async () => {
    const tenantId = randomUUID();
    await ensurePgTestTenant(pool!, tenantId);
    const plan = await activePlan(plain!, 'starter', 10);
    const service = new BillingService(new RacingRepository('findActiveSubscription', barrier(2)));
    const input = { tenantId, planId: plan.id } as never;
    const result = outcome(
      await Promise.allSettled([service.subscribeTenant(input), service.subscribeTenant(input)]),
    );
    expect(result.fulfilled).toBe(1);
    expect(result.conflicts).toBe(1);
    const subs = await new PgBillingRepository(pool!).findSubscriptionsByTenant(tenantId);
    expect(subs).toHaveLength(1);
  });

  it.skipIf(!pool)(
    'five concurrent increments against a limit of 1: exactly one allowed',
    async () => {
      const { tenantId } = await subscribedTenant(plain!, 1);
      const service = new BillingService(new RacingRepository('getOrCreateUsage', barrier(5)));
      const results = await Promise.all(
        Array.from({ length: 5 }, () => service.enforceQuota(tenantId, 'api_calls', 1)),
      );
      expect(results.filter((r) => r.allowed)).toHaveLength(1);
      expect((await plain!.getUsage(tenantId, 'api_calls')).used).toBe(1);
    },
  );

  it.skipIf(!pool)('ten concurrent unlimited increments lose no update', async () => {
    const { tenantId } = await subscribedTenant(plain!, -1);
    const service = new BillingService(new RacingRepository('getOrCreateUsage', barrier(10)));
    await Promise.all(
      Array.from({ length: 10 }, () => service.enforceQuota(tenantId, 'api_calls', 1)),
    );
    expect((await plain!.getUsage(tenantId, 'api_calls')).used).toBe(10);
  });

  it.skipIf(!pool)('two concurrent plan changes: one applies, the other is a 409', async () => {
    const { tenantId, plan } = await subscribedTenant(plain!, 10);
    const pro = await activePlan(plain!, 'professional', 10);
    const ent = await activePlan(plain!, 'enterprise', 10);
    const service = new BillingService(new RacingRepository('findActiveSubscription', barrier(2)));
    const result = outcome(
      await Promise.allSettled([
        service.upgradePlan(tenantId, { newPlanId: pro.id }),
        service.upgradePlan(tenantId, { newPlanId: ent.id }),
      ]),
    );
    expect(result.fulfilled).toBe(1);
    expect(result.conflicts).toBe(1);
    const sub = await plain!.getActiveSubscription(tenantId);
    expect(sub.previousPlanId).toBe(plan.id);
  });
});
