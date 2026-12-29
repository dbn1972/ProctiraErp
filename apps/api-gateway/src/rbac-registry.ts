/**
 * Gateway RBAC registry — DEFAULT_ROLES plus campus/platform extensions (G-101).
 */

import {
  applyAdmissionsDomainRoleGrants,
  applyAdmissionsLookupReadGrants,
  applyCampusDomainRoleGrants,
  applyFeesDomainRoleGrants,
  applyStatutoryReportRoleGrants,
  STATUTORY_REPORT_RESOURCE,
  applyPayrollReturnRoleGrants,
  PAYROLL_RETURN_RESOURCE,
} from '@proctira/auth';
import type { Permission, PermissionAction, RoleDefinition } from '@proctira/backend-auth';
import { DEFAULT_ROLES, RbacPermissionRegistry } from '@proctira/backend-auth';

/** Campus domain resources not fully covered by shared DEFAULT_ROLES. */
const CAMPUS_MANAGE_RESOURCES = [
  'health',
  'scholarship',
  'lms',
  'fees',
  'parent',
  'timetable',
  'gradebook',
  'curriculum',
  'hostel',
  'transport',
  'library',
  'communication',
  'notification',
  'registration',
  'developer',
  'report',
  'workflow',
  // PRC-H111: disciplinary / counselling / complaint cases (see CASE_RESOURCE).
  'case',
  'assessment',
  'student',
  'student-portal',
] as const;

const CAMPUS_MANAGE: Permission[] = CAMPUS_MANAGE_RESOURCES.map((resource) => ({
  resource,
  action: 'manage' as const,
}));

/**
 * URL path segment (first under /api/v1) → RBAC resource name.
 * Platform console paths map to the synthetic `platform` resource.
 */
export const PATH_RESOURCE_MAP: Record<string, string> = {
  students: 'student',
  institutions: 'institution',
  // Area labels for institution screens (GET /areas/tree). Same resource as institutions.
  areas: 'institution',
  // Cross-board / inter-institution transfer detail (GET /transfers/:id).
  transfers: 'student',
  staff: 'staff',
  attendance: 'attendance',
  examinations: 'examination',
  assessments: 'assessment',
  timetable: 'timetable',
  gradebook: 'gradebook',
  curriculum: 'curriculum',
  scholarships: 'scholarship',
  lms: 'lms',
  health: 'health',
  workflows: 'workflow',
  notifications: 'notification',
  transport: 'transport',
  communication: 'communication',
  hostel: 'hostel',
  library: 'library',
  'parent-portal': 'parent',
  'student-portal': 'student-portal',
  registrations: 'registration',
  admissions: 'registration',
  fees: 'fees',
  developer: 'developer',
  // G-701 / G-702: native prefixes served by mounted packages
  enrollments: 'student',
  'grading-schemes': 'assessment',
  'assessment-items': 'assessment',
  outcomes: 'assessment',
  results: 'assessment',
  'report-cards': 'assessment',
  // G-901: institution academics sub-domains mounted by institutionPlugin
  'academic-periods': 'institution',
  grades: 'institution',
  classes: 'institution',
  subjects: 'institution',
  'institution-subjects': 'institution',
  infrastructure: 'institution',
  reports: 'report',
  'data-warehouse': 'report',
  pipelines: 'report',
  'workflow-engine': 'workflow',
  // G-910: tenant admin console (roles / users / settings) — tenant `admin`
  // holds `user: manage`, so no platform-admin rights needed.
  tenant: 'user',
  // G-924: SCIM 2.0 provisioning writes the same tenant directory.
  scim: 'user',
  // Platform control plane (billing / tenant lifecycle / audit log API)
  billing: 'platform',
  'tenant-lifecycle': 'platform',
  'audit-logs': 'platform',
  // G-7: sandbox provider capability discovery + sandbox IdP mint
  providers: 'platform',
  admin: 'platform',
  // Platform-admin console
  tenants: 'platform',
  plans: 'platform',
  'break-glass': 'platform',
  platform: 'platform',
  audit: 'platform',
  plugins: 'platform',
  themes: 'platform',
  // W1-ARCH-05: newly composed domain plugins
  'custom-fields': 'institution',
  dashboards: 'report',
  privacy: 'platform',
  // PRC-M387: the survey package was retired (topic 15, 2026-11-21). The mapping
  // stays so /surveys keeps its `survey` resource gate if a surface ever returns.
  surveys: 'survey',
};

