/**
 * Statutory Group A (PR-A): POST /reports/statutory/generate + signed download,
 * reconciled row by row against SQL source rows with the decision h-j rules
 * recomputed in recompute.ts (no import of @proctira/backend-report).
 *
 * Cases (all must pass; none is pending, decision q):
 * - report:statutory:attendance-register:<class>:<month>:{grid,totals,pdf:text,xlsx:numeric-cells}
 * - report:statutory:tuition-certificate:<FY>:{rows,pdf:text,by-student:school}
 * - report:statutory:udise:{profile,facilities,staff-in-position,teaching-staff,
 *   enrolment-matrix,gaps-lists-missing,about-label}
 * - report:statutory:pm-poshan:<month>:{daily,monthly,mdcf-section-2,unconfigured-refused}
 * - report:statutory:<id>:{roles,tenant-only,audit-row} for every report, and
 *   :csv:labels for the CSV ones (label rows after the data, review B-1)
 */
import type { Principal } from '../../../foundation/index.js';
import {
  brief,
  CERT,
  check,
  principalFor,
  q,
  raw,
  S,
  skip,
  staff,
  TZ,
  type T13,
} from '../harness.js';
import { parseCsv, pdfLiteralStrings, readXlsxSheets, type XlsxCell } from '../parse.js';
import {
  expectedAttendanceRegister,
  expectedPoshanCounts,
  expectedPoshanRoll,
  expectedTuitionPaid,
  expectedUdiseEnrolment,
  expectedUdiseStaff,
  monthDays,
  nonSchoolDays,
  poshanStageOf,
  type TuitionInvoiceSource,
} from '../recompute.js';
import type { SeedResult, StatutorySeed } from '../seed-extra.js';

const UNVERIFIED = 'format unverified against official spec';
const NO_OFFICIAL = 'no official format prescribed';
const NEEDS_CA = 'needs CA verification';
/** CSV label rows the statutory writer appends after the data (`# <label>`). */
const isLabelRow = (r: readonly string[]) => (r[0] ?? '').startsWith('# ');
/** pdf-lite draws Latin-1 only; anything else is drawn as '?'. */
const latin1 = (t: string) => [...t].map((ch) => (ch.charCodeAt(0) > 0xff ? '?' : ch)).join('');

/** Certificate school text: name and UDISE code (custom_data.udise/udiseCode, else institutions.code). */
async function schoolLabel(h: T13, institutionId: string): Promise<string> {
  const [i] = await q<{ name: string; udise: string }>(
    h,
    `SELECT name, COALESCE(NULLIF(trim(custom_data->>'udise'), ''), NULLIF(trim(custom_data->>'udiseCode'), ''), code) AS udise
       FROM institutions WHERE tenant_id = $1 AND id = $2`,
    [S, institutionId],
  );
  return i ? `${i.name} (UDISE code ${i.udise})` : '';
}
const DCF_URL = 'https://www.edudel.nic.in/upload/upload_2025_26/437_46_dt_13052025/AnnexureA.pdf';
/** DCF Section 2 facility keys documented in docs/statutory/udise-plus-dcf.md. */
const FACILITY_KEYS = [
  'buildingStatus',
  'buildingType',
  'classrooms',
  'boundaryWall',
  'electricity',
  'toilets',
  'handWashing',
  'drinkingWater',
  'rainWaterHarvesting',
  'library',
  'landArea',
  'playground',
  'ramp',
  'specialEducator',
  'kitchenGarden',
  'computers',
];

export interface Generated {
  status: number;
  text: string;
  artifactId: string | null;
  download: { status: number; buf: Buffer; text: string } | null;
  downloadPath: string | null;
}

/** POST /reports/statutory/generate then the signed download (shared with statutory-cbse.ts). */
export async function generate(
  h: T13,
  p: Principal,
  reportKey: string,
  format: string,
  filters: Record<string, string>,
): Promise<Generated> {
  const g = await raw(h, p, '/api/v1/reports/statutory/generate', {
    method: 'POST',
    body: { reportKey, format, filters },
  });
  if (g.status !== 201) {
    return { status: g.status, text: g.text, artifactId: null, download: null, downloadPath: null };
  }
  const run = JSON.parse(g.text) as { downloadUrl?: string; artifactId?: string };
  const url = run.downloadUrl?.startsWith('/') ? run.downloadUrl : '';
  const [path, qs] = url.split('?');
  const d = path
    ? await raw(h, p, path, { query: Object.fromEntries(new URLSearchParams(qs ?? '')) })
    : null;
  return {
    status: g.status,
    text: g.text,
    artifactId: run.artifactId ?? null,
    download: d,
    downloadPath: url || null,
  };
}

const text = (c: XlsxCell | undefined) => c?.value ?? '';
const tuple = (cells: readonly unknown[]) => cells.map((c) => String(c ?? '')).join('\u0001');
/** A tuple as comma-separated text for case details. */
const show = (t: string) => t.split('\u0001').join(',');
const sameMultiset = (a: string[], b: string[]) =>
  a.length === b.length && JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
const num = (v: string) => (v === '' ? '' : String(Number(v)));

export function sheetObjects(rows: XlsxCell[][] | undefined): Array<Record<string, string>> {
  if (!rows || rows.length === 0) return [];
  const [head, ...body] = rows;
  const labels = head!.map((c) => c.value);
  return body.map((r) => Object.fromEntries(labels.map((l, i) => [l, text(r[i])])));
}

// ─── Attendance register ────────────────────────────────────────────────────

