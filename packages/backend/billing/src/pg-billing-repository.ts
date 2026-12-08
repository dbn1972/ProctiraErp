/**
 * Postgres billing repository (G-704) on `control_plane_documents`
 * (db/sql/022_control_plane_schema.sql) via PgDocumentCollection.
 *
 * Plans are platform-scoped (tenant_id NULL); subscriptions, entitlements and
 * usage are tenant-scoped so RLS applies. Filtering/sorting semantics mirror
 * InMemoryBillingRepository so the service layer is unchanged.
 */
import { ConflictError } from '@proctira/common';
import type { PaginationOptions, PaginatedResult } from '@proctira/common';
import {
  DocumentUniqueConflictError,
  PgDocumentCollection,
  type PgPoolWithConnect,
  type PgQueryable,
} from '@proctira/database';

import type {
  BillingRepository,
  EntitlementEntity,
  PlanEntity,
  PlanFilter,
  SubscriptionEntity,
  SubscriptionPrecondition,
  UsageEntity,
  UsageIncrementResult,
} from './billing-repository.js';

/** PRC-M184: db/sql/370 partial unique indexes on control_plane_documents. */
const PLAN_NAME_UIDX = 'control_plane_documents_billing_plan_name_uidx';
const LIVE_SUBSCRIPTION_UIDX = 'control_plane_documents_billing_live_sub_uidx';
const USAGE_PERIOD_UIDX = 'control_plane_documents_billing_usage_period_uidx';

function isUniqueConflict(err: unknown, constraint: string): boolean {
  return err instanceof DocumentUniqueConflictError && err.constraint === constraint;
}

/** Map a plan-name / live-subscription index violation to the service's 409. */
function rethrowBillingConflict(err: unknown, planName?: string): never {
  if (isUniqueConflict(err, PLAN_NAME_UIDX)) {
    throw new ConflictError(`Plan with name '${planName ?? ''}' already exists`);
  }
  if (isUniqueConflict(err, LIVE_SUBSCRIPTION_UIDX)) {
    throw new ConflictError(
      'Tenant already has an active subscription. Use upgrade/downgrade to change plans.',
    );
  }
  throw err;
}

function assertPrecondition(current: SubscriptionEntity, expected?: SubscriptionPrecondition) {
  if (!expected) return;
  if (
    (expected.status !== undefined && current.status !== expected.status) ||
    (expected.planId !== undefined && current.planId !== expected.planId)
  ) {
    throw new ConflictError('Subscription was changed by a concurrent request; reload and retry');
  }
}

export class PgBillingRepository implements BillingRepository {
  private readonly plans: PgDocumentCollection<PlanEntity>;
  private readonly subscriptions: PgDocumentCollection<SubscriptionEntity>;
  private readonly entitlements: PgDocumentCollection<EntitlementEntity>;
  private readonly usage: PgDocumentCollection<UsageEntity>;

  constructor(pool: PgPoolWithConnect | PgQueryable) {
    this.plans = new PgDocumentCollection<PlanEntity>(pool, 'billing.plans');
    this.subscriptions = new PgDocumentCollection<SubscriptionEntity>(
      pool,
      'billing.subscriptions',
    );
    this.entitlements = new PgDocumentCollection<EntitlementEntity>(pool, 'billing.entitlements');
    this.usage = new PgDocumentCollection<UsageEntity>(pool, 'billing.usage');
  }

  // ─── Plans ───────────────────────────────────────────────────────────────

  async createPlan(data: Omit<PlanEntity, 'createdAt' | 'updatedAt'>): Promise<PlanEntity> {
    const now = new Date();
    const entity: PlanEntity = { ...data, createdAt: now, updatedAt: now };
    // PRC-M184: a concurrent create with the same name loses on the unique index.
    return this.plans
      .insertIfAbsent(entity.id, entity, null)
      .catch((err: unknown) => rethrowBillingConflict(err, entity.name));
  }

