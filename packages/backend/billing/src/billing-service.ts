/**
 * Billing Service
 *
 * Business logic for plan management, subscription lifecycle,
 * entitlement checking, and usage tracking.
 *
 * Key invariants:
 * - A tenant can have at most one active/trial subscription
 * - Plan upgrades/downgrades never silently lose data
 * - Entitlements are derived from the active subscription's plan
 * - Usage is tracked per metric per billing period
 *
 * Charter: Section 10 (Subscription, Entitlements, Feature Control)
 */
import {
  ConflictError,
  NotFoundError,
  BusinessRuleError,
  DEFAULT_CURRENCY,
  assertIso4217Code,
} from '@proctira/common';
import type { PaginationOptions, PaginatedResult } from '@proctira/common';
import { v4 as uuidv4 } from 'uuid';

import type {
  PlanEntity,
  SubscriptionEntity,
  EntitlementEntity,
  PlanFilter,
  BillingRepository,
} from './billing-repository.js';
import type {
  CreatePlanInput,
  UpdatePlanInput,
  CreateSubscriptionInput,
  ChangePlanInput,
  EntitlementResponse,
  QuotaResult,
  UsageResponse,
  DowngradeResult,
} from './schemas.js';

/**
 * PRC-H044: tenant-facing entitlement summary for `GET /billing/me/entitlements`.
 * Fails closed — `subscribed: false` with empty feature/quota lists means the
 * client must deny quota-limited and premium features by default.
 */
export interface TenantEntitlementsSummary {
  /** True only when the tenant has an active (non-suspended, non-lapsed) subscription. */
  subscribed: boolean;
  /** Lifecycle status: 'none' when unsubscribed, 'trial_expired' for a lapsed trial. */
  status: SubscriptionEntity['status'] | 'none' | 'trial_expired';
  /** Current plan id when subscribed. */
  planId?: string;
  /** ISO timestamp of the current period end when subscribed. */
  currentPeriodEnd?: string;
  /** Feature flags effective for the tenant. */
  features: Array<{ featureKey: string; enabled: boolean }>;
  /** Quota metrics with usage; limit -1 means unlimited. */
  quotas: Array<{ metric: string; used: number; limit: number; remaining: number }>;
}

/** W1-DATA-09: plan prices are integer minor units (cents), never floats. */
function assertIntegerCentsPrice(label: string, value: number | null | undefined): void {
  if (value == null) return;
  if (!Number.isInteger(value) || value < 0 || !Number.isSafeInteger(value)) {
    throw new BusinessRuleError(`${label} must be a non-negative safe integer (cents)`);
  }
}

/** Days in a UTC calendar month (month is 0-based). */
function daysInUtcMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
}

/**
 * PRC-M185: add calendar months with end-of-month clamping (31 Jan + 1 → 28/29 Feb, never
 * 3 Mar). `anchorDay` keeps the original billing day across short months (28 Feb → 31 Mar).
 */
export function addMonthsClamped(date: Date, months: number, anchorDay = date.getUTCDate()): Date {
  const total = date.getUTCMonth() + months;
  const year = date.getUTCFullYear() + Math.floor(total / 12);
  const month = ((total % 12) + 12) % 12;
  const day = Math.min(anchorDay, daysInUtcMonth(year, month));
  return new Date(
    Date.UTC(
      year,
      month,
      day,
      date.getUTCHours(),
      date.getUTCMinutes(),
      date.getUTCSeconds(),
      date.getUTCMilliseconds(),
    ),
  );
}

/** Safety bound when catching up on long-idle subscriptions (100 years of monthly periods). */
const MAX_PERIOD_CATCH_UP = 1200;

/**
 * Service handling billing business logic.
 */
/** A suspended subscription whose trial window has passed (PRC-M185 trial lapse). */
function isLapsedTrial(sub: SubscriptionEntity, now: Date = new Date()): boolean {
  if (sub.status !== 'suspended' || !sub.trialEndsAt) return false;
  return new Date(sub.trialEndsAt).getTime() <= now.getTime();
}

function timeOf(value: Date | string | null | undefined): number | null {
  return value == null ? null : new Date(value).getTime();
}

export class BillingService {
  constructor(private readonly repository: BillingRepository) {}

  // ─── Plan Management ─────────────────────────────────────────────────────

