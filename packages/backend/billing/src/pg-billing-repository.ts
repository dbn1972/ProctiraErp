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

/** PRC-L086: plan properties stored as JSON numbers (ordered numerically). */
const NUMERIC_PLAN_KEYS = new Set(['sortOrder', 'priceMonthly', 'priceYearly', 'trialDays']);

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
    // PRC-L086: case-insensitive lookup in SQL (one row), not a full collection scan.
    const { rows } = await this.plans.find({ platform: true }, { iequals: { name } }, { limit: 1 });
    return rows[0] ?? null;
  }

  async listPlans(
    filter: PlanFilter,
    pagination: PaginationOptions,
  ): Promise<PaginatedResult<PlanEntity>> {
    // PRC-L086: filter, sort and page in SQL; same semantics as the in-memory repository
    // (nulls last in both directions, ties in creation order).
    const sortBy = pagination.sortBy ?? 'sortOrder';
    const { rows, total: totalItems } = await this.plans.find(
      { platform: true },
      {
        equals: {
          ...(filter.tier ? { tier: filter.tier } : {}),
          ...(filter.status ? { status: filter.status } : {}),
        },
        ...(filter.search
          ? { containsAny: { keys: ['name', 'description'], term: filter.search } }
          : {}),
      },
      {
        orderBy: {
          key: sortBy,
          numeric: NUMERIC_PLAN_KEYS.has(sortBy),
          direction: pagination.sortOrder ?? 'asc',
        },
        limit: pagination.pageSize,
        offset: (pagination.page - 1) * pagination.pageSize,
      },
    );
    return {
      data: rows,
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
    // PRC-L086: status filter in SQL (first in creation order, as before).
    const { rows } = await this.subscriptions.find(
      { tenantId },
      { in: { status: ['active', 'trial', 'suspended'] } },
      { limit: 1 },
    );
    return rows[0] ?? null;
  }

  findSubscriptionsByTenant(tenantId: string): Promise<SubscriptionEntity[]> {
    return this.subscriptions.byTenant(tenantId);
  }

  async listSubscriptionsByStatus(
    statuses: SubscriptionEntity['status'][],
    planId?: string,
  ): Promise<SubscriptionEntity[]> {
    if (statuses.length === 0) return [];
    const { rows } = await this.subscriptions.find(
      { platformAdmin: true },
      { in: { status: statuses }, equals: planId === undefined ? {} : { planId } },
    );
    return rows;
  }

  // ─── Entitlements ────────────────────────────────────────────────────────

  private entitlementKey(tenantId: string, featureKey: string): string {
    return `${tenantId}:${featureKey}`;
  }

  async upsertEntitlements(
    entitlements: Omit<EntitlementEntity, 'createdAt' | 'updatedAt'>[],
  ): Promise<EntitlementEntity[]> {
    // PRC-L086: one read and one transaction per tenant instead of a get + put
    // transaction per entitlement.
    const now = new Date();
    const results: EntitlementEntity[] = [];
    const byTenant = new Map<string, Omit<EntitlementEntity, 'createdAt' | 'updatedAt'>[]>();
    for (const data of entitlements) {
      byTenant.set(data.tenantId, [...(byTenant.get(data.tenantId) ?? []), data]);
    }
    for (const [tenantId, rows] of byTenant) {
      const existing = new Map(
        (
          await this.entitlements.find(
            { tenantId },
            { in: { featureKey: rows.map((r) => r.featureKey) } },
          )
        ).rows.map((e) => [e.featureKey, e]),
      );
      const items = rows.map((data) => {
        const prior = existing.get(data.featureKey);
        const entity: EntitlementEntity = prior
          ? {
              ...prior,
              subscriptionId: data.subscriptionId,
              enabled: data.enabled,
              quotaLimit: data.quotaLimit,
              updatedAt: now,
            }
          : { ...data, createdAt: now, updatedAt: now };
        return { id: this.entitlementKey(tenantId, data.featureKey), data: entity };
      });
      results.push(...(await this.entitlements.putMany(items, tenantId)));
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
    // PRC-L086: one DELETE statement (one transaction).
    await this.entitlements.deleteWhere({ tenantId }, {});
  }

  async pruneEntitlements(tenantId: string, keepFeatureKeys: readonly string[]): Promise<void> {
    await this.entitlements.deleteWhere(
      { tenantId },
      keepFeatureKeys.length > 0 ? { notIn: { featureKey: keepFeatureKeys } } : {},
    );
  }
  async deleteEntitlementsBySubscription(subscriptionId: string): Promise<void> {
    // Platform-admin path (no tenant in the signature), as before.
    await this.entitlements.deleteWhere({ platformAdmin: true }, { equals: { subscriptionId } });
  }

  // ─── Usage ───────────────────────────────────────────────────────────────

  async getOrCreateUsage(
    tenantId: string,
    subscriptionId: string,
    metric: string,
    periodStart: Date,
    periodEnd: Date,
  ): Promise<UsageEntity> {
    const existing = await this.findUsageCounter(tenantId, metric, periodStart, periodEnd);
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
      const winner = await this.findUsageCounter(tenantId, metric, periodStart, periodEnd);
      if (!winner) throw err;
      return winner;
    }
  }

  /** PRC-L086: the period's counter by its db/sql/370 key, looked up in SQL. */
  private async findUsageCounter(
    tenantId: string,
    metric: string,
    periodStart: Date,
    periodEnd: Date,
  ): Promise<UsageEntity | null> {
    const { rows } = await this.usage.find(
      { tenantId },
      {
        equals: {
          metric,
          periodStart: periodStart.toISOString(),
          periodEnd: periodEnd.toISOString(),
        },
      },
      { limit: 1 },
    );
    return rows[0] ?? null;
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
    const { rows } = await this.usage.find(
      { tenantId },
      {
        equals: { metric },
        timeGte: { periodStart },
        timeLte: { periodEnd },
      },
      { limit: 1 },
    );
    return rows[0] ?? null;
  }

  async getUsageByTenant(
    tenantId: string,
    periodStart: Date,
    periodEnd: Date,
  ): Promise<UsageEntity[]> {
    const { rows } = await this.usage.find(
      { tenantId },
      { timeGte: { periodStart }, timeLte: { periodEnd } },
    );
    return rows;
  }
}
