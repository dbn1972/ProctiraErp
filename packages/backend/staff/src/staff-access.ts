/**
 * Staff / HR domain RBAC (production harden for ≥8.5).
 * HR officers / registrars / admins may mutate staff, contracts, leave, assignments.
 * Teachers / viewers are denied mutations (read paths stay separate).
 */
import { AppError } from '@proctira/common';

export type StaffAction =
  | 'staff.create'
  | 'staff.update'
  | 'staff.delete'
  | 'staff.hr.write'
  | 'staff.import'
  | 'payroll.export'
  // PRC-H088: HR record reads (contracts incl. monthlyGrossCents, qualifications, staff
  // attendance). These GETs previously skipped the domain guard entirely.
  | 'staff.hr.read'
  // PRC-L362: staff directory reads (GET /staff, /staff/:id, offboard status).
  | 'staff.read'
  // PRC-M376: approve/reject appraisals (HR + school admins; not registrar/admissions).
  | 'staff.appraisal.decide'
  // PR-B6: write payroll statutory settings, staff statutory profiles and tax declarations
  // (HR + school admins; not registrar/admissions, not the finance roles).
  | 'payroll.config.write'
  // PR-B7: read the payroll returns (ECR, ESI, Form 138/24Q, Form 130/16 Part B, gratuity,
  // bonus). Files carry full UAN / ESI IP / PAN, so the set is HR, the finance roles that
  // remit and file, and school admins; not registrar/admissions or teachers.
  | 'payroll.returns.read';

const ADMIN_ROLES = [
  'admin',
  'super-admin',
  'super_admin',
  'system_admin',
  'system-admin',
  'principal',
  'school_admin',
  'school-admin',
] as const;

/**
 * PRC-L364: HR writers. registrar and admissions_officer stay, matching the approved D2 role
 * catalogue (topic 3 Option A: both hold staff:manage) and the gateway STAFF_HR_PERMISSIONS;
 * school_admin comes from ADMIN_ROLES only (it was listed twice).
 */
const HR_OFFICER_ROLES = [
  'hr_officer',
  'staff_admin',
  'registrar',
  'admissions_officer',
  ...ADMIN_ROLES,
] as const;

const ACTION_ROLES: Record<StaffAction, readonly string[]> = {
  'staff.create': HR_OFFICER_ROLES,
  'staff.update': HR_OFFICER_ROLES,
  'staff.delete': ['hr_officer', 'staff_admin', 'registrar', ...ADMIN_ROLES],
  'staff.hr.write': HR_OFFICER_ROLES,
  'staff.import': ['hr_officer', 'staff_admin', 'registrar', ...ADMIN_ROLES],
  'payroll.export': ['hr_officer', 'staff_admin', 'bursar', 'finance_officer', ...ADMIN_ROLES],
  'staff.hr.read': [...new Set<string>([...HR_OFFICER_ROLES, 'bursar', 'finance_officer'])],
  // Finance roles reconcile payroll against the staff list, but see masked identity numbers.
  'staff.read': [...new Set<string>([...HR_OFFICER_ROLES, 'bursar', 'finance_officer'])],
  'staff.appraisal.decide': ['hr_officer', 'staff_admin', ...ADMIN_ROLES],
  'payroll.config.write': ['hr_officer', 'staff_admin', ...ADMIN_ROLES],
  'payroll.returns.read': [
    'hr_officer',
    'staff_admin',
    'accountant',
    'bursar',
    'finance_officer',
    ...ADMIN_ROLES,
  ],
};

/** PRC-L364: the role ids allowed to perform `action` (each listed once). */
export function staffActionRoles(action: StaffAction): readonly string[] {
  return ACTION_ROLES[action];
}

/**
 * PRC-H088: pick the HR-route action from the request path + method. Payroll is gated on every
 * method — GET /payroll/export persists (and with ?replace=true reverses) payroll runs, so it is
 * not a safe read. Other HR GETs require staff.hr.read.
 */
