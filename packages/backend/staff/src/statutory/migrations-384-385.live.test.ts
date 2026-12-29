/**
 * PR-B6 live proof for db/sql/384 and 385 through PgStatutoryStore and PgStaffHrStore:
 * - tenant B cannot read tenant A's statutory profile, declaration or settings (RLS);
 * - payroll_statutory_settings is append-only (runtime role has no UPDATE/DELETE, and the
 *   trigger refuses both for the table owner too);
 * - version numbers are assigned per tenant on insert; a later version for the same
 *   effective date supersedes the earlier one (B6-SEM-1), and concurrent appends that race
 *   for one version number map to the typed 409 through UNIQUE (tenant_id, version);
 * - CHECK constraints reject malformed PAN/UAN, and basic_da_cents above the gross.
 * Skipped without DATABASE_URL.
 */
import { randomUUID } from 'node:crypto';

import { closeSharedPgPools, getSharedPgPool, withPgTenant } from '@proctira/database';
import { ensurePgTestTenant } from '@proctira/database/test-fixtures';
import { requireLiveDatabaseUrl } from '@proctira/testing/live-database';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';

import { PgStaffHrStore } from '../pg-hr-ops-store.js';
import { PgStatutoryStore } from './pg-statutory-store.js';
import { StatutorySettingsConflictError } from './statutory-store.js';

const DATABASE_URL = requireLiveDatabaseUrl({ suite: 'migrations-384-385.live.test' });
const pool = DATABASE_URL ? getSharedPgPool() : null;
const live = Boolean(DATABASE_URL) && pool !== null;
const MIGRATOR_URL = process.env.MIGRATOR_DATABASE_URL?.trim();

async function tenant(): Promise<string> {
  const id = randomUUID();
  await ensurePgTestTenant(pool!, id);
  return id;
}

async function seedStaff(tenantId: string): Promise<string> {
  const id = randomUUID();
  await withPgTenant(pool!, tenantId, async (client) => {
    await client.query(
      `INSERT INTO staff (id, tenant_id, first_name, last_name, date_of_birth, identity_number)
       VALUES ($1, $2, 'Stat', 'Fixture', '1990-01-01', $3)`,
      [id, tenantId, `B6-${id.slice(0, 8)}`],
    );
  });
  return id;
}

