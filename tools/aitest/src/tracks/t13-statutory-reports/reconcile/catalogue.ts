/**
 * Report catalogue (POST /reports/generate + artifact download): every report
 * in CSV, XLSX and PDF for tenant S, reconciled row by row against SQL.
 * CSV and XLSX are cell-level; PDF is text-level (every row key and header
 * label must be drawn). Expected rows follow the catalogue descriptions and
 * the domain rules (outstanding dues, school days only).
 */
import { brief, check, q, raw, S, skip, staff, type T13 } from '../harness.js';
import { csvObjects, parseCsv, pdfLiteralStrings, readXlsx } from '../parse.js';
import { describeDiff, diffOk, diffRows, occurrenceKeyed, type Row } from '../recompute.js';
import type { SeedResult } from '../seed-extra.js';

interface Spec {
  key: string;
  filters?: Record<string, string>;
  label: string;
  /** Column labels in output order. */
  columns: string[];
  keyOf: (r: Row) => string;
  numeric: string[];
}

const SPECS = (seed: SeedResult): Spec[] => [
  {
    key: 'students_roster',
    label: 'students_roster',
    columns: ['Student ID', 'First name', 'Last name', 'Gender', 'Date of birth', 'Tenant'],
    keyOf: (r) => String(r['Student ID']),
    numeric: [],
  },
  {
    key: 'attendance_summary',
    label: 'attendance_summary',
    columns: ['Grade', 'Present', 'Absent', 'Late', 'Tenant'],
    keyOf: (r) => String(r['Grade']),
    numeric: ['Present', 'Absent', 'Late'],
  },
  ...(seed.attendance?.holiday
    ? [
        {
          key: 'attendance_summary',
          label: 'attendance_summary@holiday',
          filters: { date: seed.attendance.holiday },
          columns: ['Grade', 'Present', 'Absent', 'Late', 'Tenant'],
          keyOf: (r: Row) => String(r['Grade']),
          numeric: ['Present', 'Absent', 'Late'],
        },
      ]
    : []),
  {
    key: 'fee_dues',
    label: 'fee_dues',
    columns: ['Student', 'Invoice', 'Status', 'Amount (cents)', 'Tenant'],
    keyOf: (r) => `${String(r['Student'])}|${String(r['Invoice'])}`,
    numeric: ['Amount (cents)'],
  },
  {
    key: 'enrolment_by_grade',
    label: 'enrolment_by_grade',
    filters: { academicPeriodId: '' },
    columns: ['Grade', 'Status', 'Headcount', 'Tenant'],
    keyOf: (r) => `${String(r['Grade'])}|${String(r['Status'])}`,
    numeric: ['Headcount'],
  },
  {
    key: 'exam_results',
    label: 'exam_results',
    columns: [
      'Examination code',
      'Examination',
      'Student',
      'Subject',
      'Marks',
      'Grade',
      'Result',
      'Published',
      'Tenant',
    ],
    keyOf: (r) =>
      `${String(r['Examination code'])}|${String(r['Student'])}|${String(r['Subject'])}`,
    numeric: ['Marks'],
  },
];

