/**
 * Developer Portal Service
 *
 * Business logic for developer accounts, API key management,
 * webhook registration with HMAC verification, sandbox provisioning,
 * plugin submission/review workflow, marketplace, documentation, and analytics.
 */
import { createHash, randomBytes } from 'node:crypto';

import { ConflictError, NotFoundError, BusinessRuleError, ForbiddenError } from '@proctira/common';
import { safeFetch, assertPublicHttpsUrlShape, SsrfError } from '@proctira/common/safe-fetch';
import { v4 as uuidv4 } from 'uuid';

import type {
  DeveloperPortalExtendedRepository,
  DeveloperAccountEntity,
  ApiKeyEntity,
  WebhookEntity,
  WebhookDeliveryEntity,
  SandboxEntity,
  PluginSubmissionEntity,
  MarketplaceListingEntity,
  PluginRatingEntity,
  DocPageEntity,
  AnalyticsEventEntity,
  PluginAnalyticsSummary,
  AnalyticsTimeSeries,
} from './developer-portal-repository.js';
import { redactPayload } from './payload-redaction.js';
import type {
  WebhookDeliveryJobPayload,
  WebhookDeliveryPublisher,
} from './queue-webhook-delivery-publisher.js';
import type {
  CreateDeveloperAccountInput,
  UpdateDeveloperAccountInput,
  CreateApiKeyInput,
  CreateWebhookInput,
  UpdateWebhookInput,
  CreateSandboxInput,
  SubmitPluginInput,
  ReviewPluginInput,
  PluginRatingInput,
  CreateDocPageInput,
  UpdateDocPageInput,
  RecordAnalyticsEventInput,
} from './schemas.js';
import {
  createWebhookSignatureHeaders,
  verifyWebhookSignatureSecure,
} from './webhook-signature.js';
import type { WebhookReplayStore, WebhookVerifyResult } from './webhook-signature.js';
import {
  WebhookSigningSecretUnavailableError,
  type WebhookSigningSecretResolver,
  type WebhookSigningSecretWriter,
} from './webhook-signing-secrets.js';

export {
  WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS,
  WEBHOOK_SIGNATURE_HEADER,
  WEBHOOK_TIMESTAMP_HEADER,
  WEBHOOK_NONCE_HEADER,
  buildWebhookSignedPayload,
  generateWebhookSignature,
  createWebhookSignatureHeaders,
  verifyWebhookSignature,
  verifyWebhookSignatureSecure,
  MemoryWebhookReplayStore,
  RedisWebhookReplayStore,
  createWebhookReplayStoreFromEnv,
} from './webhook-signature.js';
export type {
  WebhookReplayStore,
  WebhookSignatureParts,
  WebhookSignedHeaders,
  WebhookVerifyFailureReason,
  WebhookVerifyResult,
  VerifyWebhookSignatureOptions,
  RedisLikeForReplay,
} from './webhook-signature.js';

// ─── Configuration ────────────────────────────────────────────────────────────

export interface DeveloperPortalServiceConfig {
  /** Maximum API keys per account (default: 10) */
  maxApiKeysPerAccount: number;
  /** Maximum webhooks per account (default: 20) */
  maxWebhooksPerAccount: number;
  /** Maximum sandboxes per account (default: 3) */
  maxSandboxesPerAccount: number;
  /** Sandbox expiry in days (default: 30) */
  sandboxExpiryDays: number;
  /** Base URL for sandbox API endpoints */
  sandboxBaseUrl: string;
  /** Maximum webhook delivery retries (default: 5) */
  maxWebhookRetries: number;
  /**
   * PRC-L464: how long a worker's delivery claim holds before another worker may
   * reclaim the delivery (crash recovery). Default 5 minutes.
   */
  deliveryClaimLeaseMs?: number;
}

/**
 * PRC-M218: provisions and tears down the isolated tenant behind a developer sandbox. The
 * gateway adapts the tenant lifecycle service (`provisionSandboxTenant` /
 * `teardownSandboxTenant`). Without one, sandbox creation fails closed.
 */
export interface SandboxTenantProvisioner {
  provisionSandboxTenant(input: {
    sandboxId: string;
    accountId: string;
    name: string;
  }): Promise<{ tenantId: string }>;
  teardownSandboxTenant(tenantId: string): Promise<void>;
}

/** PRC-L299: Postgres unique_violation (a check-then-insert race lost on a unique index). */
function isUniqueViolation(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === '23505';
}

/** PRC-L464 default delivery claim lease (5 minutes). */
export const DEFAULT_DELIVERY_CLAIM_LEASE_MS = 5 * 60 * 1000;

export const DEFAULT_CONFIG: DeveloperPortalServiceConfig = {
  maxApiKeysPerAccount: 10,
  maxWebhooksPerAccount: 20,
  maxSandboxesPerAccount: 3,
  sandboxExpiryDays: 30,
  sandboxBaseUrl: 'https://sandbox.proctira.org',
  maxWebhookRetries: 5,
  deliveryClaimLeaseMs: DEFAULT_DELIVERY_CLAIM_LEASE_MS,
};

// ─── Crypto Utilities (Node crypto — P0-11) ───────────────────────────────────

/**
 * Generate a cryptographically random API key.
 * Format: oem_{32 hex chars} (16 bytes from randomBytes).
 */
export function generateApiKey(): string {
  return `oem_${randomBytes(16).toString('hex')}`;
}

/**
 * Hash an API key for storage (SHA-256 hex, prefixed for clarity).
 * Raw keys are never persisted; only this digest is stored.
 */
export function hashApiKey(key: string): string {
  const digest = createHash('sha256').update(key, 'utf8').digest('hex');
  return `sha256:${digest}`;
}

export type WebhookHttpFetch = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string;
  },
) => Promise<{ status: number; ok: boolean }>;

// ─── Service ──────────────────────────────────────────────────────────────────

export type { WebhookSigningSecretResolver, WebhookSigningSecretWriter };

function isSigningSecretWriter(value: unknown): value is WebhookSigningSecretWriter {
  return (
    typeof (value as WebhookSigningSecretWriter | undefined)?.storeSigningSecret === 'function'
  );
}

