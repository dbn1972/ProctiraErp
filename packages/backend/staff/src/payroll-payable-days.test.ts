/**
 * AIT-T13-008: the payroll register's payableDays follows the PRC-M370 rule.
 *
 * payableDays = calendar days paid in the month − LOP days (absent = 1,
 * half day = ½, approved unpaid leave = 1), the same days gross − deductions
 * pays for. Before the fix it was present + ½ × half days, so paid leave and
 * unmarked days were not payable (0 for a fully paid member with no marks).
 */
import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { StaffHrService } from './hr-service.js';
import { InMemoryStaffHrStore } from './hr-store.js';
import { InMemoryStaffRepository } from './in-memory-repository.js';
import type { PayrollProrationPolicy } from './payroll-compute.js';
import { StaffService } from './staff-service.js';

const GROSS = 3_000_000; // 2026-09 has 30 days: one LOP day = 100,000

async function setup(o: { policy?: PayrollProrationPolicy; offboardOn?: string } = {}) {
  const tenantId = randomUUID();
  const staffService = new StaffService(new InMemoryStaffRepository());
  const hr = new StaffHrService(new InMemoryStaffHrStore(), staffService, {
    payrollProration: o.policy,
  });
  const staff = await staffService.create(tenantId, {
    firstName: 'Pay',
    lastName: 'Days',
    dateOfBirth: '1985-01-01',
    identityNumber: `PD-${randomUUID().slice(0, 8)}`,
    contactPhone: '+15550001',
    position: 'Teacher',
  });
  await hr.createContract(tenantId, {
    staffId: staff.id,
    contractType: 'permanent',
    startDate: '2026-01-01',
    monthlyGrossCents: GROSS,
  });
  if (o.offboardOn) {
    await staffService.offboard(tenantId, staff.id, { effectiveDate: o.offboardOn }, 'hr-1');
  }
  const mark = (date: string, status: 'present' | 'absent' | 'leave' | 'half_day') =>
    hr.markAttendance(tenantId, { staffId: staff.id, date, status }, 'hr-1');
  const row = async () =>
    (await hr.exportPayroll(tenantId, { month: '2026-09' })).rows.find(
      (r) => r.staffId === staff.id,
    )!;
  return { mark, row };
}

describe('AIT-T13-008 payroll register payableDays', () => {
  it('a member with no attendance marks and no LOP is payable for the whole month', async () => {
    const { row } = await setup();
    expect(await row()).toMatchObject({ grossCents: GROSS, deductionsCents: 0, payableDays: 30 });
  });

  it('paid leave is payable; absent and half days are LOP (30 − 1 − ½ − ½ = 28)', async () => {
    const { mark, row } = await setup();
    await mark('2026-09-01', 'present');
    await mark('2026-09-02', 'leave');
    await mark('2026-09-03', 'absent');
    await mark('2026-09-04', 'half_day');
    await mark('2026-09-07', 'half_day');
    const r = await row();
    expect(r.deductionsCents).toBe(200_000);
    expect(r.payableDays).toBe(28);
    // Consistent with the money: net pays exactly payableDays at the daily rate.
    expect(r.netCents).toBe((GROSS / 30) * r.payableDays);
  });

  it('pay pro-rated to an offboard date counts the days up to it, less LOP', async () => {
    const { mark, row } = await setup({ offboardOn: '2026-09-10' });
    await mark('2026-09-05', 'absent');
    const r = await row();
    expect(r.proration?.eligibleDays).toBe(10);
    expect(r.payableDays).toBe(9);
  });
});
