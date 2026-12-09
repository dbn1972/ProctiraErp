/**
 * PRC-L086 — PgBillingRepository filters, orders and pages in SQL and batches
 * multi-row writes, instead of loading whole collections into memory and
 * opening a transaction per document (live Postgres, runtime role).
 *
 * A counting pool wraps the real pool: it records how many document rows each
 * call pulls back from control_plane_documents and how many transactions it
 * opens.
 *
 * Before (RED, origin/main): findPlanByName / listPlans read every plan,
 * findActiveSubscription and the usage lookups read every row of the tenant,
 * and upsertEntitlements / pruneEntitlements opened one transaction per
 * entitlement (get + put, delete each).
 * After (GREEN): each read returns only the rows it needs (a page, one match)
 * and each bulk write is one transaction; results are unchanged.
 */
import { randomUUID } from 'node:crypto';
import { getSharedPgPool, type PgClient, type PgPoolWithConnect } from '@proctira/database';
import { ensurePgTestTenant } from '@proctira/database/test-fixtures';
import { describe, expect, it } from 'vitest';

import { PgBillingRepository } from './pg-billing-repository.js';

const pool = getSharedPgPool();

class CountingPool implements PgPoolWithConnect {
  rowsRead = 0;
  transactions = 0;

  constructor(private readonly inner: PgPoolWithConnect) {}

  reset() {
    this.rowsRead = 0;
    this.transactions = 0;
  }

  private count(text: string, rows: unknown[]) {
    if (/^\s*BEGIN/i.test(text)) this.transactions += 1;
    if (/^\s*SELECT\s+\*/i.test(text) && /control_plane_documents/.test(text)) {
      this.rowsRead += rows.length;
    }
  }

  async query(text: string, values?: unknown[]) {
    const res = await this.inner.query(text, values);
    this.count(text, res.rows);
    return res;
  }

  async connect(): Promise<PgClient> {
    const client = await this.inner.connect();
    return {
      query: async (text: string, values?: unknown[]) => {
        const res = await client.query(text, values);
        this.count(text, res.rows);
        return res;
      },
      release: () => client.release(),
    };
  }
}

function plan(id: string, name: string, sortOrder: number) {
  return {
    id,
    name,
    description: null,
    tier: 'starter' as const,
    status: 'active' as const,
    features: [],
    quotas: [],
    priceMonthly: null,
    priceYearly: null,
    currency: 'INR',
    trialDays: 0,
    sortOrder,
  };
}

describe('PRC-L086 billing SQL pushdown (live)', () => {
  it.skipIf(!pool)('plan lookups and pages read only the rows they return', async () => {
    const counting = new CountingPool(pool! as unknown as PgPoolWithConnect);
    const repo = new PgBillingRepository(counting);
    const tag = randomUUID().slice(0, 8);
    for (let i = 0; i < 4; i += 1) {
      await repo.createPlan(plan(randomUUID(), `L086 ${tag} ${i}`, i));
    }

    counting.reset();
    const found = await repo.findPlanByName(`l086 ${tag} 2`);
    expect(found?.name).toBe(`L086 ${tag} 2`);
    expect(counting.rowsRead).toBe(1);

    counting.reset();
    const page = await repo.listPlans(
      { search: `L086 ${tag}` },
      { page: 2, pageSize: 2, sortBy: 'sortOrder', sortOrder: 'desc' },
    );
    expect(page.data.map((p) => p.name)).toEqual([`L086 ${tag} 1`, `L086 ${tag} 0`]);
    expect(page.meta).toMatchObject({ totalItems: 4, totalPages: 2, page: 2 });
    expect(counting.rowsRead).toBe(2);
  });

  it.skipIf(!pool)(
    'subscription, entitlement and usage operations stay row- and transaction-bounded',
    async () => {
      const counting = new CountingPool(pool! as unknown as PgPoolWithConnect);
      const repo = new PgBillingRepository(counting);
      const tenantId = randomUUID();
      await ensurePgTestTenant(pool!, tenantId);
      const now = new Date();
      const later = new Date(now.getTime() + 30 * 86_400_000);
      for (const status of ['cancelled', 'cancelled', 'active'] as const) {
        await repo.createSubscription({
          id: randomUUID(),
          tenantId,
          planId: randomUUID(),
          status,
          trialEndsAt: null,
          currentPeriodStart: now,
          currentPeriodEnd: later,
          cancelledAt: status === 'cancelled' ? now : null,
          previousPlanId: null,
        });
      }

      counting.reset();
      const active = await repo.findActiveSubscription(tenantId);
      expect(active?.status).toBe('active');
      expect(counting.rowsRead).toBe(1);

      const keys = ['a', 'b', 'c', 'd', 'e'];
      counting.reset();
      await repo.upsertEntitlements(
        keys.map((featureKey) => ({
          id: randomUUID(),
          tenantId,
          subscriptionId: active!.id,
          featureKey,
          enabled: true,
          quotaLimit: null,
        })),
      );
      // One read of the existing keys + one write transaction for all five.
      expect(counting.transactions).toBe(2);

      counting.reset();
      await repo.pruneEntitlements(tenantId, ['a', 'b']);
      expect(counting.transactions).toBe(1);
      expect(
        (await repo.findEntitlementsByTenant(tenantId)).map((e) => e.featureKey).sort(),
      ).toEqual(['a', 'b']);

      for (const metric of ['m1', 'm2', 'm3']) {
        await repo.getOrCreateUsage(tenantId, active!.id, metric, now, later);
      }
      counting.reset();
      const usage = await repo.getUsage(tenantId, 'm2', now, later);
      expect(usage?.metric).toBe('m2');
      expect(counting.rowsRead).toBe(1);
    },
  );
});
