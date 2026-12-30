/**
 * PRT-T09-2 (prod-readiness tests 2026-12-17, T9): a failed tenant provisioning
 * leaves nothing behind on Postgres, and the slug can be used again.
 *
 * On the func release the Keycloak admin call failed after the defaults seeder
 * had written the tenant's `tenant.settings` document. The rollback removed the
 * roles, but `discardProvisioningTenant` then hit
 * `control_plane_documents_tenant_fk`: the tenants row stayed `provisioning`, it
 * was listed by `GET /tenant-lifecycle`, and a retry with the same slug got 409.
 *
 * The subject pool is DATABASE_URL (the runtime role `proctira_app` in CI).
 * Skipped unless DATABASE_URL (or MIGRATOR_DATABASE_URL) is set, like the other
 * *.live.test.ts files here.
 */
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { PgTenantRepository } from './pg-tenant-repository.js';
import type { RoleEntity } from './roles-repository.js';
import { RolesAndSettingsSeeder } from './tenant-provisioner.js';
import type { TenantAdminProvisioner } from './tenant-service.js';
import { TenantService } from './tenant-service.js';
import { PgTenantSettingsStore } from './tenant-settings.js';

const SUBJECT_CONNECTION =
  process.env['DATABASE_URL'] ?? process.env['MIGRATOR_DATABASE_URL'] ?? '';
const FIXTURE_CONNECTION =
  process.env['MIGRATOR_DATABASE_URL'] ?? process.env['DATABASE_URL'] ?? '';
const describeLive = SUBJECT_CONNECTION ? describe : describe.skip;

const SLUG = `t09-rollback-${process.pid}-${Date.now().toString(36)}`;

/** Roles live in their own store; the defect is the settings document, so a stub suffices. */
const roles = {
  listRoles: async (): Promise<RoleEntity[]> => [{ id: 'admin' } as RoleEntity],
  deleteRole: async (): Promise<boolean> => true,
};

const input = {
  name: 'T9 Rollback Probe',
  slug: SLUG,
  admin: {
    firstName: 'Probe',
    lastName: 'Admin',
    email: `${SLUG}@example.test`,
    password: 'Temporary-Pass-123',
  },
};

describeLive('failed tenant provisioning on Postgres (live, PRT-T09-2)', () => {
  let subjectPool: pg.Pool;
  let fixturePool: pg.Pool;

  async function asPlatformAdmin<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await fixturePool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.platform_admin', '1', true)`);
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

  function service(provisioner: TenantAdminProvisioner): TenantService {
    return new TenantService(
      new PgTenantRepository(subjectPool),
      undefined,
      provisioner,
      new RolesAndSettingsSeeder(roles, new PgTenantSettingsStore(subjectPool)),
    );
  }

  beforeAll(() => {
    subjectPool = new pg.Pool({ connectionString: SUBJECT_CONNECTION, max: 3 });
    fixturePool = new pg.Pool({ connectionString: FIXTURE_CONNECTION, max: 2 });
  });

  afterAll(async () => {
    await asPlatformAdmin(async (c) => {
      const ids = await c.query<{ id: string }>(`SELECT id::text FROM tenants WHERE slug = $1`, [
        SLUG,
      ]);
      const tenantIds = ids.rows.map((r) => r.id);
      await c.query(
        `DELETE FROM control_plane_documents
          WHERE tenant_id = ANY($1::uuid[]) OR (collection = 'tenant.tenants' AND id = ANY($1))`,
        [tenantIds],
      );
      await c.query(`DELETE FROM tenants WHERE id = ANY($1::uuid[])`, [tenantIds]);
    }).catch(() => undefined);
    await subjectPool?.end();
    await fixturePool?.end();
  });

  it('leaves no tenants row and no documents, and the slug can be reused', async () => {
    const failing: TenantAdminProvisioner = {
      provisionTenantAdmin: async () => {
        throw new Error('Keycloak admin user creation failed (HTTP 401)');
      },
    };
    await expect(service(failing).createTenant(input)).rejects.toThrow(
      'Tenant admin provisioning failed; tenant was not activated',
    );

    const left = await asPlatformAdmin(async (c) => {
      const rows = await c.query<{ id: string; status: string }>(
        `SELECT id::text, status FROM tenants WHERE slug = $1`,
        [SLUG],
      );
      const docs = await c.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM control_plane_documents
          WHERE collection = 'tenant.tenants' AND data->>'slug' = $1`,
        [SLUG],
      );
      return { rows: rows.rows, tenantDocs: Number(docs.rows[0]?.n) };
    });
    expect(left).toEqual({ rows: [], tenantDocs: 0 });

    const working: TenantAdminProvisioner = {
      provisionTenantAdmin: async ({ tenantId }) => ({ adminUserId: `admin-of-${tenantId}` }),
    };
    const created = await service(working).createTenant(input);
    expect(created).toMatchObject({ slug: SLUG, status: 'active' });
  });
});