async function registerSource(h: T13, st: StatutorySeed) {
  const start = `${st.month}-01`;
  const end = monthDays(st.month).at(-1)!;
  const students = await q<{ id: string; name: string }>(
    h,
    `SELECT s.id::text, trim(concat_ws(' ', nullif(trim(s.first_name), ''), nullif(trim(s.last_name), ''))) AS name
       FROM students s
      WHERE s.tenant_id = $1 AND s.deleted_at IS NULL
        AND (s.id IN (SELECT e.student_id FROM enrollments e
                       WHERE e.tenant_id = $1 AND e.class_id = $2 AND e.enrolled_at <= $4::date
                         AND (e.exited_at IS NULL OR e.exited_at >= $3::date)
                         AND (e.status = 'ENROLLED' OR e.exited_at IS NOT NULL))
          OR s.id IN (SELECT a.student_id FROM student_attendance a
                       WHERE a.tenant_id = $1 AND a.class_id = $2 AND a.date BETWEEN $3::date AND $4::date
                         AND a.period_id IS NULL AND a.subject_id IS NULL))`,
    [S, st.classId, start, end],
  );
  const marks = await q<{ student_id: string; day: string; status: string }>(
    h,
    `SELECT student_id::text, date::text AS day, status FROM student_attendance
      WHERE tenant_id = $1 AND class_id = $2 AND date BETWEEN $3::date AND $4::date
        AND period_id IS NULL AND subject_id IS NULL ORDER BY updated_at, id`,
    [S, st.classId, start, end],
  );
  const events = await q<{ start: string; end: string }>(
    h,
    `SELECT start_date::text AS start, end_date::text AS "end" FROM academic_calendar_events
      WHERE tenant_id = $1 AND kind IN ('holiday', 'break')
        AND (institution_id IS NULL OR institution_id = $2) AND start_date <= $4::date AND end_date >= $3::date`,
    [S, st.institutionId, start, end],
  );
  const holidays = nonSchoolDays(events, start, end);
  return {
    students,
    expected: expectedAttendanceRegister(
      st.month,
      students,
      marks.map((m) => ({ studentId: m.student_id, day: m.day, status: m.status })),
      holidays,
    ),
  };
}

async function reconcileRegister(h: T13, st: StatutorySeed): Promise<string | null> {
  const id = `report:statutory:attendance-register:${st.classId}:${st.month}`;
  const principal = staff(h, 'principal');
  const filters = { classId: st.classId, month: st.month };
  const x = await generate(h, principal, 'attendance_register_monthly', 'xlsx', filters);
  if (x.download?.status !== 200) {
    check(h, `${id}:grid`, false, `generate ${x.status} ${x.text.slice(0, 200)}`);
    return null;
  }
  const sheets = readXlsxSheets(x.download.buf);
  const reg = sheets.get('Register') ?? [];
  const head = (reg[0] ?? []).map((c) => c.value);
  const days = monthDays(st.month);
  const dayLabels = days.map((d) => String(Number(d.slice(8))));
  const { students, expected } = await registerSource(h, st);
  const expGrid = students.map((s) =>
    tuple([s.name, ...days.map((d) => expected.cells.get(s.id)!.get(d))]),
  );
  const actGrid = reg
    .slice(1)
    .map((r) => tuple([text(r[3]), ...dayLabels.map((_, i) => text(r[4 + i]))]));
  check(
    h,
    `${id}:grid`,
    head.slice(4, 4 + days.length).join('|') === dayLabels.join('|') &&
      sameMultiset(expGrid, actGrid),
    `${actGrid.length} register rows vs ${expGrid.length} source students, ${days.length} day columns`,
  );
  const t = (s: { id: string }) => expected.totals.get(s.id)!;
  const expTotals = students.map((s) =>
    tuple([s.name, t(s).present, t(s).absent, t(s).excused, t(s).marked, t(s).pct]),
  );
  const base = 4 + days.length;
  const actTotals = reg
    .slice(1)
    .map((r) => tuple([text(r[3]), ...[0, 1, 2, 3, 4].map((k) => num(text(r[base + k])))]));
  check(
    h,
    `${id}:totals`,
    sameMultiset(expTotals, actTotals),
    `${actTotals.length} total rows compared`,
  );
  const numericOk = reg
    .slice(1)
    .every((r) => [0, 1, 2, 3].every((k) => r[base + k]?.type === 'number'));
  check(
    h,
    `${id}:xlsx:numeric-cells`,
    reg.length > 1 && numericOk,
    `present/absent/excused/days-marked typed as numbers in ${reg.length - 1} rows`,
  );
  const p = await generate(h, principal, 'attendance_register_monthly', 'pdf', filters);
  if (p.download?.status !== 200) {
    check(h, `${id}:pdf:text`, false, `generate ${p.status} ${p.text.slice(0, 200)}`);
  } else {
    const strings = pdfLiteralStrings(p.download.buf);
    const drawnSet = new Set(strings);
    const joined = strings.join('\n');
    const labelsOk = ['S.No', 'Admission no', 'Student name', 'Present', 'Attendance %'].every(
      (l) => joined.includes(l),
    );
    // First column (S.No) is drawn whole; a name may wrap inside its cell, so each word is drawn.
    const serials = students.filter((_, i) => drawnSet.has(String(i + 1))).length;
    const words = (n: string) => n.split(/\s+/).filter(Boolean);
    const named = students.filter((s) => words(s.name).every((w) => joined.includes(w))).length;
    check(
      h,
      `${id}:pdf:text`,
      labelsOk &&
        serials === students.length &&
        named === students.length &&
        drawnSet.has(UNVERIFIED),
      `labels ${labelsOk ? 'drawn' : 'missing'}; ${serials}/${students.length} S.No drawn; ${named}/${students.length} names drawn; label line ${drawnSet.has(UNVERIFIED)}`,
    );
  }
  h.evidence['statutory-register'] = { rows: actGrid.length, sourceStudents: students.length };
  return x.artifactId;
}

