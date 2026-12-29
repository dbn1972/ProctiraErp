/**
 * The simulated year: the academic-year boundary in IST, the sampled classes,
 * the fee structure with its instalments, the day-by-day loop (attendance on
 * school days, holiday probes, payments, reminders, exams) and the checks at
 * every month, term and year end, each recomputed from SQL and from what the
 * harness itself sent.
 */
import { randomUUID } from 'node:crypto';

import { addDays, dateRange, istInstant, markFor, schoolDaysIn, type Month } from '../calendar.js';
import { diffAttendance, equalParts, expectedDues, tallyAttendance } from '../recompute.js';
import { brief, S, type SampleClass, type World } from '../world.js';

import { createExam, examSevenDayRule, publishExam, startExam } from './exams.js';
import { attendanceBody } from './setup.js';

const FACE_CENTS = 4_800_000;

/** Sampled sections of the simulated year: (grade code, section name). */
const SAMPLE: Array<[string, string]> = [
  ['6', 'A'],
  ['10', 'A'],
  ['12', 'A (Commerce)'],
];
const PROBE: [string, string] = ['7', 'B'];

async function classOf(w: World, gradeCode: string, name: string): Promise<SampleClass | null> {
  const [c] = await w.q<{ id: string }>(
    `SELECT c.id::text AS id FROM classes c JOIN grades g ON g.id = c.grade_id
      WHERE c.tenant_id = $1 AND c.academic_period_id = $2 AND c.institution_id = $3
        AND g.code = $4 AND c.name = $5 AND c.deleted_at IS NULL`,
    [S, w.periodId, w.institutionId, gradeCode, name],
  );
  if (!c) return null;
  return {
    key: `${gradeCode}-${String(name.split(' ')[0])}`,
    gradeCode,
    name,
    id: c.id,
    students: [],
  };
}

async function roster(w: World, classId: string): Promise<string[]> {
  return (
    await w.q<{ id: string }>(
      `SELECT student_id::text AS id FROM enrollments WHERE tenant_id = $1 AND class_id = $2
          AND academic_period_id = $3 AND status = 'ENROLLED' ORDER BY 1`,
      [S, classId, w.periodId],
    )
  ).map((r) => r.id);
}

