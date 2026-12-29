/**
 * Attendance export (POST /attendance/reports/export) at institution, class
 * and student scope, recomputed from student_attendance with holiday/break
 * days removed. Checks totals, every status count, both percentages and the
 * per-student rows.
 */
import { brief, check, q, S, staff, type T13 } from '../harness.js';
import {
  nonSchoolDays,
  tally,
  tallyByStudent,
  type AttendanceBucket,
  type AttendanceTally,
} from '../recompute.js';
import type { SeedResult } from '../seed-extra.js';

const FIELDS: Array<keyof AttendanceTally> = [
  'totalRecords',
  'presentCount',
  'absentCount',
  'excusedCount',
  'lateCount',
  'earlyDepartureCount',
  'attendancePercentage',
  'absencePercentage',
];

async function buckets(
  h: T13,
  where: { institutionId?: string; classId?: string; studentId?: string },
  from: string,
  to: string,
  exclude: Set<string>,
): Promise<AttendanceBucket[]> {
  const rows = await q<{ student_id: string; status: string; d: string; n: number }>(
    h,
    `SELECT student_id::text, status::text, date::text AS d, count(*)::int AS n FROM student_attendance
      WHERE tenant_id = $1 AND date BETWEEN $2 AND $3
        AND ($4::uuid IS NULL OR institution_id = $4) AND ($5::uuid IS NULL OR class_id = $5)
        AND ($6::uuid IS NULL OR student_id = $6)
      GROUP BY 1, 2, 3`,
    [S, from, to, where.institutionId ?? null, where.classId ?? null, where.studentId ?? null],
  );
  const by = new Map<string, AttendanceBucket>();
  for (const r of rows) {
    if (exclude.has(r.d)) continue;
    // #852: the rate is day level, so buckets keep their date.
    const k = `${r.student_id}|${r.status}|${r.d}`;
    const b = by.get(k) ?? { studentId: r.student_id, status: r.status, count: 0, date: r.d };
    b.count += r.n;
    by.set(k, b);
  }
  return [...by.values()];
}

export async function reconcileAttendanceExport(h: T13, seed: SeedResult): Promise<void> {
  const a = seed.attendance;
  if (!a || a.dates.length === 0) {
    check(h, 'report:attendance-export:seeded', false, 'no attendance class to export');
    return;
  }
  const from = a.dates[0]!;
  const to = a.dates[a.dates.length - 1]!;
  const events = await q<{ start: string; end: string }>(
    h,
    `SELECT start_date::text AS start, end_date::text AS "end" FROM academic_calendar_events
      WHERE tenant_id = $1 AND kind IN ('holiday', 'break') AND (institution_id IS NULL OR institution_id = $2)
        AND start_date <= $4 AND end_date >= $3`,
    [S, a.institutionId, from, to],
  );
  const exclude = nonSchoolDays(events, from, to);
  const [student] = await q<{ s: string }>(
    h,
    `SELECT student_id::text AS s FROM student_attendance
      WHERE tenant_id = $1 AND class_id = $2 AND status::text = 'EARLY_DEPARTURE' ORDER BY 1 LIMIT 1`,
    [S, a.classId],
  );
  const scopes = [
    {
      scope: 'institution',
      body: { institutionId: a.institutionId },
      where: { institutionId: a.institutionId },
    },
    { scope: 'class', body: { classId: a.classId }, where: { classId: a.classId } },
    ...(student
      ? [
          {
            scope: 'student',
            body: { classId: a.classId, studentId: student.s },
            where: { classId: a.classId, studentId: student.s },
          },
        ]
      : []),
  ];
  const admin = staff(h, 'admin');
  const evidence: Record<string, unknown> = { from, to, excluded: [...exclude] };
  for (const sc of scopes) {
    const id = `report:attendance-export:${sc.scope}`;
    const r = await h.ctx
      .api()
      .as(admin)
      .post('/api/v1/attendance/reports/export', {
        scope: sc.scope,
        startDate: from,
        endDate: to,
        ...sc.body,
      });
    if (r.status !== 200) {
      check(h, `${id}:generated`, false, brief(r));
      continue;
    }
    const got = r.json as AttendanceTally & {
      studentRows?: Array<AttendanceTally & { studentId: string }>;
    };
    const b = await buckets(h, sc.where, from, to, exclude);
    const want = tally(b);
    const bad = FIELDS.filter((f) => got[f] !== want[f]).map(
      (f) => `${f}: want ${want[f]} got ${got[f]}`,
    );
    check(
      h,
      `${id}:totals`,
      bad.length === 0,
      bad.join('; ') || `${want.totalRecords} records, ${want.attendancePercentage}%`,
    );
    const perStudent = tallyByStudent(b);
    const rows = got.studentRows ?? [];
    const rowProblems: string[] = [];
    for (const row of rows) {
      const w = perStudent.get(row.studentId);
      if (!w) {
        rowProblems.push(`${row.studentId}: not in source`);
        continue;
      }
      for (const f of FIELDS.filter((x) => x !== 'absencePercentage')) {
        if (row[f] !== w[f]) rowProblems.push(`${row.studentId}.${f}: want ${w[f]} got ${row[f]}`);
      }
    }
    for (const sid of perStudent.keys()) {
      if (!rows.some((r) => r.studentId === sid)) rowProblems.push(`${sid}: missing`);
    }
    check(
      h,
      `${id}:student-rows`,
      rowProblems.length === 0,
      `${rows.length} rows vs ${perStudent.size} source students; ${rowProblems.slice(0, 5).join('; ') || 'all equal'}`,
    );
    evidence[sc.scope] = { records: want.totalRecords, students: perStudent.size };
  }
  if (a.holiday) {
    // The declared holiday alone: nothing counts.
    const r = await h.ctx.api().as(admin).post('/api/v1/attendance/reports/export', {
      scope: 'class',
      classId: a.classId,
      startDate: a.holiday,
      endDate: a.holiday,
    });
    const total = (r.json as { totalRecords?: number } | undefined)?.totalRecords;
    check(
      h,
      'report:attendance-export:holiday-excluded',
      r.status === 200 && total === 0,
      `holiday ${a.holiday} -> ${r.status} totalRecords ${String(total)}`,
    );
  }
  h.evidence['attendanceExport'] = evidence;
}