  /**
   * Create a new billing plan.
   *
   * Validates:
   * - Plan name is unique
   * - Features and quotas are well-formed
   *
   * @throws ConflictError if name already exists
   */
  async createPlan(input: CreatePlanInput): Promise<PlanEntity> {
    const existingByName = await this.repository.findPlanByName(input.name);
    if (existingByName) {
      throw new ConflictError(`Plan with name '${input.name}' already exists`);
    }

    assertIntegerCentsPrice('priceMonthly', input.priceMonthly);
    assertIntegerCentsPrice('priceYearly', input.priceYearly);

    // PRC-L087 / Decision D1: default to INR, validate an explicit ISO-4217 code.
    const currency = input.currency ? assertIso4217Code(input.currency) : DEFAULT_CURRENCY;

    const plan: Omit<PlanEntity, 'createdAt' | 'updatedAt'> = {
      id: uuidv4(),
      name: input.name,
      description: input.description ?? null,
      tier: input.tier,
      status: 'draft',
      features: input.features,
      quotas: input.quotas,
      priceMonthly: input.priceMonthly ?? null,
      priceYearly: input.priceYearly ?? null,
      currency,
      trialDays: input.trialDays ?? 0,
      sortOrder: input.sortOrder ?? 0,
    };

    return this.repository.createPlan(plan);
  }

  /**
   * Update an existing plan.
   *
   * @throws NotFoundError if plan not found
   * @throws ConflictError if name conflicts with another plan
   * @throws BusinessRuleError if trying to modify an archived plan
   */
  async updatePlan(id: string, input: UpdatePlanInput): Promise<PlanEntity> {
    const existing = await this.repository.findPlanById(id);
    if (!existing) {
      throw new NotFoundError(`Plan with id '${id}' not found`);
    }

    if (existing.status === 'archived') {
      throw new BusinessRuleError('Cannot modify an archived plan');
    }

    if (input.name && input.name !== existing.name) {
      const existingByName = await this.repository.findPlanByName(input.name);
      if (existingByName && existingByName.id !== id) {
        throw new ConflictError(`Plan with name '${input.name}' already exists`);
      }
    }

    assertIntegerCentsPrice('priceMonthly', input.priceMonthly);
    assertIntegerCentsPrice('priceYearly', input.priceYearly);

    const updateData: Partial<PlanEntity> = {};
    if (input.name !== undefined) updateData.name = input.name;
    if (input.description !== undefined) updateData.description = input.description;
    if (input.features !== undefined) updateData.features = input.features;
    if (input.quotas !== undefined) updateData.quotas = input.quotas;
    if (input.priceMonthly !== undefined) updateData.priceMonthly = input.priceMonthly;
    if (input.priceYearly !== undefined) updateData.priceYearly = input.priceYearly;
    // PRC-L087 / Decision D1: validate a provided currency before persisting it.
    if (input.currency !== undefined) updateData.currency = assertIso4217Code(input.currency);
    if (input.trialDays !== undefined) updateData.trialDays = input.trialDays;
    if (input.sortOrder !== undefined) updateData.sortOrder = input.sortOrder;
    if (input.status !== undefined) updateData.status = input.status;

    const updated = await this.repository.updatePlan(id, updateData);
    if (!updated) {
      throw new NotFoundError(`Plan with id '${id}' not found`);
    }

    // PRC-M186: feature/quota edits reach existing subscribers (added keys granted, removed
    // keys revoked, lowered limits enforced).
    if (input.features !== undefined || input.quotas !== undefined) {
      const subscribers = await this.repository.listSubscriptionsByStatus(
        ['active', 'trial', 'suspended'],
        id,
      );
      for (const sub of subscribers) {
        await this.provisionEntitlements(sub.tenantId, sub.id, updated);
      }
    }

    return updated;
  }

  /**
   * Get a single plan by ID.
   *
   * @throws NotFoundError if plan not found
   */
  async getPlanById(id: string): Promise<PlanEntity> {
    const plan = await this.repository.findPlanById(id);
    if (!plan) {
      throw new NotFoundError(`Plan with id '${id}' not found`);
    }
    return plan;
  }

  /**
   * List plans with pagination and filtering.
   */
  async listPlans(
    filter: PlanFilter,
    pagination: PaginationOptions,
  ): Promise<PaginatedResult<PlanEntity>> {
    return this.repository.listPlans(filter, pagination);
  }

  // ─── Subscription Lifecycle ──────────────────────────────────────────────

