/**
 * PR-B7: gateway grants for the payroll returns (`/api/v1/staff/payroll-returns/*`, RBAC
 * resource `payroll-return`), shared by the gateway and web RBAC registries so they cannot
 * drift (the fees-domain-roles.ts pattern).
 *
 * The returns are read-only GETs (EPF ECR, ESI contribution, Form 138/24Q data, Form
 * 130/16 Part B, gratuity provision, bonus register). The files carry full UAN, ESI IP and
 * PAN, so the set is the package's `payroll.returns.read` roles
 * (packages/backend/staff/src/staff-access.ts) that exist in the gateway catalogue:
 * - hr_officer, staff_admin: prepare payroll;
 * - accountant, bursar, finance_officer: remit and file;
 * - admin, principal: school admins.
 * super-admin already holds `*` manage. Registrar, admissions officer, teachers, office
 * staff and portal roles get nothing. Read and list only: no role gets create, update,
 * delete or manage on `payroll-return`, and nothing on `staff` (the accountant stays 403
 * on the payroll register and HR records).
 */
import { applyDomainRoleGrants, type CampusDomainRoleGrant } from './campus-domain-roles.js';
import type { Permission, PermissionAction, RoleDefinition } from './rbac.js';

export const PAYROLL_RETURN_RESOURCE = 'payroll-return';

export const PAYROLL_RETURN_ROLE_IDS = [
  'admin',
  'principal',
  'hr_officer',
  'staff_admin',
  'accountant',
  'bursar',
  'finance_officer',
] as const;

const ACTIONS: readonly PermissionAction[] = ['read', 'list'];

const ROLE_NAMES: Record<(typeof PAYROLL_RETURN_ROLE_IDS)[number], string> = {
  admin: 'Administrator',
  principal: 'Principal',
  hr_officer: 'Hr Officer',
  staff_admin: 'Staff Admin',
  accountant: 'Accountant',
  bursar: 'Bursar',
  finance_officer: 'Finance Officer',
};

function permissions(): Permission[] {
  return ACTIONS.map((action) => ({ resource: PAYROLL_RETURN_RESOURCE, action }));
}

export const PAYROLL_RETURN_ROLE_GRANTS: readonly CampusDomainRoleGrant[] =
  PAYROLL_RETURN_ROLE_IDS.map((roleId) => ({
    roleId,
    roleName: ROLE_NAMES[roleId],
    permissions: permissions(),
  }));

/** Adds the payroll-return read grants to `roles` in place (idempotent) and returns it. */
export function applyPayrollReturnRoleGrants(roles: RoleDefinition[]): RoleDefinition[] {
  return applyDomainRoleGrants(roles, PAYROLL_RETURN_ROLE_GRANTS);
}
