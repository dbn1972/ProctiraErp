/**
 * Statutory and government-format claims on the public website (AIT-T13-012,
 * statutory program PR-C8). This list is the only place the website names a
 * statutory report. Each claim names the t13 statutory inventory ids it rests
 * on, and every id carries the source file that builds it on main, so
 * statutory-claims.test.tsx can check that the file exists and still holds its
 * builder.
 *
 * Wording rules (program decision s): files are generated for the school to
 * check and upload with its own portal login; nothing is filed for it; no
 * layout is claimed to match an official specification; money figures need the
 * school's CA. Never use "compliant", "certified", "official" or "ready to
 * file".
 */

/**
 * t13 statutory inventory ids (tools/aitest/.../t13-statutory-reports/discover.ts)
 * that have a report on main. The ids without one are deliberately not written
 * in this source tree: the t13 claims check reads every non-test file here, so
 * naming them would itself be a claim. statutory-claims.test.tsx lists them.
 */
export type StatutoryInventoryId =
  | 'udise-plus-dcf'
  | 'apaar-id'
  | 'cbse-loc-registration'
  | 'attendance-register-daywise'
  | 'pf-ecr'
  | 'esi-contribution'
  | 'professional-tax'
  | 'tds-24q-form16'
  | 'gratuity-bonus'
  | 'tuition-fee-certificate'
  | 'rte-reimbursement'
  | 'pm-poshan'
  | 'nsp-scholarship';

/** Repository file (from the repo root) and an identifier it must define. */
export interface CodePath {
  file: string;
  marker: string;
}

const REPORT = 'packages/backend/report/src/statutory/providers';
const STAFF = 'packages/backend/staff/src/statutory';

/**
 * Inventory ids with a report on main, and the code that builds each. The
 * Professional Tax entry is the payroll deduction only; the state PT return is
 * not built (no state was named).
 */
export const BUILT_STATUTORY_CODE: Readonly<Record<StatutoryInventoryId, readonly CodePath[]>> = {
  'udise-plus-dcf': [{ file: `${REPORT}/udise-plus-dcf.ts`, marker: 'loadUdiseDcf' }],
  'attendance-register-daywise': [
    { file: `${REPORT}/attendance-register.ts`, marker: 'loadAttendanceRegister' },
  ],
  'tuition-fee-certificate': [
    { file: `${REPORT}/tuition-fee-certificate.ts`, marker: 'loadTuitionCertificate' },
  ],
  'pm-poshan': [{ file: `${REPORT}/pm-poshan.ts`, marker: 'loadPoshanCounts' }],
  'cbse-loc-registration': [{ file: `${REPORT}/cbse-candidates.ts`, marker: 'loadCbseCandidates' }],
  'apaar-id': [{ file: `${REPORT}/apaar-template.ts`, marker: 'loadApaarTemplate' }],
  'rte-reimbursement': [{ file: `${REPORT}/rte-claim.ts`, marker: 'loadRteClaim' }],
  'nsp-scholarship': [{ file: `${REPORT}/nsp-verification.ts`, marker: 'loadNspVerification' }],
  'professional-tax': [{ file: `${STAFF}/pt.ts`, marker: 'computePt' }],
  'pf-ecr': [
    { file: `${STAFF}/epf.ts`, marker: 'computeEpf' },
    { file: `${STAFF}/returns/epf-ecr.ts`, marker: 'buildEpfEcr' },
  ],
  'esi-contribution': [
    { file: `${STAFF}/esi.ts`, marker: 'computeEsi' },
    { file: `${STAFF}/returns/esi-contribution.ts`, marker: 'buildEsiContribution' },
  ],
  'tds-24q-form16': [
    { file: `${STAFF}/tds.ts`, marker: 'salaryDeductions' },
    { file: `${STAFF}/returns/tds-quarterly.ts`, marker: 'buildTdsDeductees' },
    { file: `${STAFF}/returns/form130-part-b.ts`, marker: 'buildForm130PartB' },
  ],
  'gratuity-bonus': [
    { file: `${STAFF}/returns/gratuity.ts`, marker: 'computeGratuity' },
    { file: `${STAFF}/returns/bonus.ts`, marker: 'computeBonus' },
  ],
};

export const BUILT_STATUTORY_IDS = Object.keys(BUILT_STATUTORY_CODE) as StatutoryInventoryId[];

export interface StatutoryClaim {
  id: string;
  text: string;
  backedBy: readonly StatutoryInventoryId[];
}

