/**
 * PRC-L143: PgReportStore.listRunsPage puts the entitlement set in the SQL WHERE of
 * both the COUNT and the LIMIT/OFFSET query, inside one tenant transaction.
 */
import { describe, expect, it, vi } from 'vitest';

type QueryFn = (text: string, values?: unknown[]) => Promise<{ rows: unknown[] }>;

const tenantCalls: string[] = [];
vi.mock('@proctira/database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@proctira/database')>();
  return {
    ...actual,
    getSharedPgPool: () => null,
    createDatabaseSchemaReadinessCheck: () => async () => undefined,
    withPgTenant: async (
      pool: { query: QueryFn },
      tenantId: string,
      fn: (client: { query: QueryFn }) => Promise<unknown>,
    ) => {
      tenantCalls.push(tenantId);
      return fn(pool);
    },
  };
});

const { PgReportStore } = await import('./pg-report-store.js');

const TENANT = '00000000-0000-4000-8000-0000000001c5';

describe('PgReportStore.listRunsPage (PRC-L143)', () => {
  it('filters by entitled report keys before COUNT and LIMIT', async () => {
    const queries: Array<{ text: string; values: unknown[] }> = [];
    const pool = {
      query: vi.fn(async (text: string, values: unknown[] = []) => {
        queries.push({ text, values });
        return /COUNT\(\*\)/.test(text) ? { rows: [{ total: 2 }] } : { rows: [] };
      }),
      end: vi.fn(),
    };
    const store = new PgReportStore(pool as never);
    tenantCalls.length = 0;
    const result = await store.listRunsPage(
      TENANT,
      { reportKeys: ['fee_dues'] },
      { page: 2, pageSize: 10 },
    );
    expect(result.totalItems).toBe(2);
    expect(tenantCalls).toEqual([TENANT]);
    const count = queries.find((q) => /COUNT\(\*\)/.test(q.text))!;
    const page = queries.find((q) => /LIMIT/.test(q.text))!;
    for (const q of [count, page]) {
      expect(q.text).toMatch(/tenant_id = \$1 AND report_key = ANY\(\$2::text\[\]\)/);
      expect(q.values.slice(0, 2)).toEqual([TENANT, ['fee_dues']]);
    }
    expect(page.text).toMatch(/ORDER BY created_at DESC, id DESC\s+LIMIT \$3 OFFSET \$4/);
    expect(page.values.slice(2)).toEqual([10, 10]);
  });
});
