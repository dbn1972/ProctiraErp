/**
 * PRC-L244 (owner decision 2026-11-21): saving a grade keeps it as a draft; only the
 * explicit Release action returns it to the student.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import enMessages from '@/messages/en.json';

const gradeSubmissionAction = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('../actions', () => ({
  gradeSubmissionAction: (...args: unknown[]) => gradeSubmissionAction(...args),
}));

import { GradeSubmissionForm } from './grade-submission-form';

function renderForm() {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <GradeSubmissionForm
        assignmentId="a1"
        submissionId="s1"
        maxScore={10}
        initialScore={null}
        initialFeedback={null}
      />
    </NextIntlClientProvider>,
  );
}

describe('GradeSubmissionForm (PRC-L244)', () => {
  beforeEach(() => {
    gradeSubmissionAction.mockReset();
    gradeSubmissionAction.mockResolvedValue({ status: 'success', id: 's1' });
  });

  it('Save grade stores a draft (returnToStudent: false)', async () => {
    renderForm();
    fireEvent.change(screen.getByLabelText('Score'), { target: { value: '7' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save grade' }));
    await waitFor(() => expect(gradeSubmissionAction).toHaveBeenCalledTimes(1));
    expect(gradeSubmissionAction).toHaveBeenCalledWith('a1', 's1', {
      score: 7,
      feedback: undefined,
      returnToStudent: false,
    });
    expect(await screen.findByRole('status')).toHaveTextContent('Saved');
  });

  it('Release to student returns the grade (returnToStudent: true)', async () => {
    renderForm();
    fireEvent.change(screen.getByLabelText('Score'), { target: { value: '9' } });
    fireEvent.click(screen.getByRole('button', { name: 'Release to student' }));
    await waitFor(() => expect(gradeSubmissionAction).toHaveBeenCalledTimes(1));
    expect(gradeSubmissionAction).toHaveBeenCalledWith('a1', 's1', {
      score: 9,
      feedback: undefined,
      returnToStudent: true,
    });
    expect(await screen.findByRole('status')).toHaveTextContent('Released to student');
  });
});
