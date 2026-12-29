/**
 * PRC-L555 — a grading scale's bands are contiguous integer bands covering 0-100, on a real,
 * migrated Postgres (runtime app role, RLS enforced).
 *
 * db/sql/270 stopped overlaps, but a scale could still leave a gap or stop short of 0/100.
 * db/sql/380 adds a deferred constraint trigger (owner decision 2026-11-21): every band starts
 * on a whole percentage, the lowest starts at 0, the highest ends at 100, and each band starts
 * 0.01 after the previous one ends. It is checked at COMMIT (23514), so a scale is written in
 * one transaction.
 *
 * Fails closed when CI=true or REQUIRE_LIVE_TESTS=1 and DATABASE_URL is unset (W3-TEST-03).
 */
import { randomUUID } from 'node:crypto';
import { requireLiveDatabaseUrl } from '@proctira/testing/live-database';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withPgTenant } from './pg-tenant.js';
import { ensurePgTestTenant } from './test-fixtures.js';

const DATABASE_URL = requireLiveDatabaseUrl({ suite: 'grading-band-coverage.live.test' });

type Band = readonly [label: string, min: number, max: number];

/** CBSE 9-point bands as seeded by db/seeds/003. */
const CBSE: readonly Band[] = [
  ['A1', 91, 100],
  ['A2', 81, 90.99],
  ['B1', 71, 80.99],
  ['B2', 61, 70.99],
  ['C1', 51, 60.99],
  ['C2', 41, 50.99],
  ['D', 33, 40.99],
  ['E1', 21, 32.99],
  ['E2', 0, 20.99],
];

describe.skipIf(!DATABASE_URL)('PRC-L555 grading band coverage (live)', () => {
  let pool: pg.Pool;

  beforeAll(() => {
    pool = new pg.Pool({ connectionString: DATABASE_URL });
  });

  afterAll(async () => {
    await pool.end();
  });

  async function scale() {
    const tenantId = randomUUID();
    await ensurePgTestTenant(pool, tenantId);
    const scaleId = randomUUID();
    await withPgTenant(pool, tenantId, async (client) => {
      const boardId = randomUUID();
      await client.query(
        `INSERT INTO boards (id, tenant_id, name, code, type) VALUES ($1, $2, 'Board', $3, 'STATE')`,
        [boardId, tenantId, `B-${boardId.slice(0, 8)}`],
      );
      await client.query(
        `INSERT INTO grading_scales (id, tenant_id, board_id, code, name) VALUES ($1, $2, $3, 'PCT', 'PCT')`,
        [scaleId, tenantId, boardId],
      );
    });
    return { tenantId, scaleId };
  }

  /** Writes all bands of a scale in one transaction. */
  function writeScale(tenantId: string, scaleId: string, bands: readonly Band[]) {
    return withPgTenant(pool, tenantId, async (client) => {
      for (const [label, min, max] of bands) {
        await client.query(
          `INSERT INTO grading_scale_bands (tenant_id, grading_scale_id, label, min_percent, max_percent)
           VALUES ($1, $2, $3, $4, $5)`,
          [tenantId, scaleId, label, min, max],
        );
      }
    });
  }

  it('the seeded CBSE 9-point scale is accepted', async () => {
    const fx = await scale();
    await expect(writeScale(fx.tenantId, fx.scaleId, CBSE)).resolves.toBeUndefined();
  });

  it('a gap between two bands is rejected at commit (23514)', async () => {
    const fx = await scale();
    await expect(
      writeScale(fx.tenantId, fx.scaleId, [
        ['A', 80, 100],
        ['B', 0, 70.99], // 71-79.99 maps to no band
      ]),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('a scale that stops short of 0 or 100 is rejected', async () => {
    const fx = await scale();
    await expect(
      writeScale(fx.tenantId, fx.scaleId, [
        ['A', 33, 100],
        ['B', 10, 32.99],
      ]),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(writeScale(fx.tenantId, fx.scaleId, [['A', 0, 99.99]])).rejects.toMatchObject({
      code: '23514',
    });
  });

  it('a band that does not start on a whole percentage is rejected', async () => {
    const fx = await scale();
    await expect(
      writeScale(fx.tenantId, fx.scaleId, [
        ['A', 40.5, 100],
        ['B', 0, 40.49],
      ]),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('deleting one band of a valid scale is rejected; deleting every band is allowed', async () => {
    const fx = await scale();
    await writeScale(fx.tenantId, fx.scaleId, CBSE);
    await expect(
      withPgTenant(pool, fx.tenantId, (client) =>
        client.query(
          `DELETE FROM grading_scale_bands WHERE grading_scale_id = $1 AND label = 'B1'`,
          [fx.scaleId],
        ),
      ),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      withPgTenant(pool, fx.tenantId, (client) =>
        client.query(`DELETE FROM grading_scale_bands WHERE grading_scale_id = $1`, [fx.scaleId]),
      ),
    ).resolves.toMatchObject({ rowCount: CBSE.length });
  });
});
