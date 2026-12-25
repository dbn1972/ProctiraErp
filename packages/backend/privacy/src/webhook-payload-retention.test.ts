/**
 * PRC-M212: webhook delivery payloads older than 90 days (owner decision 2026-11-21) are
 * cleared per tenant while the delivery row (metadata) stays; a held tenant is skipped.
 */
import { describe, expect, it } from 'vitest';
import {
  purgeExpiredWebhookPayloads,
  readWebhookPayloadRetentionDays,
  webhookPayloadRetentionCutoff,
} from './webhook-payload-retention.js';
const T1 = '11111111-1111-4111-8111-111111111111';
const T2 = '22222222-2222-4222-8222-222222222222';
function fakePool(opts: { held?: string[]; busy?: string[]; rowCounts?: number[] } = {}) {
  const updates: Array<{ sql: string; values: unknown[] }> = [];
  let tenant = '';
  const client = {
    async query(sql: string, values: unknown[] = []) {
      if (sql.includes("set_config('app.tenant_id'")) tenant = String(values[0]);
      if (/^(BEGIN|COMMIT|ROLLBACK)/.test(sql.trim()) || sql.includes('set_config')) {
        return { rows: [] };
      }
      if (sql.includes('id = ANY ($1::uuid[]) ORDER BY id')) {
        const only = values[0] as string[] | null;
        return { rows: [{ id: T1 }, { id: T2 }].filter((r) => !only || only.includes(r.id)) };
      }
      if (sql.includes('AS held'))
        return { rows: [{ held: opts.held?.includes(tenant) ?? false }] };
      if (sql.includes('pg_try_advisory_xact_lock')) {
        return { rows: [{ ok: !(opts.busy?.includes(tenant) ?? false) }] };
      }
      if (sql.trim().startsWith('UPDATE')) {
        updates.push({ sql, values });
        return { rows: [], rowCount: opts.rowCounts?.[updates.length - 1] ?? 2 };
      }
      if (/^\s*DELETE/i.test(sql)) throw new Error('payload retention must not delete rows');
      return { rows: [] };
    },
    release() {},
  };
  return { pool: { connect: async () => client, query: client.query }, updates };
}
describe('webhook delivery payload retention (PRC-M212)', () => {
  it('defaults to 90 days and accepts a configured period', () => {
    expect(readWebhookPayloadRetentionDays({})).toBe(90);
    expect(readWebhookPayloadRetentionDays({ WEBHOOK_PAYLOAD_RETENTION_DAYS: '30' })).toBe(30);
    expect(() =>
      readWebhookPayloadRetentionDays({ WEBHOOK_PAYLOAD_RETENTION_DAYS: '0' }),
    ).toThrow();
    expect(() =>
      readWebhookPayloadRetentionDays({ WEBHOOK_PAYLOAD_RETENTION_DAYS: '1.5' }),
    ).toThrow();
    expect(webhookPayloadRetentionCutoff(90, new Date('2026-12-09T00:00:00Z')).toISOString()).toBe(
      '2026-09-10T00:00:00.000Z',
    );
  });

  it('clears the payload of old deliveries and keeps the rows', async () => {
    const { pool, updates } = fakePool();
    const r = await purgeExpiredWebhookPayloads(pool as never, {
      days: 90,
      now: new Date('2026-12-09T00:00:00Z'),
    });
    expect(r.tenants).toBe(2);
    expect(r.cleared).toBe(4);
    expect(updates).toHaveLength(2);
    for (const u of updates) {
      expect(u.sql).toContain("SET payload = '{}'::jsonb");
      expect(u.sql).toContain('created_at < $2');
      expect(u.values[1]).toEqual(new Date('2026-09-10T00:00:00Z'));
    }
  });

  it('skips a tenant under legal hold and one another replica is sweeping', async () => {
    const { pool, updates } = fakePool({ held: [T1], busy: [T2] });
    const r = await purgeExpiredWebhookPayloads(pool as never, { days: 90 });
    expect(r.heldTenants).toBe(1);
    expect(r.busyTenants).toBe(1);
    expect(updates).toEqual([]);
  });

  it('repeats full batches and stops after a short one', async () => {
    const { pool, updates } = fakePool({ held: [T2], rowCounts: [5, 5, 1] });
    const r = await purgeExpiredWebhookPayloads(pool as never, { days: 90, batchSize: 5 });
    expect(r.cleared).toBe(11);
    expect(updates).toHaveLength(3);
  });
});