/** Expected rows (labels as keys) for one catalogue report from SQL. */
async function expectedRows(
  h: T13,
  spec: Spec,
  seed: SeedResult,
  opts: { schoolDaysOnly: boolean; outstanding: boolean },
): Promise<Row[]> {
  if (spec.key === 'students_roster') {
    const rows = await q<Record<string, string>>(
      h,
      `SELECT id::text, first_name, last_name, gender, date_of_birth::text AS dob
         FROM students WHERE tenant_id = $1 AND deleted_at IS NULL`,
      [S],
    );
    return rows.map((r) => ({
      'Student ID': r['id'],
      'First name': r['first_name'],
      'Last name': r['last_name'],
      Gender: r['gender'],
      'Date of birth': r['dob'],
      Tenant: S,
    }));
  }
  if (spec.key === 'attendance_summary') {
    const date = spec.filters?.['date'] ?? null;
    const rows = await q<{ grade: string; present: number; absent: number; late: number }>(
      h,
      `SELECT COALESCE(g.name, 'unspecified') AS grade,
              COUNT(*) FILTER (WHERE sa.status IN ('PRESENT', 'LATE'))::int AS present,
              COUNT(*) FILTER (WHERE sa.status = 'ABSENT')::int AS absent,
              COUNT(*) FILTER (WHERE sa.status = 'LATE')::int AS late
         FROM student_attendance sa
         LEFT JOIN classes c ON c.id = sa.class_id
         LEFT JOIN grades g ON g.id = c.grade_id
        WHERE sa.tenant_id = $1 AND ($2::date IS NULL OR sa.date = $2::date)
          AND (NOT $3 OR NOT EXISTS (
                SELECT 1 FROM academic_calendar_events ev
                 WHERE ev.tenant_id = sa.tenant_id AND ev.kind IN ('holiday', 'break')
                   AND (ev.institution_id IS NULL OR ev.institution_id = sa.institution_id)
                   AND sa.date BETWEEN ev.start_date AND ev.end_date))
        GROUP BY 1`,
      [S, date, opts.schoolDaysOnly],
    );
    return rows.map((r) => ({
      Grade: r.grade,
      Present: r.present,
      Absent: r.absent,
      Late: r.late,
      Tenant: S,
    }));
  }
  if (spec.key === 'fee_dues') {
    const rows = await q<{
      student_id: string;
      title: string;
      status: string;
      face: string;
      paid: string;
    }>(
      h,
      `SELECT i.student_id::text, i.title, i.status, i.amount_cents::text AS face,
              COALESCE((SELECT SUM(p.amount_cents) FROM parent_fee_payments p
                         WHERE p.tenant_id = i.tenant_id AND p.invoice_id = i.id AND p.status = 'succeeded'), 0)::text AS paid
         FROM parent_fee_invoices i WHERE i.tenant_id = $1 AND i.status IN ('open', 'overdue')`,
      [S],
    );
    return rows
      .map((r) => ({
        Student: r.student_id,
        Invoice: r.title,
        Status: r.status,
        'Amount (cents)': opts.outstanding
          ? Math.max(0, Number(r.face) - Number(r.paid))
          : Number(r.face),
        Tenant: S,
      }))
      .filter((r) => !opts.outstanding || r['Amount (cents)'] > 0);
  }
  if (spec.key === 'enrolment_by_grade') {
    const rows = await q<{ grade: string; status: string; n: number }>(
      h,
      `SELECT COALESCE(g.name, e.grade_id::text) AS grade, e.status::text AS status, COUNT(*)::int AS n
         FROM enrollments e LEFT JOIN grades g ON g.id = e.grade_id
        WHERE e.tenant_id = $1 AND e.academic_period_id::text = $2 GROUP BY 1, 2`,
      [S, spec.filters?.['academicPeriodId'] ?? ''],
    );
    return rows.map((r) => ({ Grade: r.grade, Status: r.status, Headcount: r.n, Tenant: S }));
  }
  const rows = await q<Record<string, string>>(
    h,
    `SELECT x.code, x.name, r.student_id::text AS student, r.subject_id::text AS subject, r.score::text AS score,
            r.grade, r.passed::text AS passed,
            to_char(r.published_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS published
       FROM examination_academic_records r JOIN examinations x ON x.id = r.examination_id AND x.tenant_id = r.tenant_id
      WHERE r.tenant_id = $1`,
    [S],
  );
  void seed;
  return rows.map((r) => ({
    'Examination code': r['code'],
    Examination: r['name'],
    Student: r['student'],
    Subject: r['subject'],
    Marks: Number(r['score']),
    Grade: r['grade'],
    Result: r['passed'] === 'true' ? 'PASS' : 'FAIL',
    Published: r['published'],
    Tenant: S,
  }));
}

const numEq = (a: unknown, b: unknown) =>
  typeof a === 'number' || typeof b === 'number'
    ? Number(a) === Number(b)
    : String(a ?? '') === String(b ?? '');

async function generate(h: T13, spec: Spec, format: string) {
  const admin = staff(h, 'admin');
  const g = await raw(h, admin, '/api/v1/reports/generate', {
    method: 'POST',
    body: { reportKey: spec.key, format, ...(spec.filters ? { filters: spec.filters } : {}) },
  });
  if (g.status !== 201) return { g, d: null };
  const run = JSON.parse(g.text) as { downloadUrl?: string; artifactId?: string };
  const path = run.downloadUrl && run.downloadUrl.startsWith('/') ? run.downloadUrl : '';
  if (!path) return { g, d: null };
  const [p, qs] = path.split('?');
  const query = Object.fromEntries(new URLSearchParams(qs ?? ''));
  const d = await raw(h, admin, p!, { query });
  return { g, d };
}

