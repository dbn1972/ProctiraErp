/**
 * @vitest-environment node
 *
 * PRC-L412 — staff leave server-action unit tests. Covers the success path,
 * the approve/reject decision mapping, and GatewayError message mapping.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GatewayError } from '@/lib/api/gateway';

const createStaffLeave = vi.fn();
const decideStaffLeave = vi.fn();
const listStaffLeaveBalancesResult = vi.fn();
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/api/staff', () => ({
  createStaffLeave: (...a: unknown[]) => createStaffLeave(...a),
  decideStaffLeave: (...a: unknown[]) => decideStaffLeave(...a),
  listStaffLeaveBalancesResult: (...a: unknown[]) => listStaffLeaveBalancesResult(...a),
}));

import {
  createStaffLeaveAction,
  decideStaffLeaveAction,
  loadStaffLeaveBalanceAction,
} from './staff-leave-actions';

describe('staff leave actions (PRC-L412)', () => {
  beforeEach(() => {
    createStaffLeave.mockReset();
    decideStaffLeave.mockReset();
  });
  afterEach(() => vi.clearAllMocks());

  it('records a leave request and returns its id', async () => {
    createStaffLeave.mockResolvedValue({ id: 'leave-1' });
    const res = await createStaffLeaveAction({
      staffId: 's1',
      leaveType: 'casual',
      startDate: '2026-10-20',
      endDate: '2026-10-21',
      reason: 'Family',
    } as never);
    expect(res.status).toBe('success');
    expect(res.id).toBe('leave-1');
  });

  it('maps a failed create to fixed conflict copy, never the gateway text (RAW-WEB)', async () => {
    createStaffLeave.mockRejectedValue(
      new GatewayError({ status: 409, code: 'OVERLAP', message: 'Overlapping leave' }),
    );
    const res = await createStaffLeaveAction({} as never);
    expect(res.status).toBe('error');
    expect(res.message).toMatch(/^This conflicts with an existing record\..*\(ref /);
    expect(res.message).not.toContain('Overlapping leave');
  });

  it('reports an approval decision', async () => {
    decideStaffLeave.mockResolvedValue({ id: 'leave-1' });
    const res = await decideStaffLeaveAction('leave-1', 'approved');
    expect(decideStaffLeave).toHaveBeenCalledWith('leave-1', 'approved', undefined);
    expect(res.status).toBe('success');
    expect(res.message).toMatch(/approved/i);
  });

  it('reports a rejection decision', async () => {
    decideStaffLeave.mockResolvedValue({ id: 'leave-1' });
    const res = await decideStaffLeaveAction('leave-1', 'rejected', 'No cover');
    expect(decideStaffLeave).toHaveBeenCalledWith('leave-1', 'rejected', 'No cover');
    expect(res.message).toMatch(/rejected/i);
  });
  it('PRC-L056: refuses a rejection without a reason before calling the gateway', async () => {
    const res = await decideStaffLeaveAction('leave-1', 'rejected', '   ');
    expect(res).toEqual({ status: 'error', message: 'Enter a reason for rejecting this leave.' });
    expect(decideStaffLeave).not.toHaveBeenCalled();
  });
  it('PRC-L056: reads the remaining balance for one leave type', async () => {
    listStaffLeaveBalancesResult.mockResolvedValueOnce({
      ok: true,
      items: [
        { staffId: 's1', leaveType: 'sick', balanceDays: 4 },
        { staffId: 's1', leaveType: 'annual', balanceDays: 7.5 },
      ],
    });
    await expect(loadStaffLeaveBalanceAction('s1', 'annual')).resolves.toEqual({
      status: 'ok',
      balanceDays: 7.5,
    });
    expect(listStaffLeaveBalancesResult).toHaveBeenCalledWith('s1');
    listStaffLeaveBalancesResult.mockResolvedValueOnce({ ok: true, items: [] });
    await expect(loadStaffLeaveBalanceAction('s1', 'casual')).resolves.toEqual({
      status: 'none',
    });
    listStaffLeaveBalancesResult.mockResolvedValueOnce({
      ok: false,
      kind: 'forbidden',
      status: 403,
    });
    await expect(loadStaffLeaveBalanceAction('s1', 'annual')).resolves.toEqual({
      status: 'unavailable',
    });
  });

  it('maps a refused decision to fixed permission copy, never the gateway text (RAW-WEB)', async () => {
    decideStaffLeave.mockRejectedValue(
      new GatewayError({ status: 403, code: 'FORBIDDEN', message: 'Not your report' }),
    );
    const res = await decideStaffLeaveAction('leave-1', 'approved');
    expect(res.status).toBe('error');
    expect(res.message).toMatch(/^You do not have permission to make this change\..*\(ref /);
    expect(res.message).not.toContain('Not your report');
  });
  it('AIT-T12-010: says a leave balance must be set when approval is refused for that', async () => {
    decideStaffLeave.mockRejectedValue(
      new GatewayError({
        status: 422,
        code: 'BUSINESS_RULE_ERROR',
        message:
          "No casual leave balance is configured for staff 'staff-1'; set it via PUT /staff/:id/leave-balances before approving",
        correlationId: 'corr-0123456789',
      }),
    );
    const res = await decideStaffLeaveAction('leave-1', 'approved');
    expect(res).toEqual({
      status: 'error',
      message:
        'This staff member has no leave balance set for this leave type, so the leave cannot be approved yet. Ask HR to set the balance first. (ref corr-0123456789)',
    });
    expect(res.message).not.toContain('PUT /staff');
    expect(res.message).not.toContain('staff-1');
  });
});
