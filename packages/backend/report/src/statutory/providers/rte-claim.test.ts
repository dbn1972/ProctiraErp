/**
 * Statutory PR-C8: RTE 12(1)(c) reimbursement claim sheet on fixed rows:
 * refused (400) without a configured per-child rate, the claim amount is the
 * rate, attendance follows the register rule (holidays excluded, ED 0.5, the
 * latest mark of a day), and children who left or have no marks are gaps.
 */
import { ValidationError } from '@proctira/common';
import { describe, expect, it } from 'vitest';

import { canAccessStatutoryReport } from '../access.js';
import { fakePg } from '../fake-pg.test-helper.js';
import { STATUTORY_REPORTS } from '../registry.js';

import {
  loadRteClaim,
  precheckRte,
  RTE_QUOTA_YES,
  RTE_RATE_NOT_CONFIGURED,
  rtePerChildCents,
} from './rte-claim.js';
import type { InstitutionRow } from './common.js';

const T = '00000000-0000-4000-8000-0000000000a1';
const INST = '00000000-0000-4000-8000-0000000000e1';
const AP = '00000000-0000-4000-8000-0000000000d1';
const FILTERS = { institutionId: INST, academicPeriodId: AP };

/** `rate` null: the institution holds no rate key at all. */
function client(rate: unknown = 1_250_000) {
  return fakePg([
    {
      match: /FROM institutions i/,
      rows: () => [
        {
          id: INST,
          name: 'Sunrise Public School',
          code: '07040100417',
          type: 'School',
          sector: 'private',
          ownership: 'private',
          custom_data: rate === null ? {} : { rteReimbursementPerChildCents: rate },
          board_code: 'CBSE',
          board_name: null,
        },
      ],
    },
    {
      match: /FROM academic_periods/,
      rows: () => [{ name: 'AY 2026-27', start: '2026-04-01', end: '2027-03-31' }],
    },
    {
      match: /FROM academic_calendar_events/,
      rows: () => [{ day: '2026-08-15' }],
    },
    {
      match: /FROM enrollments e/,
      rows: () => [
        {
          student_id: 's2',
          first_name: 'Ravi',
          last_name: 'Kumar',
          admission_number: null,
          custom_data: { admissionNo: 'R-2', rollNumber: '2' },
          status: 'WITHDRAWN',
          enrolled_at: '2026-04-01',
          exited_at: '2026-10-31',
          grade_order: 1,
          grade_name: 'Class 1',
          class_name: '1-A',
        },
        {
          student_id: 's1',
          first_name: 'Meena',
          last_name: 'Das',
          admission_number: 'R-1',
          custom_data: { rollNumber: '1' },
          status: 'ENROLLED',
          enrolled_at: '2026-04-01',
          exited_at: null,
          grade_order: 1,
          grade_name: 'Class 1',
          class_name: '1-A',
        },
        {
          student_id: 's3',
          first_name: 'Nil',
          last_name: 'Marks',
          admission_number: null,
          custom_data: {},
          status: 'ENROLLED',
          enrolled_at: '2026-06-10',
          exited_at: null,
          grade_order: 2,
          grade_name: 'Class 2',
          class_name: null,
        },
      ],
    },
    {
      match: /FROM student_attendance a/,
      rows: () => [
        { student_id: 's1', day: '2026-08-14', status: 'PRESENT' },
        { student_id: 's1', day: '2026-08-15', status: 'PRESENT' }, // holiday: not counted
        { student_id: 's1', day: '2026-08-17', status: 'ABSENT' },
        { student_id: 's1', day: '2026-08-17', status: 'LATE' }, // later mark of the day wins
        { student_id: 's1', day: '2026-08-18', status: 'EARLY_DEPARTURE' },
        { student_id: 's1', day: '2026-08-19', status: 'EXCUSED' },
        { student_id: 's2', day: '2026-08-14', status: 'ABSENT' },
        { student_id: 's2', day: '2026-08-17', status: 'PRESENT' },
      ],
    },
  ]);
}