/** Year start: IST boundary cases, period activation, sample and fresh students. */
export async function yearBoundary(w: World): Promise<void> {
  const { plan, rec } = w;
  const first = plan.startDate;
  const last = plan.previousEndDate;
  for (const s of SAMPLE) {
    const c = await classOf(w, s[0], s[1]);
    if (c) w.sample.push(c);
  }
  w.probeClass = await classOf(w, PROBE[0], PROBE[1]);
  rec.record('setup:sample-classes', w.sample.length === SAMPLE.length && Boolean(w.probeClass), {
    detail: `sampled ${w.sample.map((c) => c.key).join(', ')}; holiday probe ${w.probeClass?.key ?? 'missing'}`,
  });
  // The school opens the new year on the last evening of the old one.
  await w.at(istInstant(last, 23, 30));
  await w.must(
    w.as('admin').put(`/api/v1/academic-periods/${w.periodId}`, { status: 'active' }),
    'activate year',
  );
  await w.must(
    w.as('admin').put(`/api/v1/academic-periods/${String(w.termIds[0])}`, { status: 'active' }),
    'activate term 1',
  );
  // Fresh students (version-4 ids, AIT-T05-004) join the first sampled class: exam candidates.
  const c0 = w.sample[0];
  if (c0) {
    const [grade] = await w.q<{ grade_id: string }>(
      `SELECT grade_id::text AS grade_id FROM classes WHERE id = $1`,
      [c0.id],
    );
    for (let i = 0; i < 6; i++) {
      const st = await w.must<{ id: string }>(
        w.as('admin').post('/api/v1/students', {
          firstName: 'Aitest',
          lastName: `T6Year${randomUUID().slice(0, 6)}`,
          dateOfBirth: '2016-06-15',
          gender: i % 2 === 0 ? 'female' : 'male',
        }),
        'create student',
      );
      await w.must(
        w.as('admin').post('/api/v1/enrollments', {
          studentId: st.id,
          institutionId: w.institutionId,
          gradeId: grade!.grade_id,
          classId: c0.id,
          academicPeriodId: w.periodId,
          enrolledAt: first,
        }),
        'enrol fresh student',
      );
      w.freshStudents.push(st.id);
    }
  }
  for (const c of w.sample) c.students = await roster(w, c.id);
  if (w.probeClass) w.probeClass.students = await roster(w, w.probeClass.id);
  const c = w.sample[0]!;
  const records = c.students.map((studentId) => ({ studentId, status: markFor(studentId, first) }));

  await w.at(istInstant(last, 23, 45));
  const early = await w
    .as('admin')
    .post('/api/v1/attendance/student/bulk', attendanceBody(w, w.periodId, c.id, first, records));
  rec.record('ayb:att:day-one-at-2345-ist-refused', early.status === 422, {
    detail: `23:45 IST ${last} (${istInstant(last, 23, 45).toISOString()}), new year ${first} -> ${brief(early)}`,
  });
  const before = await w
    .as('admin')
    .post(
      '/api/v1/attendance/student/bulk',
      attendanceBody(w, w.periodId, c.id, last, records.slice(0, 2)),
    );
  rec.record('ayb:att:old-date-on-new-year-refused', before.status === 422, {
    detail: `date ${last} on the new year (starts ${first}) -> ${brief(before)}`,
  });

  await w.at(istInstant(first, 0, 15));
  const ok = await w
    .as('admin')
    .post('/api/v1/attendance/student/bulk', attendanceBody(w, w.periodId, c.id, first, records));
  const okBody = ok.json as { summary?: { totalErrors?: number } } | undefined;
  rec.record(
    'ayb:att:day-one-at-0015-ist-accepted',
    ok.status === 201 && okBody?.summary?.totalErrors === 0,
    {
      detail: `00:15 IST ${first} (${istInstant(first, 0, 15).toISOString()}, UTC date ${last}) -> ${brief(ok)}`,
    },
  );
  if (ok.status === 201) remember(w, c.id, first, records);
  const after = await w
    .as('admin')
    .post(
      '/api/v1/attendance/student/bulk',
      attendanceBody(w, w.sourcePeriodId, c.id, first, records.slice(0, 2)),
    );
  rec.record('ayb:att:new-date-on-old-year-refused', after.status >= 400 && after.status < 500, {
    detail: `date ${first} on the old year (ended ${last}) -> ${brief(after)}`,
  });
  await w.must(
    w.as('admin').put(`/api/v1/academic-periods/${w.sourcePeriodId}`, { status: 'inactive' }),
    'close the old year',
  );
}

function remember(
  w: World,
  classId: string,
  date: string,
  records: Array<{ studentId: string; status: string }>,
) {
  const byDate = w.sent.get(classId) ?? new Map<string, Map<string, string>>();
  byDate.set(date, new Map(records.map((r) => [r.studentId, r.status])));
  w.sent.set(classId, byDate);
}

