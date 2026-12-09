/**
 * PRC-L086 / PRC-M184 — unit coverage for the SQL-side document operations
 * (find, deleteWhere, putMany, mutate) and the unique-index conflict mapping.
 * The Postgres behaviour is proven by the billing *.live.test.ts files; these
 * tests pin the statements and parameters sent to the pool.
 */
import { describe, expect, it } from 'vitest';
import {
  DocumentOwnershipConflictError,
  DocumentUniqueConflictError,
  PgDocumentCollection,
} from './pg-document-store';
import type { PgQueryable } from './pg-tenant';
const TENANT = '11111111-1111-4111-8111-111111111111';
type Doc = { name: string; v?: number };
interface Call {
  text: string;
  params: unknown[];
}
function recordingPool(
  respond: (sql: string, params: unknown[]) => unknown = () => ({ rows: [] }),
) {
  const calls: Call[] = [];
  const pool: PgQueryable = {
    query: async (text: string, params?: unknown[]) => {
      calls.push({ text, params: params ?? [] });
      const result = respond(text, params ?? []);
      if (result instanceof Error) throw result;
      return result as { rows: unknown[] };
    },
  };
  const find = (prefix: string) => calls.filter((c) => c.text.trimStart().startsWith(prefix));
  return { pool, calls, find };
}
const docRow = (id: string, data: Doc, extra: Record<string, unknown> = {}) => ({
  id,
  tenant_id: TENANT,
  data,
  created_at: new Date(0),
  updated_at: new Date(0),
  ...extra,
});
describe('PgDocumentCollection.find (PRC-L086)', () => {
  it('renders every filter kind as bound parameters and returns the window total', async () => {
    const { pool, find } = recordingPool((sql) =>
      sql.includes('COUNT(*) OVER ()')
        ? { rows: [docRow('a', { name: 'A' }, { __total: '7' })] }
        : { rows: [] },
    );
    const docs = new PgDocumentCollection<Doc>(pool, 'billing.plans');
    const out = await docs.find(
      { tenantId: TENANT },
      {
        equals: { status: 'active', live: true },
        iequals: { name: 'Gold' },
        in: { tier: ['a', 'b'] },
        notIn: { state: ['x'] },
        containsAny: { keys: ['name', 'code'], term: '50%_off\\' },
        timeGte: { at: new Date('2026-01-01T00:00:00Z') },
        timeLte: { at: new Date('2026-02-01T00:00:00Z') },
      },
      { orderBy: { key: 'rank', numeric: true, direction: 'desc' }, limit: 5.9, offset: -3 },
    );
    expect(out).toEqual({ rows: [{ name: 'A' }], total: 7 });
    const select = find('SELECT *, COUNT(*) OVER ()')[0]!;
    expect(select.text).toContain("data->>'status' = $");
    expect(select.text).toContain("lower(data->>'name') = lower($");
    expect(select.text).toContain("data->>'tier' = ANY($");
    expect(select.text).toContain("data->>'state' <> ALL($");
    expect(select.text).toContain("data->>'name' ILIKE $");
    expect(select.text).toContain("data->>'code' ILIKE $");
    expect(select.text).toContain("(data->>'at')::timestamptz >= $");
    expect(select.text).toContain("(data->>'at')::timestamptz <= $");
    expect(select.text).toContain("ORDER BY (data->>'rank')::numeric DESC NULLS LAST");
    expect(select.text).toMatch(/LIMIT \$\d+ OFFSET \$\d+$/);
    expect(select.params[0]).toBe('billing.plans');
    expect(select.params).toContain('true');
    expect(select.params).toContainEqual(['a', 'b']);
    expect(select.params).toContain('%50\\%\\_off\\\\%');
    expect(select.params).toContain('2026-01-01T00:00:00.000Z');
    expect(select.params.slice(-2)).toEqual([5, 0]);
  });
  it('defaults to created_at order and text keys order by code point', async () => {
    const { pool, find } = recordingPool();
    const docs = new PgDocumentCollection<Doc>(pool, 'c');
    expect(await docs.find({ tenantId: TENANT })).toEqual({ rows: [], total: 0 });
    await docs.find({ tenantId: TENANT }, {}, { orderBy: { key: 'name' } });
    const selects = find('SELECT *, COUNT(*) OVER ()');
    expect(selects[0]!.text).toContain('ORDER BY created_at ASC, id ASC');
    expect(selects[1]!.text).toContain(`ORDER BY (data->>'name') COLLATE "C" ASC NULLS LAST`);
  });
  it('counts separately when the offset is past the end', async () => {
    const { pool, find } = recordingPool((sql) =>
      sql.includes('COUNT(*)::int') ? { rows: [{ c: 4 }] } : { rows: [] },
    );
    const docs = new PgDocumentCollection<Doc>(pool, 'c');
    const out = await docs.find(
      { tenantId: TENANT },
      { equals: { name: 'n' } },
      { limit: 2, offset: 10 },
    );
    expect(out).toEqual({ rows: [], total: 4 });
    const count = find('SELECT COUNT(*)::int')[0]!;
    // The count reuses the filter parameters without LIMIT/OFFSET.
    expect(count.params).toEqual(['c', TENANT, 'n']);
    await docs.find({ tenantId: TENANT }, {}, { offset: 10 });
    expect(find('SELECT COUNT(*)::int')[1]!.params).toEqual(['c', TENANT]);
  });
  it('rejects a filter or order key that is not a plain property name', async () => {
    const { pool } = recordingPool();
    const docs = new PgDocumentCollection<Doc>(pool, 'c');
    await expect(
      docs.find({ tenantId: TENANT }, { equals: { "x' OR 1=1 --": 'v' } }),
    ).rejects.toThrow(/invalid document filter key/);
    await expect(docs.find({ tenantId: TENANT }, {}, { orderBy: { key: '1bad' } })).rejects.toThrow(
      /invalid document filter key/,
    );
  });
});
describe('PgDocumentCollection.deleteWhere / putMany (PRC-L086)', () => {
  it('deletes every match in one statement and returns the row count', async () => {
    const { pool, find } = recordingPool((sql) =>
      sql.startsWith('DELETE') ? { rows: [], rowCount: 3 } : { rows: [] },
    );
    const docs = new PgDocumentCollection<Doc>(pool, 'c');
    expect(await docs.deleteWhere({ tenantId: TENANT }, { in: { name: ['a'] } })).toBe(3);
    const del = find('DELETE')[0]!;
    expect(del.text).toContain("data->>'name' = ANY($3::text[])");
    expect(del.params).toEqual(['c', TENANT, ['a']]);
  });
  it('a delete with no rowCount reports 0', async () => {
    const { pool } = recordingPool();
    const docs = new PgDocumentCollection<Doc>(pool, 'c');
    expect(await docs.deleteWhere({ tenantId: TENANT }, {})).toBe(0);
  });
  it('putMany writes nothing for an empty list', async () => {
    const { pool, calls } = recordingPool();
    const docs = new PgDocumentCollection<Doc>(pool, 'c');
    expect(await docs.putMany([], TENANT)).toEqual([]);
    expect(calls).toHaveLength(0);
  });
  it('putMany writes each item with the owner and returns the stored data', async () => {
    const { pool, find } = recordingPool((sql, params) =>
      sql.trimStart().startsWith('INSERT')
        ? { rows: [docRow(String(params[1]), JSON.parse(String(params[3])) as Doc)] }
        : { rows: [] },
    );
    const docs = new PgDocumentCollection<Doc>(pool, 'c');
    const out = await docs.putMany(
      [
        { id: 'a', data: { name: 'A' } },
        { id: 'b', data: { name: 'B' } },
      ],
      TENANT,
    );
    expect(out).toEqual([{ name: 'A' }, { name: 'B' }]);
    const inserts = find('INSERT');
    expect(inserts.map((c) => c.params.slice(0, 3))).toEqual([
      ['c', 'a', TENANT],
      ['c', 'b', TENANT],
    ]);
    expect(inserts[0]!.text).toContain('tenant_id IS NOT DISTINCT FROM EXCLUDED.tenant_id');
  });
  it('putMany refuses an item owned by another scope', async () => {
    const { pool } = recordingPool();
    const docs = new PgDocumentCollection<Doc>(pool, 'c');
    await expect(docs.putMany([{ id: 'a', data: { name: 'A' } }], TENANT)).rejects.toBeInstanceOf(
      DocumentOwnershipConflictError,
    );
  });
});
describe('PgDocumentCollection.mutate (PRC-M184)', () => {
  it('locks the row, writes the next value and returns it', async () => {
    const { pool, find } = recordingPool((sql, params) => {
      const s = sql.trimStart();
      if (s.startsWith('SELECT * FROM control_plane_documents')) {
        return { rows: [docRow('a', { name: 'A', v: 1 })] };
      }
      if (s.startsWith('UPDATE')) {
        return { rows: [docRow('a', JSON.parse(String(params[2])) as Doc)] };
      }
      return { rows: [] };
    });
    const docs = new PgDocumentCollection<Doc>(pool, 'c');
    const out = await docs.mutate('a', { tenantId: TENANT }, (cur) => ({
      ...cur,
      v: (cur.v ?? 0) + 1,
    }));
    expect(out).toEqual({ name: 'A', v: 2 });
    expect(find('SELECT * FROM control_plane_documents')[0]!.text).toContain('FOR UPDATE');
    expect(find('UPDATE')[0]!.params).toEqual(['c', 'a', JSON.stringify({ name: 'A', v: 2 })]);
  });
  it('returns null when the document is not in scope and writes nothing', async () => {
    const { pool, find } = recordingPool();
    const docs = new PgDocumentCollection<Doc>(pool, 'c');
    expect(await docs.mutate('a', { tenantId: TENANT }, (cur) => cur)).toBeNull();
    expect(find('UPDATE')).toHaveLength(0);
  });
  it('writes nothing when fn returns the current value', async () => {
    const { pool, find } = recordingPool((sql) =>
      sql.trimStart().startsWith('SELECT * FROM control_plane_documents')
        ? { rows: [docRow('a', { name: 'A' })] }
        : { rows: [] },
    );
    const docs = new PgDocumentCollection<Doc>(pool, 'c');
    expect(await docs.mutate('a', { tenantId: TENANT }, (cur) => cur)).toEqual({ name: 'A' });
    expect(find('UPDATE')).toHaveLength(0);
  });
});
describe('unique-index conflicts (PRC-M184)', () => {
  it('a 23505 on a named index becomes DocumentUniqueConflictError', async () => {
    const dup = Object.assign(new Error('duplicate key'), {
      code: '23505',
      constraint: 'control_plane_documents_billing_plan_name_uidx',
    });
    const { pool } = recordingPool((sql) =>
      sql.trimStart().startsWith('INSERT') ? dup : { rows: [] },
    );
    const docs = new PgDocumentCollection<Doc>(pool, 'billing.plans');
    const err = await docs.insertIfAbsent('a', { name: 'A' }, TENANT).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DocumentUniqueConflictError);
    expect(err).toMatchObject({
      code: 'DOCUMENT_UNIQUE_CONFLICT',
      constraint: 'control_plane_documents_billing_plan_name_uidx',
    });
  });
  it('other errors pass through unchanged', async () => {
    const boom = Object.assign(new Error('boom'), { code: '23505' });
    const { pool } = recordingPool((sql) =>
      sql.trimStart().startsWith('INSERT') ? boom : { rows: [] },
    );
    const docs = new PgDocumentCollection<Doc>(pool, 'c');
    await expect(docs.put('a', { name: 'A' }, TENANT)).rejects.toBe(boom);
  });
});
