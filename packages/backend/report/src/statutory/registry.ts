/**
 * Statutory report registry (statutory program PR-A). Kept apart from the
 * catalogue's REPORT_KEYS: statutory reports have their own routes, roles and
 * format labels, and cannot be scheduled.
 */
import { ATTENDANCE_REGISTER_FORMAT } from './formats/attendance-register.js';
import { CBSE_LOC_FORMAT, CBSE_REGISTRATION_FORMAT } from './formats/cbse-candidates.js';
import { PM_POSHAN_FORMAT } from './formats/pm-poshan.js';
import { TUITION_FEE_CERTIFICATE_FORMAT } from './formats/tuition-fee-certificate.js';
import { UDISE_PLUS_DCF_FORMAT } from './formats/udise-plus-dcf.js';
import {
  loadAttendanceRegister,
  precheckAttendanceRegister,
  validateAttendanceRegisterFilters,
} from './providers/attendance-register.js';
import {
  cbseCustomFields,
  loadCbseCandidates,
  precheckCbse,
  validateCbseFilters,
} from './providers/cbse-candidates.js';
import { loadPoshanCounts, precheckPoshan, validatePoshanFilters } from './providers/pm-poshan.js';
import {
  loadTuitionCertificate,
  precheckTuition,
  validateTuitionFilters,
} from './providers/tuition-fee-certificate.js';
import { loadUdiseDcf, precheckUdise, validateUdiseFilters } from './providers/udise-plus-dcf.js';
import {
  STATUTORY_REPORT_KEYS,
  type StatutoryDefinition,
  type StatutoryReportKey,
} from './types.js';

/** Plan 0.6: admin set only (report managers are always entitled). */
const ADMIN_ONLY: ReadonlySet<string> = new Set();

/** Plan 0.6: the tuition certificate is also for the accounts office. */
const ACCOUNTS_ROLES: ReadonlySet<string> = new Set(['accountant', 'bursar', 'finance_officer']);
/** PR-CBSE: school, period and the class levels the export covers (a fixed list). */
const CBSE_FILTERS = (levels: Array<{ value: string; label: string }>) => [
  { key: 'institutionId', label: 'School', type: 'select' as const, required: true },
  { key: 'academicPeriodId', label: 'Academic period', type: 'select' as const, required: true },
  {
    key: 'classLevel',
    label: 'Class level',
    type: 'select' as const,
    required: true,
    options: levels,
  },
];

