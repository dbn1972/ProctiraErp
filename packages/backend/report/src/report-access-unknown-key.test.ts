/**
 * Statutory PR-A: report_runs and report_artifacts now also hold statutory keys.
 * `canAccessReport` must answer false for a key outside REPORT_ENTITLEMENTS
 * (before the guard the lookup was undefined and `.has` threw a TypeError, so
 * a non-manager listing runs or opening a statutory artifact on the catalogue
 * routes got a 500). Managers keep reading every key.
 */
import { describe, expect, it } from 'vitest';

import { canAccessReport, entitledReportKeys } from './report-access.js';

const r = (...ids: string[]) => ids.map((roleId) => ({ roleId }));
type Key = Parameters<typeof canAccessReport>[1];

describe('canAccessReport with keys outside the catalogue', () => {
  it('returns false (no throw) for a non-manager', () => {
    for (const key of ['udise_plus_dcf', 'tuition_fee_certificate', 'constructor', '__proto__']) {
      expect(() => canAccessReport(r('bursar'), key as Key)).not.toThrow();
      expect(canAccessReport(r('bursar'), key as Key)).toBe(false);
      expect(canAccessReport(r('teacher'), key as Key)).toBe(false);
    }
  });

  it('keeps managers on every key and catalogue entitlements unchanged', () => {
    expect(canAccessReport(r('principal'), 'udise_plus_dcf' as Key)).toBe(true);
    expect(canAccessReport(r('bursar'), 'fee_dues')).toBe(true);
    expect(canAccessReport(r('bursar'), 'exam_results')).toBe(false);
    expect(entitledReportKeys(r('bursar'))).toEqual(['fee_dues']);
  });
});