  /**
   * Subscribe a tenant to a plan.
   *
   * If the plan has trial days and startTrial is true, the subscription
   * starts in 'trial' status. Otherwise it starts as 'active'.
   *
   * @throws NotFoundError if plan not found
   * @throws BusinessRuleError if plan is not active
   * @throws ConflictError if tenant already has an active subscription
   */
  async subscribeTenant(input: CreateSubscriptionInput): Promise<SubscriptionEntity> {
    const plan = await this.repository.findPlanById(input.planId);
    if (!plan) {
      throw new NotFoundError(`Plan with id '${input.planId}' not found`);
    }

    if (plan.status !== 'active') {
      throw new BusinessRuleError('Can only subscribe to active plans');
    }

    const existingSubscription = await this.repository.findActiveSubscription(input.tenantId);
    if (existingSubscription) {
      throw new ConflictError(
        'Tenant already has an active subscription. Use upgrade/downgrade to change plans.',
      );
    }

    const now = new Date();
    const periodEnd = addMonthsClamped(now, 1);

    const startTrial = input.startTrial && plan.trialDays > 0;
    let trialEndsAt: Date | null = null;
    if (startTrial) {
      trialEndsAt = new Date(now);
      trialEndsAt.setDate(trialEndsAt.getDate() + plan.trialDays);
    }

    const subscription = await this.repository.createSubscription({
      id: uuidv4(),
      tenantId: input.tenantId,
      planId: input.planId,
      status: startTrial ? 'trial' : 'active',
      trialEndsAt,
      currentPeriodStart: now,
      currentPeriodEnd: periodEnd,
      cancelledAt: null,
      previousPlanId: null,
    });

    // Provision entitlements from the plan
    await this.provisionEntitlements(input.tenantId, subscription.id, plan);

    return subscription;
  }

  /**
   * Activate a subscription (e.g., after trial ends and payment confirmed).
   *
   * @throws NotFoundError if subscription not found
   * @throws BusinessRuleError if subscription is not in trial status
   */
  async activateSubscription(subscriptionId: string): Promise<SubscriptionEntity> {
    const subscription = await this.repository.findSubscriptionById(subscriptionId);
    if (!subscription) {
      throw new NotFoundError(`Subscription with id '${subscriptionId}' not found`);
    }

    // PRC-M185 review #2: a trial the lifecycle suspended on expiry can still convert to paid.
    if (subscription.status !== 'trial' && !isLapsedTrial(subscription)) {
      throw new BusinessRuleError('Only trial subscriptions can be activated');
    }

    // PRC-M184: compare-and-set on the status this decision was made from.
    const updated = await this.repository.updateSubscription(
      subscriptionId,
      { status: 'active', trialEndsAt: null },
      { status: subscription.status },
    );

    return updated!;
  }

  /**
   * Suspend a subscription (e.g., for non-payment).
   *
   * @throws NotFoundError if subscription not found
   * @throws BusinessRuleError if subscription is not active or trial
   */
  async suspendSubscription(subscriptionId: string): Promise<SubscriptionEntity> {
    const subscription = await this.repository.findSubscriptionById(subscriptionId);
    if (!subscription) {
      throw new NotFoundError(`Subscription with id '${subscriptionId}' not found`);
    }

    if (subscription.status !== 'active' && subscription.status !== 'trial') {
      throw new BusinessRuleError('Only active or trial subscriptions can be suspended');
    }

    const updated = await this.repository.updateSubscription(
      subscriptionId,
      { status: 'suspended' },
      { status: subscription.status },
    );

    return updated!;
  }

  /**
   * Cancel a subscription.
   *
   * @throws NotFoundError if subscription not found
   * @throws BusinessRuleError if subscription is already cancelled
   */
  async cancelSubscription(subscriptionId: string): Promise<SubscriptionEntity> {
    const subscription = await this.repository.findSubscriptionById(subscriptionId);
    if (!subscription) {
      throw new NotFoundError(`Subscription with id '${subscriptionId}' not found`);
    }

    if (subscription.status === 'cancelled') {
      throw new BusinessRuleError('Subscription is already cancelled');
    }

    const updated = await this.repository.updateSubscription(
      subscriptionId,
      { status: 'cancelled', cancelledAt: new Date() },
      { status: subscription.status },
    );
    // PRC-M186: a cancelled subscription grants nothing.
    await this.repository.deleteEntitlementsBySubscription(subscriptionId);
    return updated!;
  }

