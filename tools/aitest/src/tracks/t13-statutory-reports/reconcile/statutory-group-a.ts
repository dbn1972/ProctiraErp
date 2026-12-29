/**
 * Statutory Group A (PR-A): POST /reports/statutory/generate + signed download,
 * reconciled row by row against SQL source rows with the decision h-j rules
 * recomputed in recompute.ts (no import of @proctira/backend-report).
 *
 * Cases (all must pass; none is pending, decision q):
 * - report:statutory:attendance-register:<class>:<month>:{grid,totals,pdf:text,xlsx:numeric-cells}
 * - report:statutory:tuition-certificate:<FY>:{rows,pdf:text}
 * - report:statutory:udise:{profile,enrolment-matrix,gaps-lists-missing,about-label}
 * - report:statutory:pm-poshan:<month>:{daily,monthly,unconfigured-refused}
 * - report:statutory:<id>:{roles,tenant-only,audit-row} for every report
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
  expectedTuitionPaid,
  expectedUdiseEnrolment,
  monthDays,
  nonSchoolDays,
  type TuitionInvoiceSource,
} from '../recompute.js';
import type { SeedResult, StatutorySeed } from '../seed-extra.js';

const UNVERIFIED = 'format unverified against official spec';
const NEEDS_CA = 'needs CA verification';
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

interface Generated {
  status: number;
  text: string;
  artifactId: string | null;
  download: { status: number; buf: Buffer; text: string } | null;
  downloadPath: string | null;
}

async function generate(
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
const sameMultiset = (a: string[], b: string[]) =>
  a.length === b.length && JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
const num = (v: string) => (v === '' ? '' : String(Number(v)));

function sheetObjects(rows: XlsxCell[][] | undefined): Array<Record<string, string>> {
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
  const csv = parseCsv(c.download.text);
  const col = (l: string) => csv.header.indexOf(l);
  const actual = csv.rows.map((r) =>
    tuple([
      r[col('Student ID')],
      r[col('Tuition paid (Rs)')],
      r[col('Receipts counted')],
      r[col('Financial year')],
    ]),
  );
  const exp = [...expected.entries()].map(([sid, e]) =>
    tuple([sid, e.rupees, e.receipts, st.financialYear]),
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
  h.evidence['statutory-tuition'] = { rows: actual.length, recomputed: exp.length };
  return c.artifactId;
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
  check(
    h,
    `${id}:profile`,
    profile['UDISE Code'] === (inst?.udise || inst?.code) &&
      profile['1.1'] === inst?.name.toUpperCase(),
    `UDISE ${profile['UDISE Code'] ?? ''} vs ${inst?.udise || inst?.code || ''}; name ${profile['1.1'] ?? ''}`,
  );
  const enrolled = await q<{ grade: string; gender: string | null; category: string | null }>(
    h,
    `SELECT DISTINCT ON (e.student_id) g.name AS grade, s.gender,
            COALESCE(s.custom_data->>'category', s.custom_data->>'socialCategory') AS category
       FROM enrollments e JOIN students s ON s.id = e.student_id AND s.tenant_id = e.tenant_id
       JOIN grades g ON g.id = e.grade_id AND g.tenant_id = e.tenant_id
      WHERE e.tenant_id = $1 AND e.institution_id = $2 AND e.academic_period_id = $3
        AND e.status = 'ENROLLED' AND s.deleted_at IS NULL
      ORDER BY e.student_id, e.enrolled_at DESC, e.created_at DESC`,
    [S, st.institutionId, st.periodId],
  );
  const matrix = expectedUdiseEnrolment(enrolled);
  const exp = [...matrix.entries()].map(([k, v]) =>
    tuple([
      ...k.split('|'),
      v['Boys'],
      v['Girls'],
      v['Transgender'],
      v['Not recorded'],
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
      r['Total'],
    ]),
  );
  check(
    h,
    `${id}:enrolment-matrix`,
    sameMultiset(exp, act),
    `${act.length} rows vs ${exp.length} recomputed (${enrolled.length} students)`,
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
  const classes = await q<{ id: string; label: string }>(
    h,
    `SELECT c.id::text, g.name || ' / ' || c.name AS label
       FROM classes c JOIN grades g ON g.id = c.grade_id AND g.tenant_id = c.tenant_id
       JOIN academic_periods ap ON ap.id = c.academic_period_id AND ap.tenant_id = c.tenant_id
      WHERE c.tenant_id = $1 AND c.institution_id = $2 AND c.deleted_at IS NULL AND g.code = $3
        AND ap.start_date <= $5::date AND ap.end_date >= $4::date`,
    [S, st.institutionId, st.gradeCode, start, end],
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
  const sheets = readXlsxSheets(x.download.buf);
  const label = new Map(classes.map((c) => [c.id, c.label]));
  const expDaily = exp.schoolDays.flatMap((d) =>
    classes.map((c) => {
      const e = exp.daily.get(`${d}|${c.id}`);
      return tuple([d, label.get(c.id), e?.present ?? 0, e?.marked ?? 0]);
    }),
  );
  const actDaily = sheetObjects(sheets.get('Daily')).map((r) =>
    tuple([r['Date'], r['Class'], r['Present'], r['Marked']]),
  );
  check(
    h,
    `${id}:daily`,
    sameMultiset(expDaily, actDaily),
    `${actDaily.length} daily rows vs ${expDaily.length} recomputed`,
  );
  const expMonthly = classes.map((c) =>
    tuple([
      label.get(c.id),
      exp.schoolDays.length,
      exp.monthly.get(c.id)!.daysMarked,
      exp.monthly.get(c.id)!.presentDays,
    ]),
  );
  const actMonthly = sheetObjects(sheets.get('Monthly')).map((r) =>
    tuple([r['Class'], r['School days'], r['Days marked'], r['Student-days present']]),
  );
  check(
    h,
    `${id}:monthly`,
    sameMultiset(expMonthly, actMonthly),
    `${actMonthly.length} monthly rows vs ${expMonthly.length}`,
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
      artifact: artifacts.register,
    },
    {
      key: 'tuition_fee_certificate',
      id: 'tuition-certificate',
      format: 'csv',
      filters: { financialYear: st.financialYear, institutionId: st.institutionId },
      accountant: true,
      artifact: artifacts.tuition,
    },
    {
      key: 'udise_plus_dcf',
      id: 'udise',
      format: 'xlsx',
      filters: { institutionId: st.institutionId, academicPeriodId: st.periodId },
      accountant: false,
      artifact: artifacts.udise,
    },
    {
      key: 'pm_poshan_meal_counts',
      id: 'pm-poshan',
      format: 'csv',
      filters: { institutionId: st.institutionId, month: st.month },
      accountant: false,
      artifact: artifacts.poshan,
    },
  ];
  for (const spec of specs) await reconcileAccess(h, spec, spec.artifact);
}
