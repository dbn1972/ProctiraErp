/**
 * Package entitlement for statutory reports (plan 0.6, decision k). The gateway
 * `statutory-report` resource only admits the request; this decides each key.
 * Same normalisation, portal denial and admin rule as report-access.ts.
 */
import {
  hasPortalRole,
  isReportManager,
  isReportStaff,
  normalizeReportRoles,
} from '../report-access.js';

import { isStatutoryReportKey, STATUTORY_REPORTS } from './registry.js';
import { STATUTORY_REPORT_KEYS, type StatutoryReportKey } from './types.js';

type Roles = Parameters<typeof normalizeReportRoles>[0];

function portalOnly(roles: Roles): boolean {
  return hasPortalRole(roles) && !isReportStaff(roles);
}

export function canAccessStatutoryReport(roles: Roles, key: string): boolean {
  if (!isStatutoryReportKey(key)) return false;
  if (portalOnly(roles)) return false;
  if (isReportManager(roles)) return true;
  const allowed = STATUTORY_REPORTS[key].roles;
  return normalizeReportRoles(roles).some((r) => allowed.has(r));
}

/** The statutory keys the caller may generate or read, in registry order. */
export function entitledStatutoryKeys(roles: Roles): StatutoryReportKey[] {
  return STATUTORY_REPORT_KEYS.filter((key) => canAccessStatutoryReport(roles, key));
}