function profile(tenantId: string, staffId: string) {
  return {
    tenantId,
    staffId,
    uan: '100200300400',
    esiIpNumber: '3100123456',
    pan: 'ABCDE1234F',
    pfEnrolled: true,
    epsEligible: true,
    isPwd: false,
    gender: null,
    ptStateCode: 'ZZ',
    taxRegime: 'new' as const,
    updatedBy: 'live',
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

describe.skipIf(!live)('PR-B6 migrations 384-385 (live Postgres)', () => {
  const store = live ? new PgStatutoryStore(pool!) : (null as never);

  afterAll(async () => {
    await closeSharedPgPools();
  });

  it('tenant B cannot read tenant A profile, declaration or settings', async () => {
    const a = await tenant();
    const b = await tenant();
    const staffId = await seedStaff(a);
    await store.upsertProfile(profile(a, staffId));
    await store.upsertDeclaration({
      tenantId: a,
      staffId,
      taxYear: '2026-27',
      declared: { sec80cCents: 100, sec80dCents: 0, hraExemptCents: 0, otherCents: 0 },
      previousEmployerIncomeCents: 0,
      previousEmployerTdsCents: 0,
      updatedBy: 'live',
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await store.appendSettingsVersion({
      id: randomUUID(),
      tenantId: a,
      effectiveFrom: '2026-10-01',
      settings: { esi: { applicable: true } },
      note: null,
      createdBy: 'live',
    });
    expect((await store.getProfile(a, staffId))?.pan).toBe('ABCDE1234F');
    expect(await store.getProfile(b, staffId)).toBeNull();
    expect(await store.listProfiles(b)).toEqual([]);
    expect(await store.getDeclaration(b, staffId, '2026-27')).toBeNull();
    expect(await store.listSettingsVersions(b)).toEqual([]);
    expect(await store.settingsFor(b, '2026-12-01')).toBeNull();
    // Raw read under tenant B's RLS context, without the explicit tenant filter.
    const raw = await withPgTenant(pool!, b, (c) =>
      c.query(`SELECT count(*)::int AS n FROM staff_statutory_profiles WHERE staff_id = $1`, [
        staffId,
      ]),
    );
    expect((raw.rows[0] as { n: number }).n).toBe(0);
    // Writing tenant A's staff id under tenant B fails (RLS WITH CHECK / tenant FK).
    await expect(store.upsertProfile(profile(b, staffId))).rejects.toThrow();
  });

  it('settings versions are per tenant, effective-dated and append-only', async () => {
    const a = await tenant();
    const v1 = await store.appendSettingsVersion({
      id: randomUUID(),
      tenantId: a,
      effectiveFrom: '2026-10-01',
      settings: {},
      note: 'first',
      createdBy: 'live',
    });
    const v2 = await store.appendSettingsVersion({
      id: randomUUID(),
      tenantId: a,
      effectiveFrom: '2026-12-01',
      settings: { esi: { applicable: true } },
      note: null,
      createdBy: 'live',
    });
    expect([v1.version, v2.version]).toEqual([1, 2]);
    expect((await store.settingsFor(a, '2026-11-01'))?.version).toBe(1);
    expect((await store.settingsFor(a, '2026-12-01'))?.version).toBe(2);
    expect(await store.settingsFor(a, '2026-09-01')).toBeNull();
    // B6-SEM-1: a correction for the same month is a new version and wins.
    const v3 = await store.appendSettingsVersion({
      id: randomUUID(),
      tenantId: a,
      effectiveFrom: '2026-12-01',
      settings: {},
      note: 'correction',
      createdBy: 'live',
    });
    expect(v3.version).toBe(3);
    expect((await store.settingsFor(a, '2026-12-01'))?.version).toBe(3);
    expect((await store.settingsFor(a, '2027-01-01'))?.version).toBe(3);
    expect((await store.settingsFor(a, '2026-11-01'))?.version).toBe(1);
    // Runtime role: no UPDATE / DELETE privilege.
    await expect(
      withPgTenant(pool!, a, (c) =>
        c.query(`UPDATE payroll_statutory_settings SET note = 'x' WHERE tenant_id = $1`, [a]),
      ),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      withPgTenant(pool!, a, (c) =>
        c.query(`DELETE FROM payroll_statutory_settings WHERE tenant_id = $1`, [a]),
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('concurrent appends never share a version number (losers get the typed 409)', async () => {
    const a = await tenant();
    const results = await Promise.allSettled(
      Array.from({ length: 6 }, () =>
        store.appendSettingsVersion({
          id: randomUUID(),
          tenantId: a,
          effectiveFrom: '2026-10-01',
          settings: {},
          note: null,
          createdBy: 'live',
        }),
      ),
    );
    const won = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value.version] : []));
    expect(won.length).toBeGreaterThan(0);
    expect(new Set(won).size).toBe(won.length);
    for (const r of results) {
      if (r.status === 'rejected') expect(r.reason).toBeInstanceOf(StatutorySettingsConflictError);
    }
    const listed = (await store.listSettingsVersions(a)).map((v) => v.version);
    expect(listed.sort((x, y) => x - y)).toEqual([...won].sort((x, y) => x - y));
    expect((await store.settingsFor(a, '2026-10-01'))?.version).toBe(Math.max(...won));
  });

  it.skipIf(!MIGRATOR_URL)(
    'the append-only trigger refuses UPDATE and DELETE for the owner',
    async () => {
      const a = await tenant();
      await store.appendSettingsVersion({
        id: randomUUID(),
        tenantId: a,
        effectiveFrom: '2026-10-01',
        settings: {},
        note: null,
        createdBy: 'live',
      });
      const owner = new pg.Client({ connectionString: MIGRATOR_URL });
      await owner.connect();
      try {
        await owner.query(`SELECT set_config('app.tenant_id', $1, false)`, [a]);
        await expect(
          owner.query(`UPDATE payroll_statutory_settings SET note = 'x' WHERE tenant_id = $1`, [a]),
        ).rejects.toThrow(/append-only/);
        await expect(
          owner.query(`DELETE FROM payroll_statutory_settings WHERE tenant_id = $1`, [a]),
        ).rejects.toThrow(/append-only/);
      } finally {
        await owner.end();
      }
    },
  );

  it('CHECK constraints reject malformed identifiers and Basic + DA above the gross', async () => {
    const a = await tenant();
    const staffId = await seedStaff(a);
    await expect(
      store.upsertProfile({ ...profile(a, staffId), pan: 'abcde1234f' }),
    ).rejects.toMatchObject({
      code: '23514',
    });
    await expect(store.upsertProfile({ ...profile(a, staffId), uan: '12' })).rejects.toMatchObject({
      code: '23514',
    });
    const hr = new PgStaffHrStore(pool!);
    const base = {
      id: randomUUID(),
      tenantId: a,
      staffId,
      contractType: 'permanent' as const,
      startDate: '2026-01-01',
      endDate: null,
      salaryBand: '',
      monthlyGrossCents: 3_000_000,
      status: 'active' as const,
      notes: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const saved = await hr.createContract({ ...base, basicDaCents: 2_000_000 });
    expect(saved.basicDaCents).toBe(2_000_000);
    const legacy = await hr.createContract({ ...base, id: randomUUID() });
    expect(legacy.basicDaCents).toBeNull();
    await expect(
      hr.createContract({ ...base, id: randomUUID(), basicDaCents: 3_000_001 }),
    ).rejects.toMatchObject({ code: '23514' });
    const updated = await hr.updateContract(a, saved.id, { basicDaCents: 1_000_000 });
    expect(updated?.basicDaCents).toBe(1_000_000);
  });
});