/** Day one, 10:00 IST: the bursar sets up the year's tuition with four instalments. */
export async function feesSetup(w: World): Promise<void> {
  const { plan, rec } = w;
  await w.at(istInstant(plan.startDate, 10, 0));
  const c = w.sample[0]!;
  const [cls] = await w.q<{ grade_id: string }>(
    `SELECT grade_id::text AS grade_id FROM classes WHERE id = $1`,
    [c.id],
  );
  const structure = await w.must<{ id: string }>(
    w.as('bursar').post('/api/v1/fees/structures', {
      code: `AIT6-TUI-${randomUUID().slice(0, 6)}`,
      name: `Tuition ${plan.label} Class ${c.gradeCode} ${c.name}`,
      category: 'tuition',
      term: 'annual',
      amountCents: FACE_CENTS,
      institutionId: w.institutionId,
      academicPeriodId: w.periodId,
      gradeId: cls!.grade_id,
      classId: c.id,
      validFrom: plan.startDate,
      validTo: plan.endDate,
    }),
    'create fee structure',
  );
  w.fees.structureId = structure.id;
  w.fees.classId = c.id;
  const inst = await w.as('bursar').post(`/api/v1/fees/structures/${structure.id}/instalments`, {
    partCount: plan.instalments.length,
    dueOffsetDays: plan.instalments.map((i) => i.dueOffsetDays),
    labels: plan.instalments.map((i) => i.label),
  });
  const rows =
    ((inst.json as { data?: unknown[] } | unknown[] | undefined) &&
      (Array.isArray(inst.json) ? inst.json : (inst.json as { data?: unknown[] }).data)) ??
    [];
  const list = (rows as Array<{ sequence: number; amountCents: number; dueDate: string }>).sort(
    (a, b) => a.sequence - b.sequence,
  );
  w.fees.instalments = list.map((r) => ({
    sequence: r.sequence,
    amountCents: r.amountCents,
    dueDate: r.dueDate,
  }));
  const wantDates = plan.instalments.map((i) => i.dueDate);
  const wantAmounts = equalParts(FACE_CENTS, plan.instalments.length);
  rec.record(
    'fees:instalment-schedule',
    inst.status < 300 &&
      JSON.stringify(list.map((r) => r.dueDate)) === JSON.stringify(wantDates) &&
      JSON.stringify(list.map((r) => r.amountCents)) === JSON.stringify(wantAmounts),
    {
      detail: `-> ${inst.status}; due ${list.map((r) => r.dueDate).join(', ')} (want ${wantDates.join(', ')}); amounts ${list.map((r) => r.amountCents).join(', ')}`,
    },
  );
  if (plan.leapDay) {
    rec.record(`leap:fees:instalment-due-${plan.leapDay}`, list.at(-1)?.dueDate === plan.leapDay, {
      detail: `last instalment offset ${String(plan.instalments.at(-1)?.dueOffsetDays)} days from ${plan.startDate} -> ${String(list.at(-1)?.dueDate)}`,
    });
  }
  // A grade-level fee of the new year must bill only this year's students of that grade
  // (previewed only; the simulation bills the class structure above).
  const gradeFee = await w.must<{ id: string }>(
    w.as('bursar').post('/api/v1/fees/structures', {
      code: `AIT6-ACT-${randomUUID().slice(0, 6)}`,
      name: `Activity fee ${plan.label} Class ${c.gradeCode}`,
      category: 'activity',
      term: 'annual',
      amountCents: 250_000,
      institutionId: w.institutionId,
      academicPeriodId: w.periodId,
      gradeId: cls!.grade_id,
      validFrom: plan.startDate,
      validTo: plan.endDate,
    }),
    'create grade-level fee structure',
  );
  const preview = await w
    .as('bursar')
    .post(`/api/v1/fees/structures/${gradeFee.id}/bulk-invoice/preview`, {
      gradeId: cls!.grade_id,
    });
  const [gradeRoster] = await w.q<{ n: string; any_period: string }>(
    `SELECT count(DISTINCT student_id) FILTER (WHERE academic_period_id = $3)::text AS n,
            count(DISTINCT student_id)::text AS any_period
       FROM enrollments WHERE tenant_id = $1 AND grade_id = $2 AND status = 'ENROLLED'`,
    [S, cls!.grade_id, w.periodId],
  );
  const toCreate = (preview.json as { toCreateCount?: number } | undefined)?.toCreateCount;
  rec.record(
    'fees:grade-scope-uses-structure-year',
    preview.status === 200 && toCreate === Number(gradeRoster?.n),
    {
      detail: `preview by grade ${c.gradeCode} for a ${plan.label} structure -> ${brief(preview)}; ENROLLED in grade ${c.gradeCode} in ${plan.label}: ${String(gradeRoster?.n)}, in any year: ${String(gradeRoster?.any_period)}`,
    },
  );
  const bulk = await w
    .as('bursar')
    .post(`/api/v1/fees/structures/${structure.id}/bulk-invoice`, { classId: c.id });
  const created =
    (
      bulk.json as {
        created?: Array<{
          id: string;
          studentId: string;
          amountCents: number;
          dueAt: string | null;
        }>;
      }
    )?.created ?? [];
  w.fees.invoices = created.map((i) => ({
    id: i.id,
    studentId: i.studentId,
    amountCents: i.amountCents,
  }));
  w.fees.invoices.sort((a, b) => a.studentId.localeCompare(b.studentId));
  const wantDue = `${String(wantDates[0])}T00:00:00.000Z`;
  rec.record(
    'fees:bulk-invoice-class-roster',
    bulk.status < 300 &&
      created.length === c.students.length &&
      created.every((i) => i.dueAt === wantDue),
    {
      detail: `-> ${bulk.status}; ${created.length} invoices for ${c.students.length} ENROLLED; dueAt ${[...new Set(created.map((i) => i.dueAt))].join(', ')} (first instalment ${wantDue})`,
    },
  );
  rec.record('fees:late-fee-rule', 'skip', {
    reason:
      'no late-fee rule exists in the fees module (no late fee / penalty field in fee structures, invoices or fees-service.ts); late payments are checked through dues and overdue figures only',
  });
}

