/**
 * AIT-T10-009: the consent retention sweep calls the db/sql/350 definer purge for every
 * tenant until nothing is left, skips a tenant another replica holds, and keeps going after
 * a tenant fails. The SQL rules (relationship end, legal holds) are proven live in
 * consent-retention.live.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { purgeExpiredConsentRecords, readConsentRetentionYears } from './consent-retention.js';
const T1 = '11111111-1111-4111-8111-111111111111';
const T2 = '22222222-2222-4222-8222-222222222222';
function fakePool(opts: { busy?: string[]; fail?: string[]; batches?: number[] } = {}) {
  const calls: Array<{ tenant: string; values: unknown[] }> = [];
  let tenant = '';
  const left = new Map<string, number[]>();
  const client = {
    async query(sql: string, values: unknown[] = []) {
      if (sql.includes("set_config('app.tenant_id'")) tenant = String(values[0]);
      if (/^(BEGIN|COMMIT|ROLLBACK)/.test(sql.trim()) || sql.includes('set_config')) {
        return { rows: [] };
      }
      if (sql.includes('FROM tenants ORDER BY id')) return { rows: [{ id: T1 }, { id: T2 }] };
      if (sql.includes('pg_try_advisory_xact_lock')) {
        return { rows: [{ ok: !(opts.busy?.includes(tenant) ?? false) }] };
      }
      if (sql.includes('privacy_purge_expired_consents')) {
        if (opts.fail?.includes(tenant)) throw new Error('boom');
        calls.push({ tenant, values });
        if (!left.has(tenant)) left.set(tenant, [...(opts.batches ?? [4, 2])]);
        return { rows: [{ n: left.get(tenant)?.shift() ?? 0 }] };
      }
      return { rows: [] };
    },
    release() {},
  };
  return { pool: { connect: async () => client, query: client.query }, calls };
}
describe('consent record retention (AIT-T10-009)', () => {
  it('defaults to 3 years and accepts a configured period', () => {
    expect(readConsentRetentionYears({})).toBe(3);
    expect(readConsentRetentionYears({ CONSENT_RETENTION_YEARS: '5' })).toBe(5);
    expect(() => readConsentRetentionYears({ CONSENT_RETENTION_YEARS: '0' })).toThrow();
    expect(() => readConsentRetentionYears({ CONSENT_RETENTION_YEARS: '2.5' })).toThrow();
  });
  it('purges each tenant through the definer function until a call deletes nothing', async () => {
    const { pool, calls } = fakePool();
    const r = await purgeExpiredConsentRecords(pool as never, { years: 3, studentsPerCall: 10 });
    expect(r).toMatchObject({ years: 3, tenants: 2, busyTenants: 0, deleted: 12, failures: [] });
    expect(calls).toHaveLength(6);
    for (const c of calls) expect(c.values).toEqual([3, 10]);
  });
  it('skips a tenant another replica is sweeping and reports a failed tenant', async () => {
    const { pool, calls } = fakePool({ busy: [T1], fail: [T2] });
    const r = await purgeExpiredConsentRecords(pool as never, { years: 3 });
    expect(r.busyTenants).toBe(1);
    expect(r.deleted).toBe(0);
    expect(r.failures).toEqual([{ tenantId: T2, error: 'boom' }]);
    expect(calls).toEqual([]);
  });
});
