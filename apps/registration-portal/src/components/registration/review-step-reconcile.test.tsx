/**
 * PRC-L224 — a submission key reused with edited details (the earlier attempt
 * was stored, e.g. its response was lost) is reconciled, not swallowed: the
 * 409 names the stored application, the review step says the latest changes
 * were not sent and links to that application, and nothing is resubmitted
 * under a new key (no duplicate application).
 */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import messages from '@/messages/en.json';
import { RegistrationApiError, submitRegistration, type FormConfiguration } from '@/lib/api';
import { LAST_TRACKING_NUMBER_KEY } from '@/lib/registration-draft';

const push = vi.fn();
const params = new URLSearchParams();
vi.mock('next/navigation', () => ({
  useSearchParams: () => params,
  useRouter: () => ({ push, replace: vi.fn(), refresh: vi.fn() }),
}));

const submitMock = vi.fn();
vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api');
  return { ...actual, submitRegistration: (...args: unknown[]) => submitMock(...args) };
});

import { RegistrationProvider, useRegistration } from './registration-context';
import { ReviewStep } from './review-step';

const INSTITUTION_ID = '7b0f5a52-3c1e-4c2a-9d4e-2f1a6b8c9d01';
const configuration: FormConfiguration = {
  id: '7b0f5a52-3c1e-4c2a-9d4e-2f1a6b8c9d02',
  institutionId: INSTITUTION_ID,
  version: 1,
  publishedAt: '2026-01-01T00:00:00Z',
  fields: [],
};

let api: ReturnType<typeof useRegistration> | null = null;
function Probe() {
  api = useRegistration();
  return null;
}

function renderReview() {
  render(
    <NextIntlClientProvider locale="en" messages={messages}>
      <RegistrationProvider institutionType="primary">
        <Probe />
        <ReviewStep institutionType="primary" configuration={configuration} />
      </RegistrationProvider>
    </NextIntlClientProvider>,
  );
}

afterEach(() => {
  window.sessionStorage.clear();
  submitMock.mockReset();
  push.mockReset();
  api = null;
});

describe('PRC-L224 reused submission key reconciliation', () => {
  it('names the stored application and never resubmits under a new key', async () => {
    submitMock.mockRejectedValue(
      new RegistrationApiError(
        'This submission key was already used for a different application payload.',
        409,
        'IDEMPOTENCY_KEY_REUSED',
        [],
        { trackingNumber: 'REG-2026-ABC123', submittedAt: '2026-03-01T10:00:00Z' },
      ),
    );
    renderReview();
    await act(async () => {
      api!.update({
        institutionId: INSTITUTION_ID,
        firstName: 'Asha',
        lastName: 'Rao',
        dateOfBirth: '2015-06-01',
        gender: 'female',
        guardianName: 'Meera Rao',
        guardianPhone: '+919876543210',
      });
    });
    const keyBefore = api!.draft.submissionKey;
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: messages.common.submit }));
    });
    const panel = await screen.findByTestId('registration-already-submitted');
    expect(panel.textContent).toContain('REG-2026-ABC123');
    expect(panel.textContent).toContain('Your latest changes were not sent');
    expect(submitMock).toHaveBeenCalledTimes(1);
    expect(submitMock.mock.calls[0]![1]).toBe(keyBefore);
    expect(api!.draft.submissionKey).toBe(keyBefore);

    await act(async () => {
      fireEvent.click(
        screen.getByRole('button', { name: messages.registration.viewEarlierApplication }),
      );
    });
    expect(window.sessionStorage.getItem(LAST_TRACKING_NUMBER_KEY)).toBe('REG-2026-ABC123');
    expect(push).toHaveBeenCalledWith('/apply/success');
    expect(submitMock).toHaveBeenCalledTimes(1);
  });
});

describe('PRC-L224 submitRegistration error parsing', () => {
  it('exposes existingApplication from a 409 body', async () => {
    const { submitRegistration: realSubmit } =
      await vi.importActual<typeof import('@/lib/api')>('@/lib/api');
    const transport = vi.fn(async (path: string) => {
      if (path === '/registrations/challenge') return new Response(null, { status: 404 });
      return new Response(
        JSON.stringify({
          code: 'IDEMPOTENCY_KEY_REUSED',
          message: 'reused',
          statusCode: 409,
          existingApplication: { trackingNumber: 'REG-1', submittedAt: '2026-03-01T10:00:00Z' },
        }),
        { status: 409, headers: { 'content-type': 'application/json' } },
      );
    });
    const error = await realSubmit({} as never, 'key-12345678', transport).catch((e) => e);
    expect(error).toBeInstanceOf(RegistrationApiError);
    expect((error as RegistrationApiError).code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect((error as RegistrationApiError).existingApplication).toEqual({
      trackingNumber: 'REG-1',
      submittedAt: '2026-03-01T10:00:00Z',
    });
    expect(submitRegistration).not.toBe(realSubmit);
  });
});
