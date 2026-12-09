/**
 * Hostel assignments (Server Component).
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
import {
  listHostelAssignments,
  listHostelBeds,
  listHostelFeeStructures,
  listHostels,
} from '@/lib/api/hostel';
import { resolveEntityLabel } from '@/lib/entity-label';
import { loadStudentOptions } from '@/lib/load-entity-labels';
import { HostelFeeStructureForm } from '../_components/fee-structure-form';
import { NewHostelAssignmentForm } from '../_components/new-assignment-form';

export const dynamic = 'force-dynamic';

export default async function HostelAssignmentsPage() {
  // H-D1: check before any hostel or student-directory read.
  if (!(await hasDashboardDomainRouteAccess('hostel', '/hostel'))) {
    return <RouteAccessDenied />;
  }
  const [assignments, beds, hostels, feeStructures, studentOptions] = await Promise.all([
    listHostelAssignments(),
    listHostelBeds(),
    listHostels(),
    listHostelFeeStructures(),
    loadStudentOptions('hostel'),
  ]);
  const studentLabels = new Map(studentOptions.map((option) => [option.id, option.label]));
  const bedLabels = new Map(beds.map((bed) => [bed.id, bed.bedLabel]));

  return (
    <div className="space-y-6 p-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-foreground">Assignments</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Student bed assignments for this hostel.
          </p>
        </div>
        <Button asChild variant="outline">
          <Link href="/hostel">Back to hostel</Link>
        </Button>
      </div>

      <HostelFeeStructureForm hostels={hostels} />
      <NewHostelAssignmentForm
        beds={beds}
        feeStructures={feeStructures}
        studentOptions={studentOptions}
      />

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Active assignments</CardTitle>
          <CardDescription>
            {assignments.length === 0
              ? 'No assignments yet.'
              : `${assignments.length} assignment${assignments.length === 1 ? '' : 's'}.`}
          </CardDescription>
        </CardHeader>
        <CardContent>
          {assignments.length === 0 ? (
            <p className="text-sm text-muted-foreground" role="status">
              No assignments yet.
            </p>
          ) : (
            <ul className="divide-y divide-border" role="list">
              {assignments.map((row) => (
                <li key={row.id} className="py-3 first:pt-0 last:pb-0">
                  <p className="text-sm font-medium text-foreground">
                    {resolveEntityLabel(row.studentId, studentLabels, 'Student')} · bed{' '}
                    {resolveEntityLabel(row.bedId, bedLabels, 'Bed')}
                  </p>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    from {row.startDate}
                    {row.endDate ? ` to ${row.endDate}` : ''} ·{' '}
                    {row.isActive ? 'active' : 'inactive'}
                  </p>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
