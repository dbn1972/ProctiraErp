/**
 * `statutory-report` grants (statutory program PR-A, decision k), shared by the
 * gateway and web RBAC registries so the two cannot drift (the F-D3 pattern of
 * fees-domain-roles.ts).
 *
 * The gateway resource covers /api/v1/reports/statutory/*. It only admits the
 * request: `@proctira/backend-report` statutory/access.ts decides each report
 * key (admin set: every report; accountant, bursar, finance_officer: the
 * tuition fee certificate only). Without this resource principal (report:read
 * only) and the accounts roles (no report grant) could not generate.
 *
 * Least privilege, per gateway action (`actionForMethod`: GET read, POST create):
 * - admin: manage.
 * - principal, accountant, bursar, finance_officer: read and create.
 * HR roles get nothing here: no PR-A report is theirs (payroll returns use the
 * separate `payroll-return` resource). Portal roles get nothing.
 */
import { applyDomainRoleGrants, type CampusDomainRoleGrant } from './campus-domain-roles.js';
import type { PermissionAction, RoleDefinition } from './rbac.js';

export const STATUTORY_REPORT_RESOURCE = 'statutory-report';

/** Roles that may open and generate statutory reports at the gateway (package decides per key). */
export const STATUTORY_REPORT_ROLE_IDS = [
  'principal',
  'accountant',
  'bursar',
  'finance_officer',
] as const;

const READ_CREATE: readonly PermissionAction[] = ['read', 'create'];

const ROLE_NAMES: Record<string, string> = {
  admin: 'Administrator',
  principal: 'Principal',
  accountant: 'Accountant',
  bursar: 'Bursar',
  finance_officer: 'Finance Officer',
};

export const STATUTORY_REPORT_ROLE_GRANTS: readonly CampusDomainRoleGrant[] = [
  {
    roleId: 'admin',
    roleName: ROLE_NAMES['admin']!,
    permissions: [{ resource: STATUTORY_REPORT_RESOURCE, action: 'manage' }],
  },
  ...STATUTORY_REPORT_ROLE_IDS.map((roleId) => ({
    roleId,
    roleName: ROLE_NAMES[roleId]!,
    permissions: READ_CREATE.map((action) => ({ resource: STATUTORY_REPORT_RESOURCE, action })),
  })),
];

/**
 * Adds the statutory-report grants to `roles` in place and returns it. Existing
 * roles keep their permissions; an absent role is added. Idempotent.
 */
export function applyStatutoryReportRoleGrants(roles: RoleDefinition[]): RoleDefinition[] {
  return applyDomainRoleGrants(roles, STATUTORY_REPORT_ROLE_GRANTS);
}