export const STATUTORY_REPORTS: Readonly<Record<StatutoryReportKey, StatutoryDefinition>> = {
  attendance_register_monthly: {
    key: 'attendance_register_monthly',
    name: 'Monthly attendance register',
    authority: 'School record for inspection (state rules, CBSE affiliation bye-laws)',
    description:
      'Student × day register for one class and month: P/A/L/E/ED marks, holidays, totals and attendance %.',
    formats: ['pdf', 'xlsx', 'csv'],
    filters: [
      { key: 'classId', label: 'Class', type: 'select', required: true },
      { key: 'month', label: 'Month (YYYY-MM)', type: 'text', required: true },
    ],
    roles: ADMIN_ONLY,
    money: false,
    formatSource: ATTENDANCE_REGISTER_FORMAT,
    validate: validateAttendanceRegisterFilters,
    precheck: precheckAttendanceRegister,
    load: (client, tenantId, filters, ctx) =>
      loadAttendanceRegister(client, tenantId, filters, ctx.schools),
  },
  tuition_fee_certificate: {
    key: 'tuition_fee_certificate',
    name: 'Tuition fee certificate (income-tax deduction)',
    authority: 'Income Tax Department (Income-tax Act, 1961 s.80C; Income-tax Act, 2025 s.123)',
    description:
      'Tuition fees paid per student in a financial year (tuition component only): PDF certificates and a register.',
    formats: ['pdf', 'csv', 'xlsx'],
    filters: [
      { key: 'financialYear', label: 'Financial year (YYYY-YY)', type: 'text', required: true },
      { key: 'institutionId', label: 'School', type: 'select' },
      { key: 'classId', label: 'Class', type: 'select' },
      { key: 'studentId', label: 'Student ID', type: 'text' },
    ],
    roles: ACCOUNTS_ROLES,
    money: true,
    formatSource: TUITION_FEE_CERTIFICATE_FORMAT,
    validate: validateTuitionFilters,
    precheck: precheckTuition,
    load: loadTuitionCertificate,
  },
  udise_plus_dcf: {
    key: 'udise_plus_dcf',
    name: 'UDISE+ DCF workbook',
    authority: 'Ministry of Education, UDISE+',
    description:
      'School profile, facilities, staff and enrolment by class, gender and social category, with an export-gaps sheet.',
    formats: ['xlsx'],
    filters: [
      { key: 'institutionId', label: 'School', type: 'select', required: true },
      { key: 'academicPeriodId', label: 'Academic period', type: 'select', required: true },
    ],
    roles: ADMIN_ONLY,
    money: false,
    formatSource: UDISE_PLUS_DCF_FORMAT,
    validate: validateUdiseFilters,
    precheck: precheckUdise,
    load: (client, tenantId, filters, ctx) => loadUdiseDcf(client, tenantId, filters, ctx.schools),
  },
  pm_poshan_meal_counts: {
    key: 'pm_poshan_meal_counts',
    name: 'PM POSHAN daily and monthly counts',
    authority: 'Ministry of Education, PM POSHAN',
    description:
      'Students present per school day and month in the classes marked eligible (not meals served).',
    formats: ['xlsx', 'csv', 'pdf'],
    filters: [
      { key: 'institutionId', label: 'School', type: 'select', required: true },
      { key: 'month', label: 'Month (YYYY-MM)', type: 'text', required: true },
    ],
    roles: ADMIN_ONLY,
    money: false,
    formatSource: PM_POSHAN_FORMAT,
    validate: validatePoshanFilters,
    precheck: precheckPoshan,
    load: (client, tenantId, filters, ctx) =>
      loadPoshanCounts(client, tenantId, filters, ctx.schools),
  },
  cbse_registration_ix_xi: {
    key: 'cbse_registration_ix_xi',
    name: 'CBSE Class IX/XI registration data',
    authority: 'Central Board of Secondary Education (CBSE)',
    description:
      'Candidate data for Class IX or XI registration (names, date of birth, gender, category, subject codes), with a gaps sheet.',
    formats: ['xlsx', 'csv'],
    filters: CBSE_FILTERS([
      { value: 'IX', label: 'Class IX' },
      { value: 'XI', label: 'Class XI' },
    ]),
    roles: ADMIN_ONLY,
    money: false,
    formatSource: CBSE_REGISTRATION_FORMAT,
    customFields: cbseCustomFields('registration'),
    validate: validateCbseFilters('registration'),
    precheck: precheckCbse('registration'),
    load: (client, tenantId, filters, ctx) =>
      loadCbseCandidates('registration')(client, tenantId, filters, ctx.schools),
  },
  cbse_loc_x_xii: {
    key: 'cbse_loc_x_xii',
    name: 'CBSE List of Candidates (LOC) for Class X/XII',
    authority: 'Central Board of Secondary Education (CBSE)',
    description:
      'Candidate data for the Class X or XII List of Candidates (registration no, names, date of birth, category, subject codes), with a gaps sheet.',
    formats: ['xlsx', 'csv'],
    filters: CBSE_FILTERS([
      { value: 'X', label: 'Class X' },
      { value: 'XII', label: 'Class XII' },
    ]),
    roles: ADMIN_ONLY,
    money: false,
    formatSource: CBSE_LOC_FORMAT,
    customFields: cbseCustomFields('loc'),
    validate: validateCbseFilters('loc'),
    precheck: precheckCbse('loc'),
    load: (client, tenantId, filters, ctx) =>
      loadCbseCandidates('loc')(client, tenantId, filters, ctx.schools),
  },
};

export function isStatutoryReportKey(value: unknown): value is StatutoryReportKey {
  return typeof value === 'string' && (STATUTORY_REPORT_KEYS as readonly string[]).includes(value);
}

export function getStatutoryDefinition(key: StatutoryReportKey): StatutoryDefinition {
  return STATUTORY_REPORTS[key];
}

export function listStatutoryDefinitions(): StatutoryDefinition[] {
  return STATUTORY_REPORT_KEYS.map((key) => STATUTORY_REPORTS[key]);
}
