/**
 * PR-B7 (PRC-L034 pattern): gate `/payroll-returns` on the payroll-return roles (HR,
 * finance and school admins). The page also checks before it fetches.
 */
import type { ReactNode } from 'react';
import { RouteAccessDenied } from '@/components/auth/route-access-denied';
import { canAccessDashboardDomain } from '@/lib/auth/domain-route-guards';
import { requireSession } from '@/lib/auth/server';

export default async function PayrollReturnsLayout({ children }: { children: ReactNode }) {
  const session = await requireSession('/payroll-returns');
  if (!canAccessDashboardDomain(session, 'payroll-returns')) {
    return <RouteAccessDenied />;
  }
  return children;
}
