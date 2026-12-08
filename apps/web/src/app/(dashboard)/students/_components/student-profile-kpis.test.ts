/**
 * PRC-L054 — profile KPIs derive from gradebook + invoices, never customData.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  attendanceOnTrack,
  averageScore,
  gradeBadgeVariant,
  gradeOutcome,
  gradingScaleOutcomes,
  recentGradeEntries,
  summarizeFeeStatus,
} from './student-profile-kpis';

describe('student profile KPIs (PRC-L054)', () => {
  it('average score follows gradebook scores', () => {
    expect(averageScore([])).toBeNull();
    expect(averageScore([{ numericScore: 80 }, { numericScore: null }, { numericScore: 60 }])).toBe(
      70,
    );
    expect(averageScore([{ numericScore: 80 }, { numericScore: 90 }])).toBe(85);
  });

  it('a failed assessment never renders with the success variant', () => {
    expect(gradeBadgeVariant(gradeOutcome({ letterGrade: 'F', metadata: {} }))).toBe('destructive');
    expect(gradeBadgeVariant(gradeOutcome({ letterGrade: 'B', metadata: { passed: false } }))).toBe(
      'destructive',
    );
    expect(gradeBadgeVariant(gradeOutcome({ letterGrade: 'A', metadata: {} }))).toBe('success');
    expect(gradeBadgeVariant(gradeOutcome({ letterGrade: null, metadata: {} }))).toBe('outline');
  });

  it('fee status reflects unpaid / overdue invoices and hides when none exist', () => {
    expect(summarizeFeeStatus([])).toBeNull();
    expect(summarizeFeeStatus([{ status: 'void' }])).toBeNull();
    expect(summarizeFeeStatus([{ status: 'paid' }, { status: 'open' }])).toEqual({
      label: '1 unpaid',
      tone: 'due',
    });
    expect(summarizeFeeStatus([{ status: 'open' }, { status: 'overdue' }])?.tone).toBe('overdue');
    expect(summarizeFeeStatus([{ status: 'paid' }])).toEqual({ label: 'Clear', tone: 'clear' });
  });

  it('recent entries are newest first', () => {
    const out = recentGradeEntries(
      [{ enteredAt: '2025-01-01' }, { enteredAt: '2025-03-01' }, { enteredAt: '2025-02-01' }],
      2,
    );
    expect(out.map((e) => e.enteredAt)).toEqual(['2025-03-01', '2025-02-01']);
  });

  it('profile page no longer reads KPI values from customData', () => {
    const src = readFileSync(join(__dirname, '../[id]/page.tsx'), 'utf8');
    for (const key of [
      'avgScore',
      'averageScore',
      'rankBand',
      'feeStatus',
      'feeClearanceStatus',
      'attendance',
      'attendanceRate',
    ]) {
      expect(src).not.toContain(`cd, '${key}'`);
    }
    expect(src).not.toContain("cd['recentAssessments']");
    expect(src).not.toMatch(/<Badge variant="success" className="text-xs">/);
  });

  it('PRC-L054: the on-track threshold comes from the tenant setting (default 90)', () => {
    expect(attendanceOnTrack(80, 75)).toBe(true);
    expect(attendanceOnTrack(80, 85)).toBe(false);
    expect(attendanceOnTrack(89, null)).toBe(false);
    expect(attendanceOnTrack(90, undefined)).toBe(true);
  });

  it('PRC-L054: failing grades come from the tenant grading scale', () => {
    const outcomes = gradingScaleOutcomes([
      {
        bands: [
          { label: 'A1', minPercent: 91, maxPercent: 100, gradePoints: 10 },
          { label: 'D', minPercent: 33, maxPercent: 40.99, gradePoints: 4 },
          { label: 'E1', minPercent: 21, maxPercent: 32.99, gradePoints: 0 },
          { label: 'E', minPercent: 0, maxPercent: 20.99, gradePoints: 1 },
          { label: 'X', minPercent: 0, maxPercent: 0, gradePoints: null },
        ],
      },
    ]);
    // E1 is a fail band on the scale, though not in the built-in letter list.
    expect(gradeOutcome({ letterGrade: 'e1', metadata: {} }, outcomes)).toBe('fail');
    // This scale gives E grade points, so it passes here.
    expect(gradeOutcome({ letterGrade: 'E', metadata: {} }, outcomes)).toBe('pass');
    expect(gradeOutcome({ letterGrade: 'D', metadata: {} }, outcomes)).toBe('pass');
    // Unknown to the scale: built-in letters still apply.
    expect(gradeOutcome({ letterGrade: 'F', metadata: {} }, outcomes)).toBe('fail');
    // An explicit outcome wins over the scale.
    expect(gradeOutcome({ letterGrade: 'E1', metadata: { passed: true } }, outcomes)).toBe('pass');
  });
});
