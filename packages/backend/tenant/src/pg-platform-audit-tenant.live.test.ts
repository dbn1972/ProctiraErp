/**
 * D36 live proof: the reserved platform audit tenant (db/sql/360) never appears
 * in a tenant list or lookup, and the repository cannot rename or delete it.
 *
 * The row exists in `tenants` with `is_platform = true`. Before the repository
 * filtered `NOT is_platform`, `listTenants` returned it, every id/slug lookup
 * resolved it (so the console tenant pages, branding and the public resolver
 * would treat it as a school), and `updateTenant`/`deleteTenant` changed it.
 *
 * Subject pool = DATABASE_URL (runtime role). Fixture pool = MIGRATOR_DATABASE_URL
 * (owner), used only to read the row back and to restore it if a run before the
 * fix changed it.
 */
import { PLATFORM_AUDIT_TENANT_ID } from '@proctira/common';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { PgTenantRepository } from './pg-tenant-repository.js';
import { createPublicTenantResolver } from './public-tenant-resolver.js';
import { TenantService } from './tenant-service.js';
import { RecordingAdminProvisioner } from './test-admin-provisioner.js';

const SUBJECT_CONNECTION =
  process.env['DATABASE_URL'] ?? process.env['MIGRATOR_DATABASE_URL'] ?? '';
const FIXTURE_CONNECTION =
  process.env['MIGRATOR_DATABASE_URL'] ?? process.env['DATABASE_URL'] ?? '';
const describeLive = SUBJECT_CONNECTION ? describe : describe.skip;

const RESERVED_NAME = 'Proctira platform audit (reserved)';
const RESERVED_SLUG = '_platform-audit';

describeLive('D36 reserved platform audit tenant is hidden from the tenant repository', () => {
  let subjectPool: pg.Pool;
  let fixturePool: pg.Pool;
  let repo: PgTenantRepository;

  /** Owner connection bound to the reserved tenant (tenants is exempt from the 361 guard). */
  async function asReservedOwner<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await fixturePool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [
        PLATFORM_AUDIT_TENANT_ID,
      ]);
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async function readReservedRow(): Promise<{ name: string; deleted: boolean } | undefined> {
    return asReservedOwner(async (c) => {
      const { rows } = await c.query<{ name: string; deleted: boolean }>(
        `SELECT name, deleted_at IS NOT NULL AS deleted FROM tenants WHERE id = $1::uuid`,
        [PLATFORM_AUDIT_TENANT_ID],
      );
      return rows[0];
    });
  }

  /** Undo anything a pre-fix run did to the reserved row or its documents. */
  async function restoreReserved(): Promise<void> {
    await asReservedOwner((c) =>
      c.query(`UPDATE tenants SET name = $2, deleted_at = NULL WHERE id = $1::uuid`, [
        PLATFORM_AUDIT_TENANT_ID,
        RESERVED_NAME,
      ]),
    );
    const client = await fixturePool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.platform_admin', '1', true)`);
      await client.query(`DELETE FROM control_plane_documents WHERE id = $1`, [
        PLATFORM_AUDIT_TENANT_ID,
      ]);
      await client.query('COMMIT');
    } finally {
      client.release();
    }
  }

  beforeAll(async () => {
    subjectPool = new pg.Pool({ connectionString: SUBJECT_CONNECTION, max: 3 });
    fixturePool = new pg.Pool({ connectionString: FIXTURE_CONNECTION, max: 2 });
    repo = new PgTenantRepository(subjectPool);
    await restoreReserved();
  });

  afterAll(async () => {
    await restoreReserved().catch(() => undefined);
    await subjectPool?.end();
    await fixturePool?.end();
  });

  it('premise: the reserved row exists and is marked is_platform', async () => {
    const row = await asReservedOwner(async (c) => {
      const { rows } = await c.query<{ is_platform: boolean; slug: string }>(
        `SELECT is_platform, slug FROM tenants WHERE id = $1::uuid`,
        [PLATFORM_AUDIT_TENANT_ID],
      );
      return rows[0];
    });
    expect(row).toEqual({ is_platform: true, slug: RESERVED_SLUG });
  });

  it('listTenants never contains the reserved tenant', async () => {
    const page = await repo.listTenants({}, { page: 1, pageSize: 10_000 });
    expect(page.data.length).toBeGreaterThan(0);
    expect(page.data.map((t) => t.id)).not.toContain(PLATFORM_AUDIT_TENANT_ID);
    const search = await repo.listTenants({ search: 'platform audit' }, { page: 1, pageSize: 50 });
    expect(search.data.map((t) => t.id)).not.toContain(PLATFORM_AUDIT_TENANT_ID);
  });

  it('id and slug lookups do not resolve the reserved tenant', async () => {
    expect(await repo.findTenantById(PLATFORM_AUDIT_TENANT_ID)).toBeNull();
    expect(await repo.findTenantById(PLATFORM_AUDIT_TENANT_ID.toUpperCase())).toBeNull();
    expect(await repo.findTenantBySlug(RESERVED_SLUG)).toBeNull();
    expect(await repo.findTenantBySlugExact(RESERVED_SLUG)).toBeNull();
  });

  it('TenantService.getTenantById answers not found', async () => {
    const service = new TenantService(repo, undefined, new RecordingAdminProvisioner());
    await expect(service.getTenantById(PLATFORM_AUDIT_TENANT_ID)).rejects.toThrow(/not found/i);
  });

  it('the public tenant resolver does not resolve the reserved slug', async () => {
    // Also refused by the DNS-label test (leading underscore) before any lookup.
    const resolver = createPublicTenantResolver({ repository: repo, baseDomain: 'proctira.test' });
    expect(await resolver.resolveHostname(`${RESERVED_SLUG}.proctira.test`)).toBeNull();
  });

  it('updateTenant and deleteTenant leave the reserved row unchanged', async () => {
    expect(await repo.updateTenant(PLATFORM_AUDIT_TENANT_ID, { name: 'renamed' })).toBeNull();
    expect(await repo.deleteTenant(PLATFORM_AUDIT_TENANT_ID)).toBe(false);
    expect(await repo.discardProvisioningTenant(PLATFORM_AUDIT_TENANT_ID)).toBe(false);
    expect(await readReservedRow()).toEqual({ name: RESERVED_NAME, deleted: false });
  });
});