  async updatePlan(id: string, data: Partial<PlanEntity>): Promise<PlanEntity | null> {
    // PRC-M184: read-modify-write under a row lock (no lost update); a rename onto an
    // existing name loses on the unique index.
    return this.plans
      .mutate(id, { platform: true }, (existing) => ({
        id: existing.id,
        name: data.name ?? existing.name,
        description: data.description !== undefined ? data.description : existing.description,
        tier: data.tier ?? existing.tier,
        status: data.status ?? existing.status,
        features: data.features ?? existing.features,
        quotas: data.quotas ?? existing.quotas,
        priceMonthly: data.priceMonthly !== undefined ? data.priceMonthly : existing.priceMonthly,
        priceYearly: data.priceYearly !== undefined ? data.priceYearly : existing.priceYearly,
        currency: data.currency ?? existing.currency,
        trialDays: data.trialDays ?? existing.trialDays,
        sortOrder: data.sortOrder ?? existing.sortOrder,
        createdAt: existing.createdAt,
        updatedAt: new Date(),
      }))
      .catch((err: unknown) => rethrowBillingConflict(err, data.name));
  }

  findPlanById(id: string): Promise<PlanEntity | null> {
    return this.plans.get(id, { platform: true });
  }

  async findPlanByName(name: string): Promise<PlanEntity | null> {
    const all = await this.plans.all({ platform: true });
    return all.find((p) => p.name.toLowerCase() === name.toLowerCase()) ?? null;
  }

  async listPlans(
    filter: PlanFilter,
    pagination: PaginationOptions,
  ): Promise<PaginatedResult<PlanEntity>> {
    let filtered = await this.plans.all({ platform: true });
    if (filter.tier) filtered = filtered.filter((p) => p.tier === filter.tier);
    if (filter.status) filtered = filtered.filter((p) => p.status === filter.status);
    if (filter.search) {
      const search = filter.search.toLowerCase();
      filtered = filtered.filter(
        (p) =>
          p.name.toLowerCase().includes(search) ||
          (p.description !== null && p.description.toLowerCase().includes(search)),
      );
    }
    const sortBy = pagination.sortBy ?? 'sortOrder';
    const sortOrder = pagination.sortOrder ?? 'asc';
    filtered.sort((a, b) => {
      const aVal = (a as unknown as Record<string, unknown>)[sortBy];
      const bVal = (b as unknown as Record<string, unknown>)[sortBy];
      if (aVal === bVal) return 0;
      if (aVal === null || aVal === undefined) return 1;
      if (bVal === null || bVal === undefined) return -1;
      const cmp = (aVal as number) < (bVal as number) ? -1 : 1;
      return sortOrder === 'asc' ? cmp : -cmp;
    });
    const totalItems = filtered.length;
    const start = (pagination.page - 1) * pagination.pageSize;
    return {
      data: filtered.slice(start, start + pagination.pageSize),
      meta: {
        page: pagination.page,
        pageSize: pagination.pageSize,
        totalItems,
        totalPages: Math.ceil(totalItems / pagination.pageSize),
      },
    };
  }

  deletePlan(id: string): Promise<boolean> {
    return this.plans.delete(id, { platform: true });
  }

  // ─── Subscriptions ───────────────────────────────────────────────────────

  async createSubscription(
    data: Omit<SubscriptionEntity, 'createdAt' | 'updatedAt'>,
  ): Promise<SubscriptionEntity> {
    const now = new Date();
    const entity: SubscriptionEntity = { ...data, createdAt: now, updatedAt: now };
    // PRC-M184: a second live subscription for the tenant loses on the unique index.
    return this.subscriptions
      .insertIfAbsent(entity.id, entity, entity.tenantId)
      .catch((err: unknown) => rethrowBillingConflict(err));
  }