// ─── Tuition certificate ────────────────────────────────────────────────────

async function reconcileTuition(h: T13, st: StatutorySeed): Promise<string | null> {
  const id = `report:statutory:tuition-certificate:${st.financialYear}`;
  const accountant = staff(h, 'accountant');
  const filters = { financialYear: st.financialYear, institutionId: st.institutionId };
  const c = await generate(h, accountant, 'tuition_fee_certificate', 'csv', filters);
  if (c.download?.status !== 200) {
    check(h, `${id}:rows`, false, `generate ${c.status} ${c.text.slice(0, 200)}`);
    return null;
  }
  const scope = await q<{ id: string; name: string }>(
    h,
    `SELECT s.id::text, trim(concat_ws(' ', nullif(trim(s.first_name), ''), nullif(trim(s.last_name), ''))) AS name
       FROM students s WHERE s.tenant_id = $1 AND s.deleted_at IS NULL
        AND s.id IN (SELECT student_id FROM enrollments WHERE tenant_id = $1 AND institution_id = $2)`,
    [S, st.institutionId],
  );
  const ids = scope.map((s) => s.id);
  const invoices = await q<{
    id: string;
    student_id: string;
    title: string;
    structure_cents: number | null;
  }>(
    h,
    `SELECT i.id::text, i.student_id::text, i.title,
            CASE WHEN i.structure_id IS NULL THEN NULL ELSE COALESCE(fs.amount_cents, 0) END AS structure_cents
       FROM parent_fee_invoices i LEFT JOIN fee_structures fs ON fs.id = i.structure_id AND fs.tenant_id = i.tenant_id
      WHERE i.tenant_id = $1 AND i.student_id = ANY($2::uuid[])`,
    [S, ids],
  );
  const invIds = invoices.map((i) => i.id);
  const comps = await q<{ invoice_id: string; name: string; cents: number }>(
    h,
    `SELECT i.id::text AS invoice_id, fc.name, fc.amount_cents AS cents
       FROM parent_fee_invoices i JOIN fee_structure_components fc ON fc.structure_id = i.structure_id AND fc.tenant_id = i.tenant_id
      WHERE i.tenant_id = $1 AND i.id = ANY($2::uuid[])`,
    [S, invIds],
  );
  const pays = await q<{ invoice_id: string; cents: number; status: string; paid_at: Date }>(
    h,
    `SELECT invoice_id::text, amount_cents AS cents, status, COALESCE(paid_at, created_at) AS paid_at
       FROM parent_fee_payments WHERE tenant_id = $1 AND invoice_id = ANY($2::uuid[])`,
    [S, invIds],
  );
  const refunds = await q<{ invoice_id: string; cents: number; status: string; created_at: Date }>(
    h,
    `SELECT invoice_id::text, amount_cents AS cents, status, created_at FROM fee_refunds
      WHERE tenant_id = $1 AND invoice_id = ANY($2::uuid[])`,
    [S, invIds],
  );
  const sources: TuitionInvoiceSource[] = invoices.map((i) => ({
    studentId: i.student_id,
    title: i.title,
    structureCents: i.structure_cents === null ? null : Number(i.structure_cents),
    components: comps
      .filter((x) => x.invoice_id === i.id)
      .map((x) => ({ name: x.name, cents: Number(x.cents) })),
    payments: pays
      .filter((x) => x.invoice_id === i.id)
      .map((x) => ({ cents: Number(x.cents), status: x.status, paidAt: new Date(x.paid_at) })),
    refunds: refunds
      .filter((x) => x.invoice_id === i.id)
      .map((x) => ({
        cents: Number(x.cents),
        status: x.status,
        createdAt: new Date(x.created_at),
      })),
  }));
  const expected = expectedTuitionPaid(sources, st.financialYear, TZ);
  const school = await schoolLabel(h, st.institutionId);
  const csv = parseCsv(c.download.text);
  const col = (l: string) => csv.header.indexOf(l);
  const actual = csv.rows
    .filter((r) => !isLabelRow(r))
    .map((r) =>
      tuple([
        r[col('Student ID')],
        r[col('Tuition paid (Rs)')],
        r[col('Receipts counted')],
        r[col('Financial year')],
        r[col('School')],
      ]),
    );
  // With the school filter every certificate names that school.
  const exp = [...expected.entries()].map(([sid, e]) =>
    tuple([sid, e.rupees, e.receipts, st.financialYear, school]),
  );
  check(
    h,
    `${id}:rows`,
    sameMultiset(exp, actual) && st.feeStudents.every((s) => expected.has(s)),
    `${actual.length} certificate rows vs ${exp.length} recomputed; seeded fee students present: ${st.feeStudents.filter((s) => expected.has(s)).length}/${st.feeStudents.length}`,
  );
  const p = await generate(h, accountant, 'tuition_fee_certificate', 'pdf', filters);
  if (p.download?.status !== 200) {
    check(h, `${id}:pdf:text`, false, `generate ${p.status} ${p.text.slice(0, 200)}`);
  } else {
    const joined = pdfLiteralStrings(p.download.buf).join('\n');
    const names = scope.filter((s) => expected.has(s.id)).map((s) => s.name);
    const drawn = names.filter((n) => joined.includes(n)).length;
    check(
      h,
      `${id}:pdf:text`,
      drawn === names.length &&
        joined.includes(NEEDS_CA) &&
        joined.includes('Tuition fee certificate'),
      `${drawn}/${names.length} names drawn; CA label ${joined.includes(NEEDS_CA)}`,
    );
  }
  await reconcileTuitionByStudent(h, st, id);
  h.evidence['statutory-tuition'] = { rows: actual.length, recomputed: exp.length };
  return c.artifactId;
}

