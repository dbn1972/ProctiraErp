/**
 * Statutory PR-A: UDISE+ DCF workbook content on fixed rows: enrolment by class ×
 * social category with gender columns, staff counts, the teacher list without
 * identity numbers, and the export-gaps sheet listing every unheld field.
 */
import { describe, expect, it } from 'vitest';

import { UDISE_FACILITY_KEYS } from '../field-keys.js';
import { fakePg } from '../fake-pg.test-helper.js';

import { loadUdiseDcf } from './udise-plus-dcf.js';

const T = '00000000-0000-4000-8000-0000000000a1';
const INST = '00000000-0000-4000-8000-0000000000e1';
const AP = '00000000-0000-4000-8000-0000000000d1';
const G8 = '00000000-0000-4000-8000-0000000000b8';
const G9 = '00000000-0000-4000-8000-0000000000b9';

function client(customData: Record<string, unknown>) {
  return fakePg([
    {
      match: /FROM institutions i/,
      rows: () => [
        {
          id: INST,
          name: 'Sunrise Public School',
          code: '07040100417',
          type: 'Senior Secondary',
          sector: 'private',
          ownership: 'private',
          custom_data: customData,
          board_code: 'CBSE',
          board_name: 'Central Board of Secondary Education',
        },
      ],
    },
    {
      match: /FROM academic_periods/,
      rows: () => [{ name: 'AY 2026-27', start: '2026-04-01', end: '2027-03-31' }],
    },
    {
      match: /FROM enrollments e\s+JOIN students s/,
      rows: () => [
        {
          student_id: 's1',
          grade_id: G9,
          grade_name: 'Grade 9',
          grade_order: 9,
          gender: 'female',
          custom_data: { category: 'OBC' },
        },
        {
          student_id: 's2',
          grade_id: G8,
          grade_name: 'Grade 8',
          grade_order: 8,
          gender: 'Male',
          custom_data: { category: 'SC', cwsn: 'Low vision' },
        },
        {
          student_id: 's3',
          grade_id: G8,
          grade_name: 'Grade 8',
          grade_order: 8,
          gender: 'F',
          custom_data: { socialCategory: 'sc' },
        },
        {
          student_id: 's4',
          grade_id: G8,
          grade_name: 'Grade 8',
          grade_order: 8,
          gender: 'other',
          custom_data: {},
        },
      ],
    },
    {
      match: /FROM staff st/,
      rows: () => [
        {
          id: 't1',
          first_name: 'Priya',
          last_name: 'Sharma',
          dob: '1980-02-01',
          custom_data: { gender: 'female', __profile: { position: 'PGT' } },
          qualification: 'M.Sc.',
        },
        {
          id: 't2',
          first_name: 'Om',
          last_name: 'Das',
          dob: '1975-05-09',
          custom_data: { __profile: { position: 'Clerk' } },
          qualification: null,
        },
      ],
    },
  ]);
}

const FULL_PROFILE = {
  district: 'East Delhi',
  medium: 'English',
  headmaster: 'Priya Sharma',
  __profile: { address: 'Plot 12', latitude: 28.6, longitude: 77.29, contactPhone: '+91 11' },
  udiseFacilities: { electricity: 'Yes', toilets: 12, solarPanel: 'Yes' },
};

