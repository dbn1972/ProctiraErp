/**
 * AI test program t14 (mutation testing): kills surviving mutants in the GPA
 * engine, the grade workflow readers and the decimal rounding helpers. Each
 * case pins one grade rule the existing tests left unchecked: a score below
 * every band is ungraded, a gap falls to the nearest lower band whatever the
 * band order, grade points clamp to the scale, the passing mark is inclusive,
 * explicit weights and GPA exclusions apply, and ranks put missing GPAs last.
 */
import { describe, expect, it } from 'vitest';

import { roundDecimal, roundRatio } from './decimal-round.js';
import {
  applyCreditRule,
  computeClassRanks,
  computeGpaSnapshot,
  resolveBandFromLetter,
  resolveBandFromPercent,
  resolveGradePoints,
  type GradeBand,
} from './gpa-engine.js';
import { isGradePublished, readGradeWorkflowStatus } from './grade-workflow.js';

// Ascending order on purpose, with a gap between B (70-80) and A (90-100).
const BANDS: GradeBand[] = [
  { label: 'C', minPercent: 33, maxPercent: 50, gradePoints: 5 },
  { label: 'B', minPercent: 70, maxPercent: 80, gradePoints: 8 },
  { label: 'A', minPercent: 90, maxPercent: 100, gradePoints: 10 },
];

describe('t14 band resolution', () => {
  it('gives no band to a score below every band', () => {
    expect(resolveBandFromPercent(10, BANDS)).toBeNull();
    expect(resolveBandFromPercent(Number.NaN, BANDS)).toBeNull();
  });

  it('puts a gap score in the nearest lower band, whatever the band order', () => {
    expect(resolveBandFromPercent(85, BANDS)?.label).toBe('B');
    expect(resolveBandFromPercent(60, BANDS)?.label).toBe('C');
    expect(resolveBandFromPercent(90, BANDS)?.label).toBe('A');
    expect(resolveBandFromPercent(80, BANDS)?.label).toBe('B');
  });

  it('matches letters ignoring case and padding on both sides', () => {
    expect(resolveBandFromLetter(' b ', [{ ...BANDS[1]!, label: ' B ' }])?.gradePoints).toBe(8);
  });
});

describe('t14 grade points', () => {
  it('returns the given letter and no points when nothing matches', () => {
    expect(resolveGradePoints({ letterGrade: 'Z' }, BANDS)).toEqual({
      letterGrade: 'Z',
      gradePoints: null,
      band: null,
    });
    expect(resolveGradePoints({}, BANDS)).toEqual({
      letterGrade: null,
      gradePoints: null,
      band: null,
    });
  });

  it('clamps points into [0, maxGradePoints] and keeps a null-point band null', () => {
    const bands: GradeBand[] = [
      { label: 'X', minPercent: 0, maxPercent: 50, gradePoints: -3 },
      { label: 'Y', minPercent: 51, maxPercent: 100, gradePoints: 12 },
      { label: 'N', minPercent: 200, maxPercent: 300, gradePoints: null },
    ];
    expect(resolveGradePoints({ numericScore: 20 }, bands).gradePoints).toBe(0);
    expect(
      resolveGradePoints({ numericScore: 80 }, bands, { maxGradePoints: 10 }).gradePoints,
    ).toBe(10);
    expect(resolveGradePoints({ letterGrade: 'N' }, bands).gradePoints).toBeNull();
  });
});

describe('t14 credit rule', () => {
  it('passes exactly at the minimum percent and fails just below', () => {
    expect(
      applyCreditRule({ credits: 4, metadata: { minPercent: 40 } }, { numericScore: 40 }),
    ).toEqual({
      creditsEarned: 4,
      completed: true,
    });
    expect(
      applyCreditRule({ credits: 4, metadata: { minPercent: 40 } }, { numericScore: 39.99 }),
    ).toEqual({
      creditsEarned: 0,
      completed: false,
    });
  });

  it('grants credits without a pass when requirePass is false', () => {
    expect(
      applyCreditRule({ credits: 4, metadata: { requirePass: false } }, { numericScore: 10 })
        .creditsEarned,
    ).toBe(4);
  });

  it('gives partial credit by score and full credit when the score is unknown but passed', () => {
    expect(
      applyCreditRule({ credits: 4, metadata: { partialCredit: true } }, { numericScore: 50 }),
    ).toEqual({ creditsEarned: 2, completed: true });
    expect(
      applyCreditRule(
        { credits: 4, metadata: { partialCredit: true } },
        { numericScore: null, passed: true },
      ),
    ).toEqual({ creditsEarned: 4, completed: true });
  });
});

