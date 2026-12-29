/**
 * PRC-L140: the public institution finder pushes its filters into the SQL WHERE, and
 * keeps ordering (localeCompare by name, haversine by distance) and paging in JS, so
 * the public result order does not change.
 */
import { describe, expect, it, vi } from 'vitest';

type QueryFn = (text: string, values?: unknown[]) => Promise<{ rows: unknown[] }>;

vi.mock('@proctira/database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@proctira/database')>();
  return {
    ...actual,
    getSharedPgPool: () => null,
    createDatabaseSchemaReadinessCheck: () => async () => undefined,
    withPgTenant: async (
      pool: { query: QueryFn },
      _tenantId: string,
      fn: (client: { query: QueryFn }) => Promise<unknown>,
    ) => fn(pool),
  };
});

const { PgRegistrationRepository } = await import('./pg-registration-repository.js');

const TENANT = '00000000-0000-4000-8000-0000000002d1';

function row(id: string, name: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    tenant_id: TENANT,
    name,
    code: `C-${id}`,
    type_id: 'primary',
    type_name: 'primary',
    area_id: 'a1',
    area_name: 'North',
    status: 'active',
    latitude: null,
    longitude: null,
    address: null,
    available_grades: ['g1'],
    ...extra,
  };
}

function fakePool(rows: unknown[]) {
  const queries: Array<{ text: string; values: unknown[] }> = [];
  const pool = {
    query: vi.fn(async (text: string, values: unknown[] = []) => {
      queries.push({ text, values });
      return { rows };
    }),
    end: vi.fn(),
  };
  return { pool, queries };
}

describe('PgRegistrationRepository institution filters (PRC-L140)', () => {
  it('searchSchools sends area/type/grade/name filters as SQL parameters', async () => {
    const { pool, queries } = fakePool([]);
    const repo = new PgRegistrationRepository(pool as never);
    await repo.searchSchools(
      TENANT,
      { areaIds: ['a1', 'a2'], schoolTypes: ['primary'], gradeLevels: ['g1'], search: 'Ala' },
      { page: 1, pageSize: 20 },
    );
    const sql = queries.find((q) => /FROM institutions i/.test(q.text))!;
    expect(sql.text).toContain(`upper(i.status) IS DISTINCT FROM 'INACTIVE'`);
    expect(sql.text).toContain('i.area_id::text = ANY($3::text[])');
    expect(sql.text).toContain('i.type::text = ANY($4::text[])');
    expect(sql.text).toMatch(/gc\.grade_id::text = ANY\(\$5::text\[\]\)/);
    expect(sql.text).toContain('strpos(lower(i.name), lower($6)) > 0');
    expect(sql.values).toEqual([TENANT, null, ['a1', 'a2'], ['primary'], ['g1'], 'Ala']);
    // Filters come before GROUP BY; no LIMIT in SQL (paging stays in JS).
    expect(sql.text.indexOf('ANY($3')).toBeLessThan(sql.text.indexOf('GROUP BY'));
    expect(sql.text).not.toMatch(/\bLIMIT\b/);
  });

  it('an unfiltered finder read sends only the active-status predicate', async () => {
    const { pool, queries } = fakePool([]);
    const repo = new PgRegistrationRepository(pool as never);
    await repo.searchSchools(TENANT, {}, { page: 1, pageSize: 20 });
    const sql = queries.find((q) => /FROM institutions i/.test(q.text))!;
    expect(sql.values).toEqual([TENANT, null]);
    expect(sql.text).not.toContain('ANY(');
  });

  it('keeps the JS name order (golden order) for the rows SQL returns', async () => {
    // SQL orders by i.name, i.id (byte order); the public order is localeCompare.
    const { pool } = fakePool([
      row('3', 'Zeta School'),
      row('1', 'alpha Academy'),
      row('2', 'Beta College'),
      row('4', 'Éclair School'),
    ]);
    const repo = new PgRegistrationRepository(pool as never);
    const result = await repo.searchSchools(TENANT, {}, { page: 1, pageSize: 2 });
    const expected = ['Zeta School', 'alpha Academy', 'Beta College', 'Éclair School'].sort(
      (a, b) => a.localeCompare(b),
    );
    expect(result.meta.totalItems).toBe(4);
    expect(result.data.map((r) => r.name)).toEqual(expected.slice(0, 2));
    const page2 = await repo.searchSchools(TENANT, {}, { page: 2, pageSize: 2 });
    expect(page2.data.map((r) => r.name)).toEqual(expected.slice(2));
  });

  it('keeps the JS distance ranking for an origin search', async () => {
    const { pool } = fakePool([
      row('far', 'Far School', { latitude: 13.05, longitude: 77.65 }),
      row('near', 'Near School', { latitude: 12.972, longitude: 77.595 }),
      row('none', 'No Location School'),
    ]);
    const repo = new PgRegistrationRepository(pool as never);
    const result = await repo.searchSchools(
      TENANT,
      { origin: { latitude: 12.9716, longitude: 77.5946, radiusKm: 50 } },
      { page: 1, pageSize: 20 },
    );
    expect(result.data.map((r) => r.id)).toEqual(['near', 'far']);
  });

  it('getInstitutionLocations sends the name/code/area search to SQL', async () => {
    const { pool, queries } = fakePool([]);
    const repo = new PgRegistrationRepository(pool as never);
    await repo.getInstitutionLocations(TENANT, { search: 'nor' }, { page: 1, pageSize: 20 });
    const sql = queries.find((q) => /FROM institutions i/.test(q.text))!;
    expect(sql.text).toMatch(/strpos\(lower\(COALESCE\(a\.name, ''\)\), lower\(\$3\)\) > 0/);
    expect(sql.values).toEqual([TENANT, null, 'nor']);
  });

  it('PRC-M290: type names come from the catalogue without a cross-owner JOIN', async () => {
    const SENIOR = '00000000-0000-4000-8000-000000000014';
    const queries: string[] = [];
    const pool = {
      query: vi.fn(async (text: string) => {
        queries.push(text);
        if (/FROM institution_lookup_catalogue/.test(text)) {
          return { rows: [{ id: SENIOR, name: 'Senior Secondary' }] };
        }
        return {
          rows: [
            row('i1', 'Alpha', { type_id: SENIOR, type_name: undefined }),
            row('i2', 'Beta', { type_id: 'legacy_code', type_name: undefined }),
          ],
        };
      }),
      end: vi.fn(),
    };
    const repo = new PgRegistrationRepository(pool as never);
    const page = await repo.searchSchools(TENANT, {}, { page: 1, pageSize: 20 });
    expect(page.data.map((r) => [r.typeId, r.typeName])).toEqual([
      [SENIOR, 'Senior Secondary'],
      ['legacy_code', 'legacy_code'],
    ]);
    const main = queries.find((q) => /FROM institutions i/.test(q))!;
    expect(main).not.toMatch(/institution_lookup_catalogue/);
  });
});
