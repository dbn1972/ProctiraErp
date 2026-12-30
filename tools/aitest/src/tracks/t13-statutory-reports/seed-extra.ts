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
import { addDays, dateInZone, monthDays, poshanStageOf } from './recompute.js';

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
  statutory: StatutorySeed | null;
  /** PR-CBSE: CBSE candidates in grades IX-XII on the cert tenant. */
  cbse: CbseSeed | null;
  /** PR-C8: APAAR, RTE and NSP fixtures on the cert tenant (CBSE-NOI-02). */
  groupC: GroupCSeed | null;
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
    // Every post appends a new version (several may share an effective date; the highest
    // wins), so a re-run on the same stack supersedes the earlier run's versions.
    if (r.status === 201) {
      out.versions[key] = (r.json as { version: number }).version;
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

// ─── Statutory Group A (S): categories, PM POSHAN config, tuition fees ─────

export interface StatutorySeed {
  institutionId: string;
  classId: string;
  periodId: string;
  gradeCode: string;
  /** Every PM POSHAN eligible grade code (the register class's grade first). */
  eligibleGradeCodes: string[];
  /** Register / PM POSHAN month (month of the latest seeded attendance date). */
  month: string;
  /** Financial year of `today`, e.g. 2026-27. */
  financialYear: string;
  /** A Sunrise school with no PM POSHAN eligible classes. */
  unconfiguredInstitutionId: string | null;
  feeStudents: string[];
}

export function financialYearOf(day: string): string {
  const y = Number(day.slice(0, 4));
  const start = Number(day.slice(5, 7)) >= 4 ? y : y - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
}

const CATEGORIES = ['SC', 'ST', 'OBC', 'General', 'general'];

/**
 * Custom-data keys (decision g) are merged with SQL so other keys on the row
 * stay intact (the student/institution update APIs replace custom_data whole).
 * Fee components have no API, so they are inserted as the migrator; the
 * structure, invoices, payments and refund go through the fees API. One
 * payment is dated in the previous financial year by SQL (the API stamps now).
 */
export async function seedStatutory(
  h: T13,
  today: string,
  attendance: AttendanceSeed | null,
): Promise<StatutorySeed | null> {
  if (!attendance) {
    check(h, 'seed:statutory:class', false, 'no attendance class to build on');
    return null;
  }
  const problems: string[] = [];
  const [cls] = await q<{ grade_id: string; grade_code: string; grade_name: string }>(
    h,
    `SELECT g.id::text AS grade_id, g.code AS grade_code, g.name AS grade_name FROM classes c JOIN grades g ON g.id = c.grade_id
      WHERE c.tenant_id = $1 AND c.id = $2`,
    [S, attendance.classId],
  );
  const month = [...attendance.dates].sort().at(-1)!.slice(0, 7);
  const students = (
    await q<{ id: string }>(
      h,
      `SELECT student_id::text AS id FROM enrollments WHERE tenant_id = $1 AND class_id = $2 AND status = 'ENROLLED'
        ORDER BY student_id LIMIT 12`,
      [S, attendance.classId],
    )
  ).map((r) => r.id);
  const [other] = await q<{ id: string }>(
    h,
    `SELECT id::text FROM institutions WHERE tenant_id = $1 AND id <> $2 AND deleted_at IS NULL ORDER BY code LIMIT 1`,
    [S, attendance.institutionId],
  );
  // Review B-2: a second eligible grade (another MDCF stage when the school has one)
  // with day-level marks in the month, so multi-class and stage sums run live.
  const candidates = await q<{ code: string; name: string; n: string }>(
    h,
    `SELECT g.code, g.name, count(a.id)::text AS n
       FROM classes c JOIN grades g ON g.id = c.grade_id AND g.tenant_id = c.tenant_id
       LEFT JOIN student_attendance a ON a.tenant_id = c.tenant_id AND a.class_id = c.id
            AND a.date BETWEEN $4::date AND $5::date AND a.period_id IS NULL AND a.subject_id IS NULL
      WHERE c.tenant_id = $1 AND c.institution_id = $2 AND c.deleted_at IS NULL AND g.code <> $3
      GROUP BY g.code, g.name ORDER BY count(a.id) DESC, g.code`,
    [S, attendance.institutionId, cls?.grade_code ?? '', `${month}-01`, monthDays(month).at(-1)],
  );
  const firstStage = cls ? poshanStageOf(cls.grade_code, cls.grade_name) : null;
  const marked = candidates.filter((c) => Number(c.n) > 0);
  let second: { code: string } | null =
    marked.find((c) => poshanStageOf(c.code, c.name) !== firstStage) ?? marked[0] ?? null;
  // The school has no other class with marks (Sunrise Rohini has one class): add one
  // through the API in a grade of another stage, with three students marked on the
  // month's seeded school days.
  second ??= await seedPoshanClass(h, attendance, month, firstStage, problems);
  const eligibleGradeCodes = [cls?.grade_code ?? '', ...(second ? [second.code] : [])];
  // Review B-2: staff gender (DCF 3.1/3.3 buckets) on staff assigned to the school.
  const assigned = (
    await q<{ id: string }>(
      h,
      `SELECT DISTINCT st.id::text FROM staff st JOIN staff_assignments a ON a.tenant_id = st.tenant_id AND a.staff_id = st.id
        WHERE st.tenant_id = $1 AND a.institution_id = $2 AND a.status = 'ACTIVE' AND st.deleted_at IS NULL
        ORDER BY 1 LIMIT 3`,
      [S, attendance.institutionId],
    )
  ).map((r) => r.id);
  if (assigned.length < 2) problems.push(`${assigned.length} staff assigned to the school`);
  // DCF 3.3 needs a teacher: the first gendered staff member gets a teaching cadre
  // (SQL merge below) and a qualification through the HR API.
  const teacherId = assigned[0];
  if (teacherId) {
    const qual = await api(h, staff(h, 'admin')).post('/api/v1/staff/qualifications', {
      staffId: teacherId,
      degree: 'M.Sc. B.Ed.',
      institution: 'aitest t13 university',
      year: 2012,
    });
    if (qual.status !== 201) problems.push(`qualification: ${brief(qual)}`);
  }
  await migratorTx(h, S, async (c) => {
    for (const [i, id] of students.entries()) {
      if (i === students.length - 1) continue; // one student keeps no category
      await c.query(
        `UPDATE students SET custom_data = COALESCE(custom_data, '{}'::jsonb) || jsonb_build_object('category', $3::text)
          WHERE tenant_id = $1 AND id = $2`,
        [S, id, CATEGORIES[i % CATEGORIES.length]],
      );
    }
    // Review B-2: CWSN (4.1.17) on two students (documented key and alias), a no-word on one.
    for (const [i, key, value] of [
      [1, 'cwsn', 'Locomotor impairment'],
      [2, 'cwsn', 'no'],
      [3, 'disabilityType', 'Hearing impairment'],
    ] as const) {
      const id = students[i];
      if (!id) continue;
      await c.query(
        `UPDATE students SET custom_data = COALESCE(custom_data, '{}'::jsonb) || jsonb_build_object($3::text, $4::text)
          WHERE tenant_id = $1 AND id = $2`,
        [S, id, key, value],
      );
    }
    if (teacherId) {
      await c.query(
        `UPDATE staff SET custom_data = COALESCE(custom_data, '{}'::jsonb)
                || jsonb_build_object('__profile', COALESCE(custom_data->'__profile', '{}'::jsonb) || '{"position":"TGT"}'::jsonb)
          WHERE tenant_id = $1 AND id = $2`,
        [S, teacherId],
      );
    }
    for (const [i, gender] of ['female', 'male', 'F'].entries()) {
      const id = assigned[i];
      if (!id) continue;
      await c.query(
        `UPDATE staff SET custom_data = COALESCE(custom_data, '{}'::jsonb) || jsonb_build_object('gender', $3::text)
          WHERE tenant_id = $1 AND id = $2`,
        [S, id, gender],
      );
    }
    // Facilities (DCF section 2): a number, a boolean, text, a blank (stays a gap)
    // and a key outside the documented list ("2 (other)").
    await c.query(
      `UPDATE institutions SET custom_data = COALESCE(custom_data, '{}'::jsonb)
              || jsonb_build_object('pmPoshanEligibleGradeCodes', $3::jsonb,
                                    'udiseFacilities', $4::jsonb)
        WHERE tenant_id = $1 AND id = $2`,
      [
        S,
        attendance.institutionId,
        JSON.stringify(eligibleGradeCodes),
        JSON.stringify({
          classrooms: 24,
          library: true,
          electricity: 'Yes, functional',
          ramp: '',
          solarPanel: 'Yes',
        }),
      ],
    );
    if (other) {
      await c.query(
        `UPDATE institutions SET custom_data = COALESCE(custom_data, '{}'::jsonb) - 'pmPoshanEligibleGradeCodes'
          WHERE tenant_id = $1 AND id = $2`,
        [S, other.id],
      );
    }
  });

  // Fees: structure 10,000 = tuition 6,000 + transport 4,000 (rupees).
  const bursar = staff(h, 'bursar');
  const feeStudents = students.slice(0, 3);
  const st = await api(h, bursar).post('/api/v1/fees/structures', {
    name: 'aitest t13 statutory annual',
    category: 'annual',
    amountCents: 1_000_000,
    institutionId: attendance.institutionId,
    academicPeriodId: attendance.periodId,
    ...(cls ? { gradeId: cls.grade_id } : {}),
  });
  const structureId = (st.json as { id?: string } | undefined)?.id;
  if (st.status !== 201 || !structureId) problems.push(`structure: ${brief(st)}`);
  if (structureId) {
    await migratorTx(h, S, async (c) => {
      for (const [name, cents] of [
        ['Tuition fee', 600_000],
        ['Transport', 400_000],
      ] as const) {
        await c.query(
          `INSERT INTO fee_structure_components (id, tenant_id, structure_id, name, amount_cents)
           VALUES (uuid_generate_v4(), $1, $2, $3, $4)`,
          [S, structureId, name, cents],
        );
      }
    });
    const bulk = await api(h, bursar).post(`/api/v1/fees/structures/${structureId}/bulk-invoice`, {
      studentIds: feeStudents.slice(0, 2),
    });
    if (bulk.status !== 201) problems.push(`bulk-invoice: ${brief(bulk)}`);
    const invoices = await q<{ id: string; student_id: string }>(
      h,
      `SELECT id::text, student_id::text FROM parent_fee_invoices WHERE tenant_id = $1 AND structure_id = $2 ORDER BY student_id`,
      [S, structureId],
    );
    for (const [i, inv] of invoices.entries()) {
      const pay = await api(h, bursar).post(`/api/v1/fees/invoices/${inv.id}/pay`, {
        method: 'cash',
        amountCents: i === 0 ? 400_000 : 250_000,
        idempotencyKey: `aitest-t13-stat-${inv.id}`,
        reference: `T13-STAT-${i}`,
      });
      if (pay.status >= 300) problems.push(`pay ${i}: ${brief(pay)}`);
    }
    const first = invoices[0];
    if (first) {
      const [payment] = await q<{ id: string }>(
        h,
        `SELECT id::text FROM parent_fee_payments WHERE tenant_id = $1 AND invoice_id = $2 AND status = 'succeeded'
          ORDER BY created_at LIMIT 1`,
        [S, first.id],
      );
      const refund = await api(h, bursar).post(`/api/v1/fees/invoices/${first.id}/refund`, {
        ...(payment ? { paymentId: payment.id } : {}),
        amountCents: 100_000,
        reason: 'aitest t13 statutory refund',
      });
      if (refund.status >= 300) problems.push(`refund: ${brief(refund)}`);
      // Previous financial year (23:30 IST on 31 March): must not count in this FY. Paid
      // through the API (ledger journal and receipt stay consistent for the fees cases),
      // then only its paid_at is moved back by SQL (the API stamps now).
      const fy = financialYearOf(today);
      const prevKey = `aitest-t13-stat-prevfy-${first.id}`;
      const prev = await api(h, bursar).post(`/api/v1/fees/invoices/${first.id}/pay`, {
        method: 'cash',
        amountCents: 150_000,
        idempotencyKey: prevKey,
        reference: 'T13-STAT-PREVFY',
      });
      if (prev.status >= 300) problems.push(`prev-FY pay: ${brief(prev)}`);
      await migratorTx(h, S, async (c) => {
        const moved = await c.query(
          `UPDATE parent_fee_payments
              SET paid_at = ($3::date + time '23:30') AT TIME ZONE 'Asia/Kolkata'
            WHERE tenant_id = $1 AND invoice_id = $2 AND idempotency_key = $4`,
          [S, first.id, `${fy.slice(0, 4)}-03-31`, prevKey],
        );
        if (moved.rowCount !== 1) {
          problems.push(`prev-FY paid_at moved on ${String(moved.rowCount)} rows`);
        }
      });
    }
  }
  // Ad-hoc invoice whose title names tuition: counts in full.
  const adhocStudent = feeStudents[2];
  if (adhocStudent) {
    const inv = await api(h, bursar).post('/api/v1/fees/invoices', {
      studentId: adhocStudent,
      title: 'aitest t13 Tuition fee arrears',
      amountCents: 33_333,
      dueAt: addDays(today, 5),
    });
    const id = (inv.json as { id?: string } | undefined)?.id;
    if (inv.status !== 201 || !id) problems.push(`adhoc: ${brief(inv)}`);
    else {
      const pay = await api(h, bursar).post(`/api/v1/fees/invoices/${id}/pay`, {
        method: 'cash',
        amountCents: 33_333,
        idempotencyKey: `aitest-t13-stat-${id}`,
        reference: 'T13-STAT-ADHOC',
      });
      if (pay.status >= 300) problems.push(`adhoc pay: ${brief(pay)}`);
    }
  }
  check(
    h,
    'seed:statutory:categories-poshan-fees',
    problems.length === 0 && Boolean(cls),
    problems.join(' | ') ||
      `${students.length} students categorised, eligible ${eligibleGradeCodes.join(', ')}, ${assigned.length} staff gendered, structure ${structureId ?? 'none'}`,
  );
  return {
    institutionId: attendance.institutionId,
    classId: attendance.classId,
    periodId: attendance.periodId,
    gradeCode: cls?.grade_code ?? '',
    eligibleGradeCodes,
    month,
    financialYear: financialYearOf(today),
    unconfiguredInstitutionId: other?.id ?? null,
    feeStudents,
  };
}

/**
 * A class in a grade of another MDCF stage at the attendance school, with three
 * new students enrolled from the 1st of the month and day-level marks on the
 * month's seeded dates (holiday excluded), all through the API.
 */
async function seedPoshanClass(
  h: T13,
  attendance: AttendanceSeed,
  month: string,
  firstStage: string | null,
  problems: string[],
): Promise<{ code: string } | null> {
  const grades = await q<{ id: string; code: string; name: string }>(
    h,
    `SELECT id::text, code, name FROM grades WHERE tenant_id = $1 ORDER BY "order", code`,
    [S],
  );
  const grade =
    grades.find(
      (g) => poshanStageOf(g.code, g.name) === 'Bal Vatika' && firstStage !== 'Bal Vatika',
    ) ??
    grades.find((g) => {
      const st = poshanStageOf(g.code, g.name);
      return st !== firstStage && st !== 'Outside scheme coverage';
    });
  if (!grade) {
    problems.push('no grade of another MDCF stage');
    return null;
  }
  const admin = api(h, staff(h, 'admin'));
  const cls = await admin.post('/api/v1/classes', {
    institutionId: attendance.institutionId,
    gradeId: grade.id,
    academicPeriodId: attendance.periodId,
    name: 'aitest t13 poshan',
    capacity: 40,
  });
  const classId = (cls.json as { id?: string } | undefined)?.id;
  if (cls.status !== 201 || !classId) {
    problems.push(`poshan class: ${brief(cls)}`);
    return null;
  }
  const students: string[] = [];
  for (const [i, gender] of ['female', 'male', 'female'].entries()) {
    const st = await admin.post('/api/v1/students', {
      firstName: 'Aitest',
      lastName: `T13 Poshan ${i + 1}`,
      dateOfBirth: '2021-06-01',
      gender,
    });
    const studentId = (st.json as { id?: string } | undefined)?.id;
    if (st.status !== 201 || !studentId) {
      problems.push(`poshan student ${i}: ${brief(st)}`);
      continue;
    }
    const en = await admin.post('/api/v1/enrollments', {
      studentId,
      institutionId: attendance.institutionId,
      gradeId: grade.id,
      classId,
      academicPeriodId: attendance.periodId,
      enrolledAt: `${month}-01`,
    });
    if (en.status !== 201) problems.push(`poshan enrollment ${i}: ${brief(en)}`);
    else students.push(studentId);
  }
  const days = attendance.dates.filter((d) => d.startsWith(month) && d !== attendance.holiday);
  const statuses = ['PRESENT', 'ABSENT', 'LATE'];
  for (const [k, date] of days.entries()) {
    const r = await admin.post('/api/v1/attendance/student/bulk', {
      institutionId: attendance.institutionId,
      classId,
      academicPeriodId: attendance.periodId,
      date,
      records: students.map((studentId, i) => ({
        studentId,
        status: statuses[(i + k) % statuses.length],
      })),
    });
    if (r.status >= 300) problems.push(`poshan marks ${date}: ${brief(r)}`);
  }
  if (days.length === 0) problems.push('no seeded school day in the month for the poshan class');
  return { code: grade.code };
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
  const statutory = await safe('statutory', () => seedStatutory(h, today, attendance), null);
  // PR-CBSE: after seedBoards, which creates the cert tenant.
  const cbse = await safe('statutory-cbse', () => seedCbse(h), null);
  // PR-C8: after seedCbse (same school; Group C children sit outside grades IX-XII).
  const groupC = await safe('statutory-group-c', () => seedGroupC(h), null);
  const seed = {
    today,
    board,
    fees,
    attendance,
    payroll,
    payrollStatutory,
    exam,
    statutory,
    cbse,
    groupC,
  };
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
    statutory: statutory && {
      month: statutory.month,
      financialYear: statutory.financialYear,
      gradeCode: statutory.gradeCode,
      eligibleGradeCodes: statutory.eligibleGradeCodes,
      feeStudents: statutory.feeStudents.length,
    },
    cbse: cbse && {
      institutionId: cbse.institutionId,
      students: Object.fromEntries(Object.entries(cbse.students).map(([k, v]) => [k, v.length])),
    },
    groupC: groupC && {
      institutionId: groupC.institutionId,
      unconfiguredInstitutionId: groupC.unconfiguredInstitutionId,
      programId: groupC.programId,
      students: groupC.students.length,
      rateCents: groupC.rateCents,
    },
  };
  return seed;
}

