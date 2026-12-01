/**
 * D36 live proof: the reserved platform audit tenant (db/sql/360) never
 * satisfies a tenant-scoped RLS check for school data (db/sql/361).
 *
 * Without 361 a session bound to the reserved tenant can insert school rows
 * under it, and the platform-admin escape plus the reserved GUC reads every
 * school tenant's rows. 361 adds one RESTRICTIVE policy per RLS table (audit
 * tables and `tenants` exempt) that ANDs with every permissive policy.
 *
 * Runs as the runtime role (DATABASE_URL, NOSUPERUSER NOBYPASSRLS). Every probe
 * runs in a transaction that is rolled back, so nothing is left behind even
 * when a probe unexpectedly succeeds.
 */
import { randomUUID } from 'node:crypto';
import { withPgTenant } from '@proctira/database';
import { ensurePgTestStudent } from '@proctira/database/test-fixtures';
import { requireLiveDatabaseUrl } from '@proctira/testing/live-database';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const DATABASE_URL = requireLiveDatabaseUrl({ suite: 'platform-audit-tenant.live.test' });

/** Same literal as @proctira/common PLATFORM_AUDIT_TENANT_ID (parity-tested there). */
const RESERVED = 'ffffffff-ffff-4fff-bfff-00000000d036';
const GUARD_POLICY = 'platform_tenant_never_school_data';
const EXEMPT = [
  'tenants',
  'audit_log_entries',
  'audit_log_archive',
  'audit_retention_configs',
  'audit_chain_heads',
  'audit_chain_cutover',
  'audit_ingest_queue',
];

type Gucs = Record<string, string>;

describe.skipIf(!DATABASE_URL)('D36 reserved platform audit tenant RLS guard (live)', () => {
  let pool: pg.Pool;
  const schoolTenant = randomUUID();
  const schoolStudent = randomUUID();

  /** Run `fn` with raw GUCs bound in a transaction that is always rolled back. */
  async function probe<T>(gucs: Gucs, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (const [name, value] of Object.entries(gucs)) {
        await client.query('SELECT set_config($1, $2, true)', [name, value]);
      }
      return await fn(client);
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
  }

  async function sqlState(gucs: Gucs, sql: string, params: unknown[]): Promise<string | null> {
    return probe(gucs, async (client) => {
      try {
        await client.query(sql, params);
        return null;
      } catch (error) {
        return (error as { code?: string }).code ?? 'unknown';
      }
    });
  }

  const insertStudent = `INSERT INTO students
      (id, tenant_id, first_name, last_name, date_of_birth, gender, custom_data)
    VALUES ($1::uuid, $2::uuid, 'Probe', 'Student', DATE '2012-01-01', 'unspecified', '{}'::jsonb)`;

  async function countSchoolStudents(gucs: Gucs): Promise<number> {
    return probe(gucs, async (client) => {
      const { rows } = await client.query<{ n: string }>(
        'SELECT count(*)::text AS n FROM students WHERE tenant_id = $1::uuid',
        [schoolTenant],
      );
      return Number(rows[0]!.n);
    });
  }

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: DATABASE_URL, max: 4 });
    await ensurePgTestStudent(pool, schoolTenant, schoolStudent);
  });

  afterAll(async () => {
    await pool.end();
  });

  it('premise: the reserved row exists and school tenant A has a student', async () => {
    const reserved = await probe({ 'app.tenant_id': RESERVED }, (client) =>
      client.query<{ is_platform: boolean; slug: string }>(
        'SELECT is_platform, slug FROM tenants WHERE id = $1::uuid',
        [RESERVED],
      ),
    );
    expect(reserved.rows).toEqual([{ is_platform: true, slug: '_platform-audit' }]);
    expect(await countSchoolStudents({ 'app.tenant_id': schoolTenant })).toBe(1);
  });

  it('a session bound to the reserved tenant cannot insert school data under it', async () => {
    expect(
      await sqlState({ 'app.tenant_id': RESERVED }, insertStudent, [randomUUID(), RESERVED]),
    ).toBe('42501');
    const count = await withPgTenant(pool, RESERVED, async (client) => {
      const { rows } = await client.query<{ n: string }>(
        'SELECT count(*)::text AS n FROM students',
      );
      return Number(rows[0]!.n);
    });
    expect(count).toBe(0);
  });

  it('platform-admin scope plus the reserved tenant GUC sees no school rows', async () => {
    // The platform-admin escape alone still sees A (proves the restrictive policy,
    // not a missing escape, is what hides the row below).
    expect(await countSchoolStudents({ 'app.platform_admin': '1' })).toBe(1);
    expect(
      await countSchoolStudents({ 'app.platform_admin': '1', 'app.tenant_id': RESERVED }),
    ).toBe(0);
  });

  it.each([
    ['uppercase', { 'app.platform_admin': '1', 'app.tenant_id': RESERVED.toUpperCase() }],
    ['space-padded', { 'app.platform_admin': '1', 'app.tenant_id': ` ${RESERVED} ` }],
    ['legacy GUC only', { 'app.platform_admin': '1', 'app.current_tenant_id': RESERVED }],
  ])('a %s reserved GUC is also refused', async (_label, gucs) => {
    expect(await countSchoolStudents(gucs)).toBe(0);
  });

  it('platform-admin scope without a tenant GUC cannot write a row under the reserved tenant', async () => {
    expect(
      await sqlState({ 'app.platform_admin': '1' }, insertStudent, [randomUUID(), RESERVED]),
    ).toBe('42501');
  });

  it('every non-exempt RLS table carries the restrictive guard; exempt tables do not', async () => {
    const { rows } = await pool.query<{ table_name: string; guarded: boolean }>(
      `SELECT n.nspname || '.' || c.relname AS table_name,
              EXISTS (
                SELECT 1 FROM pg_policy p
                 WHERE p.polrelid = c.oid AND p.polname = $1 AND NOT p.polpermissive
              ) AS guarded
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relrowsecurity
          AND c.relkind IN ('r', 'p')
          AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')`,
      [GUARD_POLICY],
    );
    expect(rows.length).toBeGreaterThan(EXEMPT.length);
    const exempt = new Set(EXEMPT.map((t) => `public.${t}`));
    const gaps = rows
      .filter((r) => !exempt.has(r.table_name) && !r.guarded)
      .map((r) => r.table_name);
    const exemptGuarded = rows.filter((r) => exempt.has(r.table_name) && r.guarded);
    expect(gaps).toEqual([]);
    expect(exemptGuarded).toEqual([]);
  });

  it('school tenant A still reads and writes its own rows (no regression)', async () => {
    expect(await countSchoolStudents({ 'app.tenant_id': schoolTenant })).toBe(1);
    expect(
      await sqlState({ 'app.tenant_id': schoolTenant }, insertStudent, [
        randomUUID(),
        schoolTenant,
      ]),
    ).toBeNull();
  });
});
