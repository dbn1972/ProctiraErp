/**
 * National Scholarship Portal (NSP) institute verification list (statutory
 * PR-C8, brief item 8): one row per scholarship application of the program in
 * submitted, under_review or approved status, for the Institute Nodal Officer
 * to verify on scholarships.gov.in with the institute's own login. Generated as
 * a file only.
 *
 * - NSP application id: the application's `financial_info.nspApplicationId`,
 *   else the student's custom field `nspApplicationId` (decision C8-d); when
 *   neither is held the row is listed on the Export gaps sheet.
 * - Class: the applicant's ENROLLED enrolment at the application's school,
 *   preferring the program's academic period.
 * - Order: school, grade, class, student name, application id.
 * - A school-bound caller sees only applications of its own schools.
 * - PII: no income, bank, document or Aadhaar data is read; only
 *   `financial_info->>'nspApplicationId'` is selected from the application.
 */
import { NotFoundError } from '@proctira/common';
import type { PgQueryable } from '@proctira/database';

import type { ReportColumn, ReportTable } from '../../generators.js';
import { CATALOGUE_FETCH_LIMIT } from '../../providers.js';
import { readCustomText, STUDENT_FIELD_KEYS } from '../field-keys.js';
import { requireUuid } from '../filters.js';
import type { StatutoryOutput, StatutorySchoolScope } from '../types.js';

import {
  admissionNoOf,
  customDataSubset,
  dmy,
  fullName,
  loadInstitutions,
  schoolsParam,
  STUDENT_GAP_COLUMNS,
  udiseCodeOf,
} from './common.js';

/** Application statuses the institute still has to verify, or has approved. */
export const NSP_LIST_STATUSES = ['submitted', 'under_review', 'approved'] as const;

const STATUS_LABEL: Readonly<Record<string, string>> = {
  submitted: 'Submitted',
  under_review: 'Under review',
  approved: 'Approved',
};

interface ProgramRow {
  name: string;
  academic_period_id: string | null;
}

async function loadProgram(
  client: PgQueryable,
  tenantId: string,
  programId: string,
): Promise<ProgramRow> {
  const { rows } = await client.query(
    `SELECT name, academic_period_id::text AS academic_period_id
       FROM scholarship_programs WHERE tenant_id = $1 AND id = $2::uuid`,
    [tenantId, programId],
  );
  const row = rows[0] as ProgramRow | undefined;
  if (!row) throw new NotFoundError(`Scholarship program '${programId}' not found`);
  return row;
}

export function validateNspFilters(filters: Record<string, unknown>): void {
  requireUuid(filters, 'programId');
}

export async function precheckNsp(
  client: PgQueryable,
  tenantId: string,
  filters: Record<string, unknown>,
): Promise<void> {
  await loadProgram(client, tenantId, requireUuid(filters, 'programId'));
}

interface ApplicationOnlyRow {
  application_id: string;
  status: string;
  submitted_at: string | null;
  institution_id: string;
  applicant_id: string | null;
  application_nsp_id: string | null;
}
interface StudentDbRow {
  student_id: string;
  institution_id: string;
  first_name: string | null;
  last_name: string | null;
  admission_number: string | null;
  custom_data: unknown;
  grade_order: number | null;
  grade_name: string | null;
  class_name: string | null;
}
interface ApplicationDbRow {
  application_id: string;
  status: string;
  submitted_at: string | null;
  institution_id: string;
  application_nsp_id: string | null;
  student_id: string | null;
  first_name: string | null;
  last_name: string | null;
  admission_number: string | null;
  custom_data: unknown;
  grade_order: number | null;
  grade_name: string | null;
  class_name: string | null;
}

const COLUMNS: ReportColumn[] = [
  { name: 'sNo', label: 'S.No', numeric: true },
  { name: 'nspApplicationId', label: 'NSP application ID' },
  { name: 'applicationId', label: 'ProctiraERP application ID' },
  { name: 'studentName', label: 'Student name' },
  { name: 'admissionNo', label: 'Admission no' },
  { name: 'classSection', label: 'Class / section' },
  { name: 'school', label: 'School' },
  { name: 'udiseCode', label: 'UDISE code' },
  { name: 'status', label: 'Application status' },
  { name: 'submittedOn', label: 'Submitted on (DD/MM/YYYY)' },
  { name: 'verified', label: 'Verified by institute (Y/N)' },
  { name: 'remarks', label: 'Remarks' },
];

