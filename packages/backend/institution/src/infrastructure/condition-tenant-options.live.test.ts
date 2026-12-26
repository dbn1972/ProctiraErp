/**
 * PRC-L120 — a tenant's facility condition options are authoritative, on a real, migrated
 * Postgres (runtime app role, RLS enforced).
 *
 * db/sql/106 pinned institution_infrastructure.condition to the four default values with a
 * CHECK, so a tenant-configured option could never be stored. db/sql/379 replaces the CHECK
 * with a trigger: a tenant with condition options may use only those; a tenant with none
 * gets the four defaults (Good, Fair, Needs repair, Unknown).
 *
 * Fails closed when CI=true or REQUIRE_LIVE_TESTS=1 and DATABASE_URL is unset (W3-TEST-03).
 */
import { randomUUID } from 'node:crypto';
import { withPgTenant } from '@proctira/database';
import { ensurePgTestTenant } from '@proctira/database/test-fixtures';
import { requireLiveDatabaseUrl } from '@proctira/testing/live-database';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const DATABASE_URL = requireLiveDatabaseUrl({ suite: 'condition-tenant-options.live.test' });

describe.skipIf(!DATABASE_URL)('PRC-L120 tenant facility condition options (live)', () => {
  let pool: pg.Pool;

  beforeAll(() => {
    pool = new pg.Pool({ connectionString: DATABASE_URL });
  });

  afterAll(async () => {
    await pool.end();
  });

  async function tenant(options: string[]): Promise<string> {
    const tenantId = randomUUID();
    await ensurePgTestTenant(pool, tenantId);
    await withPgTenant(pool, tenantId, async (client) => {
      for (const name of options) {
        await client.query(
          `INSERT INTO institution_condition_options (id, tenant_id, name) VALUES ($1, $2, $3)`,
          [randomUUID(), tenantId, name],
        );
      }
    });
    return tenantId;
  }

  function land(tenantId: string, condition: string) {
    return withPgTenant(pool, tenantId, (client) =>
      client.query(
        `INSERT INTO institution_infrastructure (id, tenant_id, institution_id, name, type, capacity, condition)
         VALUES ($1, $2, $3, 'Land', 'LAND', 10, $4) RETURNING id`,
        [randomUUID(), tenantId, randomUUID(), condition],
      ),
    );
  }

  it('a tenant-configured option outside the defaults can be stored', async () => {
    const tenantId = await tenant(['Excellent', 'Condemned']);
    await expect(land(tenantId, 'Excellent')).resolves.toMatchObject({ rowCount: 1 });
  });

  it('with options configured, a value outside the tenant list is rejected (23514)', async () => {
    const tenantId = await tenant(['Excellent', 'Condemned']);
    await expect(land(tenantId, 'Good')).rejects.toMatchObject({ code: '23514' });
  });

  it('without options, the four defaults apply', async () => {
    const tenantId = await tenant([]);
    await expect(land(tenantId, 'Needs repair')).resolves.toMatchObject({ rowCount: 1 });
    await expect(land(tenantId, 'Excellent')).rejects.toMatchObject({ code: '23514' });
  });

  it('an update to a value outside the tenant list is rejected', async () => {
    const tenantId = await tenant(['Excellent', 'Condemned']);
    const { rows } = await land(tenantId, 'Excellent');
    await expect(
      withPgTenant(pool, tenantId, (client) =>
        client.query(`UPDATE institution_infrastructure SET condition = 'Fair' WHERE id = $1`, [
          (rows[0] as { id: string }).id,
        ]),
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });
});