  /**
   * Reactivate a suspended subscription.
   *
   * @throws NotFoundError if subscription not found
   * @throws BusinessRuleError if subscription is not suspended
   */
  async reactivateSubscription(subscriptionId: string): Promise<SubscriptionEntity> {
    const subscription = await this.repository.findSubscriptionById(subscriptionId);
    if (!subscription) {
      throw new NotFoundError(`Subscription with id '${subscriptionId}' not found`);
    }

    if (subscription.status !== 'suspended') {
      throw new BusinessRuleError('Only suspended subscriptions can be reactivated');
    }

    const updated = await this.repository.updateSubscription(
      subscriptionId,
      {
        status: 'active',
        // A reactivated lapsed trial is a paid subscription now; don't keep reporting the trial.
        ...(isLapsedTrial(subscription) ? { trialEndsAt: null } : {}),
      },
      { status: subscription.status },
    );

    return updated!;
  }

  /**
   * Get a subscription by ID.
   *
   * @throws NotFoundError if subscription not found
   */
  async getSubscription(subscriptionId: string): Promise<SubscriptionEntity> {
    const subscription = await this.repository.findSubscriptionById(subscriptionId);
    if (!subscription) {
      throw new NotFoundError(`Subscription with id '${subscriptionId}' not found`);
    }
    return subscription;
  }

  /**
   * Get the active subscription for a tenant.
   *
   * @throws NotFoundError if no active subscription found
   */
  async getActiveSubscription(tenantId: string): Promise<SubscriptionEntity> {
    const subscription = await this.repository.findActiveSubscription(tenantId);
    if (!subscription) {
      throw new NotFoundError(`No active subscription found for tenant '${tenantId}'`);
    }
    return subscription;
  }

  // ─── Plan Changes (Upgrade/Downgrade) ────────────────────────────────────

  /**
   * Upgrade a tenant's plan.
   *
   * Upgrades are immediate. Entitlements are re-provisioned from the new plan.
   *
   * @throws NotFoundError if tenant has no active subscription or plan not found
   * @throws BusinessRuleError if new plan is not a higher tier
   */
  /**
   * PRC-L085: resolve the subscription a change-plan request targets.
   *
   * When the caller supplies the subscription id from the URL, that exact
   * subscription must exist, belong to the tenant, be active/trial, and be the
   * tenant's current active subscription — otherwise a {@link ConflictError}
   * (409) is raised so the request can never silently act on a different
   * subscription than the one addressed. When no id is supplied the tenant's
   * current active subscription is used (legacy callers).
   */
  private async resolveChangePlanSubscription(
    tenantId: string,
    expectedSubscriptionId?: string,
  ): Promise<SubscriptionEntity> {
    const active = await this.repository.findActiveSubscription(tenantId);

    if (expectedSubscriptionId) {
      const addressed = await this.repository.findSubscriptionById(expectedSubscriptionId);
      if (!addressed || addressed.tenantId !== tenantId) {
        throw new ConflictError(
          `Subscription '${expectedSubscriptionId}' is not the tenant's current active subscription`,
        );
      }
      if (addressed.status !== 'active' && addressed.status !== 'trial') {
        throw new ConflictError(
          `Subscription is '${addressed.status}'; only active or trial subscriptions can change plan`,
        );
      }
      if (!active || active.id !== addressed.id) {
        throw new ConflictError(
          `Subscription '${expectedSubscriptionId}' is not the tenant's current active subscription`,
        );
      }
      return addressed;
    }

    if (!active) {
      throw new NotFoundError(`No active subscription found for tenant '${tenantId}'`);
    }
    if (active.status !== 'active' && active.status !== 'trial') {
      throw new ConflictError(
        `Subscription is '${active.status}'; only active or trial subscriptions can change plan`,
      );
    }
    return active;
  }

  async upgradePlan(
    tenantId: string,
    input: ChangePlanInput,
    expectedSubscriptionId?: string,
  ): Promise<SubscriptionEntity> {
    // PRC-L085: resolve/validate the addressed subscription before any work.
    const subscription = await this.resolveChangePlanSubscription(tenantId, expectedSubscriptionId);

    const currentPlan = await this.repository.findPlanById(subscription.planId);
    const newPlan = await this.repository.findPlanById(input.newPlanId);

    if (!newPlan) {
      throw new NotFoundError(`Plan with id '${input.newPlanId}' not found`);
    }

    if (newPlan.status !== 'active') {
      throw new BusinessRuleError('Can only upgrade to active plans');
    }

    if (currentPlan && this.getTierRank(newPlan.tier) <= this.getTierRank(currentPlan.tier)) {
      throw new BusinessRuleError(
        'Upgrade requires a higher tier plan. Use downgrade for lower tier plans.',
      );
    }

    const previousPlanId = subscription.planId;

    // PRC-M184: compare-and-set on the plan and status the tier check was made against,
    // so two concurrent plan changes cannot both apply (and previousPlanId stays true).
    const updated = await this.repository.updateSubscription(
      subscription.id,
      { planId: input.newPlanId, previousPlanId },
      { planId: subscription.planId, status: subscription.status },
    );

    // Re-provision entitlements from the new plan
    await this.provisionEntitlements(tenantId, subscription.id, newPlan);

    return updated!;
  }

