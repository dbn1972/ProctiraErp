/**
 * PR-C8: the t13 recompute of the APAAR template, RTE claim and NSP list on
 * fixed vectors (independent of @proctira/backend-report).
 */
import { describe, expect, it } from 'vitest';

import {
  apaarConsentLabel,
  expectedApaar,
  expectedNsp,
  expectedRteClaim,
  isRteChild,
} from './recompute.js';

describe('Group C recompute', () => {
  it('APAAR: consent labels, blank Aadhaar columns and gaps', () => {
    expect(apaarConsentLabel([])).toBe('consent not recorded');
    expect(apaarConsentLabel(['denied', 'approved'])).toBe('Conflicting: Given / Refused');
    const want = expectedApaar(
      [
        {
          studentId: 's1',
          firstName: 'Asha',
          lastName: ' Verma ',
          dob: '2015-07-05',
          gender: 'F',
          admissionNumber: null,
          gradeName: 'Grade 4',
          className: '4-A',
          customData: { admissionNo: 'A-1', apaarId: '12345', aadhaar: '987654321098' },
        },
      ],
      new Map([['s1', ['pending']]]),
    );
    expect(want.rows).toEqual([
      [
        'A-1',
        'Grade 4 / 4-A',
        '',
        'Asha Verma',
        '05/07/2015',
        'Female',
        '',
        '',
        '12345',
        'Pending',
        '',
        '',
        '',
      ],
    ]);
    expect(want.gaps).toEqual([
      ['s1', 'PEN', 'Missing'],
      ['s1', "Mother's name", 'Missing'],
      ['s1', "Father's name", 'Missing'],
      ['s1', 'APAAR ID', 'Invalid'],
      ['s1', 'Parent consent for APAAR', 'Not given'],
    ]);
  });

  it('RTE: quota values, register rule with holidays and the latest mark, claim and total', () => {
    expect([true, 1, 'Yes', ' y ', 'TRUE', '1'].every((v) => isRteChild({ rteQuota: v }))).toBe(
      true,
    );
    expect([false, 0, 'no', '', null, 'maybe'].some((v) => isRteChild({ rteQuota: v }))).toBe(
      false,
    );
    const want = expectedRteClaim(
      [
        {
          studentId: 's1',
          firstName: 'Meena',
          lastName: 'Das',
          admissionNumber: 'R-1',
          gradeName: 'Class 1',
          className: null,
          status: 'WITHDRAWN',
          enrolledAt: '2026-04-01',
          exitedAt: '2026-10-31',
          customData: { rteQuota: true },
        },
      ],
      [
        { studentId: 's1', day: '2026-08-14', status: 'PRESENT' },
        { studentId: 's1', day: '2026-08-15', status: 'PRESENT' },
        { studentId: 's1', day: '2026-08-17', status: 'ABSENT' },
        { studentId: 's1', day: '2026-08-17', status: 'EARLY_DEPARTURE' },
        { studentId: 's2', day: '2026-08-17', status: 'PRESENT' },
      ],
      new Set(['2026-08-15']),
      1_250_000,
    );
    expect(want.rows).toEqual([
      [
        'R-1',
        'Meena Das',
        'Class 1',
        '01/04/2026',
        '31/10/2026',
        'WITHDRAWN',
        '1.5',
        '2',
        '75',
        '12500',
      ],
    ]);
    expect(want.gaps).toEqual([['s1', 'Enrolment', 'Left in the period']]);
    expect(want.totalRupees).toBe('12500.00');
  });

  it('NSP: listed statuses only, NSP id fallback, gaps', () => {
    const base = {
      submittedOn: '2026-09-01',
      firstName: 'A',
      lastName: 'B',
      admissionNumber: 'X',
      gradeName: 'Class 9',
      className: '9-A',
      schoolName: 'S',
      udiseCode: 'U',
    };
    const want = expectedNsp([
      {
        ...base,
        applicationId: 'a1',
        status: 'approved',
        applicationNspId: null,
        studentId: 's1',
        customData: { nspApplicationId: 'N-1' },
      },
      {
        ...base,
        applicationId: 'a2',
        status: 'rejected',
        applicationNspId: 'N-2',
        studentId: 's2',
        customData: {},
      },
      {
        ...base,
        applicationId: 'a3',
        status: 'submitted',
        applicationNspId: ' ',
        studentId: 's3',
        customData: {},
        gradeName: null,
      },
    ]);
    expect(want.rows.map((r) => [r[0], r[1], r[4], r[7]])).toEqual([
      ['N-1', 'a1', 'Class 9 / 9-A', 'Approved'],
      ['', 'a3', '', 'Submitted'],
    ]);
    expect(want.gaps).toEqual([
      ['s3', 'NSP application ID', 'Missing'],
      ['s3', 'Class / section', 'Missing'],
    ]);
  });
});
