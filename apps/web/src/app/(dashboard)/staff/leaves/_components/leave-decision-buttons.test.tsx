/**
 * PRC-L056 — leave decisions carry staff/date context; transcript issue needs confirm.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const decideStaffLeaveAction = vi.fn();
const loadStaffLeaveBalanceAction = vi.fn();
const issueTranscriptAction = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('../../../staff-leave-actions', () => ({
  decideStaffLeaveAction: (...a: unknown[]) => decideStaffLeaveAction(...a),
  loadStaffLeaveBalanceAction: (...a: unknown[]) => loadStaffLeaveBalanceAction(...a),
}));
vi.mock('@/app/(dashboard)/gradebook-actions', () => ({
  issueTranscriptAction: (...a: unknown[]) => issueTranscriptAction(...a),
}));

import { StaffLeaveDecisionButtons } from './leave-decision-buttons';
import { inclusiveLeaveDays } from './leave-days';
import { IssueTranscriptByName } from '../../../students/_components/issue-transcript-by-name';

beforeEach(() => {
  decideStaffLeaveAction.mockReset();
  loadStaffLeaveBalanceAction.mockReset();
  loadStaffLeaveBalanceAction.mockResolvedValue({ status: 'ok', balanceDays: 5 });
  issueTranscriptAction.mockReset();
});

describe('StaffLeaveDecisionButtons (PRC-L056)', () => {
  it('gives each row unique accessible names with staff and dates', () => {
    render(
      <>
        <StaffLeaveDecisionButtons
          leaveId="l1"
          staffId="s-1"
          status="pending"
          staffName="Asha Rao"
          leaveType="casual"
          startDate="2025-04-01"
          endDate="2025-04-03"
        />
        <StaffLeaveDecisionButtons
          leaveId="l2"
          staffId="s-2"
          status="pending"
          staffName="Ravi Kumar"
          leaveType="sick"
          startDate="2025-04-05"
          endDate="2025-04-05"
        />
      </>,
    );
    const approves = screen.getAllByRole('button', { name: /^Approve leave for/ });
    const names = approves.map((b) => b.getAttribute('aria-label'));
    expect(new Set(names).size).toBe(2);
    expect(names[0]).toBe('Approve leave for Asha Rao, 2025-04-01 to 2025-04-03');
    fireEvent.click(screen.getByRole('button', { name: /Reject leave for Ravi Kumar/ }));
    expect(screen.getByText(/Ravi Kumar, sick, 2025-04-05 to 2025-04-05 \(1 day\)/)).toBeVisible();
  });

  it('counts inclusive days', () => {
    expect(inclusiveLeaveDays('2025-04-01', '2025-04-03')).toBe(3);
    expect(inclusiveLeaveDays('2025-04-03', '2025-04-01')).toBeNull();
  });
});

describe('StaffLeaveDecisionButtons balance and reject reason (PRC-L056)', () => {
  function renderPending(leaveType = 'annual') {
    render(
      <StaffLeaveDecisionButtons
        leaveId="l1"
        staffId="s-1"
        status="pending"
        staffName="Asha Rao"
        leaveType={leaveType}
        startDate="2025-04-01"
        endDate="2025-04-03"
      />,
    );
  }

  it('shows the remaining balance and the balance after approval', async () => {
    renderPending();
    fireEvent.click(screen.getByTestId('leave-approve'));
    expect(loadStaffLeaveBalanceAction).toHaveBeenCalledWith('s-1', 'annual');
    expect(
      await screen.findByText(/Remaining annual balance: 5 days\. After approval: 2 days\./),
    ).toBeVisible();
  });

  it('warns when the request exceeds the balance or no balance is set', async () => {
    loadStaffLeaveBalanceAction.mockResolvedValueOnce({ status: 'ok', balanceDays: 2 });
    renderPending();
    fireEvent.click(screen.getByTestId('leave-approve'));
    expect(
      await screen.findByText(/This request needs 3 days, so approval will be refused\./),
    ).toBeVisible();
  });

  it('does not read a balance for unpaid leave', () => {
    renderPending('unpaid');
    fireEvent.click(screen.getByTestId('leave-approve'));
    expect(loadStaffLeaveBalanceAction).not.toHaveBeenCalled();
    expect(screen.getByTestId('leave-balance-note')).toHaveTextContent(
      'unpaid leave does not use a leave balance.',
    );
  });

  it('requires a reason to reject and sends it with the decision', async () => {
    decideStaffLeaveAction.mockResolvedValue({ status: 'success', id: 'l1' });
    renderPending();
    fireEvent.click(screen.getByTestId('leave-reject'));
    fireEvent.click(screen.getByTestId('staff-leave-reject-confirm-confirm'));
    expect(decideStaffLeaveAction).not.toHaveBeenCalled();
    expect(await screen.findByText('Enter a reason for rejecting this leave.')).toBeVisible();
    fireEvent.change(screen.getByLabelText('Reason for rejection (required)'), {
      target: { value: '  Exam week, no cover  ' },
    });
    fireEvent.click(screen.getByTestId('staff-leave-reject-confirm-confirm'));
    await waitFor(() =>
      expect(decideStaffLeaveAction).toHaveBeenCalledWith('l1', 'rejected', 'Exam week, no cover'),
    );
  });

  it('approves without a reason', async () => {
    decideStaffLeaveAction.mockResolvedValue({ status: 'success', id: 'l1' });
    renderPending();
    fireEvent.click(screen.getByTestId('leave-approve'));
    fireEvent.click(screen.getByTestId('staff-leave-approve-confirm-confirm'));
    await waitFor(() =>
      expect(decideStaffLeaveAction).toHaveBeenCalledWith('l1', 'approved', undefined),
    );
  });

  it('shows the recorded reason on a decided leave', () => {
    render(
      <StaffLeaveDecisionButtons
        leaveId="l1"
        staffId="s-1"
        status="rejected"
        staffName="Asha Rao"
        leaveType="annual"
        startDate="2025-04-01"
        endDate="2025-04-03"
        decisionReason="Exam week, no cover"
      />,
    );
    expect(screen.getByTestId('leave-decision-reason')).toHaveTextContent(
      'Reason: Exam week, no cover',
    );
  });
});

describe('IssueTranscriptByName (PRC-L056)', () => {
  it('requires confirmation naming the student before issuing', async () => {
    issueTranscriptAction.mockResolvedValue({ ok: true, extra: { version: 2 } });
    render(<IssueTranscriptByName students={[{ id: 's1', label: 'Meera Nair' }]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Issue official transcript' }));
    expect(issueTranscriptAction).not.toHaveBeenCalled();
    expect(screen.getByText('Issue official transcript for Meera Nair?')).toBeVisible();
    fireEvent.click(screen.getByTestId('issue-transcript-confirm-confirm'));
    await waitFor(() => expect(issueTranscriptAction).toHaveBeenCalledWith({ studentId: 's1' }));
    // The picker keeps its own (empty) search live region, so match the issue message.
    expect(await screen.findByText('Issued transcript version 2.')).toHaveAttribute(
      'role',
      'status',
    );
  });
});
