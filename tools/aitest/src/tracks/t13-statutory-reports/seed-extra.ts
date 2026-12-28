/**
 * Deterministic extra data for the reports Sunrise (tenant S) lacks, written
 * through the API wherever an API exists, and board fixtures for the
 * multi-board certification tenant (db/seeds/002-005 plus locked grades).
 *
 * Everything seeded is recorded in `h.evidence.seed` and the seed steps are
 * cases (`seed:*`) so a broken write path shows up in results, not as an
 * empty report.
 */
import type { Principal } from '../../foundation/index.js';

import {
  api,
  brief,
  CERT,
  check,
  migratorTx,
  principalFor,
  psqlFile,
  q,
  S,
  staff,
  TZ,
  type T13,
} from './harness.js';
import { addDays, dateInZone } from './recompute.js';

export interface BoardSeed {
  boards: Array<{
    code: string;
    institutionId: string;
    institutionCode: string;
    students: string[];
  }>;
}

export interface FeesSeed {
  invoices: Array<{
    id: string;
    key: string;
    amountCents: number;
    paidCents: number;
    dueAt: string;
  }>;
}

export interface AttendanceSeed {
  institutionId: string;
  classId: string;
  periodId: string;
  dates: string[];
  holiday: string | null;
  changed: number;
}

export interface PayrollSeed {
  month: string;
  staff: Array<{ staffId: string; monthlyGrossCents: number; salaryBand: string }>;
}

export interface ExamSeed {
  examinationId: string | null;
  candidates: number;
}

/** PR-B6: staff with statutory profiles and the settings versions around the payroll month. */
export interface PayrollStatutorySeed {
  month: string;
  staff: Array<{ key: string; staffId: string }>;
  /** Settings version numbers: before the month, from the month start, after the month. */
  versions: { before: number | null; month: number | null; after: number | null };
  /** Fake identifiers written to one profile (the audit must never contain them). */
  identifiers: { pan: string; uan: string; esiIpNumber: string };
}

export interface SeedResult {
  today: string;
  board: BoardSeed;
  fees: FeesSeed;
  attendance: AttendanceSeed | null;
  payroll: PayrollSeed | null;
  payrollStatutory: PayrollStatutorySeed | null;
  exam: ExamSeed;
}

const SUBJECT_MARK = (i: number, s: number) => 20 + ((i * 37 + s * 11) % 80);

// ─── Board fixtures (cert tenant) ───────────────────────────────────────────

const PACK_SUBJECTS: Record<string, string[]> = {
  CBSE: ['ENG', 'MATH', 'SCI', 'SST'],
  ICSE: ['ENG', 'MATH', 'SCI', 'HIST'],
  'MH-STATE': ['ENG', 'MATH', 'SCI', 'SOC'],
};