export class DeveloperPortalService {
  private readonly deliveryPublisher: WebhookDeliveryPublisher | undefined;
  private readonly httpFetch: WebhookHttpFetch;
  private readonly signingSecretResolver: WebhookSigningSecretResolver | undefined;
  private readonly signingSecretWriter: WebhookSigningSecretWriter | undefined;
  /** W1-SEC-08: nonce replay store for inbound signature verification. */
  private readonly replayStore: WebhookReplayStore | null | undefined;
  /**
   * PRC-M618 / g7_platform-001: validates a tenant-supplied webhook URL (SSRF guard) at
   * create/update time. Set in the constructor; defaults to the real DNS-resolving guard.
   */
  private readonly validateWebhookUrl: (url: string) => Promise<void>;
  /** PRC-M218: sandbox tenant provisioner (absent -> sandbox creation fails closed). */
  private readonly sandboxProvisioner?: SandboxTenantProvisioner;

  constructor(
    private readonly repository: DeveloperPortalExtendedRepository,
    private readonly config: DeveloperPortalServiceConfig = DEFAULT_CONFIG,
    options?: {
      deliveryPublisher?: WebhookDeliveryPublisher;
      httpFetch?: WebhookHttpFetch;
      /** Injected replay store (Redis in prod / memory in non-prod). */
      replayStore?: WebhookReplayStore | null;
      /**
       * PRC-H046 / PRC-M211: resolves the decrypted signing secret for a webhook at send
       * time (secrets are never carried in queue/outbox payloads). Signing is mandatory:
       * absent or failing → the delivery fails closed, never unsigned.
       */
      signingSecretResolver?: WebhookSigningSecretResolver;
      /**
       * Stores the envelope-encrypted secret on create/rotate. Defaults to the resolver when
       * it also implements the writer (EnvelopeWebhookSigningSecrets). Absent → create and
       * secret rotation fail with 503 instead of registering an unsignable webhook.
       */
      signingSecretWriter?: WebhookSigningSecretWriter;
      /**
       * PRC-M618 / g7_platform-001: injectable SSRF validator for webhook create/update URLs.
       * Defaults to the real DNS-resolving guard; tests inject a deterministic classifier.
       */
      validateWebhookUrl?: (url: string) => Promise<void>;
      /** PRC-M218: real sandbox tenant provisioning + teardown. */
      sandboxProvisioner?: SandboxTenantProvisioner;
    },
  ) {
    this.sandboxProvisioner = options?.sandboxProvisioner;
    this.signingSecretResolver = options?.signingSecretResolver;
    this.signingSecretWriter =
      options?.signingSecretWriter ??
      (isSigningSecretWriter(options?.signingSecretResolver)
        ? options.signingSecretResolver
        : undefined);
    this.deliveryPublisher = options?.deliveryPublisher;
    this.replayStore = options?.replayStore;
    this.httpFetch =
      options?.httpFetch ??
      (async (url, init) => {
        // PRC-M618 / g7_platform-001: tenant-supplied webhook URLs are fetched through the
        // shared SSRF guard — https-only, private/loopback/link-local/metadata/CGNAT blocked
        // (incl. IPv6), redirects manually re-validated, timeout + response size cap. Fails
        // closed: an SsrfError (or any transport error) surfaces as a non-ok result so the
        // delivery is recorded failed and retried, never silently "delivered".
        const res = await safeFetch(url, {
          method: init.method,
          headers: init.headers,
          body: init.body,
        });
        return { status: res.status, ok: res.ok };
      });
    this.validateWebhookUrl =
      options?.validateWebhookUrl ??
      ((url: string) => {
        // DNS-free structural check at create/update (rejects non-https + literal private/metadata
        // IPs); the full resolve + redirect SSRF guard runs at delivery time via safeFetch, so
        // persistence never depends on live DNS.
        assertPublicHttpsUrlShape(url);
        return Promise.resolve();
      });
  }

  /**
   * W1-SEC-08 — verify an inbound Proctira-signed webhook (skew + nonce replay).
   * Used by the hosted reference receiver and partner integration tests.
   */
  async verifyInboundWebhook(input: {
    payload: string;
    secret: string;
    signature: string;
    timestamp: string | number;
    nonce: string;
    nowMs?: number;
    nodeEnv?: string;
  }): Promise<WebhookVerifyResult> {
    return verifyWebhookSignatureSecure({
      payload: input.payload,
      secret: input.secret,
      signature: input.signature,
      timestamp: input.timestamp,
      nonce: input.nonce,
      nowMs: input.nowMs,
      replayStore: this.replayStore ?? undefined,
      nodeEnv: input.nodeEnv,
    });
  }

  /**
   * W1-SEC-08 self-check: sign → verify (accept) → verify again (replay).
   * Proves the HTTP-mounted replay store is live without an external partner.
   */
  async runWebhookVerifySelfTest(nodeEnv?: string): Promise<{
    first: WebhookVerifyResult;
    second: WebhookVerifyResult;
    headers: Record<string, string>;
  }> {
    const secret = `whsec_selftest_${generateApiKey()}`;
    const payload = JSON.stringify({
      id: 'self-test',
      event: 'webhook.verify_self_test',
      payload: { ok: true },
    });
    const signed = createWebhookSignatureHeaders(payload, secret);
    const first = await this.verifyInboundWebhook({
      payload,
      secret,
      signature: signed.signature,
      timestamp: signed.timestamp,
      nonce: signed.nonce,
      nodeEnv,
    });
    const second = await this.verifyInboundWebhook({
      payload,
      secret,
      signature: signed.signature,
      timestamp: signed.timestamp,
      nonce: signed.nonce,
      nodeEnv,
    });
    return { first, second, headers: signed.headers };
  }

  // ─── Developer Accounts ─────────────────────────────────────────────────

  async createAccount(
    input: CreateDeveloperAccountInput,
    ownerUserId: string | null = null,
  ): Promise<DeveloperAccountEntity> {
    // Check for duplicate email
    const existing = await this.repository.getAccountByEmail(input.email);
    if (existing) {
      throw new ConflictError(`Developer account with email '${input.email}' already exists`);
    }

    const now = new Date();
    const account: DeveloperAccountEntity = {
      id: uuidv4(),
      name: input.name,
      email: input.email,
      organization: input.organization ?? null,
      website: input.website ?? null,
      status: 'active',
      // NEW-g7_platform-009 / PRC-M507: bind the account to its creating owner.
      ownerUserId: ownerUserId ?? null,
      createdAt: now,
      updatedAt: now,
    };

    try {
      return await this.repository.createAccount(account);
    } catch (err) {
      // PRC-L299: a concurrent create that passed the pre-check loses on the
      // lower(email) unique index (db/sql/089) — 409, not a raw 500.
      if (isUniqueViolation(err)) {
        throw new ConflictError(`Developer account with email '${input.email}' already exists`);
      }
      throw err;
    }
  }