const inst = (customData: unknown): InstitutionRow => ({
  id: INST,
  name: 'S',
  code: 'C',
  type: 'School',
  sector: 'private',
  ownership: 'private',
  customData,
  boardCode: null,
  boardName: null,
});

describe('rte_reimbursement_claim', () => {
  it('is a money report for the admin set and the accounts office, labelled unverified', () => {
    const def = STATUTORY_REPORTS.rte_reimbursement_claim;
    expect(def.money).toBe(true);
    expect(def.formatSource.status).toBe('unverified');
    for (const role of ['accountant', 'bursar', 'finance_officer', 'principal']) {
      expect(canAccessStatutoryReport([{ roleId: role }], 'rte_reimbursement_claim')).toBe(true);
    }
    for (const role of ['teacher', 'hr_officer', 'parent']) {
      expect(canAccessStatutoryReport([{ roleId: role }], 'rte_reimbursement_claim')).toBe(false);
    }
  });

  it('refuses without a positive whole per-child rate (precheck and load)', async () => {
    for (const rate of [null, 0, -100, 12.5, '12.5', 'abc', '', true]) {
      await expect(precheckRte(client(rate), T, FILTERS, null)).rejects.toThrow(
        RTE_RATE_NOT_CONFIGURED,
      );
      await expect(loadRteClaim(client(rate), T, FILTERS, null)).rejects.toBeInstanceOf(
        ValidationError,
      );
    }
    expect(rtePerChildCents(inst({ rteReimbursementPerChildCents: '1250000' }))).toBe(1_250_000);
    expect(rtePerChildCents(inst({ rteReimbursementPerChildCents: 1_250_000 }))).toBe(1_250_000);
  });

  it('writes one row per RTE child with attendance and the per-child amount', async () => {
    const c = client();
    const out = await loadRteClaim(c, T, FILTERS, null);
    const rows = out.sheets[0]!.table.rows;
    expect(rows.map((r) => r['studentName'])).toEqual(['Meena Das', 'Ravi Kumar', 'Nil Marks']);
    expect(rows[0]).toMatchObject({
      sNo: 1,
      admissionNo: 'R-1',
      classSection: 'Class 1 / 1-A',
      admissionDate: '01/04/2026',
      exitDate: '',
      status: 'ENROLLED',
      daysPresent: 2.5,
      daysMarked: 4,
      attendancePct: 62.5,
      claimRupees: '12500.00',
    });
    expect(rows[1]).toMatchObject({
      admissionNo: 'R-2',
      exitDate: '31/10/2026',
      status: 'WITHDRAWN',
      daysPresent: 1,
      daysMarked: 2,
      attendancePct: 50,
    });
    expect(rows[2]).toMatchObject({ daysMarked: 0, attendancePct: '', classSection: 'Class 2' });
    expect(out.preamble).toContain(
      'Children admitted under RTE s.12(1)(c): 3; total claim: Rs 37500.00',
    );
    const gaps = out.gaps!.rows.map((g) => [g['studentId'], g['field'], g['problem']]);
    expect(gaps).toEqual([
      ['s2', 'Enrolment', 'Left in the period'],
      ['s3', 'Attendance', 'Missing'],
      ['s3', 'Admission no', 'Missing'],
    ]);
  });

  it('filters the quota and the period in SQL with the tenant as $1', async () => {
    const c = client();
    await loadRteClaim(c, T, FILTERS, null);
    for (const call of c.calls) {
      expect(call.values[0]).toBe(T);
      expect(call.text).not.toMatch(/aadhaar|national_id|income|bank/i);
    }
    const children = c.calls.find((call) => /FROM enrollments e/.test(call.text))!;
    expect(children.text).toContain("s.custom_data->>'rteQuota'");
    expect(children.values[3]).toEqual([...RTE_QUOTA_YES]);
    expect(children.values.slice(4, 6)).toEqual(['2026-04-01', '2027-03-31']);
    const marks = c.calls.find((call) => /FROM student_attendance a/.test(call.text))!;
    expect(marks.text).toContain('a.period_id IS NULL AND a.subject_id IS NULL');
    expect(marks.values[1]).toBe(INST);
  });
});
