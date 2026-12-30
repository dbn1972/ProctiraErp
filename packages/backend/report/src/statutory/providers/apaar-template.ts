/**
 * APAAR ID data template (statutory PR-C8, brief item 8): one row per student
 * ENROLLED in the academic period at the school, with the details the APAAR
 * FAQ lists as mandatory for APAAR ID creation, the APAAR ID already held and
 * the parent-consent status. Generated as a file only; the school generates
 * APAAR IDs on the UDISE+ portal with its own login.
 *
 * - PEN, APAAR ID and parents' names come from the documented custom_data keys
 *   (field-keys.ts, decision g); only those keys are read (customDataSubset).
 * - A held APAAR ID that is not 12 digits is exported as held and listed as
 *   Invalid on the Export gaps sheet.
 * - Consent: the current version (valid_to IS NULL) of the student's
 *   `parent_consents` rows of type data_sharing or other whose title names
 *   APAAR (decision C8-b). None gives "consent not recorded".
 * - Aadhaar number, name as per Aadhaar and mobile number are header-only
 *   columns: Aadhaar is never stored or exported (decision t) and contact
 *   numbers are not exported.
 */
import type { PgQueryable } from '@proctira/database';

import type { ReportColumn, ReportTable } from '../../generators.js';
import { CATALOGUE_FETCH_LIMIT } from '../../providers.js';
import { dcfGender, readCustomText, STUDENT_FIELD_KEYS } from '../field-keys.js';
import { requireUuid } from '../filters.js';
import type { StatutoryOutput, StatutorySchoolScope } from '../types.js';

import {
  admissionNoOf,
  customDataSubset,
  dmy,
  fullName,
  loadInstitutionInScope,
  STUDENT_GAP_COLUMNS,
  udiseCodeOf,
} from './common.js';
import { loadPeriod } from './udise-plus-dcf.js';

export const APAAR_ID_PATTERN = /^\d{12}$/;

export const CONSENT_NOT_RECORDED = 'consent not recorded';

/** Header-only columns and the note printed with them. */
export const AADHAAR_NOTE =
  'Aadhaar is seeded by the school on the UDISE+ portal; Proctira does not store it';

const CONSENT_LABEL: Readonly<Record<string, string>> = {
  approved: 'Given',
  denied: 'Refused',
  revoked: 'Withdrawn',
  pending: 'Pending',
};

const GENDER_LABEL = { Boys: 'Male', Girls: 'Female', Transgender: 'Transgender' } as const;

const READ_KEYS = [
  ...STUDENT_FIELD_KEYS.pen,
  ...STUDENT_FIELD_KEYS.apaarId,
  ...STUDENT_FIELD_KEYS.motherName,
  ...STUDENT_FIELD_KEYS.fatherName,
  ...STUDENT_FIELD_KEYS.admissionNo,
];

export function validateApaarFilters(filters: Record<string, unknown>): void {
  requireUuid(filters, 'institutionId');
  requireUuid(filters, 'academicPeriodId');
}

export async function precheckApaar(
  client: PgQueryable,
  tenantId: string,
  filters: Record<string, unknown>,
  schools: StatutorySchoolScope,
): Promise<void> {
  await loadInstitutionInScope(client, tenantId, requireUuid(filters, 'institutionId'), schools);
  await loadPeriod(client, tenantId, requireUuid(filters, 'academicPeriodId'));
}

interface StudentDbRow {
  student_id: string;
  first_name: string | null;
  last_name: string | null;
  dob: string | null;
  gender: string | null;
  admission_number: string | null;
  custom_data: unknown;
  grade_order: number;
  grade_name: string;
  class_name: string | null;
}

/** Current consent statuses per student → one label (several differing statuses are a conflict). */
export function consentLabel(statuses: readonly string[]): string {
  const labels = [...new Set(statuses.map((s) => CONSENT_LABEL[s] ?? s))].sort();
  if (labels.length === 0) return CONSENT_NOT_RECORDED;
  if (labels.length === 1) return labels[0]!;
  return `Conflicting: ${labels.join(' / ')}`;
}

