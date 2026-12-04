/**
 * t10 minimisation rule table: which principal may receive which canary field
 * in an API response. Every asserted rule cites the code that defines it, so
 * a failing case is a sink that does not follow the repository's own rule.
 * Fields with no code rule for staff readers (names, contact details, guardian
 * details) are asserted only for portal principals that do not own the
 * record; their staff exposure goes to exposure-matrix.csv for manual review
 * (dpdp-checklist.md, purpose limitation).
 */

/** How a walk principal relates to the canary student. */
export type PortalLink = 'staff' | 'unlinked-portal' | 'linked-guardian';

export interface Audience {
  /** Catalogue role id (lower-cased before matching). */
  role: string;
  link: PortalLink;
}

/** Portal roles of the catalogue (foundation PORTAL_ROLES plus applicant). */
export const PORTAL_ROLE_IDS: ReadonlySet<string> = new Set([
  'guardian',
  'parent',
  'student',
  'applicant',
]);

/** packages/backend/student/src/student-portal-access.ts ADMIN_ROLES + REGISTRAR_ROLES. */
export const NATIONAL_ID_ROLES: ReadonlySet<string> = new Set([
  'admin',
  'super-admin',
  'super_admin',
  'system_admin',
  'system-admin',
  'principal',
  'school_admin',
  'school-admin',
  'registrar',
  'admissions_officer',
  'student_affairs',
  'data_clerk',
]);

/** packages/backend/health/src/health-service.ts HEALTH_AUTHORIZED_ROLES. */
export const HEALTH_ROLES: ReadonlySet<string> = new Set([
  'health_officer',
  'school_nurse',
  'health_admin',
  'system_admin',
  'counsellor',
]);

/**
 * packages/backend/staff/src/staff-access.ts: canViewStaffIdentity = staff.update
 * = HR_OFFICER_ROLES (hr_officer, staff_admin, registrar, admissions_officer + ADMIN_ROLES).
 */
export const STAFF_IDENTITY_ROLES: ReadonlySet<string> = new Set([
  'hr_officer',
  'staff_admin',
  'registrar',
  'admissions_officer',
  'admin',
  'super-admin',
  'super_admin',
  'system_admin',
  'system-admin',
  'principal',
  'school_admin',
  'school-admin',
]);

export type RuleKind =
  | 'student-identity' // names, contact of a child: portal owner only among portal roles
  | 'student-national-id'
  | 'guardian-contact'
  | 'health'
  | 'counselling-notes'
  | 'staff-name'
  | 'staff-identity';

export interface FieldRule {
  kind: RuleKind;
  /** Where the rule comes from. */
  source: string;
  allow(a: Audience): boolean;
  /** False when only portal principals are asserted (staff exposure is recorded). */
  assertStaff: boolean;
}

const norm = (r: string) => r.trim().toLowerCase();
const isPortal = (a: Audience) => a.link !== 'staff' || PORTAL_ROLE_IDS.has(norm(a.role));

export const RULES: Record<RuleKind, FieldRule> = {
  'student-identity': {
    kind: 'student-identity',
    source:
      'student-portal-access.ts (PRC-C010/C011): portal readers see only their linked children / own record',
    allow: (a) => (isPortal(a) ? a.link === 'linked-guardian' : true),
    assertStaff: false,
  },
  'student-national-id': {
    kind: 'student-national-id',
    source:
      'student/routes.ts maskStudentPii + student-portal-access.ts mayViewNationalId (PRC-C010): registrar/admin roles only',
    allow: (a) => !isPortal(a) && NATIONAL_ID_ROLES.has(norm(a.role)),
    assertStaff: true,
  },
  'guardian-contact': {
    kind: 'guardian-contact',
    source:
      'student-portal-access.ts (PRC-C010/C011): guardian details of a child go to staff readers and that child`s guardians only',
    allow: (a) => (isPortal(a) ? a.link === 'linked-guardian' : true),
    assertStaff: false,
  },
  health: {
    kind: 'health',
    source:
      'health-service.ts hasHealthAccess: HEALTH_AUTHORIZED_ROLES (institution-scoped) or the student`s guardian',
    allow: (a) => (isPortal(a) ? a.link === 'linked-guardian' : HEALTH_ROLES.has(norm(a.role))),
    assertStaff: true,
  },
  'counselling-notes': {
    kind: 'counselling-notes',
    source:
      'phi-field-acl.ts applyCounsellingCaseNotesAcl (P0-09): case notes are [REDACTED] without an approved break-glass grant',
    allow: () => false,
    assertStaff: true,
  },
  'staff-name': {
    kind: 'staff-name',
    source: 'no field rule: staff names are directory data (recorded, not asserted)',
    allow: () => true,
    assertStaff: false,
  },
  'staff-identity': {
    kind: 'staff-identity',
    source:
      'staff/routes.ts formatStaffResponse + staff-access.ts canViewStaffIdentity (PRC-L362/M378): HR writers and admins only',
    allow: (a) => !isPortal(a) && STAFF_IDENTITY_ROLES.has(norm(a.role)),
    assertStaff: true,
  },
};

/** Rule kind of a canary field (see canary.ts CANARY_DEFS). */
export function ruleKindFor(field: string): RuleKind {
  const [, name = ''] = field.split('.');
  if (field === 'health.counsellingNotes') return 'counselling-notes';
  if (field.startsWith('health.') || name === 'allergy') return 'health';
  if (field.startsWith('guardian.') || name === 'guardianPhone') return 'guardian-contact';
  if (field.startsWith('staff.') || field.startsWith('erasestaff.')) {
    return name === 'identityNumber' || name === 'phone' ? 'staff-identity' : 'staff-name';
  }
  if (name === 'nationalId' || name === 'identityDocument') return 'student-national-id';
  return 'student-identity';
}

export interface RuleVerdict {
  field: string;
  kind: RuleKind;
  allowed: boolean;
  /** True when a received field breaks an asserted rule. */
  violation: boolean;
}

/** Judges the canary fields one principal received from one response. */
export function judge(a: Audience, receivedFields: readonly string[]): RuleVerdict[] {
  return receivedFields.map((field) => {
    const rule = RULES[ruleKindFor(field)];
    const allowed = rule.allow(a);
    const asserted = isPortal(a) || rule.assertStaff;
    return { field, kind: rule.kind, allowed, violation: !allowed && asserted };
  });
}