/** db/seeds/002-005 then locked/published grades for board-ready cohorts. */
export async function seedBoards(h: T13): Promise<BoardSeed> {
  // 002 tears down and rebuilds the cert tenant; on a reused stack (rerun) keep the existing one.
  const [exists] = await q<{ n: string }>(
    h,
    `SELECT count(*)::text AS n FROM tenants WHERE id = $1`,
    [CERT],
  );
  if (Number(exists?.n ?? 0) === 0) await psqlFile(h, 'db/seeds/002_multi_board_schools_500.sql');
  // As shipped (migrator, no platform-admin GUC): the fixtures must land.
  const notices: string[] = [];
  for (const f of [
    '003_sis_timetable_board_scales',
    '004_sis_gradebook_credit_section',
    '005_sis_board_exports',
  ])
    notices.push(await psqlFile(h, `db/seeds/${f}.sql`));
  const skipped = notices.filter((n) => /not found/i.test(n)).length;
  check(
    h,
    'seed:board-fixtures:005-applies-as-migrator',
    skipped === 0,
    `003-005 as the migrator: ${skipped} of 3 seeds skipped themselves (${notices
      .map((n) =>
        n
          .replace(/^psql:[^:]*:\d+: /gm, '')
          .trim()
          .slice(0, 90),
      )
      .join(' | ')})`,
    'board-seed-fixtures',
  );
  const [have005] = await q<{ n: string }>(
    h,
    `SELECT count(*)::text AS n FROM grade_entries WHERE tenant_id = $1 AND metadata->>'seed' = '005_sis_board_exports'`,
    [CERT],
  );
  if (skipped > 0 && Number(have005?.n ?? 0) === 0) {
    for (const f of [
      '003_sis_timetable_board_scales',
      '004_sis_gradebook_credit_section',
      '005_sis_board_exports',
    ])
      await psqlFile(h, `db/seeds/${f}.sql`, '-c app.platform_admin=1');
  }
  const [eligible005] = await q<{ n: string }>(
    h,
    `SELECT count(DISTINCT student_id)::text AS n FROM grade_entries
      WHERE tenant_id = $1 AND metadata->>'seed' = '005_sis_board_exports'
        AND (published_at IS NOT NULL OR locked_at IS NOT NULL)`,
    [CERT],
  );
  check(
    h,
    'seed:board-fixtures:005-candidates-board-ready',
    Number(eligible005?.n ?? 0) >= 3,
    `students with locked/published 005 grades: ${String(eligible005?.n)} (file header: one complete student per board)`,
    'board-seed-fixtures',
  );

  const insts = await q<{ id: string; code: string; board: string; period: string }>(
    h,
    `SELECT i.id::text, i.code, b.code AS board,
            (SELECT ap.id::text FROM academic_periods ap WHERE ap.tenant_id = i.tenant_id AND ap.deleted_at IS NULL
              ORDER BY ap.created_at LIMIT 1) AS period
       FROM institutions i JOIN boards b ON b.id = i.board_id
      WHERE i.tenant_id = $1 AND i.code IN ('CBSE-DEL-01', 'ICSE-BLR-01', 'MH-PUN-01') ORDER BY i.code`,
    [CERT],
  );
  const sizes: Record<string, number> = { 'CBSE-DEL-01': 130, 'ICSE-BLR-01': 8, 'MH-PUN-01': 8 };
  const out: BoardSeed = { boards: [] };
  for (const inst of insts) {
    const students = (
      await q<{ id: string }>(
        h,
        `SELECT s.id::text FROM enrollments e JOIN students s ON s.id = e.student_id
          WHERE e.tenant_id = $1 AND e.institution_id = $2 AND e.status = 'ENROLLED' AND s.deleted_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM grade_entries g WHERE g.tenant_id = e.tenant_id AND g.student_id = s.id)
          ORDER BY s.national_id NULLS LAST, s.last_name, s.first_name LIMIT $3`,
        [CERT, inst.id, sizes[inst.code] ?? 8],
      )
    ).map((r) => r.id);
    const subjects = PACK_SUBJECTS[inst.board] ?? [];
    await migratorTx(h, CERT, async (c) => {
      const sec = async (code: string, name: string) => {
        const r = await c.query(
          `INSERT INTO sections (id, tenant_id, institution_id, academic_period_id, code, name, capacity, status, metadata)
           VALUES (uuid_generate_v4(), $1, $2, $3, $4, $5, 60, 'PUBLISHED', '{"seed":"aitest-t13"}'::jsonb)
           ON CONFLICT (tenant_id, institution_id, academic_period_id, code) DO UPDATE SET updated_at = NOW()
           RETURNING id::text`,
          [CERT, inst.id, inst.period, code, name],
        );
        return (r.rows[0] as { id: string }).id;
      };
      const main = await sec('AIT13-MAIN', 'aitest t13 board cohort');
      const second = await sec('AIT13-ALT', 'aitest t13 duplicate entries');
      const ins = async (
        section: string,
        student: string,
        subject: string,
        marks: number | null,
        letter: string | null,
        state: 'locked' | 'published' | 'draft',
        enteredAgoMin: number,
      ) =>
        c.query(
          `INSERT INTO grade_entries (id, tenant_id, section_id, student_id, assessment_code, numeric_score, letter_grade,
                                      entered_at, locked_at, published_at, metadata)
           VALUES (uuid_generate_v4(), $1, $2, $3, $4, $5, $6, NOW() - make_interval(mins => $7),
                   CASE WHEN $8 = 'locked' THEN NOW() END, CASE WHEN $8 = 'published' THEN NOW() END,
                   '{"seed":"aitest-t13"}'::jsonb)`,
          [CERT, section, student, subject, marks, letter, enteredAgoMin, state],
        );
      const pass = inst.board === 'CBSE' ? 33 : 35;
      for (const [i, student] of students.entries()) {
        for (const [s, subject] of subjects.entries()) {
          let marks: number | null = SUBJECT_MARK(i, s);
          let letter: string | null = null;
          if (i === 0 && s === 1) marks = pass - 1; // one below the board pass mark -> FAIL
          if (i === 1 && s === 1) marks = pass; // exactly the pass mark -> PASS
          if (i === 2 && s === 2) {
            marks = null; // letter-only subject
            letter = inst.board === 'CBSE' ? 'A1' : inst.board === 'ICSE' ? '2' : 'First';
          }
          if (i === 4 && s === 3) {
            await ins(main, student, subject, 88, null, 'draft', 5); // draft only -> not board-ready
            continue;
          }
          if (i === 3 && s === 0) {
            await ins(second, student, subject, 50, null, 'locked', 120); // older locked row
            await ins(main, student, subject, 70, null, 'published', 60); // published wins
            continue;
          }
          if (i === 5 && s === 0) {
            await ins(second, student, subject, 99, null, 'draft', 1); // newer draft is ignored
            await ins(main, student, subject, 45, null, 'locked', 90);
            continue;
          }
          await ins(
            main,
            student,
            subject,
            marks,
            letter,
            i % 2 === 0 ? 'locked' : 'published',
            30,
          );
        }
        if (inst.board === 'ICSE' && i === 6)
          await ins(main, student, 'GEO', 64, null, 'locked', 30); // optional subject
      }
    });
    out.boards.push({
      code: inst.board,
      institutionId: inst.id,
      institutionCode: inst.code,
      students,
    });
  }
  return out;
}

