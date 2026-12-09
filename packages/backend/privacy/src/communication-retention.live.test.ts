/**
 * AIT-T10-008 / REV-SEC-101 live proof: the communication-log sweep keeps a parent message
 * whose sender (guardian) is under a subject hold, and still purges the tenant's other
 * expired rows. Migration 314 guards parent_messages.sender_user_id with a BEFORE DELETE
 * trigger that raises 23000 under a guardian hold; without the purge skipping those rows,
 * the tenant's whole sweep rolls back.
 *
 * Skipped unless DATABASE_URL and MIGRATOR_DATABASE_URL are both set.
 */
import { randomUUID } from 'node:crypto';
import { ensurePgTestStudent } from '@proctira/database/test-fixtures';
import { requireLiveDatabaseUrl } from '@proctira/testing/live-database';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { purgeExpiredCommunicationLogs } from './communication-retention.js';
const DATABASE_URL = requireLiveDatabaseUrl({ suite: 'communication-retention.live.test' });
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
  tenantId: string,
  text: string,
  params: unknown[] = [],
): Promise<Array<Record<string, unknown>>> {
  const client = await ownerPool!.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT set_app_tenant_id($1)`, [tenantId]);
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
const OLD = `now() - interval '24 months'`;
/** One expired row in each communication table, plus a parent message per sender. */
async function seed(tenantId: string, senders: string[]) {
  const studentId = randomUUID();
  await ensurePgTestStudent(ownerPool!, tenantId, studentId);
  await owner(
    tenantId,
    `INSERT INTO notifications (id, tenant_id, channel, template_id, recipient_user_id, status, created_at)
     VALUES ($1, $2, 'in_app', $3, 'guardian-x', 'sent', ${OLD})`,
    [randomUUID(), tenantId, randomUUID()],
  );
  await owner(
    tenantId,
    `INSERT INTO comms_delivery_log (id, tenant_id, channel, recipient_id, queued_at)
     VALUES ($1, $2, 'sms', 'guardian-x', ${OLD})`,
    [randomUUID(), tenantId],
  );
  const circularId = randomUUID();
  await owner(
    tenantId,
    `INSERT INTO comms_circulars (id, tenant_id, title, audience_type) VALUES ($1, $2, 'Old', 'all')`,
    [circularId, tenantId],
  );
  await owner(
    tenantId,
    `INSERT INTO comms_circular_acks (id, tenant_id, circular_id, recipient_id, created_at)
     VALUES ($1, $2, $3, 'guardian-x', ${OLD})`,
    [randomUUID(), tenantId, circularId],
  );
  const threadId = randomUUID();
  await owner(
    tenantId,
    `INSERT INTO parent_message_threads (id, tenant_id, student_id, subject, created_by)
     VALUES ($1, $2, $3, 'Old thread', 'guardian-x')`,
    [threadId, tenantId, studentId],
  );
  for (const sender of senders) {
    await owner(
      tenantId,
      `INSERT INTO parent_messages (id, thread_id, tenant_id, sender_user_id, body, created_at)
       VALUES ($1, $2, $3, $4, 'old message', ${OLD})`,
      [randomUUID(), threadId, tenantId, sender],
    );
  }
}
async function counts(tenantId: string) {
  const rows = await owner(
    tenantId,
    `SELECT (SELECT count(*)::int FROM notifications WHERE tenant_id = $1) AS notifications,
            (SELECT count(*)::int FROM comms_delivery_log WHERE tenant_id = $1) AS delivery,
            (SELECT count(*)::int FROM comms_circular_acks WHERE tenant_id = $1) AS acks,
            (SELECT array_agg(sender_user_id ORDER BY sender_user_id)
               FROM parent_messages WHERE tenant_id = $1) AS senders`,
    [tenantId],
  );
  return rows[0];
}
describe.skipIf(!live)('AIT-T10-008 communication retention under legal hold (live)', () => {
  it("keeps a held guardian's old message and still purges the tenant's other expired rows", async () => {
    const tenantId = randomUUID();
    await seed(tenantId, ['guardian-held', 'guardian-free']);
    await owner(
      tenantId,
      `INSERT INTO privacy_legal_holds (tenant_id, scope, subject_type, subject_id, reason, placed_by)
       VALUES ($1, 'subject', 'parent', 'guardian-held', 'live probe', 'live-test')`,
      [tenantId],
    );
    const r = await purgeExpiredCommunicationLogs(runtimePool!, {
      months: 18,
      tenantIds: [tenantId],
    });
    expect(r.tenants).toBe(1);
    expect(r.failures).toEqual([]);
    expect(await counts(tenantId)).toEqual({
      notifications: 0,
      delivery: 0,
      acks: 0,
      senders: ['guardian-held'],
    });
  });
});