  /**
   * Downgrade a tenant's plan.
   *
   * Downgrades include warnings about data that may exceed new plan limits.
   * Data is NEVER silently lost — warnings are returned to the caller.
   *
   * @throws NotFoundError if tenant has no active subscription or plan not found
   * @throws BusinessRuleError if new plan is not a lower tier
   */
  async downgradePlan(
    tenantId: string,
    input: ChangePlanInput,
    expectedSubscriptionId?: string,
  ): Promise<DowngradeResult> {
    // PRC-L085: resolve/validate the addressed subscription (see upgradePlan).
    const subscription = await this.resolveChangePlanSubscription(tenantId, expectedSubscriptionId);

    const currentPlan = await this.repository.findPlanById(subscription.planId);
    const newPlan = await this.repository.findPlanById(input.newPlanId);

    if (!newPlan) {
      throw new NotFoundError(`Plan with id '${input.newPlanId}' not found`);
    }

    if (newPlan.status !== 'active') {
      throw new BusinessRuleError('Can only downgrade to active plans');
    }

    if (currentPlan && this.getTierRank(newPlan.tier) >= this.getTierRank(currentPlan.tier)) {
      throw new BusinessRuleError(
        'Downgrade requires a lower tier plan. Use upgrade for higher tier plans.',
      );
    }

    // Check for data that would exceed new plan limits
    const warnings: DowngradeResult['warnings'] = [];
    const usageRecords = await this.repository.getUsageByTenant(
      tenantId,
      subscription.currentPeriodStart,
      subscription.currentPeriodEnd,
    );

    for (const newQuota of newPlan.quotas) {
      if (newQuota.limit === -1) continue; // Unlimited, no concern

      const usageRecord = usageRecords.find((u) => u.metric === newQuota.metric);
      if (usageRecord && usageRecord.used > newQuota.limit) {
        warnings.push({
          metric: newQuota.metric,
          currentUsage: usageRecord.used,
          newLimit: newQuota.limit,
          message: `Current usage (${usageRecord.used}) exceeds new plan limit (${newQuota.limit}) for '${newQuota.metric}'. Existing data will be preserved but new additions may be blocked.`,
        });
      }
    }

    const previousPlanId = subscription.planId;

    // PRC-M184: compare-and-set on the plan and status the tier check was made against,
    // so two concurrent plan changes cannot both apply (and previousPlanId stays true).
    const updated = await this.repository.updateSubscription(
      subscription.id,
      { planId: input.newPlanId, previousPlanId },
      { planId: subscription.planId, status: subscription.status },
    );

    // Re-provision entitlements from the new plan
    await this.provisionEntitlements(tenantId, subscription.id, newPlan);

    return {
      subscription: this.formatSubscriptionResponse(updated!, newPlan.name),
      warnings,
    };
  }

  // ─── Entitlement Checking ────────────────────────────────────────────────

  /**
   * Check if a tenant is entitled to a feature.
   *
   * Checks both feature flags and quota-based entitlements.
   */
  async checkEntitlement(tenantId: string, feature: string): Promise<EntitlementResponse> {
    const found = await this.repository.findActiveSubscription(tenantId);
    if (!found) {
      return {
        allowed: false,
        reason: 'No active subscription',
      };
    }
    // PRC-M185: a lapsed trial is not entitled; usage is read for the current period.
    const subscription = await this.refreshLifecycle(found);
    // Review #9: keyed off trialEndsAt, so the reason survives the persisted suspension.
    if (isLapsedTrial(subscription)) {
      return { allowed: false, reason: 'Trial has expired' };
    }

    // Check if subscription is suspended
    if (subscription.status === 'suspended') {
      return {
        allowed: false,
        reason: 'Subscription is suspended',
      };
    }

    const entitlement = await this.currentEntitlement(tenantId, subscription.id, feature);
    if (!entitlement) {
      return {
        allowed: false,
        reason: `Feature '${feature}' is not included in the current plan`,
      };
    }

    if (!entitlement.enabled) {
      return {
        allowed: false,
        reason: `Feature '${feature}' is disabled in the current plan`,
        featureFlag: false,
      };
    }

    // If it's a quota-based entitlement, check usage
    if (entitlement.quotaLimit !== null) {
      const usage = await this.repository.getUsage(
        tenantId,
        feature,
        subscription.currentPeriodStart,
        subscription.currentPeriodEnd,
      );

      const used = usage?.used ?? 0;
      const limit = entitlement.quotaLimit;

      if (limit !== -1 && used >= limit) {
        return {
          allowed: false,
          reason: `Quota exceeded for '${feature}' (${used}/${limit})`,
          quota: { used, limit },
        };
      }

      return {
        allowed: true,
        quota: { used, limit },
      };
    }

    return {
      allowed: true,
      featureFlag: true,
    };
  }