// ─── Fees (S) ───────────────────────────────────────────────────────────────

export async function seedFees(h: T13, today: string): Promise<FeesSeed> {
  const bursar = staff(h, 'bursar');
  const students = (
    await q<{ id: string }>(
      h,
      `SELECT e.student_id::text AS id FROM enrollments e
        WHERE e.tenant_id = $1 AND e.status = 'ENROLLED' AND e.class_id IS NOT NULL
        ORDER BY e.student_id LIMIT 6`,
      [S],
    )
  ).map((r) => r.id);
  const plan: Array<{ key: string; amount: number; pay: number; dueAt: string }> = [
    { key: 'part-paid-overdue', amount: 100_000, pay: 40_000, dueAt: addDays(today, -10) },
    { key: 'open-future', amount: 50_000, pay: 0, dueAt: addDays(today, 10) },
    { key: 'paid', amount: 30_000, pay: 30_000, dueAt: addDays(today, -5) },
    {
      key: 'ist-midnight-yesterday',
      amount: 7_777,
      pay: 0,
      dueAt: `${addDays(today, -1)}T00:00:00+05:30`,
    },
    { key: 'ist-midnight-today', amount: 6_666, pay: 0, dueAt: `${today}T00:00:00+05:30` },
    { key: 'part-paid-future', amount: 25_000, pay: 10_000, dueAt: addDays(today, 3) },
  ];
  const out: FeesSeed = { invoices: [] };
  const problems: string[] = [];
  for (const [i, p] of plan.entries()) {
    const r = await api(h, bursar).post('/api/v1/fees/invoices', {
      studentId: students[i % students.length],
      title: `aitest t13 ${p.key}`,
      amountCents: p.amount,
      dueAt: p.dueAt,
    });
    const id = (r.json as { id?: string } | undefined)?.id;
    if (r.status !== 201 || !id) {
      problems.push(`${p.key}: ${brief(r)}`);
      continue;
    }
    if (p.pay > 0) {
      const pay = await api(h, bursar).post(`/api/v1/fees/invoices/${id}/pay`, {
        method: 'cash',
        amountCents: p.pay,
        idempotencyKey: `aitest-t13-${id}`,
      });
      if (pay.status >= 300) problems.push(`${p.key} pay: ${brief(pay)}`);
    }
    out.invoices.push({ id, key: p.key, amountCents: p.amount, paidCents: p.pay, dueAt: p.dueAt });
  }
  check(
    h,
    'seed:fees:invoices-and-payments',
    problems.length === 0,
    problems.join(' | ') || `${out.invoices.length} invoices`,
  );
  return out;
}

