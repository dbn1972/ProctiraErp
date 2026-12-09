import { describe, expect, it } from 'vitest';

import { roundRatio } from './decimal-round.js';
import {
  applyCreditRule,
  computeClassRanks,
  computeCgpa,
  computeGpaSnapshot,
  resolveBandFromPercent,
  resolveGradePoints,
  type GradeBand,
} from './gpa-engine.js';

const CBSE_BANDS: GradeBand[] = [
  { label: 'A1', minPercent: 91, maxPercent: 100, gradePoints: 10 },
  { label: 'A2', minPercent: 81, maxPercent: 90.99, gradePoints: 9 },
  { label: 'B1', minPercent: 71, maxPercent: 80.99, gradePoints: 8 },
  { label: 'B2', minPercent: 61, maxPercent: 70.99, gradePoints: 7 },
  { label: 'C1', minPercent: 51, maxPercent: 60.99, gradePoints: 6 },
  { label: 'C2', minPercent: 41, maxPercent: 50.99, gradePoints: 5 },
  { label: 'D', minPercent: 33, maxPercent: 40.99, gradePoints: 4 },
  { label: 'E', minPercent: 0, maxPercent: 32.99, gradePoints: 0 },
];

describe('resolveBandFromPercent', () => {
  it('maps CBSE A1 / D / E', () => {
    expect(resolveBandFromPercent(95, CBSE_BANDS)?.label).toBe('A1');
    expect(resolveBandFromPercent(35, CBSE_BANDS)?.label).toBe('D');
    expect(resolveBandFromPercent(20, CBSE_BANDS)?.label).toBe('E');
  });
});

describe('resolveGradePoints', () => {
  it('AIT-T03-003: the score band wins over a contradicting letter', () => {
    const r = resolveGradePoints({ numericScore: 95, letterGrade: 'B1' }, CBSE_BANDS);
    expect(r.letterGrade).toBe('A1');
    expect(r.gradePoints).toBe(10);
  });
  it('uses the letter when there is no score', () => {
    const r = resolveGradePoints({ letterGrade: 'B1' }, CBSE_BANDS);
    expect(r.letterGrade).toBe('B1');
    expect(r.gradePoints).toBe(8);
  });

  it('derives from percent', () => {
    const r = resolveGradePoints({ numericScore: 85 }, CBSE_BANDS);
    expect(r.letterGrade).toBe('A2');
    expect(r.gradePoints).toBe(9);
  });
});

describe('applyCreditRule', () => {
  it('awards full credits on pass', () => {
    expect(applyCreditRule({ credits: 1 }, { numericScore: 40 })).toEqual({
      creditsEarned: 1,
      completed: true,
    });
  });

  it('awards zero on fail', () => {
    expect(
      applyCreditRule({ credits: 2, metadata: { minPercent: 33 } }, { numericScore: 20 }),
    ).toEqual({ creditsEarned: 0, completed: false });
  });

  it('supports partial credit hook', () => {
    const r = applyCreditRule(
      { credits: 4, metadata: { minPercent: 33, partialCredit: true } },
      { numericScore: 50 },
    );
    expect(r.completed).toBe(true);
    expect(r.creditsEarned).toBe(2);
  });
});

describe('computeGpaSnapshot', () => {
  it('computes weighted and unweighted GPA with credits', () => {
    const snap = computeGpaSnapshot(
      [
        { courseCode: 'MATH', numericScore: 95, credits: 1 },
        { courseCode: 'SCI', numericScore: 85, credits: 2 },
        { courseCode: 'ART', numericScore: 20, credits: 1 },
      ],
      CBSE_BANDS,
      { passingPercent: 33, weightMode: 'CREDITS', roundTo: 3 },
    );
    // Unweighted: (10 + 9 + 0) / 3 = 6.333
    expect(snap.unweightedGpa).toBe(6.333);
    // Weighted: (10*1 + 9*2 + 0*1) / (1+2+1) = 28/4 = 7
    expect(snap.weightedGpa).toBe(7);
    expect(snap.creditsEarned).toBe(3); // ART failed
    expect(snap.creditsAttempted).toBe(4);
  });

  it('honors board maxGradePoints cap', () => {
    const snap = computeGpaSnapshot(
      [{ courseCode: 'X', numericScore: 100, credits: 1 }],
      [{ label: 'A', minPercent: 0, maxPercent: 100, gradePoints: 12 }],
      { maxGradePoints: 10 },
    );
    expect(snap.courses[0]!.gradePoints).toBe(10);
  });

  it('excludes courses with includeInGpa=false from GPA', () => {
    const snap = computeGpaSnapshot(
      [
        { courseCode: 'CORE', numericScore: 95, credits: 1 },
        { courseCode: 'PE', numericScore: 100, credits: 1, includeInGpa: false },
      ],
      CBSE_BANDS,
    );
    expect(snap.unweightedGpa).toBe(10);
    expect(snap.creditsEarned).toBe(2);
  });
});

