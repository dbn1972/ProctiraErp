'use server';

import { getPayrollReturnSummary, type PayrollReturnSummaryResult } from '@/lib/api/staff';
import { isPayrollReturnKind, payrollReturnQuery } from '@/lib/payroll-returns';

/** PR-B7: check a return (totals, gaps, labels) before downloading it. */
export async function checkPayrollReturnAction(
  kind: string,
  input: Record<string, string>,
): Promise<PayrollReturnSummaryResult> {
  if (!isPayrollReturnKind(kind)) return { ok: false, status: 404, message: 'Unknown return' };
  const query = payrollReturnQuery(kind, input);
  if (query === null) return { ok: false, status: 400, message: 'Enter a valid period first.' };
  return getPayrollReturnSummary(kind, query);
}