interface Planned {
  date: string;
  invoiceId: string;
  amountCents: number;
  n: number;
}

/** Payment behaviour by invoice position: early full, on-time parts, late parts, one late half payment. */
export function paymentPlan(w: World): Planned[] {
  const out: Planned[] = [];
  const inst = w.fees.instalments;
  w.fees.invoices.forEach((inv, i) => {
    const g = i % 4;
    if (g === 0)
      out.push({
        date: addDays(w.plan.startDate, 5),
        invoiceId: inv.id,
        amountCents: inv.amountCents,
        n: 1,
      });
    if (g === 1)
      inst.forEach((p, k) =>
        out.push({ date: p.dueDate, invoiceId: inv.id, amountCents: p.amountCents, n: k + 1 }),
      );
    if (g === 2)
      inst.forEach((p, k) =>
        out.push({
          date: addDays(p.dueDate, 25),
          invoiceId: inv.id,
          amountCents: p.amountCents,
          n: k + 1,
        }),
      );
    if (g === 3)
      out.push({
        date: addDays(w.plan.endDate, -11),
        invoiceId: inv.id,
        amountCents: Math.floor(inv.amountCents / 2),
        n: 1,
      });
  });
  return out;
}

async function payDay(w: World, date: string, plan: Planned[], failures: string[]) {
  const due = plan.filter((p) => p.date === date);
  if (due.length === 0) return;
  await w.at(istInstant(date, 11, 0));
  for (const p of due) {
    const r = await w.as('bursar').post(`/api/v1/fees/invoices/${p.invoiceId}/pay`, {
      method: 'cash',
      amountCents: p.amountCents,
      idempotencyKey: `aitest-t06-${p.invoiceId}-${p.n}`,
      reference: `T06-${date}-${p.n}`,
    });
    w.fees.payments.push({
      invoiceId: p.invoiceId,
      amountCents: p.amountCents,
      paidAt: w.clock.now(),
      status: r.status,
    });
    if (r.status >= 300) failures.push(`${date} ${p.invoiceId.slice(0, 8)}: ${brief(r)}`);
  }
}

async function overdueFeed(w: World) {
  const r = await w.as('bursar').get('/api/v1/fees/reminders/overdue');
  const data = ((r.json as { data?: Array<{ invoiceId: string }> } | undefined)?.data ?? []).map(
    (d) => d.invoiceId,
  );
  return { status: r.status, ids: new Set(data) };
}

/** IST boundary of the first due date: not overdue during the due day (IST)... */
async function notOverdueOnDueDay(w: World, dueDate: string) {
  const ours = new Set(w.fees.invoices.map((i) => i.id));
  await w.at(istInstant(dueDate, 6, 0));
  const morning = await overdueFeed(w);
  const listedOnDueDay = [...morning.ids].filter((id) => ours.has(id));
  w.rec.record(
    'ist:fees:not-overdue-on-due-date',
    morning.status === 200 && listedOnDueDay.length === 0,
    {
      detail: `06:00 IST ${dueDate} (${istInstant(dueDate, 6, 0).toISOString()}): ${listedOnDueDay.length} of our ${ours.size} invoices due ${dueDate} listed overdue`,
    },
  );
}

/** ...and overdue from the first minutes of the next IST day. */
async function overdueFromNextDay(w: World, dueDate: string) {
  await w.at(istInstant(addDays(dueDate, 1), 0, 15));
  const st = await feesState(w);
  const want = expectedDues(st.invoices, st.payments, w.fees.instalments, w.clock.now())
    .invoices.filter((i) => i.overdueCents > 0)
    .map((i) => i.invoiceId);
  const next = await overdueFeed(w);
  const missing = want.filter((id) => !next.ids.has(id));
  w.rec.record(
    'ist:fees:overdue-from-next-ist-day',
    next.status === 200 && missing.length === 0 && want.length > 0,
    {
      detail: `00:15 IST ${addDays(dueDate, 1)}: ${want.length} invoices with an unpaid first instalment, ${missing.length} missing from the overdue feed`,
    },
  );
}

