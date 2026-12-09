/**
 * PRC-L118 (DR49) — hostels are linked to an institution and the
 * GET /hostel?institutionId= filter applies (db/sql/363).
 *
 * Before (RED, origin/main): hostels had no institution column, the create
 * body dropped institutionId and the list filter kept every hostel whose
 * institutionId was null, i.e. every hostel.
 * After (GREEN): a hostel stores its institution; the filter returns only
 * hostels linked to that institution; another tenant's (or an unknown)
 * institution is a 404 on create and the database rejects it on
 * hostels_institution_id_tenant_fk even with the service bypassed.
 *
 * Runs as the runtime role (DATABASE_URL = proctira_app, NOBYPASSRLS).
 */
import { randomUUID } from 'node:crypto';
import { withPgTenant } from '@proctira/database';
import { ensurePgTestTenant } from '@proctira/database/test-fixtures';
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hostelPlugin } from './hostel-plugin.js';
import { PgHostelRepository } from './pg-hostel-repository.js';

const DATABASE_URL = process.env['DATABASE_URL'] ?? '';
if (!DATABASE_URL && (process.env['CI'] === 'true' || process.env['REQUIRE_LIVE_TESTS'] === '1')) {
  throw new Error('hostel-institution-link.live.test requires DATABASE_URL (no silent skip)');
}

async function seedInstitution(pool: pg.Pool, tenantId: string): Promise<string> {
  const areaId = randomUUID();
  const institutionId = randomUUID();
  await withPgTenant(pool, tenantId, async (client) => {
    await client.query(
      `INSERT INTO geographic_areas (id, tenant_id, name, code, level, parent_id, path, lft, rgt)
       VALUES ($1, $2, 'Root', $3, 0, NULL, '/', 1, 2)`,
      [areaId, tenantId, `R-${areaId.slice(0, 8)}`],
    );
    await client.query(
      `INSERT INTO institutions (id, tenant_id, name, code, area_id, type, sector, ownership, status)
       VALUES ($1, $2, 'Hostel School', $3, $4, 'SCHOOL', 'PUBLIC', 'GOVERNMENT', 'active')`,
      [institutionId, tenantId, `HS-${institutionId.slice(0, 8)}`, areaId],
    );
  });
  return institutionId;
}

describe.skipIf(!DATABASE_URL)('PRC-L118 hostel institution link (live Postgres)', () => {
  let pool: pg.Pool;
  let app: FastifyInstance;
  const tenantA = randomUUID();
  const tenantB = randomUUID();
  let schoolA1: string;
  let schoolA2: string;
  let schoolB: string;

  async function post(tenantId: string, payload: Record<string, unknown>) {
    return app.inject({
      method: 'POST',
      url: '/hostel',
      payload,
      headers: { 'x-test-tenant': tenantId },
    });
  }

  async function list(tenantId: string, query = '') {
    const res = await app.inject({
      method: 'GET',
      url: `/hostel${query}`,
      headers: { 'x-test-tenant': tenantId },
    });
    return res;
  }

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: DATABASE_URL });
    await ensurePgTestTenant(pool, tenantA);
    await ensurePgTestTenant(pool, tenantB);
    schoolA1 = await seedInstitution(pool, tenantA);
    schoolA2 = await seedInstitution(pool, tenantA);
    schoolB = await seedInstitution(pool, tenantB);
    app = Fastify({ logger: false });
    app.decorateRequest('tenantId', '');
    app.addHook('onRequest', async (request) => {
      const r = request as { tenantId?: string; user?: { sub: string; roles: string[] } };
      r.tenantId = String(request.headers['x-test-tenant'] ?? '');
      r.user = { sub: 'l118-live', roles: ['admin'] };
    });
    await app.register(hostelPlugin, {
      repository: new PgHostelRepository(pool),
      prefix: '/hostel',
    });
    await app.ready();
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
  });

  it('stores the institution and the filter returns only hostels linked to it', async () => {
    const linked = await post(tenantA, {
      name: 'North Hall',
      code: `N-${randomUUID().slice(0, 8)}`,
      institutionId: schoolA1,
    });
    expect(linked.statusCode, linked.body).toBe(201);
    expect(linked.json().institutionId).toBe(schoolA1);
    const other = await post(tenantA, {
      name: 'South Hall',
      code: `S-${randomUUID().slice(0, 8)}`,
      institutionId: schoolA2,
    });
    expect(other.statusCode, other.body).toBe(201);
    const unlinked = await post(tenantA, {
      name: 'Legacy Hall',
      code: `L-${randomUUID().slice(0, 8)}`,
    });
    expect(unlinked.statusCode, unlinked.body).toBe(201);
    expect(unlinked.json().institutionId).toBeNull();

    const filtered = await list(tenantA, `?institutionId=${schoolA1}`);
    expect(filtered.statusCode).toBe(200);
    expect((filtered.json().data as Array<{ id: string }>).map((h) => h.id)).toEqual([
      linked.json().id,
    ]);
    const all = await list(tenantA);
    expect((all.json().data as unknown[]).length).toBe(3);
  });

  it("another tenant's or an unknown institution is a 404 with the same body", async () => {
    const cross = await post(tenantA, {
      name: 'Cross Hall',
      code: `X-${randomUUID().slice(0, 8)}`,
      institutionId: schoolB,
    });
    const unknownId = randomUUID();
    const unknown = await post(tenantA, {
      name: 'Ghost Hall',
      code: `G-${randomUUID().slice(0, 8)}`,
      institutionId: unknownId,
    });
    expect(cross.statusCode).toBe(404);
    expect(unknown.statusCode).toBe(404);
    expect(cross.body.replaceAll(schoolB, '<id>')).toBe(unknown.body.replaceAll(unknownId, '<id>'));
  });

  it('the database rejects a cross-tenant institution with the service bypassed', async () => {
    await expect(
      withPgTenant(pool, tenantA, (client) =>
        client.query(
          `INSERT INTO hostels (id, tenant_id, name, code, institution_id)
           VALUES ($1, $2, 'Direct Hall', $3, $4)`,
          [randomUUID(), tenantA, `D-${randomUUID().slice(0, 8)}`, schoolB],
        ),
      ),
    ).rejects.toMatchObject({ code: '23503', constraint: 'hostels_institution_id_tenant_fk' });
  });

  it('a malformed institutionId filter is a 400', async () => {
    const res = await list(tenantA, '?institutionId=not-a-uuid');
    expect(res.statusCode).toBe(400);
  });
});