  /**
   * NEW-g7_platform-009 / PRC-M507: ownership check for account-scoped routes.
   * Returns true when the authenticated subject owns the account OR is
   * platform-staff. A `null` owner (legacy row) is only accessible to
   * platform-staff. Anonymous callers (`subject === null`) are never allowed.
   */
  async isAccountAccessible(
    accountId: string,
    subject: string | null,
    isPlatformStaff: boolean,
  ): Promise<boolean> {
    if (isPlatformStaff) return true;
    if (!subject) return false;
    const account = await this.repository.getAccountById(accountId);
    if (!account) return false;
    return account.ownerUserId !== null && account.ownerUserId === subject;
  }

  async getAccount(accountId: string): Promise<DeveloperAccountEntity> {
    const account = await this.repository.getAccountById(accountId);
    if (!account) {
      throw new NotFoundError(`Developer account '${accountId}' not found`);
    }
    return account;
  }

  async updateAccount(
    accountId: string,
    input: UpdateDeveloperAccountInput,
  ): Promise<DeveloperAccountEntity> {
    const account = await this.repository.getAccountById(accountId);
    if (!account) {
      throw new NotFoundError(`Developer account '${accountId}' not found`);
    }

    const updates: Partial<Pick<DeveloperAccountEntity, 'name' | 'organization' | 'website'>> = {};
    if (input.name !== undefined) updates.name = input.name;
    if (input.organization !== undefined) updates.organization = input.organization;
    if (input.website !== undefined) updates.website = input.website;

    const updated = await this.repository.updateAccount(accountId, updates);
    return updated!;
  }

  async suspendAccount(accountId: string): Promise<DeveloperAccountEntity> {
    const account = await this.repository.getAccountById(accountId);
    if (!account) {
      throw new NotFoundError(`Developer account '${accountId}' not found`);
    }
    if (account.status === 'suspended') {
      throw new BusinessRuleError('Account is already suspended');
    }

    const updated = await this.repository.updateAccount(accountId, { status: 'suspended' });
    return updated!;
  }

  // ─── API Keys ───────────────────────────────────────────────────────────

  async createApiKey(
    accountId: string,
    tenantId: string,
    input: CreateApiKeyInput,
  ): Promise<{ entity: ApiKeyEntity; rawKey: string }> {
    // Verify account exists and is active
    const account = await this.repository.getAccountById(accountId);
    if (!account) {
      throw new NotFoundError(`Developer account '${accountId}' not found`);
    }
    if (account.status !== 'active') {
      throw new BusinessRuleError('Cannot create API key for inactive account');
    }

    // Check key limit
    const existing = await this.repository.listApiKeys(
      { accountId, tenantId, status: 'active' },
      1,
      1,
    );
    if (existing.total >= this.config.maxApiKeysPerAccount) {
      throw new BusinessRuleError(
        `Maximum of ${this.config.maxApiKeysPerAccount} active API keys per account`,
      );
    }

    const rawKey = generateApiKey();
    const keyHash = hashApiKey(rawKey);
    const keyPrefix = rawKey.substring(0, 8);

    const expiresAt = input.expiresInDays
      ? new Date(Date.now() + input.expiresInDays * 24 * 60 * 60 * 1000)
      : null;

    const entity: ApiKeyEntity = {
      id: uuidv4(),
      tenantId,
      accountId,
      name: input.name,
      keyHash,
      keyPrefix,
      scopes: input.scopes,
      status: 'active',
      expiresAt,
      lastUsedAt: null,
      createdAt: new Date(),
    };

    // PRC-L299: the pre-check above fails fast; this write re-counts and inserts
    // atomically so concurrent creates cannot exceed the limit.
    const created = await this.repository.createApiKeyWithinLimit(
      entity,
      this.config.maxApiKeysPerAccount,
    );
    if (!created) {
      throw new BusinessRuleError(
        `Maximum of ${this.config.maxApiKeysPerAccount} active API keys per account`,
      );
    }
    return { entity: created, rawKey };
  }

  async listApiKeys(
    accountId: string,
    tenantId: string,
    page: number = 1,
    pageSize: number = 20,
    status?: 'active' | 'revoked' | 'expired',
  ): Promise<{ data: ApiKeyEntity[]; total: number }> {
    return this.repository.listApiKeys({ accountId, tenantId, status }, page, pageSize);
  }

  async revokeApiKey(accountId: string, tenantId: string, keyId: string): Promise<ApiKeyEntity> {
    const key = await this.repository.getApiKeyById(keyId, tenantId);
    if (!key) {
      throw new NotFoundError(`API key '${keyId}' not found`);
    }
    if (key.accountId !== accountId) {
      throw new NotFoundError(`API key '${keyId}' not found`);
    }
    if (key.status === 'revoked') {
      throw new BusinessRuleError('API key is already revoked');
    }

    const updated = await this.repository.updateApiKeyStatus(keyId, 'revoked', tenantId);
    return updated!;
  }

  async validateApiKey(rawKey: string): Promise<ApiKeyEntity | null> {
    const keyHash = hashApiKey(rawKey);
    const key = await this.repository.getApiKeyByHash(keyHash);
    if (!key) return null;

    // Check if expired
    if (key.expiresAt && key.expiresAt < new Date()) {
      await this.repository.updateApiKeyStatus(key.id, 'expired', key.tenantId);
      return null;
    }

    // Check if revoked
    if (key.status !== 'active') return null;

    // Update last used
    await this.repository.updateApiKeyLastUsed(key.id, new Date(), key.tenantId);
    return key;
  }

  // ─── Webhooks ───────────────────────────────────────────────────────────