/** One reminder per invoice, channel and (school) day: two runs in one IST day that straddle UTC midnight. */
async function reminderDay(w: World, day: string) {
  const target = w.fees.invoices[3];
  if (!target) return;
  const send = async () =>
    w.as('bursar').post('/api/v1/fees/reminders/send', {
      invoiceIds: [target.id],
      channels: ['email'],
      minOverdueDays: 1,
    });
  await w.at(istInstant(day, 0, 15));
  const a = await send();
  await w.at(istInstant(day, 9, 0));
  const b = await send();
  const [n] = await w.q<{ n: string }>(
    `SELECT count(*)::text AS n FROM fee_reminder_send_audits WHERE tenant_id = $1 AND invoice_id = $2 AND channel = 'email'`,
    [S, target.id],
  );
  w.rec.record(
    'ist:fees:one-reminder-per-ist-day',
    a.status === 200 && b.status === 200 && n?.n === '1',
    {
      detail: `00:15 IST and 09:00 IST on ${day} (UTC days ${istInstant(day, 0, 15).toISOString().slice(0, 10)} and ${istInstant(day, 9, 0).toISOString().slice(0, 10)}): ${String(n?.n)} email audits; runs ${a.status}/${b.status}`,
    },
  );
}

async function markDay(w: World, date: string, errors: string[]) {
  await w.at(istInstant(date, 9, 30));
  for (const c of w.sample) {
    const records = c.students.map((studentId) => ({
      studentId,
      status: markFor(studentId, date),
    }));
    const r = await w
      .as('admin')
      .post('/api/v1/attendance/student/bulk', attendanceBody(w, w.periodId, c.id, date, records));
    const body = r.json as { summary?: { totalErrors?: number } } | undefined;
    if (r.status !== 201 || body?.summary?.totalErrors !== 0)
      errors.push(`${date} ${c.key}: ${brief(r)}`);
    else remember(w, c.id, date, records);
  }
}

async function holidayProbe(w: World, date: string, name: string) {
  const c = w.probeClass;
  if (!c) return;
  await w.at(istInstant(date, 9, 35));
  const records = c.students.slice(0, 3).map((studentId) => ({ studentId, status: 'PRESENT' }));
  const r = await w
    .as('admin')
    .post('/api/v1/attendance/student/bulk', attendanceBody(w, w.periodId, c.id, date, records));
  const [n] = await w.q<{ n: string }>(
    `SELECT count(*)::text AS n FROM student_attendance WHERE tenant_id = $1 AND class_id = $2 AND date = $3`,
    [S, c.id, date],
  );
  w.rec.record(`att:holiday-refused:${date}`, r.status >= 400 && r.status < 500 && n?.n === '0', {
    detail: `${name} (${date}, a weekday): bulk attendance for ${records.length} students -> ${brief(r)}; rows stored ${String(n?.n)}`,
  });
}

async function attendanceCheck(
  w: World,
  label: string,
  from: string,
  to: string,
  withDays: boolean,
) {
  for (const c of w.sample) {
    const sent = [...(w.sent.get(c.id) ?? new Map<string, Map<string, string>>()).entries()]
      .filter(([d]) => d >= from && d <= to)
      .flatMap(([date, m]) =>
        [...m.entries()].map(([studentId, status]) => ({ studentId, date, status })),
      );
    const rows = await w.q<{ studentId: string; status: string; date: string }>(
      `SELECT student_id::text AS "studentId", status, to_char(date, 'YYYY-MM-DD') AS date
         FROM student_attendance
        WHERE tenant_id = $1 AND class_id = $2 AND date BETWEEN $3 AND $4`,
      [S, c.id, from, to],
    );
    const api = await w.as('admin').get('/api/v1/attendance/percentage', {
      query: { scope: 'class', classId: c.id, startDate: from, endDate: to },
    });
    const want = tallyAttendance(sent);
    const sqlTally = tallyAttendance(rows);
    const apiDiff =
      api.status === 200 ? diffAttendance(api.json as Record<string, unknown>, want) : brief(api);
    const sqlDiff =
      JSON.stringify(sqlTally) === JSON.stringify(want)
        ? ''
        : `SQL ${JSON.stringify(sqlTally)} != sent ${JSON.stringify(want)}`;
    w.rec.record(`att:${label}:${c.key}:report`, api.status === 200 && !apiDiff && !sqlDiff, {
      detail: `${from}..${to}: sent ${want.total} records (${want.attendancePercentage}%); API ${apiDiff || 'matches'}; ${sqlDiff || 'SQL matches'}`,
    });
    if (withDays) {
      const days = [...new Set(rows.map((r) => r.date))].sort();
      const want2 = schoolDaysIn(w.plan, from, to);
      const extra = days.filter((d) => !want2.includes(d));
      const missing = want2.filter((d) => !days.includes(d));
      w.rec.record(
        `att:${label}:${c.key}:school-days`,
        extra.length === 0 && missing.length === 0,
        {
          detail: `${want2.length} school days; recorded on ${days.length}; extra ${extra.join(',') || 'none'}; missing ${missing.join(',') || 'none'}`,
        },
      );
    }
  }
}

