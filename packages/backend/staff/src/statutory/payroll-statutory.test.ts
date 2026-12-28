/**
 * PR-B6: statutory deductions inside exportPayroll (needs CA verification).
 *
 * Expected values are derived from rules/*.json (see epf/esi/tds.test.ts for the
 * provenance of each rate) and the test-only `ZZ` PT table.
 */
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import { StaffHrService } from '../hr-service.js';
import { InMemoryStaffHrStore } from '../hr-store.js';
import { InMemoryStaffRepository } from '../in-memory-repository.js';
import { StaffService } from '../staff-service.js';
import { InMemoryStatutoryStore } from './in-memory-statutory-store.js';
import type { PtSlab } from './pt.js';
import type { PayrollStatutorySettings, StaffStatutoryProfile } from './statutory-store.js';

const ZZ: PtSlab[] = [
  { fromCents: 0, toCents: 999_999, amountCents: 0 },
  { fromCents: 1_000_000, toCents: 1_499_999, amountCents: 15_000 },
  { fromCents: 1_500_000, toCents: null, amountCents: 20_000, monthOverrides: { '02': 30_000 } },
];

async function setup(withStore = true) {
  const tenantId = randomUUID();
  const staffService = new StaffService(new InMemoryStaffRepository());
  const hrStore = new InMemoryStaffHrStore();
  const statutoryStore = new InMemoryStatutoryStore();
  const hr = new StaffHrService(hrStore, staffService, {
    statutoryStore: withStore ? statutoryStore : null,
  });
  const addStaff = async (o: { gross: number; basicDa?: number; dob?: string }) => {
    const staff = await staffService.create(tenantId, {
      firstName: 'Stat',
      lastName: randomUUID().slice(0, 6),
      dateOfBirth: o.dob ?? '1985-01-01',
      identityNumber: `ST-${randomUUID().slice(0, 8)}`,
      contactPhone: '+15550001',
      position: 'Teacher',
    });
    const contract = await hr.createContract(tenantId, {
      staffId: staff.id,
      contractType: 'permanent',
      startDate: '2026-01-01',
      monthlyGrossCents: o.gross,
      ...(o.basicDa !== undefined ? { basicDaCents: o.basicDa } : {}),
    });
    return { staffId: staff.id, contractId: contract.id };
  };
  const profile = (staffId: string, p: Partial<StaffStatutoryProfile> = {}) =>
    statutoryStore.upsertProfile({
      tenantId,
      staffId,
      uan: null,
      esiIpNumber: null,
      pan: null,
      pfEnrolled: false,
      epsEligible: true,
      isPwd: false,
      gender: null,
      ptStateCode: null,
      taxRegime: 'new',
      updatedBy: 'hr-1',
      createdAt: new Date(),
      updatedAt: new Date(),
      ...p,
    });
  const settings = (effectiveFrom: string, s: PayrollStatutorySettings) =>
    statutoryStore.appendSettingsVersion({
      id: randomUUID(),
      tenantId,
      effectiveFrom,
      settings: s,
      note: null,
      createdBy: 'hr-1',
    });
  const run = (month: string, replace = false) => hr.exportPayroll(tenantId, { month, replace });
  return { tenantId, hr, staffService, addStaff, profile, settings, run };
}