export async function reconcileCatalogue(h: T13, seed: SeedResult): Promise<void> {
  const [period] = await q<{ id: string }>(
    h,
    `SELECT academic_period_id::text AS id FROM enrollments WHERE tenant_id = $1 GROUP BY 1 ORDER BY count(*) DESC LIMIT 1`,
    [S],
  );
  const specs = SPECS(seed).map((s) =>
    s.key === 'enrolment_by_grade' ? { ...s, filters: { academicPeriodId: period?.id ?? '' } } : s,
  );
  const evidence: Record<string, unknown> = {};
  for (const spec of specs) {
    const id = `report:catalogue:${spec.label}`;
    const expected = await expectedRows(h, spec, seed, { schoolDaysOnly: true, outstanding: true });
    const { g, d } = await generate(h, spec, 'csv');
    if (!d || d.status !== 200) {
      check(
        h,
        `${id}:csv:generated`,
        false,
        `generate -> ${brief(g)}; download -> ${d ? brief(d) : 'none'}`,
      );
      continue;
    }
    const csv = parseCsv(d.text);
    check(
      h,
      `${id}:csv:header`,
      csv.header.join('|') === spec.columns.join('|'),
      `header ${csv.header.join('|')}`,
    );
    const actual = csvObjects(csv);
    const keyed = (rows: Row[]) => occurrenceKeyed(rows, spec.keyOf, spec.columns);
    const byKey = (r: Row) => String(r['__key']);
    const diff = diffRows(keyed(expected), keyed(actual), byKey, spec.columns, numEq);
    let finding: Parameters<typeof check>[4] = 'unexpected';
    if (!diffOk(diff)) {
      // Diagnose: does the output equal the rows a known root cause predicts?
      const alt =
        spec.key === 'attendance_summary'
          ? await expectedRows(h, spec, seed, { schoolDaysOnly: false, outstanding: true })
          : spec.key === 'fee_dues'
            ? await expectedRows(h, spec, seed, { schoolDaysOnly: true, outstanding: false })
            : null;
      if (alt && diffOk(diffRows(keyed(alt), keyed(actual), byKey, spec.columns, numEq))) {
        finding =
          spec.key === 'fee_dues' ? 'catalogue-fee-dues-face' : 'catalogue-attendance-holidays';
      }
    }
    check(
      h,
      `${id}:csv:rows`,
      diffOk(diff),
      `${actual.length} rows vs ${expected.length} source rows; ${describeDiff(diff)}`,
      finding,
    );
    const foreign = actual.filter((r) => r['Tenant'] !== S).length;
    check(h, `${id}:csv:tenant-only`, foreign === 0, `${foreign} rows carry another tenant id`);
    evidence[spec.label] = { csvRows: actual.length, sourceRows: expected.length };

    // XLSX: same cells as the CSV, numeric columns typed as numbers.
    const x = await generate(h, spec, 'xlsx');
    if (!x.d || x.d.status !== 200) {
      check(h, `${id}:xlsx:cells`, false, `generate -> ${brief(x.g)}`);
    } else {
      const sheet = readXlsx(x.d.buf);
      const [head = [], ...body] = sheet;
      const asText = body.map((r) => r.map((c) => c.value));
      const csvText = csv.rows;
      const same =
        head.map((c) => c.value).join('|') === csv.header.join('|') &&
        asText.length === csvText.length &&
        JSON.stringify([...asText].map((r) => r.join('\u0001')).sort()) ===
          JSON.stringify([...csvText].map((r) => r.join('\u0001')).sort());
      check(
        h,
        `${id}:xlsx:cells`,
        same,
        `${asText.length} xlsx rows vs ${csvText.length} csv rows`,
      );
      if (spec.numeric.length && body.length > 0) {
        const idx = spec.numeric.map((n) => csv.header.indexOf(n));
        const typed = body.every((r) => idx.every((i) => r[i]?.type === 'number'));
        const sampleTypes = idx
          .map((i) => `${String(csv.header[i])}=${String(body[0]?.[i]?.type)}`)
          .join(', ');
        check(
          h,
          `${id}:xlsx:numeric-cells`,
          typed,
          `cell types of numeric columns: ${sampleTypes}`,
          'xlsx-numbers-as-text',
        );
      }
    }
    // PDF: text-level, every header label and every row's first cell drawn.
    const p = await generate(h, spec, 'pdf');
    if (!p.d || p.d.status !== 200) {
      check(h, `${id}:pdf:text`, false, `generate -> ${brief(p.g)}`);
    } else {
      const strings = pdfLiteralStrings(p.d.buf);
      const text = new Set(strings);
      const joined = strings.join('\n');
      const labelsOk = spec.columns.every((c) => joined.includes(c));
      const firstCol = csv.rows.map((r) => r[0] ?? '');
      const drawn = firstCol.filter((v) => text.has(v) || joined.includes(v)).length;
      const truncated = strings.filter((s) => s.endsWith('...')).length;
      check(
        h,
        `${id}:pdf:text`,
        labelsOk && drawn === firstCol.length,
        `text-level: labels ${labelsOk ? 'all drawn' : 'missing'}; ${drawn}/${firstCol.length} first-column values drawn; ${truncated} drawn strings end in '...'`,
        truncated > 0 ? 'pdf-truncates-cells' : 'unexpected',
      );
    }
  }
  if (!specs.some((s) => s.filters?.['date'])) {
    skip(
      h,
      'report:catalogue:attendance_summary@holiday:csv:rows',
      'no holiday was declared by the attendance seed',
    );
  }
  h.evidence['catalogue'] = evidence;
}
