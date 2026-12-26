/**
 * Owner decisions 2026-11-21 on retry counting and read state, on a real, migrated Postgres
 * (runtime app role, RLS enforced).
 *
 * PRC-L333: max_retries counts retries after the first attempt, so a failed row with
 * retry_count <= max_retries still has a retry left.
 *
 * Fails closed when CI=true or REQUIRE_LIVE_TESTS=1 and DATABASE_URL is unset (W3-TEST-03).
 */
import { randomUUID } from 'node:crypto';
import { ensurePgTestTenant } from '@proctira/database/test-fixtures';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DeliveryStatus } from './notification-repository.js';
import { HybridNotificationRepository } from './pg-notification-repository.js';

// Same contract as @proctira/testing requireLiveDatabaseUrl (not a dependency of this package).
const SUITE = 'notification-retry-read.live.test';
const DATABASE_URL = process.env['DATABASE_URL']?.trim() || undefined;
const liveRequired =
  process.env['ALLOW_LIVE_TEST_SKIP'] !== '1' &&
  (process.env['REQUIRE_LIVE_TESTS'] === '1' ||
    process.env['CI'] === 'true' ||
    process.env['CI'] === '1');
if (!DATABASE_URL && liveRequired) {
  throw new Error(`[W3-TEST-03] Live suite "${SUITE}" has no DATABASE_URL.`);
}
if (!DATABASE_URL) console.warn(`WARNING: [W3-TEST-03] ${SUITE} skipped (no DATABASE_URL).`);

describe.skipIf(!DATABASE_URL)('notification retry count and read state (live)', () => {
  let pool: pg.Pool;
  let repo: HybridNotificationRepository;

  beforeAll(() => {
    pool = new pg.Pool({ connectionString: DATABASE_URL });
    repo = new HybridNotificationRepository(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  async function notification(
    tenantId: string,
    over: { status: DeliveryStatus; retryCount: number; maxRetries: number },
  ) {
    const template = await repo.createTemplate({
      id: randomUUID(),
      tenantId,
      name: 'Fee reminder',
      channel: 'email',
      subject: 'Reminder',
      body: 'Hello {{name}}',
      variables: ['name'],
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    return repo.createNotification({
      id: randomUUID(),
      tenantId,
      channel: 'email',
      templateId: template.id,
      recipientUserId: `user-${randomUUID()}`,
      variables: { name: 'Asha' },
      priority: 'normal',
      sentAt: new Date(),
      deliveredAt: null,
      readAt: null,
      failedAt: over.status === 'failed' ? new Date() : null,
      failureReason: over.status === 'failed' ? 'transient' : null,
      webhookUrl: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      ...over,
    });
  }

  it('PRC-L333: retry_count = max_retries is still retryable; retry_count > max_retries is not', async () => {
    const tenantId = randomUUID();
    await ensurePgTestTenant(pool, tenantId);
    const lastRetry = await notification(tenantId, {
      status: 'failed',
      retryCount: 3,
      maxRetries: 3,
    });
    const exhausted = await notification(tenantId, {
      status: 'failed',
      retryCount: 4,
      maxRetries: 3,
    });
    const ids = (await repo.getRetryableNotifications(tenantId)).map((n) => n.id);
    expect(ids).toContain(lastRetry.id);
    expect(ids).not.toContain(exhausted.id);
  });
});
