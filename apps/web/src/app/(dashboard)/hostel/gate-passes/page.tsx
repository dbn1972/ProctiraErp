import Link from 'next/link';

import {
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@proctira/ui/components';

import { RouteAccessDenied } from '@/components/auth/route-access-denied';
import { hasDashboardDomainRouteAccess } from '@/lib/auth/domain-route-access';
import { getTenantSettings } from '@/lib/api/admin.server';
import { formatDateTimeWithZone } from '@/lib/datetime/zoned';
import { listHostelGatePasses, listHostels } from '@/lib/api/hostel';
import { resolveEntityLabel } from '@/lib/entity-label';
import { loadStudentOptions } from '@/lib/load-entity-labels';
import { GatePassActions } from '../_components/gate-pass-actions';
import { GatePassRequestForm } from '../_components/gate-pass-form';

export const dynamic = 'force-dynamic';

export default async function HostelGatePassesPage() {
  // H-D1: check before any hostel, student-directory or tenant-settings read.
  if (!(await hasDashboardDomainRouteAccess('hostel', '/hostel'))) {
    return <RouteAccessDenied />;
  }
  const [hostels, passes, studentOptions, tenant] = await Promise.all([
    listHostels(),
    listHostelGatePasses(),
    loadStudentOptions('hostel'),
    getTenantSettings().catch(() => ({ settings: null })),
  ]);
  // PRC-M478: capture and display gate-pass times in the tenant timezone.
  const timeZone = tenant.settings?.timezone ?? null;
  const formatTime = (iso: string) => formatDateTimeWithZone(iso, timeZone);
  const studentLabels = new Map(studentOptions.map((option) => [option.id, option.label]));

  return (
    <div className="space-y-6 p-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-foreground">Gate passes</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Request, approve or reject, then scan out and in.
          </p>
        </div>
        <Button asChild variant="outline">
          <Link href="/hostel">Back to hostel</Link>
        </Button>
      </div>

      <GatePassRequestForm hostels={hostels} studentOptions={studentOptions} timeZone={timeZone} />

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Passes</CardTitle>
          <CardDescription>
            {passes.length === 0
              ? 'No gate passes yet.'
              : `${passes.length} pass${passes.length === 1 ? '' : 'es'}.`}
          </CardDescription>
        </CardHeader>
        <CardContent>
          {passes.length === 0 ? (
            <p className="text-sm text-muted-foreground" role="status">
              No gate passes yet.
            </p>
          ) : (
            <ul className="divide-y divide-border" role="list">
              {passes.map((pass) => (
                <li
                  key={pass.id}
                  className="py-3 first:pt-0 last:pb-0"
                  data-testid="hostel-gate-pass-row"
                  data-gate-status={pass.status}
                >
                  <p className="text-sm font-medium text-foreground">
                    {pass.status}
                    {pass.overdueReturn ? ' · overdue return' : ''}
                  </p>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    {resolveEntityLabel(pass.studentId, studentLabels, 'Student')} · out{' '}
                    <time dateTime={pass.expectedOutAt}>{formatTime(pass.expectedOutAt)}</time> → in{' '}
                    <time dateTime={pass.expectedInAt}>{formatTime(pass.expectedInAt)}</time>
                  </p>
                  <GatePassActions id={pass.id} status={pass.status} />
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
