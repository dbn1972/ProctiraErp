/**
 * PR-B7: the payroll-return grant matrix (read/list for HR, finance and school admins only).
 */
import { describe, expect, it } from 'vitest';
import {
  applyPayrollReturnRoleGrants,
  PAYROLL_RETURN_RESOURCE,
  PAYROLL_RETURN_ROLE_IDS,
} from './payroll-return-roles.js';
import { DEFAULT_ROLES, RbacPermissionRegistry, type PermissionAction } from './rbac.js';

const ACTIONS: PermissionAction[] = ['read', 'list', 'create', 'update', 'delete', 'manage'];

function registry() {
  const roles = DEFAULT_ROLES.map((r) => ({
    ...r,
    permissions: r.permissions.map((p) => ({ ...p })),
  }));
  return new RbacPermissionRegistry(applyPayrollReturnRoleGrants(roles));
}

describe('payroll-return role grants (PR-B7)', () => {
  it('lists HR, finance and the school admins', () => {
    expect([...PAYROLL_RETURN_ROLE_IDS]).toEqual([
      'admin',
      'principal',
      'hr_officer',
      'staff_admin',
      'accountant',
      'bursar',
      'finance_officer',
    ]);
  });

  it('grants read and list only, to the listed roles only', () => {
    const reg = registry();
    for (const role of PAYROLL_RETURN_ROLE_IDS) {
      for (const action of ACTIONS) {
        expect(
          reg.roleHasPermission(role, PAYROLL_RETURN_RESOURCE, action),
          `${role}:${action}`,
        ).toBe(action === 'read' || action === 'list');
      }
    }
    for (const role of [
      'registrar',
      'admissions_officer',
      'teacher',
      'staff',
      'guardian',
      'parent',
      'student',
      'examinations_officer',
    ]) {
      expect(reg.roleHasPermission(role, PAYROLL_RETURN_RESOURCE, 'read'), role).toBe(false);
    }
  });

  it('adds nothing on staff: the accountant still has no staff grant', () => {
    const reg = registry();
    expect(reg.roleHasPermission('accountant', 'staff', 'read')).toBe(false);
    expect(reg.roleHasPermission('bursar', 'staff', 'read')).toBe(false);
  });

  it('is idempotent', () => {
    const roles = DEFAULT_ROLES.map((r) => ({
      ...r,
      permissions: r.permissions.map((p) => ({ ...p })),
    }));
    applyPayrollReturnRoleGrants(roles);
    applyPayrollReturnRoleGrants(roles);
    const acct = roles.find((r) => r.roleId === 'accountant')!;
    expect(acct.permissions.filter((p) => p.resource === PAYROLL_RETURN_RESOURCE)).toHaveLength(2);
  });
});