export const STATUTORY_CLAIMS: readonly StatutoryClaim[] = [
  {
    id: 'udise',
    text: 'UDISE+ data capture workbook filled from your records, with a list of the fields still to fill',
    backedBy: ['udise-plus-dcf'],
  },
  {
    id: 'attendance-register',
    text: 'Monthly day-wise attendance register by class',
    backedBy: ['attendance-register-daywise'],
  },
  {
    id: 'pm-poshan',
    text: 'PM POSHAN daily and monthly counts of students present, from attendance (not meals served)',
    backedBy: ['pm-poshan'],
  },
  {
    id: 'cbse',
    text: 'CBSE Class IX/XI registration and Class X/XII List of Candidates data',
    backedBy: ['cbse-loc-registration'],
  },
  {
    id: 'tuition',
    text: 'Tuition fee certificates for the income-tax deduction (tuition component only)',
    backedBy: ['tuition-fee-certificate'],
  },
  {
    id: 'payroll',
    text: 'Payroll deductions for EPF, ESI and TDS, and Professional Tax from the slab table you set for your state',
    backedBy: ['pf-ecr', 'esi-contribution', 'tds-24q-form16', 'professional-tax'],
  },
  {
    id: 'payroll-returns',
    text: 'EPF ECR, ESI contribution, TDS quarterly (Form 138 / 24Q) and Form 130 / Form 16 Part B data, gratuity provision and bonus register',
    backedBy: ['pf-ecr', 'esi-contribution', 'tds-24q-form16', 'gratuity-bonus'],
  },
  {
    id: 'group-c',
    text: 'APAAR ID data template, RTE reimbursement claim sheet and NSP scholarship verification list',
    backedBy: ['apaar-id', 'rte-reimbursement', 'nsp-scholarship'],
  },
];

/** Printed with every rendering of the list. */
export const STATUTORY_CLAIMS_NOTE =
  "Files are generated from your records for you to check and upload with your own portal login; ProctiraERP does not file them or connect to the portals. Layouts are still to be checked against each portal's current format, and payroll and fee figures need your CA's verification.";

/** Product page module points (attendance, assessments, scholarships). */
export const STATUTORY_ATTENDANCE_POINT =
  'Monthly day-wise register and PM POSHAN counts of students present from the same marks';
export const STATUTORY_CBSE_POINT =
  'CBSE Class IX/XI registration and Class X/XII List of Candidates data';
export const STATUTORY_NSP_POINT = 'NSP verification list for your Institute Nodal Officer';

/** Schools solution point on the home page. */
export const STATUTORY_FILES_POINT =
  'Statutory files (UDISE+, CBSE LOC, PM POSHAN, APAAR, RTE, NSP) to check and upload';

/** Ministries solution line on the home page (UDISE+ is per school, not a national roll-up). */
export const STATUTORY_MINISTRY_LINE =
  'UDISE+ data capture workbooks per school, policy rollouts, and sovereign data control at scale.';

/** Short form for cards that cannot hold the whole list. */
export const STATUTORY_FILES_SUMMARY =
  'Statutory files for UDISE+, CBSE registration and LOC, PM POSHAN, APAAR, RTE, NSP and payroll returns, generated from your records for you to check and upload.';

/** Every other statutory sentence the pages print, with the inventory ids it rests on. */
export const STATUTORY_MENTIONS: readonly StatutoryClaim[] = [
  {
    id: 'attendance-point',
    text: STATUTORY_ATTENDANCE_POINT,
    backedBy: ['attendance-register-daywise', 'pm-poshan'],
  },
  { id: 'cbse-point', text: STATUTORY_CBSE_POINT, backedBy: ['cbse-loc-registration'] },
  { id: 'nsp-point', text: STATUTORY_NSP_POINT, backedBy: ['nsp-scholarship'] },
  {
    id: 'schools-point',
    text: STATUTORY_FILES_POINT,
    backedBy: [
      'udise-plus-dcf',
      'cbse-loc-registration',
      'pm-poshan',
      'apaar-id',
      'rte-reimbursement',
      'nsp-scholarship',
    ],
  },
  { id: 'ministry-line', text: STATUTORY_MINISTRY_LINE, backedBy: ['udise-plus-dcf'] },
  {
    id: 'summary',
    text: STATUTORY_FILES_SUMMARY,
    backedBy: [
      'udise-plus-dcf',
      'cbse-loc-registration',
      'pm-poshan',
      'apaar-id',
      'rte-reimbursement',
      'nsp-scholarship',
      'pf-ecr',
      'esi-contribution',
      'tds-24q-form16',
      'gratuity-bonus',
    ],
  },
];
