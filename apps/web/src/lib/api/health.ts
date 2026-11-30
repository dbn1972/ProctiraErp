/**
 * Health service client.
 *
 * Validates: Requirement 12.1 — health records, special needs, counselling,
 * screenings.
 *
 * Access control: Backend health-service enforces role-based access. Pages
 * call requireSession() and pass the access token through gatewayFetch.
 */
import { GatewayError, gatewayFetch } from './gateway';
import { clampPageSize } from './pagination';
import {
  classifyListFailure,
  fetchList,
  itemsOrEmpty,
  type ListFailureKind,
  type ListResult,
} from './list-result';

export interface HealthRecord {
  id: string;
  studentId: string;
  studentName: string;
  bloodType?: string | null;
  allergies?: string[];
  chronicConditions?: string[];
  emergencyContactName?: string | null;
  emergencyContactPhone?: string | null;
  lastUpdated: string;
}

export interface SpecialNeedRecord {
  id: string;
  studentId: string;
  studentName: string;
  category: string;
  severity: 'MILD' | 'MODERATE' | 'SEVERE';
  accommodations: string[];
  iepActive: boolean;
}

export interface CounsellingSession {
  id: string;
  studentId: string;
  studentName: string;
  counsellorId?: string;
  counsellorName: string;
  sessionType?: string;
  sessionDate: string;
  topic: string;
  /** PRC-M476: domain status carried through (incl. NO_SHOW); unknown values pass as-is. */
  status: 'SCHEDULED' | 'COMPLETED' | 'CANCELLED' | 'NO_SHOW' | (string & NonNullable<unknown>);
}

/** Domain create payload for POST /health/counselling/sessions. */
export interface CreateCounsellingSessionInput {
  studentId: string;
  counsellorId: string;
  sessionDate: string;
  sessionType: 'individual' | 'group' | 'family' | 'crisis';
  reason: string;
  caseNotes: string;
  outcome?: string;
  followUpRequired: boolean;
  followUpDate?: string;
  status: 'scheduled' | 'completed' | 'cancelled' | 'no-show';
}

/** Domain entity returned by POST /health/counselling/sessions. */
export interface CreatedCounsellingSession {
  id: string;
  tenantId: string;
  studentId: string;
  counsellorId: string;
  sessionDate: string;
  sessionType: string;
  reason: string;
  caseNotes: string;
  outcome: string | null;
  followUpRequired: boolean;
  followUpDate: string | null;
  status: string;
  createdAt: string;
  updatedAt: string;
}

export interface ScreeningProgram {
  id: string;
  name: string;
  description?: string | null;
  gradeLevel: string;
  assessmentTypes: string[];
  scheduledDate?: string | null;
  status: string;
}

/**
 * Health personnel cleared to read health records.
 *
 * Compared case-insensitively against the whole `roleName`, never as a substring:
 * `canAccessPhiAccessLogs` used substring matching and that is the bug this file's
 * tests now pin. Listed lowercase; callers normalise.
 */
const HEALTH_RECORD_ROLES = new Set([
  'health_officer',
  'nurse',
  'school_nurse',
  'health_admin',
  'super_admin',
  'system_admin',
  'counsellor',
]);

/**
 * Roles cleared to read the PHI *access log* — the register of who looked at a
 * child's health data. Deliberately a strict subset of {@link HEALTH_RECORD_ROLES}:
 * a nurse or counsellor may treat a student without being able to audit colleagues.
 *
 * `super_admin` is here because the gateway's health plugin canonicalises a
 * `SUPER_ADMIN` JWT role to `system_admin` before the health service sees it
 * (`apps/api-gateway/src/health-ui-plugin.ts`), so the API serves that user. Dropping it
 * from this set would deny the page to someone the API answers — a silent disagreement
 * between the two gates, which is the class of bug this file is being fixed for.
 */
const PHI_ACCESS_LOG_ROLES = new Set([
  'health_admin',
  'health_officer',
  'system_admin',
  'super_admin',
]);

