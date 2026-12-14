/**
 * PRC-L464 — the durable webhook delivery path, end to end, under the runtime role.
 *
 * developer_portal_webhooks and developer_portal_webhook_deliveries carry only the
 * tenant_isolation RLS policy. Before the fix the worker and fan-out read both tables
 * with withPlatformScope, so as proctira_app they saw no rows: fan-out threw "Webhook
 * ... not found for delivery persistence", processQueuedDelivery returned without
 * sending, and the result write (which releases the claim) was a no-op (RED).
 * After: fan-out persists the delivery, exactly one of two concurrent workers sends,
 * the result write marks the row and clears the claim, and a failed attempt leaves
 * the row pending, unclaimed and scheduled for retry (GREEN).
 */
import { randomUUID } from 'node:crypto';
import { withPgTenant, withPlatformScope } from '@proctira/database';
import { ensurePgTestTenant } from '@proctira/database/test-fixtures';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG, DeveloperPortalService } from './developer-portal-service.js';
import { HybridDeveloperPortalRepository } from './hybrid-repository.js';
import { PgApiKeyStore } from './pg-api-key-store.js';
import { PgDeveloperPortalDurableStore } from './pg-durable-store.js';

const CONNECTION = process.env['DATABASE_URL'] ?? '';
if (!CONNECTION && (process.env['CI'] === 'true' || process.env['REQUIRE_LIVE_TESTS'] === '1')) {
  throw new Error('webhook-delivery-durable-path.live.test requires DATABASE_URL (no silent skip)');
}

const EVENT = 'student.enrolled';

describe.skipIf(!CONNECTION)('webhook delivery durable path under the runtime role (live)', () => {
  let pool: pg.Pool;
  const tenantId = randomUUID();
  const otherTenant = randomUUID();
  const accountId = randomUUID();
  const webhookId = randomUUID();

  function serviceWith(status: number) {
    let sends = 0;
    const repository = new HybridDeveloperPortalRepository(
      new PgApiKeyStore(pool),
      new PgDeveloperPortalDurableStore(pool),
    );
    const service = new DeveloperPortalService(repository, DEFAULT_CONFIG, {
      httpFetch: async () => {
        sends += 1;
        await new Promise((resolve) => setTimeout(resolve, 20));
        return { status, ok: status < 300 };
      },
      signingSecretResolver: { resolveSigningSecret: async () => 'live-signing-secret' },
    });
    return { service, sends: () => sends };
  }

  async function row(id: string) {
    const { rows } = await withPgTenant(pool, tenantId, (client) =>
      client.query(
        `SELECT status, attempts, http_status, claimed_at IS NULL AS unclaimed,
                next_retry_at IS NOT NULL AS retry_scheduled
           FROM developer_portal_webhook_deliveries WHERE id = $1`,
        [id],
      ),
    );
    return rows[0] as Record<string, unknown> | undefined;
  }

  /** Worker cases insert the queued row directly so they do not depend on fan-out. */
  async function pendingDelivery(): Promise<{ id: string }> {
    const id = randomUUID();
    await withPgTenant(pool, tenantId, (client) =>
      client.query(
        `INSERT INTO developer_portal_webhook_deliveries (id, tenant_id, webhook_id, event, payload)
         VALUES ($1, $2, $3, $4, '{"id":"s1"}'::jsonb)`,
        [id, tenantId, webhookId, EVENT],
      ),
    );
    return { id };
  }

  function job(deliveryId: string) {
    return {
      tenantId,
      webhookId,
      deliveryId,
      event: EVENT,
      url: 'https://hooks.example.test/durable',
      body: { id: 's1' },
      attempt: 0,
    };
  }

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: CONNECTION, max: 8 });
    const role = await pool.query<{ u: string }>('SELECT current_user AS u');
    // The proof is only meaningful under the RLS-bound runtime role.
    expect(role.rows[0]?.u).toBe('proctira_app');
    await ensurePgTestTenant(pool, tenantId);
    await ensurePgTestTenant(pool, otherTenant);
    await withPlatformScope(pool, (client) =>
      client.query(
        `INSERT INTO developer_portal_accounts (id, name, email) VALUES ($1, 'Durable dev', $2)`,
        [accountId, `durable-${accountId}@example.test`],
      ),
    );
    await withPgTenant(pool, tenantId, (client) =>
      client.query(
        `INSERT INTO developer_portal_webhooks (id, tenant_id, account_id, url, events, secret_hash)
         VALUES ($1, $2, $3, 'https://hooks.example.test/durable', $4::jsonb, 'hash')`,
        [webhookId, tenantId, accountId, JSON.stringify([EVENT])],
      ),
    );
  });

  afterAll(async () => {
    await pool?.end();
  });

  it('fan-out persists a pending delivery for the tenant webhook', async () => {
    const { service } = serviceWith(200);
    const deliveries = await service.fanOutEvent(tenantId, EVENT, { id: 's1' });
    expect(deliveries).toHaveLength(1);
    expect(await row(deliveries[0]!.id)).toMatchObject({ status: 'pending', attempts: 0 });
  });

  it('two concurrent workers: exactly one send, row delivered and claim released', async () => {
    const { service, sends } = serviceWith(200);
    const delivery = await pendingDelivery();
    await Promise.all([
      service.processQueuedDelivery(tenantId, job(delivery!.id)),
      service.processQueuedDelivery(tenantId, job(delivery!.id)),
    ]);
    expect(sends()).toBe(1);
    expect(await row(delivery!.id)).toMatchObject({
      status: 'delivered',
      attempts: 1,
      http_status: 200,
      unclaimed: true,
    });
    // A redelivered message after success sends nothing.
    await service.processQueuedDelivery(tenantId, job(delivery!.id));
    expect(sends()).toBe(1);
  });

  it('a failed attempt leaves the row pending, unclaimed and scheduled for retry', async () => {
    const { service, sends } = serviceWith(503);
    const delivery = await pendingDelivery();
    await service.processQueuedDelivery(tenantId, job(delivery!.id));
    expect(sends()).toBe(1);
    expect(await row(delivery!.id)).toMatchObject({
      status: 'pending',
      attempts: 1,
      http_status: 503,
      unclaimed: true,
      retry_scheduled: true,
    });
    // The released claim lets the retry run straight away.
    await service.processQueuedDelivery(tenantId, job(delivery!.id));
    expect(sends()).toBe(2);
    expect(await row(delivery!.id)).toMatchObject({ attempts: 2, unclaimed: true });
  });

  it('a job carrying another tenant never sends or touches the row', async () => {
    const { service, sends } = serviceWith(200);
    const delivery = await pendingDelivery();
    await service.processQueuedDelivery(otherTenant, {
      ...job(delivery!.id),
      tenantId: otherTenant,
    });
    expect(sends()).toBe(0);
    expect(await row(delivery!.id)).toMatchObject({ status: 'pending', attempts: 0 });
  });
});
