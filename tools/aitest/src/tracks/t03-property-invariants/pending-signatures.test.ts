/**
 * The committed pending-fixes.json signatures match the known defects'
 * violation details (formats from fees-model.ts, grades-live.ts and
 * core.ts agree) and nothing else: a different violation of the same
 * invariant must stay a real failure.
 */
import { describe, expect, it } from 'vitest';
import { loadPendingFixes, loadPendingMatchers } from '../../foundation/index.js';
import { signaturesFor, ViolationLog, type Domain } from './core.js';

const pending = loadPendingFixes(__dirname);
const matchers = loadPendingMatchers(__dirname);

function keyOf(domain: Domain, invariant: string, detail: string): string {
  const sigs = signaturesFor(domain, pending, matchers);
  return new ViolationLog(new Set([invariant]), null, sigs).keyFor(invariant, detail);
}

const SCALE = '[["G3",0,0.99,1],["G2",1,1,2],["G1",1.01,100,3]]';

describe('t03 pending signatures', () => {
  it('every pending entry is a signature case', () => {
    expect(pending.size).toBeGreaterThan(0);
    for (const d of ['fees', 'payroll', 'grades', 'promotion'] as const) {
      expect(() => signaturesFor(d, pending, matchers)).not.toThrow();
    }
    expect([...pending.keys()].every((k) => matchers.has(k))).toBe(true);
  });

  it('AIT-T03-001: AR / revenue on a void invoice equal to a reversed netting', () => {
    const tag = (status: string, netting: number) =>
      `INV-20261127-000001 (structure, status ${status}, face 1, paid 0, refunded 0, reversed netting ${netting})`;
    expect(
      keyOf(
        'fees',
        'ar-equals-outstanding',
        `${tag('void', 1)}: AR 1, expected 0 (void invoice owes nothing)`,
      ),
    ).toBe('ar-equals-outstanding@void-reversed-netting');
    // Not the known defect: no reversal, AR not equal to the reversal, open invoice.
    for (const d of [
      `${tag('void', 0)}: AR 1, expected 0 (void invoice owes nothing)`,
      `${tag('void', 1)}: AR 2, expected 0 (void invoice owes nothing)`,
      `${tag('open', 1)}: AR 5, expected 1 (face - paid)`,
    ]) {
      expect(keyOf('fees', 'ar-equals-outstanding', d)).toBe('ar-equals-outstanding');
    }
    expect(
      keyOf(
        'fees',
        'revenue-equals-recognised',
        `${tag('void', 7)}: revenue 7 (expected 0, excess 7), bad debt 0 (expected 0)`,
      ),
    ).toBe('revenue-equals-recognised@void-reversed-netting');
    for (const d of [
      `${tag('void', 7)}: revenue 9 (expected 0, excess 9), bad debt 0 (expected 0)`,
      `${tag('void', 7)}: revenue 7 (expected 0, excess 7), bad debt 3 (expected 0)`,
      `${tag('paid', 7)}: revenue 7 (expected 0, excess 7), bad debt 0 (expected 0)`,
    ]) {
      expect(keyOf('fees', 'revenue-equals-recognised', d)).toBe('revenue-equals-recognised');
    }
  });

  it('AIT-T03-002: payroll Replace hits staff_payroll_runs_posted_once_uidx', () => {
    const inv = 'no-unexpected-error:Replace';
    expect(
      keyOf(
        'payroll',
        inv,
        'Replace(month#5): [23505 staff_payroll_runs_posted_once_uidx] duplicate key value violates unique constraint "staff_payroll_runs_posted_once_uidx"',
      ),
    ).toBe(`${inv}@posted-once-uidx`);
    expect(
      keyOf('payroll', inv, 'Replace(month#5): [23505 staff_payroll_other_uidx] duplicate key'),
    ).toBe(inv);
    expect(keyOf('payroll', inv, 'Replace(month#5): TypeError: x is undefined')).toBe(inv);
  });

  it('AIT-T03-003: a stored letter equal to the supplied one, and letter-first GPA', () => {
    const entry = (letter: string, supplied: string) =>
      `entry 2a97210c: letter '${letter}' with score 0; scale band G3; scale labels G3/G2/G1; supplied ${supplied}`;
    expect(keyOf('grades', 'entry-grade-matches-scale', entry('G2', "'G2'"))).toBe(
      'entry-grade-matches-scale@supplied-letter',
    );
    // A letter the service derived (none supplied) or changed is another defect.
    expect(keyOf('grades', 'entry-grade-matches-scale', entry('G2', 'none'))).toBe(
      'entry-grade-matches-scale',
    );
    expect(keyOf('grades', 'entry-grade-matches-scale', entry('G2', "'G1'"))).toBe(
      'entry-grade-matches-scale',
    );
    const gpa = (courses: number, approved: number, same: string) =>
      `ComputeGpa(student#10): GPA 2 over ${courses} course(s) [["SUBJ-0",0,"G2",2]]; expected 1 over ${approved} approved on the scale ${SCALE}; letter-first GPA 2 (service ${same} it)`;
    expect(keyOf('grades', 'gpa-matches-scale', gpa(1, 1, 'equals'))).toBe(
      'gpa-matches-scale@letter-first',
    );
    expect(keyOf('grades', 'gpa-matches-scale', gpa(1, 1, 'differs from'))).toBe(
      'gpa-matches-scale',
    );
    expect(keyOf('grades', 'gpa-matches-scale', gpa(2, 1, 'equals'))).toBe('gpa-matches-scale');
  });

  it('AIT-T03-004: Rollover hits enrollments_enrolled_requires_class', () => {
    const inv = 'no-unexpected-error:Rollover';
    expect(
      keyOf(
        'promotion',
        inv,
        'Rollover(real): [23514 enrollments_enrolled_requires_class] \nInvalid `tx.enrollment.create()` invocation',
      ),
    ).toBe(`${inv}@enrolled-requires-class`);
    expect(keyOf('promotion', inv, 'Rollover(real): [23505 enrollments_unique] dup')).toBe(inv);
    expect(
      keyOf('promotion', inv, 'Rollover(dry run): [23514 enrollments_enrolled_requires_class] '),
    ).toBe(inv);
  });
});
