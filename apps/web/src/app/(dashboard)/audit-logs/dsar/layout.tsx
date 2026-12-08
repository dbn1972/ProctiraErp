/**
 * AIT-T01-004 — `/audit-logs` opens to the tenant admin (gateway `audit-read`),
 * but the DSAR export (POST /audit-logs/dsar/:subjectId/export, gateway
 * `platform`) stays a platform control-plane screen.
 */
import type { ReactNode } from 'react';
import { RouteAccessDenied } from '@/components/auth/route-access-denied';
import { canAccessDashboardDomain } from '@/lib/auth/domain-route-guards';
import { requireSession } from '@/lib/auth/server';

export default async function DsarLayout({ children }: { children: ReactNode }) {
  const session = await requireSession('/audit-logs/dsar');
  if (!canAccessDashboardDomain(session, 'billing')) {
    return <RouteAccessDenied />;
  }
  return children;
}