/**
 * Review B-4/F-6: generated by student id alone (the accounts-office path, no
 * school filter), the certificate names the school and class of the student's
 * enrollment that overlaps the FY, in the CSV and on the PDF page.
 */
async function reconcileTuitionByStudent(h: T13, st: StatutorySeed, id: string): Promise<void> {
  const accountant = staff(h, 'accountant');
  const studentId = st.feeStudents[0];
  if (!studentId) {
    skip(h, `${id}:by-student:school`, 'no fee student seeded');
    return;
  }
  const fyStart = `${st.financialYear.slice(0, 4)}-04-01`;
  const fyEnd = `${Number(st.financialYear.slice(0, 4)) + 1}-03-31`;
  const [e] = await q<{ institution_id: string; grade: string; class: string | null }>(
    h,
    `SELECT e.institution_id::text, g.name AS grade, c.name AS class
       FROM enrollments e JOIN grades g ON g.id = e.grade_id AND g.tenant_id = e.tenant_id
       LEFT JOIN classes c ON c.id = e.class_id AND c.tenant_id = e.tenant_id
      WHERE e.tenant_id = $1 AND e.student_id = $2
      ORDER BY (e.enrolled_at <= $4::date AND (e.exited_at IS NULL OR e.exited_at >= $3::date)) DESC,
               e.enrolled_at DESC, e.created_at DESC
      LIMIT 1`,
    [S, studentId, fyStart, fyEnd],
  );
  const school = e ? await schoolLabel(h, e.institution_id) : '';
  const klass = e ? [e.grade, e.class].filter(Boolean).join(' / ') : '';
  const filters = { financialYear: st.financialYear, studentId };
  const c = await generate(h, accountant, 'tuition_fee_certificate', 'csv', filters);
  const p = await generate(h, accountant, 'tuition_fee_certificate', 'pdf', filters);
  if (c.download?.status !== 200 || p.download?.status !== 200) {
    check(h, `${id}:by-student:school`, false, `generate csv ${c.status}, pdf ${p.status}`);
    return;
  }
  const csv = parseCsv(c.download.text);
  const rows = csv.rows.filter((r) => !isLabelRow(r));
  const cell = (r: string[] | undefined, l: string) => r?.[csv.header.indexOf(l)] ?? '';
  const joined = pdfLiteralStrings(p.download.buf).join('\n');
  const ok =
    school !== '' &&
    rows.length === 1 &&
    cell(rows[0], 'School') === school &&
    cell(rows[0], 'Class') === klass &&
    joined.includes(latin1(school)) &&
    joined.includes(klass);
  check(
    h,
    `${id}:by-student:school`,
    ok,
    `CSV school '${cell(rows[0], 'School')}' class '${cell(rows[0], 'Class')}' vs '${school}' / '${klass}'; PDF names the school ${joined.includes(latin1(school))}`,
  );
}

// ─── UDISE+ DCF ─────────────────────────────────────────────────────────────

