/**
 * AI test program t14 (mutation testing): kills surviving mutants in payroll
 * computation and the payroll run. Each case pins one money rule the existing
 * tests left unchecked: present and leave days never cost pay, half days pay
 * half, a staff member offboarded on the 1st is still paid that day, LOP after
 * the offboard date is charged under full_month, the stored run totals equal
 * the row sums, and every input guard fails closed.
 */
import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { payableDays, StaffHrService } from './hr-service.js';
import { InMemoryStaffHrStore } from './hr-store.js';
import { InMemoryStaffRepository } from './in-memory-repository.js';
import {
  assertPayrollRowBalanced,
  calendarDaysInMonth,
  countLopDays,
  lossOfPayDeductionCents,
  prorateMonthlyGrossCents,
  resolveMonthlyGrossCents,
  unpaidAbsenceDeductionCents,
  type PayrollProrationPolicy,
} from './payroll-compute.js';
import { StaffService } from './staff-service.js';

const GROSS = 3_000_000; // 2026-09 has 30 days: one LOP day = 100,000

async function setup(
  o: { policy?: PayrollProrationPolicy; staff?: number; offboardOn?: string } = {},
) {
  const tenantId = randomUUID();
  const store = new InMemoryStaffHrStore();
  const staffService = new StaffService(new InMemoryStaffRepository());
  const hr = new StaffHrService(store, staffService, { payrollProration: o.policy });
  const ids: string[] = [];
  for (let i = 0; i < (o.staff ?? 1); i++) {
    const s = await staffService.create(tenantId, {
      firstName: 'Mut',
      lastName: `Pay${i}`,
      dateOfBirth: '1985-01-01',
      identityNumber: `MUT-${randomUUID().slice(0, 8)}`,
      contactPhone: '+15550001',
      position: 'Teacher',
    });
    await hr.createContract(tenantId, {
      staffId: s.id,
      contractType: 'permanent',
      startDate: '2026-01-01',
      monthlyGrossCents: GROSS * (i + 1),
    });
    ids.push(s.id);
  }
  const staffId = ids[0]!;
  if (o.offboardOn) {
    await staffService.offboard(tenantId, staffId, { effectiveDate: o.offboardOn }, 'hr-1');
  }
  const mark = (date: string, status: 'present' | 'absent' | 'leave' | 'half_day', id = staffId) =>
    hr.markAttendance(tenantId, { staffId: id, date, status }, 'hr-1');
  const run = async () => {
    const result = await hr.exportPayroll(tenantId, { month: '2026-09' });
    return { result, row: result.rows.find((r) => r.staffId === staffId) };
  };
  return { tenantId, store, ids, mark, run };
}

describe('t14 payroll run', () => {
  it('counts present, leave and half days; only half days cost pay', async () => {
    const { mark, run } = await setup();
    for (const d of ['01', '02', '03']) await mark(`2026-09-${d}`, 'present');
    await mark('2026-09-04', 'leave');
    await mark('2026-09-07', 'half_day');
    await mark('2026-09-08', 'half_day');
    const { row } = await run();
    expect(row).toMatchObject({
      daysPresent: 3,
      leaveDays: 1,
      absentDays: 0,
      payableDays: 4,
      grossCents: GROSS,
      deductionsCents: 100_000,
      netCents: GROSS - 100_000,
    });
  });

  it('keeps a staff member offboarded on the 1st in that month and pays one day', async () => {
    const { run } = await setup({ offboardOn: '2026-09-01' });
    const { row } = await run();
    expect(row?.grossCents).toBe(100_000);
    expect(row?.proration).toMatchObject({
      lastDay: '2026-09-01',
      eligibleDays: 1,
      periodDays: 30,
    });
  });

  it('charges LOP after the offboard date when full_month pays the whole month', async () => {
    const { mark, run } = await setup({ policy: 'full_month', offboardOn: '2026-09-15' });
    await mark('2026-09-20', 'absent');
    const { row } = await run();
    expect(row?.grossCents).toBe(GROSS);
    expect(row?.deductionsCents).toBe(100_000);
  });

  it('stores run totals equal to the row sums', async () => {
    const { tenantId, store, ids, mark, run } = await setup({ staff: 2 });
    await mark('2026-09-02', 'absent', ids[1]);
    const { result } = await run();
    const saved = await store.findPayrollExport(tenantId, '2026-09');
    const sum = (k: 'grossCents' | 'deductionsCents' | 'netCents') =>
      result.rows.reduce((s, r) => s + r[k], 0);
    expect(saved).toMatchObject({
      grossCents: sum('grossCents'),
      deductionsCents: sum('deductionsCents'),
      netCents: sum('netCents'),
    });
    expect(saved?.grossCents).toBe(GROSS * 3);
    expect(saved?.deductionsCents).toBe(200_000);
  });

  it('payable days count a half day as 0.5', () => {
    expect(payableDays(3, 2)).toBe(4);
    expect(payableDays(0, 1)).toBe(0.5);
  });
});

