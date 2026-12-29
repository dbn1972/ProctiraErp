/**
 * Staff-service API client (server-side).
 *
 * Wraps the staff-service endpoints exposed through the API gateway:
 *   /api/v1/staff                  (CRUD, search)
 *   /api/v1/staff/assignments      (assignment CRUD)
 *   /api/v1/staff/appraisals       (appraisal CRUD)
 *   /api/v1/staff/appraisals/templates
 *   /api/v1/staff/training/...     (training programs, sessions, certifications)
 *
 * All calls are tenant-scoped via `gatewayFetch`.
 */
import { gatewayFetch } from './gateway';
import { gatewayFetchAllPages } from './gateway-all-pages';
import { clampPageSize } from './pagination';
import { fetchList, type ListResult } from './list-result';

/* ------------------------------------------------------------------ Types */

export interface Staff {
  id: string;
  firstName: string;
  lastName: string;
  dateOfBirth: string;
  identityNumber: string;
  contactPhone: string;
  contactEmail: string | null;
  position: string;
  status: string;
  customData: Record<string, unknown> | null;
  createdAt: string;
  updatedAt: string;
}

export interface PaginationMeta {
  page: number;
  pageSize: number;
  totalItems: number;
  totalPages: number;
}

export interface StaffListResponse {
  data: Staff[];
  meta: PaginationMeta;
}

export interface StaffListFilters {
  page?: number;
  pageSize?: number;
  search?: string;
  position?: string;
  status?: 'ACTIVE' | 'INACTIVE' | 'ALL';
  sortBy?: 'firstName' | 'lastName' | 'position' | 'createdAt';
  sortOrder?: 'asc' | 'desc';
  /** Convenience filter forwarded to backend (currently mapped to search). */
  institutionId?: string;
  /** PRC-M120: staff type tab (teaching / non-teaching by position, on approved leave today). */
  type?: 'ALL' | 'TEACHING' | 'NON_TEACHING' | 'ON_LEAVE';
}

export interface CreateStaffInput {
  firstName: string;
  lastName: string;
  dateOfBirth: string;
  identityNumber: string;
  contactPhone: string;
  contactEmail?: string;
  position: string;
  customData?: Record<string, unknown>;
}

export type UpdateStaffInput = Partial<CreateStaffInput>;

export interface Assignment {
  id: string;
  staffId: string;
  institutionId: string;
  subjectId: string;
  classId: string;
  role: string;
  allocationPercentage: number;
  startDate: string;
  endDate: string | null;
  status: string;
  createdAt: string;
  updatedAt: string;
}

export interface CreateAssignmentInput {
  staffId: string;
  institutionId: string;
  subjectId: string;
  classId: string;
  role: string;
  allocationPercentage: number;
  startDate: string;
  endDate?: string;
}

export interface AppraisalTemplate {
  id: string;
  name: string;
  description: string | null;
  academicPeriodId: string;
  criteria: Array<{
    name: string;
    description: string | null;
    weight: number;
    maxScore: number;
  }>;
  scoreMin: number;
  scoreMax: number;
  createdAt: string;
  updatedAt: string;
}