async function feesState(w: World) {
  const ids = w.fees.invoices.map((i) => i.id);
  const invoices = await w.q<{
    id: string;
    student_id: string;
    class_id: string | null;
    amount_cents: number;
    status: string;
  }>(
    `SELECT id::text AS id, student_id::text AS student_id, class_id::text AS class_id, amount_cents, status
       FROM parent_fee_invoices WHERE tenant_id = $1 AND id = ANY($2::uuid[])`,
    [S, ids],
  );
  const payments = await w.q<{ invoice_id: string; amount_cents: number; paid_at: Date }>(
    `SELECT invoice_id::text AS invoice_id, amount_cents, paid_at FROM parent_fee_payments
      WHERE tenant_id = $1 AND invoice_id = ANY($2::uuid[]) AND status = 'succeeded'`,
    [S, ids],
  );
  return {
    invoices: invoices.map((i) => ({
      id: i.id,
      studentId: i.student_id,
      classId: i.class_id,
      amountCents: i.amount_cents,
      status: i.status,
    })),
    payments: payments.map((p) => ({
      invoiceId: p.invoice_id,
      amountCents: p.amount_cents,
      paidAt: new Date(p.paid_at),
    })),
  };
}

type DuesRow = {
  classId: string;
  openCount: number;
  overdueCount: number;
  openCents: number;
  overdueCents: number;
};

async function duesRow(
  w: World,
  asOf?: string,
): Promise<{ status: number; row: DuesRow | undefined; raw: string }> {
  const r = await w.as('bursar').get('/api/v1/fees/reports/dues', { query: asOf ? { asOf } : {} });
  const rows = (r.json as { byClass?: DuesRow[] } | undefined)?.byClass ?? [];
  return { status: r.status, row: rows.find((x) => x.classId === w.fees.classId), raw: brief(r) };
}

async function feesMonthEnd(w: World, m: Month) {
  if (!w.fees.structureId) return;
  const now = w.clock.now();
  const st = await feesState(w);
  const want = expectedDues(st.invoices, st.payments, w.fees.instalments, now);
  const dues = await duesRow(w);
  const got = dues.row ?? {
    openCount: 0,
    openCents: 0,
    overdueCount: 0,
    overdueCents: 0,
    classId: '',
  };
  w.rec.record(
    `fees:${m.ym}:dues-open`,
    dues.status === 200 && got.openCount === want.openCount && got.openCents === want.openCents,
    {
      detail: `dues report at ${now.toISOString()}: open ${got.openCount}/${got.openCents}; expected ${want.openCount}/${want.openCents} (face - payments to date)`,
    },
  );
  w.rec.record(
    `fees:${m.ym}:dues-overdue`,
    dues.status === 200 &&
      got.overdueCount === want.overdueCount &&
      got.overdueCents === want.overdueCents,
    {
      detail: `overdue ${got.overdueCount}/${got.overdueCents}; expected ${want.overdueCount}/${want.overdueCents} (instalments past their IST due date minus payments; instalments due ${w.fees.instalments.map((i) => i.dueDate).join(', ')})`,
    },
  );
  const tb = await w.as('bursar').get('/api/v1/fees/ledger/trial-balance');
  const t = tb.json as { debitCents?: number; creditCents?: number } | undefined;
  const ar = await w.q<{ invoice_id: string; net: string }>(
    `SELECT invoice_id::text AS invoice_id,
            (sum(CASE WHEN side = 'debit' THEN amount_cents ELSE 0 END) - sum(CASE WHEN side = 'credit' THEN amount_cents ELSE 0 END))::text AS net
       FROM fee_ledger_entries WHERE tenant_id = $1 AND account = 'accounts_receivable' AND invoice_id = ANY($2::uuid[])
      GROUP BY 1`,
    [S, w.fees.invoices.map((i) => i.id)],
  );
  const arBy = new Map(ar.map((r) => [r.invoice_id, Number(r.net)]));
  const wrongAr = want.invoices.filter((i) => (arBy.get(i.invoiceId) ?? 0) !== i.outstandingCents);
  w.rec.record(
    `fees:${m.ym}:ledger-balanced`,
    tb.status === 200 && t?.debitCents === t?.creditCents && wrongAr.length === 0,
    {
      detail: `trial balance debit ${String(t?.debitCents)} credit ${String(t?.creditCents)}; ${wrongAr.length} invoices whose receivable balance differs from face - payments`,
    },
  );
  const asOf = addDays(m.last, 1);
  const snap = await duesRow(w, asOf);
  w.fees.snapshots.set(asOf, { ym: m.ym, report: snap.row ?? null });
}