// ─── Statutory PR-CBSE (cert tenant): CBSE candidates in grades IX-XII ──────
export type CbseSeedLevel = 'IX' | 'X' | 'XI' | 'XII';
export interface CbseSeed {
  /** CBSE-NOI-02: a CBSE school of the cert tenant the board-pack cases do not use. */
  institutionId: string;
  periodId: string;
  students: Record<CbseSeedLevel, string[]>;
  /** IX #3 has no category; XI #3 holds subject code 12A; X #2 has a guardian, no father. */
  missingCategory: string;
  invalidSubject: string;
  /** National ids seeded on the candidates (never exported). */
  nationalIds: string[];
}
const CBSE_SEED_GRADES: ReadonlyArray<{
  level: CbseSeedLevel;
  code: string;
  name: string;
  order: number;
}> = [
  { level: 'IX', code: 'G9', name: 'Grade 9', order: 9 },
  { level: 'X', code: 'G10', name: 'Grade 10', order: 10 },
  { level: 'XI', code: 'G11', name: 'Grade 11', order: 11 },
  { level: 'XII', code: 'G12', name: 'Grade 12', order: 12 },
];
/**
 * The cert tenant comes from SQL seeds (db/seeds/002) and has only Grade 6, so the
 * CBSE grades, classes, three students per level and their enrollments are inserted as
 * the migrator (decision CBSE-c), idempotently on a reused stack (students keyed by
 * national id). The school's CBSE numbers are merged into its custom_data.
 */