  /**
   * PRC-H044: tenant-facing read of its own entitlements for
   * `GET /billing/me/entitlements`.
   *
   * Fails closed: a tenant with no active subscription (no plan assigned) is
   * reported as not subscribed with an empty feature/quota set, so the client
   * must treat quota-limited and premium features as denied by default.
   */
  async getTenantEntitlements(tenantId: string): Promise<TenantEntitlementsSummary> {
    const found = await this.repository.findActiveSubscription(tenantId);
    if (!found) {
      return { subscribed: false, status: 'none', features: [], quotas: [] };
    }
    const subscription = await this.refreshLifecycle(found);
    const lapsed = isLapsedTrial(subscription);
    const active = !lapsed && subscription.status !== 'suspended';
    const entitlements = (await this.repository.findEntitlementsByTenant(tenantId)).filter(
      (e) => e.subscriptionId === subscription.id,
    );

    const usageByMetric = new Map<string, number>();
    try {
      const usageRecords = await this.repository.getUsageByTenant(
        tenantId,
        subscription.currentPeriodStart,
        subscription.currentPeriodEnd,
      );
      for (const record of usageRecords) usageByMetric.set(record.metric, record.used);
    } catch {
      // Usage read is best-effort; absence of usage never grants extra access.
    }

    const features: TenantEntitlementsSummary['features'] = [];
    const quotas: TenantEntitlementsSummary['quotas'] = [];
    for (const entitlement of entitlements) {
      if (entitlement.quotaLimit === null) {
        // Feature flags are only effective while the subscription is active.
        features.push({
          featureKey: entitlement.featureKey,
          enabled: active && entitlement.enabled,
        });
      } else {
        const used = usageByMetric.get(entitlement.featureKey) ?? 0;
        const limit = entitlement.quotaLimit;
        const remaining = limit === -1 ? -1 : Math.max(0, limit - used);
        quotas.push({ metric: entitlement.featureKey, used, limit, remaining });
      }
    }

    return {
      subscribed: active,
      status: lapsed ? 'trial_expired' : subscription.status,
      planId: subscription.planId,
      currentPeriodEnd: subscription.currentPeriodEnd.toISOString(),
      features,
      quotas,
    };
  }

  // ─── Usage Tracking ──────────────────────────────────────────────────────

  /**
   * Record usage for a metric and enforce quota.
   *
   * @throws NotFoundError if tenant has no active subscription
   * @returns QuotaResult indicating whether the increment was allowed
   */
  async enforceQuota(tenantId: string, metric: string, increment: number): Promise<QuotaResult> {
    const found = await this.repository.findActiveSubscription(tenantId);
    if (!found) {
      return {
        allowed: false,
        used: 0,
        limit: 0,
        remaining: 0,
        reason: 'No active subscription',
      };
    }
    // PRC-M185: usage accrues against the current (rolled) period; suspended/expired trials
    // cannot consume quota.
    const subscription = await this.refreshLifecycle(found);
    if (subscription.status === 'suspended') {
      return {
        allowed: false,
        used: 0,
        limit: 0,
        remaining: 0,
        reason: isLapsedTrial(subscription) ? 'Trial has expired' : 'Subscription is suspended',
      };
    }

    // Find the quota limit for this metric (only rows owned by the current subscription)
    const entitlement = await this.currentEntitlement(tenantId, subscription.id, metric);
    const limit = entitlement?.quotaLimit ?? 0;

    // Get or create usage record for current period
    const usage = await this.repository.getOrCreateUsage(
      tenantId,
      subscription.id,
      metric,
      subscription.currentPeriodStart,
      subscription.currentPeriodEnd,
    );

    // Unlimited quota
    if (limit === -1) {
      const updated = await this.repository.incrementUsage(usage.id, increment);
      return {
        allowed: true,
        used: updated.used,
        limit: -1,
        remaining: -1,
      };
    }

    // PRC-M184: check and increment under one row lock, so concurrent requests cannot
    // together push usage past the limit.
    const result = await this.repository.incrementUsageWithin(usage.id, increment, limit);
    if (!result.allowed) {
      return {
        allowed: false,
        used: result.usage.used,
        limit,
        remaining: Math.max(0, limit - result.usage.used),
        reason: `Quota would be exceeded: ${result.usage.used + increment} > ${limit}`,
      };
    }
    return {
      allowed: true,
      used: result.usage.used,
      limit,
      remaining: Math.max(0, limit - result.usage.used),
    };
  }

