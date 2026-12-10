import { describe, expect, it } from 'vitest';

import { attendanceClassOptions } from './class-options';

const grades = [
  { id: 'g8', name: 'Grade 8', order: 8 },
  { id: 'g10', name: 'Grade 10', order: 10 },
  { id: 'g9', name: 'Grade 9', order: 9 },
];
const periods = [
  { id: 'p1', name: 'AY 2025-26' },
  { id: 'p2', name: 'AY 2026-27' },
];

describe('attendanceClassOptions (AIT-T12-011)', () => {
  it('labels every class with its grade so repeated section names are told apart', () => {
    const options = attendanceClassOptions(
      [
        { id: 'c10b', name: 'B', gradeId: 'g10', academicPeriodId: 'p2' },
        { id: 'c8b', name: 'B', gradeId: 'g8', academicPeriodId: 'p2' },
        { id: 'c9a', name: 'A', gradeId: 'g9', academicPeriodId: 'p2' },
        { id: 'c8a', name: 'A', gradeId: 'g8', academicPeriodId: 'p2' },
      ],
      grades,
      periods,
    );
    // The gateway order is kept.
    expect(options).toEqual([
      { id: 'c10b', name: 'Grade 10 · B' },
      { id: 'c8b', name: 'Grade 8 · B' },
      { id: 'c9a', name: 'Grade 9 · A' },
      { id: 'c8a', name: 'Grade 8 · A' },
    ]);
    expect(new Set(options.map((o) => o.name)).size).toBe(options.length);
  });

  it('names the academic period when grade and section still repeat', () => {
    expect(
      attendanceClassOptions(
        [
          { id: 'old', name: 'B', gradeId: 'g8', academicPeriodId: 'p1' },
          { id: 'new', name: 'B', gradeId: 'g8', academicPeriodId: 'p2' },
        ],
        grades,
        periods,
      ),
    ).toEqual([
      { id: 'old', name: 'Grade 8 · B (AY 2025-26)' },
      { id: 'new', name: 'Grade 8 · B (AY 2026-27)' },
    ]);
  });

  it('falls back to the section name when the grade cannot be read', () => {
    expect(
      attendanceClassOptions(
        [{ id: 'c1', name: '5-A', gradeId: 'unknown', academicPeriodId: 'p1' }],
        [],
        [],
      ),
    ).toEqual([{ id: 'c1', name: '5-A' }]);
  });
});