describe('udise_plus_dcf', () => {
  it('fills the enrolment summary by class and social category with gender columns', async () => {
    const out = await loadUdiseDcf(
      client(FULL_PROFILE),
      T,
      {
        institutionId: INST,
        academicPeriodId: AP,
      },
      null,
    );
    const enrolment = out.sheets.find((s) => s.name === '4 Enrolment summary')!.table.rows;
    expect(enrolment).toEqual([
      {
        class: 'Grade 8',
        category: 'SC',
        boys: 1,
        girls: 1,
        transgender: 0,
        genderNotRecorded: 0,
        cwsn: 1,
        total: 2,
      },
      {
        class: 'Grade 8',
        category: 'Not recorded',
        boys: 0,
        girls: 0,
        transgender: 0,
        genderNotRecorded: 1,
        cwsn: 0,
        total: 1,
      },
      {
        class: 'Grade 9',
        category: 'OBC',
        boys: 0,
        girls: 1,
        transgender: 0,
        genderNotRecorded: 0,
        cwsn: 0,
        total: 1,
      },
    ]);
  });

  it('counts staff by teaching type and lists teachers without identity numbers', async () => {
    const out = await loadUdiseDcf(
      client(FULL_PROFILE),
      T,
      {
        institutionId: INST,
        academicPeriodId: AP,
      },
      null,
    );
    const counts = out.sheets.find((s) => s.name === '3.1 Staff in position')!.table.rows;
    expect(counts).toEqual([
      { type: 'Teaching', male: 0, female: 1, transgender: 0, notRecorded: 0, total: 1 },
      { type: 'Non-teaching', male: 0, female: 0, transgender: 0, notRecorded: 1, total: 1 },
    ]);
    const teachers = out.sheets.find((s) => s.name === '3.3 Teaching staff')!.table;
    expect(teachers.rows).toEqual([
      {
        sNo: 1,
        name: 'PRIYA SHARMA',
        gender: 'Female',
        dateOfBirth: '01/02/1980',
        position: 'PGT',
        qualification: 'M.Sc.',
      },
    ]);
    expect(teachers.columns.map((c) => c.name).join(' ')).not.toMatch(
      /identity|aadhaar|phone|email/i,
    );
  });

  it('fills held profile fields and lists every unheld field on the gaps sheet', async () => {
    const out = await loadUdiseDcf(
      client(FULL_PROFILE),
      T,
      {
        institutionId: INST,
        academicPeriodId: AP,
      },
      null,
    );
    const profile = out.sheets.find((s) => s.name === '1A School profile')!.table.rows;
    const byRef = Object.fromEntries(profile.map((r) => [r['ref'], r['value']]));
    expect(byRef['UDISE Code']).toBe('07040100417');
    expect(byRef['1.1']).toBe('SUNRISE PUBLIC SCHOOL');
    expect(byRef['1.2']).toBe('East Delhi');
    expect(byRef['1.17(a)']).toBe('Grade 8 to Grade 9');
    expect(byRef['1.6']).toBeUndefined();
    const gaps = out.gaps!.rows;
    const gapRefs = gaps.map((g) => `${String(g['section'])}|${String(g['ref'])}`);
    expect(gapRefs).toContain('1A|1.6');
    expect(gapRefs).toContain('1A|1.23');
    for (const section of ['1B', '1C', '1D', '5']) {
      expect(gaps.some((g) => g['section'] === section)).toBe(true);
    }
    // Every documented facility key that is not held is a gap; held ones are on sheet 2.
    const facilities = out.sheets.find((s) => s.name === '2 Facilities')!.table.rows;
    for (const f of UDISE_FACILITY_KEYS) {
      const held = facilities.some((r) => r['source'] === `custom_data.udiseFacilities.${f.key}`);
      const gap = gaps.some((g) => String(g['capture']).includes(`udiseFacilities.${f.key}'`));
      expect(held !== gap).toBe(true);
    }
    expect(facilities.some((r) => r['field'] === 'solarPanel')).toBe(true);
    expect(gaps.some((g) => g['ref'] === '4.1.13' && /1 enrolled/.test(String(g['field'])))).toBe(
      true,
    );
    expect(gaps.some((g) => g['ref'] === '4.1.2' && /1 enrolled/.test(String(g['field'])))).toBe(
      true,
    );
    expect(gaps.some((g) => g['ref'] === '3.3.9, 3.4.8')).toBe(true);
  });

  it('reads the tenant id as $1 on every statement', async () => {
    const c = client({});
    await loadUdiseDcf(c, T, { institutionId: INST, academicPeriodId: AP }, null);
    for (const call of c.calls) {
      expect(call.text).toMatch(/tenant_id = \$1/);
      expect(call.values[0]).toBe(T);
    }
  });
});