// ─── Attendance (S) ─────────────────────────────────────────────────────────

export async function seedAttendance(h: T13): Promise<AttendanceSeed | null> {
  const [cls] = await q<{ class_id: string; institution_id: string; period: string; n: string }>(
    h,
    `SELECT class_id::text, institution_id::text, academic_period_id::text AS period, count(*)::text AS n
       FROM student_attendance WHERE tenant_id = $1 AND class_id IS NOT NULL
      GROUP BY 1, 2, 3 ORDER BY count(*) DESC, 1 LIMIT 1`,
    [S],
  );
  if (!cls) {
    check(h, 'seed:attendance:class-with-rows', false, 'no seeded student_attendance rows for S');
    return null;
  }
  const dates = (
    await q<{ d: string }>(
      h,
      `SELECT DISTINCT date::text AS d FROM student_attendance WHERE tenant_id = $1 AND class_id = $2 ORDER BY 1`,
      [S, cls.class_id],
    )
  ).map((r) => r.d);
  const admin = staff(h, 'admin');
  // Re-mark six students on the second date with the statuses Sunrise lacks.
  const day = dates[1] ?? dates[0]!;
  const students = (
    await q<{ s: string }>(
      h,
      `SELECT student_id::text AS s FROM student_attendance WHERE tenant_id = $1 AND class_id = $2 AND date = $3
        ORDER BY student_id LIMIT 6`,
      [S, cls.class_id, day],
    )
  ).map((r) => r.s);
  const statuses = ['LATE', 'LATE', 'EXCUSED', 'EXCUSED', 'EARLY_DEPARTURE', 'EARLY_DEPARTURE'];
  const bulk = await api(h, admin).post('/api/v1/attendance/student/bulk', {
    institutionId: cls.institution_id,
    classId: cls.class_id,
    academicPeriodId: cls.period,
    date: day,
    records: students.map((studentId, i) => ({ studentId, status: statuses[i] })),
  });
  check(h, 'seed:attendance:statuses-recorded', bulk.status < 300, `bulk ${day} -> ${brief(bulk)}`);
  // Declare the first seeded date a holiday after the fact (calendar route).
  const holiday = dates[0] ?? null;
  let declared: string | null = null;
  if (holiday && dates.length > 1) {
    const ev = await api(h, admin).post(`/api/v1/academic-periods/${cls.period}/calendar`, {
      name: 'aitest t13 declared holiday',
      kind: 'holiday',
      startDate: holiday,
      endDate: holiday,
    });
    check(
      h,
      'seed:attendance:holiday-declared',
      ev.status === 201,
      `holiday ${holiday} -> ${brief(ev)}`,
    );
    if (ev.status === 201) declared = holiday;
  }
  return {
    institutionId: cls.institution_id,
    classId: cls.class_id,
    periodId: cls.period,
    dates,
    holiday: declared,
    changed: students.length,
  };
}

// ─── Payroll (S) ────────────────────────────────────────────────────────────

export function previousMonth(today: string): string {
  const [y, m] = today.split('-').map(Number) as [number, number];
  const d = new Date(Date.UTC(y, m - 2, 1));
  return d.toISOString().slice(0, 7);
}

