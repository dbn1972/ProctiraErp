/**
 * Statutory PR-A — gate `/statutory-reports` on the statutory-report role set
 * (admin set and the accounts roles; see DOMAIN_ROUTE_ROLE_IDS). The page also
 * checks before it fetches; the gateway and the report package decide again.
 */
import type { ReactNode } from 'react';
import { RouteAccessDenied } from '@/components/auth/route-access-denied';
import { canAccessDashboardDomain } from '@/lib/auth/domain-route-guards';
import { requireSession } from '@/lib/auth/server';
export default async function StatutoryReportsLayout({ children }: { children: ReactNode }) {
  const session = await requireSession('/statutory-reports');
  if (!canAccessDashboardDomain(session, 'statutory-reports')) {
    return <RouteAccessDenied />;
  }
  return children;
}