async function reconcileUdise(h: T13, st: StatutorySeed): Promise<string | null> {
  const id = 'report:statutory:udise';
  const principal = staff(h, 'principal');
  const x = await generate(h, principal, 'udise_plus_dcf', 'xlsx', {
    institutionId: st.institutionId,
    academicPeriodId: st.periodId,
  });
  if (x.download?.status !== 200) {
    check(h, `${id}:profile`, false, `generate ${x.status} ${x.text.slice(0, 200)}`);
    return null;
  }
  const sheets = readXlsxSheets(x.download.buf);
  const [inst] = await q<{
    code: string;
    name: string;
    udise: string | null;
    cd: Record<string, unknown> | null;
  }>(
    h,
    `SELECT code, name, custom_data->>'udise' AS udise, custom_data AS cd FROM institutions WHERE tenant_id = $1 AND id = $2`,
    [S, st.institutionId],
  );
  const profile: Record<string, string> = Object.fromEntries(
    sheetObjects(sheets.get('1A School profile')).map((r): [string, string] => [
      r['DCF ref'] ?? '',
      r['Value'] ?? '',
    ]),
  );
  const enrolled = await q<{
    grade: string;
    grade_order: number;
    gender: string | null;
    category: string | null;
    cwsn: string | null;
  }>(
    h,
    `SELECT DISTINCT ON (e.student_id) g.name AS grade, g."order" AS grade_order, s.gender,
            COALESCE(s.custom_data->>'category', s.custom_data->>'socialCategory') AS category,
            COALESCE(NULLIF(trim(s.custom_data->>'cwsn'), ''), NULLIF(trim(s.custom_data->>'disabilityType'), '')) AS cwsn
       FROM enrollments e JOIN students s ON s.id = e.student_id AND s.tenant_id = e.tenant_id
       JOIN grades g ON g.id = e.grade_id AND g.tenant_id = e.tenant_id
      WHERE e.tenant_id = $1 AND e.institution_id = $2 AND e.academic_period_id = $3
        AND e.status = 'ENROLLED' AND s.deleted_at IS NULL
      ORDER BY e.student_id, e.enrolled_at DESC, e.created_at DESC`,
    [S, st.institutionId, st.periodId],
  );
  // 1A: code and name, the session (1.22) and the lowest/highest class (1.17(a)).
  const [period] = await q<{ name: string; start: string; end: string }>(
    h,
    `SELECT name, start_date::text AS start, end_date::text AS "end" FROM academic_periods WHERE tenant_id = $1 AND id = $2`,
    [S, st.periodId],
  );
  const dmy = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
  const byOrder = [...enrolled].sort(
    (a, b) => Number(a.grade_order) - Number(b.grade_order) || a.grade.localeCompare(b.grade),
  );
  const range = byOrder.length ? `${byOrder[0]!.grade} to ${byOrder.at(-1)!.grade}` : undefined;
  const session = period ? `${dmy(period.start)} to ${dmy(period.end)} (${period.name})` : '';
  check(
    h,
    `${id}:profile`,
    profile['UDISE Code'] === (inst?.udise || inst?.code) &&
      profile['1.1'] === inst?.name.toUpperCase() &&
      profile['1.22'] === session &&
      profile['1.17(a)'] === range,
    `UDISE ${profile['UDISE Code'] ?? ''} vs ${inst?.udise || inst?.code || ''}; name ${profile['1.1'] ?? ''}; 1.22 '${profile['1.22'] ?? ''}' vs '${session}'; 1.17(a) '${profile['1.17(a)'] ?? ''}' vs '${range ?? ''}'`,
  );

  // 2 Facilities: every non-blank scalar under custom_data.udiseFacilities, by source key.
  const facilitySource = (inst?.cd?.['udiseFacilities'] ?? {}) as Record<string, unknown>;
  const scalar = (v: unknown): string | null =>
    typeof v === 'string'
      ? v.trim() || null
      : typeof v === 'number' && Number.isFinite(v)
        ? String(v)
        : typeof v === 'boolean'
          ? v
            ? 'Yes'
            : 'No'
          : null;
  const expFacilities = Object.entries(facilitySource)
    .filter(([, v]) => scalar(v) !== null)
    .map(([k, v]) => tuple([`custom_data.udiseFacilities.${k}`, scalar(v)]));
  const facilityRows = sheetObjects(sheets.get('2 Facilities'));
  const actFacilities = facilityRows.map((r) => tuple([r['Source in ProctiraERP'], r['Value']]));
  const otherRef = facilityRows.filter((r) => r['DCF ref'] === '2 (other)').length;
  const otherExp = Object.keys(facilitySource).filter(
    (k) => !FACILITY_KEYS.includes(k) && scalar(facilitySource[k]) !== null,
  ).length;
  check(
    h,
    `${id}:facilities`,
    expFacilities.length > 0 && sameMultiset(expFacilities, actFacilities) && otherRef === otherExp,
    `${actFacilities.length} facility rows vs ${expFacilities.length} recorded values; '2 (other)' ${otherRef}/${otherExp}`,
  );

  // 3.1 / 3.3: staff with an active assignment to the school today.
  const staffRows = await q<{
    first_name: string | null;
    last_name: string | null;
    dob: string | null;
    gender: string | null;
    position: string | null;
    qualification: string | null;
  }>(
    h,
    `SELECT st.first_name, st.last_name, st.date_of_birth::text AS dob, st.custom_data->>'gender' AS gender,
            st.custom_data->'__profile'->>'position' AS position,
            (SELECT q.degree FROM staff_qualifications q WHERE q.tenant_id = st.tenant_id AND q.staff_id = st.id
              ORDER BY q.year DESC NULLS LAST, q.created_at DESC LIMIT 1) AS qualification
       FROM staff st
      WHERE st.tenant_id = $1 AND st.deleted_at IS NULL AND st.offboarded_at IS NULL
        AND COALESCE(st.custom_data->'__profile'->>'status', 'ACTIVE') <> 'INACTIVE'
        AND EXISTS (SELECT 1 FROM staff_assignments a
                     WHERE a.tenant_id = st.tenant_id AND a.staff_id = st.id AND a.institution_id = $2
                       AND a.status = 'ACTIVE' AND (a.end_date IS NULL OR a.end_date >= CURRENT_DATE))`,
    [S, st.institutionId],
  );
  const staffExp = expectedUdiseStaff(
    staffRows.map((r) => ({
      firstName: r.first_name,
      lastName: r.last_name,
      dob: r.dob,
      gender: r.gender,
      position: r.position,
      qualification: r.qualification,
    })),
  );
  const expCounts = (['Teaching', 'Non-teaching'] as const).map((t) => {
    const c = staffExp.counts[t];
    return tuple([t, c['Male'], c['Female'], c['Transgender'], c['Not recorded'], c['Total']]);
  });
  const actCounts = sheetObjects(sheets.get('3.1 Staff in position')).map((r) =>
    tuple([
      r['Staff in position'],
      r['Male'],
      r['Female'],
      r['Transgender'],
      r['Gender not recorded'],
      r['Total'],
    ]),
  );
  // The seed records staff gender, so at least one bucket other than "not recorded" is filled.
  const gendered = (['Teaching', 'Non-teaching'] as const).reduce(
    (n, t) => n + staffExp.counts[t]['Total']! - staffExp.counts[t]['Not recorded']!,
    0,
  );
  check(
    h,
    `${id}:staff-in-position`,
    sameMultiset(expCounts, actCounts) && gendered > 0,
    `${actCounts.map(show).join(' ; ')} vs ${expCounts.map(show).join(' ; ')} (${staffRows.length} staff)`,
  );
  const expTeachers = staffExp.teachers.map((t) =>
    tuple([t.name, t.gender, t.dob, t.position, t.qualification]),
  );
  const teacherRows = sheetObjects(sheets.get('3.3 Teaching staff'));
  const actTeachers = teacherRows.map((r) =>
    tuple([
      r['Name (3.3.1)'],
      r['Gender (3.3.2)'],
      r['Date of birth (3.3.3)'],
      r['Position'],
      r['Highest qualification (3.3.6)'],
    ]),
  );
  const serialsOk = teacherRows.every((r, i) => num(r['S.No'] ?? '') === String(i + 1));
  check(
    h,
    `${id}:teaching-staff`,
    sameMultiset(expTeachers, actTeachers) &&
      serialsOk &&
      staffExp.teachers.some((t) => t.gender !== 'Not recorded'),
    `${actTeachers.length} teacher rows vs ${expTeachers.length} recomputed; S.No 1..n ${serialsOk}`,
  );

  // 4: class x social category x gender, CWSN and total.
  const matrix = expectedUdiseEnrolment(enrolled);
  const exp = [...matrix.entries()].map(([k, v]) =>
    tuple([
      ...k.split('|'),
      v['Boys'],
      v['Girls'],
      v['Transgender'],
      v['Not recorded'],
      v['CWSN'],
      v['Total'],
    ]),
  );
  const act = sheetObjects(sheets.get('4 Enrolment summary')).map((r) =>
    tuple([
      r['Class'],
      r['Social category (4.1.13)'],
      r['Boys'],
      r['Girls'],
      r['Transgender'],
      r['Gender not recorded'],
      r['CWSN (4.1.17)'],
      r['Total'],
    ]),
  );
  const cwsn = [...matrix.values()].reduce((n, v) => n + v['CWSN']!, 0);
  check(
    h,
    `${id}:enrolment-matrix`,
    sameMultiset(exp, act) && cwsn > 0,
    `${act.length} rows vs ${exp.length} recomputed (${enrolled.length} students, ${cwsn} CWSN)`,
  );
  const gaps = sheetObjects(sheets.get('Export gaps'));
  const cd = inst?.cd ?? {};
  const facilities = (cd['udiseFacilities'] ?? {}) as Record<string, unknown>;
  const missingFacilities = FACILITY_KEYS.filter(
    (k) => facilities[k] === undefined || facilities[k] === '',
  );
  const missingProfile = [
    'pinCode',
    'district',
    'block',
    'locationType',
    'schoolType',
    'cbseAffiliationNo',
  ].filter((k) => cd[k] === undefined || cd[k] === '');
  const captured = gaps.map((g) => g['Where to capture it'] ?? '').join('\n');
  const sections = new Set(gaps.map((g) => g['Section']));
  const unlisted = [
    ...missingFacilities.filter((k) => !captured.includes(`udiseFacilities.${k}'`)),
    ...missingProfile.filter((k) => !captured.includes(`'${k}'`)),
    ...['1B', '1C', '1D', '4', '5'].filter((s) => !sections.has(s)),
  ];
  check(
    h,
    `${id}:gaps-lists-missing`,
    unlisted.length === 0,
    `${gaps.length} gap rows; not listed: ${unlisted.join(', ') || 'none'}`,
  );
  const about = (sheets.get('About') ?? [])
    .flat()
    .map((c) => c.value)
    .join('\n');
  check(
    h,
    `${id}:about-label`,
    about.includes(UNVERIFIED) && about.includes(DCF_URL),
    `About sheet label ${about.includes(UNVERIFIED)}, DCF URL ${about.includes(DCF_URL)}`,
  );
  h.evidence['statutory-udise'] = { enrolmentRows: act.length, gapRows: gaps.length };
  return x.artifactId;
}