export async function seedCbse(h: T13): Promise<CbseSeed | null> {
  const [inst] = await q<{ id: string; period: string | null }>(
    h,
    `SELECT i.id::text, (SELECT ap.id::text FROM academic_periods ap WHERE ap.tenant_id = i.tenant_id
              AND ap.deleted_at IS NULL ORDER BY ap.created_at LIMIT 1) AS period
       FROM institutions i WHERE i.tenant_id = $1 AND i.code = 'CBSE-NOI-02' AND i.deleted_at IS NULL`,
    [CERT],
  );
  if (!inst?.period) {
    check(h, 'seed:statutory-cbse:school', false, 'cert school CBSE-NOI-02 or its period missing');
    return null;
  }
  const periodId = inst.period;
  const students: Record<CbseSeedLevel, string[]> = { IX: [], X: [], XI: [], XII: [] };
  const nationalIds: string[] = [];
  await migratorTx(h, CERT, async (c) => {
    await c.query(
      `UPDATE institutions SET custom_data = COALESCE(custom_data, '{}'::jsonb) || $3::jsonb
        WHERE tenant_id = $1 AND id = $2`,
      [CERT, inst.id, JSON.stringify({ cbseAffiliationNo: '2130901', cbseSchoolNo: '70901' })],
    );
    for (const g of CBSE_SEED_GRADES) {
      const gradeId = (
        (
          await c.query(
            `INSERT INTO grades (id, tenant_id, name, code, "order") VALUES (uuid_generate_v4(), $1, $2, $3, $4)
             ON CONFLICT (tenant_id, code) DO UPDATE SET updated_at = NOW() RETURNING id::text`,
            [CERT, g.name, g.code, g.order],
          )
        ).rows[0] as { id: string }
      ).id;
      const className = `${g.level}-A`;
      const existingClass = (
        await c.query(
          `SELECT id::text FROM classes WHERE tenant_id = $1 AND institution_id = $2
              AND academic_period_id = $3 AND grade_id = $4 AND name = $5 LIMIT 1`,
          [CERT, inst.id, periodId, gradeId, className],
        )
      ).rows[0] as { id: string } | undefined;
      const classId =
        existingClass?.id ??
        (
          (
            await c.query(
              `INSERT INTO classes (id, tenant_id, institution_id, grade_id, academic_period_id, name, capacity)
               VALUES (uuid_generate_v4(), $1, $2, $3, $4, $5, 60) RETURNING id::text`,
              [CERT, inst.id, gradeId, periodId, className],
            )
          ).rows[0] as { id: string }
        ).id;
      for (const n of [1, 2, 3]) {
        const tag = `${g.level}-${n}`;
        const nationalId = `NID-AIT13-CBSE-${tag}`;
        const senior = g.level === 'XI' || g.level === 'XII';
        const custom: Record<string, unknown> = {
          motherName: `Mother ${tag}`,
          fatherName: `Father ${tag}`,
          category: ['General', 'SC', 'OBC'][n - 1],
          cbseSubjectCodes: senior ? '301,302,041,042,043' : '184,085,041,086,087',
          apaarId: String(900000000000 + g.order * 10 + n), // 12 digits
          minority: n === 1 ? 'No' : 'Yes',
          ...(n === 2 ? { singleGirlChild: true } : {}),
          ...(g.level === 'X' || g.level === 'XII' ? { cbseRegistrationNo: `B26-${tag}` } : {}),
          aitest: 't13-cbse',
        };
        if (g.level === 'IX' && n === 3) delete custom['category'];
        if (g.level === 'XI' && n === 3) custom['cbseSubjectCodes'] = '301,12A,041';
        if (g.level === 'X' && n === 2) {
          delete custom['fatherName'];
          custom['guardianName'] = `Guardian ${tag}`;
        }
        const found = (
          await c.query(`SELECT id::text FROM students WHERE tenant_id = $1 AND national_id = $2`, [
            CERT,
            nationalId,
          ])
        ).rows[0] as { id: string } | undefined;
        const studentId =
          found?.id ??
          (
            (
              await c.query(
                `INSERT INTO students (id, tenant_id, first_name, last_name, date_of_birth, gender, national_id,
                                       admission_number, custom_data)
                 VALUES (uuid_generate_v4(), $1, 'Cbse', $2, $3::date, $4, $5, $6, $7::jsonb) RETURNING id::text`,
                [
                  CERT,
                  `Candidate ${tag}`,
                  `${2017 - g.order}-0${n}-1${n}`,
                  n === 2 ? 'female' : 'male',
                  nationalId,
                  `AIT13-${tag}`,
                  JSON.stringify(custom),
                ],
              )
            ).rows[0] as { id: string }
          ).id;
        await c.query(
          `INSERT INTO enrollments (id, tenant_id, student_id, institution_id, grade_id, class_id, academic_period_id,
                                    status, enrolled_at)
           SELECT uuid_generate_v4(), $1, $2, $3, $4, $5, $6, 'ENROLLED', DATE '2026-04-01'
            WHERE NOT EXISTS (SELECT 1 FROM enrollments WHERE tenant_id = $1 AND student_id = $2
                                AND academic_period_id = $6 AND status = 'ENROLLED')`,
          [CERT, studentId, inst.id, gradeId, classId, periodId],
        );
        students[g.level].push(studentId);
        nationalIds.push(nationalId);
      }
    }
  });
  const ok = Object.values(students).every((s) => s.length === 3);
  check(
    h,
    'seed:statutory-cbse:candidates',
    ok,
    `CBSE-NOI-02: ${Object.entries(students)
      .map(([k, v]) => `${k} ${v.length}`)
      .join(', ')} students`,
  );
  return {
    institutionId: inst.id,
    periodId,
    students,
    missingCategory: students.IX[2] ?? '',
    invalidSubject: students.XI[2] ?? '',
    nationalIds,
  };
}

