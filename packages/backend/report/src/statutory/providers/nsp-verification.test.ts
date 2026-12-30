/**
 * Statutory PR-C8: NSP verification list on fixed rows: listed statuses only
 * (in SQL), NSP id from the application then the student custom field, a
 * blank verified column, missing values on the gaps sheet, no income or bank
 * data read, school scope passed to SQL, unknown program 404.
 */
import { NotFoundError } from '@proctira/common';
import { describe, expect, it } from 'vitest';

import { fakePg } from '../fake-pg.test-helper.js';
import { STATUTORY_REPORTS } from '../registry.js';

import {
  loadNspVerification,
  NSP_LIST_STATUSES,
  precheckNsp,
  validateNspFilters,
} from './nsp-verification.js';

const T = '00000000-0000-4000-8000-0000000000a1';
const INST = '00000000-0000-4000-8000-0000000000e1';
const PROGRAM = '00000000-0000-4000-8000-0000000000f1';

function client(program = true) {
  return fakePg([
    {
      match: /FROM scholarship_programs/,
      rows: () => (program ? [{ name: 'Pre-Matric 2026-27', academic_period_id: null }] : []),
    },
    {
      match: /FROM scholarship_applications a/,
      rows: () => [
        {
          application_id: 'app-1',
          status: 'submitted',
          submitted_at: '2026-09-01',
          institution_id: INST,
          applicant_id: 's1',
          application_nsp_id: 'DL202612345678',
        },
        {
          application_id: 'app-2',
          status: 'approved',
          submitted_at: '2026-09-02',
          institution_id: INST,
          applicant_id: 's2',
          application_nsp_id: null,
        },
        {
          application_id: 'app-3',
          status: 'under_review',
          submitted_at: '2026-09-03',
          institution_id: INST,
          applicant_id: 's3',
          application_nsp_id: null,
        },
      ],
    },
    {
      match: /FROM unnest\(/,
      rows: () => [
        {
          student_id: 's1',
          institution_id: INST,
          first_name: 'Asha',
          last_name: 'Verma',
          admission_number: 'A-1',
          custom_data: { nspApplicationId: 'IGNORED-WHEN-APP-HAS-ONE' },
          grade_order: 9,
          grade_name: 'Class 9',
          class_name: '9-A',
        },
        {
          student_id: 's2',
          institution_id: INST,
          first_name: 'Ravi',
          last_name: 'Kumar',
          admission_number: null,
          custom_data: { admissionNo: 'A-2', nspApplicationId: 'DL202699999999' },
          grade_order: 10,
          grade_name: 'Class 10',
          class_name: null,
        },
        {
          student_id: 's3',
          institution_id: INST,
          first_name: 'No',
          last_name: 'Class',
          admission_number: 'A-3',
          custom_data: {},
          grade_order: null,
          grade_name: null,
          class_name: null,
        },
      ],
    },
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
          custom_data: {},
          board_code: 'CBSE',
          board_name: null,
        },
      ],
    },
  ]);
}

describe('nsp_verification_list', () => {
  it('is admin-set only and labelled unverified', () => {
    const def = STATUTORY_REPORTS.nsp_verification_list;
    expect([...def.roles]).toEqual([]);
    expect(def.money).toBe(false);
    expect(def.formatSource.status).toBe('unverified');
    expect(() => validateNspFilters({})).toThrow(/programId/);
  });

  it('404s an unknown program before listing', async () => {
    await expect(precheckNsp(client(false), T, { programId: PROGRAM })).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });

  it('lists applications with NSP ids, school, status and blank verification columns', async () => {
    const out = await loadNspVerification(client(), T, { programId: PROGRAM }, null);
    const rows = out.sheets[0]!.table.rows;
    expect(rows).toEqual([
      {
        sNo: 1,
        nspApplicationId: 'DL202612345678',
        applicationId: 'app-1',
        studentName: 'Asha Verma',
        admissionNo: 'A-1',
        classSection: 'Class 9 / 9-A',
        school: 'Sunrise Public School',
        udiseCode: '07040100417',
        status: 'Submitted',
        submittedOn: '01/09/2026',
        verified: '',
        remarks: '',
      },
      expect.objectContaining({
        nspApplicationId: 'DL202699999999',
        admissionNo: 'A-2',
        classSection: 'Class 10',
        status: 'Approved',
      }),
      expect.objectContaining({ nspApplicationId: '', classSection: '', status: 'Under review' }),
    ]);
    expect(out.gaps!.rows.map((g) => [g['studentId'], g['field'], g['problem']])).toEqual([
      ['s3', 'NSP application ID', 'Missing'],
      ['s3', 'Class / section', 'Missing'],
    ]);
    expect(out.preamble[1]).toBe(
      'Applications listed: 3 (Submitted 1, Under review 1, Approved 1)',
    );
  });

  it('selects only the NSP id from financial_info and passes statuses and school scope', async () => {
    const c = client();
    await loadNspVerification(c, T, { programId: PROGRAM }, [INST]);
    for (const call of c.calls) {
      expect(call.values[0]).toBe(T);
      expect(call.text).not.toMatch(/familyIncome|bank|aadhaar|national_id|documents/i);
    }
    const apps = c.calls.find((call) => /FROM scholarship_applications a/.test(call.text))!;
    expect(apps.text).toContain("a.financial_info->>'nspApplicationId'");
    expect(apps.text).not.toMatch(/a\.financial_info(?!->>'nspApplicationId')/);
    expect(apps.values[2]).toEqual([...NSP_LIST_STATUSES]);
    expect(apps.values[3]).toEqual([INST]);
    expect(apps.text).not.toMatch(/\bJOIN\b/);
  });
});