/** Year end: every month's "as of" dues report must read the same as when it was first taken. */
export async function duesReplay(w: World): Promise<void> {
  for (const [asOf, snap] of w.fees.snapshots) {
    const now = await duesRow(w, asOf);
    const same = JSON.stringify(now.row ?? null) === JSON.stringify(snap.report);
    w.rec.record(`fees:asof-replay:${snap.ym}`, now.status === 200 && same, {
      detail: `asOf=${asOf}: at month end ${JSON.stringify(snap.report)}; at year end ${JSON.stringify(now.row ?? null)}`,
    });
  }
}

/** One month of the year, day by day, then the period-end checks. */
export async function simulateMonth(w: World, m: Month, payments: Planned[]): Promise<void> {
  const { plan } = w;
  const attErrors: string[] = [];
  const payFailures: string[] = [];
  const closedStarts = new Map<string, string>();
  for (const e of plan.events) {
    if (e.kind !== 'holiday' && e.kind !== 'break') continue;
    const firstWeekday = dateRange(e.startDate, e.endDate).find((d) =>
      plan.weekdayNonSchoolDays.includes(d),
    );
    if (firstWeekday) closedStarts.set(firstWeekday, e.name);
  }
  const inst1 = w.fees.instalments[0]?.dueDate;
  for (const date of dateRange(m.first, m.last)) {
    // The day's actions in IST time order, so the clock only moves forward.
    const acts: Array<[number, () => Promise<void>]> = [];
    if (inst1 && date === addDays(inst1, 1)) acts.push([15, () => overdueFromNextDay(w, inst1)]);
    if (inst1 && date === addDays(inst1, 3)) acts.push([15, () => reminderDay(w, date)]);
    if (date === inst1) acts.push([360, () => notOverdueOnDueDay(w, date)]);
    if (plan.schoolDays.includes(date)) acts.push([570, () => markDay(w, date, attErrors)]);
    const closed = closedStarts.get(date);
    if (closed) acts.push([575, () => holidayProbe(w, date, closed)]);
    for (const e of plan.exams) {
      if (date === e.createOn) {
        acts.push([15, () => examSevenDayRule(w, e)]);
        acts.push([600, () => createExam(w, e)]);
      }
      if (date === e.sessionDates[0]) acts.push([540, () => startExam(w, e)]);
      if (date === e.publishOn) acts.push([600, () => publishExam(w, e)]);
    }
    acts.push([660, () => payDay(w, date, payments, payFailures)]);
    acts.sort((a, b) => a[0] - b[0]);
    for (const [, run] of acts) await run();
  }
  w.rec.record(`att:${m.ym}:recorded`, attErrors.length === 0, {
    detail: `${schoolDaysIn(plan, m.first, m.last).length} school days x ${w.sample.length} classes; ${attErrors.slice(0, 3).join(' | ') || 'all 201, no per-student errors'}`,
  });
  if (payments.some((p) => p.date >= m.first && p.date <= m.last)) {
    w.rec.record(`fees:${m.ym}:payments-recorded`, payFailures.length === 0, {
      detail: `${payments.filter((p) => p.date >= m.first && p.date <= m.last).length} payments; ${payFailures.slice(0, 3).join(' | ') || 'all 2xx'}`,
    });
  }
  await w.at(istInstant(m.last, 23, 55));
  await attendanceCheck(w, m.ym, m.first, m.last, true);
  await feesMonthEnd(w, m);
  for (const [i, t] of plan.terms.entries()) {
    if (t.endDate !== m.last) continue;
    await attendanceCheck(w, `term${i + 1}`, t.startDate, t.endDate, false);
    const next = w.termIds[i + 1];
    if (next) {
      await w.at(istInstant(addDays(m.last, 1), 0, 5));
      await w.must(
        w
          .as('admin')
          .put(`/api/v1/academic-periods/${String(w.termIds[i])}`, { status: 'inactive' }),
        'close term',
      );
      await w.must(
        w.as('admin').put(`/api/v1/academic-periods/${next}`, { status: 'active' }),
        'open term',
      );
    }
  }
}

