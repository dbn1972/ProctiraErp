/**
 * AIT-T06-001 — createTenant stores the configured IANA zone in tenants.timezone.
 *
 * db/sql/065 backfilled the column from config once and then set DEFAULT 'UTC',
 * so a tenant created later without the column resolved to UTC while its config
 * named the school's zone. Fake pool: records the SQL, no database needed.
 */
import { describe, expect, it } from 'vitest';
import { PgTenantRepository } from './pg-tenant-repository.js';
import type { TenantConfig } from './schemas.js';

type Call = { sql: string; params: unknown[] };

function fakePool() {
  const calls: Call[] = [];
  const pool = {
    calls,
    async query(sql: string, params: unknown[] = []) {
      calls.push({ sql, params });
      if (sql.includes('INSERT INTO tenants')) return { rows: [{ id: params[0] }] };
      if (sql.includes('INSERT INTO control_plane_documents')) {
        return {
          rows: [
            {
              id: params[1],
              tenant_id: params[2],
              data: JSON.parse(String(params[3])),
              created_at: new Date(),
              updated_at: new Date(),
            },
          ],
        };
      }
      return { rows: [] };
    },
    async connect() {
      return { query: pool.query, release: () => undefined };
    },
  };
  return pool;
}

const TENANT_ID = '6f1c1b2a-3d4e-4f50-8a61-7b8c9d0e1f2a';

function entity(locale: Record<string, unknown>) {
  return {
    id: TENANT_ID,
    name: 'Sunrise',
    slug: 'sunrise',
    status: 'active' as const,
    plan: 'standard',
    region: 'ap-south-1',
    config: {
      branding: {},
      locale: { defaultLocale: 'en-IN', supportedLocales: ['en-IN'], ...locale },
      features: {},
      security: {},
    } as unknown as TenantConfig,
    suspendedAt: null,
    suspendedReason: null,
    decommissionedAt: null,
    dataRetentionUntil: null,
    legalHold: false,
  };
}

function tenantInsert(pool: ReturnType<typeof fakePool>): Call {
  const call = pool.calls.find((c) => c.sql.includes('INSERT INTO tenants'));
  expect(call).toBeDefined();
  return call!;
}

describe('PgTenantRepository.createTenant timezone (AIT-T06-001)', () => {
  it('writes the configured locale timezone into tenants.timezone', async () => {
    const pool = fakePool();
    await new PgTenantRepository(pool as never).createTenant(entity({ timezone: 'Asia/Kolkata' }));
    const insert = tenantInsert(pool);
    expect(insert.sql).toMatch(/INSERT INTO tenants \([^)]*\btimezone\b/);
    expect(insert.params).toContain('Asia/Kolkata');
  });

  it('keeps the column default when the configured zone is not a valid IANA zone', async () => {
    const pool = fakePool();
    await new PgTenantRepository(pool as never).createTenant(entity({ timezone: 'Not/AZone' }));
    const insert = tenantInsert(pool);
    expect(insert.params).not.toContain('Not/AZone');
    expect(insert.params).toContain('UTC');
  });
});
