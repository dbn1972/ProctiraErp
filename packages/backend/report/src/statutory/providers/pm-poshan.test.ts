/**
 * Statutory PR-A: PM POSHAN counts (decision i) on fixed rows. Unconfigured
 * eligible classes refuse; holidays are not school days; LATE and
 * EARLY_DEPARTURE count as present (whole child); meals are never claimed.
 */
import { ValidationError } from '@proctira/common';
import { describe, expect, it } from 'vitest';

import { fakePg } from '../fake-pg.test-helper.js';

import {
  loadPoshanCounts,
  PM_POSHAN_NOT_CONFIGURED,
  poshanStage,
  precheckPoshan,
} from './pm-poshan.js';

const T = '00000000-0000-4000-8000-0000000000a1';
const INST = '00000000-0000-4000-8000-0000000000e1';
const C8 = '00000000-0000-4000-8000-0000000000c8';

function client(customData: Record<string, unknown>) {
  return fakePg([
    {
      match: /FROM institutions i/,
      rows: () => [
        {
          id: INST,
          name: 'Sunrise',
          code: 'U1',
          type: 'S',
          sector: 'p',
          ownership: 'p',
          custom_data: customData,
          board_code: null,
          board_name: null,
        },
      ],
    },
    {
      match: /FROM classes c/,
      rows: () => [
        { id: C8, name: '8-A', grade_code: 'G8', grade_name: 'Grade 8', grade_order: 8 },
      ],
    },
    { match: /FROM academic_calendar_events/, rows: () => [{ day: '2026-11-03' }] },
    {
      match: /FROM student_attendance a/,
      rows: () => [
        { class_id: C8, day: '2026-11-02', present: 2, marked: 3 },
        { class_id: C8, day: '2026-11-03', present: 3, marked: 3 }, // holiday
        { class_id: C8, day: '2026-11-04', present: 1, marked: 3 },
      ],
    },
    {
      match: /FROM enrollments e/,
      rows: () => [
        {
          class_id: C8,
          student_id: 's1',
          enrolled_at: '2026-04-06',
          exited_at: null,
          status: 'ENROLLED',
        },
        {
          class_id: C8,
          student_id: 's2',
          enrolled_at: '2026-04-06',
          exited_at: null,
          status: 'ENROLLED',
        },
        {
          class_id: C8,
          student_id: 's3',
          enrolled_at: '2026-04-06',
          exited_at: '2026-11-03',
          status: 'WITHDRAWN',
        },
        {
          class_id: C8,
          student_id: 's4',
          enrolled_at: '2026-04-06',
          exited_at: '2026-10-01',
          status: 'WITHDRAWN',
        },
      ],
    },
  ]);
}

describe('pm_poshan_meal_counts', () => {
  it('maps grades to MDCF stages', () => {
    expect(poshanStage('LKG', 'Lower KG')).toBe('Bal Vatika');
    expect(poshanStage('1', 'Class 1')).toBe('Primary');
    expect(poshanStage('G8', 'Grade 8')).toBe('Upper Primary');
    expect(poshanStage('VI', 'Class VI')).toBe('Upper Primary');
    expect(poshanStage('G9', 'Grade 9')).toBe('Outside scheme coverage');
  });

  it('maps numbered pre-primary years to Bal Vatika, not Primary (B-3)', () => {
    for (const [code, name] of [
      ['BV1', 'Balvatika 1'],
      ['BV2', 'Balvatika 2'],
      ['BV3', 'Balvatika 3'],
      ['BV-3', 'Bal Vatika-3'],
      ['KG1', 'KG1'],
      ['KG2', 'KG 2'],
      ['PP1', 'Pre-Primary I'],
      ['PP2', 'Pre Primary II'],
      ['N', 'Nursery'],
      ['UKG', 'Upper KG'],
      ['3', 'Balvatika 3'],
      ['NUR1', 'Nursery 1'],
    ] as const) {
      expect(poshanStage(code, name), `${code} / ${name}`).toBe('Bal Vatika');
    }
    // Words that only contain the letters stay with their number.
    expect(poshanStage('G1', 'Grade 1 (Background)')).toBe('Primary');
    expect(poshanStage('BAK5', 'Class V')).toBe('Primary');
  });

  it('refuses when eligible classes are not configured', async () => {
    const err = await precheckPoshan(
      client({}),
      T,
      {
        institutionId: INST,
        month: '2026-11',
      },
      null,
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as Error).message).toBe(PM_POSHAN_NOT_CONFIGURED);
    await expect(
      precheckPoshan(
        client({ pmPoshanEligibleGradeCodes: [] }),
        T,
        {
          institutionId: INST,
          month: '2026-11',
        },
        null,
      ),
    ).rejects.toThrow(PM_POSHAN_NOT_CONFIGURED);
    await expect(
      precheckPoshan(
        client({ pmPoshanEligibleGradeCodes: 'G8' }),
        T,
        {
          institutionId: INST,
          month: '2026-11',
        },
        null,
      ),
    ).resolves.toBeUndefined();
  });

  it('counts students present per school day and month, skipping holidays', async () => {
    const c = client({ pmPoshanEligibleGradeCodes: ['G8'] });
    const out = await loadPoshanCounts(c, T, { institutionId: INST, month: '2026-11' }, null);
    const [daily, monthly, mdcf] = out.sheets;
    expect(daily!.table.rows).toEqual([
      {
        date: '2026-11-02',
        class: 'Grade 8 / 8-A',
        stage: 'Upper Primary',
        enrolled: 3,
        present: 2,
        marked: 3,
      },
      {
        date: '2026-11-04',
        class: 'Grade 8 / 8-A',
        stage: 'Upper Primary',
        enrolled: 2,
        present: 1,
        marked: 3,
      },
    ]);
    expect(monthly!.table.rows).toEqual([
      {
        class: 'Grade 8 / 8-A',
        stage: 'Upper Primary',
        enrolled: 3,
        schoolDays: 2,
        daysMarked: 2,
        presentDays: 3,
        averagePresent: 1.5,
      },
    ]);
    const mdcfRows = Object.fromEntries(
      mdcf!.table.rows.map((r) => [r['item'], r['upperPrimary']]),
    );
    expect(mdcfRows['Enrolment during the month']).toBe(3);
    expect(mdcfRows['Number of school days during month']).toBe(2);
    expect(mdcfRows['Student-days present (not meals served)']).toBe(3);
    expect(mdcfRows['Total meals served during the month']).toBe('not held');
    expect(out.footnotes[0]).toMatch(/not meals served/);
    const attendance = c.calls.find((x) => /FROM student_attendance a/.test(x.text))!;
    expect(attendance.text).toMatch(/'PRESENT', 'LATE', 'EARLY_DEPARTURE'/);
    expect(attendance.text).toMatch(/a\.period_id IS NULL AND a\.subject_id IS NULL/);
    for (const call of c.calls) expect(call.values[0]).toBe(T);
  });
});