/** Year end: the whole leap year in one report (366 days, the range cap). */
export async function yearEnd(w: World): Promise<void> {
  const { plan } = w;
  await w.at(istInstant(plan.endDate, 23, 56));
  await attendanceCheck(w, 'year', plan.startDate, plan.endDate, false);
  if (plan.leapDay) {
    const c = w.sample[0]!;
    const r = await w.as('admin').get('/api/v1/attendance/percentage', {
      query: { scope: 'class', classId: c.id, startDate: plan.startDate, endDate: plan.endDate },
    });
    w.rec.record('leap:att:year-report-366-days', r.status === 200, {
      detail: `${plan.startDate}..${plan.endDate} is 366 days (cap MAX_ATTENDANCE_RANGE_DAYS 366) -> ${r.status}`,
    });
    const [leapRows] = await w.q<{ n: string }>(
      `SELECT count(*)::text AS n FROM student_attendance WHERE tenant_id = $1 AND class_id = $2 AND date = $3`,
      [S, c.id, plan.leapDay],
    );
    w.rec.record(
      `leap:att:recorded-on-${plan.leapDay}`,
      Number(leapRows?.n) === c.students.length,
      {
        detail: `${String(leapRows?.n)} rows on ${plan.leapDay} for ${c.students.length} students (a school day: Sports day event)`,
      },
    );
  }
  await duesReplay(w);
}

/** After the closing rollover: the next year starts with no attendance and the old dues stay collectible. */
export async function afterRollover(w: World): Promise<void> {
  const { plan } = w;
  await w.at(istInstant(plan.next.startDate, 10, 0));
  const [att] = await w.q<{ n: string }>(
    `SELECT count(*)::text AS n FROM student_attendance WHERE tenant_id = $1 AND academic_period_id = $2`,
    [S, w.nextPeriodId],
  );
  const c = w.sample[0]!;
  const [moved] = await w.q<{ class_id: string }>(
    `SELECT class_id::text AS class_id FROM enrollments WHERE tenant_id = $1 AND academic_period_id = $2
        AND student_id = $3 AND status = 'ENROLLED'`,
    [S, w.nextPeriodId, c.students[0]],
  );
  const pct = moved
    ? await w.as('admin').get('/api/v1/attendance/percentage', {
        query: {
          scope: 'class',
          classId: moved.class_id,
          startDate: plan.next.startDate,
          endDate: addDays(plan.next.startDate, 29),
        },
      })
    : undefined;
  const total = (pct?.json as { totalRecords?: number } | undefined)?.totalRecords;
  w.rec.record(
    'rollover:out:attendance-starts-clean',
    att?.n === '0' && pct?.status === 200 && total === 0,
    {
      detail: `${String(att?.n)} attendance rows in ${plan.next.label}; first-month report for a promoted student's new class -> ${String(pct?.status)} totalRecords ${String(total)}`,
    },
  );
  const st = await feesState(w);
  const want = expectedDues(st.invoices, st.payments, w.fees.instalments, w.clock.now());
  const dues = await duesRow(w);
  w.rec.record(
    'rollover:out:dues-carried-forward',
    dues.status === 200 &&
      dues.row?.openCount === want.openCount &&
      dues.row?.openCents === want.openCents &&
      want.openCount > 0,
    {
      detail: `after rollover: dues report open ${String(dues.row?.openCount)}/${String(dues.row?.openCents)} for ${plan.label} invoices; expected ${want.openCount}/${want.openCents}`,
    },
  );
}