/**
 * PRC-H111: cases are records about minors, so they are a dedicated RBAC
 * resource rather than part of `workflow`. School staff holding
 * `workflow:read` (teachers, staff) do NOT get it; only tenant admins,
 * principals, counsellors and discipline officers do. Per-case institution /
 * area / assignee scope is enforced in `@proctira/backend-workflow` CaseService.
 */
export const CASE_RESOURCE = 'case';

/** Role ids (never role names) that work cases within their own scope. */
export const CASE_WORKER_ROLE_IDS = ['counsellor', 'discipline_officer'] as const;

/**
 * PRC-M319: `/api/v1/parent-portal/staff/*` (custody-graph provisioning and staff
 * messaging) is its own resource so the portal self-service `parent` grants never reach
 * it. Owner decision 2026-11-21: school admin (`admin`) and registrar only, not finance
 * staff; `@proctira/backend-parent-portal` isProvisioningStaff decides again per route.
 */
export const PARENT_STAFF_RESOURCE = 'parent-staff';
export const PARENT_STAFF_ROLE_IDS = ['admin', 'registrar'] as const;

/**
 * `/api/v1/<segment>/<sub>` paths whose RBAC resource is narrower than the
 * segment default in {@link PATH_RESOURCE_MAP}.
 */
export const SUBPATH_RESOURCE_MAP: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  'workflow-engine': { cases: CASE_RESOURCE },
  'parent-portal': { staff: PARENT_STAFF_RESOURCE },
  // PRC-H044: tenant self-service read of its own billing entitlements. The
  // handler scopes strictly to the JWT tenant, so any authenticated principal
  // may read it (resource is in SELF_SERVICE_READ_RESOURCES). Everything else
  // under /billing stays the platform-admin `platform` resource.
  billing: { me: 'billing-self' },
  // AIT-T01-014: GET /health/system is the platform console's system-health
  // probe (platform-admin-ui plugin, `health` console area), not the PHI
  // `health` domain. Tenant health roles are refused here instead of passing
  // the hook and being refused by the plugin; the console's narrower platform
  // roles reach the plugin's area check (PRC-H001).
  health: { system: 'platform' },
  // Statutory program PR-A: /api/v1/reports/statutory/* (attendance register,
  // tuition fee certificate, UDISE+ DCF, PM POSHAN) is its own resource so the
  // principal and the accounts roles can generate there without gaining
  // report:create on the catalogue. The report package decides each key.
  reports: { statutory: STATUTORY_REPORT_RESOURCE },
  // PR-B7: the payroll returns (EPF ECR, ESI, Form 138/24Q, Form 130/16 Part B, gratuity,
  // bonus) are their own read-only resource, so the finance roles reach them without any
  // `staff` grant (@proctira/auth payroll-return-roles.ts; staff-access payroll.returns.read).
  staff: { 'payroll-returns': PAYROLL_RETURN_RESOURCE },
};

/**
 * G-702: `/api/v1/<segment>` paths outside `/auth` that are NOT in
 * {@link PATH_RESOURCE_MAP} are denied for every non-platform-admin caller.
 * Adding a mounted prefix therefore requires an explicit RBAC mapping.
 * The gateway test `gateway-mount-matrix.test.ts` enforces that every mounted
 * prefix appears here.
 */
export const UNMAPPED_API_RESOURCE = '__unmapped__';

/**
 * Paths under /api/v1 that are gateway-owned utilities, not domain resources.
 * PRC-L001: `meta` serves the authenticated API contract (error-code registry,
 * deprecation policy) and must be readable by every authenticated caller.
 */
