/**
 * Package entitlement for statutory reports (plan 0.6, decision k). The gateway
 * `statutory-report` resource only admits the request; this decides each key.
 * Same normalisation, portal denial and admin rule as report-access.ts.
 */
import {
  isSchoolBoundPrincipal,
  principalInstitutions,
  type InstitutionScopePrincipal,
} from '@proctira/common';

import {
  hasPortalRole,
  isReportManager,
  isReportStaff,
  normalizeReportRoles,
} from '../report-access.js';

import { isStatutoryReportKey, STATUTORY_REPORTS } from './registry.js';
import {
  STATUTORY_REPORT_KEYS,
  type StatutoryReportKey,
  type StatutorySchoolScope,
} from './types.js';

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

/**
 * PR-A review S-1: the verified principal's school scope by the PRC-H004 rule
 * (the gateway's institution-scope hook). null when the caller may read every
 * school of the tenant; a present but malformed claim gives [] (no school).
 */
export function resolveStatutorySchoolScope(
  principal: InstitutionScopePrincipal | null | undefined,
): StatutorySchoolScope {
  if (!isSchoolBoundPrincipal(principal)) return null;
  return principalInstitutions(principal).map((id) => id.toLowerCase());
}

/**
 * Whether the caller sees other users' statutory runs and artifacts: a report
 * manager who is not school-bound. A school-bound manager (a school's
 * principal) sees only its own runs, which passed the school check when they
 * were generated (decision A-s1).
 */
export function mayManageStatutoryRuns(roles: Roles, schools: StatutorySchoolScope): boolean {
  return schools === null && isReportManager(roles);
}

/** A statutory artifact: an entitled caller who requested it, or (unbound) a report manager. */
export function mayAccessStatutoryArtifact(
  roles: Roles,
  schools: StatutorySchoolScope,
  actorId: string,
  artifact: { reportKey: string; requestedBy: string },
): boolean {
  if (!isStatutoryReportKey(artifact.reportKey)) return false;
  if (!canAccessStatutoryReport(roles, artifact.reportKey)) return false;
  if (mayManageStatutoryRuns(roles, schools)) return true;
  return artifact.requestedBy === actorId;
}