export function staffHrActionFor(method: string, path: string, prefix = '/staff'): StaffAction {
  const upper = method.toUpperCase();
  const isRead = upper === 'GET' || upper === 'HEAD' || upper === 'OPTIONS';
  const pathOnly = (path.split('?')[0] ?? path).toLowerCase();
  // Routes may be mounted under a version prefix (e.g. /api/v1), so match on path segments.
  const base = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').toLowerCase();
  // PR-B7: payroll returns (every method; the routes are GET only).
  if (new RegExp(`${base}/payroll-returns(?:/|$)`).test(pathOnly)) return 'payroll.returns.read';
  // PR-B6: statutory settings, profiles (PAN/UAN/ESI IP) and tax declarations. Writes need
  // payroll.config.write; reads need the payroll roles (payroll.export).
  if (
    new RegExp(`${base}/payroll/statutory-settings(?:/|$)`).test(pathOnly) ||
    new RegExp(`${base}/[^/]+/(?:statutory-profile|tax-declarations)(?:/|$)`).test(pathOnly)
  ) {
    return isRead ? 'payroll.export' : 'payroll.config.write';
  }
  if (new RegExp(`${base}/payroll(?:/|$)`).test(pathOnly)) return 'payroll.export';
  if (isRead) return 'staff.hr.read';
  if (new RegExp(`${base}/import(?:/|$)`).test(pathOnly)) return 'staff.import';
  return 'staff.hr.write';
}

/**
 * PRC-L362 need-to-know: only HR writers see full government identity numbers on reads.
 */
export function canViewStaffIdentity(roles: unknown): boolean {
  return hasStaffAccess(roles, 'staff.update');
}

/**
 * PRC-M378 field-level need-to-know on staff reads:
 * - salary band: HR officers / staff admins / admins and the payroll (finance) roles;
 *   registrar and admissions officer read contracts without it.
 * - leave reason (may carry health detail): only the HR writers who decide leave.
 * - appraisal comments: only the roles that decide appraisals.
 * Date of birth and phone follow {@link canViewStaffIdentity}.
 */
export function canViewStaffCompensation(roles: unknown): boolean {
  return hasStaffAccess(roles, 'payroll.export');
}
export function canViewStaffLeaveReason(roles: unknown): boolean {
  return hasStaffAccess(roles, 'staff.hr.write');
}
export function canViewAppraisalComments(roles: unknown): boolean {
  return hasStaffAccess(roles, 'staff.appraisal.decide');
}
/** PR-B6: full PAN / UAN / ESI IP number only for the roles that may edit them. */
export function canViewStatutoryIdentifiers(roles: unknown): boolean {
  return hasStaffAccess(roles, 'payroll.config.write');
}
/** Mask all but the last 4 characters of an identity number. */
export function maskIdentityNumber(value: string): string {
  if (value.length <= 4) return '*'.repeat(value.length);
  return `${'*'.repeat(value.length - 4)}${value.slice(-4)}`;
}

export function normalizeStaffRoles(roles: unknown): string[] {
  if (!Array.isArray(roles)) return [];
  return roles
    .map((role) => {
      if (typeof role === 'string') return role.toLowerCase();
      if (role && typeof role === 'object') {
        const obj = role as { roleId?: string; roleName?: string; id?: string };
        return String(obj.roleId ?? obj.roleName ?? obj.id ?? '').toLowerCase();
      }
      return '';
    })
    .filter(Boolean);
}

export function hasStaffAccess(roles: unknown, action: StaffAction): boolean {
  const normalized = normalizeStaffRoles(roles);
  if (normalized.length === 0) return false;
  const allowed = ACTION_ROLES[action];
  return normalized.some((role) => allowed.includes(role));
}

export function assertStaffAccess(roles: unknown, action: StaffAction): void {
  if (!hasStaffAccess(roles, action)) {
    throw new AppError(`Forbidden: role cannot perform staff action ${action}`, 'FORBIDDEN', 403);
  }
}