export async function seedPayroll(h: T13, today: string): Promise<PayrollSeed | null> {
  const month = previousMonth(today);
  const admin: Principal = h.ctx.tokens.principal('admin', 'S');
  const rows = await q<{ id: string }>(
    h,
    `SELECT s.id::text FROM staff s
      WHERE s.tenant_id = $1 AND s.deleted_at IS NULL
        AND COALESCE(s.custom_data->'__profile'->>'status', 'ACTIVE') <> 'INACTIVE'
        AND s.custom_data->'__offboard' IS NULL
        AND NOT EXISTS (SELECT 1 FROM staff_contracts c WHERE c.tenant_id = s.tenant_id AND c.staff_id = s.id)
      ORDER BY s.id LIMIT 4`,
    [S],
  );
  const plan = [
    { monthlyGrossCents: 3_100_000, salaryBand: 'T1' },
    { monthlyGrossCents: 4_550_000, salaryBand: 'T2' },
    { monthlyGrossCents: 2_999_900, salaryBand: 'S1' },
    { monthlyGrossCents: undefined, salaryBand: '45000.50' },
  ];
  const out: PayrollSeed = { month, staff: [] };
  const problems: string[] = [];
  for (const [i, r] of rows.entries()) {
    const p = plan[i]!;
    const c = await api(h, admin).post('/api/v1/staff/contracts', {
      staffId: r.id,
      contractType: 'permanent',
      startDate: `${month.slice(0, 4)}-01-01`,
      salaryBand: p.salaryBand,
      ...(p.monthlyGrossCents !== undefined ? { monthlyGrossCents: p.monthlyGrossCents } : {}),
      status: 'active',
    });
    if (c.status >= 300) problems.push(`contract ${i}: ${brief(c)}`);
    out.staff.push({
      staffId: r.id,
      monthlyGrossCents: p.monthlyGrossCents ?? 4_500_050,
      salaryBand: p.salaryBand,
    });
  }
  const marks: Record<string, Array<{ staffId: string; status: string }>> = {};
  const add = (day: number, staffIdx: number, status: string) => {
    const id = rows[staffIdx]?.id;
    if (!id) return;
    const date = `${month}-${String(day).padStart(2, '0')}`;
    (marks[date] ??= []).push({ staffId: id, status });
  };
  add(3, 0, 'absent');
  add(4, 0, 'absent');
  add(5, 0, 'half_day');
  add(6, 0, 'leave');
  add(7, 0, 'present');
  add(3, 1, 'half_day');
  add(10, 1, 'half_day');
  add(11, 1, 'half_day');
  add(12, 1, 'present');
  add(13, 3, 'absent');
  for (const [date, list] of Object.entries(marks)) {
    const r = await api(h, admin).post('/api/v1/staff/attendance/bulk', { date, marks: list });
    if (r.status >= 300) problems.push(`attendance ${date}: ${brief(r)}`);
  }
  check(
    h,
    'seed:payroll:contracts-and-attendance',
    problems.length === 0 && rows.length === 4,
    problems.join(' | ') ||
      `${rows.length} contracts, ${Object.keys(marks).length} attendance days in ${month}`,
  );
  return out;
}

// ─── Payroll statutory (S, PR-B6) ───────────────────────────────────────────

/** Test-only fake state `ZZ`: no real state's PT rates are shipped or seeded. */
export const T13_PT_ZZ = [
  { fromCents: 0, toCents: 999_999, amountCents: 0 },
  { fromCents: 1_000_000, toCents: 1_499_999, amountCents: 15_000 },
  { fromCents: 1_500_000, toCents: null, amountCents: 20_000, monthOverrides: { '02': 30_000 } },
];

function nextMonthOf(month: string): string {
  const [y, m] = month.split('-').map(Number) as [number, number];
  return new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 7);
}

