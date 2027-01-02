/**
 * RTE section 12(1)(c) reimbursement claim sheet (statutory PR-C8, brief item
 * 8). Generated as a file only; the school files the claim on its State's RTE
 * portal with its own login.
 *
 * - Children: students with the documented custom_data flag `rteQuota` set to
 *   true/yes/y/1 whose enrolment at the school in the academic period is
 *   ENROLLED or ended inside the period (one row per student: the ENROLLED row
 *   when there is one, else the latest; decision C8-c).
 * - Attendance: day-level marks (`period_id IS NULL AND subject_id IS NULL`) at
 *   the school inside the period, holidays and breaks excluded, present =
 *   PRESENT + LATE + 0.5 × EARLY_DEPARTURE (decision j, the register rule).
 * - Claim amount: the institution's `rteReimbursementPerChildCents` (the State
 *   notification's per-child amount) for every child. Unset or not a positive
 *   whole number refuses the report (400) before a run row is written. The
 *   s.12(2) "whichever is less" limit and State pro-rating are not applied;
 *   children who left in the period are listed on the gaps sheet for that
 *   check. Needs CA verification.
 */
import { ValidationError } from '@proctira/common';
import type { PgQueryable } from '@proctira/database';

import type { ReportColumn, ReportTable } from '../../generators.js';
import { CATALOGUE_FETCH_LIMIT } from '../../providers.js';
import {
  asRecord,
  INSTITUTION_FIELD_KEYS,
  readCustomText,
  STUDENT_FIELD_KEYS,
} from '../field-keys.js';
import { requireUuid } from '../filters.js';
import type { StatutoryOutput, StatutorySchoolScope } from '../types.js';

import {
  admissionNoOf,
  compareRoll,
  customDataSubset,
  dmy,
  fullName,
  loadHolidayDates,
  loadInstitutionInScope,
  STUDENT_GAP_COLUMNS,
  udiseCodeOf,
  type InstitutionRow,
} from './common.js';
import { loadPeriod } from './udise-plus-dcf.js';

export const RTE_RATE_NOT_CONFIGURED =
  'RTE per-child reimbursement rate not configured (state notification)';

/**
 * Values of `rteQuota` (as JSON text, trimmed, lower-cased) that mark an RTE
 * 12(1)(c) admission: JSON true or 1, or the strings true/yes/y/1.
 */
export const RTE_QUOTA_YES = ['true', 'yes', 'y', '1'] as const;

/** The configured per-child amount in paise, or null when unset or not a positive whole number. */
export function rtePerChildCents(inst: InstitutionRow): number | null {
  const record = asRecord(inst.customData);
  for (const key of INSTITUTION_FIELD_KEYS.rteReimbursementPerChildCents) {
    const raw = record[key];
    const n =
      typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() ? Number(raw) : NaN;
    if (Number.isSafeInteger(n) && n > 0) return n;
  }
  return null;
}

function requireRate(inst: InstitutionRow): number {
  const rate = rtePerChildCents(inst);
  if (rate === null) {
    throw new ValidationError(RTE_RATE_NOT_CONFIGURED, [
      {
        field: 'filters.institutionId',
        rule: 'configuration',
        message: `Set the institution custom field '${INSTITUTION_FIELD_KEYS.rteReimbursementPerChildCents[0]}' (paise, a whole number above 0) from the State notification before generating the claim`,
      },
    ]);
  }
  return rate;
}

export function validateRteFilters(filters: Record<string, unknown>): void {
  requireUuid(filters, 'institutionId');
  requireUuid(filters, 'academicPeriodId');
}

export async function precheckRte(
  client: PgQueryable,
  tenantId: string,
  filters: Record<string, unknown>,
  schools: StatutorySchoolScope,
): Promise<void> {
  const inst = await loadInstitutionInScope(
    client,
    tenantId,
    requireUuid(filters, 'institutionId'),
    schools,
  );
  await loadPeriod(client, tenantId, requireUuid(filters, 'academicPeriodId'));
  requireRate(inst);
}

interface ChildDbRow {
  student_id: string;
  first_name: string | null;
  last_name: string | null;
  admission_number: string | null;
  custom_data: unknown;
  status: string;
  enrolled_at: string | null;
  exited_at: string | null;
  grade_order: number;
  grade_name: string;
  class_name: string | null;
}