export interface Appraisal {
  id: string;
  staffId: string;
  templateId: string;
  appraisalDate: string;
  scores: Array<{
    criterionName: string;
    score: number;
    comment: string | null;
  }>;
  totalScore: number;
  overallComment: string | null;
  status: string;
  workflowInstanceId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateAppraisalInput {
  staffId: string;
  templateId: string;
  appraisalDate: string;
  scores: Array<{
    criterionName: string;
    score: number;
    comment?: string;
  }>;
  overallComment?: string;
}

export interface TrainingCertification {
  id: string;
  staffId: string;
  programId: string;
  certificationName: string;
  issuedDate: string;
  expiryDate: string | null;
  status: string;
  createdAt: string;
  updatedAt: string;
}

/* ------------------------------------------------------------------- API */

function buildQuery(filters: StaffListFilters): string {
  const params = new URLSearchParams();
  if (filters.page) params.set('page', String(filters.page));
  // Clamped: the gateway's pagination preHandler rejects pageSize > 100 and this
  // client turns a non-ok response into an empty list, so an over-sized value
  // would render as 'no results' rather than as an error.
  if (filters.pageSize) params.set('pageSize', String(clampPageSize(filters.pageSize)));
  if (filters.search) params.set('search', filters.search);
  if (filters.position) params.set('position', filters.position);
  if (filters.status && filters.status !== 'ALL') params.set('status', filters.status);
  if (filters.sortBy) params.set('sortBy', filters.sortBy);
  if (filters.sortOrder) params.set('sortOrder', filters.sortOrder);
  if (filters.institutionId) params.set('institutionId', filters.institutionId);
  if (filters.type && filters.type !== 'ALL') params.set('type', filters.type);
  const qs = params.toString();
  return qs ? `?${qs}` : '';
}

export async function listStaff(filters: StaffListFilters = {}): Promise<StaffListResponse> {
  const result = await gatewayFetch<StaffListResponse>(`/staff${buildQuery(filters)}`, {
    method: 'GET',
    throwOnError: false,
    next: { revalidate: 0 },
  });
  if (!result.ok || !result.data) {
    return {
      data: [],
      meta: {
        page: filters.page ?? 1,
        pageSize: filters.pageSize ?? 20,
        totalItems: 0,
        totalPages: 0,
      },
    };
  }
  return result.data;
}

/** PRC-M102: hard cap for staff pickers (pages x 100). */
export const STAFF_PICKER_CAP = 400;

export type StaffLoadResult =
  | { ok: true; items: Staff[]; truncated: boolean; totalItems: number }
  | Extract<ListResult<Staff>, { ok: false }>;

/**
 * PRC-M100: every staff page (up to `maxPages` x 100) as a ListResult, so a
 * failed read is distinguishable from an institution with no staff.
 * PRC-M101: `institutionId` scopes to staff assigned there. PRC-M102: the
 * result says when the cap truncated the list. A bare number is accepted as
 * `maxPages` (the original PRC-M100 signature).
 */
export async function listAllStaffResult(
  opts: { institutionId?: string; maxPages?: number } | number = {},
): Promise<StaffLoadResult> {
  const options = typeof opts === 'number' ? { maxPages: opts } : opts;
  const maxPages = options.maxPages ?? STAFF_PICKER_CAP / 100;
  // PRC-M101: scope to the institution's staff (active assignment there).
  const scope = options.institutionId
    ? `&institutionId=${encodeURIComponent(options.institutionId)}`
    : '';
  const rows: Staff[] = [];
  let totalItems = 0;
  let lastPageFull = false;
  for (let page = 1; page <= maxPages; page += 1) {
    const batch = await fetchList<Staff>(`/staff?page=${page}&pageSize=100${scope}`, {
      next: { revalidate: 0 },
    });
    if (!batch.ok) return batch;
    rows.push(...batch.items);
    totalItems = Math.max(totalItems, batch.meta?.totalItems ?? 0);
    lastPageFull = batch.items.length === 100;
    if (!lastPageFull) break;
  }
  // PRC-M102: say so when the cap cut the list, instead of silently truncating.
  const truncated = totalItems > rows.length || (lastPageFull && rows.length >= maxPages * 100);
  return { ok: true, items: rows, truncated, totalItems: Math.max(totalItems, rows.length) };
}

export async function getStaff(id: string): Promise<Staff | null> {
  const result = await gatewayFetch<Staff>(`/staff/${encodeURIComponent(id)}`, {
    method: 'GET',
    throwOnError: false,
    next: { revalidate: 0 },
  });
  return result.ok ? result.data : null;
}

export async function createStaff(input: CreateStaffInput): Promise<Staff> {
  const result = await gatewayFetch<Staff>('/staff', {
    method: 'POST',
    json: input,
  });
  if (!result.data) throw new Error('Empty response from staff-service');
  return result.data;
}

export async function updateStaff(id: string, input: UpdateStaffInput): Promise<Staff> {
  const result = await gatewayFetch<Staff>(`/staff/${encodeURIComponent(id)}`, {
    method: 'PUT',
    json: input,
  });
  if (!result.data) throw new Error('Empty response from staff-service');
  return result.data;
}

export async function deleteStaff(id: string): Promise<void> {
  await gatewayFetch<void>(`/staff/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

/* ------------------------------------------------------------- Assignments */

export async function listStaffAssignments(staffId: string): Promise<Assignment[]> {
  return gatewayFetchAllPages<Assignment>(
    `/staff/assignments?staffId=${encodeURIComponent(staffId)}`,
    { next: { revalidate: 0 } },
  );
}

/** Like {@link listStaffAssignments} but keeps 401/403/5xx distinct from "none". */
export async function listStaffAssignmentsResult(staffId: string): Promise<ListResult<Assignment>> {
  return fetchList<Assignment>(
    `/staff/assignments?staffId=${encodeURIComponent(staffId)}&pageSize=100`,
    { next: { revalidate: 0 } },
  );
}
/** Every staff assignment for one class + subject (section coverage). */
export async function listSectionAssignments(
  classId: string,
  subjectId: string,
): Promise<ListResult<Assignment>> {
  const qs = new URLSearchParams({ classId, subjectId, pageSize: '100' });
  return fetchList<Assignment>(`/staff/assignments?${qs.toString()}`, {
    next: { revalidate: 0 },
  });
}
export async function createAssignment(input: CreateAssignmentInput): Promise<Assignment> {
  const result = await gatewayFetch<Assignment>('/staff/assignments', {
    method: 'POST',
    json: input,
  });
  if (!result.data) throw new Error('Empty response from staff-service');
  return result.data;
}

/* ------------------------------------------------------------- Appraisals */

export async function listAppraisalTemplates(): Promise<AppraisalTemplate[]> {
  return gatewayFetchAllPages<AppraisalTemplate>('/staff/appraisals/templates', {
    next: { revalidate: 30 },
  });
}

export async function getAppraisalTemplate(templateId: string): Promise<AppraisalTemplate | null> {
  const result = await gatewayFetch<AppraisalTemplate>(
    `/staff/appraisals/templates/${encodeURIComponent(templateId)}`,
    { method: 'GET', throwOnError: false, next: { revalidate: 30 } },
  );
  return result.ok ? result.data : null;
}

export async function listStaffAppraisals(staffId: string): Promise<Appraisal[]> {
  return gatewayFetchAllPages<Appraisal>(
    `/staff/appraisals?staffId=${encodeURIComponent(staffId)}`,
    { next: { revalidate: 0 } },
  );
}

export async function createAppraisal(input: CreateAppraisalInput): Promise<Appraisal> {
  const result = await gatewayFetch<Appraisal>('/staff/appraisals', {
    method: 'POST',
    json: input,
  });
  if (!result.data) throw new Error('Empty response from staff-service');
  return result.data;
}

/* ------------------------------------------------------------- Training */

export async function listStaffCertifications(staffId: string): Promise<TrainingCertification[]> {
  return gatewayFetchAllPages<TrainingCertification>(
    `/staff/training/certifications?staffId=${encodeURIComponent(staffId)}`,
    { next: { revalidate: 0 } },
  );
}

export interface TrainingProgramSummary {
  id: string;
  name: string;
}
export async function listTrainingPrograms(): Promise<ListResult<TrainingProgramSummary>> {
  return fetchList<TrainingProgramSummary>('/staff/training/programs?pageSize=100', {
    next: { revalidate: 30 },
  });
}
/* ------------------------------------------------------------- HR Leave */

export interface StaffLeave {
  id: string;
  tenantId: string;
  staffId: string;
  leaveType: string;
  startDate: string;
  endDate: string;
  reason: string | null;
  status: string;
  decidedBy: string | null;
  decidedAt: string | null;
  /** PRC-L056: the decider's reason (HR deciders only; null otherwise). */
  decisionReason?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateStaffLeaveInput {
  staffId: string;
  leaveType?: 'annual' | 'sick' | 'casual' | 'unpaid' | 'other';
  startDate: string;
  endDate: string;
  reason?: string;
}

export async function listStaffLeaves(): Promise<StaffLeave[]> {
  const result = await gatewayFetch<{ data: StaffLeave[] }>('/staff/leaves', {
    method: 'GET',
    throwOnError: false,
    next: { revalidate: 0 },
  });
  return result.ok && result.data ? (result.data.data ?? []) : [];
}

/** Like {@link listStaffLeaves} but keeps 401/403/5xx distinct from "no leave". */
export async function listStaffLeavesResult(): Promise<ListResult<StaffLeave>> {
  return fetchList<StaffLeave>('/staff/leaves', { next: { revalidate: 0 } });
}
export async function createStaffLeave(input: CreateStaffLeaveInput): Promise<StaffLeave> {
  const result = await gatewayFetch<StaffLeave>('/staff/leaves', {
    method: 'POST',
    json: input,
  });
  if (!result.data) throw new Error('Empty response from staff-service');
  return result.data;
}

export async function decideStaffLeave(
  id: string,
  status: 'approved' | 'rejected',
  decisionReason?: string,
): Promise<StaffLeave> {
  const reason = decisionReason?.trim();
  const result = await gatewayFetch<StaffLeave>(`/staff/leaves/${encodeURIComponent(id)}/decide`, {
    method: 'POST',
    json: reason ? { status, decisionReason: reason } : { status },
  });
  if (!result.data) throw new Error('Empty response from staff-service');
  return result.data;
}

/** PRC-L056: a staff member's tracked leave balance per type (`GET /staff/:id/leave-balances`). */
export interface StaffLeaveBalance {
  staffId: string;
  leaveType: string;
  balanceDays: number;
}

/** Keeps 401/403/5xx distinct from "no balance configured". */
export async function listStaffLeaveBalancesResult(
  staffId: string,
): Promise<ListResult<StaffLeaveBalance>> {
  return fetchList<StaffLeaveBalance>(`/staff/${encodeURIComponent(staffId)}/leave-balances`, {
    next: { revalidate: 0 },
  });
}

/* ------------------------------------------------------------- G-918 HR */

export type StaffContractType = 'permanent' | 'probation' | 'fixed_term' | 'visiting' | 'intern';
export type StaffContractStatus = 'draft' | 'active' | 'expired' | 'terminated';
export type StaffAttendanceStatus = 'present' | 'absent' | 'leave' | 'half_day';

export interface StaffContract {
  id: string;
  tenantId: string;
  staffId: string;
  contractType: string;
  startDate: string;
  endDate: string | null;
  salaryBand: string;
  /** PR-B6: monthly Basic + DA in paise (null when not entered or not visible to the role). */
  basicDaCents?: number | null;
  status: string;
  notes: string | null;
  renewalAlert: boolean;
  daysUntilEnd: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface StaffQualification {
  id: string;
  tenantId: string;
  staffId: string;
  degree: string;
  institution: string;
  year: number;
  verified: boolean;
  documentRef: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface StaffAttendanceMark {
  id: string;
  tenantId: string;
  staffId: string;
  date: string;
  status: string;
  notes: string | null;
  markedBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface StaffAttendanceSummary {
  staffId: string;
  present: number;
  absent: number;
  leave: number;
  halfDay: number;
  payableDays: number;
}

export interface StaffImportReport {
  rows: number;
  valid: number;
  created?: number;
  staffIds?: string[];
  errors: Array<{ row: number; field?: string; message: string }>;
}

/** PR-B6: statutory deductions on a payroll row (staff with a statutory profile only). */
export interface PayrollStatutoryBlock {
  epfWagesCents: number;
  epsWagesCents: number;
  edliWagesCents: number;
  epfEmployeeCents: number;
  epsCents: number;
  epfEmployerCents: number;
  ncpDays: number;
  esiWagesCents: number;
  esiEmployeeCents: number;
  esiEmployerCents: number;
  ptCents: number;
  tdsCents: number;
  taxableGrossCents: number;
  notes: string[];
  ruleVersions: {
    epf: string[] | null;
    esi: string | null;
    tds: string | null;
    settings: number | null;
  };
}

export interface PayrollExport {
  month: string;
  filename: string;
  csv: string;
  rows: Array<{
    staffId: string;
    name: string;
    salaryBand: string;
    daysPresent: number;
    leaveDays: number;
    absentDays: number;
    deductionsPlaceholder: number;
    deductionsCents: number;
    grossCents: number;
    netCents: number;
    payableDays: number;
    statutory?: PayrollStatutoryBlock;
  }>;
  /** PR-B6: 'needs CA verification' when any row carries statutory deductions. */
  statutoryNotice?: string;
}

/** PR-B6 payroll statutory settings (per tenant, versioned, effective from a month start). */
export interface PtSlab {
  fromCents: number;
  toCents: number | null;
  amountCents: number;
  gender?: 'female' | 'male' | 'other';
  monthOverrides?: Record<string, number>;
}

export interface PayrollStatutorySettings {
  pt?: { byState: Record<string, { slabs: PtSlab[] }> };
  epf?: { establishmentCode?: string; restrictToCeiling?: boolean };
  esi?: { applicable?: boolean; employerCode?: string };
  tds?: { tan?: string; deductorName?: string };
  bonus?: { applicable?: boolean; ratePercent?: number; calculationCeilingCents?: number };
}

export interface StatutorySettingsVersion {
  id: string;
  version: number;
  effectiveFrom: string;
  settings: PayrollStatutorySettings;
  note: string | null;
  createdBy: string | null;
  createdAt: string;
}

export interface StaffStatutoryProfile {
  staffId: string;
  uan: string | null;
  esiIpNumber: string | null;
  pan: string | null;
  identifiersMasked: boolean;
  pfEnrolled: boolean;
  epsEligible: boolean;
  isPwd: boolean;
  gender: 'female' | 'male' | 'other' | null;
  ptStateCode: string | null;
  taxRegime: 'new' | 'old';
  updatedAt: string;
}

export type StaffStatutoryProfileInput = Partial<
  Omit<StaffStatutoryProfile, 'staffId' | 'identifiersMasked' | 'updatedAt'>
>;

export interface StaffTaxDeclaration {
  staffId: string;
  taxYear: string;
  sec80cCents: number;
  sec80dCents: number;
  hraExemptCents: number;
  otherCents: number;
  previousEmployerIncomeCents: number;
  previousEmployerTdsCents: number;
  updatedAt: string;
}

export type StaffTaxDeclarationInput = Partial<
  Omit<StaffTaxDeclaration, 'staffId' | 'taxYear' | 'updatedAt'>
>;

/** Result of a read that may be denied (403) or absent (404). */
export type StatutoryRead<T> = { ok: true; data: T | null } | { ok: false; status: number };

export interface CreateContractInput {
  staffId: string;
  contractType: StaffContractType;
  startDate: string;
  endDate?: string;
  salaryBand?: string;
  /** PR-B6: monthly Basic + DA in paise (EPF wage base). */
  basicDaCents?: number;
  status?: StaffContractStatus;
  notes?: string;
}

export interface CreateQualificationInput {
  staffId: string;
  degree: string;
  institution: string;
  year: number;
  verified?: boolean;
  documentRef?: string;
}

export async function listStaffContracts(staffId?: string): Promise<StaffContract[]> {
  const qs = staffId ? `?staffId=${encodeURIComponent(staffId)}` : '';
  const result = await gatewayFetch<{ data: StaffContract[] }>(`/staff/contracts${qs}`, {
    method: 'GET',
    throwOnError: false,
    next: { revalidate: 0 },
  });
  return result.ok && result.data ? (result.data.data ?? []) : [];
}

export async function createStaffContract(input: CreateContractInput): Promise<StaffContract> {
  const result = await gatewayFetch<StaffContract>('/staff/contracts', {
    method: 'POST',
    json: input,
  });
  if (!result.data) throw new Error('Empty response from staff-service');
  return result.data;
}

export async function listStaffQualifications(staffId?: string): Promise<StaffQualification[]> {
  const qs = staffId ? `?staffId=${encodeURIComponent(staffId)}` : '';
  const result = await gatewayFetch<{ data: StaffQualification[] }>(`/staff/qualifications${qs}`, {
    method: 'GET',
    throwOnError: false,
    next: { revalidate: 0 },
  });
  return result.ok && result.data ? (result.data.data ?? []) : [];
}

export async function createStaffQualification(
  input: CreateQualificationInput,
): Promise<StaffQualification> {
  const result = await gatewayFetch<StaffQualification>('/staff/qualifications', {
    method: 'POST',
    json: input,
  });
  if (!result.data) throw new Error('Empty response from staff-service');
  return result.data;
}

export async function verifyStaffQualification(
  id: string,
  verified: boolean,
  documentRef?: string,
): Promise<StaffQualification> {
  const result = await gatewayFetch<StaffQualification>(
    `/staff/qualifications/${encodeURIComponent(id)}/verify`,
    {
      method: 'POST',
      json: { verified, documentRef },
    },
  );
  if (!result.data) throw new Error('Empty response from staff-service');
  return result.data;
}

export async function listStaffAttendance(
  filters: {
    date?: string;
    staffId?: string;
    from?: string;
    to?: string;
  } = {},
): Promise<StaffAttendanceMark[]> {
  const params = new URLSearchParams();
  if (filters.date) params.set('date', filters.date);
  if (filters.staffId) params.set('staffId', filters.staffId);
  if (filters.from) params.set('from', filters.from);
  if (filters.to) params.set('to', filters.to);
  const qs = params.toString();
  const result = await gatewayFetch<{ data: StaffAttendanceMark[] }>(
    `/staff/attendance${qs ? `?${qs}` : ''}`,
    { method: 'GET', throwOnError: false, next: { revalidate: 0 } },
  );
  return result.ok && result.data ? (result.data.data ?? []) : [];
}

export async function listStaffAttendanceSummary(
  month: string,
  staffId?: string,
): Promise<StaffAttendanceSummary[]> {
  const params = new URLSearchParams({ month });
  if (staffId) params.set('staffId', staffId);
  const result = await gatewayFetch<{ data: StaffAttendanceSummary[] }>(
    `/staff/attendance/summary?${params.toString()}`,
    { method: 'GET', throwOnError: false, next: { revalidate: 0 } },
  );
  return result.ok && result.data ? (result.data.data ?? []) : [];
}

export async function markStaffAttendance(input: {
  staffId: string;
  date: string;
  status: StaffAttendanceStatus;
  notes?: string;
}): Promise<StaffAttendanceMark> {
  const result = await gatewayFetch<StaffAttendanceMark>('/staff/attendance', {
    method: 'POST',
    json: input,
  });
  if (!result.data) throw new Error('Empty response from staff-service');
  return result.data;
}

export async function markStaffAttendanceBulk(input: {
  date: string;
  marks: Array<{ staffId: string; status: StaffAttendanceStatus; notes?: string }>;
}): Promise<StaffAttendanceMark[]> {
  const result = await gatewayFetch<{ data: StaffAttendanceMark[] }>('/staff/attendance/bulk', {
    method: 'POST',
    json: input,
  });
  if (!result.data) throw new Error('Empty response from staff-service');
  return result.data.data ?? [];
}

export async function dryRunStaffImport(
  csv: string,
  filename?: string,
): Promise<StaffImportReport> {
  const result = await gatewayFetch<StaffImportReport>('/staff/import/dry-run', {
    method: 'POST',
    json: { csv, filename },
  });
  if (!result.data) throw new Error('Empty response from staff-service');
  return result.data;
}

export async function commitStaffImport(
  csv: string,
  filename?: string,
): Promise<StaffImportReport> {
  const result = await gatewayFetch<StaffImportReport>('/staff/import/commit', {
    method: 'POST',
    json: { csv, filename },
  });
  if (!result.data) throw new Error('Empty response from staff-service');
  return result.data;
}

export async function exportStaffPayroll(month: string): Promise<PayrollExport> {
  const result = await gatewayFetch<PayrollExport>(
    `/staff/payroll/export?month=${encodeURIComponent(month)}`,
    { method: 'GET' },
  );
  if (!result.data) throw new Error('Empty response from staff-service');
  return result.data;
}

/* ── PR-B6 payroll statutory engine (needs CA verification) ── */

async function statutoryRead<T>(path: string): Promise<StatutoryRead<T>> {
  const result = await gatewayFetch<T>(path, {
    method: 'GET',
    throwOnError: false,
    next: { revalidate: 0 },
  });
  if (result.ok) return { ok: true, data: result.data ?? null };
  if (result.status === 404) return { ok: true, data: null };
  return { ok: false, status: result.status };
}

export async function listPayrollStatutorySettings(): Promise<
  StatutoryRead<{ data: StatutorySettingsVersion[]; statutoryNotice?: string }>
> {
  return statutoryRead('/staff/payroll/statutory-settings');
}

export async function appendPayrollStatutorySettings(input: {
  effectiveFrom: string;
  settings: PayrollStatutorySettings;
  note?: string;
}): Promise<StatutorySettingsVersion> {
  const result = await gatewayFetch<StatutorySettingsVersion>('/staff/payroll/statutory-settings', {
    method: 'POST',
    json: input,
  });
  if (!result.data) throw new Error('Empty response from staff-service');
  return result.data;
}

export async function getStaffStatutoryProfile(
  staffId: string,
): Promise<StatutoryRead<StaffStatutoryProfile>> {
  return statutoryRead(`/staff/${encodeURIComponent(staffId)}/statutory-profile`);
}

export async function putStaffStatutoryProfile(
  staffId: string,
  input: StaffStatutoryProfileInput,
): Promise<StaffStatutoryProfile> {
  const result = await gatewayFetch<StaffStatutoryProfile>(
    `/staff/${encodeURIComponent(staffId)}/statutory-profile`,
    { method: 'PUT', json: input },
  );
  if (!result.data) throw new Error('Empty response from staff-service');
  return result.data;
}

export async function getStaffTaxDeclaration(
  staffId: string,
  taxYear: string,
): Promise<StatutoryRead<StaffTaxDeclaration>> {
  return statutoryRead(
    `/staff/${encodeURIComponent(staffId)}/tax-declarations/${encodeURIComponent(taxYear)}`,
  );
}

export async function putStaffTaxDeclaration(
  staffId: string,
  taxYear: string,
  input: StaffTaxDeclarationInput,
): Promise<StaffTaxDeclaration> {
  const result = await gatewayFetch<StaffTaxDeclaration>(
    `/staff/${encodeURIComponent(staffId)}/tax-declarations/${encodeURIComponent(taxYear)}`,
    { method: 'PUT', json: input },
  );
  if (!result.data) throw new Error('Empty response from staff-service');
  return result.data;
}

/* ── PR-B7 payroll returns (needs CA verification; format unverified) ── */

export interface PayrollReturnSummary {
  kind: string;
  formName: string;
  period: string;
  formatStatus: string;
  label: string;
  source: {
    title: string;
    url: string;
    version: string;
    retrievedOn: string;
    status: string;
    note: string;
  };
  caNotice: string;
  runIds: string[];
  totals: Record<string, number>;
  gaps: Array<{ staffId: string; field: string; reason: string }>;
  notes: string[];
  fileBlocked?: string;
  employer?: Record<string, string | null>;
}

export type PayrollReturnSummaryResult =
  { ok: true; summary: PayrollReturnSummary } | { ok: false; status: number; message: string };

/** GET /staff/payroll-returns/<kind>/summary?<query> (JSON only, no file, not audited). */
export async function getPayrollReturnSummary(
  kind: string,
  query: string,
): Promise<PayrollReturnSummaryResult> {
  const result = await gatewayFetch<PayrollReturnSummary>(
    `/staff/payroll-returns/${encodeURIComponent(kind)}/summary?${query}`,
    { method: 'GET', throwOnError: false, next: { revalidate: 0 } },
  );
  if (result.ok && result.data) return { ok: true, summary: result.data };
  return {
    ok: false,
    status: result.status,
    message: result.error?.message ?? 'The return could not be checked. Try again later.',
  };
}
