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

describe('t03 pending signatures', () => {
  it('every pending entry is a signature case', () => {
    for (const d of ['fees', 'payroll', 'grades', 'promotion'] as const) {
      expect(() => signaturesFor(d, pending, matchers)).not.toThrow();
    }
    expect([...pending.keys()].every((k) => matchers.has(k))).toBe(true);
  });

  it('restored findings (AIT-T03-001..004) are real failures again, not pending-fix', () => {
    for (const key of [
      'prop:fees:ar-equals-outstanding@void-reversed-netting',
      'prop:fees:revenue-equals-recognised@void-reversed-netting',
      'prop:payroll:no-unexpected-error:Replace@posted-once-uidx',
      'prop:grades:entry-grade-matches-scale@supplied-letter',
      'prop:grades:gpa-matches-scale@letter-first',
      'prop:promotion:no-unexpected-error:Rollover@enrolled-requires-class',
    ]) {
      expect(pending.has(key)).toBe(false);
    }
    for (const [domain, invariant, detail] of [
      [
        'fees',
        'ar-equals-outstanding',
        'INV-1 (structure, status void, face 1, paid 0, refunded 0, reversed netting 1): AR 1, expected 0 (void invoice owes nothing)',
      ],
      [
        'payroll',
        'no-unexpected-error:Replace',
        'Replace(month#5): [23505 staff_payroll_runs_posted_once_uidx] duplicate key',
      ],
      [
        'grades',
        'entry-grade-matches-scale',
        "entry 2a97210c: letter 'G2' with score 0; scale band G3; scale labels G3/G2/G1; supplied 'G2'",
      ],
      [
        'promotion',
        'no-unexpected-error:Rollover',
        'Rollover(real): [23514 enrollments_enrolled_requires_class] ',
      ],
    ] as const) {
      expect(keyOf(domain, invariant, detail)).toBe(invariant);
    }
  });
});