const COLUMNS: ReportColumn[] = [
  { name: 'sNo', label: 'S.No', numeric: true },
  { name: 'admissionNo', label: 'Admission no' },
  { name: 'studentName', label: 'Student name' },
  { name: 'classSection', label: 'Class / section' },
  { name: 'admissionDate', label: 'Admission date (DD/MM/YYYY)' },
  { name: 'exitDate', label: 'Left on (DD/MM/YYYY)' },
  { name: 'status', label: 'Enrolment status' },
  { name: 'daysPresent', label: 'Days present', numeric: true },
  { name: 'daysMarked', label: 'Days marked', numeric: true },
  { name: 'attendancePct', label: 'Attendance %', numeric: true },
  { name: 'claimRupees', label: 'Claim amount (Rs)', numeric: true },
];

function rupees(cents: number): string {
  return (cents / 100).toFixed(2);
}

type Row = Record<string, unknown>;

export async function loadRteClaim(
  client: PgQueryable,
  tenantId: string,
  filters: Record<string, unknown>,
  schools: StatutorySchoolScope,
): Promise<StatutoryOutput> {
  const institutionId = requireUuid(filters, 'institutionId');
  const periodId = requireUuid(filters, 'academicPeriodId');
  const inst = await loadInstitutionInScope(client, tenantId, institutionId, schools);
  const period = await loadPeriod(client, tenantId, periodId);
  const rate = requireRate(inst);
  const quotaKey = STUDENT_FIELD_KEYS.rteQuota[0];
  const { rows: children } = (await client.query(
    `SELECT DISTINCT ON (e.student_id)
            e.student_id::text AS student_id, s.first_name, s.last_name, s.admission_number,
            ${customDataSubset('s.custom_data', [...STUDENT_FIELD_KEYS.admissionNo, ...STUDENT_FIELD_KEYS.rollNumber])} AS custom_data,
            e.status::text AS status, e.enrolled_at::text AS enrolled_at, e.exited_at::text AS exited_at,
            g."order" AS grade_order, g.name AS grade_name, c.name AS class_name
       FROM enrollments e
       JOIN students s ON s.id = e.student_id AND s.tenant_id = e.tenant_id
       JOIN grades g ON g.id = e.grade_id AND g.tenant_id = e.tenant_id
       LEFT JOIN classes c ON c.id = e.class_id AND c.tenant_id = e.tenant_id
      WHERE e.tenant_id = $1 AND e.institution_id = $2::uuid AND e.academic_period_id = $3::uuid
        AND s.deleted_at IS NULL
        AND lower(btrim(coalesce(s.custom_data->>'${quotaKey}', ''))) = ANY($4::text[])
        AND (e.status = 'ENROLLED' OR e.exited_at::date BETWEEN $5::date AND $6::date)
      ORDER BY e.student_id, (e.status = 'ENROLLED') DESC, e.enrolled_at DESC NULLS LAST, e.id
      LIMIT $7`,
    [
      tenantId,
      institutionId,
      periodId,
      [...RTE_QUOTA_YES],
      period.start,
      period.end,
      CATALOGUE_FETCH_LIMIT,
    ],
  )) as { rows: ChildDbRow[] };

  const holidays = await loadHolidayDates(
    client,
    tenantId,
    institutionId,
    period.start,
    period.end,
  );
  const ids = children.map((c) => c.student_id);
  const { rows: marks } = (
    ids.length
      ? await client.query(
          `SELECT a.student_id::text AS student_id, a.date::text AS day, a.status
             FROM student_attendance a
            WHERE a.tenant_id = $1 AND a.institution_id = $2::uuid
              AND a.student_id = ANY($3::uuid[])
              AND a.date BETWEEN $4::date AND $5::date
              AND a.period_id IS NULL AND a.subject_id IS NULL
            ORDER BY a.updated_at, a.id`,
          [tenantId, institutionId, ids, period.start, period.end],
        )
      : { rows: [] }
  ) as { rows: Array<{ student_id: string; day: string; status: string }> };
  // One mark per student and day (the latest, as the register does).
  const markBy = new Map<string, string>();
  for (const m of marks) {
    if (holidays.has(m.day)) continue;
    markBy.set(`${m.student_id}|${m.day}`, m.status);
  }
  const tallies = new Map<string, { present: number; marked: number }>();
  for (const [key, status] of markBy) {
    const id = key.slice(0, key.indexOf('|'));
    const t = tallies.get(id) ?? { present: 0, marked: 0 };
    t.marked += 1;
    if (status === 'PRESENT' || status === 'LATE') t.present += 1;
    else if (status === 'EARLY_DEPARTURE') t.present += 0.5;
    tallies.set(id, t);
  }

  const roll = (c: ChildDbRow) => readCustomText(c.custom_data, STUDENT_FIELD_KEYS.rollNumber);
  const sorted = [...children].sort(
    (a, b) =>
      Number(a.grade_order) - Number(b.grade_order) ||
      (a.class_name ?? '').localeCompare(b.class_name ?? '') ||
      compareRoll(roll(a), roll(b)) ||
      fullName(a.first_name, a.last_name).localeCompare(fullName(b.first_name, b.last_name)) ||
      a.student_id.localeCompare(b.student_id),
  );

  const gaps: Row[] = [];
  const rows = sorted.map((c, i) => {
    const admissionNo = admissionNoOf(c.admission_number, c.custom_data);
    const t = tallies.get(c.student_id) ?? { present: 0, marked: 0 };
    const exited = c.status !== 'ENROLLED' && c.exited_at ? c.exited_at.slice(0, 10) : null;
    if (exited) {
      gaps.push({
        studentId: c.student_id,
        admissionNo,
        field: 'Enrolment',
        problem: 'Left in the period',
        detail: `${c.status} on ${dmy(exited)}; the full per-child amount is shown, check the State's pro-rating rule`,
        capture: 'Enrolment record',
      });
    }
    if (t.marked === 0) {
      gaps.push({
        studentId: c.student_id,
        admissionNo,
        field: 'Attendance',
        problem: 'Missing',
        detail: 'no day-level attendance mark in the period',
        capture: 'Daily attendance (class register)',
      });
    }
    if (!admissionNo) {
      gaps.push({
        studentId: c.student_id,
        admissionNo,
        field: 'Admission no',
        problem: 'Missing',
        detail: 'State portals identify the child by admission number',
        capture: "Student record: admission number (or custom field 'admissionNo')",
      });
    }
    return {
      sNo: i + 1,
      admissionNo,
      studentName: fullName(c.first_name, c.last_name),
      classSection: c.class_name ? `${c.grade_name} / ${c.class_name}` : c.grade_name,
      admissionDate: c.enrolled_at ? dmy(c.enrolled_at.slice(0, 10)) : '',
      exitDate: exited ? dmy(exited) : '',
      status: c.status,
      daysPresent: t.present,
      daysMarked: t.marked,
      attendancePct: t.marked > 0 ? Math.round((t.present / t.marked) * 1000) / 10 : '',
      claimRupees: rupees(rate),
    };
  });

  const table: ReportTable = { columns: COLUMNS, rows };
  const total = rate * rows.length;
  return {
    sheets: [{ name: 'Claim', table }],
    preamble: [
      `School: ${inst.name} (UDISE code ${udiseCodeOf(inst)})`,
      `Academic year: ${period.name} (${period.start} to ${period.end})`,
      `Per-child reimbursement (configured from the State notification): Rs ${rupees(rate)}`,
      `Children admitted under RTE s.12(1)(c): ${rows.length}; total claim: Rs ${rupees(total)}`,
      `Holiday or break days in the period (academic calendar): ${holidays.size}`,
    ],
    footnotes: [
      'Prepared for the school to file on its State RTE portal with its own login. ProctiraERP does not submit it.',
      'Children: students whose custom field rteQuota is true/yes, ENROLLED at this school in the period or who left during it.',
      'Claim amount: the configured per-child amount for each child. RTE Act s.12(2) limits reimbursement to the State per-child expenditure or the amount charged, whichever is less; that limit and any State pro-rating are not applied.',
      'Attendance: day-level marks at this school in the period, holidays excluded; present = P + L + 0.5 x ED.',
      'Not exported: Aadhaar, income, caste or EWS certificates, parents details and bank details. Attach these on the State portal.',
    ],
    gaps: { columns: STUDENT_GAP_COLUMNS, rows: gaps },
  };
}