  async createWebhook(
    accountId: string,
    tenantId: string,
    input: CreateWebhookInput,
  ): Promise<WebhookEntity & { signingSecret?: string }> {
    // Verify account exists and is active
    const account = await this.repository.getAccountById(accountId);
    if (!account) {
      throw new NotFoundError(`Developer account '${accountId}' not found`);
    }
    if (account.status !== 'active') {
      throw new BusinessRuleError('Cannot create webhook for inactive account');
    }
    // Check webhook limit (per account + tenant, matching API key scoping)
    const existing = await this.repository.listWebhooks({ accountId, tenantId }, 1, 1);
    if (existing.total >= this.config.maxWebhooksPerAccount) {
      throw new BusinessRuleError(
        `Maximum of ${this.config.maxWebhooksPerAccount} webhooks per account`,
      );
    }

    // PRC-M618 / g7_platform-001: reject SSRF-unsafe webhook URLs before storing.
    await this.assertSafeWebhookUrl(input.url);

    // Generate secret if not provided
    const secret = input.secret ?? generateApiKey();
    const secretHash = hashApiKey(secret);
    const now = new Date();
    const id = uuidv4();
    const webhook: WebhookEntity = {
      id,
      tenantId,
      accountId,
      url: input.url,
      events: input.events,
      secretHash,
      description: input.description ?? null,
      active: input.active ?? true,
      createdAt: now,
      updatedAt: now,
    };
    const writer = this.requireSigningSecretWriter();
    // PRC-L299: atomic re-count + insert (the pre-check above only fails fast).
    const created = await this.repository.createWebhookWithinLimit(
      webhook,
      this.config.maxWebhooksPerAccount,
    );
    if (!created) {
      throw new BusinessRuleError(
        `Maximum of ${this.config.maxWebhooksPerAccount} webhooks per account`,
      );
    }
    // PRC-M211: the envelope row references the webhook row (FK), so it is written second; a
    // failed write removes the webhook rather than leaving one that can never be signed.
    try {
      await writer.storeSigningSecret(created, secret);
    } catch (err) {
      await this.repository.deleteWebhook(created.id).catch(() => undefined);
      throw err;
    }
    // The plaintext is returned once (server-generated secrets are otherwise unknowable).
    return input.secret === undefined ? { ...created, signingSecret: secret } : created;
  }

  /**
   * PRC-M618 / g7_platform-001: fail-closed webhook URL validation. Rejects non-https,
   * private/loopback/link-local/metadata/CGNAT (incl. IPv6) targets as a BusinessRuleError so the
   * API surfaces a 4xx validation error instead of registering an SSRF-capable webhook.
   */
  private async assertSafeWebhookUrl(url: string): Promise<void> {
    try {
      await this.validateWebhookUrl(url);
    } catch (err) {
      if (err instanceof SsrfError) {
        throw new BusinessRuleError(`Webhook URL is not allowed: ${err.message}`);
      }
      throw err;
    }
  }

  private requireSigningSecretWriter(): WebhookSigningSecretWriter {
    if (!this.signingSecretWriter) {
      throw new WebhookSigningSecretUnavailableError(
        'not_configured',
        'Webhook signing secret storage is not configured; webhooks cannot be registered',
      );
    }
    return this.signingSecretWriter;
  }

  async getWebhook(accountId: string, tenantId: string, webhookId: string): Promise<WebhookEntity> {
    const webhook = await this.repository.getWebhookById(webhookId);
    if (!webhook || webhook.accountId !== accountId || webhook.tenantId !== tenantId) {
      throw new NotFoundError(`Webhook '${webhookId}' not found`);
    }
    return webhook;
  }

  async listWebhooks(
    accountId: string,
    tenantId: string,
    page: number = 1,
    pageSize: number = 20,
    active?: boolean,
  ): Promise<{ data: WebhookEntity[]; total: number }> {
    return this.repository.listWebhooks({ accountId, tenantId, active }, page, pageSize);
  }

  async updateWebhook(
    accountId: string,
    tenantId: string,
    webhookId: string,
    input: UpdateWebhookInput,
  ): Promise<WebhookEntity> {
    const webhook = await this.repository.getWebhookById(webhookId);
    if (!webhook || webhook.accountId !== accountId || webhook.tenantId !== tenantId) {
      throw new NotFoundError(`Webhook '${webhookId}' not found`);
    }

    const updates: Partial<
      Pick<WebhookEntity, 'url' | 'events' | 'secretHash' | 'description' | 'active'>
    > = {};
    if (input.url !== undefined) {
      // PRC-M618 / g7_platform-001: re-validate the new URL before it can be stored/dispatched.
      await this.assertSafeWebhookUrl(input.url);
      updates.url = input.url;
    }
    if (input.events !== undefined) updates.events = input.events;
    if (input.secret !== undefined) {
      // PRC-M211: rotate the envelope first (retires the previous version) so the hash and
      // the signing secret never disagree after a failed rotation.
      await this.requireSigningSecretWriter().storeSigningSecret(webhook, input.secret);
      updates.secretHash = hashApiKey(input.secret);
    }
    if (input.description !== undefined) updates.description = input.description;
    if (input.active !== undefined) updates.active = input.active;

    const updated = await this.repository.updateWebhook(webhookId, updates);
    return updated!;
  }

  async deleteWebhook(accountId: string, tenantId: string, webhookId: string): Promise<void> {
    const webhook = await this.repository.getWebhookById(webhookId);
    if (!webhook || webhook.accountId !== accountId || webhook.tenantId !== tenantId) {
      throw new NotFoundError(`Webhook '${webhookId}' not found`);
    }
    await this.repository.deleteWebhook(webhookId);
  }

  // ─── Webhook Deliveries ─────────────────────────────────────────────────

  async createDelivery(
    webhookId: string,
    event: string,
    payload: Record<string, unknown>,
    tenantId?: string,
  ): Promise<WebhookDeliveryEntity> {
    // PRC-L464: tenant-scoped lookup when the caller knows the tenant (fan-out).
    const webhook = await this.repository.getWebhookById(webhookId, tenantId);
    if (!webhook) {
      throw new NotFoundError(`Webhook '${webhookId}' not found`);
    }
    if (!webhook.active) {
      throw new BusinessRuleError('Cannot deliver to inactive webhook');
    }
    if (!webhook.events.includes(event) && !webhook.events.includes('*')) {
      throw new BusinessRuleError(`Webhook is not subscribed to event '${event}'`);
    }

    const delivery: WebhookDeliveryEntity = {
      id: uuidv4(),
      webhookId,
      event,
      payload,
      status: 'pending',
      httpStatus: null,
      attempts: 0,
      lastAttemptAt: null,
      nextRetryAt: new Date(),
      createdAt: new Date(),
    };

    const created = await this.repository.createDelivery(delivery, webhook.tenantId);

    // W2-JOB-07: enqueue durable HTTP delivery (no-op publisher = pending-only residual)
    if (this.deliveryPublisher) {
      await this.deliveryPublisher.enqueueDelivery({
        deliveryId: created.id,
        webhookId: webhook.id,
        tenantId: webhook.tenantId,
        url: webhook.url,
        event,
        body: payload,
        attempt: 0,
      });
    }

    return created;
  }

