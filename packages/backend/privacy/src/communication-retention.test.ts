/**
 * AIT-T10-008: communication logs older than the D5 retention (18 months by default) are
 * deleted per tenant; a held tenant, and a held student's or held guardian sender's parent
 * messages, are kept.
 */
import { describe, expect, it } from 'vitest';
import {
  communicationRetentionCutoff,
  COMMUNICATION_RETENTION_TABLES,
  purgeExpiredCommunicationLogs,
  readCommunicationRetentionMonths,
} from './communication-retention.js';

const T1 = '11111111-1111-4111-8111-111111111111';
const T2 = '22222222-2222-4222-8222-222222222222';

function fakePool(opts: { held?: string[]; busy?: string[]; perTable?: number } = {}) {
  const deletes: Array<{ sql: string; values: unknown[] }> = [];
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
      if (sql.startsWith('DELETE FROM')) {
        deletes.push({ sql, values });
        return { rows: [], rowCount: opts.perTable ?? 2 };
      }
      return { rows: [] };
    },
    release() {},
  };
  return { pool: { connect: async () => client, query: client.query }, deletes };
}

describe('communication log retention (AIT-T10-008)', () => {
  it('defaults to 18 months and accepts a configured period', () => {
    expect(readCommunicationRetentionMonths({})).toBe(18);
    expect(readCommunicationRetentionMonths({ COMMUNICATION_RETENTION_MONTHS: '24' })).toBe(24);
    expect(() =>
      readCommunicationRetentionMonths({ COMMUNICATION_RETENTION_MONTHS: '0' }),
    ).toThrow();
    expect(communicationRetentionCutoff(18, new Date('2026-12-09T00:00:00Z')).toISOString()).toBe(
      '2025-06-09T00:00:00.000Z',
    );
  });

  it('deletes rows older than the cutoff from each communication table of each tenant', async () => {
    const { pool, deletes } = fakePool();
    const now = new Date('2026-12-09T00:00:00Z');
    const r = await purgeExpiredCommunicationLogs(pool as never, { months: 18, now });
    expect(COMMUNICATION_RETENTION_TABLES).toEqual([
      'notifications',
      'comms_delivery_log',
      'comms_circular_acks',
      'parent_messages',
    ]);
    expect(r.tenants).toBe(2);
    expect(r.deleted).toEqual({
      notifications: 4,
      comms_delivery_log: 4,
      comms_circular_acks: 4,
      parent_messages: 4,
    });
    expect(deletes).toHaveLength(8);
    for (const d of deletes) {
      expect(d.values[1]).toEqual(new Date('2025-06-09T00:00:00Z'));
      expect(d.sql).toMatch(/(created_at|queued_at) < \$2/);
    }
  });

  it('skips a tenant under legal hold and one another replica is sweeping', async () => {
    const { pool, deletes } = fakePool({ held: [T1], busy: [T2] });
    const r = await purgeExpiredCommunicationLogs(pool as never, { months: 18 });
    expect(r.heldTenants).toBe(1);
    expect(r.busyTenants).toBe(1);
    expect(deletes).toEqual([]);
  });

  it("keeps a held student's and a held guardian sender's parent messages", async () => {
    const { pool, deletes } = fakePool();
    await purgeExpiredCommunicationLogs(pool as never, { months: 18 });
    const pm = deletes.find((d) => d.sql.startsWith('DELETE FROM parent_messages'));
    expect(pm?.sql).toContain("h.scope = 'subject'");
    expect(pm?.sql).toContain("privacy_subject_kind(h.subject_type) = 'student'");
    expect(pm?.sql).toContain('h.subject_id = t.student_id::text');
    expect(pm?.sql).toContain("privacy_subject_kind(h.subject_type) = 'guardian'");
    expect(pm?.sql).toContain('h.subject_id = m.sender_user_id');
  });

  it('sweeps only the given tenants when tenantIds is set', async () => {
    const { pool, deletes } = fakePool();
    const r = await purgeExpiredCommunicationLogs(pool as never, { months: 18, tenantIds: [T2] });
    expect(r.tenants).toBe(1);
    expect(deletes).toHaveLength(4);
  });
  it('stops a table after a batch shorter than the limit', async () => {
    const { pool, deletes } = fakePool({ held: [T2], perTable: 3 });
    const r = await purgeExpiredCommunicationLogs(pool as never, { months: 18, batchSize: 5 });
    expect(r.deleted['notifications']).toBe(3);
    expect(deletes).toHaveLength(4);
  });
});
