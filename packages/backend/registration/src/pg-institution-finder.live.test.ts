/**
 * PRC-L140: the public institution finder filters in SQL against the real migrated
 * schema (app role, RLS on). Results must equal the JS reference: same rows for the
 * area/type/grade/search filters, inactive schools excluded, and the localeCompare /
 * distance order unchanged.
 */
import { randomUUID } from 'node:crypto';
import { getSharedPgPool, withPgTenant } from '@proctira/database';
import { ensurePgTestTenant } from '@proctira/database/test-fixtures';
import { beforeAll, describe, expect, it } from 'vitest';

import { PgRegistrationRepository } from './pg-registration-repository.js';

const SUITE = 'pg-institution-finder.live.test';
const DATABASE_URL = process.env['DATABASE_URL']?.trim() || undefined;
// Same W3-TEST-03 rule as public-submit-privileges.live.test.ts: no silent skip in CI.
const liveRequired =
  process.env['ALLOW_LIVE_TEST_SKIP'] !== '1' &&
  (process.env['REQUIRE_LIVE_TESTS'] === '1' ||
    process.env['CI'] === 'true' ||
    process.env['CI'] === '1');
if (!DATABASE_URL && liveRequired) {
  throw new Error(`[W3-TEST-03] Live suite "${SUITE}" has no DATABASE_URL.`);
}
const pool = DATABASE_URL ? getSharedPgPool(DATABASE_URL) : null;
const live = Boolean(DATABASE_URL) && pool !== null;

const tenantId = randomUUID();
const north = randomUUID();
const south = randomUUID();
const grade9 = randomUUID();
const grade10 = randomUUID();
const period = randomUUID();
const ids = {
  zeta: randomUUID(),
  alpha: randomUUID(),
  beta: randomUUID(),
  closed: randomUUID(),
};

async function seed() {
  await ensurePgTestTenant(pool!, tenantId);
  const suffix = tenantId.slice(0, 8);
  await withPgTenant(pool!, tenantId, async (client) => {
    for (const [id, name, code] of [
      [north, 'Northfield', `N-${suffix}`],
      [south, 'Southgate', `S-${suffix}`],
    ] as const) {
      await client.query(
        `INSERT INTO geographic_areas (id, tenant_id, name, code, level, parent_id, path, lft, rgt)
         VALUES ($1, $2, $3, $4, 0, NULL, '/', 1, 2)`,
        [id, tenantId, name, code],
      );
    }
    const schools = [
      [ids.zeta, 'Zeta School', 'ZET', north, 'SCHOOL', 'active', 12.9716, 77.5946],
      [ids.alpha, 'alpha Academy', 'ALP', north, 'COLLEGE', 'active', 12.99, 77.6],
      [ids.beta, 'Beta School', 'BET', south, 'SCHOOL', 'active', null, null],
      [ids.closed, 'Alpha Closed', 'CLO', north, 'SCHOOL', 'inactive', null, null],
    ] as const;
    for (const [id, name, code, area, type, status, lat, lng] of schools) {
      await client.query(
        `INSERT INTO institutions
           (id, tenant_id, name, code, area_id, type, sector, ownership, status, custom_data)
         VALUES ($1, $2, $3, $4, $5, $6, 'PUBLIC', 'GOVERNMENT', $7, $8::jsonb)`,
        [
          id,
          tenantId,
          name,
          `${code}-${suffix}`,
          area,
          type,
          status,
          JSON.stringify(
            lat === null ? {} : { __profile: { latitude: String(lat), longitude: String(lng) } },
          ),
        ],
      );
    }
    await client.query(
      `INSERT INTO academic_periods (id, tenant_id, name, code, start_date, end_date, status)
       VALUES ($1, $2, 'AY', $3, '2026-04-01', '2027-03-31', 'active')`,
      [period, tenantId, `AY-${suffix}`],
    );
    for (const [id, name, order] of [
      [grade9, 'Grade 9', 9],
      [grade10, 'Grade 10', 10],
    ] as const) {
      await client.query(
        `INSERT INTO grades (id, tenant_id, name, code, "order") VALUES ($1, $2, $3, $4, $5)`,
        [id, tenantId, name, `G${order}-${suffix}`, order],
      );
    }
    for (const [school, grade] of [
      [ids.zeta, grade9],
      [ids.alpha, grade10],
      [ids.beta, grade9],
    ] as const) {
      await client.query(
        `INSERT INTO classes (id, tenant_id, institution_id, grade_id, academic_period_id, name, capacity)
         VALUES ($1, $2, $3, $4, $5, 'A', 40)`,
        [randomUUID(), tenantId, school, grade, period],
      );
    }
  });
}

describe.skipIf(!live)('PgRegistrationRepository institution finder in SQL (PRC-L140)', () => {
  const repo = () => new PgRegistrationRepository(pool!);
  const page = { page: 1, pageSize: 20 };

  beforeAll(async () => {
    await seed();
  });

  it('lists active schools only, in localeCompare name order', async () => {
    const result = await repo().searchSchools(tenantId, {}, page);
    expect(result.data.map((r) => r.id)).toEqual([ids.alpha, ids.beta, ids.zeta]);
    expect(result.meta.totalItems).toBe(3);
  });

  it('applies area, type, grade and name filters in SQL', async () => {
    const byArea = await repo().searchSchools(tenantId, { areaIds: [south] }, page);
    expect(byArea.data.map((r) => r.id)).toEqual([ids.beta]);
    const byType = await repo().searchSchools(tenantId, { schoolTypes: ['SCHOOL'] }, page);
    expect(byType.data.map((r) => r.id)).toEqual([ids.beta, ids.zeta]);
    const byGrade = await repo().searchSchools(tenantId, { gradeLevels: [grade10] }, page);
    expect(byGrade.data.map((r) => r.id)).toEqual([ids.alpha]);
    const byName = await repo().searchSchools(tenantId, { search: 'ALPHA' }, page);
    expect(byName.data.map((r) => r.id)).toEqual([ids.alpha]);
    // A malformed public id matches nothing instead of failing the uuid cast.
    const junk = await repo().searchSchools(tenantId, { areaIds: ['not-a-uuid'] }, page);
    expect(junk.data).toEqual([]);
  });

  it('keeps the haversine ranking for an origin search', async () => {
    const result = await repo().searchSchools(
      tenantId,
      { origin: { latitude: 12.9716, longitude: 77.5946, radiusKm: 50 } },
      page,
    );
    expect(result.data.map((r) => r.id)).toEqual([ids.zeta, ids.alpha]);
  });

  it('getInstitutionLocations searches name, code and area name in SQL', async () => {
    const byArea = await repo().getInstitutionLocations(tenantId, { search: 'southg' }, page);
    expect(byArea.data.map((r) => r.id)).toEqual([ids.beta]);
    const byCode = await repo().getInstitutionLocations(tenantId, { search: 'zet-' }, page);
    expect(byCode.data.map((r) => r.id)).toEqual([ids.zeta]);
  });
});
