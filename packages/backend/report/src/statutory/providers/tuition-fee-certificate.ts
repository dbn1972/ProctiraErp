/**
 * Tuition fee certificate (income-tax deduction for tuition fees), program
 * decision h:
 * - Financial year 1 April to 31 March by the payment's date in the tenant time
 *   zone (Asia/Kolkata for an Indian school).
 * - A fee-structure component is tuition when its name contains "tuition"
 *   (case-insensitive). An invoice without a structure (ad hoc) counts in full
 *   only when its title contains the word "tuition".
 * - Per invoice: (succeeded payments in the FY − posted refunds in the FY) ×
 *   Σ tuition component amounts ÷ structure amount (capped at 1). The student's
 *   total is rounded to the rupee once; a negative total prints 0.
 * - Rows: students with at least one succeeded payment in the FY on an invoice
 *   that carries tuition.
 * - School and class: the student's enrollment that overlaps the FY (the one in
 *   the filtered school first, then the latest). Without a school filter each
 *   certificate names the school of that enrollment (PR-A review B-4, F-6).
 * - A school-bound caller (PR-A review S-1) gets only students with an
 *   enrollment in its schools, and the school named is one of those. The amount
 *   still sums the student's tuition invoices across the tenant (follow-up S2-1).
 * Needs CA verification; no official certificate format is prescribed.
 */
import type { PgQueryable } from '@proctira/database';

import type { ReportColumn } from '../../generators.js';
import { CATALOGUE_FETCH_LIMIT } from '../../providers.js';
import { readCustomText, STUDENT_FIELD_KEYS } from '../field-keys.js';
import { optionalUuid, requireFinancialYear, requireOneOf } from '../filters.js';
import { NEEDS_CA_LABEL } from '../format-source.js';
import type {
  StatutoryContext,
  StatutoryOutput,
  StatutoryPdfPage,
  StatutorySchoolScope,
} from '../types.js';

import {
  assertSchoolInScope,
  fullName,
  loadInstitutionInScope,
  loadInstitutions,
  schoolsParam,
  udiseCodeOf,
  type InstitutionRow,
} from './common.js';

const SCOPE_FIELDS = ['studentId', 'classId', 'institutionId'] as const;

/** Decision h: a component counts as tuition when its name contains "tuition". */
export function isTuitionComponent(name: string): boolean {
  return name.toLowerCase().includes('tuition');
}

/** Decision h: an ad-hoc invoice counts only when its title has the word "tuition". */
export function isTuitionTitle(title: string): boolean {
  return /\btuition\b/i.test(title);
}

export function validateTuitionFilters(filters: Record<string, unknown>): void {
  requireFinancialYear(filters);
  requireOneOf(filters, SCOPE_FIELDS);
  for (const f of SCOPE_FIELDS) optionalUuid(filters, f);
}

/**
 * The institution must exist. For a school-bound caller (PR-A review S-1) the
 * school, the class's school and at least one of the student's enrollment
 * schools must be in `schools`, else 404 before a run row is written.
 */
export async function precheckTuition(
  client: PgQueryable,
  tenantId: string,
  filters: Record<string, unknown>,
  schools: StatutorySchoolScope,
): Promise<void> {
  const institutionId = optionalUuid(filters, 'institutionId');
  if (institutionId) await loadInstitutionInScope(client, tenantId, institutionId, schools);
  if (schools === null) return;
  const classId = optionalUuid(filters, 'classId');
  if (classId) {
    const { rows } = await client.query(
      `SELECT c.institution_id::text AS institution_id
         FROM classes c
        WHERE c.tenant_id = $1 AND c.id = $2::uuid AND c.deleted_at IS NULL`,
      [tenantId, classId],
    );
    const cls = rows[0] as { institution_id: string } | undefined;
    assertSchoolInScope(schools, cls?.institution_id, `Class '${classId}' not found`);
  }
  const studentId = optionalUuid(filters, 'studentId');
  if (studentId) {
    const { rows } = await client.query(
      `SELECT DISTINCT e.institution_id::text AS institution_id
         FROM enrollments e
        WHERE e.tenant_id = $1 AND e.student_id = $2::uuid`,
      [tenantId, studentId],
    );
    const own = (rows as Array<{ institution_id: string }>).find((r) =>
      schools.includes(r.institution_id),
    );
    assertSchoolInScope(schools, own?.institution_id, `Student '${studentId}' not found`);
  }
}