  async updateSubscription(
    id: string,
    data: Partial<SubscriptionEntity>,
    expected?: SubscriptionPrecondition,
  ): Promise<SubscriptionEntity | null> {
    // PRC-M184: locked read-modify-write; `expected` makes plan changes and lifecycle
    // transitions compare-and-set, so two concurrent changes cannot both apply.
    return this.subscriptions
      .mutate(id, { platformAdmin: true }, (existing) => {
        assertPrecondition(existing, expected);
        return {
          id: existing.id,
          tenantId: existing.tenantId,
          planId: data.planId ?? existing.planId,
          status: data.status ?? existing.status,
          trialEndsAt: data.trialEndsAt !== undefined ? data.trialEndsAt : existing.trialEndsAt,
          currentPeriodStart: data.currentPeriodStart ?? existing.currentPeriodStart,
          currentPeriodEnd: data.currentPeriodEnd ?? existing.currentPeriodEnd,
          cancelledAt: data.cancelledAt !== undefined ? data.cancelledAt : existing.cancelledAt,
          previousPlanId:
            data.previousPlanId !== undefined ? data.previousPlanId : existing.previousPlanId,
          createdAt: existing.createdAt,
          updatedAt: new Date(),
        };
      })
      .catch((err: unknown) => rethrowBillingConflict(err));
  }

  findSubscriptionById(id: string): Promise<SubscriptionEntity | null> {
    return this.subscriptions.get(id, { platformAdmin: true });
  }

  async findActiveSubscription(tenantId: string): Promise<SubscriptionEntity | null> {
    const subs = await this.subscriptions.byTenant(tenantId);
    return (
      subs.find((s) => s.status === 'active' || s.status === 'trial' || s.status === 'suspended') ??
      null
    );
  }

  findSubscriptionsByTenant(tenantId: string): Promise<SubscriptionEntity[]> {
    return this.subscriptions.byTenant(tenantId);
  }

  async listSubscriptionsByStatus(
    statuses: SubscriptionEntity['status'][],
    planId?: string,
  ): Promise<SubscriptionEntity[]> {
    const all = await this.subscriptions.all({ platformAdmin: true });
    return all.filter(
      (s) => statuses.includes(s.status) && (planId === undefined || s.planId === planId),
    );
  }

  // ─── Entitlements ────────────────────────────────────────────────────────

  private entitlementKey(tenantId: string, featureKey: string): string {
    return `${tenantId}:${featureKey}`;
  }

  async upsertEntitlements(
    entitlements: Omit<EntitlementEntity, 'createdAt' | 'updatedAt'>[],
  ): Promise<EntitlementEntity[]> {
    const now = new Date();
    const results: EntitlementEntity[] = [];
    for (const data of entitlements) {
      const key = this.entitlementKey(data.tenantId, data.featureKey);
      const existing = await this.entitlements.get(key, { tenantId: data.tenantId });
      const entity: EntitlementEntity = existing
        ? {
            ...existing,
            subscriptionId: data.subscriptionId,
            enabled: data.enabled,
            quotaLimit: data.quotaLimit,
            updatedAt: now,
          }
        : { ...data, createdAt: now, updatedAt: now };
      results.push(await this.entitlements.put(key, entity, entity.tenantId));
    }
    return results;
  }

  findEntitlementsByTenant(tenantId: string): Promise<EntitlementEntity[]> {
    return this.entitlements.byTenant(tenantId);
  }

  findEntitlement(tenantId: string, featureKey: string): Promise<EntitlementEntity | null> {
    return this.entitlements.get(this.entitlementKey(tenantId, featureKey), { tenantId });
  }

  async deleteEntitlementsByTenant(tenantId: string): Promise<void> {
    const rows = await this.entitlements.where({ tenantId } as Partial<EntitlementEntity>, null);
    for (const row of rows) {
      await this.entitlements.delete(this.entitlementKey(row.tenantId, row.featureKey), {
        tenantId: row.tenantId,
      });
    }
  }