export const GATEWAY_UTILITY_SEGMENTS = new Set(['services', 'storage', 'meta']);

/**
 * G-712: resources any authenticated principal may READ (own-scope filtering
 * happens in the domain plugin) — notifications and the parent/student portal.
 */
export const SELF_SERVICE_READ_RESOURCES = new Set(['notification', 'parent', 'billing-self']);

/**
 * AIT-T01-010: the notification package's `notification.self` writes (own
 * preferences, own devices, mark own notification read). The package binds
 * each write to the JWT `sub`, so every authenticated principal may make them;
 * broadcast send, rules and templates stay on the staff `notification`
 * resource (`isNotificationStaffPath`, mutating-route-authz.ts).
 */
export const NOTIFICATION_SELF_RESOURCE = 'notification-self';

/** Resources any authenticated principal may WRITE (own scope enforced by the package). */
export const SELF_SERVICE_WRITE_RESOURCES: ReadonlySet<string> = new Set([
  NOTIFICATION_SELF_RESOURCE,
]);

/**
 * PRC-L280: dedicated RBAC resource for READING the tenant's own audit log via
 * `GET /api/v1/audit-logs*`. On base those reads resolved to the platform-admin
 * `platform` resource, so a tenant administrator was 403'd on its own audit
 * trail. L280 re-scopes the READ to this resource — granted to the tenant
 * `admin` — while the `@proctira/backend-audit` route handler and Postgres RLS
 * bind every returned row to the caller's tenant. WRITES are unchanged: the
 * mutating `/api/v1/audit-logs` routes keep the `platform` guard via the pinned
 * `audit-logs.*` overrides in `mutating-route-authz.ts`, so this read re-scope
 * cannot widen who may write audit evidence.
 */
export const AUDIT_READ_RESOURCE = 'audit-read';

/**
 * True when the request is a READ of the tenant audit-log API
 * (`GET /api/v1/audit-logs` and sub-paths). Mutating verbs are excluded so they
 * continue to resolve through the mutating-route inventory (platform guard).
 */
export function isAuditLogsReadPath(method: string, pathname: string): boolean {
  if (method.toUpperCase() !== 'GET' && method.toUpperCase() !== 'HEAD') return false;
  const path = pathname.split('?')[0] ?? pathname;
  return path === '/api/v1/audit-logs' || path.startsWith('/api/v1/audit-logs/');
}

/**
 * Portal self-service writes: parents/guardians/students act on their own
 * links, message threads, consent decisions and fee payments. The gateway
 * grants the verb; `@proctira/backend-parent-portal` binds every row to the
 * JWT `sub` (G-306) so no cross-actor write is possible.
 */
export const PORTAL_SELF_SERVICE_WRITES: ReadonlyArray<{
  resource: string;
  action: PermissionAction;
}> = [
  { resource: 'parent', action: 'create' },
  { resource: 'parent', action: 'update' },
  { resource: 'parent', action: 'delete' },
];

export const PLATFORM_PATH_SEGMENTS = new Set([
  'tenants',
  'plans',
  'break-glass',
  'platform',
  'audit',
  'plugins',
  'themes',
  'billing',
  'tenant-lifecycle',
  'audit-logs',
  'admin',
]);

/**
 * Role IDs that may access the platform admin console (G-104). Defined once in
 * @proctira/common so domain packages (theme, PRC-M395) share the exact set.
 */
export { PLATFORM_ADMIN_ROLE_IDS } from '@proctira/common';

/** Map HTTP method → PermissionAction. */
export function actionForMethod(method: string): PermissionAction {
  switch (method.toUpperCase()) {
    case 'GET':
    case 'HEAD':
      return 'read';
    case 'POST':
      return 'create';
    case 'PUT':
    case 'PATCH':
      return 'update';
    case 'DELETE':
      return 'delete';
    default:
      return 'read';
  }
}

