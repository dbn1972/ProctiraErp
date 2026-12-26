/**
 * PRC-M290 / PRC-M155 (owner decision 2026-11-21) — live Postgres proof for
 * db/sql/379_institution_lookup_catalogue.sql.
 *
 * Before (RED, origin/main): no institution_lookup_catalogue table, so the
 * Prisma repository cannot list or check lookups, any UUID is stored as the
 * type, and stored codes ('Senior Secondary', 'private') are never remapped.
 * After (GREEN):
 *   - the catalogue holds exactly the rows DEFAULT_INSTITUTION_LOOKUPS mirrors;
 *   - the runtime role may read it but not UPDATE or DELETE it;
 *   - POST /institutions with a non-catalogue type is a 400 and stores no row;
 *   - re-applying 379 as the migrator remaps stored codes to catalogue ids
 *     (case, '-' and '_' insensitive), bumps version, and leaves unknown values
 *     and rows already holding ids unchanged. That run is inside a transaction
 *     that is rolled back, so other suites sharing the database never see it.
 *
 * Runs as the runtime role (DATABASE_URL = proctira_app, NOBYPASSRLS); the
 * remap uses MIGRATOR_DATABASE_URL (table owner), as apply-sql does.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPrismaClient, withPgTenant } from '@proctira/database';
import { ensurePgTestTenant } from '@proctira/database/test-fixtures';
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { institutionPlugin } from './institution-plugin.js';
import { DEFAULT_INSTITUTION_LOOKUPS } from './lookup-catalogue.js';
import { PrismaInstitutionRepository } from './prisma-institution-repository.js';

const DATABASE_URL = process.env['DATABASE_URL'] ?? '';
const MIGRATOR_DATABASE_URL = process.env['MIGRATOR_DATABASE_URL'] ?? '';
if (
  (!DATABASE_URL || !MIGRATOR_DATABASE_URL) &&
  (process.env['CI'] === 'true' || process.env['REQUIRE_LIVE_TESTS'] === '1')
) {
  throw new Error(
    'institution-lookup-catalogue.live.test requires DATABASE_URL and MIGRATOR_DATABASE_URL (no silent skip)',
  );
}

const PRIMARY = '00000000-0000-4000-8000-000000000010';
const PRE_PRIMARY = '00000000-0000-4000-8000-000000000013';
const SENIOR_SECONDARY = '00000000-0000-4000-8000-000000000014';
const SCHOOL = '00000000-0000-4000-8000-000000000015';
const SECTOR_PUBLIC = '00000000-0000-4000-8000-000000000020';
const SECTOR_PRIVATE = '00000000-0000-4000-8000-000000000021';
const SECTOR_GOVERNMENT = '00000000-0000-4000-8000-000000000023';
const OWN_GOVERNMENT = '00000000-0000-4000-8000-000000000030';
const OWN_PRIVATE = '00000000-0000-4000-8000-000000000031';
const OWN_MIXED = '00000000-0000-4000-8000-000000000032';

function load379(): string {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
  return readFileSync(path.join(root, 'db/sql/379_institution_lookup_catalogue.sql'), 'utf8');
}

describe.skipIf(!DATABASE_URL || !MIGRATOR_DATABASE_URL)(
  'PRC-M290 institution lookup catalogue (live Postgres)',
  () => {
    let pool: pg.Pool;
    let migrator: pg.Pool;
    let prisma: ReturnType<typeof createPrismaClient>;
    let app: FastifyInstance;
    const tenantId = randomUUID();
    let areaId: string;

    async function insertInstitution(
      type: string,
      sector: string,
      ownership: string,
    ): Promise<string> {
      const id = randomUUID();
      await withPgTenant(pool, tenantId, (client) =>
        client.query(
          `INSERT INTO institutions (id, tenant_id, name, code, area_id, type, sector, ownership, status)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'active')`,
          [
            id,
            tenantId,
            `M290 ${id.slice(0, 8)}`,
            `M290-${id.slice(0, 8)}`,
            areaId,
            type,
            sector,
            ownership,
          ],
        ),
      );
      return id;
    }

    beforeAll(async () => {
      pool = new pg.Pool({ connectionString: DATABASE_URL });
      migrator = new pg.Pool({ connectionString: MIGRATOR_DATABASE_URL });
      prisma = createPrismaClient({ datasourceUrl: DATABASE_URL });
      await ensurePgTestTenant(pool, tenantId);
      areaId = randomUUID();
      await withPgTenant(pool, tenantId, (client) =>
        client.query(
          `INSERT INTO geographic_areas (id, tenant_id, name, code, level, parent_id, path, lft, rgt)
           VALUES ($1, $2, 'M290 area', $3, 0, NULL, $4, 1, 2)`,
          [areaId, tenantId, `A-${areaId.slice(0, 8)}`, `/${areaId}`],
        ),
      );
      app = Fastify({ logger: false });
      app.decorateRequest('tenantId', '');
      app.addHook('onRequest', async (request) => {
        (request as { tenantId?: string }).tenantId = String(
          request.headers['x-test-tenant'] ?? '',
        );
      });
      await app.register(institutionPlugin, {
        repository: new PrismaInstitutionRepository(prisma),
        academics: false,
      });
      await app.ready();
    });

    afterAll(async () => {
      await app?.close();
      await prisma?.$disconnect();
      await pool?.end();
      await migrator?.end();
    });

    it('the catalogue matches DEFAULT_INSTITUTION_LOOKUPS and is served by GET /institutions/lookups', async () => {
      const { rows } = await pool.query(
        `SELECT id::text AS id, kind, code, name FROM institution_lookup_catalogue
          WHERE active ORDER BY kind, sort_order, name`,
      );
      const byKind = (kind: string) => DEFAULT_INSTITUTION_LOOKUPS.filter((e) => e.kind === kind);
      expect(rows).toEqual([...byKind('ownership'), ...byKind('sector'), ...byKind('type')]);

      const res = await app.inject({
        method: 'GET',
        url: '/institutions/lookups',
        headers: { 'x-test-tenant': tenantId },
      });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toEqual({
        types: byKind('type'),
        sectors: byKind('sector'),
        ownerships: byKind('ownership'),
      });
    });

    it('the runtime role cannot UPDATE or DELETE catalogue rows', async () => {
      await expect(
        pool.query(`UPDATE institution_lookup_catalogue SET name = 'x' WHERE id = $1`, [PRIMARY]),
      ).rejects.toMatchObject({ code: '42501' });
      await expect(
        pool.query(`DELETE FROM institution_lookup_catalogue WHERE id = $1`, [PRIMARY]),
      ).rejects.toMatchObject({ code: '42501' });
    });

    it('POST /institutions: catalogue ids 201; a non-catalogue type or a sector id as ownership is a 400 and stores nothing', async () => {
      const body = (overrides: Record<string, string>) => {
        const suffix = randomUUID().slice(0, 8);
        return {
          name: `M290 api ${suffix}`,
          code: `M290A-${suffix}`,
          areaId,
          typeId: PRIMARY,
          sectorId: SECTOR_PRIVATE,
          ownershipId: OWN_PRIVATE,
          ...overrides,
        };
      };
      const post = (payload: Record<string, unknown>) =>
        app.inject({
          method: 'POST',
          url: '/institutions',
          payload,
          headers: { 'x-test-tenant': tenantId },
        });

      const ok = await post(body({}));
      expect(ok.statusCode, ok.body).toBe(201);

      const badCode = `M290B-${randomUUID().slice(0, 8)}`;
      const bad = await post({
        ...body({ typeId: randomUUID(), ownershipId: SECTOR_PRIVATE }),
        code: badCode,
      });
      expect(bad.statusCode, bad.body).toBe(400);
      expect(
        (bad.json() as { errors: Array<{ field: string }> }).errors.map((e) => e.field),
      ).toEqual(['typeId', 'ownershipId']);
      const stored = await withPgTenant(pool, tenantId, (client) =>
        client.query(`SELECT 1 FROM institutions WHERE tenant_id = $1 AND code = $2`, [
          tenantId,
          badCode,
        ]),
      );
      expect(stored.rowCount).toBe(0);
    });

    it('re-applying 379 remaps stored codes to catalogue ids, bumps version, and leaves unknown values alone', async () => {
      const senior = await insertInstitution('Senior Secondary', 'private', 'PRIVATE');
      const generic = await insertInstitution('school', 'government', 'government');
      const prePrimary = await insertInstitution('Pre-Primary', 'Public', 'Mixed');
      const unknown = await insertInstitution('Higher Secondary', 'PRIVATE', 'co-op');
      const already = await insertInstitution(PRIMARY, SECTOR_PUBLIC, OWN_GOVERNMENT);

      const client = await migrator.connect();
      try {
        await client.query('BEGIN');
        await client.query(`SET LOCAL lock_timeout = '5s'`);
        await client.query(`SET LOCAL statement_timeout = '60s'`);
        await client.query(load379());
        await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);
        const { rows } = await client.query(
          `SELECT id::text AS id, type, sector, ownership, version
             FROM institutions WHERE tenant_id = $1 AND id = ANY($2::uuid[])`,
          [tenantId, [senior, generic, prePrimary, unknown, already]],
        );
        const row = (id: string) => rows.find((r) => r.id === id);
        expect(row(senior)).toMatchObject({
          type: SENIOR_SECONDARY,
          sector: SECTOR_PRIVATE,
          ownership: OWN_PRIVATE,
          version: 2,
        });
        expect(row(generic)).toMatchObject({
          type: SCHOOL,
          sector: SECTOR_GOVERNMENT,
          ownership: OWN_GOVERNMENT,
          version: 2,
        });
        expect(row(prePrimary)).toMatchObject({
          type: PRE_PRIMARY,
          sector: SECTOR_PUBLIC,
          ownership: OWN_MIXED,
          version: 2,
        });
        // Partly mapped: the sector matches, the type and ownership stay as stored.
        expect(row(unknown)).toMatchObject({
          type: 'Higher Secondary',
          sector: SECTOR_PRIVATE,
          ownership: 'co-op',
          version: 2,
        });
        expect(row(already)).toMatchObject({
          type: PRIMARY,
          sector: SECTOR_PUBLIC,
          ownership: OWN_GOVERNMENT,
          version: 1,
        });
        const { rows: force } = await client.query(
          `SELECT relforcerowsecurity FROM pg_class WHERE oid = 'public.institutions'::regclass`,
        );
        expect(force[0]?.relforcerowsecurity).toBe(true);
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    });
  },
);