  async pruneEntitlements(tenantId: string, keepFeatureKeys: readonly string[]): Promise<void> {
    const keep = new Set(keepFeatureKeys);
    const rows = await this.entitlements.byTenant(tenantId);
    for (const row of rows) {
      if (keep.has(row.featureKey)) continue;
      await this.entitlements.delete(this.entitlementKey(row.tenantId, row.featureKey), {
        tenantId: row.tenantId,
      });
    }
  }
  async deleteEntitlementsBySubscription(subscriptionId: string): Promise<void> {
    const rows = await this.entitlements.where(
      { subscriptionId } as Partial<EntitlementEntity>,
      null,
    );
    for (const row of rows) {
      await this.entitlements.delete(this.entitlementKey(row.tenantId, row.featureKey), {
        tenantId: row.tenantId,
      });
    }
  }

  // ─── Usage ───────────────────────────────────────────────────────────────

  async getOrCreateUsage(
    tenantId: string,
    subscriptionId: string,
    metric: string,
    periodStart: Date,
    periodEnd: Date,
  ): Promise<UsageEntity> {
    const rows = await this.usage.byTenant(tenantId);
    const existing = rows.find(
      (u) =>
        u.metric === metric &&
        u.periodStart.getTime() === periodStart.getTime() &&
        u.periodEnd.getTime() === periodEnd.getTime(),
    );
    if (existing) return existing;
    const now = new Date();
    const entity: UsageEntity = {
      id: crypto.randomUUID(),
      tenantId,
      subscriptionId,
      metric,
      used: 0,
      periodStart,
      periodEnd,
      createdAt: now,
      updatedAt: now,
    };
    try {
      return await this.usage.insertIfAbsent(entity.id, entity, tenantId);
    } catch (err) {
      // PRC-M184: a concurrent first request created the period's counter; use it.
      if (!isUniqueConflict(err, USAGE_PERIOD_UIDX)) throw err;
      const winner = (await this.usage.byTenant(tenantId)).find(
        (u) =>
          u.metric === metric &&
          u.periodStart.getTime() === periodStart.getTime() &&
          u.periodEnd.getTime() === periodEnd.getTime(),
      );
      if (!winner) throw err;
      return winner;
    }
  }

  async incrementUsage(id: string, increment: number): Promise<UsageEntity> {
    // PRC-M184: locked read-modify-write; concurrent increments never lose an update.
    const updated = await this.usage.mutate(id, { platformAdmin: true }, (existing) => ({
      ...existing,
      used: existing.used + increment,
      updatedAt: new Date(),
    }));
    if (!updated) throw new Error(`Usage record with id '${id}' not found`);
    return updated;
  }

  async incrementUsageWithin(
    id: string,
    increment: number,
    limit: number,
  ): Promise<UsageIncrementResult> {
    let allowed = true;
    // PRC-M184: the quota check and the write happen under one row lock.
    const usage = await this.usage.mutate(id, { platformAdmin: true }, (existing) => {
      if (existing.used + increment > limit) {
        allowed = false;
        return existing;
      }
      return { ...existing, used: existing.used + increment, updatedAt: new Date() };
    });
    if (!usage) throw new Error(`Usage record with id '${id}' not found`);
    return { allowed, usage };
  }

  async getUsage(
    tenantId: string,
    metric: string,
    periodStart: Date,
    periodEnd: Date,
  ): Promise<UsageEntity | null> {
    const rows = await this.usage.byTenant(tenantId);
    return (
      rows.find(
        (u) =>
          u.metric === metric &&
          u.periodStart.getTime() >= periodStart.getTime() &&
          u.periodEnd.getTime() <= periodEnd.getTime(),
      ) ?? null
    );
  }

  async getUsageByTenant(
    tenantId: string,
    periodStart: Date,
    periodEnd: Date,
  ): Promise<UsageEntity[]> {
    const rows = await this.usage.byTenant(tenantId);
    return rows.filter(
      (u) =>
        u.periodStart.getTime() >= periodStart.getTime() &&
        u.periodEnd.getTime() <= periodEnd.getTime(),
    );
  }
}
