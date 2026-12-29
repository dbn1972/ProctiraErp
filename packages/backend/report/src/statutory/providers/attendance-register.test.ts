/**
 * Statutory PR-A: monthly attendance register rules (decision j) on fixed rows.
 * Day-level marks only, holidays shown as H and not counted, ED counts 0.5,
 * attendance % = present / days marked, no DOB or national id in the output.
 */
import { describe, expect, it } from 'vitest';

import { fakePg } from '../fake-pg.test-helper.js';

import {
  loadAttendanceRegister,
  validateAttendanceRegisterFilters,
} from './attendance-register.js';

const T = '00000000-0000-4000-8000-0000000000a1';
const CLASS = '00000000-0000-4000-8000-0000000000c1';
const INST = '00000000-0000-4000-8000-0000000000e1';
const S1 = '00000000-0000-4000-8000-000000000001';
const S2 = '00000000-0000-4000-8000-000000000002';

function client(holidays: string[] = ['2026-11-03']) {
  return fakePg([
    {
      match: /FROM classes c\s+JOIN grades g/,
      rows: () => [{ id: CLASS, name: '8-A', institution_id: INST, grade_name: 'Grade 8' }],
    },
    {
      match: /FROM institutions i/,
      rows: () => [
        {
          id: INST,
          name: 'Sunrise',
          code: '07040100417',
          type: 'SCHOOL',
          sector: 'private',
          ownership: 'private',
          custom_data: {},
          board_code: 'CBSE',
          board_name: 'CBSE',
        },
      ],
    },
    { match: /FROM academic_calendar_events/, rows: () => holidays.map((day) => ({ day })) },
    {
      match: /FROM students s/,
      rows: () => [
        {
          id: S2,
          first_name: 'Ravi',
          last_name: 'Kumar',
          admission_number: null,
          custom_data: { admissionNo: 'ADM-2', rollNumber: '2' },
        },
        {
          id: S1,
          first_name: 'Asha',
          last_name: 'Rao',
          admission_number: 'ADM-1',
          custom_data: { rollNumber: '1' },
        },
      ],
    },
    { match: /SELECT count\(\*\)::int AS n FROM/, rows: () => [{ n: 3 }] },
    {
      match: /SELECT a\.student_id::text AS student_id, a\.date::text AS day, a\.status/,
      rows: () => [
        { student_id: S1, day: '2026-11-02', status: 'PRESENT' },
        { student_id: S1, day: '2026-11-03', status: 'PRESENT' }, // holiday: ignored
        { student_id: S1, day: '2026-11-04', status: 'EARLY_DEPARTURE' },
        { student_id: S1, day: '2026-11-05', status: 'EXCUSED' },
        { student_id: S2, day: '2026-11-02', status: 'ABSENT' },
        { student_id: S2, day: '2026-11-04', status: 'LATE' },
      ],
    },
  ]);
}

describe('attendance_register_monthly', () => {
  it('validates classId and month', () => {
    expect(() => validateAttendanceRegisterFilters({ month: '2026-11' })).toThrow(/classId/);
    expect(() => validateAttendanceRegisterFilters({ classId: CLASS, month: '2026-13' })).toThrow(
      /month/,
    );
    expect(() =>
      validateAttendanceRegisterFilters({ classId: CLASS, month: '2026-11' }),
    ).not.toThrow();
  });

  it('builds the grid with H for holidays, ED as 0.5 and % over days marked', async () => {
    const c = client();
    const out = await loadAttendanceRegister(c, T, { classId: CLASS, month: '2026-11' }, null);
    const [sheet] = out.sheets;
    const labels = sheet!.table.columns.map((col) => col.label);
    expect(labels.slice(0, 4)).toEqual(['S.No', 'Admission no', 'Roll no', 'Student name']);
    expect(labels).toContain('30');
    expect(labels).not.toContain('31');
    const [first, second] = sheet!.table.rows;
    expect(first).toMatchObject({
      sNo: 1,
      admissionNo: 'ADM-1',
      rollNo: '1',
      studentName: 'Asha Rao',
      d02: 'P',
      d03: 'H',
      d04: 'ED',
      d05: 'E',
      d06: '',
      present: 1.5,
      absent: 0,
      excused: 1,
      daysMarked: 3,
      attendancePct: 50,
    });
    expect(second).toMatchObject({
      sNo: 2,
      admissionNo: 'ADM-2',
      d02: 'A',
      d03: 'H',
      d04: 'L',
      present: 1,
      absent: 1,
      daysMarked: 2,
      attendancePct: 50,
    });
    expect(out.preamble.join('\n')).toContain('UDISE code 07040100417');
    expect(out.preamble.join('\n')).toContain(
      'Working days (days with at least one day-level mark, holidays excluded): 3',
    );
    expect(out.footnotes.join('\n')).toContain('only period-wise marks (not shown in the grid): 3');
    const keys = Object.keys(first!);
    expect(keys.some((k) => /birth|dob|national/i.test(k))).toBe(false);
  });

  it('binds the tenant id as $1 on every statement and reads day-level marks only', async () => {
    const c = client();
    await loadAttendanceRegister(c, T, { classId: CLASS, month: '2026-11' }, null);
    for (const call of c.calls) {
      expect(call.text).toMatch(/tenant_id = \$1/);
      expect(call.values[0]).toBe(T);
    }
    const marks = c.calls.find((x) => /a\.status\s+FROM student_attendance/.test(x.text));
    expect(marks!.text).toMatch(/a\.period_id IS NULL AND a\.subject_id IS NULL/);
  });
});