/**
 * Returns true when the user has the role required to access health records.
 * Accepts UI enum names and backend snake_case roles.
 */
export function canAccessHealthRecords(roles: Array<{ roleName: string }>): boolean {
  return roles.some((role) => HEALTH_RECORD_ROLES.has(role.roleName.toLowerCase()));
}

/**
 * PHI access log viewer — mirrors `HealthService.listPhiAccessLogs`.
 *
 * This used `roleName.includes('administrator')` and `includes('health_officer')`,
 * which inverted the intended hierarchy: the *stricter* gate was the looser one.
 * `Administrator` and `Super Administrator` — two roles shipped in `DEFAULT_ROLES`,
 * neither of which appears in the health-records allow-list — matched
 * `includes('administrator')` and could read the PHI access log. So could
 * `library_administrator`, `canteen_administrator`, `former_health_officer` and
 * `trainee_health_officer`. Whole-value matching only.
 *
 * (`Super Administrator` does hold `{ resource: '*', action: 'manage' }` in coarse RBAC,
 * so it is denied here by omission from the health allow-list rather than by an explicit
 * rule. The inversion stands either way: the audit trail was reachable while the records
 * it audits were not.)
 */
export function canAccessPhiAccessLogs(roles: Array<{ roleName: string }>): boolean {
  return roles.some((role) => PHI_ACCESS_LOG_ROLES.has(role.roleName.toLowerCase()));
}

/**
 * UATENV-D26: the tenant-wide registers (`/health/incidents`,
 * `/health/vaccinations`) are served only to `TENANT_WIDE_HEALTH_ROLES`
 * (`hasHealthAccess` with no student, packages/backend/health/src/health-service.ts).
 * A school-bound nurse, health officer or counsellor is refused there, so the
 * web does not offer those screens to them.
 *
 * Mirrors the gateway health plugin's mapping (`apps/api-gateway/src/health-ui-plugin.ts`):
 * role names `health_admin` / `system_admin`, and `super_admin`, which it
 * canonicalises to `system_admin`; role ids `health_admin` / `system_admin`
 * (never `super-admin`: a platform role gets no PHI through its role id).
 */
const TENANT_WIDE_HEALTH_ROLE_NAMES = new Set(['health_admin', 'system_admin', 'super_admin']);
const TENANT_WIDE_HEALTH_ROLE_IDS = new Set(['health_admin', 'system_admin']);

export function canAccessTenantWideHealthLists(
  roles: ReadonlyArray<{ roleName?: string; roleId?: string }>,
): boolean {
  return roles.some(
    (role) =>
      (typeof role.roleName === 'string' &&
        TENANT_WIDE_HEALTH_ROLE_NAMES.has(role.roleName.toLowerCase())) ||
      (typeof role.roleId === 'string' &&
        TENANT_WIDE_HEALTH_ROLE_IDS.has(role.roleId.toLowerCase().replace(/-/g, '_'))),
  );
}

/**
 * Read the health-records list, preserving *why* it is empty.
 *
 * Reference conversion for the `throwOnError: false` + `?? []` pattern (see
 * `lib/api/list-result.ts`). Health is where the collapse did the most damage: the web
 * guard and the health service disagreed about which role names are cleared, so a
 * genuinely authorized user was refused by the service and the page said "no records"
 * instead of reporting the denial.
 */
export async function listHealthRecordsResult(
  query?: HealthListPageQuery,
): Promise<ListResult<HealthRecord>> {
  return fetchList<HealthRecord>(`/health/records${healthPageQs(query)}`, {
    next: { revalidate: 0 },
  });
}

/** PRC-L408: one page of a health list (pageSize ≤ 100); omit for the full list. */
export interface HealthListPageQuery {
  page: number;
  pageSize?: number;
}

/** Rows per page on the paged health lists. */
export const HEALTH_LIST_PAGE_SIZE = 50;