type Row = Record<string, unknown>;

export async function loadNspVerification(
  client: PgQueryable,
  tenantId: string,
  filters: Record<string, unknown>,
  schools: StatutorySchoolScope,
): Promise<StatutoryOutput> {
  const programId = requireUuid(filters, 'programId');
  const program = await loadProgram(client, tenantId, programId);
  // Charter §5: the scholarship-owned table is read on its own (no SQL JOIN
  // across service owners); student and enrolment details are composed below.
  const { rows: apps } = (await client.query(
    `SELECT a.id::text AS application_id, a.status, a.submitted_at::date::text AS submitted_at,
            a.institution_id::text AS institution_id, a.applicant_id::text AS applicant_id,
            nullif(btrim(a.financial_info->>'nspApplicationId'), '') AS application_nsp_id
       FROM scholarship_applications a
      WHERE a.tenant_id = $1 AND a.program_id = $2::uuid AND a.status = ANY($3::text[])
        AND ($4::uuid[] IS NULL OR a.institution_id = ANY($4::uuid[]))
      ORDER BY a.submitted_at, a.id
      LIMIT $5`,
    [tenantId, programId, [...NSP_LIST_STATUSES], schoolsParam(schools), CATALOGUE_FETCH_LIMIT],
  )) as { rows: ApplicationOnlyRow[] };
  const pairKey = (studentId: string, institutionId: string) => `${studentId}|${institutionId}`;
  const pairs = [
    ...new Map(
      apps
        .filter((a) => a.applicant_id)
        .map((a) => [pairKey(a.applicant_id!, a.institution_id), a] as const),
    ).values(),
  ];
  const students = new Map<string, StudentDbRow>();
  if (pairs.length > 0) {
    const { rows: studentRows } = (await client.query(
      `SELECT k.student_id::text AS student_id, k.institution_id::text AS institution_id,
              s.first_name, s.last_name, s.admission_number,
              ${customDataSubset('s.custom_data', [...STUDENT_FIELD_KEYS.admissionNo, ...STUDENT_FIELD_KEYS.nspApplicationId])} AS custom_data,
              en.grade_order, en.grade_name, en.class_name
         FROM unnest($2::uuid[], $3::uuid[]) AS k(student_id, institution_id)
         JOIN students s ON s.id = k.student_id AND s.tenant_id = $1 AND s.deleted_at IS NULL
         LEFT JOIN LATERAL (
           SELECT g."order" AS grade_order, g.name AS grade_name, c.name AS class_name
             FROM enrollments e
             JOIN grades g ON g.id = e.grade_id AND g.tenant_id = e.tenant_id
             LEFT JOIN classes c ON c.id = e.class_id AND c.tenant_id = e.tenant_id
            WHERE e.tenant_id = $1 AND e.student_id = k.student_id
              AND e.institution_id = k.institution_id AND e.status = 'ENROLLED'
            ORDER BY (e.academic_period_id IS NOT DISTINCT FROM $4::uuid) DESC, e.enrolled_at DESC, e.id
            LIMIT 1) en ON true`,
      [
        tenantId,
        pairs.map((a) => a.applicant_id),
        pairs.map((a) => a.institution_id),
        program.academic_period_id,
      ],
    )) as { rows: StudentDbRow[] };
    for (const s of studentRows) students.set(pairKey(s.student_id, s.institution_id), s);
  }
  const rows: ApplicationDbRow[] = apps.map((a) => {
    const s = a.applicant_id ? students.get(pairKey(a.applicant_id, a.institution_id)) : undefined;
    return {
      application_id: a.application_id,
      status: a.status,
      submitted_at: a.submitted_at,
      institution_id: a.institution_id,
      application_nsp_id: a.application_nsp_id,
      student_id: s?.student_id ?? null,
      first_name: s?.first_name ?? null,
      last_name: s?.last_name ?? null,
      admission_number: s?.admission_number ?? null,
      custom_data: s?.custom_data ?? null,
      grade_order: s?.grade_order ?? null,
      grade_name: s?.grade_name ?? null,
      class_name: s?.class_name ?? null,
    };
  });

  const institutions = await loadInstitutions(client, tenantId, [
    ...new Set(rows.map((r) => r.institution_id)),
  ]);
  const schoolName = (r: ApplicationDbRow) => institutions.get(r.institution_id)?.name ?? '';
  const sorted = [...rows].sort(
    (a, b) =>
      schoolName(a).localeCompare(schoolName(b)) ||
      (a.grade_order ?? Number.MAX_SAFE_INTEGER) - (b.grade_order ?? Number.MAX_SAFE_INTEGER) ||
      (a.class_name ?? '').localeCompare(b.class_name ?? '') ||
      fullName(a.first_name, a.last_name).localeCompare(fullName(b.first_name, b.last_name)) ||
      a.application_id.localeCompare(b.application_id),
  );
  const gaps: Row[] = [];
  const counts: Record<string, number> = {};
  const tableRows = sorted.map((r, i) => {
    const admissionNo = admissionNoOf(r.admission_number, r.custom_data);
    const nspId =
      r.application_nsp_id ?? readCustomText(r.custom_data, STUDENT_FIELD_KEYS.nspApplicationId);
    const inst = institutions.get(r.institution_id);
    counts[r.status] = (counts[r.status] ?? 0) + 1;
    const gap = (field: string, problem: string, detail: string, capture: string) =>
      gaps.push({ studentId: r.student_id ?? '', admissionNo, field, problem, detail, capture });
    if (!nspId) {
      gap(
        'NSP application ID',
        'Missing',
        `application ${r.application_id}: the INO finds the application on NSP by this id`,
        "Student custom field 'nspApplicationId' (or the application's financial_info.nspApplicationId)",
      );
    }
    if (!r.student_id) {
      gap(
        'Student',
        'Missing',
        `application ${r.application_id}: the applicant is not a current student record`,
        'Scholarship application: applicant',
      );
    } else if (!r.grade_name) {
      gap(
        'Class / section',
        'Missing',
        `application ${r.application_id}: no ENROLLED enrolment at the application's school`,
        'Enrolment record',
      );
    }
    return {
      sNo: i + 1,
      nspApplicationId: nspId ?? '',
      applicationId: r.application_id,
      studentName: fullName(r.first_name, r.last_name),
      admissionNo,
      classSection: r.grade_name
        ? r.class_name
          ? `${r.grade_name} / ${r.class_name}`
          : r.grade_name
        : '',
      school: inst?.name ?? '',
      udiseCode: inst ? udiseCodeOf(inst) : '',
      status: STATUS_LABEL[r.status] ?? r.status,
      submittedOn: r.submitted_at ? dmy(r.submitted_at) : '',
      verified: '',
      remarks: '',
    };
  });

  const table: ReportTable = { columns: COLUMNS, rows: tableRows };
  return {
    sheets: [{ name: 'Applications', table }],
    preamble: [
      `Scholarship program: ${program.name}`,
      `Applications listed: ${tableRows.length} (${NSP_LIST_STATUSES.map(
        (s) => `${STATUS_LABEL[s] ?? s} ${counts[s] ?? 0}`,
      ).join(', ')})`,
      `Missing values: ${gaps.length} (see Export gaps)`,
    ],
    footnotes: [
      'Working list for the Institute Nodal Officer (INO), who verifies each application on scholarships.gov.in with the institute login. ProctiraERP does not submit or verify on NSP.',
      'Listed: applications of this program in submitted, under review or approved status. Draft, rejected and withdrawn applications are not listed.',
      'Fill "Verified by institute (Y/N)" and "Remarks" while verifying on NSP.',
      'Not exported: income, bank account, Aadhaar and uploaded documents. Check them on NSP.',
    ],
    gaps: { columns: STUDENT_GAP_COLUMNS, rows: gaps },
  };
}
