'use client';

import { useId, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';

import { Badge, Button, Label, Textarea } from '@proctira/ui/components';
import { ConfirmActionDialog } from '@/components/shared/confirm-action-dialog';

import {
  decideStaffLeaveAction,
  loadStaffLeaveBalanceAction,
  type StaffLeaveBalanceState,
} from '../../../staff-leave-actions';
import { inclusiveLeaveDays } from './leave-days';

/** Leave types that draw on a tracked balance (the backend never debits unpaid leave). */
const BALANCE_LEAVE_TYPES = new Set(['annual', 'sick', 'casual', 'other']);
const MAX_DECISION_REASON = 1000;

function statusVariant(status: string): 'success' | 'destructive' | 'warning' | 'outline' {
  if (status === 'approved') return 'success';
  if (status === 'rejected') return 'destructive';
  if (status === 'pending') return 'warning';
  return 'outline';
}
export function StaffLeaveStatusBadge({ status }: { status: string }) {
  return (
    <Badge variant={statusVariant(status)} className="capitalize" data-testid="leave-status">
      {status}
    </Badge>
  );
}

function plural(n: number): string {
  return `${n} day${n === 1 ? '' : 's'}`;
}

/** PRC-L056: remaining balance shown at decision time. */
function BalanceNote({
  leaveType,
  days,
  balance,
}: {
  leaveType: string;
  days: number | null;
  balance: StaffLeaveBalanceState | 'loading' | null;
}) {
  let text: string;
  if (!BALANCE_LEAVE_TYPES.has(leaveType)) {
    text = `${leaveType} leave does not use a leave balance.`;
  } else if (balance === null || balance === 'loading') {
    text = `Loading the remaining ${leaveType} balance…`;
  } else if (balance.status === 'unavailable') {
    text = `The remaining ${leaveType} balance could not be loaded.`;
  } else if (balance.status === 'none') {
    text = `No ${leaveType} leave balance is set for this staff member, so approval will be refused until HR sets one.`;
  } else {
    const remaining = balance.balanceDays;
    text = `Remaining ${leaveType} balance: ${plural(remaining)}.`;
    if (days !== null) {
      text +=
        remaining >= days
          ? ` After approval: ${plural(remaining - days)}.`
          : ` This request needs ${plural(days)}, so approval will be refused.`;
    }
  }
  return (
    <p className="text-sm text-muted-foreground" role="status" data-testid="leave-balance-note">
      {text}
    </p>
  );
}

export function StaffLeaveDecisionButtons({
  leaveId,
  staffId,
  status,
  staffName,
  leaveType,
  startDate,
  endDate,
  decisionReason,
}: {
  leaveId: string;
  staffId: string;
  status: string;
  staffName: string;
  leaveType: string;
  startDate: string;
  endDate: string;
  decisionReason?: string | null;
}) {
  const router = useRouter();
  const reasonId = useId();
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const [confirm, setConfirm] = useState<'approved' | 'rejected' | null>(null);
  const [balance, setBalance] = useState<StaffLeaveBalanceState | 'loading' | null>(null);
  const [reason, setReason] = useState('');
  const [reasonError, setReasonError] = useState<string | null>(null);

  if (status !== 'pending') {
    return (
      <p className="mt-2 text-xs text-muted-foreground" data-testid="leave-decided">
        <StaffLeaveStatusBadge status={status} />
        {decisionReason ? (
          <span className="ms-1.5" data-testid="leave-decision-reason">
            Reason: {decisionReason}
          </span>
        ) : null}
      </p>
    );
  }

  const days = inclusiveLeaveDays(startDate, endDate);
  const span = `${startDate} to ${endDate}`;
  const context = `${staffName}, ${leaveType}, ${span}${days !== null ? ` (${days} day${days === 1 ? '' : 's'})` : ''}`;

  function open(next: 'approved' | 'rejected') {
    setConfirm(next);
    setReasonError(null);
    if (BALANCE_LEAVE_TYPES.has(leaveType) && balance === null) {
      setBalance('loading');
      void loadStaffLeaveBalanceAction(staffId, leaveType).then(
        (state) => setBalance(state),
        () => setBalance({ status: 'unavailable' }),
      );
    }
  }

  function onConfirm() {
    if (!confirm) return;
    const next = confirm;
    const trimmed = reason.trim();
    if (next === 'rejected' && !trimmed) {
      setReasonError('Enter a reason for rejecting this leave.');
      return;
    }
    startTransition(async () => {
      setError(null);
      const result = await decideStaffLeaveAction(
        leaveId,
        next,
        next === 'rejected' ? trimmed : undefined,
      );
      if (result.status === 'error') {
        setError(result.message ?? 'Failed to decide leave');
        return;
      }
      setConfirm(null);
      setReason('');
      router.refresh();
    });
  }

  const balanceNote = <BalanceNote leaveType={leaveType} days={days} balance={balance} />;

  return (
    <div className="mt-2 flex flex-wrap items-center gap-2">
      <Button
        type="button"
        size="sm"
        disabled={pending}
        onClick={() => open('approved')}
        aria-label={`Approve leave for ${staffName}, ${span}`}
        data-testid="leave-approve"
      >
        Approve
      </Button>
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={pending}
        onClick={() => open('rejected')}
        aria-label={`Reject leave for ${staffName}, ${span}`}
        data-testid="leave-reject"
      >
        Reject
      </Button>
      <ConfirmActionDialog
        open={confirm === 'approved'}
        onOpenChange={(isOpen) => !isOpen && setConfirm(null)}
        title="Approve this staff leave?"
        description={`${context}. The leave will be recorded as approved and may affect coverage planning.`}
        confirmLabel="Approve leave"
        pending={pending}
        onConfirm={onConfirm}
        testId="staff-leave-approve-confirm"
      >
        {balanceNote}
      </ConfirmActionDialog>
      <ConfirmActionDialog
        open={confirm === 'rejected'}
        onOpenChange={(isOpen) => !isOpen && setConfirm(null)}
        title="Reject this staff leave?"
        description={`${context}. The leave request will be rejected. Confirm only if the staff member should remain on duty.`}
        confirmLabel="Reject leave"
        destructive
        pending={pending}
        onConfirm={onConfirm}
        testId="staff-leave-reject-confirm"
      >
        <div className="space-y-3">
          {balanceNote}
          <div className="space-y-1.5">
            <Label htmlFor={reasonId}>Reason for rejection (required)</Label>
            <Textarea
              id={reasonId}
              value={reason}
              maxLength={MAX_DECISION_REASON}
              required
              aria-invalid={reasonError ? true : undefined}
              aria-describedby={reasonError ? `${reasonId}-error` : undefined}
              onChange={(event) => {
                setReason(event.target.value);
                if (reasonError) setReasonError(null);
              }}
              data-testid="leave-reject-reason"
            />
            {reasonError ? (
              <p id={`${reasonId}-error`} className="text-sm text-destructive" role="alert">
                {reasonError}
              </p>
            ) : null}
          </div>
        </div>
      </ConfirmActionDialog>
      {error ? (
        <p className="w-full text-sm text-destructive" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