// ─── Statutory PR-C8 (cert tenant): APAAR, RTE and NSP fixtures ─────────────
export interface GroupCSeed {
  /** CBSE-NOI-02 (the CBSE seed's school); the children sit in a grade below IX. */
  institutionId: string;
  periodId: string;
  periodStart: string;
  periodEnd: string;
  /** A cert school with no RTE per-child rate (the refusal case). */
  unconfiguredInstitutionId: string | null;
  programId: string;
  /** GC-1..GC-4: GC-4 is WITHDRAWN inside the period (RTE only, never in APAAR). */
  students: string[];
  rateCents: number;
  /** PII traps written to custom_data / financial_info; never exported. */
  aadhaar: string;
  familyIncome: number;
  nationalIds: string[];
}

export const GROUP_C_AADHAAR = '987654321098';
export const GROUP_C_INCOME = 123457;
export const GROUP_C_RATE_CENTS = 1_250_000;
export const GROUP_C_PROGRAM = 'AIT13 NSP Pre-Matric';

/**
 * The cert tenant comes from SQL seeds and has no RTE, APAAR or NSP data, so the
 * children (in an existing grade below IX at CBSE-NOI-02, so the CBSE cases are
 * untouched), their consents, day-level marks, the program and applications
 * are inserted as the migrator (decision CBSE-g pattern), idempotently on a
 * reused stack (students keyed by national id). The school's RTE rate is merged
 * into its custom_data.
 */