/**
 * Resolve RBAC resource from a request URL path under /api/v1.
 * Returns undefined when the path is outside /api/v1, is auth, or a gateway
 * utility; returns {@link UNMAPPED_API_RESOURCE} for unknown segments so the
 * gateway can default-deny (G-702).
 */
export function resourceForApiPath(pathname: string): string | undefined {
  const path = pathname.split('?')[0] ?? pathname;
  if (!path.startsWith('/api/v1/')) return undefined;
  if (path.startsWith('/api/v1/auth/') || path === '/api/v1/auth') return undefined;

  const rest = path.slice('/api/v1/'.length);
  const [segment, sub] = rest.split('/').filter(Boolean);
  if (!segment) return undefined;
  if (GATEWAY_UTILITY_SEGMENTS.has(segment)) return undefined;
  const narrowed = sub ? SUBPATH_RESOURCE_MAP[segment]?.[sub] : undefined;
  if (narrowed) return narrowed;
  return PATH_RESOURCE_MAP[segment] ?? UNMAPPED_API_RESOURCE;
}

function cloneRoles(roles: RoleDefinition[]): RoleDefinition[] {
  return roles.map((role) => ({
    ...role,
    permissions: role.permissions.map((p) => ({ ...p })),
  }));
}

/**
 * Build the gateway permission registry from DEFAULT_ROLES, extending campus
 * resources for admin/teacher/nurse/parent and adding platform_admin.
 */
