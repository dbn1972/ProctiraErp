/**
 * PRC-M319: role gate for staff provisioning of the guardian custody graph (households,
 * household members, student custody, custody restrictions) and for the staff messaging
 * routes under `/parent-portal/staff/*`.
 *
 * Owner decision 2026-11-21: school_admin and registrar only, not finance staff. In the D2
 * role catalogue the school administrator is the tenant `admin` realm role; `school_admin`
 * and `school-admin` are the spellings module allow-lists use for the same role. Principal,
 * platform/super admins, finance, consent and messaging staff roles are deliberately absent:
 * this set is narrower than isConsentStaff / isFeesStaff / isMessagingStaff.
 */
import { normalizeParentPortalRoles } from './parent-portal-fees-access.js';
const PROVISIONING_STAFF_ROLES = new Set<string>([
  'admin',
  'school_admin',
  'school-admin',
  'registrar',
]);
/** True when the caller may provision custody records and use the staff messaging routes. */
export function isProvisioningStaff(roles: unknown): boolean {
  return normalizeParentPortalRoles(roles).some((role) => PROVISIONING_STAFF_ROLES.has(role));
}