  /**
   * PRC-H046: event-to-webhook fan-out. Creates (and enqueues) one delivery per
   * active webhook of `tenantId` subscribed to `event` (or `*`). Strictly
   * tenant-scoped: webhooks of other tenants are never matched.
   */
  async fanOutEvent(
    tenantId: string,
    event: string,
    payload: Record<string, unknown>,
  ): Promise<WebhookDeliveryEntity[]> {
    const webhooks = await this.repository.listActiveWebhooksForTenant(tenantId);
    const deliveries: WebhookDeliveryEntity[] = [];
    for (const webhook of webhooks) {
      if (webhook.tenantId !== tenantId || !webhook.active) continue;
      if (!webhook.events.includes(event) && !webhook.events.includes('*')) continue;
      deliveries.push(await this.createDelivery(webhook.id, event, payload, tenantId));
    }
    return deliveries;
  }

  /**
   * Durable queue consumer handler (W2-JOB-07).
   * POSTs the webhook payload; on failure marks retry with exponential backoff
   * and re-enqueues when a publisher is configured.
   */
  async processQueuedDelivery(tenantId: string, job: WebhookDeliveryJobPayload): Promise<void> {
    if (job.tenantId !== tenantId) {
      throw new BusinessRuleError('Webhook delivery tenant context mismatch');
    }

    // PRC-L464: every read and write on this path runs under the job's tenant, so
    // the runtime role (tenant_isolation RLS only) can see the webhook and delivery.
    const webhook = await this.repository.getWebhookById(job.webhookId, tenantId);
    if (!webhook || webhook.tenantId !== tenantId) {
      return;
    }

    const delivery = await this.repository.getDeliveryById(job.deliveryId, tenantId);
    if (!delivery || delivery.webhookId !== webhook.id) {
      return;
    }
    if (delivery.status === 'delivered' || delivery.status === 'failed') {
      return;
    }
    // PRC-L464: only the worker that wins the claim sends. A concurrent or
    // redelivered job for a claimed delivery returns (the message is acked); a
    // crashed worker's claim expires after the lease and can be reclaimed.
    const claimed = await this.repository.claimDelivery(
      tenantId,
      job.deliveryId,
      uuidv4(),
      this.config.deliveryClaimLeaseMs ?? DEFAULT_DELIVERY_CLAIM_LEASE_MS,
    );
    if (!claimed) {
      return;
    }

    const body = JSON.stringify({
      id: job.deliveryId,
      event: job.event,
      payload: job.body,
    });
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'x-proctira-event': job.event,
      'x-proctira-delivery': job.deliveryId,
    };
    // PRC-M211: signing is mandatory. The secret is resolved at send time through the
    // WebhookSigningSecretResolver port (envelope table 113) — never the queue message. A
    // missing resolver, missing/retired row, KMS failure or authentication failure fails the
    // attempt permanently (no unsigned delivery) and surfaces the reason to the worker log.
    let signingSecret: string | undefined;
    let signingFailure: WebhookSigningSecretUnavailableError | undefined;
    try {
      if (!this.signingSecretResolver) {
        throw new WebhookSigningSecretUnavailableError(
          'not_configured',
          'Webhook signing secret resolver is not configured',
        );
      }
      signingSecret = await this.signingSecretResolver.resolveSigningSecret(webhook);
      if (!signingSecret) {
        throw new WebhookSigningSecretUnavailableError(
          'missing',
          `Webhook ${webhook.id} has no signing secret`,
        );
      }
    } catch (err) {
      signingFailure =
        err instanceof WebhookSigningSecretUnavailableError
          ? err
          : new WebhookSigningSecretUnavailableError(
              'undecryptable',
              `Webhook ${webhook.id} signing secret could not be resolved`,
            );
    }
    if (signingFailure || !signingSecret) {
      await this.repository.updateDelivery(
        job.deliveryId,
        {
          status: 'failed',
          httpStatus: null,
          attempts: delivery.attempts + 1,
          lastAttemptAt: new Date(),
          nextRetryAt: null,
        },
        tenantId,
      );
      throw (
        signingFailure ??
        new WebhookSigningSecretUnavailableError('missing', 'Webhook signing secret missing')
      );
    }
    // W1-SEC-08: HMAC covers timestamp + nonce + body; receivers must
    // enforce skew + nonce replay (see verifyWebhookSignatureSecure).
    Object.assign(headers, createWebhookSignatureHeaders(body, signingSecret).headers);