function healthPageQs(query?: HealthListPageQuery): string {
  if (!query) return '';
  const qs = new URLSearchParams();
  qs.set('page', String(Math.max(1, Math.floor(query.page) || 1)));
  qs.set('pageSize', String(clampPageSize(query.pageSize ?? HEALTH_LIST_PAGE_SIZE)));
  return `?${qs.toString()}`;
}

/**
 * PRC-H021: single-record read that keeps *why* no record came back. A 404 means no
 * record is on file; any other failure (403, 5xx, network) must never be rendered as
 * an empty allergy list.
 */
export type HealthRecordResult =
  { ok: true; record: HealthRecord } | { ok: false; kind: ListFailureKind; status: number };

export async function getHealthRecordResult(studentId: string): Promise<HealthRecordResult> {
  const result = await gatewayFetch<HealthRecord>(
    `/health/records/${encodeURIComponent(studentId)}`,
    { throwOnError: false, next: { revalidate: 0 } },
  );
  if (result.ok && result.data) return { ok: true, record: result.data };
  const status = result.ok ? 404 : result.status;
  return { ok: false, kind: classifyListFailure(status), status };
}

/** PRC-H021: vaccinations read that distinguishes "none on file" from a failed load. */
export async function listStudentVaccinationsResult(
  studentId: string,
): Promise<ListResult<VaccinationRecord>> {
  return fetchList<VaccinationRecord>(
    `/health/vaccinations/student/${encodeURIComponent(studentId)}`,
    { next: { revalidate: 0 } },
  );
}

export async function getHealthRecord(studentId: string): Promise<HealthRecord | null> {
  const result = await gatewayFetch<HealthRecord>(
    `/health/records/${encodeURIComponent(studentId)}`,
    {
      throwOnError: false,
      next: { revalidate: 0 },
    },
  );
  return result.data;
}

export async function listSpecialNeedsResult(): Promise<ListResult<SpecialNeedRecord>> {
  return fetchList<SpecialNeedRecord>('/health/special-needs', { next: { revalidate: 0 } });
}

export async function listSpecialNeeds(): Promise<SpecialNeedRecord[]> {
  return itemsOrEmpty(await listSpecialNeedsResult());
}

export async function listCounsellingSessionsResult(): Promise<ListResult<CounsellingSession>> {
  return fetchList<CounsellingSession>('/health/counselling', { next: { revalidate: 0 } });
}

export async function listCounsellingSessions(): Promise<CounsellingSession[]> {
  return itemsOrEmpty(await listCounsellingSessionsResult());
}

/**
 * Creates a counselling session via the in-process health domain plugin
 * (`POST /health/counselling/sessions`). Throws GatewayError on failure.
 */
export async function createCounsellingSession(
  input: CreateCounsellingSessionInput,
): Promise<CreatedCounsellingSession> {
  const result = await gatewayFetch<CreatedCounsellingSession>('/health/counselling/sessions', {
    method: 'POST',
    json: input,
  });
  if (!result.data) {
    throw new GatewayError({
      status: result.status,
      code: result.error?.code ?? 'CREATE_FAILED',
      message: result.error?.message ?? 'Failed to create counselling session',
    });
  }
  return result.data;
}

/** HL-O1: keeps why the register is empty (denied / unavailable vs none). */
export async function listScreeningProgramsResult(): Promise<ListResult<ScreeningProgram>> {
  return fetchList<ScreeningProgram>('/health/screenings', { next: { revalidate: 0 } });
}

