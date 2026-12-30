/**
 * Statutory PR-A role matrix (plan 0.6, decision k): admin set for every report,
 * accounts roles for the tuition certificate and (PR-C8) the RTE claim only,
 * portal and teaching roles never.
 */
import { describe, expect, it } from 'vitest';

import { canAccessStatutoryReport, entitledStatutoryKeys } from './access.js';
import { STATUTORY_REPORT_KEYS } from './types.js';

const r = (...ids: string[]) => ids.map((roleId) => ({ roleId }));

describe('statutory report access', () => {
  it('lets the admin set (admin, principal, school_admin) generate every report', () => {
    for (const role of ['admin', 'principal', 'school_admin', 'super-admin']) {
      expect(entitledStatutoryKeys(r(role))).toEqual([...STATUTORY_REPORT_KEYS]);
    }
  });

  it('gives accountant, bursar and finance_officer the tuition certificate and the RTE claim only', () => {
    for (const role of ['accountant', 'bursar', 'finance_officer', 'ACCOUNTANT']) {
      expect(entitledStatutoryKeys(r(role))).toEqual([
        'tuition_fee_certificate',
        'rte_reimbursement_claim',
      ]);
    }
  });

  it('denies teaching, HR, exam, registrar and portal roles', () => {
    for (const role of [
      'teacher',
      'class_teacher',
      'hr_officer',
      'staff_admin',
      'examinations_officer',
      'registrar',
      'fees_clerk',
      'cashier',
      'parent',
      'guardian',
      'student',
    ]) {
      expect(entitledStatutoryKeys(r(role))).toEqual([]);
    }
  });

  it('denies a parent who also holds no staff role, but not a principal who is also a parent', () => {
    expect(canAccessStatutoryReport(r('parent'), 'udise_plus_dcf')).toBe(false);
    expect(canAccessStatutoryReport(r('parent', 'principal'), 'udise_plus_dcf')).toBe(true);
  });

  it('refuses unknown keys, including catalogue keys', () => {
    expect(canAccessStatutoryReport(r('admin'), 'students_roster')).toBe(false);
    expect(canAccessStatutoryReport(r('admin'), 'cbse_loc_x_xii_v2')).toBe(false);
    // PR-CBSE: the two CBSE keys are known and admin-set only.
    expect(canAccessStatutoryReport(r('admin'), 'cbse_loc_x_xii')).toBe(true);
    expect(canAccessStatutoryReport(r('accountant'), 'cbse_registration_ix_xi')).toBe(false);
    expect(canAccessStatutoryReport(r('teacher'), 'cbse_loc_x_xii')).toBe(false);
    expect(canAccessStatutoryReport(r('admin'), '__proto__')).toBe(false);
    // PR-C8: APAAR and NSP are admin-set only; the RTE claim also for the accounts office.
    expect(canAccessStatutoryReport(r('accountant'), 'apaar_id_template')).toBe(false);
    expect(canAccessStatutoryReport(r('accountant'), 'nsp_verification_list')).toBe(false);
    expect(canAccessStatutoryReport(r('principal'), 'nsp_verification_list')).toBe(true);
    expect(canAccessStatutoryReport(r('hr_officer'), 'rte_reimbursement_claim')).toBe(false);
  });
});
