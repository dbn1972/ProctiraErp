/** Statutory PR-A: the `statutory-report` grant matrix (decision k). */
import { describe, expect, it } from 'vitest';

import type { RoleDefinition } from './rbac.js';
import {
  applyStatutoryReportRoleGrants,
  STATUTORY_REPORT_RESOURCE,
  STATUTORY_REPORT_ROLE_GRANTS,
} from './statutory-report-roles.js';

function grantsOf(roles: RoleDefinition[], roleId: string): string[] {
  return (roles.find((r) => r.roleId === roleId)?.permissions ?? [])
    .filter((p) => p.resource === STATUTORY_REPORT_RESOURCE)
    .map((p) => p.action)
    .sort();
}

describe('statutory-report role grants', () => {
  it('gives admin manage and principal + accounts roles read/create only', () => {
    const roles = applyStatutoryReportRoleGrants([
      {
        roleId: 'admin',
        roleName: 'Admin',
        permissions: [{ resource: 'report', action: 'manage' }],
      },
      { roleId: 'teacher', roleName: 'Teacher', permissions: [] },
    ]);
    expect(grantsOf(roles, 'admin')).toEqual(['manage']);
    for (const roleId of ['principal', 'accountant', 'bursar', 'finance_officer']) {
      expect(grantsOf(roles, roleId)).toEqual(['create', 'read']);
    }
    for (const roleId of [
      'teacher',
      'hr_officer',
      'staff_admin',
      'parent',
      'student',
      'guardian',
    ]) {
      expect(grantsOf(roles, roleId)).toEqual([]);
    }
    expect(roles.find((r) => r.roleId === 'admin')!.permissions).toContainEqual({
      resource: 'report',
      action: 'manage',
    });
  });

  it('is idempotent and grants nothing but statutory-report', () => {
    const roles: RoleDefinition[] = [];
    applyStatutoryReportRoleGrants(roles);
    applyStatutoryReportRoleGrants(roles);
    expect(grantsOf(roles, 'principal')).toEqual(['create', 'read']);
    for (const grant of STATUTORY_REPORT_ROLE_GRANTS) {
      for (const p of grant.permissions) expect(p.resource).toBe(STATUTORY_REPORT_RESOURCE);
    }
  });
});
