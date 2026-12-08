/**
 * AI test program t14 (mutation testing): kills surviving mutants in the
 * shared cents helpers every fees and payroll path uses. Each case pins one
 * conversion rule the existing tests left unchecked: whitespace, sign, zero,
 * overflow, non-finite and epsilon boundaries, and the Postgres coercions.
 */
import { describe, expect, it } from 'vitest';

import {
  assertMajorMatchesCents,
  centsToMajorUnits,
  majorUnitsToCents,
  pgIntegerCents,
  pgNumericMajorToCents,
  pgOptionalIntegerCents,
} from './cents.js';

describe('t14 majorUnitsToCents strings', () => {
  it('trims whitespace and pads a single fractional digit', () => {
    expect(majorUnitsToCents('  12.5 ')).toBe(1_250);
    expect(majorUnitsToCents('0.05')).toBe(5);
  });

  it('negates only with allowNegative and keeps -0 as 0', () => {
    expect(majorUnitsToCents('-12.34', { allowNegative: true })).toBe(-1_234);
    expect(Object.is(majorUnitsToCents('-0.00', { allowNegative: true }), 0)).toBe(true);
    expect(() => majorUnitsToCents('-1')).toThrow(/non-negative decimal/);
    expect(() => majorUnitsToCents('-', { allowNegative: true })).toThrow(/not a decimal/);
  });

  it('refuses an amount that overflows safe integer cents', () => {
    expect(() => majorUnitsToCents('900719925474099.93')).toThrow(/overflows safe integer/);
  });
});

describe('t14 majorUnitsToCents numbers', () => {
  it('refuses non-finite and non-number input', () => {
    for (const v of [Number.NaN, Number.POSITIVE_INFINITY, null, undefined, {}]) {
      expect(() => majorUnitsToCents(v as never)).toThrow(/not a finite number/);
    }
  });

  it('accepts zero and refuses negatives unless allowed', () => {
    expect(majorUnitsToCents(0)).toBe(0);
    expect(Object.is(majorUnitsToCents(-0, { allowNegative: true }), 0)).toBe(true);
    expect(() => majorUnitsToCents(-0.01)).toThrow(/non-negative/);
    expect(majorUnitsToCents(-0.01, { allowNegative: true })).toBe(-1);
  });

  it('refuses overflow and values off a whole cent', () => {
    expect(() => majorUnitsToCents(1e17)).toThrow(/overflows safe integer/);
    expect(() => majorUnitsToCents(0.005)).toThrow(/not representable/);
    expect(majorUnitsToCents(0.1 + 0.2)).toBe(30);
  });
});

describe('t14 centsToMajorUnits', () => {
  it('formats zero, negatives and refuses fractional cents', () => {
    expect(centsToMajorUnits(0)).toBe('0.00');
    expect(centsToMajorUnits(-5)).toBe('-0.05');
    expect(centsToMajorUnits(1_234)).toBe('12.34');
    expect(() => centsToMajorUnits(1.5)).toThrow(/integer cent amount/);
  });

  it('assertMajorMatchesCents passes a match and refuses a mismatch', () => {
    expect(() => assertMajorMatchesCents('12.34', 1_234)).not.toThrow();
    expect(() => assertMajorMatchesCents('12.34', 1_235)).toThrow(/does not reconcile/);
  });
});

describe('t14 Postgres cents coercion', () => {
  it('accepts safe bigint and refuses out-of-range bigint', () => {
    expect(pgIntegerCents(42n)).toBe(42);
    expect(() => pgIntegerCents(2n ** 60n)).toThrow(/overflow/);
    expect(() => pgIntegerCents(-(2n ** 60n))).toThrow(/overflow/);
  });

  it('refuses fractional or unsafe numbers', () => {
    expect(() => pgIntegerCents(1.5)).toThrow(/safe integer/);
    expect(() => pgIntegerCents(2 ** 60)).toThrow(/safe integer/);
  });

  it('trims integer strings and refuses empty, float or out-of-range strings', () => {
    expect(pgIntegerCents(' -42 ')).toBe(-42);
    for (const bad of ['', '  ', '10.5', '1e3']) {
      expect(() => pgIntegerCents(bad)).toThrow(/not an integer string/);
    }
    expect(() => pgIntegerCents('99999999999999999999')).toThrow(/overflow/);
    expect(() => pgIntegerCents(true)).toThrow(/unsupported type/);
  });

  it('maps null to null and coerces NUMERIC major strings', () => {
    expect(pgOptionalIntegerCents(null)).toBeNull();
    expect(pgOptionalIntegerCents(undefined)).toBeNull();
    expect(pgOptionalIntegerCents('7')).toBe(7);
    expect(pgNumericMajorToCents('12.30')).toBe(1_230);
    expect(() => pgNumericMajorToCents(null)).toThrow(/unsupported type/);
  });
});