/**
 * Five new staff with contracts (Basic + DA) and statutory profiles, ESI switched on,
 * and three settings versions: before the month (no PT), from the month start (ZZ PT)
 * and from the next month (higher ZZ PT, which the month must not use). Runs after
 * seedPayroll so those staff keep their own (unprofiled) rows.
 */
export async function seedPayrollStatutory(h: T13, month: string): Promise<PayrollStatutorySeed> {
  const admin: Principal = h.ctx.tokens.principal('admin', 'S');
  const problems: string[] = [];
  const tag = Date.now().toString(36).toUpperCase().slice(-5);
  const identifiers = { pan: 'AAAPZ9876K', uan: '100987654321', esiIpNumber: '3109876543' };
  const plan = [
    {
      key: 'epf-below-ceiling',
      dob: '1985-04-10',
      gross: 3_100_000,
      basicDa: 1_500_000,
      profile: { pfEnrolled: true, ...identifiers },
    },
    {
      key: 'epf-above-ceiling-pt',
      dob: '1980-02-02',
      gross: 4_550_000,
      basicDa: 3_000_000,
      profile: { pfEnrolled: true, ptStateCode: 'ZZ' },
    },
    {
      key: 'eps-age-58',
      dob: '1960-06-15',
      gross: 2_999_900,
      basicDa: 2_000_000,
      profile: { pfEnrolled: true, taxRegime: 'old' },
    },
    {
      key: 'esi-covered',
      dob: '1995-09-09',
      gross: 1_800_000,
      basicDa: 1_200_000,
      profile: { pfEnrolled: true, ptStateCode: 'ZZ' },
    },
    {
      key: 'tds-old-regime',
      dob: '1975-12-12',
      gross: 15_000_000,
      basicDa: undefined,
      profile: { pfEnrolled: false, taxRegime: 'old', ptStateCode: 'ZZ' },
    },
  ] as const;
  const out: PayrollStatutorySeed = {
    month,
    staff: [],
    versions: { before: null, month: null, after: null },
    identifiers,
  };
  for (const [i, p] of plan.entries()) {
    const st = await api(h, admin).post('/api/v1/staff', {
      firstName: 'Statutory',
      lastName: `T13 ${p.key}`,
      dateOfBirth: p.dob,
      identityNumber: `AIT13-ST${i}-${tag}`,
      contactPhone: '+910000000013',
      position: 'Teacher',
    });
    const id = (st.json as { id?: string } | undefined)?.id;
    if (st.status !== 201 || !id) {
      problems.push(`staff ${p.key}: ${brief(st)}`);
      continue;
    }
    const c = await api(h, admin).post('/api/v1/staff/contracts', {
      staffId: id,
      contractType: 'permanent',
      startDate: `${month.slice(0, 4)}-01-01`,
      salaryBand: `ST${i}`,
      monthlyGrossCents: p.gross,
      ...(p.basicDa !== undefined ? { basicDaCents: p.basicDa } : {}),
      status: 'active',
    });
    if (c.status >= 300) problems.push(`contract ${p.key}: ${brief(c)}`);
    const pr = await api(h, admin).put(`/api/v1/staff/${id}/statutory-profile`, p.profile);
    if (pr.status !== 200) problems.push(`profile ${p.key}: ${brief(pr)}`);
    out.staff.push({ key: p.key, staffId: id });
  }
  const esiStaff = out.staff.find((x) => x.key === 'esi-covered');
  if (esiStaff) {
    const r = await api(h, admin).post('/api/v1/staff/attendance/bulk', {
      date: `${month}-13`,
      marks: [{ staffId: esiStaff.staffId, status: 'absent' }],
    });
    if (r.status >= 300) problems.push(`attendance: ${brief(r)}`);
  }
  const tdsStaff = out.staff.find((x) => x.key === 'tds-old-regime');
  if (tdsStaff) {
    const y = Number(month.slice(0, 4));
    const start = Number(month.slice(5, 7)) >= 4 ? y : y - 1;
    const taxYear = `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
    const r = await api(h, admin).put(
      `/api/v1/staff/${tdsStaff.staffId}/tax-declarations/${taxYear}`,
      { sec80cCents: 15_000_000, sec80dCents: 2_500_000 },
    );
    if (r.status !== 200) problems.push(`declaration: ${brief(r)}`);
  }
  const before = previousMonth(`${month}-01`);
  const versions: Array<[keyof PayrollStatutorySeed['versions'], string, unknown]> = [
    ['before', `${before}-01`, { esi: { applicable: true } }],
    [
      'month',
      `${month}-01`,
      { esi: { applicable: true }, pt: { byState: { ZZ: { slabs: T13_PT_ZZ } } } },
    ],
    [
      'after',
      `${nextMonthOf(month)}-01`,
      {
        esi: { applicable: true },
        pt: {
          byState: {
            ZZ: { slabs: T13_PT_ZZ.map((x) => ({ ...x, amountCents: x.amountCents + 5_000 })) },
          },
        },
      },
    ],
  ];
  for (const [key, effectiveFrom, settings] of versions) {
    const r = await api(h, admin).post('/api/v1/staff/payroll/statutory-settings', {
      effectiveFrom,
      settings,
      note: `aitest t13 ${key}`,
    });
    if (r.status === 201) {
      out.versions[key] = (r.json as { version: number }).version;
    } else if (r.status === 409) {
      // A re-run on the same stack: read the version already effective from that date.
      const list = await api(h, admin).get('/api/v1/staff/payroll/statutory-settings');
      const hit = (
        (list.json as { data?: Array<{ version: number; effectiveFrom: string }> }).data ?? []
      ).find((v) => v.effectiveFrom === effectiveFrom);
      out.versions[key] = hit?.version ?? null;
    } else {
      problems.push(`settings ${key}: ${brief(r)}`);
    }
  }
  check(
    h,
    'seed:payroll-statutory:profiles-and-settings',
    problems.length === 0 && out.staff.length === plan.length,
    problems.join(' | ') ||
      `${out.staff.length} profiled staff; settings versions ${JSON.stringify(out.versions)}`,
  );
  return out;
}

// ─── Exam results (S) ───────────────────────────────────────────────────────

export const EXAM_THRESHOLDS = [
  { grade: 'A', minScore: 80, maxScore: 100 },
  { grade: 'B', minScore: 60, maxScore: 79 },
  { grade: 'C', minScore: 40, maxScore: 59 },
  { grade: 'F', minScore: 0, maxScore: 39 },
];

export async function seedExam(h: T13, today: string): Promise<ExamSeed> {
  const officer = staff(h, 'examinations_officer');
  const [inst] = await q<{ institution_id: string; period: string }>(
    h,
    `SELECT institution_id::text, academic_period_id::text AS period FROM enrollments
      WHERE tenant_id = $1 AND status = 'ENROLLED' GROUP BY 1, 2 ORDER BY count(*) DESC LIMIT 1`,
    [S],
  );
  const students = (
    await q<{ id: string }>(
      h,
      `SELECT student_id::text AS id FROM enrollments WHERE tenant_id = $1 AND institution_id = $2 AND status = 'ENROLLED'
        ORDER BY student_id LIMIT 12`,
      [S, inst?.institution_id],
    )
  ).map((r) => r.id);
  const code = `AIT13-${Date.now().toString(36).toUpperCase().slice(-5)}`;
  const steps: string[] = [];
  const c = await api(h, officer).post('/api/v1/examinations', {
    name: 'aitest t13 term exam',
    code,
    academicPeriodId: inst?.period,
    startDate: addDays(today, 8),
    endDate: addDays(today, 9),
    subjects: [
      { name: 'Mathematics', code: `${code}-M`, maxScore: 100 },
      { name: 'Science', code: `${code}-S`, maxScore: 100 },
    ],
    centers: [
      { name: 'Main hall', code: 'HALL', institutionId: inst?.institution_id, capacity: 100 },
    ],
    gradingSchemes: [
      {
        name: 'Standard',
        minScore: 0,
        maxScore: 100,
        passThreshold: 40,
        thresholds: EXAM_THRESHOLDS,
      },
    ],
  });
  const ex = c.json as
    { id?: string; subjects?: Array<{ id: string }>; centers?: Array<{ id: string }> } | undefined;
  steps.push(`create ${c.status}`);
  if (c.status !== 201 || !ex?.id) {
    check(h, 'seed:exam:published', false, `create -> ${brief(c)}`);
    return { examinationId: null, candidates: 0 };
  }
  for (const studentId of students) {
    const r = await api(h, officer).post(`/api/v1/examinations/${ex.id}/candidates`, {
      studentId,
      centerId: ex.centers?.[0]?.id,
      subjectIds: (ex.subjects ?? []).map((s) => s.id),
    });
    if (r.status !== 201) steps.push(`candidate ${r.status}`);
  }
  for (const status of ['SCHEDULED', 'IN_PROGRESS'])
    steps.push(
      `${status} ${(await api(h, officer).put(`/api/v1/examinations/${ex.id}`, { status })).status}`,
    );
  const scores = [39, 40, 59, 60, 79, 80, 100, 0, 41, 77, 12, 95];
  const m = await api(h, officer).post(`/api/v1/examinations/${ex.id}/results/marks`, {
    entries: students.map((studentId, i) => ({
      studentId,
      marks: (ex.subjects ?? []).map((s, j) => ({
        subjectId: s.id,
        score: scores[(i + j * 5) % scores.length],
      })),
    })),
  });
  steps.push(`marks ${m.status}`);
  steps.push(
    `COMPLETED ${(await api(h, officer).put(`/api/v1/examinations/${ex.id}`, { status: 'COMPLETED' })).status}`,
  );
  const pub = await api(h, officer).post(`/api/v1/examinations/${ex.id}/results/publish`, {});
  steps.push(`publish ${pub.status}`);
  check(h, 'seed:exam:published', pub.status < 300 && m.status < 300, steps.join(', '));
  return { examinationId: ex.id, candidates: students.length };
}

export async function seedAll(h: T13): Promise<SeedResult> {
  const today = dateInZone(new Date(), TZ);
  /** A seed step that throws is a failed case; the other report families still run. */
  const safe = async <T>(label: string, fn: () => Promise<T>, fallback: T): Promise<T> => {
    try {
      return await fn();
    } catch (err) {
      check(h, `seed:${label}:ran`, false, err instanceof Error ? err.message : String(err));
      return fallback;
    }
  };
  const board = await safe('board', () => seedBoards(h), { boards: [] });
  const fees = await safe('fees', () => seedFees(h, today), { invoices: [] });
  const attendance = await safe('attendance', () => seedAttendance(h), null);
  const payroll = await safe('payroll', () => seedPayroll(h, today), null);
  // PR-B6: after seedPayroll, which picks staff without a contract.
  const payrollStatutory = await safe(
    'payroll-statutory',
    () => seedPayrollStatutory(h, previousMonth(today)),
    null,
  );
  const exam = await safe('exam', () => seedExam(h, today), { examinationId: null, candidates: 0 });
  const seed = { today, board, fees, attendance, payroll, payrollStatutory, exam };
  h.evidence['seed'] = {
    today,
    board: board.boards.map((b) => ({
      code: b.code,
      institution: b.institutionCode,
      students: b.students.length,
    })),
    fees: fees.invoices.map((i) => ({
      key: i.key,
      amountCents: i.amountCents,
      paidCents: i.paidCents,
      dueAt: i.dueAt,
    })),
    attendance: attendance && {
      classId: attendance.classId,
      dates: attendance.dates,
      holiday: attendance.holiday,
    },
    payroll: payroll && { month: payroll.month, staff: payroll.staff.length },
    payrollStatutory: payrollStatutory && {
      month: payrollStatutory.month,
      staff: payrollStatutory.staff.map((x) => x.key),
      versions: payrollStatutory.versions,
    },
    exam,
  };
  return seed;
}

export { principalFor };
