/**
 * PRC-L143: PgReportStore.listRunsPage against the real migrated schema (app role, RLS
 * on). The entitlement set runs in the SQL WHERE before COUNT and LIMIT/OFFSET, so a
 * caller entitled to 2 of 5 runs gets totalItems=2 and full pages; another tenant's runs
 * never count.
 */
import { randomUUID } from 'node:crypto';
import { getSharedPgPool } from '@proctira/database';
import { ensurePgTestTenant } from '@proctira/database/test-fixtures';
import { requireLiveDatabaseUrl } from '@proctira/testing/live-database';
import { beforeAll, describe, expect, it } from 'vitest';

import { PgReportStore } from './pg-report-store.js';
import type { ReportRunRecord } from './report-store.js';

const DATABASE_URL = requireLiveDatabaseUrl({ suite: 'pg-report-runs-page.live.test' });
const pool = DATABASE_URL ? getSharedPgPool(DATABASE_URL) : null;
const live = Boolean(DATABASE_URL) && pool !== null;

const tenantId = randomUUID();
const otherTenant = randomUUID();
const entitled: string[] = [];

function run(tenant: string, reportKey: string, i: number): ReportRunRecord {
  return {
    id: randomUUID(),
    tenantId: tenant,
    scheduleId: null,
    artifactId: null,
    reportKey,
    format: 'csv',
    source: 'manual',
    status: 'completed',
    sha256: null,
    objectKey: null,
    sizeBytes: null,
    error: null,
    createdAt: new Date(Date.UTC(2026, 2, 1, 8, 0, i)),
    completedAt: null,
  };
}

describe.skipIf(!live)('PgReportStore.listRunsPage (PRC-L143)', () => {
  const store = () => new PgReportStore(pool!);

  beforeAll(async () => {
    await ensurePgTestTenant(pool!, tenantId);
    await ensurePgTestTenant(pool!, otherTenant);
    const keys = ['exam_results', 'fee_dues', 'exam_results', 'fee_dues', 'exam_results'];
    for (const [i, key] of keys.entries()) {
      const record = run(tenantId, key, i);
      if (key === 'fee_dues') entitled.push(record.id);
      await store().insertRun(record);
    }
    await store().insertRun(run(otherTenant, 'fee_dues', 9));
  });

  it('counts and pages only entitled runs of this tenant, for every page size', async () => {
    for (let pageSize = 1; pageSize <= 3; pageSize += 1) {
      const seen: string[] = [];
      for (let page = 1; page <= 3; page += 1) {
        const result = await store().listRunsPage(
          tenantId,
          { reportKeys: ['fee_dues'] },
          { page, pageSize },
        );
        expect(result.totalItems).toBe(2);
        expect(result.data.length).toBe(Math.max(0, Math.min(pageSize, 2 - (page - 1) * pageSize)));
        seen.push(...result.data.map((r) => r.id));
      }
      // Newest first.
      expect(seen).toEqual([...entitled].reverse());
    }
  });

  it('an empty entitlement set matches nothing; no filter pages every run', async () => {
    expect(
      await store().listRunsPage(tenantId, { reportKeys: [] }, { page: 1, pageSize: 10 }),
    ).toEqual({ data: [], totalItems: 0 });
    const all = await store().listRunsPage(tenantId, {}, { page: 1, pageSize: 2 });
    expect(all.totalItems).toBe(5);
    expect(all.data).toHaveLength(2);
    expect((await store().listRuns(tenantId, { reportKeys: ['fee_dues'] })).length).toBe(2);
  });

  it('excluded report keys are left out before COUNT and LIMIT (PR-A review S-1)', async () => {
    const page = await store().listRunsPage(
      tenantId,
      { excludeReportKeys: ['exam_results'] },
      { page: 1, pageSize: 10 },
    );
    expect(page.totalItems).toBe(2);
    expect(page.data.map((r) => r.id)).toEqual([...entitled].reverse());
    expect((await store().listRuns(tenantId, { excludeReportKeys: ['exam_results'] })).length).toBe(
      2,
    );
  });
});
