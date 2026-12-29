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
  it('PR-B7: payroll.returns.read is HR, the finance roles and the admin set only', () => {
    for (const role of [
      'hr_officer',
      'staff_admin',
      'accountant',
      'bursar',
      'finance_officer',
      'admin',
      'principal',
      'school_admin',
    ]) {
      expect(hasStaffAccess([role], 'payroll.returns.read'), role).toBe(true);
    }
    for (const role of ['registrar', 'admissions_officer', 'teacher', 'staff', 'parent']) {
      expect(hasStaffAccess([role], 'payroll.returns.read'), role).toBe(false);
    }
    // The accountant reads returns but still not the payroll register or HR records.
    expect(hasStaffAccess(['accountant'], 'payroll.export')).toBe(false);
    expect(hasStaffAccess(['accountant'], 'staff.hr.read')).toBe(false);
  });
  it('PR-B7: payroll-returns paths map to payroll.returns.read on every method', () => {
    for (const method of ['GET', 'HEAD', 'POST']) {
      expect(staffHrActionFor(method, '/staff/payroll-returns/epf-ecr')).toBe(
        'payroll.returns.read',
      );
    }
    expect(
      staffHrActionFor(
        'GET',
        '/api/v1/staff/payroll-returns/tds-quarterly/summary',
        '/api/v1/staff',
      ),
    ).toBe('payroll.returns.read');
    // /payroll and /payroll-returns stay distinct.
    expect(staffHrActionFor('GET', '/staff/payroll/export')).toBe('payroll.export');
  });
});