// ─── PM POSHAN ──────────────────────────────────────────────────────────────

async function reconcilePoshan(h: T13, st: StatutorySeed): Promise<string | null> {
  const id = `report:statutory:pm-poshan:${st.month}`;
  const principal = staff(h, 'principal');
  const x = await generate(h, principal, 'pm_poshan_meal_counts', 'xlsx', {
    institutionId: st.institutionId,
    month: st.month,
  });
  if (x.download?.status !== 200) {
    check(h, `${id}:daily`, false, `generate ${x.status} ${x.text.slice(0, 200)}`);
    return null;
  }
  const start = `${st.month}-01`;
  const end = monthDays(st.month).at(-1)!;
  const classes = await q<{ id: string; label: string; code: string; grade: string }>(
    h,
    `SELECT c.id::text, g.name || ' / ' || c.name AS label, g.code, g.name AS grade
       FROM classes c JOIN grades g ON g.id = c.grade_id AND g.tenant_id = c.tenant_id
       JOIN academic_periods ap ON ap.id = c.academic_period_id AND ap.tenant_id = c.tenant_id
      WHERE c.tenant_id = $1 AND c.institution_id = $2 AND c.deleted_at IS NULL AND g.code = ANY($3::text[])
        AND ap.start_date <= $5::date AND ap.end_date >= $4::date`,
    [S, st.institutionId, st.eligibleGradeCodes, start, end],
  );
  const enrolments = await q<{
    class_id: string;
    student_id: string;
    enrolled_at: string;
    exited_at: string | null;
    status: string;
  }>(
    h,
    `SELECT e.class_id::text, e.student_id::text, e.enrolled_at::text, e.exited_at::text, e.status::text
       FROM enrollments e JOIN students s ON s.id = e.student_id AND s.tenant_id = e.tenant_id
      WHERE e.tenant_id = $1 AND e.class_id = ANY($2::uuid[]) AND s.deleted_at IS NULL`,
    [S, classes.map((c) => c.id)],
  );
  const marks = await q<{ class_id: string; day: string; status: string }>(
    h,
    `SELECT class_id::text, date::text AS day, status FROM student_attendance
      WHERE tenant_id = $1 AND class_id = ANY($2::uuid[]) AND date BETWEEN $3::date AND $4::date
        AND period_id IS NULL AND subject_id IS NULL`,
    [S, classes.map((c) => c.id), start, end],
  );
  const events = await q<{ start: string; end: string }>(
    h,
    `SELECT start_date::text AS start, end_date::text AS "end" FROM academic_calendar_events
      WHERE tenant_id = $1 AND kind IN ('holiday', 'break')
        AND (institution_id IS NULL OR institution_id = $2) AND start_date <= $4::date AND end_date >= $3::date`,
    [S, st.institutionId, start, end],
  );
  const exp = expectedPoshanCounts(
    st.month,
    classes.map((c) => c.id),
    marks.map((m) => ({ classId: m.class_id, day: m.day, status: m.status })),
    nonSchoolDays(events, start, end),
  );
  const roll = expectedPoshanRoll(
    st.month,
    enrolments.map((e) => ({
      classId: e.class_id,
      studentId: e.student_id,
      enrolledAt: e.enrolled_at,
      exitedAt: e.exited_at,
      status: e.status,
    })),
    exp.schoolDays,
  );
  const sheets = readXlsxSheets(x.download.buf);
  const label = new Map(classes.map((c) => [c.id, c.label]));
  const stage = new Map(classes.map((c) => [c.id, poshanStageOf(c.code, c.grade)]));
  const expDaily = exp.schoolDays.flatMap((d) =>
    classes.map((c) => {
      const e = exp.daily.get(`${d}|${c.id}`);
      return tuple([
        d,
        label.get(c.id),
        stage.get(c.id),
        roll.onDay.get(`${d}|${c.id}`) ?? 0,
        e?.present ?? 0,
        e?.marked ?? 0,
      ]);
    }),
  );
  const actDaily = sheetObjects(sheets.get('Daily')).map((r) =>
    tuple([r['Date'], r['Class'], r['Stage (MDCF)'], r['Enrolled'], r['Present'], r['Marked']]),
  );
  const gradesSeen = new Set(classes.map((c) => c.code)).size;
  check(
    h,
    `${id}:daily`,
    sameMultiset(expDaily, actDaily) && gradesSeen === st.eligibleGradeCodes.length,
    `${actDaily.length} daily rows vs ${expDaily.length} recomputed; ${classes.length} classes in ${gradesSeen}/${st.eligibleGradeCodes.length} eligible grades`,
  );
  const average = (presentDays: number) =>
    exp.schoolDays.length ? Math.round((presentDays / exp.schoolDays.length) * 10) / 10 : 0;
  const expMonthly = classes.map((c) => {
    const m = exp.monthly.get(c.id)!;
    return tuple([
      label.get(c.id),
      stage.get(c.id),
      roll.inMonth.get(c.id) ?? 0,
      exp.schoolDays.length,
      m.daysMarked,
      m.presentDays,
      average(m.presentDays),
    ]);
  });
  const actMonthly = sheetObjects(sheets.get('Monthly')).map((r) =>
    tuple([
      r['Class'],
      r['Stage (MDCF)'],
      r['Enrolment during the month'],
      r['School days'],
      r['Days marked'],
      r['Student-days present'],
      num(r['Average present per school day'] ?? ''),
    ]),
  );
  check(
    h,
    `${id}:monthly`,
    sameMultiset(expMonthly, actMonthly),
    `${actMonthly.length} monthly rows vs ${expMonthly.length}`,
  );
  // MDCF section 2 by stage: enrolment, school days with a mark in the stage, student-days present.
  const STAGES = ['Bal Vatika', 'Primary', 'Upper Primary'] as const;
  const inStage = (s: string) => classes.filter((c) => stage.get(c.id) === s);
  const mdcfExp = [
    tuple([
      'Enrolment during the month',
      ...STAGES.map((s) => inStage(s).reduce((n, c) => n + (roll.inMonth.get(c.id) ?? 0), 0)),
    ]),
    tuple([
      'Number of school days during month',
      ...STAGES.map(
        (s) =>
          exp.schoolDays.filter((d) => inStage(s).some((c) => exp.daily.has(`${d}|${c.id}`)))
            .length,
      ),
    ]),
    tuple([
      'Student-days present (not meals served)',
      ...STAGES.map((s) => inStage(s).reduce((n, c) => n + exp.monthly.get(c.id)!.presentDays, 0)),
    ]),
    tuple(['Actual number of days Mid Day Meal served', 'not held', 'not held', 'not held']),
    tuple(['Total meals served during the month', 'not held', 'not held', 'not held']),
  ];
  const mdcfAct = sheetObjects(sheets.get('MDCF section 2')).map((r) =>
    tuple([r['MDCF 2. Meals availed status'], ...STAGES.map((s) => r[s])]),
  );
  const stagesUsed = new Set(classes.map((c) => stage.get(c.id))).size;
  check(
    h,
    `${id}:mdcf-section-2`,
    sameMultiset(mdcfExp, mdcfAct),
    `${mdcfAct.length} MDCF rows vs ${mdcfExp.length}; ${stagesUsed} stage(s) among eligible classes`,
  );

  if (!st.unconfiguredInstitutionId) {
    skip(h, `${id}:unconfigured-refused`, 'no second Sunrise school');
  } else {
    const count = async () =>
      Number(
        (
          await q<{ n: string }>(
            h,
            `SELECT count(*)::text AS n FROM report_runs WHERE tenant_id = $1 AND report_key = 'pm_poshan_meal_counts'`,
            [S],
          )
        )[0]?.n ?? 0,
      );
    const before = await count();
    const r = await raw(h, principal, '/api/v1/reports/statutory/generate', {
      method: 'POST',
      body: {
        reportKey: 'pm_poshan_meal_counts',
        format: 'xlsx',
        filters: { institutionId: st.unconfiguredInstitutionId, month: st.month },
      },
    });
    const after = await count();
    check(
      h,
      `${id}:unconfigured-refused`,
      r.status === 400 && /eligible classes not configured/.test(r.text) && after === before,
      `${brief(r)}; runs ${before} -> ${after}`,
    );
  }
  h.evidence['statutory-pm-poshan'] = {
    dailyRows: actDaily.length,
    schoolDays: exp.schoolDays.length,
    eligibleGradeCodes: st.eligibleGradeCodes,
    classes: classes.length,
    stages: stagesUsed,
  };
  return x.artifactId;
}

