/**
 * PR-B7 shared types and errors for the payroll returns.
 */
import { AppError } from '@proctira/common';

/** A value a return needs that Proctira does not hold. Staff ids only, never names. */
export interface ReturnGap {
  staffId: string;
  field: string;
  reason: string;
}

/** HTTP 409: the return reads posted runs only. */
export class PayrollNotPostedError extends AppError {
  constructor(message: string) {
    super(message, 'PAYROLL_NOT_POSTED', 409);
  }
}

/** HTTP 422: a value the upload file needs is missing (listed by staff id only). */
export class StatutoryDataMissingError extends AppError {
  constructor(message: string, staffIds: readonly string[], field: string) {
    super(
      message,
      'STATUTORY_DATA_MISSING',
      422,
      staffIds.map((staffId) => ({
        field: `${field}:${staffId}`,
        rule: 'required',
        message: staffId,
      })),
    );
  }
}

/** HTTP 422: the school has not configured what the return needs. */
export class StatutoryNotConfiguredError extends AppError {
  constructor(message: string) {
    super(message, 'STATUTORY_NOT_CONFIGURED', 422);
  }
}

/** Paise to whole rupees, nearest rupee. */
export function rupees(cents: number): number {
  return Math.round(cents / 100);
}

/** Paise to rupees with two decimals (number). */
export function rupeesExact(cents: number): number {
  return Math.round(cents) / 100;
}
