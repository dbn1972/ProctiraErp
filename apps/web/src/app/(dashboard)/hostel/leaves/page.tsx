/**
 * Hostel leaves (Server Component).
 */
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
import { listHostelLeaves, listHostels } from '@/lib/api/hostel';
import { resolveEntityLabel } from '@/lib/entity-label';
import { loadStudentOptions } from '@/lib/load-entity-labels';
import { LeaveDecisionButtons } from '../_components/leave-decision-buttons';
import { NewLeaveForm } from '../_components/new-leave-form';

export const dynamic = 'force-dynamic';

export default async function HostelLeavesPage() {
  // H-D1: check before any hostel or student-directory read.
  if (!(await hasDashboardDomainRouteAccess('hostel', '/hostel'))) {
    return <RouteAccessDenied />;
  }
  const [leaves, hostels, studentOptions] = await Promise.all([
    listHostelLeaves(),
    listHostels(),
    loadStudentOptions('hostel'),
  ]);
  const studentLabels = new Map(studentOptions.map((option) => [option.id, option.label]));

  return (
    <div className="space-y-6 p-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-foreground">Leaves</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Review leave requests and approve or deny them.
          </p>
        </div>
        <Button asChild variant="outline">
          <Link href="/hostel">Back to hostel</Link>
        </Button>
      </div>

      <NewLeaveForm hostels={hostels} studentOptions={studentOptions} />

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Leave requests</CardTitle>
          <CardDescription>
            {leaves.length === 0
              ? 'No leaves yet.'
              : `${leaves.length} leave${leaves.length === 1 ? '' : 's'}.`}
          </CardDescription>
        </CardHeader>
        <CardContent>
          {leaves.length === 0 ? (
            <p className="text-sm text-muted-foreground" role="status">
              No leaves yet.
            </p>
          ) : (
            <ul className="divide-y divide-border" role="list">
              {leaves.map((row) => (
                <li key={row.id} className="py-3 first:pt-0 last:pb-0">
                  <p className="text-sm font-medium text-foreground">
                    {resolveEntityLabel(row.studentId, studentLabels, 'Student')} · {row.status}
                  </p>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    {row.startDate} → {row.endDate}
                    {row.reason ? ` · ${row.reason}` : ''}
                  </p>
                  <LeaveDecisionButtons leaveId={row.id} status={row.status} />
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