describe('t14 GPA snapshot', () => {
  it('uses explicit weights only in EXPLICIT mode', () => {
    const courses = [
      { courseCode: 'M', numericScore: 95, credits: 1, weight: 3 },
      { courseCode: 'E', numericScore: 75, credits: 1, weight: 1 },
    ];
    expect(computeGpaSnapshot(courses, BANDS).weightedGpa).toBe(9);
    expect(computeGpaSnapshot(courses, BANDS, { weightMode: 'EXPLICIT' }).weightedGpa).toBe(9.5);
  });

  it('leaves out excluded courses and courses without grade points', () => {
    const r = computeGpaSnapshot(
      [
        { courseCode: 'M', numericScore: 95, credits: 2 },
        { courseCode: 'X', numericScore: 75, credits: 2, includeInGpa: false },
        { courseCode: 'U', numericScore: 10, credits: 2 },
      ],
      BANDS,
    );
    expect(r.unweightedGpa).toBe(10);
    expect(r.weightedGpa).toBe(10);
    expect(r.creditsAttempted).toBe(6);
    expect(r.creditsEarned).toBe(4);
    expect(r.courses.map((c) => [c.courseCode, c.includeInGpa, c.passed, c.numericScore])).toEqual([
      ['M', true, true, 95],
      ['X', false, true, 75],
      ['U', true, false, 10],
    ]);
  });

  it('passes at the passing percent, derives pass from points for letter-only courses, and has no GPA without points', () => {
    const r = computeGpaSnapshot(
      [
        { courseCode: 'P', numericScore: 33, credits: 1 },
        { courseCode: 'L', letterGrade: 'B', credits: 1 },
      ],
      BANDS,
    );
    expect(r.courses.map((c) => [c.passed, c.numericScore])).toEqual([
      [true, 33],
      [true, null],
    ]);
    expect(
      computeGpaSnapshot([{ courseCode: 'U', numericScore: 5, credits: 1 }], BANDS),
    ).toMatchObject({
      unweightedGpa: null,
      weightedGpa: null,
    });
  });
});

describe('t14 class ranks', () => {
  it('ranks by GPA descending with missing or non-finite GPAs last', () => {
    const ranks = computeClassRanks([
      { studentId: 'a', weightedGpa: null, cgpa: null },
      { studentId: 'b', weightedGpa: 7, cgpa: 7 },
      { studentId: 'c', weightedGpa: Number.NaN, cgpa: null },
      { studentId: 'd', weightedGpa: 9, cgpa: 9 },
    ]);
    expect(ranks.map((r) => [r.studentId, r.classRank])).toEqual([
      ['d', 1],
      ['b', 2],
      ['a', 3],
      ['c', 3],
    ]);
  });
});

describe('t14 grade workflow readers', () => {
  it('reads a known workflow status, ignores unknown or non-string values', () => {
    expect(readGradeWorkflowStatus({ workflowStatus: 'APPROVED' })).toBe('APPROVED');
    expect(readGradeWorkflowStatus({ workflowStatus: 'BOGUS' })).toBe('DRAFT');
    expect(readGradeWorkflowStatus({ workflowStatus: ['APPROVED'] })).toBe('DRAFT');
    expect(readGradeWorkflowStatus(null)).toBe('DRAFT');
  });

  it('treats publishedAt, the published flag or PUBLISHED status as published', () => {
    expect(isGradePublished(null, '2026-01-01')).toBe(true);
    expect(isGradePublished({ published: true })).toBe(true);
    expect(isGradePublished({ workflowStatus: 'PUBLISHED' })).toBe(true);
    expect(isGradePublished({ workflowStatus: 'LOCKED' })).toBe(false);
    expect(isGradePublished(undefined)).toBe(false);
  });
});

describe('t14 decimal rounding of negatives', () => {
  it('rounds negative ratios symmetrically', () => {
    expect(roundRatio(-1, 3, 2)).toBe(-0.33);
    expect(roundRatio(-2, 3, 2)).toBe(-0.67);
    expect(roundDecimal(-2.675, 2)).toBe(-2.68);
  });
});
