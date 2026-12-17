'use server';

import { revalidatePath } from 'next/cache';

import {
  createStaffLeave,
  decideStaffLeave,
  listStaffLeaveBalancesResult,
  type CreateStaffLeaveInput,
} from '@/lib/api/staff';
import { genericActionErrorMessage, type BusinessRuleCopy } from '@/lib/api/action-error';

/**
 * AIT-T12-010: approving a balance-tracked leave with no balance row is refused with 422
 * (leave-service decideLeave, PRC-H091). Say what is missing instead of a bare failure; the
 * gateway text (staff id, API path) is never shown.
 */
const DECIDE_LEAVE_BUSINESS_RULES: readonly BusinessRuleCopy[] = [
  {
    match: /^No \w+ leave balance is configured for staff /,
    message:
      'This staff member has no leave balance set for this leave type, so the leave cannot be approved yet. Ask HR to set the balance first.',
  },
];

export interface StaffActionState {
  status: 'idle' | 'success' | 'error';
  message?: string;
  id?: string;
}

export async function createStaffLeaveAction(
  input: CreateStaffLeaveInput,
): Promise<StaffActionState> {
  try {
    const row = await createStaffLeave(input);
    revalidatePath('/staff/leaves');
    return { status: 'success', message: 'Leave request recorded.', id: row.id };
  } catch (error) {
    return {
      status: 'error',
      message: genericActionErrorMessage(error, 'Failed to create leave'),
    };
  }
}

export async function decideStaffLeaveAction(
  id: string,
  status: 'approved' | 'rejected',
  decisionReason?: string,
): Promise<StaffActionState> {
  // PRC-L056: a rejection always carries the decider's reason.
  if (status === 'rejected' && !decisionReason?.trim()) {
    return { status: 'error', message: 'Enter a reason for rejecting this leave.' };
  }
  try {
    const row = await decideStaffLeave(id, status, decisionReason);
    revalidatePath('/staff/leaves');
    return {
      status: 'success',
      message: status === 'approved' ? 'Leave approved.' : 'Leave rejected.',
      id: row.id,
    };
  } catch (error) {
    return {
      status: 'error',
      message: genericActionErrorMessage(error, 'Failed to decide leave', {
        businessRules: DECIDE_LEAVE_BUSINESS_RULES,
      }),
    };
  }
}

/** PRC-L056: remaining balance for one leave type, read when a decider opens the dialog. */
export type StaffLeaveBalanceState =
  { status: 'ok'; balanceDays: number } | { status: 'none' } | { status: 'unavailable' };

export async function loadStaffLeaveBalanceAction(
  staffId: string,
  leaveType: string,
): Promise<StaffLeaveBalanceState> {
  try {
    const result = await listStaffLeaveBalancesResult(staffId);
    if (!result.ok) return { status: 'unavailable' };
    const row = result.items.find((item) => item.leaveType === leaveType);
    return row && typeof row.balanceDays === 'number'
      ? { status: 'ok', balanceDays: row.balanceDays }
      : { status: 'none' };
  } catch {
    return { status: 'unavailable' };
  }
}