export function createGatewayRbacRegistry(): RbacPermissionRegistry {
  const roles = cloneRoles(DEFAULT_ROLES);

  const admin = roles.find((r) => r.roleId === 'admin');
  if (admin) {
    // PRC-L004: the tenant administrator owns its school/board branding (preview + edit).
    admin.permissions.push({ resource: 'branding', action: 'manage' });
    // PRC-L280: the tenant administrator may READ its own tenant's audit log
    // (rows are bound to the caller's tenant by the audit route handler + RLS).
    // Audit WRITES stay platform-only via the `audit-logs.*` mutating overrides.
    admin.permissions.push(
      { resource: AUDIT_READ_RESOURCE, action: 'read' },
      { resource: AUDIT_READ_RESOURCE, action: 'list' },
    );
    for (const perm of CAMPUS_MANAGE) {
      if (
        !admin.permissions.some((p) => p.resource === perm.resource && p.action === perm.action)
      ) {
        admin.permissions.push(perm);
      }
    }
  }

  // Principal runs one institution: campus manage minus platform (G-712 reads).
  const principal = roles.find((r) => r.roleId === 'principal');
  if (principal) {
    for (const perm of CAMPUS_MANAGE) {
      if (
        !principal.permissions.some((p) => p.resource === perm.resource && p.action === perm.action)
      ) {
        principal.permissions.push(perm);
      }
    }
  }

  // Campus reads shared by every school-staff role (G-712 GET enforcement).
  const STAFF_READS: Permission[] = [
    { resource: 'timetable', action: 'read' },
    { resource: 'timetable', action: 'list' },
    { resource: 'communication', action: 'read' },
    { resource: 'library', action: 'read' },
    { resource: 'hostel', action: 'read' },
    { resource: 'transport', action: 'read' },
    { resource: 'examination', action: 'read' },
    { resource: 'report', action: 'read' },
    { resource: 'workflow', action: 'read' },
    { resource: 'fees', action: 'read' },
    { resource: 'scholarship', action: 'read' },
    { resource: 'registration', action: 'read' },
  ];

  const teacher = roles.find((r) => r.roleId === 'teacher');
  if (teacher) {
    const teacherExtras: Permission[] = [
      ...STAFF_READS,
      { resource: 'gradebook', action: 'create' },
      { resource: 'gradebook', action: 'read' },
      { resource: 'gradebook', action: 'update' },
      { resource: 'gradebook', action: 'list' },
      { resource: 'curriculum', action: 'create' },
      { resource: 'curriculum', action: 'read' },
      { resource: 'curriculum', action: 'update' },
      { resource: 'curriculum', action: 'list' },
      { resource: 'health', action: 'read' },
      { resource: 'workflow', action: 'create' },
      { resource: 'workflow', action: 'update' },
      // G-801: teachers author school-scoped assignments / homework / quizzes and grade.
      { resource: 'lms', action: 'create' },
      { resource: 'lms', action: 'read' },
      { resource: 'lms', action: 'update' },
      { resource: 'lms', action: 'delete' },
      { resource: 'lms', action: 'list' },
    ];
    teacher.permissions.push(...teacherExtras);
  }

  const staffRole = roles.find((r) => r.roleId === 'staff');
  if (staffRole) {
    staffRole.permissions.push(
      ...STAFF_READS,
      { resource: 'gradebook', action: 'read' },
      { resource: 'lms', action: 'read' },
    );
  }

  const guardian = roles.find((r) => r.roleId === 'guardian');
  if (guardian) {
    guardian.permissions.push(
      ...PORTAL_SELF_SERVICE_WRITES,
      { resource: 'parent', action: 'read' },
      { resource: 'parent', action: 'list' },
      { resource: 'fees', action: 'read' },
      { resource: 'report', action: 'read' },
      { resource: 'library', action: 'read' },
    );
  }

  // W1-SEC-02 (D4): HR / registrar roles — gateway must align with
  // `@proctira/backend-staff` staff-access HR_OFFICER_ROLES (not only admin/principal).
  const STAFF_HR_PERMISSIONS: Permission[] = [{ resource: 'staff', action: 'manage' }];
  for (const roleId of ['hr_officer', 'staff_admin', 'registrar', 'admissions_officer'] as const) {
    // PRC-M015: DEFAULT_ROLES now lists these ids too. Replace the entry rather
    // than push a duplicate: the registry keeps the last duplicate, which would
    // drop the campus/fees grants applied to the first one below.
    const existing = roles.findIndex((role) => role.roleId === roleId);
    if (existing >= 0) roles.splice(existing, 1);
    roles.push({
      roleId,
      roleName: roleId
        .split('_')
        .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
        .join(' '),
      permissions: STAFF_HR_PERMISSIONS.map((p) => ({ ...p })),
    });
  }

  // H-D2 / T-O1: hostel and transport staff (warden, hostel_*, transport_*,
  // fleet_*) and a read-only registrar, as the packages' own access helpers
  // (hostel-access.ts, transport-access.ts) intend. Least privilege, one shared
  // matrix with the web registry; the package guards still run after this.
  applyCampusDomainRoleGrants(roles);
  // F-D3: finance roles (finance_officer, bursar, accountant: fees read/list/
  // create/delete) and a read-only registrar, as fees-access.ts intends. One
  // shared matrix with the web registry; the fees package guard still decides
  // each fees action (e.g. the accountant cannot approve concessions).
  applyFeesDomainRoleGrants(roles);
  // Statutory program PR-A (decision k): admin manage; principal, accountant, bursar and
  // finance_officer read/create on `statutory-report`. One matrix with the web registry;
  // @proctira/backend-report statutory/access.ts still decides each report key.
  applyStatutoryReportRoleGrants(roles);
  // PR-B7: payroll-return read/list for HR, finance and school admins (one matrix with the
  // web registry). Applied after the HR roles are rebuilt above so the grant is kept.
  applyPayrollReturnRoleGrants(roles);
  // UATENV-D19: the registrar reads and processes admissions (registration read/list/create/
  // update; the registration package guard still decides each action), plus gateway-only
  // institution read/list for the school-structure lookups the admissions screens show. No fees,
  // finance or delete grant is added.
  applyAdmissionsDomainRoleGrants(roles);
  applyAdmissionsLookupReadGrants(roles);
  // PRC-H111: case workers — case access; scope is enforced in CaseService.
  // AIT-T01-013/018: the counsellor also reads health records (web
  // HEALTH_RECORD_ROLES, health UI HEALTH_UI_ROLE_IDS, health package
  // HEALTH_AUTHORIZED_ROLES, PRC-H006/M273). Read/list only, no health write;
  // the package keeps the school-bound scope (hasHealthAccess).
  for (const roleId of CASE_WORKER_ROLE_IDS) {
    roles.push({
      roleId,
      roleName: roleId === 'counsellor' ? 'Counsellor' : 'Discipline Officer',
      permissions: [
        { resource: CASE_RESOURCE, action: 'manage' },
        ...(roleId === 'counsellor'
          ? [
              { resource: 'health', action: 'read' as const },
              { resource: 'health', action: 'list' as const },
            ]
          : []),
      ],
    });
  }

  // AIT-T12-007: gateway-only institution read/list, so the nurse's health forms can list
  // the schools (school structure, not personal data), as the registrar's admissions
  // lookups do (applyAdmissionsLookupReadGrants). Health writes stay school-bound in the
  // health package.
  roles.push({
    roleId: 'nurse',
    roleName: 'Nurse',
    permissions: [
      { resource: 'health', action: 'manage' },
      { resource: 'student', action: 'read' },
      { resource: 'student', action: 'list' },
      { resource: 'parent', action: 'read' },
      { resource: 'institution', action: 'read' },
      { resource: 'institution', action: 'list' },
    ],
  });

  // PRC-M319: custody provisioning + staff messaging (PARENT_STAFF_RESOURCE). Added after
  // the registrar entry is rebuilt above so the grant is not dropped.
  for (const roleId of PARENT_STAFF_ROLE_IDS) {
    roles
      .find((role) => role.roleId === roleId)
      ?.permissions.push({ resource: PARENT_STAFF_RESOURCE, action: 'manage' });
  }

  roles.push({
    roleId: 'parent',
    roleName: 'Parent',
    permissions: [
      ...PORTAL_SELF_SERVICE_WRITES,
      { resource: 'parent', action: 'read' },
      { resource: 'parent', action: 'list' },
      { resource: 'student', action: 'read' },
      { resource: 'attendance', action: 'read' },
      { resource: 'assessment', action: 'read' },
      { resource: 'health', action: 'read' },
      { resource: 'fees', action: 'read' },
      { resource: 'communication', action: 'read' },
      { resource: 'lms', action: 'read' },
      { resource: 'gradebook', action: 'read' },
      { resource: 'timetable', action: 'read' },
      { resource: 'report', action: 'read' },
      { resource: 'library', action: 'read' },
    ],
  });

  roles.push({
    roleId: 'student',
    roleName: 'Student',
    permissions: [
      ...PORTAL_SELF_SERVICE_WRITES,
      { resource: 'parent', action: 'read' },
      { resource: 'parent', action: 'list' },
      { resource: 'student-portal', action: 'read' },
      { resource: 'student-portal', action: 'list' },
      { resource: 'student', action: 'read' },
      { resource: 'attendance', action: 'read' },
      { resource: 'assessment', action: 'read' },
      { resource: 'gradebook', action: 'read' },
      { resource: 'timetable', action: 'read' },
      { resource: 'examination', action: 'read' },
      { resource: 'fees', action: 'read' },
      { resource: 'library', action: 'read' },
      { resource: 'hostel', action: 'read' },
      { resource: 'transport', action: 'read' },
      { resource: 'communication', action: 'read' },
      { resource: 'scholarship', action: 'read' },
      // G-801/G-802: learners read published work, submit, and practise;
      // `@proctira/backend-lms` binds every write to the JWT `sub`.
      { resource: 'lms', action: 'read' },
      { resource: 'lms', action: 'create' },
    ],
  });

  roles.push({
    roleId: 'platform_admin',
    roleName: 'Platform Administrator',
    permissions: [
      { resource: 'platform', action: 'manage' },
      { resource: '*', action: 'manage' },
    ],
  });

  return new RbacPermissionRegistry(roles);
}