describe('t14 payroll-compute guards and boundaries', () => {
  it('accepts only YYYY-MM with a month 01-12', () => {
    expect(calendarDaysInMonth('2028-02')).toBe(29);
    for (const bad of ['x2026-09', '2026-091', '2026-00', '2026-13']) {
      expect(() => calendarDaysInMonth(bad), bad).toThrow(/YYYY-MM/);
    }
  });

  it('uses an explicit non-negative integer gross, else the numeric band', () => {
    expect(resolveMonthlyGrossCents({ monthlyGrossCents: 0, salaryBand: '100' })).toBe(0);
    expect(resolveMonthlyGrossCents({ monthlyGrossCents: -5, salaryBand: '100' })).toBe(10_000);
    expect(resolveMonthlyGrossCents({ monthlyGrossCents: 1.5, salaryBand: '' })).toBe(0);
    expect(resolveMonthlyGrossCents({ monthlyGrossCents: null, salaryBand: '12.50' })).toBe(1_250);
  });

  it.each([
    [-1, 1, 30],
    [1.5, 1, 30],
    [100, -1, 30],
    [100, 0.5, 30],
    [100, 1, 0],
    [100, 1, 1.5],
  ])('unpaidAbsenceDeductionCents(%d, %d, %d) refuses invalid input', (g, a, d) => {
    expect(() => unpaidAbsenceDeductionCents(g, a, d)).toThrow(/Invalid payroll deduction inputs/);
  });

  it.each([
    [-1, 1, 30],
    [1.5, 1, 30],
    [100, -1, 30],
    [100, 0.5, 30],
    [100, 1, 0],
    [100, 1, 1.5],
  ])('lossOfPayDeductionCents(%d, %d, %d) refuses invalid input', (g, h, d) => {
    expect(() =>
      lossOfPayDeductionCents({ monthlyGrossCents: g, halfDays: h, divisorDays: d }),
    ).toThrow(/Invalid payroll deduction inputs/);
  });

  it('counts LOP only inside the month and only on weekdays under working_days', () => {
    const days = [
      { date: '2026-08-31', weight: 'full' as const },
      { date: '2026-09-05', weight: 'full' as const }, // Saturday
      { date: '2026-09-07', weight: 'half' as const },
    ];
    expect(countLopDays('2026-09', days, 'calendar_days')).toEqual({ halfDays: 3, lopDays: 1.5 });
    expect(countLopDays('2026-09', days, 'working_days')).toEqual({ halfDays: 1, lopDays: 0.5 });
  });

  it('refuses a row whose deductions exceed gross even when it balances', () => {
    expect(() =>
      assertPayrollRowBalanced({ grossCents: 100, deductionsCents: 200, netCents: -100 }),
    ).toThrow(/cannot exceed gross/);
  });

  it('pro-rates a last day on the month start to one day and before it to zero', () => {
    const base = {
      monthlyGrossCents: GROSS,
      policy: 'calendar_days' as const,
      monthStart: '2026-09-01',
      monthEnd: '2026-09-30',
    };
    expect(prorateMonthlyGrossCents({ ...base, lastDay: '2026-09-01' }).grossCents).toBe(100_000);
    expect(prorateMonthlyGrossCents({ ...base, lastDay: '2026-08-31' })).toEqual({
      policy: 'calendar_days',
      eligibleDays: 0,
      periodDays: 30,
      grossCents: 0,
    });
    expect(() =>
      prorateMonthlyGrossCents({ ...base, monthlyGrossCents: -1, lastDay: null }),
    ).toThrow(/Invalid payroll gross/);
  });
});
