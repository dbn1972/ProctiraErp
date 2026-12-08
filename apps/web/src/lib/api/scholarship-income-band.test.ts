/**
 * PRC-L436 (DR49): approvers see the applicant's family income only as a band.
 * The mapped application never carries the raw figure.
 */
import { describe, expect, it, vi } from 'vitest';

const gatewayFetch = vi.fn();
vi.mock('./gateway', async () => {
  const actual = await vi.importActual<typeof import('./gateway')>('./gateway');
  return { ...actual, gatewayFetch: (...args: unknown[]) => gatewayFetch(...args) };
});

import { familyIncomeBand, getScholarshipApplication } from './scholarships';

describe('PRC-L436 familyIncomeBand', () => {
  it.each([
    [0, 'Below ₹1 lakh'],
    [99_999, 'Below ₹1 lakh'],
    [100_000, '₹1 lakh – ₹2.5 lakh'],
    [240_000, '₹1 lakh – ₹2.5 lakh'],
    [250_000, '₹2.5 lakh – ₹5 lakh'],
    [650_000, '₹5 lakh – ₹8 lakh'],
    [800_000, '₹8 lakh and above'],
  ])('%d → %s', (income, band) => {
    expect(familyIncomeBand(income)).toBe(band);
  });

  it('is null when income is not declared or not a number', () => {
    expect(familyIncomeBand(undefined)).toBeNull();
    expect(familyIncomeBand('240000')).toBeNull();
    expect(familyIncomeBand(-1)).toBeNull();
    expect(familyIncomeBand(Number.NaN)).toBeNull();
  });
});

describe('PRC-L436 mapped application', () => {
  it('carries the band and drops the raw financial figures', async () => {
    gatewayFetch.mockResolvedValue({
      ok: true,
      status: 200,
      data: {
        id: 'a1',
        status: 'submitted',
        financialInfo: { familyIncome: 240_000, numberOfDependents: 3 },
      },
    });
    const application = await getScholarshipApplication('a1');
    expect(application?.familyIncomeBand).toBe('₹1 lakh – ₹2.5 lakh');
    expect(JSON.stringify(application)).not.toContain('240000');
    expect(application).not.toHaveProperty('financialInfo');
  });
});
