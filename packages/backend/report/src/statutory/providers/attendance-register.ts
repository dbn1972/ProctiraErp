/**
 * Monthly attendance register export (PDF, XLSX, CSV) for one class and month:
 * a student × day grid, program decision j:
 * - Day-level marks only (`period_id IS NULL AND subject_id IS NULL`).
 * - Holidays and breaks of the academic calendar show H and are not counted.
 * - Present = PRESENT + LATE + 0.5 × EARLY_DEPARTURE; attendance % = present ÷
 *   days marked for the student (db/sql/042 rule). EXCUSED is shown and counted
 *   in days marked, never as present or absent.
 * - Rows: students on the class roll at any time in the month (ENROLLED, or
 *   exited inside or after the month) plus any student with a day-level mark in
 *   the class that month (a mid-month class move keeps the old register whole).
 * No date of birth, national id or contact detail is printed.
 */
import { NotFoundError } from '@proctira/common';
import type { PgQueryable } from '@proctira/database';

import type { ReportColumn } from '../../generators.js';
import { CATALOGUE_FETCH_LIMIT } from '../../providers.js';
import { readCustomText, STUDENT_FIELD_KEYS } from '../field-keys.js';
import { requireMonth, requireUuid } from '../filters.js';
import type { StatutoryOutput, StatutorySchoolScope } from '../types.js';

import {
  assertSchoolInScope,
  compareRoll,
  fullName,
  loadHolidayDates,
  loadInstitution,
  schoolsParam,
  udiseCodeOf,
} from './common.js';

export const ATTENDANCE_MARK: Readonly<Record<string, string>> = {
  PRESENT: 'P',
  ABSENT: 'A',
  LATE: 'L',
  EXCUSED: 'E',
  EARLY_DEPARTURE: 'ED',
};

export const HOLIDAY_MARK = 'H';

interface ClassRow {
  id: string;
  name: string;
  institution_id: string;
  grade_name: string;
}

export function validateAttendanceRegisterFilters(filters: Record<string, unknown>): void {
  requireUuid(filters, 'classId');
  requireMonth(filters);
}

async function loadClass(
  client: PgQueryable,
  tenantId: string,
  classId: string,
): Promise<ClassRow> {
  const { rows } = await client.query(
    `SELECT c.id::text AS id, c.name, c.institution_id::text AS institution_id, g.name AS grade_name
       FROM classes c
       JOIN grades g ON g.id = c.grade_id AND g.tenant_id = c.tenant_id
      WHERE c.tenant_id = $1 AND c.id = $2::uuid AND c.deleted_at IS NULL`,
    [tenantId, classId],
  );
  const row = rows[0] as ClassRow | undefined;
  if (!row) throw new NotFoundError(`Class '${classId}' not found`);
  return row;
}

/** The class, 404 when it is missing or (S-1) of a school outside `schools`. */
async function loadClassInScope(
  client: PgQueryable,
  tenantId: string,
  classId: string,
  schools: StatutorySchoolScope,
): Promise<ClassRow> {
  const cls = await loadClass(client, tenantId, classId);
  assertSchoolInScope(schools, cls.institution_id, `Class '${classId}' not found`);
  return cls;
}

export async function precheckAttendanceRegister(
  client: PgQueryable,
  tenantId: string,
  filters: Record<string, unknown>,
  schools: StatutorySchoolScope,
): Promise<void> {
  await loadClassInScope(client, tenantId, requireUuid(filters, 'classId'), schools);
}