export interface AllergyRecord {
  id: string;
  tenantId: string;
  studentId: string;
  allergyType: string;
  description: string;
  severity: string;
  reaction: string | null;
  treatment: string | null;
  diagnosedDate: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateAllergyInput {
  studentId: string;
  allergyType: string;
  description: string;
  severity: 'mild' | 'moderate' | 'severe' | 'life-threatening';
  reaction?: string;
  treatment?: string;
  diagnosedDate?: string;
}

export interface VaccinationRecord {
  id: string;
  tenantId: string;
  studentId: string;
  vaccineName: string;
  doseNumber: number;
  dateAdministered: string;
  administeredBy: string | null;
  batchNumber: string | null;
  nextDueDate: string | null;
  notes: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateVaccinationInput {
  studentId: string;
  vaccineName: string;
  doseNumber: number;
  dateAdministered: string;
  administeredBy?: string;
  batchNumber?: string;
  nextDueDate?: string;
  notes?: string;
}

export interface PhiAccessLogRow {
  id: string;
  tenantId: string;
  actorUserId: string;
  studentId: string;
  resourceType: string;
  resourceId: string | null;
  action: string;
  createdAt: string;
}

export interface NurseIncidentRecord {
  id: string;
  tenantId: string;
  studentId: string;
  institutionId: string | null;
  incidentAt: string;
  category: string;
  severity: string;
  notes: string;
  reportedBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface CreateNurseIncidentInput {
  studentId: string;
  institutionId?: string;
  incidentAt: string;
  category: string;
  severity: 'low' | 'medium' | 'high' | 'critical';
  notes?: string;
  // HL-O2: no reportedBy; the server records the signed-in user (PRC-M520).
}

/** PRC-M146: allergies read that distinguishes "none on file" from a failed load. */
export async function listStudentAllergiesResult(
  studentId: string,
): Promise<ListResult<AllergyRecord>> {
  return fetchList<AllergyRecord>(`/health/allergies/student/${encodeURIComponent(studentId)}`, {
    next: { revalidate: 0 },
  });
}

export async function createAllergy(input: CreateAllergyInput): Promise<AllergyRecord> {
  const result = await gatewayFetch<AllergyRecord>('/health/allergies', {
    method: 'POST',
    json: input,
  });
  if (!result.data) {
    throw new GatewayError({
      status: result.status,
      code: result.error?.code ?? 'CREATE_FAILED',
      message: result.error?.message ?? 'Failed to create allergy',
    });
  }
  return result.data;
}

/**
 * Tenant-wide immunisation register (Wave 10 Option B). HL-O1: keeps why the register
 * is empty, so a 403 or 5xx is not shown as "No vaccinations recorded yet".
 */
export async function listVaccinationsResult(
  query?: HealthListPageQuery,
): Promise<ListResult<VaccinationRecord>> {
  return fetchList<VaccinationRecord>(`/health/vaccinations${healthPageQs(query)}`, {
    next: { revalidate: 0 },
  });
}

export async function createVaccination(input: CreateVaccinationInput): Promise<VaccinationRecord> {
  const result = await gatewayFetch<VaccinationRecord>('/health/vaccinations', {
    method: 'POST',
    json: input,
  });
  if (!result.data) {
    throw new GatewayError({
      status: result.status,
      code: result.error?.code ?? 'CREATE_FAILED',
      message: result.error?.message ?? 'Failed to create vaccination',
    });
  }
  return result.data;
}

/**
 * PHI access log. HL-O1: a 5xx or network failure used to come back as "no rows"; the
 * result now keeps the failure kind (401/403/422 stay distinguishable as before).
 */
export async function listPhiAccessLogsResult(
  studentId?: string,
): Promise<ListResult<PhiAccessLogRow>> {
  const qs = studentId ? `?studentId=${encodeURIComponent(studentId)}` : '';
  return fetchList<PhiAccessLogRow>(`/health/phi-access${qs}`, { next: { revalidate: 0 } });
}

/** HL-O1: keeps why the incident register is empty (denied / unavailable vs none). */
export async function listNurseIncidentsResult(): Promise<ListResult<NurseIncidentRecord>> {
  return fetchList<NurseIncidentRecord>('/health/incidents', { next: { revalidate: 0 } });
}

export async function createNurseIncident(
  input: CreateNurseIncidentInput,
): Promise<NurseIncidentRecord> {
  const result = await gatewayFetch<NurseIncidentRecord>('/health/incidents', {
    method: 'POST',
    json: input,
  });
  if (!result.data) {
    throw new GatewayError({
      status: result.status,
      code: result.error?.code ?? 'CREATE_FAILED',
      message: result.error?.message ?? 'Failed to create incident',
    });
  }
  return result.data;
}
