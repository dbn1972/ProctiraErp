/**
 * PRC-M212 live proof: under the runtime role, the sweep clears the payload of a webhook
 * delivery older than 90 days and keeps its metadata (event, status, http_status, attempts,
 * created_at); a recent delivery keeps its payload, and a tenant under legal hold is skipped.
 *
 * Skipped unless DATABASE_URL and MIGRATOR_DATABASE_URL are both set.
 */
import { randomUUID } from 'node:crypto';
import { ensurePgTestTenant } from '@proctira/database/test-fixtures';
import { requireLiveDatabaseUrl } from '@proctira/testing/live-database';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { purgeExpiredWebhookPayloads } from './webhook-payload-retention.js';
const DATABASE_URL = requireLiveDatabaseUrl({ suite: 'webhook-payload-retention.live.test' });
const MIGRATOR_DATABASE_URL = process.env['MIGRATOR_DATABASE_URL']?.trim();
const runtimePool = DATABASE_URL ? new pg.Pool({ connectionString: DATABASE_URL, max: 2 }) : null;
const ownerPool = MIGRATOR_DATABASE_URL
  ? new pg.Pool({ connectionString: MIGRATOR_DATABASE_URL, max: 2 })
  : null;
const live = Boolean(runtimePool && ownerPool);
afterAll(async () => {
  await runtimePool?.end();
  await ownerPool?.end();
});
async function owner(
  tenantId: string | null,
  text: string,
  params: unknown[] = [],
): Promise<Array<Record<string, unknown>>> {
  const client = await ownerPool!.connect();
  try {
    await client.query('BEGIN');
    if (tenantId) await client.query(`SELECT set_app_tenant_id($1)`, [tenantId]);
    else await client.query(`SELECT set_config('app.platform_admin', '1', true)`);
    const res = await client.query(text, params);
    await client.query('COMMIT');
    return res.rows as Array<Record<string, unknown>>;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}
const PAYLOAD = { studentId: 'stu-1', guardianEmail: 'guardian@example.test' };
/** A webhook with one 120-day-old failed delivery and one 10-day-old delivered one. */
async function seed(tenantId: string) {
  await ensurePgTestTenant(ownerPool!, tenantId);
  const accountId = randomUUID();
  await owner(
    null,
    `INSERT INTO developer_portal_accounts (id, name, email) VALUES ($1, 'M212 live', $2)`,
    [accountId, `m212-${accountId}@example.test`],
  );
  const webhookId = randomUUID();
  await owner(
    tenantId,
    `INSERT INTO developer_portal_webhooks (id, tenant_id, account_id, url, events, secret_hash)
     VALUES ($1, $2, $3, 'https://hooks.example.test/m212', '["student.created"]'::jsonb, 'h')`,
    [webhookId, tenantId, accountId],
  );
  const oldId = randomUUID();
  const recentId = randomUUID();
  await owner(
    tenantId,
    `INSERT INTO developer_portal_webhook_deliveries
       (id, tenant_id, webhook_id, event, payload, status, http_status, attempts, created_at)
     VALUES ($1, $3, $4, 'student.created', $5::jsonb, 'failed', 500, 3, now() - interval '120 days'),
            ($2, $3, $4, 'student.created', $5::jsonb, 'delivered', 200, 1, now() - interval '10 days')`,
    [oldId, recentId, tenantId, webhookId, JSON.stringify(PAYLOAD)],
  );
  return { oldId, recentId };
}
async function delivery(tenantId: string, id: string) {
  const rows = await owner(
    tenantId,
    `SELECT event, payload, status, http_status, attempts,
            created_at < now() - interval '100 days' AS old
       FROM developer_portal_webhook_deliveries WHERE id = $1`,
    [id],
  );
  return rows[0];
}
describe.skipIf(!live)('PRC-M212 webhook delivery payload retention (live)', () => {
  it('clears payloads older than 90 days and keeps the delivery metadata', async () => {
    const tenantId = randomUUID();
    const { oldId, recentId } = await seed(tenantId);
    const r = await purgeExpiredWebhookPayloads(runtimePool!, { days: 90, tenantIds: [tenantId] });
    expect(r.failures).toEqual([]);
    expect(r.cleared).toBe(1);
    expect(await delivery(tenantId, oldId)).toEqual({
      event: 'student.created',
      payload: {},
      status: 'failed',
      http_status: 500,
      attempts: 3,
      old: true,
    });
    expect(await delivery(tenantId, recentId)).toMatchObject({
      payload: PAYLOAD,
      status: 'delivered',
    });
    // A rerun finds nothing left to clear.
    const again = await purgeExpiredWebhookPayloads(runtimePool!, {
      days: 90,
      tenantIds: [tenantId],
    });
    expect(again.cleared).toBe(0);
  });

  it('skips a tenant under an active tenant-scope legal hold', async () => {
    const tenantId = randomUUID();
    const { oldId } = await seed(tenantId);
    await owner(
      tenantId,
      `INSERT INTO privacy_legal_holds (tenant_id, scope, reason, placed_by)
       VALUES ($1, 'tenant', 'live probe', 'live-test')`,
      [tenantId],
    );
    const r = await purgeExpiredWebhookPayloads(runtimePool!, { days: 90, tenantIds: [tenantId] });
    expect(r.heldTenants).toBe(1);
    expect(r.cleared).toBe(0);
    expect(await delivery(tenantId, oldId)).toMatchObject({ payload: PAYLOAD });
  });
});