  /**
   * Get usage for a tenant and metric.
   */
  async getUsage(
    tenantId: string,
    metric: string,
    periodStart?: Date,
    periodEnd?: Date,
  ): Promise<UsageResponse> {
    const found = await this.repository.findActiveSubscription(tenantId);
    if (!found) {
      throw new NotFoundError(`No active subscription found for tenant '${tenantId}'`);
    }
    const subscription = await this.refreshLifecycle(found);
    const start = periodStart ?? subscription.currentPeriodStart;
    const end = periodEnd ?? subscription.currentPeriodEnd;

    const usage = await this.repository.getUsage(tenantId, metric, start, end);
    const entitlement = await this.currentEntitlement(tenantId, subscription.id, metric);

    return {
      tenantId,
      metric,
      used: usage?.used ?? 0,
      limit: entitlement?.quotaLimit ?? 0,
      periodStart: start.toISOString(),
      periodEnd: end.toISOString(),
    };
  }

  // ─── Subscription Lifecycle (PRC-M185) ───────────────────────────────────

  /**
   * Bring one subscription up to date with the clock:
   *  - a trial past trialEndsAt becomes `suspended` (fail closed until payment/activation)
   *  - an active/trial subscription past currentPeriodEnd advances to the period containing
   *    now (end-of-month clamped, anchored on the original billing day), so usage resets
   * Persists only when something changed. Safe to call on every read and from the sweep.
   */
  async refreshLifecycle(
    subscription: SubscriptionEntity,
    now: Date = new Date(),
    attempt = 0,
  ): Promise<SubscriptionEntity> {
    const changes: Partial<SubscriptionEntity> = {};
    let status = subscription.status;
    const trialEndsAt = subscription.trialEndsAt ? new Date(subscription.trialEndsAt) : null;
    if (status === 'trial' && trialEndsAt && trialEndsAt.getTime() <= now.getTime()) {
      status = 'suspended';
      changes.status = 'suspended';
    }
    if (subscription.status === 'active' || subscription.status === 'trial') {
      let start = new Date(subscription.currentPeriodStart);
      let end = new Date(subscription.currentPeriodEnd);
      const anchorDay = new Date(subscription.createdAt ?? start).getUTCDate();
      let steps = 0;
      while (end.getTime() <= now.getTime() && steps < MAX_PERIOD_CATCH_UP) {
        start = end;
        end = addMonthsClamped(start, 1, anchorDay);
        steps += 1;
      }
      if (steps > 0) {
        changes.currentPeriodStart = start;
        changes.currentPeriodEnd = end;
      }
    }
    if (Object.keys(changes).length === 0) return subscription;
    // Review #8: re-read before writing so a concurrent activate/suspend/cancel committed after
    // our snapshot is not overwritten (e.g. re-suspending a just-paid subscription). If the row
    // moved on, recompute from the fresh state instead of applying stale changes.
    const fresh = await this.repository.findSubscriptionById(subscription.id);
    // Never write through a by-id lookup that resolves outside the snapshot's tenant.
    if (!fresh || fresh.tenantId !== subscription.tenantId) return subscription;
    if (
      fresh.status !== subscription.status ||
      timeOf(fresh.trialEndsAt) !== timeOf(subscription.trialEndsAt) ||
      timeOf(fresh.currentPeriodEnd) !== timeOf(subscription.currentPeriodEnd)
    ) {
      return attempt < 2 ? this.refreshLifecycle(fresh, now, attempt + 1) : fresh;
    }
    let updated: SubscriptionEntity | null;
    try {
      // PRC-M184: compare-and-set on the status read above.
      updated = await this.repository.updateSubscription(subscription.id, changes, {
        status: fresh.status,
      });
    } catch (error) {
      if (!(error instanceof ConflictError)) throw error;
      // A concurrent lifecycle change won; report the row as it is now.
      return (await this.repository.findSubscriptionById(subscription.id)) ?? fresh;
    }
    return updated ?? { ...subscription, ...changes, status };
  }