describe('PR-B6 exportPayroll statutory deductions', () => {
  it('rows of staff without a profile are unchanged, and the CSV is byte-identical when nobody has one', async () => {
    const a = await setup(true);
    const b = await setup(false);
    for (const s of [a, b]) await s.addStaff({ gross: 3_000_000, basicDa: 2_000_000 });
    const withStore = await a.run('2026-10');
    const without = await b.run('2026-10');
    const strip = (r: (typeof withStore.rows)[number]) => ({ ...r, staffId: '', name: '' });
    expect(withStore.rows.map(strip)).toEqual(without.rows.map(strip));
    expect(withStore.rows[0]).not.toHaveProperty('statutory');
    expect(withStore.csv.split('\n')[0]).toBe(without.csv.split('\n')[0]);
    expect(withStore.csv.split('\n')[0]).toBe(
      'staffId,name,salaryBand,daysPresent,leaveDays,absentDays,grossCents,deductionsCents,netCents,payableDays',
    );
    expect(withStore).not.toHaveProperty('statutoryNotice');
  });

  it('a profiled row deducts EPF + PT, net = gross - all deductions, others stay unchanged', async () => {
    const s = await setup();
    const x = await s.addStaff({ gross: 3_000_000, basicDa: 2_000_000 });
    const y = await s.addStaff({ gross: 3_000_000 });
    await s.settings('2026-10-01', { pt: { byState: { ZZ: { slabs: ZZ } } } });
    await s.profile(x.staffId, { pfEnrolled: true, ptStateCode: 'ZZ' });
    const res = await s.run('2026-10');
    const rx = res.rows.find((r) => r.staffId === x.staffId)!;
    const ry = res.rows.find((r) => r.staffId === y.staffId)!;
    // EPF on 20,000: EE 2,400, EPS 1,666 (8.33% = 1,666.00), ER 734; PT (ZZ, >= 15,000) 200.
    expect(rx.statutory).toMatchObject({
      epfWagesCents: 2_000_000,
      epfEmployeeCents: 240_000,
      epsCents: 166_600,
      epfEmployerCents: 73_400,
      ptCents: 20_000,
      tdsCents: 0,
      esiEmployeeCents: 0,
      ruleVersions: { epf: ['epf-2026-09-17'], esi: null, tds: 'tds-2026-27', settings: 1 },
    });
    expect(rx.deductionsCents).toBe(260_000);
    expect(rx.deductionsPlaceholder).toBe(260_000);
    expect(rx.netCents).toBe(3_000_000 - 260_000);
    expect(ry).not.toHaveProperty('statutory');
    expect([ry.deductionsCents, ry.netCents]).toEqual([0, 3_000_000]);
    expect(res.statutoryNotice).toBe('needs CA verification');
    expect(res.trialBalance.accounts.payroll_deductions).toBe(-260_000);
    const [header, ...lines] = res.csv.trim().split('\n');
    expect(header).toContain(
      'payableDays,epfWagesCents,epfEmployeeCents,epsCents,epfEmployerCents',
    );
    expect(header!.endsWith('ptCents,tdsCents,statutoryNotes')).toBe(true);
    expect(lines.find((l) => l.startsWith(x.staffId))).toContain(',2000000,240000,166600,73400,');
    expect(lines.find((l) => l.startsWith(y.staffId))!.endsWith(',31,,,,,,,,,,')).toBe(true);
    // The posted run is re-read with the same statutory rows and notice.
    const again = await s.run('2026-10');
    expect(again.idempotent).toBe(true);
    expect(again.rows.find((r) => r.staffId === x.staffId)?.statutory?.ptCents).toBe(20_000);
    expect(again.statutoryNotice).toBe('needs CA verification');
  });

  it('Sep 2026 uses the split EPF ceiling (EPFO FAQ illustration)', async () => {
    const s = await setup();
    const x = await s.addStaff({ gross: 3_000_000, basicDa: 2_000_000 });
    await s.profile(x.staffId, { pfEnrolled: true });
    const r = (await s.run('2026-09')).rows[0]!;
    expect(r.statutory).toMatchObject({
      epfWagesCents: 1_733_300,
      epfEmployeeCents: 208_000,
      epsCents: 144_400,
      epfEmployerCents: 63_600,
    });
    expect(r.statutory?.ruleVersions.epf).toEqual(['epf-2014-09-01', 'epf-2026-09-17']);
  });

  it('PT not configured: no settings, or no table for the profile state', async () => {
    const s = await setup();
    const x = await s.addStaff({ gross: 3_000_000 });
    await s.profile(x.staffId, { ptStateCode: 'MH' });
    const r1 = (await s.run('2026-10')).rows[0]!;
    expect(r1.statutory?.ptCents).toBe(0);
    expect(r1.statutory?.notes).toContain('PT not configured');
    await s.settings('2026-11-01', { pt: { byState: { ZZ: { slabs: ZZ } } } });
    const r2 = (await s.run('2026-11')).rows[0]!;
    expect(r2.statutory?.notes).toContain('PT not configured');
    expect(r2.statutory?.ruleVersions.settings).toBe(1);
  });

  it('the month uses the settings version in force at its start', async () => {
    const s = await setup();
    const x = await s.addStaff({ gross: 3_000_000 });
    await s.profile(x.staffId, { ptStateCode: 'ZZ' });
    await s.settings('2026-10-01', { pt: { byState: { ZZ: { slabs: ZZ } } } });
    const higher = ZZ.map((slab) =>
      slab.toCents === null ? { ...slab, amountCents: 25_000 } : slab,
    );
    await s.settings('2026-11-01', { pt: { byState: { ZZ: { slabs: higher } } } });
    const oct = (await s.run('2026-10')).rows[0]!;
    const nov = (await s.run('2026-11')).rows[0]!;
    expect([oct.statutory?.ptCents, oct.statutory?.ruleVersions.settings]).toEqual([20_000, 1]);
    expect([nov.statutory?.ptCents, nov.statutory?.ruleVersions.settings]).toEqual([25_000, 2]);
  });

  it('TDS projects over the posted months of the tax year (raise in June)', async () => {
    const s = await setup();
    const x = await s.addStaff({ gross: 12_500_000 });
    await s.profile(x.staffId);
    const apr = (await s.run('2026-04')).rows[0]!;
    const may = (await s.run('2026-05')).rows[0]!;
    // 15,00,000 a year -> 97,500 -> 8,125 a month (tds.test.ts T1).
    expect([apr.statutory?.tdsCents, may.statutory?.tdsCents]).toEqual([812_500, 812_500]);
    const contract = (await s.hr.listContracts(s.tenantId, x.staffId))[0]!;
    await s.hr.updateContract(s.tenantId, contract.id, { monthlyGrossCents: 15_000_000 });
    const jun = (await s.run('2026-06')).rows[0]!;
    // 2 x 1,25,000 + 10 x 1,50,000 = 17,50,000 -> taxable 16,75,000 -> 1,35,000 + 5,400
    // = 1,40,400; (1,40,400 - 16,250) / 10 = 12,415.
    expect(jun.statutory?.tdsCents).toBe(1_241_500);
    expect(jun.deductionsCents).toBe(1_241_500);
  });

  it('ESI when the tenant switches it on; EPS stops at 58', async () => {
    const s = await setup();
    const x = await s.addStaff({ gross: 2_000_000, basicDa: 1_500_000, dob: '1968-10-01' });
    await s.settings('2026-04-01', { esi: { applicable: true } });
    await s.profile(x.staffId, { pfEnrolled: true });
    const r = (await s.run('2026-10')).rows[0]!;
    expect(r.statutory).toMatchObject({
      esiWagesCents: 2_000_000,
      esiEmployeeCents: 15_000,
      esiEmployerCents: 65_000,
      epfEmployeeCents: 180_000,
      epsCents: 0,
      epfEmployerCents: 180_000,
      ruleVersions: { esi: 'esi-2019-07-01' },
    });
    expect(r.deductionsCents).toBe(195_000);
  });

  it('deductions never exceed gross: TDS/PT are reduced first, with a note', async () => {
    const s = await setup();
    const x = await s.addStaff({ gross: 100_000 });
    await s.settings('2026-10-01', {
      pt: { byState: { ZZ: { slabs: [{ fromCents: 0, toCents: null, amountCents: 200_000 }] } } },
    });
    await s.profile(x.staffId, { ptStateCode: 'ZZ' });
    const r = (await s.run('2026-10')).rows[0]!;
    expect([r.statutory?.ptCents, r.deductionsCents, r.netCents]).toEqual([100_000, 100_000, 0]);
    expect(r.statutory?.notes).toContain('deductions capped at gross (pt reduced)');
  });

  it('Basic + DA must not exceed the monthly gross', async () => {
    const s = await setup();
    await expect(s.addStaff({ gross: 1_000_000, basicDa: 1_000_001 })).rejects.toThrow(
      /Basic \+ DA cannot exceed/,
    );
  });
});