export async function loadAttendanceRegister(
  client: PgQueryable,
  tenantId: string,
  filters: Record<string, unknown>,
  schools: StatutorySchoolScope,
): Promise<StatutoryOutput> {
  const classId = requireUuid(filters, 'classId');
  const month = requireMonth(filters);
  const cls = await loadClassInScope(client, tenantId, classId, schools);
  const institution = await loadInstitution(client, tenantId, cls.institution_id);
  const holidays = await loadHolidayDates(
    client,
    tenantId,
    cls.institution_id,
    month.start,
    month.end,
  );

  const { rows: students } = (await client.query(
    `SELECT s.id::text AS id, s.first_name, s.last_name, s.admission_number, s.custom_data
       FROM students s
      WHERE s.tenant_id = $1 AND s.deleted_at IS NULL
        AND (
          EXISTS (
            SELECT 1 FROM enrollments e
             WHERE e.tenant_id = s.tenant_id AND e.student_id = s.id AND e.class_id = $2::uuid
               AND e.enrolled_at <= $4::date
               AND (e.exited_at IS NULL OR e.exited_at >= $3::date)
               AND (e.status = 'ENROLLED' OR e.exited_at IS NOT NULL)
               AND ($6::uuid[] IS NULL OR e.institution_id = ANY($6::uuid[])))
          OR EXISTS (
            SELECT 1 FROM student_attendance a
             WHERE a.tenant_id = s.tenant_id AND a.student_id = s.id AND a.class_id = $2::uuid
               AND a.date BETWEEN $3::date AND $4::date
               AND a.period_id IS NULL AND a.subject_id IS NULL
               AND ($6::uuid[] IS NULL OR a.institution_id = ANY($6::uuid[]))))
      LIMIT $5`,
    [tenantId, classId, month.start, month.end, CATALOGUE_FETCH_LIMIT, schoolsParam(schools)],
  )) as {
    rows: Array<{
      id: string;
      first_name: string;
      last_name: string;
      admission_number: string | null;
      custom_data: unknown;
    }>;
  };

  const { rows: marks } = (await client.query(
    `SELECT a.student_id::text AS student_id, a.date::text AS day, a.status
       FROM student_attendance a
      WHERE a.tenant_id = $1 AND a.class_id = $2::uuid
        AND a.date BETWEEN $3::date AND $4::date
        AND a.period_id IS NULL AND a.subject_id IS NULL
      ORDER BY a.updated_at, a.id`,
    [tenantId, classId, month.start, month.end],
  )) as { rows: Array<{ student_id: string; day: string; status: string }> };

  const { rows: periodOnly } = (await client.query(
    `SELECT count(*)::int AS n FROM (
       SELECT DISTINCT a.student_id, a.date
         FROM student_attendance a
        WHERE a.tenant_id = $1 AND a.class_id = $2::uuid
          AND a.date BETWEEN $3::date AND $4::date
          AND (a.period_id IS NOT NULL OR a.subject_id IS NOT NULL)
          AND NOT EXISTS (
            SELECT 1 FROM student_attendance d
             WHERE d.tenant_id = a.tenant_id AND d.student_id = a.student_id AND d.class_id = a.class_id
               AND d.date = a.date AND d.period_id IS NULL AND d.subject_id IS NULL)) x`,
    [tenantId, classId, month.start, month.end],
  )) as { rows: Array<{ n: number }> };

  const markBy = new Map<string, string>();
  const workingDays = new Set<string>();
  for (const m of marks) {
    if (holidays.has(m.day)) continue;
    markBy.set(`${m.student_id}|${m.day}`, m.status);
    workingDays.add(m.day);
  }

  const roster = students
    .map((s) => ({
      id: s.id,
      name: fullName(s.first_name, s.last_name),
      lastName: s.last_name ?? '',
      firstName: s.first_name ?? '',
      admissionNo:
        (s.admission_number ?? '').trim() ||
        readCustomText(s.custom_data, STUDENT_FIELD_KEYS.admissionNo) ||
        '',
      rollNo: readCustomText(s.custom_data, STUDENT_FIELD_KEYS.rollNumber),
    }))
    .sort(
      (a, b) =>
        compareRoll(a.rollNo, b.rollNo) ||
        a.lastName.localeCompare(b.lastName) ||
        a.firstName.localeCompare(b.firstName) ||
        a.id.localeCompare(b.id),
    );

  const dayColumns: ReportColumn[] = month.days.map((day) => ({
    name: `d${day.slice(8)}`,
    label: String(Number(day.slice(8))),
  }));
  const columns: ReportColumn[] = [
    { name: 'sNo', label: 'S.No', numeric: true },
    { name: 'admissionNo', label: 'Admission no' },
    { name: 'rollNo', label: 'Roll no' },
    { name: 'studentName', label: 'Student name' },
    ...dayColumns,
    { name: 'present', label: 'Present', numeric: true },
    { name: 'absent', label: 'Absent', numeric: true },
    { name: 'excused', label: 'Excused', numeric: true },
    { name: 'daysMarked', label: 'Days marked', numeric: true },
    { name: 'attendancePct', label: 'Attendance %', numeric: true },
  ];

  const rows = roster.map((s, i) => {
    const row: Record<string, unknown> = {
      sNo: i + 1,
      admissionNo: s.admissionNo,
      rollNo: s.rollNo ?? '',
      studentName: s.name,
    };
    let present = 0;
    let absent = 0;
    let excused = 0;
    let marked = 0;
    for (const day of month.days) {
      const col = `d${day.slice(8)}`;
      if (holidays.has(day)) {
        row[col] = HOLIDAY_MARK;
        continue;
      }
      const status = markBy.get(`${s.id}|${day}`);
      row[col] = status ? (ATTENDANCE_MARK[status] ?? status) : '';
      if (!status) continue;
      marked += 1;
      if (status === 'PRESENT' || status === 'LATE') present += 1;
      else if (status === 'EARLY_DEPARTURE') present += 0.5;
      else if (status === 'ABSENT') absent += 1;
      else if (status === 'EXCUSED') excused += 1;
    }
    row['present'] = present;
    row['absent'] = absent;
    row['excused'] = excused;
    row['daysMarked'] = marked;
    row['attendancePct'] = marked > 0 ? Math.round((present / marked) * 1000) / 10 : '';
    return row;
  });

  const holidayCount = month.days.filter((d) => holidays.has(d)).length;
  return {
    sheets: [{ name: 'Register', table: { columns, rows } }],
    preamble: [
      `School: ${institution.name} (UDISE code ${udiseCodeOf(institution)})`,
      `Class: ${cls.grade_name} / ${cls.name}`,
      `Month: ${month.month}`,
      `Working days (days with at least one day-level mark, holidays excluded): ${workingDays.size}`,
      `Holiday or break days in the month (academic calendar): ${holidayCount}`,
    ],
    footnotes: [
      'Legend: P present, A absent, L late, E excused, ED early departure, H holiday or break, blank not marked.',
      'Present = P + L + 0.5 x ED. Attendance % = present / days marked (E counts as a marked day).',
      `Student-days with only period-wise marks (not shown in the grid): ${periodOnly[0]?.n ?? 0}.`,
      'Class teacher signature: ____________________    Principal signature: ____________________',
    ],
    gaps: null,
  };
}
