/** Filter parsing shared by the statutory providers. Every failure is a 400 ValidationError. */
import { ValidationError } from '@proctira/common';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MONTH = /^(\d{4})-(0[1-9]|1[0-2])$/;
const FINANCIAL_YEAR = /^(\d{4})-(\d{2})$/;

function invalid(field: string, rule: string, message: string): never {
  throw new ValidationError(`Invalid statutory report filter '${field}'`, [
    { field: `filters.${field}`, rule, message },
  ]);
}

function present(value: unknown): boolean {
  return value !== undefined && value !== null && value !== '';
}

export function requireUuid(filters: Record<string, unknown>, field: string): string {
  const value = filters[field];
  if (!present(value)) invalid(field, 'required', `${field} is required`);
  if (typeof value !== 'string' || !UUID.test(value)) invalid(field, 'format', 'Expected a UUID');
  return value.toLowerCase();
}

export function optionalUuid(filters: Record<string, unknown>, field: string): string | null {
  return present(filters[field]) ? requireUuid(filters, field) : null;
}

export interface MonthWindow {
  month: string;
  start: string;
  end: string;
  days: string[];
}

/** `YYYY-MM` → the calendar month's first and last date and every date in it. */
export function requireMonth(filters: Record<string, unknown>, field = 'month'): MonthWindow {
  const value = filters[field];
  if (!present(value)) invalid(field, 'required', `${field} is required`);
  const m = typeof value === 'string' ? MONTH.exec(value) : null;
  if (!m) invalid(field, 'format', 'Expected YYYY-MM');
  const yyyy = m[1]!;
  const mm = m[2]!;
  const count = new Date(Date.UTC(Number(yyyy), Number(mm), 0)).getUTCDate();
  const days = Array.from(
    { length: count },
    (_, i) => `${yyyy}-${mm}-${String(i + 1).padStart(2, '0')}`,
  );
  return { month: `${yyyy}-${mm}`, start: days[0]!, end: days[count - 1]!, days };
}

export interface FinancialYear {
  label: string;
  start: string;
  end: string;
}

/** Indian financial year `YYYY-YY` (1 April to 31 March), e.g. 2026-27. */
export function requireFinancialYear(
  filters: Record<string, unknown>,
  field = 'financialYear',
): FinancialYear {
  const value = filters[field];
  if (!present(value)) invalid(field, 'required', `${field} is required`);
  const m = typeof value === 'string' ? FINANCIAL_YEAR.exec(value) : null;
  const first = m ? Number(m[1]) : NaN;
  if (!m || (first + 1) % 100 !== Number(m[2])) {
    invalid(field, 'format', 'Expected YYYY-YY with consecutive years, e.g. 2026-27');
  }
  return { label: `${m[1]!}-${m[2]!}`, start: `${first}-04-01`, end: `${first + 1}-03-31` };
}

/** At least one of `fields` must be present. */
export function requireOneOf(filters: Record<string, unknown>, fields: readonly string[]): void {
  if (!fields.some((f) => present(filters[f]))) {
    invalid(fields.join('|'), 'required', `One of ${fields.join(', ')} is required`);
  }
}