const COLUMNS: ReportColumn[] = [
  { name: 'sNo', label: 'S.No', numeric: true },
  { name: 'admissionNo', label: 'Admission no' },
  { name: 'classSection', label: 'Class / section' },
  { name: 'pen', label: 'PEN (UDISE+ student id)' },
  { name: 'studentName', label: 'Student name (as per school records)' },
  { name: 'dateOfBirth', label: 'Date of birth (DD/MM/YYYY)' },
  { name: 'gender', label: 'Gender' },
  { name: 'motherName', label: "Mother's name" },
  { name: 'fatherName', label: "Father's name" },
  { name: 'apaarId', label: 'APAAR ID (if already generated)' },
  { name: 'consent', label: 'Parent consent for APAAR' },
  { name: 'nameAsPerAadhaar', label: 'Name as per Aadhaar (enter on portal)' },
  { name: 'aadhaarNumber', label: 'Aadhaar number (enter on portal)' },
  { name: 'mobileNumber', label: 'Mobile number (enter on portal)' },
];

type Row = Record<string, unknown>;

export async function loadApaarTemplate(
  client: PgQueryable,
  tenantId: string,
  filters: Record<string, unknown>,
  schools: StatutorySchoolScope,
): Promise<StatutoryOutput> {
  const institutionId = requireUuid(filters, 'institutionId');
  const periodId = requireUuid(filters, 'academicPeriodId');
  const inst = await loadInstitutionInScope(client, tenantId, institutionId, schools);
  const period = await loadPeriod(client, tenantId, periodId);
  // One ENROLLED row per student and period (uq_enrollments_active_student_period, 065).
  const { rows } = (await client.query(
    `SELECT e.student_id::text AS student_id, s.first_name, s.last_name,
            s.date_of_birth::text AS dob, s.gender, s.admission_number,
            ${customDataSubset('s.custom_data', READ_KEYS)} AS custom_data,
            g."order" AS grade_order, g.name AS grade_name, c.name AS class_name
       FROM enrollments e
       JOIN students s ON s.id = e.student_id AND s.tenant_id = e.tenant_id
       JOIN grades g ON g.id = e.grade_id AND g.tenant_id = e.tenant_id
       LEFT JOIN classes c ON c.id = e.class_id AND c.tenant_id = e.tenant_id
      WHERE e.tenant_id = $1 AND e.institution_id = $2::uuid AND e.academic_period_id = $3::uuid
        AND e.status = 'ENROLLED' AND s.deleted_at IS NULL
      LIMIT $4`,
    [tenantId, institutionId, periodId, CATALOGUE_FETCH_LIMIT],
  )) as { rows: StudentDbRow[] };

  const { rows: consentRows } = (await client.query(
    `SELECT pc.student_id::text AS student_id, pc.status
       FROM parent_consents pc
      WHERE pc.tenant_id = $1 AND pc.valid_to IS NULL
        AND pc.consent_type IN ('data_sharing', 'other') AND pc.title ~* '\\mapaar\\M'
        AND EXISTS (
          SELECT 1 FROM enrollments e
           WHERE e.tenant_id = pc.tenant_id AND e.student_id = pc.student_id
             AND e.institution_id = $2::uuid AND e.academic_period_id = $3::uuid
             AND e.status = 'ENROLLED')`,
    [tenantId, institutionId, periodId],
  )) as { rows: Array<{ student_id: string; status: string }> };
  const consentBy = new Map<string, string[]>();
  for (const c of consentRows) {
    consentBy.set(c.student_id, [...(consentBy.get(c.student_id) ?? []), c.status]);
  }

  const sorted = [...rows].sort(
    (a, b) =>
      Number(a.grade_order) - Number(b.grade_order) ||
      (a.class_name ?? '').localeCompare(b.class_name ?? '') ||
      fullName(a.first_name, a.last_name).localeCompare(fullName(b.first_name, b.last_name)) ||
      a.student_id.localeCompare(b.student_id),
  );

  const gaps: Row[] = [];
  let withApaar = 0;
  let consentGiven = 0;
  const tableRows = sorted.map((r, i) => {
    const cd = r.custom_data;
    const admissionNo = admissionNoOf(r.admission_number, cd);
    const gap = (field: string, problem: string, detail: string, capture: string) =>
      gaps.push({ studentId: r.student_id, admissionNo, field, problem, detail, capture });
    const name = fullName(r.first_name, r.last_name);
    const pen = readCustomText(cd, STUDENT_FIELD_KEYS.pen);
    const apaarId = readCustomText(cd, STUDENT_FIELD_KEYS.apaarId);
    const mother = readCustomText(cd, STUDENT_FIELD_KEYS.motherName);
    const father = readCustomText(cd, STUDENT_FIELD_KEYS.fatherName);
    const rawGender = (r.gender ?? '').trim();
    const g = dcfGender(rawGender);
    const gender = g === 'Not recorded' ? rawGender : GENDER_LABEL[g];
    const consent = consentLabel(consentBy.get(r.student_id) ?? []);
    const apaarValid = apaarId !== null && APAAR_ID_PATTERN.test(apaarId);
    if (apaarValid) withApaar += 1;
    if (consent === 'Given') consentGiven += 1;

    if (!pen) {
      gap('PEN', 'Missing', 'mandatory for APAAR ID generation', "Student custom field 'pen'");
    }
    if (!name) gap('Student name', 'Missing', 'required', 'Student record: first and last name');
    if (!r.dob) gap('Date of birth', 'Missing', 'required', 'Student record: date of birth');
    if (!rawGender) gap('Gender', 'Missing', 'required', 'Student record: gender');
    else if (g === 'Not recorded') {
      gap(
        'Gender',
        'Invalid',
        `not male, female or transgender (held: ${rawGender})`,
        'Student record: gender',
      );
    }
    if (!mother) gap("Mother's name", 'Missing', 'required', "Student custom field 'motherName'");
    if (!father) gap("Father's name", 'Missing', 'required', "Student custom field 'fatherName'");
    if (apaarId !== null && !apaarValid) {
      gap(
        'APAAR ID',
        'Invalid',
        `not a 12-digit APAAR ID (held: ${apaarId})`,
        "Student custom field 'apaarId'",
      );
    }
    if (!apaarValid && consent !== 'Given') {
      gap(
        'Parent consent for APAAR',
        consent === CONSENT_NOT_RECORDED ? 'Missing' : 'Not given',
        consent === CONSENT_NOT_RECORDED
          ? 'needed before the APAAR ID is generated (minor)'
          : `consent status: ${consent}`,
        'Parent consent with type data sharing or other and a title naming APAAR',
      );
    }
    return {
      sNo: i + 1,
      admissionNo,
      classSection: r.class_name ? `${r.grade_name} / ${r.class_name}` : r.grade_name,
      pen: pen ?? '',
      studentName: name,
      dateOfBirth: r.dob ? dmy(r.dob) : '',
      gender,
      motherName: mother ?? '',
      fatherName: father ?? '',
      apaarId: apaarId ?? '',
      consent,
      nameAsPerAadhaar: '',
      aadhaarNumber: '',
      mobileNumber: '',
    };
  });

  const table: ReportTable = { columns: COLUMNS, rows: tableRows };
  return {
    sheets: [{ name: 'Students', table }],
    preamble: [
      `School: ${inst.name} (UDISE code ${udiseCodeOf(inst)})`,
      `Academic period: ${period.name} (${period.start} to ${period.end})`,
      `Students ENROLLED: ${tableRows.length}; with a 12-digit APAAR ID: ${withApaar}; parent consent given: ${consentGiven}`,
      `Missing or invalid values: ${gaps.length} (see Export gaps)`,
    ],
    footnotes: [
      'Prepared for the school to check student details before generating APAAR IDs in the UDISE+ portal (APAAR module) with its own login. ProctiraERP does not submit it.',
      `${AADHAAR_NOTE}. Name as per Aadhaar and the mobile number are also entered on the portal; their columns are left blank.`,
      'APAAR generation needs the name in UDISE+ to match the name as per Aadhaar; check the student name column against Aadhaar before generating.',
      'Parent consent: the current version of a parent consent of type data sharing or other whose title names APAAR.',
    ],
    gaps: { columns: STUDENT_GAP_COLUMNS, rows: gaps },
  };
}
