import { describe, expect, it } from 'vitest';
import { isPayrollReturnKind, payrollReturnQuery } from './payroll-returns';

describe('payroll return queries (PR-B7)', () => {
  it('keeps only the kind parameters, in a fixed order', () => {
    expect(payrollReturnQuery('epf-ecr', { month: '2026-10', taxYear: '2026-27', x: 'y' })).toBe(
      'month=2026-10',
    );
    expect(
      payrollReturnQuery('tds-quarterly', { quarter: 'Q3', taxYear: '2026-27', part: '' }),
    ).toBe('taxYear=2026-27&quarter=Q3');
    expect(payrollReturnQuery('form-130-part-b', { taxYear: '2026-27' })).toBe('taxYear=2026-27');
  });

  it('refuses missing or malformed values', () => {
    expect(payrollReturnQuery('epf-ecr', {})).toBeNull();
    expect(payrollReturnQuery('epf-ecr', { month: '2026-13' })).toBeNull();
    expect(payrollReturnQuery('tds-quarterly', { taxYear: '2026-27', quarter: 'Q5' })).toBeNull();
    expect(
      payrollReturnQuery('form-130-part-b', { taxYear: '2026-27', staffId: '../x' }),
    ).toBeNull();
    expect(payrollReturnQuery('gratuity-provision', { asOf: '31-12-2026' })).toBeNull();
  });

  it('knows the six kinds only', () => {
    expect(isPayrollReturnKind('epf-ecr')).toBe(true);
    expect(isPayrollReturnKind('payroll')).toBe(false);
  });
});