// ─── Roles, tenant isolation, audit (every report) ──────────────────────────

interface KeySpec {
  key: string;
  id: string;
  format: string;
  filters: Record<string, string>;
  accountant: boolean;
  /** Labels the output must carry (CSV: `# <label>` rows after the data). */
  labels: string[];
}

async function reconcileAccess(h: T13, spec: KeySpec, artifactId: string | null): Promise<void> {
  const base = `report:statutory:${spec.id}`;
  const statuses: string[] = [];
  let ok = true;
  for (const [role, expected] of [
    ['teacher', 403],
    ['guardian', 403],
    ['accountant', spec.accountant ? 201 : 403],
    ['principal', 201],
  ] as const) {
    const r = await raw(h, staff(h, role), '/api/v1/reports/statutory/generate', {
      method: 'POST',
      body: { reportKey: spec.key, format: spec.format, filters: spec.filters },
    });
    statuses.push(`${role} ${r.status}`);
    if (r.status !== expected) ok = false;
  }
  check(h, `${base}:roles`, ok, statuses.join(', '));

  const owner = staff(h, spec.accountant ? 'accountant' : 'principal');
  const g = await generate(h, owner, spec.key, spec.format, spec.filters);
  if (spec.format === 'csv') {
    const csv = g.download?.status === 200 ? parseCsv(g.download.text) : null;
    const rows = csv?.rows ?? [];
    const firstLabel = rows.findIndex(isLabelRow);
    const tail = firstLabel < 0 ? [] : rows.slice(firstLabel);
    const labels = tail.map((r) => (r[0] ?? '').slice(2));
    const padded = tail.every(
      (r) => r.length === csv!.header.length && r.slice(1).every((v) => v === ''),
    );
    check(
      h,
      `${base}:csv:labels`,
      csv !== null &&
        firstLabel > 0 &&
        tail.every(isLabelRow) &&
        padded &&
        JSON.stringify(labels) === JSON.stringify(spec.labels),
      `${rows.length} CSV rows; label rows after ${firstLabel} data rows: ${JSON.stringify(labels)} vs ${JSON.stringify(spec.labels)}; padded ${padded}`,
    );
  }
  if (!g.downloadPath) {
    check(h, `${base}:tenant-only`, false, `generate ${g.status} ${g.text.slice(0, 160)}`);
  } else {
    const [path, qs] = g.downloadPath.split('?');
    const other = await raw(h, principalFor(CERT, 'principal'), path!, {
      query: Object.fromEntries(new URLSearchParams(qs ?? '')),
    });
    check(
      h,
      `${base}:tenant-only`,
      other.status === 403 && g.download?.status === 200,
      `owner download ${g.download?.status ?? 'none'}; cert-tenant principal ${other.status}`,
    );
  }

  const artifact = artifactId ?? g.artifactId;
  if (!artifact) {
    check(h, `${base}:audit-row`, false, 'no artifact to look up');
    return;
  }
  const rows = await q<{ metadata: Record<string, unknown> | null; body: string }>(
    h,
    `SELECT metadata, (coalesce(before_values::text, '') || coalesce(after_values::text, '') || coalesce(metadata::text, '')) AS body
       FROM audit_log_entries WHERE tenant_id = $1 AND entity_type = 'report_artifact' AND entity_id = $2`,
    [S, artifact],
  );
  const names = (
    await q<{ first_name: string }>(
      h,
      `SELECT DISTINCT first_name FROM students WHERE tenant_id = $1 AND length(first_name) >= 4 LIMIT 200`,
      [S],
    )
  ).map((r) => r.first_name);
  const keyed = rows.filter((r) => r.metadata?.['reportKey'] === spec.key).length;
  const leaked = rows.filter((r) => names.some((n) => r.body.includes(`"${n}`))).length;
  check(
    h,
    `${base}:audit-row`,
    keyed > 0 && leaked === 0,
    `${rows.length} audit rows for the artifact, ${keyed} with reportKey ${spec.key}, ${leaked} holding a student name`,
  );
}