describe('computeClassRanks', () => {
  it('uses competition ranking (1224) and studentId only for display order', () => {
    const ranks = computeClassRanks([
      { studentId: 's-c', weightedGpa: 8, cgpa: 8 },
      { studentId: 's-a', weightedGpa: 9.5, cgpa: 9 },
      { studentId: 's-b', weightedGpa: 9.5, cgpa: 9.1 },
      { studentId: 's-d', weightedGpa: 7, cgpa: 7 },
    ]);
    expect(ranks.map((r) => ({ id: r.studentId, rank: r.classRank, ties: r.tieCount }))).toEqual([
      { id: 's-a', rank: 1, ties: 2 },
      { id: 's-b', rank: 1, ties: 2 },
      { id: 's-c', rank: 3, ties: 1 },
      { id: 's-d', rank: 4, ties: 1 },
    ]);
  });

  it('sorts null GPA last and shares a rank', () => {
    const ranks = computeClassRanks([
      { studentId: 'z', weightedGpa: null, cgpa: null },
      { studentId: 'a', weightedGpa: 10, cgpa: 10 },
      { studentId: 'm', weightedGpa: null, cgpa: null },
    ]);
    expect(ranks[0]).toMatchObject({ studentId: 'a', classRank: 1 });
    expect(ranks[1]).toMatchObject({ studentId: 'm', classRank: 2, tieCount: 2 });
    expect(ranks[2]).toMatchObject({ studentId: 'z', classRank: 2, tieCount: 2 });
  });
});

describe('computeCgpa', () => {
  it('is the GPA over every course attempt', () => {
    const snap = computeCgpa(
      [
        { courseCode: 'MATH', numericScore: 95, credits: 1 },
        { courseCode: 'SCI', numericScore: 85, credits: 1 },
      ],
      CBSE_BANDS,
    );
    expect(snap.unweightedGpa).toBe(9.5);
    expect(snap.weightedGpa).toBe(9.5);
  });
});

describe('GPA rounding integrity (W3-D5)', () => {
  it('uses HALF_UP ratio rounding so weighted GPA does not drift from float math', () => {
    const snap = computeGpaSnapshot(
      [
        { courseCode: 'A', numericScore: 95, credits: 1 },
        { courseCode: 'B', numericScore: 85, credits: 2 },
        { courseCode: 'C', numericScore: 65, credits: 3 },
      ],
      CBSE_BANDS,
      { roundTo: 3, roundingMode: 'HALF_UP' },
    );
    // (10 + 9*2 + 7*3) / 6 = 49/6 = 8.166666… → 8.167
    expect(snap.weightedGpa).toBe(8.167);
    expect(roundRatio(49, 6, 3)).toBe(8.167);
  });

  it('supports HALF_EVEN (banker) policy for board-configured GPA output', () => {
    const snap = computeGpaSnapshot(
      [{ courseCode: 'EDGE', numericScore: 65, credits: 2 }],
      [{ label: 'P', minPercent: 0, maxPercent: 100, gradePoints: 2.5 }],
      { roundTo: 0, roundingMode: 'HALF_EVEN' },
    );
    expect(snap.unweightedGpa).toBe(2);
    expect(snap.weightedGpa).toBe(2);
  });

  it('rounds partial credit via ratio math instead of float multiply', () => {
    const r = applyCreditRule(
      { credits: 3, metadata: { minPercent: 33, partialCredit: true } },
      { numericScore: 50 },
      'HALF_UP',
    );
    expect(r.creditsEarned).toBe(1.5);
    expect(r.creditsEarned).toBe(roundRatio(3 * 50, 100, 2));
  });
});