  /**
   * Scheduled sweep: expire lapsed trials and roll billing periods for every open
   * subscription (wired by billingPlugin). Per-subscription failures are isolated.
   */
  async runLifecycleSweep(
    now: Date = new Date(),
    scope: { tenantId?: string } = {},
  ): Promise<{
    checked: number;
    expiredTrials: number;
    rolledPeriods: number;
    failures: number;
  }> {
    // Platform sweep across tenants by default; `scope.tenantId` limits it to one tenant.
    const subs = (await this.repository.listSubscriptionsByStatus(['trial', 'active'])).filter(
      (sub) => scope.tenantId === undefined || sub.tenantId === scope.tenantId,
    );
    let expiredTrials = 0;
    let rolledPeriods = 0;
    let failures = 0;
    for (const sub of subs) {
      try {
        const next = await this.refreshLifecycle(sub, now);
        if (sub.status === 'trial' && next.status === 'suspended') expiredTrials += 1;
        if (
          new Date(next.currentPeriodEnd).getTime() !== new Date(sub.currentPeriodEnd).getTime()
        ) {
          rolledPeriods += 1;
        }
      } catch {
        failures += 1;
      }
    }
    return { checked: subs.length, expiredTrials, rolledPeriods, failures };
  }

  // ─── Private Helpers ─────────────────────────────────────────────────────

  /** PRC-M186: an entitlement counts only when it belongs to the tenant's current subscription. */
  private async currentEntitlement(
    tenantId: string,
    subscriptionId: string,
    featureKey: string,
  ): Promise<EntitlementEntity | null> {
    const entitlement = await this.repository.findEntitlement(tenantId, featureKey);
    return entitlement && entitlement.subscriptionId === subscriptionId ? entitlement : null;
  }

  /**
   * Provision entitlements for a tenant based on a plan's features and quotas.
   * PRC-M186: replaces the tenant's whole entitlement set so keys from a previous plan or
   * subscription never survive.
   */
  private async provisionEntitlements(
    tenantId: string,
    subscriptionId: string,
    plan: PlanEntity,
  ): Promise<void> {
    const entitlements: Omit<EntitlementEntity, 'createdAt' | 'updatedAt'>[] = [];

    // Add feature flag entitlements
    for (const feature of plan.features) {
      entitlements.push({
        id: uuidv4(),
        tenantId,
        subscriptionId,
        featureKey: feature.featureKey,
        enabled: feature.enabled,
        quotaLimit: null,
      });
    }

    // Add quota entitlements
    for (const quota of plan.quotas) {
      entitlements.push({
        id: uuidv4(),
        tenantId,
        subscriptionId,
        featureKey: quota.metric,
        enabled: true,
        quotaLimit: quota.limit,
      });
    }

    // Review #7: upsert-then-prune. Keys that stay are rewritten in place (bound to the new
    // subscription) before anything is removed, so concurrent checks never see an empty set;
    // only keys absent from the plan are pruned afterwards.
    await this.repository.upsertEntitlements(entitlements);
    await this.repository.pruneEntitlements(
      tenantId,
      entitlements.map((e) => e.featureKey),
    );
  }

  /**
   * Get numeric rank for a pricing tier (for upgrade/downgrade comparison).
   */
  private getTierRank(tier: string): number {
    const ranks: Record<string, number> = {
      free: 0,
      starter: 1,
      professional: 2,
      enterprise: 3,
      custom: 4,
    };
    return ranks[tier] ?? 0;
  }

  /**
   * Format a subscription entity for API response.
   */
  formatSubscriptionResponse(entity: SubscriptionEntity, planName: string) {
    return {
      id: entity.id,
      tenantId: entity.tenantId,
      planId: entity.planId,
      planName,
      status: entity.status,
      trialEndsAt: entity.trialEndsAt?.toISOString() ?? null,
      currentPeriodStart: entity.currentPeriodStart.toISOString(),
      currentPeriodEnd: entity.currentPeriodEnd.toISOString(),
      cancelledAt: entity.cancelledAt?.toISOString() ?? null,
      previousPlanId: entity.previousPlanId,
      createdAt: entity.createdAt.toISOString(),
      updatedAt: entity.updatedAt.toISOString(),
    };
  }
}