export async function reconcileStatutoryGroupA(h: T13, seed: SeedResult): Promise<void> {
  const st = seed.statutory;
  if (!st) {
    skip(h, 'report:statutory:attendance-register:grid', 'statutory seed did not run');
    return;
  }
  const artifacts = {
    register: await reconcileRegister(h, st),
    tuition: await reconcileTuition(h, st),
    udise: await reconcileUdise(h, st),
    poshan: await reconcilePoshan(h, st),
  };
  const specs: Array<KeySpec & { artifact: string | null }> = [
    {
      key: 'attendance_register_monthly',
      id: 'attendance-register',
      format: 'csv',
      filters: { classId: st.classId, month: st.month },
      accountant: false,
      labels: [UNVERIFIED],
      artifact: artifacts.register,
    },
    {
      key: 'tuition_fee_certificate',
      id: 'tuition-certificate',
      format: 'csv',
      filters: { financialYear: st.financialYear, institutionId: st.institutionId },
      accountant: true,
      labels: [NO_OFFICIAL, NEEDS_CA],
      artifact: artifacts.tuition,
    },
    {
      key: 'udise_plus_dcf',
      id: 'udise',
      format: 'xlsx',
      filters: { institutionId: st.institutionId, academicPeriodId: st.periodId },
      accountant: false,
      labels: [UNVERIFIED],
      artifact: artifacts.udise,
    },
    {
      key: 'pm_poshan_meal_counts',
      id: 'pm-poshan',
      format: 'csv',
      filters: { institutionId: st.institutionId, month: st.month },
      accountant: false,
      labels: [UNVERIFIED],
      artifact: artifacts.poshan,
    },
  ];
  for (const spec of specs) await reconcileAccess(h, spec, spec.artifact);
}