interface StudentRow {
  id: string;
  first_name: string;
  last_name: string;
  admission_number: string | null;
  custom_data: unknown;
  grade_name: string | null;
  class_name: string | null;
  institution_id: string | null;
}

function schoolLabel(institution: InstitutionRow): string {
  return `${institution.name} (UDISE code ${udiseCodeOf(institution)})`;
}

interface InvoiceRow {
  id: string;
  student_id: string;
  title: string;
  structure_id: string | null;
  structure_cents: number | null;
  paid_cents: string | number;
  receipts: number;
  refund_cents: string | number;
}

export async function loadTuitionCertificate(
  client: PgQueryable,
  tenantId: string,
  filters: Record<string, unknown>,
  ctx: StatutoryContext,
): Promise<StatutoryOutput> {
  const fy = requireFinancialYear(filters);
  const studentId = optionalUuid(filters, 'studentId');
  const classId = optionalUuid(filters, 'classId');
  const institutionId = optionalUuid(filters, 'institutionId');
  const institution = institutionId
    ? await loadInstitutionInScope(client, tenantId, institutionId, ctx.schools)
    : null;

  // $8 (S-1): a school-bound caller sees only students with an enrollment in
  // its schools, and the certificate names one of those enrollments.
  const { rows: students } = (await client.query(
    `SELECT s.id::text AS id, s.first_name, s.last_name, s.admission_number, s.custom_data,
            cur.grade_name, cur.class_name, cur.institution_id
       FROM students s
       LEFT JOIN LATERAL (
         SELECT g.name AS grade_name, c.name AS class_name, e.institution_id::text AS institution_id
           FROM enrollments e
           JOIN grades g ON g.id = e.grade_id AND g.tenant_id = e.tenant_id
           LEFT JOIN classes c ON c.id = e.class_id AND c.tenant_id = e.tenant_id
          WHERE e.tenant_id = s.tenant_id AND e.student_id = s.id
            AND ($8::uuid[] IS NULL OR e.institution_id = ANY($8::uuid[]))
          ORDER BY (e.institution_id = $4::uuid) IS TRUE DESC,
                   (e.enrolled_at <= $7::date AND (e.exited_at IS NULL OR e.exited_at >= $6::date)) DESC,
                   e.enrolled_at DESC, e.created_at DESC
          LIMIT 1) cur ON true
      WHERE s.tenant_id = $1 AND s.deleted_at IS NULL
        AND ($2::uuid IS NULL OR s.id = $2::uuid)
        AND ($3::uuid IS NULL OR EXISTS (
              SELECT 1 FROM enrollments e WHERE e.tenant_id = s.tenant_id AND e.student_id = s.id
                 AND e.class_id = $3::uuid
                 AND ($8::uuid[] IS NULL OR e.institution_id = ANY($8::uuid[]))))
        AND ($4::uuid IS NULL OR EXISTS (
              SELECT 1 FROM enrollments e WHERE e.tenant_id = s.tenant_id AND e.student_id = s.id
                 AND e.institution_id = $4::uuid))
        AND ($8::uuid[] IS NULL OR EXISTS (
              SELECT 1 FROM enrollments e WHERE e.tenant_id = s.tenant_id AND e.student_id = s.id
                 AND e.institution_id = ANY($8::uuid[])))
      LIMIT $5`,
    [
      tenantId,
      studentId,
      classId,
      institutionId,
      CATALOGUE_FETCH_LIMIT,
      fy.start,
      fy.end,
      schoolsParam(ctx.schools),
    ],
  )) as { rows: StudentRow[] };
  const studentIds = students.map((s) => s.id);

  const { rows: invoices } = (
    studentIds.length
      ? await client.query(
          `SELECT i.id::text AS id, i.student_id::text AS student_id, i.title,
                i.structure_id::text AS structure_id, fs.amount_cents AS structure_cents,
                COALESCE((SELECT SUM(p.amount_cents) FROM parent_fee_payments p
                           WHERE p.tenant_id = i.tenant_id AND p.invoice_id = i.id AND p.status = 'succeeded'
                             AND (COALESCE(p.paid_at, p.created_at) AT TIME ZONE $3)::date
                                 BETWEEN $4::date AND $5::date), 0)::bigint AS paid_cents,
                (SELECT count(*) FROM parent_fee_payments p
                  WHERE p.tenant_id = i.tenant_id AND p.invoice_id = i.id AND p.status = 'succeeded'
                    AND (COALESCE(p.paid_at, p.created_at) AT TIME ZONE $3)::date
                        BETWEEN $4::date AND $5::date)::int AS receipts,
                COALESCE((SELECT SUM(r.amount_cents) FROM fee_refunds r
                           WHERE r.tenant_id = i.tenant_id AND r.invoice_id = i.id AND r.status = 'posted'
                             AND (r.created_at AT TIME ZONE $3)::date
                                 BETWEEN $4::date AND $5::date), 0)::bigint AS refund_cents
           FROM parent_fee_invoices i
           LEFT JOIN fee_structures fs ON fs.id = i.structure_id AND fs.tenant_id = i.tenant_id
          WHERE i.tenant_id = $1 AND i.student_id = ANY($2::uuid[])`,
          [tenantId, studentIds, ctx.timeZone, fy.start, fy.end],
        )
      : { rows: [] }
  ) as { rows: InvoiceRow[] };

  const structureIds = [
    ...new Set(invoices.map((i) => i.structure_id).filter((v): v is string => Boolean(v))),
  ];
  const { rows: components } = (
    structureIds.length
      ? await client.query(
          `SELECT fc.structure_id::text AS structure_id, fc.name, fc.amount_cents
           FROM fee_structure_components fc
          WHERE fc.tenant_id = $1 AND fc.structure_id = ANY($2::uuid[])`,
          [tenantId, structureIds],
        )
      : { rows: [] }
  ) as {
    rows: Array<{ structure_id: string; name: string; amount_cents: number }>;
  };
  const tuitionByStructure = new Map<string, { cents: number; names: string[] }>();
  for (const c of components) {
    if (!isTuitionComponent(c.name)) continue;
    const entry = tuitionByStructure.get(c.structure_id) ?? { cents: 0, names: [] };
    entry.cents += Number(c.amount_cents);
    entry.names.push(c.name);
    tuitionByStructure.set(c.structure_id, entry);
  }

  const perStudent = new Map<string, { cents: number; receipts: number; used: Set<string> }>();
  for (const inv of invoices) {
    let fraction = 0;
    let used: string[] = [];
    if (inv.structure_id) {
      const tuition = tuitionByStructure.get(inv.structure_id);
      const total = Number(inv.structure_cents ?? 0);
      if (tuition && total > 0) {
        fraction = Math.min(1, tuition.cents / total);
        used = tuition.names;
      }
    } else if (isTuitionTitle(inv.title)) {
      fraction = 1;
      used = [`invoice "${inv.title}"`];
    }
    if (fraction === 0) continue;
    const net = Number(inv.paid_cents) - Number(inv.refund_cents);
    const entry = perStudent.get(inv.student_id) ?? { cents: 0, receipts: 0, used: new Set() };
    entry.cents += net * fraction;
    entry.receipts += inv.receipts;
    for (const u of used) entry.used.add(u);
    perStudent.set(inv.student_id, entry);
  }

  const columns: ReportColumn[] = [
    { name: 'studentId', label: 'Student ID' },
    { name: 'studentName', label: 'Student name' },
    { name: 'admissionNo', label: 'Admission no' },
    { name: 'class', label: 'Class' },
    { name: 'school', label: 'School' },
    { name: 'financialYear', label: 'Financial year' },
    { name: 'tuitionPaidRupees', label: 'Tuition paid (Rs)', numeric: true },
    { name: 'receiptsCounted', label: 'Receipts counted', numeric: true },
    { name: 'componentsCounted', label: 'Components counted' },
  ];
  const paying = students.filter((s) => (perStudent.get(s.id)?.receipts ?? 0) > 0);
  const schools = institution
    ? new Map([[institution.id, institution]])
    : await loadInstitutions(client, tenantId, [
        ...new Set(paying.map((s) => s.institution_id).filter((v): v is string => Boolean(v))),
      ]);
  const schoolOf = (s: StudentRow): InstitutionRow | null =>
    institution ?? (s.institution_id ? (schools.get(s.institution_id) ?? null) : null);
  const rows = paying
    .map((s) => {
      const entry = perStudent.get(s.id)!;
      const school = schoolOf(s);
      return {
        studentId: s.id,
        studentName: fullName(s.first_name, s.last_name),
        admissionNo:
          (s.admission_number ?? '').trim() ||
          readCustomText(s.custom_data, STUDENT_FIELD_KEYS.admissionNo) ||
          '',
        class: [s.grade_name, s.class_name].filter(Boolean).join(' / '),
        school: school ? schoolLabel(school) : '',
        financialYear: fy.label,
        tuitionPaidRupees: Math.max(0, Math.round(entry.cents / 100)),
        receiptsCounted: entry.receipts,
        componentsCounted: [...entry.used].sort().join('; '),
      };
    })
    .sort(
      (a, b) =>
        a.studentName.localeCompare(b.studentName) || a.studentId.localeCompare(b.studentId),
    );

  const named = [...new Set(rows.map((r) => r.school).filter(Boolean))].sort();
  const schoolLine = institution
    ? `School: ${schoolLabel(institution)}`
    : named.length === 1
      ? `School: ${named[0]!}`
      : named.length > 1
        ? `Schools: ${named.join('; ')} (each certificate names the school of the student's enrollment in the financial year)`
        : 'School: not recorded (no enrollment found for the students)';
  const fyStartYear = Number(fy.label.slice(0, 4));
  const provision =
    fyStartYear >= 2026
      ? 's.123 of the Income-tax Act, 2025 (successor of s.80C; from secondary sources)'
      : 's.80C of the Income-tax Act, 1961';
  const pdfPages: StatutoryPdfPage[] = rows.map((r) => ({
    heading: 'Tuition fee certificate',
    facts: [
      ['School', r.school || 'not recorded'],
      ['Student', r.studentName],
      ['Admission no', r.admissionNo || 'not recorded'],
      ['Class', r.class || 'not recorded'],
      ['Financial year', `${fy.label} (${fy.start} to ${fy.end})`],
      ['Tuition fees paid', `Rs ${r.tuitionPaidRupees.toLocaleString('en-IN')}`],
      ['Receipts counted', String(r.receiptsCounted)],
      ['Components counted', r.componentsCounted],
    ],
    paragraphs: [
      `This is to certify that the amount above was paid to ${r.school || 'the school'} towards tuition fees for the student named, during the financial year shown.`,
      `Only the tuition component is counted (${provision}). Development, transport, hostel, examination and other fees are excluded. Refunds posted in the year are deducted.`,
      `No official certificate format is prescribed. ${NEEDS_CA_LABEL}.`,
      'Authorised signatory (Principal / Accountant): ____________________   Date: ____________',
    ],
  }));

  return {
    sheets: [{ name: 'Tuition fee register', table: { columns, rows } }],
    preamble: [
      schoolLine,
      `Financial year: ${fy.label} (${fy.start} to ${fy.end}, dates in ${ctx.timeZone})`,
      `Provision: ${provision}`,
    ],
    footnotes: [
      'Tuition = fee-structure components whose name contains "tuition"; ad-hoc invoices count only when the title contains the word "tuition".',
      'Amount = (succeeded payments in the year - posted refunds in the year) x tuition share of the structure, rounded to the rupee.',
      `${NEEDS_CA_LABEL}.`,
    ],
    gaps: null,
    pdfPages,
  };
}
