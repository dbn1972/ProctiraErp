/**
 * AIT-T12-009: drafting an offer for a grade with no seat-matrix row showed only "Failed to
 * create offer". The gateway answers 422 "No seat matrix row configured for this class quota";
 * the action now says what to set up, in fixed copy (the gateway text is never forwarded).
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/api/admissions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/admissions')>()),
  createAdmissionOffer: vi.fn(),
}));

import { createAdmissionOffer } from '@/lib/api/admissions';
import { GatewayError } from '@/lib/api/gateway';
import { createOfferAction } from './admissions-actions';

const INPUT = {
  applicationId: '11111111-1111-4111-8111-111111111111',
  classId: '22222222-2222-4222-8222-222222222222',
};

describe('createOfferAction business-rule copy (AIT-T12-009)', () => {
  it('names the missing seat matrix instead of a bare failure', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(createAdmissionOffer).mockRejectedValue(
      new GatewayError({
        status: 422,
        code: 'BUSINESS_RULE_ERROR',
        message: 'No seat matrix row configured for this class quota',
        correlationId: 'corr-0123456789',
      }),
    );
    const result = await createOfferAction(INPUT);
    expect(result).toEqual({
      status: 'error',
      message:
        'No seats are set up for this class and quota. Add them in Admissions > Seat matrix, then draft the offer again. (ref corr-0123456789)',
    });
    spy.mockRestore();
  });

  it('keeps the fixed fallback for any other refusal', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(createAdmissionOffer).mockRejectedValue(
      new GatewayError({ status: 422, code: 'BUSINESS_RULE_ERROR', message: 'Something else' }),
    );
    const result = await createOfferAction(INPUT);
    expect(result.status).toBe('error');
    expect(result.message).toMatch(/^Failed to create offer \(ref /);
    spy.mockRestore();
  });
});
