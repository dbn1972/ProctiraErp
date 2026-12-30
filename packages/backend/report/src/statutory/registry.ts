/**
 * Statutory report registry (statutory program PR-A). Kept apart from the
 * catalogue's REPORT_KEYS: statutory reports have their own routes, roles and
 * format labels, and cannot be scheduled.
 */
import { INSTITUTION_FIELD_KEYS, STUDENT_FIELD_KEYS } from './field-keys.js';
import { APAAR_TEMPLATE_FORMAT } from './formats/apaar-template.js';
import { ATTENDANCE_REGISTER_FORMAT } from './formats/attendance-register.js';
import { CBSE_LOC_FORMAT, CBSE_REGISTRATION_FORMAT } from './formats/cbse-candidates.js';
import { NSP_VERIFICATION_FORMAT } from './formats/nsp-verification.js';
import { PM_POSHAN_FORMAT } from './formats/pm-poshan.js';
import { RTE_CLAIM_FORMAT } from './formats/rte-claim.js';
import { TUITION_FEE_CERTIFICATE_FORMAT } from './formats/tuition-fee-certificate.js';
import { UDISE_PLUS_DCF_FORMAT } from './formats/udise-plus-dcf.js';
import {
  loadApaarTemplate,
  precheckApaar,
  validateApaarFilters,
} from './providers/apaar-template.js';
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
import {
  loadNspVerification,
  precheckNsp,
  validateNspFilters,
} from './providers/nsp-verification.js';
import { loadPoshanCounts, precheckPoshan, validatePoshanFilters } from './providers/pm-poshan.js';
import { loadRteClaim, precheckRte, validateRteFilters } from './providers/rte-claim.js';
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

/** Plan 0.6: the tuition certificate and the RTE claim are also for the accounts office. */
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
  apaar_id_template: {
    key: 'apaar_id_template',
    name: 'APAAR ID data template',
    authority: 'Ministry of Education, APAAR (One Nation One Student ID), via UDISE+',
    description:
      'Enrolled students with PEN, name, date of birth, gender, parents names, any APAAR ID held and parent consent, with a gaps sheet. Aadhaar is left for the school to enter on the portal.',
    formats: ['xlsx', 'csv'],
    filters: [
      { key: 'institutionId', label: 'School', type: 'select', required: true },
      { key: 'academicPeriodId', label: 'Academic period', type: 'select', required: true },
    ],
    roles: ADMIN_ONLY,
    money: false,
    formatSource: APAAR_TEMPLATE_FORMAT,
    customFields: {
      student: [
        STUDENT_FIELD_KEYS.pen[0],
        STUDENT_FIELD_KEYS.apaarId[0],
        STUDENT_FIELD_KEYS.motherName[0],
        STUDENT_FIELD_KEYS.fatherName[0],
      ],
      institution: [],
    },
    validate: validateApaarFilters,
    precheck: precheckApaar,
    load: (client, tenantId, filters, ctx) =>
      loadApaarTemplate(client, tenantId, filters, ctx.schools),
  },
  rte_reimbursement_claim: {
    key: 'rte_reimbursement_claim',
    name: 'RTE 12(1)(c) reimbursement claim sheet',
    authority: 'State RTE authority (RTE Act, 2009 s.12(1)(c) and s.12(2))',
    description:
      'Children admitted under the RTE quota with admission date, attendance in the year and the configured per-child claim amount.',
    formats: ['xlsx', 'csv', 'pdf'],
    filters: [
      { key: 'institutionId', label: 'School', type: 'select', required: true },
      { key: 'academicPeriodId', label: 'Academic year', type: 'select', required: true },
    ],
    roles: ACCOUNTS_ROLES,
    money: true,
    formatSource: RTE_CLAIM_FORMAT,
    customFields: {
      student: [STUDENT_FIELD_KEYS.rteQuota[0]],
      institution: [INSTITUTION_FIELD_KEYS.rteReimbursementPerChildCents[0]],
    },
    validate: validateRteFilters,
    precheck: precheckRte,
    load: (client, tenantId, filters, ctx) => loadRteClaim(client, tenantId, filters, ctx.schools),
  },
  nsp_verification_list: {
    key: 'nsp_verification_list',
    name: 'NSP scholarship verification list',
    authority: 'National Scholarship Portal (institute verification)',
    description:
      'Applications of one scholarship program awaiting or past institute verification, with NSP application IDs and a blank verified column for the Institute Nodal Officer.',
    formats: ['xlsx', 'csv', 'pdf'],
    filters: [{ key: 'programId', label: 'Scholarship program', type: 'select', required: true }],
    roles: ADMIN_ONLY,
    money: false,
    formatSource: NSP_VERIFICATION_FORMAT,
    customFields: { student: [STUDENT_FIELD_KEYS.nspApplicationId[0]], institution: [] },
    validate: validateNspFilters,
    precheck: precheckNsp,
    load: (client, tenantId, filters, ctx) =>
      loadNspVerification(client, tenantId, filters, ctx.schools),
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
