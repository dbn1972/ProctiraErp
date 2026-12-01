/**
 * PRC-M482: the edit form hands a legacy "Code:" value to the API client as
 * `legacyCode` (moved to the column only when the column accepts it), never as
 * a bare `code` that a duplicate or invalid legacy value would make unsavable.
 */
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ScholarshipProgram } from '@/lib/api/scholarships';
import { EditProgramForm } from './edit-program-form';

const updateScholarshipProgramAction = vi.fn();
vi.mock('../actions', () => ({
  updateScholarshipProgramAction: (...a: unknown[]) => updateScholarshipProgramAction(...a),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));

const PROGRAM: ScholarshipProgram = {
  id: 'p1',
  name: 'Merit Award',
  code: 'MERIT',
  codeFromLegacyDescription: true,
  totalSlots: 10,
  awardAmountCents: 100_000,
  awardAmount: 1000,
  currency: 'INR',
  applicationStartDate: '2026-01-01',
  applicationEndDate: '2026-02-01',
  status: 'OPEN',
  description: 'Need',
};

describe('EditProgramForm legacy code (PRC-M482)', () => {
  it('passes the legacy code as an option, not as the code field', async () => {
    updateScholarshipProgramAction.mockResolvedValue({ status: 'success' });
    render(<EditProgramForm program={PROGRAM} />);
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(updateScholarshipProgramAction).toHaveBeenCalledTimes(1));
    const [id, input, options] = updateScholarshipProgramAction.mock.calls[0]!;
    expect(id).toBe('p1');
    expect(input).not.toHaveProperty('code');
    expect(input).toMatchObject({ name: 'Merit Award', description: 'Need' });
    expect(options).toEqual({ legacyCode: 'MERIT' });
  });
});