export async function seedGroupC(h: T13): Promise<GroupCSeed | null> {
  const [inst] = await q<{ id: string; period: string | null; start: string; end: string }>(
    h,
    `SELECT i.id::text, ap.id::text AS period, ap.start_date::text AS start, ap.end_date::text AS "end"
       FROM institutions i
       LEFT JOIN LATERAL (SELECT id, start_date, end_date FROM academic_periods
                           WHERE tenant_id = i.tenant_id AND deleted_at IS NULL ORDER BY created_at LIMIT 1) ap ON true
      WHERE i.tenant_id = $1 AND i.code = 'CBSE-NOI-02' AND i.deleted_at IS NULL`,
    [CERT],
  );
  if (!inst?.period) {
    check(
      h,
      'seed:statutory-group-c:school',
      false,
      'cert school CBSE-NOI-02 or its period missing',
    );
    return null;
  }
  const periodId = inst.period;
  const [cls] = await q<{ class_id: string; grade_id: string }>(
    h,
    `SELECT c.id::text AS class_id, c.grade_id::text AS grade_id
       FROM classes c JOIN grades g ON g.id = c.grade_id AND g.tenant_id = c.tenant_id
      WHERE c.tenant_id = $1 AND c.institution_id = $2 AND c.academic_period_id = $3
        AND c.deleted_at IS NULL AND g.code NOT IN ('G9', 'G10', 'G11', 'G12')
      ORDER BY g."order", c.name LIMIT 1`,
    [CERT, inst.id, periodId],
  );
  if (!cls) {
    check(h, 'seed:statutory-group-c:class', false, 'no class below IX at CBSE-NOI-02');
    return null;
  }
  const [other] = await q<{ id: string }>(
    h,
    `SELECT id::text FROM institutions
      WHERE tenant_id = $1 AND code <> 'CBSE-NOI-02' AND deleted_at IS NULL
        AND NOT (COALESCE(custom_data, '{}'::jsonb) ? 'rteReimbursementPerChildCents')
      ORDER BY code LIMIT 1`,
    [CERT],
  );
  const exitDay = addDays(inst.start, 20);
  const markDays = [1, 2, 3, 4].map((n) => addDays(inst.start, n));
  const students: string[] = [];
  const nationalIds: string[] = [];
  let programId = '';
  await migratorTx(h, CERT, async (c) => {
    await c.query(
      `UPDATE institutions SET custom_data = COALESCE(custom_data, '{}'::jsonb) || $3::jsonb
        WHERE tenant_id = $1 AND id = $2`,
      [CERT, inst.id, JSON.stringify({ rteReimbursementPerChildCents: GROUP_C_RATE_CENTS })],
    );
    const custom: Array<Record<string, unknown>> = [
      {
        pen: 'PEN-AIT13-GC-1',
        apaarId: '900000000901',
        motherName: 'Mother GC-1',
        fatherName: 'Father GC-1',
        rteQuota: true,
        aadhaar: GROUP_C_AADHAAR,
      },
      {
        pen: 'PEN-AIT13-GC-2',
        apaarId: '12345',
        motherName: 'Mother GC-2',
        rteQuota: 'yes',
        aadhaar: GROUP_C_AADHAAR,
      },
      { rteQuota: false, nspApplicationId: 'NSP-AIT13-GC-3' },
      { pen: 'PEN-AIT13-GC-4', rteQuota: 'Y', aadhaar: GROUP_C_AADHAAR },
    ];
    for (const [i, cd] of custom.entries()) {
      const n = i + 1;
      const nationalId = `NID-AIT13-GC-${n}`;
      const found = (
        await c.query(`SELECT id::text FROM students WHERE tenant_id = $1 AND national_id = $2`, [
          CERT,
          nationalId,
        ])
      ).rows[0] as { id: string } | undefined;
      const studentId =
        found?.id ??
        (
          (
            await c.query(
              `INSERT INTO students (id, tenant_id, first_name, last_name, date_of_birth, gender, national_id,
                                     admission_number, custom_data)
               VALUES (uuid_generate_v4(), $1, 'GroupC', $2, $3::date, $4, $5, $6, $7::jsonb) RETURNING id::text`,
              [
                CERT,
                `Child ${n}`,
                `2015-0${n}-1${n}`,
                n === 3 ? 'other' : n % 2 === 0 ? 'male' : 'female',
                nationalId,
                n === 3 ? null : `AIT13-GC-${n}`,
                JSON.stringify({ ...cd, aitest: 't13-group-c' }),
              ],
            )
          ).rows[0] as { id: string }
        ).id;
      const withdrawn = n === 4;
      await c.query(
        `INSERT INTO enrollments (id, tenant_id, student_id, institution_id, grade_id, class_id, academic_period_id,
                                  status, enrolled_at, exited_at)
         SELECT uuid_generate_v4(), $1, $2, $3, $4, $5, $6, $7::enrollment_status, $8::date, $9::date
          WHERE NOT EXISTS (SELECT 1 FROM enrollments WHERE tenant_id = $1 AND student_id = $2
                              AND academic_period_id = $6)`,
        [
          CERT,
          studentId,
          inst.id,
          cls.grade_id,
          cls.class_id,
          periodId,
          withdrawn ? 'WITHDRAWN' : 'ENROLLED',
          inst.start,
          withdrawn ? exitDay : null,
        ],
      );
      students.push(studentId);
      nationalIds.push(nationalId);
    }
    // Day-level marks: GC-1 P, L, ED, A; GC-4 one P before it left.
    const marks: Array<[string, string, string]> = [
      [students[0]!, markDays[0]!, 'PRESENT'],
      [students[0]!, markDays[1]!, 'LATE'],
      [students[0]!, markDays[2]!, 'EARLY_DEPARTURE'],
      [students[0]!, markDays[3]!, 'ABSENT'],
      [students[3]!, markDays[0]!, 'PRESENT'],
    ];
    for (const [studentId, day, status] of marks) {
      await c.query(
        `INSERT INTO student_attendance (id, tenant_id, student_id, institution_id, class_id, academic_period_id,
                                         date, status, recorded_by, updated_at)
         SELECT uuid_generate_v4(), $1, $2, $3, $4, $5, $6::date, $7, uuid_generate_v4(), now()
          WHERE NOT EXISTS (SELECT 1 FROM student_attendance WHERE tenant_id = $1 AND student_id = $2
                              AND class_id = $4 AND date = $6::date AND period_id IS NULL AND subject_id IS NULL)`,
        [CERT, studentId, inst.id, cls.class_id, periodId, day, status],
      );
    }
    // APAAR consents: GC-1 approved; GC-2 approved then denied (current); GC-3 only a
    // photo consent whose title names APAAR (wrong type, not counted).
    const consented = (
      await c.query(
        `SELECT count(*)::int AS n FROM parent_consents WHERE tenant_id = $1 AND student_id = ANY($2::uuid[])
            AND title IN ('APAAR ID consent', 'APAAR photo')`,
        [CERT, students],
      )
    ).rows[0] as { n: number };
    if (consented.n === 0) {
      const insert = (
        id: string,
        studentId: string,
        type: string,
        title: string,
        status: string,
        version: number,
        chain: string,
        supersedes: string | null,
        validTo: string | null,
        validFrom: string = inst.start,
      ) =>
        c.query(
          `INSERT INTO parent_consents (id, tenant_id, student_id, parent_user_id, consent_type, title, status,
                                        consent_version, consent_chain_id, version, supersedes_id, valid_from, valid_to)
           VALUES ($1, $2, $3, 'aitest-t13-parent', $4, $5, $6, 'v1', $7, $8, $9, $10::date, $11::timestamptz)`,
          [
            id,
            CERT,
            studentId,
            type,
            title,
            status,
            chain,
            version,
            supersedes,
            validFrom,
            validTo,
          ],
        );
      const ids = await c.query(
        `SELECT uuid_generate_v4()::text AS a, uuid_generate_v4()::text AS b, uuid_generate_v4()::text AS c,
                uuid_generate_v4()::text AS d, uuid_generate_v4()::text AS e, uuid_generate_v4()::text AS f`,
      );
      const u = ids.rows[0] as Record<'a' | 'b' | 'c' | 'd' | 'e' | 'f', string>;
      await insert(
        u.a,
        students[0]!,
        'data_sharing',
        'APAAR ID consent',
        'approved',
        1,
        u.b,
        null,
        null,
      );
      await insert(
        u.c,
        students[1]!,
        'data_sharing',
        'APAAR ID consent',
        'approved',
        1,
        u.d,
        null,
        addDays(inst.start, 10),
      );
      await insert(
        u.e,
        students[1]!,
        'data_sharing',
        'APAAR ID consent',
        'denied',
        2,
        u.d,
        u.c,
        null,
        addDays(inst.start, 10),
      );
      await insert(u.f, students[2]!, 'photo_media', 'APAAR photo', 'approved', 1, u.f, null, null);
    }
    const program = (
      await c.query(
        `SELECT id::text FROM scholarship_programs WHERE tenant_id = $1 AND name = $2`,
        [CERT, GROUP_C_PROGRAM],
      )
    ).rows[0] as { id: string } | undefined;
    programId =
      program?.id ??
      (
        (
          await c.query(
            `INSERT INTO scholarship_programs (id, tenant_id, name, application_start_date, application_end_date,
                                               total_slots, amount_per_recipient, amount_per_recipient_cents, currency,
                                               status, academic_period_id)
             VALUES (uuid_generate_v4(), $1, $2, $3::date, $4::date, 10, 1000, 100000, 'INR', 'open', $5)
             RETURNING id::text`,
            [CERT, GROUP_C_PROGRAM, inst.start, inst.end, periodId],
          )
        ).rows[0] as { id: string }
      ).id;
    const applications: Array<[number, string, string | null]> = [
      [0, 'submitted', 'DL-AIT13-GC-1'],
      [1, 'under_review', null],
      [2, 'approved', null],
      [3, 'rejected', 'DL-AIT13-GC-4'],
    ];
    for (const [i, status, nsp] of applications) {
      await c.query(
        `INSERT INTO scholarship_applications (id, tenant_id, program_id, applicant_id, institution_id, status,
                                               financial_info)
         SELECT uuid_generate_v4(), $1, $2, $3, $4, $5, $6::jsonb
          WHERE NOT EXISTS (SELECT 1 FROM scholarship_applications WHERE tenant_id = $1 AND program_id = $2
                              AND applicant_id = $3)`,
        [
          CERT,
          programId,
          students[i]!,
          inst.id,
          status,
          JSON.stringify({
            familyIncome: GROUP_C_INCOME,
            ...(nsp ? { nspApplicationId: nsp } : {}),
          }),
        ],
      );
    }
  });
  check(
    h,
    'seed:statutory-group-c:fixtures',
    students.length === 4 && programId !== '' && other !== undefined,
    `CBSE-NOI-02: ${students.length} Group C children, program ${programId ? 'ready' : 'missing'}, unconfigured school ${other ? 'found' : 'missing'}`,
  );
  return {
    institutionId: inst.id,
    periodId,
    periodStart: inst.start,
    periodEnd: inst.end,
    unconfiguredInstitutionId: other?.id ?? null,
    programId,
    students,
    rateCents: GROUP_C_RATE_CENTS,
    aadhaar: GROUP_C_AADHAAR,
    familyIncome: GROUP_C_INCOME,
    nationalIds,
  };
}

export { principalFor };
