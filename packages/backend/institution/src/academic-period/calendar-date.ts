import { ValidationError } from '@proctira/common';

/**
 * AIT-T06-002: `Type.String({ format: 'date' })` only documents the shape (no
 * format is registered), and `new Date('2028-02-30')` silently becomes 1 March.
 * Accept only a YYYY-MM-DD string that names a real calendar day (the rule of
 * PRC-L155, `staff/src/training-schemas.ts`).
 */
export function isCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number) as [number, number, number];
  if (y < 1 || m < 1 || m > 12 || d < 1) return false;
  const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return d <= daysInMonth;
}

/** Throws a 400 VALIDATION_ERROR naming every supplied date field that is not a real day. */
export function assertCalendarDates(dates: { startDate?: string; endDate?: string }): void {
  const errors = (['startDate', 'endDate'] as const)
    .filter((field) => dates[field] !== undefined && !isCalendarDate(dates[field]))
    .map((field) => ({
      field,
      rule: 'calendarDate',
      message: 'Enter a real calendar date (YYYY-MM-DD)',
    }));
  if (errors.length > 0) {
    throw new ValidationError('Enter a real calendar date (YYYY-MM-DD)', errors);
  }
}