    // Only the HTTP attempt is guarded. Recording the failure and scheduling
    // the retry happen exactly once, outside the try: a scheduling error (e.g.
    // a transport that refuses delayed delivery) must not count the attempt
    // twice or loop back into another re-enqueue (review #5 on PR #555).
    let failedStatus: number | null;
    try {
      // NEW-g7_platform-005 / PRC-L465: deliver to the CURRENT webhook URL, not
      // the (possibly stale) URL captured on the job at enqueue time. A webhook
      // that was re-pointed or corrected after a compromise must not keep
      // receiving signed tenant data at the old destination. The URL is
      // re-validated with the SSRF guard at send time; a now-unsafe URL fails
      // the attempt instead of being delivered.
      const targetUrl = webhook.url;
      assertPublicHttpsUrlShape(targetUrl);
      const res = await this.httpFetch(targetUrl, { method: 'POST', headers, body });
      if (res.ok) {
        await this.markDeliverySuccess(job.deliveryId, res.status, tenantId);
        return;
      }
      failedStatus = res.status;
    } catch {
      failedStatus = null;
    }
    const updated = await this.markDeliveryFailed(job.deliveryId, failedStatus, tenantId);
    if (updated.status === 'pending' && this.deliveryPublisher) {
      const delayMs = Math.pow(2, updated.attempts) * 30000;
      await this.deliveryPublisher.enqueueDelivery({ ...job, attempt: updated.attempts }, delayMs);
    }
  }

  async listDeliveries(
    webhookId: string,
    page: number = 1,
    pageSize: number = 20,
    status?: 'pending' | 'delivered' | 'failed',
  ): Promise<{ data: WebhookDeliveryEntity[]; total: number }> {
    return this.repository.listDeliveries({ webhookId, status }, page, pageSize);
  }

  async markDeliverySuccess(
    deliveryId: string,
    httpStatus: number,
    tenantId?: string,
  ): Promise<WebhookDeliveryEntity> {
    const delivery = await this.repository.getDeliveryById(deliveryId, tenantId);
    if (!delivery) {
      throw new NotFoundError(`Delivery '${deliveryId}' not found`);
    }

    const updated = await this.repository.updateDelivery(
      deliveryId,
      {
        status: 'delivered',
        httpStatus,
        attempts: delivery.attempts + 1,
        lastAttemptAt: new Date(),
        nextRetryAt: null,
      },
      tenantId,
    );
    return updated!;
  }

  async markDeliveryFailed(
    deliveryId: string,
    httpStatus: number | null,
    tenantId?: string,
  ): Promise<WebhookDeliveryEntity> {
    const delivery = await this.repository.getDeliveryById(deliveryId, tenantId);
    if (!delivery) {
      throw new NotFoundError(`Delivery '${deliveryId}' not found`);
    }

    const newAttempts = delivery.attempts + 1;
    const isFinalFailure = newAttempts >= this.config.maxWebhookRetries;

    // Exponential backoff: 2^attempts * 30 seconds
    const nextRetryAt = isFinalFailure
      ? null
      : new Date(Date.now() + Math.pow(2, newAttempts) * 30000);

    const updated = await this.repository.updateDelivery(
      deliveryId,
      {
        status: isFinalFailure ? 'failed' : 'pending',
        httpStatus,
        attempts: newAttempts,
        lastAttemptAt: new Date(),
        nextRetryAt,
      },
      tenantId,
    );
    return updated!;
  }

  // ─── Sandboxes ─────────────────────────────────────────────────────────

  async createSandbox(accountId: string, input: CreateSandboxInput): Promise<SandboxEntity> {
    // Verify account exists and is active
    const account = await this.repository.getAccountById(accountId);
    if (!account) {
      throw new NotFoundError(`Developer account '${accountId}' not found`);
    }
    if (account.status !== 'active') {
      throw new BusinessRuleError('Cannot create sandbox for inactive account');
    }

    // Check sandbox limit
    const existing = await this.repository.listSandboxes(accountId);
    const activeSandboxes = existing.filter(
      (s) => s.status === 'active' || s.status === 'provisioning',
    );
    if (activeSandboxes.length >= this.config.maxSandboxesPerAccount) {
      throw new BusinessRuleError(
        `Maximum of ${this.config.maxSandboxesPerAccount} active sandboxes per account`,
      );
    }

    // PRC-M218: a sandbox is backed by a real, isolated tenant — never a made-up id.
    const provisioner = this.sandboxProvisioner;
    if (!provisioner) {
      throw new BusinessRuleError('Sandbox provisioning is not configured');
    }
    const sandboxId = uuidv4();
    const { tenantId } = await provisioner.provisionSandboxTenant({
      sandboxId,
      accountId,
      name: input.name,
    });
    const expiresAt = new Date(Date.now() + this.config.sandboxExpiryDays * 24 * 60 * 60 * 1000);
    const sandbox: SandboxEntity = {
      id: sandboxId,
      accountId,
      name: input.name,
      description: input.description ?? null,
      tenantId,
      status: 'active',
      expiresAt,
      apiEndpoint: `${this.config.sandboxBaseUrl}/tenants/${tenantId}`,
      createdAt: new Date(),
    };

    // PRC-L299: atomic re-count + insert (the pre-check above only fails fast).
    let created: SandboxEntity | null;
    try {
      created = await this.repository.createSandboxWithinLimit(
        sandbox,
        this.config.maxSandboxesPerAccount,
      );
    } catch (error) {
      await provisioner.teardownSandboxTenant(tenantId).catch(() => undefined);
      throw error;
    }
    if (!created) {
      // PRC-M218: the limit race was lost — do not leave an orphan tenant behind.
      await provisioner.teardownSandboxTenant(tenantId).catch(() => undefined);
      throw new BusinessRuleError(
        `Maximum of ${this.config.maxSandboxesPerAccount} active sandboxes per account`,
      );
    }
    return created;
  }

  async getSandbox(accountId: string, sandboxId: string): Promise<SandboxEntity> {
    const sandbox = await this.repository.getSandboxById(sandboxId);
    if (!sandbox || sandbox.accountId !== accountId) {
      throw new NotFoundError(`Sandbox '${sandboxId}' not found`);
    }
    return sandbox;
  }

  async listSandboxes(accountId: string): Promise<SandboxEntity[]> {
    return this.repository.listSandboxes(accountId);
  }

  async destroySandbox(accountId: string, sandboxId: string): Promise<SandboxEntity> {
    const sandbox = await this.repository.getSandboxById(sandboxId);
    if (!sandbox || sandbox.accountId !== accountId) {
      throw new NotFoundError(`Sandbox '${sandboxId}' not found`);
    }
    if (sandbox.status === 'destroyed') {
      throw new BusinessRuleError('Sandbox is already destroyed');
    }

    // PRC-M218: tear the tenant down first; a failed teardown leaves the sandbox as it was.
    if (!this.sandboxProvisioner) {
      throw new BusinessRuleError('Sandbox provisioning is not configured');
    }
    await this.sandboxProvisioner.teardownSandboxTenant(sandbox.tenantId);
    const updated = await this.repository.updateSandboxStatus(sandboxId, 'destroyed');
    return updated!;
  }

  // ─── Plugin Submissions ─────────────────────────────────────────────────

  async submitPlugin(accountId: string, input: SubmitPluginInput): Promise<PluginSubmissionEntity> {
    // Verify account exists and is active
    const account = await this.repository.getAccountById(accountId);
    if (!account) {
      throw new NotFoundError(`Developer account '${accountId}' not found`);
    }
    if (account.status !== 'active') {
      throw new BusinessRuleError('Cannot submit plugin from inactive account');
    }
    // PRC-M219: a published plugin name belongs to the account that published it.
    const listed = await this.repository.getListingByName(input.name);
    if (listed && listed.accountId !== accountId) {
      throw new ConflictError(`Plugin name '${input.name}' is owned by another developer account`);
    }

    const submission: PluginSubmissionEntity = {
      id: uuidv4(),
      accountId,
      name: input.name,
      version: input.version,
      displayName: input.displayName,
      description: input.description,
      category: input.category,
      supportedProductVersions: input.supportedProductVersions,
      requiredPermissions: input.requiredPermissions,
      sourceUrl: input.sourceUrl ?? null,
      documentationUrl: input.documentationUrl ?? null,
      iconUrl: input.iconUrl ?? null,
      screenshots: input.screenshots ?? [],
      tags: input.tags ?? [],
      license: input.license ?? null,
      status: 'submitted',
      reviewNotes: null,
      reviewedBy: null,
      reviewedAt: null,
      submittedAt: new Date(),
      publishedAt: null,
    };

    return this.repository.createSubmission(submission);
  }

  async getSubmission(submissionId: string): Promise<PluginSubmissionEntity> {
    const submission = await this.repository.getSubmissionById(submissionId);
    if (!submission) {
      throw new NotFoundError(`Plugin submission '${submissionId}' not found`);
    }
    return submission;
  }

  async listSubmissions(
    accountId: string,
    page: number = 1,
    pageSize: number = 20,
    status?: PluginSubmissionEntity['status'],
  ): Promise<{ data: PluginSubmissionEntity[]; total: number }> {
    return this.repository.listSubmissions({ accountId, status }, page, pageSize);
  }

  async listAllSubmissions(
    page: number = 1,
    pageSize: number = 20,
    status?: PluginSubmissionEntity['status'],
  ): Promise<{ data: PluginSubmissionEntity[]; total: number }> {
    return this.repository.listSubmissions({ status }, page, pageSize);
  }

  /**
   * Review a submission. Callers must already have verified platform-staff
   * rights (PRC-H048). Self-review is rejected: the reviewer may not be the
   * submitting developer account (same subject or email) and may not review
   * from a tenant in which the submitting account holds API keys or webhooks.
   */
  async reviewPlugin(
    submissionId: string,
    reviewerId: string,
    input: ReviewPluginInput,
    reviewer: { email?: string; tenantId?: string } = {},
  ): Promise<PluginSubmissionEntity> {
    const submission = await this.repository.getSubmissionById(submissionId);
    if (!submission) {
      throw new NotFoundError(`Plugin submission '${submissionId}' not found`);
    }
    await this.assertNotSelfReview(submission.accountId, reviewerId, reviewer);
    if (submission.status !== 'submitted' && submission.status !== 'in_review') {
      throw new BusinessRuleError(
        `Cannot review submission in '${submission.status}' status. Must be 'submitted' or 'in_review'.`,
      );
    }

    const newStatus = input.decision === 'approved' ? 'approved' : 'rejected';
    const updated = await this.repository.updateSubmissionStatus(
      submissionId,
      newStatus,
      input.reviewNotes ?? null,
      reviewerId,
    );
    return updated!;
  }

  private async assertNotSelfReview(
    accountId: string,
    reviewerId: string,
    reviewer: { email?: string; tenantId?: string },
  ): Promise<void> {
    const selfReview = new ForbiddenError(
      'Self-review is not allowed: the reviewer belongs to the submitting developer account or tenant',
    );
    if (reviewerId === accountId) throw selfReview;
    const account = await this.repository.getAccountById(accountId);
    if (account && reviewer.email && account.email.toLowerCase() === reviewer.email.toLowerCase()) {
      throw selfReview;
    }
    if (reviewer.tenantId) {
      const keys = await this.repository.listApiKeys(
        { accountId, tenantId: reviewer.tenantId },
        1,
        1,
      );
      if (keys.total > 0) throw selfReview;
      const hooks = await this.repository.listWebhooks(
        { accountId, tenantId: reviewer.tenantId },
        1,
        1,
      );
      if (hooks.total > 0) throw selfReview;
    }
  }

  async publishPlugin(submissionId: string): Promise<MarketplaceListingEntity> {
    const submission = await this.repository.getSubmissionById(submissionId);
    if (!submission) {
      throw new NotFoundError(`Plugin submission '${submissionId}' not found`);
    }
    if (submission.status !== 'approved') {
      throw new BusinessRuleError('Only approved plugins can be published');
    }

    // PRC-M219: never overwrite another account's listing; a same-owner re-publish is a
    // version update that keeps installs, ratings and the original publish date.
    const existing = await this.repository.getListingByName(submission.name);
    if (existing && existing.accountId !== submission.accountId) {
      throw new ConflictError(
        `Plugin name '${submission.name}' is owned by another developer account`,
      );
    }
    // Get account for author name
    const account = await this.repository.getAccountById(submission.accountId);
    const authorName = account?.name ?? 'Unknown';
    // Create marketplace listing
    const now = new Date();
    const listing: MarketplaceListingEntity = {
      name: submission.name,
      displayName: submission.displayName,
      description: submission.description,
      category: submission.category,
      version: submission.version,
      author: authorName,
      accountId: submission.accountId,
      iconUrl: submission.iconUrl,
      screenshots: submission.screenshots,
      tags: submission.tags,
      license: submission.license,
      installs: existing?.installs ?? 0,
      averageRating: existing?.averageRating ?? 0,
      ratingCount: existing?.ratingCount ?? 0,
      publishedAt: existing?.publishedAt ?? now,
      updatedAt: now,
    };
    await this.repository.createListing(listing);
    try {
      const marked = await this.repository.updateSubmissionStatus(submissionId, 'published');
      if (!marked) throw new NotFoundError(`Plugin submission '${submissionId}' not found`);
    } catch (error) {
      // PRC-M219: listings are not in the same store as submissions, so undo the listing
      // write rather than leave a live listing for an unpublished submission.
      if (existing) await this.repository.createListing(existing);
      else await this.repository.deleteListing(listing.name);
      throw error;
    }
    return listing;
  }

  // ─── Marketplace ────────────────────────────────────────────────────────

  async searchMarketplace(
    page: number = 1,
    pageSize: number = 20,
    search?: string,
    category?: string,
    sortBy?: 'name' | 'installs' | 'rating' | 'publishedAt',
    sortOrder?: 'asc' | 'desc',
    tags?: string[],
  ): Promise<{ data: MarketplaceListingEntity[]; total: number }> {
    return this.repository.searchListings(
      { search, category, tags, sortBy, sortOrder },
      page,
      pageSize,
    );
  }

  async getMarketplaceListing(pluginName: string): Promise<MarketplaceListingEntity> {
    const listing = await this.repository.getListingByName(pluginName);
    if (!listing) {
      throw new NotFoundError(`Plugin '${pluginName}' not found in marketplace`);
    }
    return listing;
  }

  async ratePlugin(
    accountId: string,
    pluginName: string,
    input: PluginRatingInput,
  ): Promise<PluginRatingEntity> {
    // Verify listing exists
    const listing = await this.repository.getListingByName(pluginName);
    if (!listing) {
      throw new NotFoundError(`Plugin '${pluginName}' not found in marketplace`);
    }

    // Check if user already rated
    const existingRating = await this.repository.getRatingByAccountAndPlugin(accountId, pluginName);
    if (existingRating) {
      // Update existing rating
      const updated = await this.repository.updateRating(
        existingRating.id,
        input.rating,
        input.review ?? null,
      );

      // Recalculate average
      const { average, count } = await this.repository.getAverageRating(pluginName);
      await this.repository.updateListingStats(pluginName, {
        averageRating: average,
        ratingCount: count,
      });

      return updated!;
    }

    // Create new rating
    const rating: PluginRatingEntity = {
      id: uuidv4(),
      pluginName,
      accountId,
      rating: input.rating,
      review: input.review ?? null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    let created: PluginRatingEntity;
    try {
      created = await this.repository.createRating(rating);
    } catch (err) {
      // PRC-L299: concurrent first ratings race on UNIQUE (plugin_name, account_id)
      // (db/sql/134) — surface the loser as 409, not a raw 500.
      if (isUniqueViolation(err)) {
        throw new ConflictError(`Plugin '${pluginName}' was already rated by this account`);
      }
      throw err;
    }

    // Update listing stats
    const { average, count } = await this.repository.getAverageRating(pluginName);
    await this.repository.updateListingStats(pluginName, {
      averageRating: average,
      ratingCount: count,
    });

    return created;
  }

  // ─── Documentation ──────────────────────────────────────────────────────

  async createDocPage(input: CreateDocPageInput): Promise<DocPageEntity> {
    // Check for duplicate slug
    const existing = await this.repository.getDocPageBySlug(input.slug);
    if (existing) {
      throw new ConflictError(`Documentation page with slug '${input.slug}' already exists`);
    }

    const now = new Date();
    const page: DocPageEntity = {
      id: uuidv4(),
      slug: input.slug,
      title: input.title,
      content: input.content,
      category: input.category,
      order: input.order ?? 0,
      published: input.published ?? false,
      createdAt: now,
      updatedAt: now,
    };

    try {
      return await this.repository.createDocPage(page);
    } catch (err) {
      // PRC-L299: concurrent creates race on the slug unique index (db/sql/134) — 409.
      if (isUniqueViolation(err)) {
        throw new ConflictError(`Documentation page with slug '${input.slug}' already exists`);
      }
      throw err;
    }
  }

  async getDocPage(slug: string): Promise<DocPageEntity> {
    const page = await this.repository.getDocPageBySlug(slug);
    if (!page) {
      throw new NotFoundError(`Documentation page '${slug}' not found`);
    }
    return page;
  }

  async listDocPages(category?: string, published?: boolean): Promise<DocPageEntity[]> {
    return this.repository.listDocPages({ category, published });
  }

  async updateDocPage(slug: string, input: UpdateDocPageInput): Promise<DocPageEntity> {
    const page = await this.repository.getDocPageBySlug(slug);
    if (!page) {
      throw new NotFoundError(`Documentation page '${slug}' not found`);
    }

    const updates: Partial<
      Pick<DocPageEntity, 'title' | 'content' | 'category' | 'order' | 'published'>
    > = {};
    if (input.title !== undefined) updates.title = input.title;
    if (input.content !== undefined) updates.content = input.content;
    if (input.category !== undefined) updates.category = input.category;
    if (input.order !== undefined) updates.order = input.order;
    if (input.published !== undefined) updates.published = input.published;

    const updated = await this.repository.updateDocPage(page.id, updates);
    return updated!;
  }

  async deleteDocPage(slug: string): Promise<void> {
    const page = await this.repository.getDocPageBySlug(slug);
    if (!page) {
      throw new NotFoundError(`Documentation page '${slug}' not found`);
    }
    await this.repository.deleteDocPage(page.id);
  }

  // ─── Analytics ──────────────────────────────────────────────────────────

  /**
   * PRC-H048: bind non-staff analytics ingest to a plugin credential. The
   * caller must present an active developer API key owned by the listing's
   * developer account and issued in the caller's tenant. Returns false when
   * the credential is missing, invalid, foreign to the plugin or cross-tenant.
   */
  async isAnalyticsIngestAuthorized(
    pluginName: string,
    rawApiKey: string | undefined,
    tenantId: string | undefined,
  ): Promise<boolean> {
    if (!rawApiKey || !tenantId) return false;
    const listing = await this.repository.getListingByName(pluginName);
    if (!listing) return false;
    const key = await this.validateApiKey(rawApiKey);
    if (!key) return false;
    return key.accountId === listing.accountId && key.tenantId === tenantId;
  }

  async recordAnalyticsEvent(input: RecordAnalyticsEventInput): Promise<AnalyticsEventEntity> {
    // PRC-H048: events for plugins that are not published marketplace
    // listings are rejected so install/api_call counters cannot be forged.
    const listing = await this.repository.getListingByName(input.pluginName);
    if (!listing) {
      throw new NotFoundError(`Marketplace plugin '${input.pluginName}' not found`);
    }
    const event: AnalyticsEventEntity = {
      id: uuidv4(),
      pluginName: input.pluginName,
      eventType: input.eventType,
      // PRC-L559: analytics metadata is stored redacted and bounded.
      metadata: input.metadata ? redactPayload(input.metadata) : null,
      createdAt: new Date(),
    };

    const created = await this.repository.recordAnalyticsEvent(event);

    // Update install count on marketplace listing if applicable
    if (input.eventType === 'install' || input.eventType === 'uninstall') {
      const summary = await this.repository.getPluginAnalyticsSummary(input.pluginName);
      await this.repository.updateListingStats(input.pluginName, {
        installs: summary.activeInstalls,
      });
    }

    return created;
  }

  async getPluginAnalytics(pluginName: string): Promise<PluginAnalyticsSummary> {
    return this.repository.getPluginAnalyticsSummary(pluginName);
  }

  async getPluginAnalyticsTimeSeries(
    pluginName: string,
    startDate?: Date,
    endDate?: Date,
    granularity: 'day' | 'week' | 'month' = 'day',
  ): Promise<AnalyticsTimeSeries[]> {
    return this.repository.getAnalyticsTimeSeries({ pluginName, startDate, endDate }, granularity);
  }
}
