import { describe, expect, it } from 'vitest';

import {
  assertStaffAccess,
  canViewStatutoryIdentifiers,
  hasStaffAccess,
  staffHrActionFor,
} from './staff-access.js';

describe('staff-access', () => {
  it('allows HR officers and admins to create/update staff', () => {
    expect(hasStaffAccess(['hr_officer'], 'staff.create')).toBe(true);
    expect(hasStaffAccess([{ roleName: 'REGISTRAR' }], 'staff.hr.write')).toBe(true);
    expect(hasStaffAccess(['admin'], 'payroll.export')).toBe(true);
  });

  it('denies teacher / viewer mutations', () => {
    expect(hasStaffAccess(['teacher'], 'staff.create')).toBe(false);
    expect(hasStaffAccess(['viewer'], 'staff.import')).toBe(false);
    expect(hasStaffAccess([], 'staff.delete')).toBe(false);
    expect(() => assertStaffAccess(['teacher'], 'staff.create')).toThrow(/Forbidden/);
  });
  it('PR-B6: payroll.config.write is HR officers, staff admins and the admin set only', () => {
    for (const role of ['hr_officer', 'staff_admin', 'admin', 'principal', 'school_admin']) {
      expect(hasStaffAccess([role], 'payroll.config.write'), role).toBe(true);
    }
    for (const role of [
      'registrar',
      'admissions_officer',
      'bursar',
      'finance_officer',
      'teacher',
    ]) {
      expect(hasStaffAccess([role], 'payroll.config.write'), role).toBe(false);
    }
    expect(canViewStatutoryIdentifiers(['bursar'])).toBe(false);
    expect(canViewStatutoryIdentifiers(['hr_officer'])).toBe(true);
  });
  it('PR-B6: statutory paths map writes to payroll.config.write and reads to payroll.export', () => {
    expect(staffHrActionFor('POST', '/staff/payroll/statutory-settings')).toBe(
      'payroll.config.write',
    );
    expect(staffHrActionFor('GET', '/staff/payroll/statutory-settings')).toBe('payroll.export');
    expect(staffHrActionFor('PUT', '/staff/:id/statutory-profile')).toBe('payroll.config.write');
    expect(staffHrActionFor('GET', '/staff/:id/statutory-profile')).toBe('payroll.export');
    expect(
      staffHrActionFor('PUT', '/api/v1/staff/:id/tax-declarations/:taxYear', '/api/v1/staff'),
    ).toBe('payroll.config.write');
    expect(staffHrActionFor('GET', '/staff/:id/tax-declarations/:taxYear')).toBe('payroll.export');
    // Unchanged: other payroll paths and HR reads.
    expect(staffHrActionFor('GET', '/staff/payroll/export')).toBe('payroll.export');
    expect(staffHrActionFor('GET', '/staff/contracts')).toBe('staff.hr.read');
    expect(staffHrActionFor('PATCH', '/staff/contracts/:id')).toBe('staff.hr.write');
  });
});
