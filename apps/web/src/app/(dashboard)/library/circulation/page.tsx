import Link from 'next/link';

import { Button } from '@proctira/ui/components';
import { requireSession } from '@/lib/auth/server';
import { listLibraryItems } from '@/lib/api/library';
import { loadStudentOptions } from '@/lib/load-entity-labels';
import { CirculationDesk } from '../_components/circulation-desk';
import { RouteAccessDenied } from '@/components/auth/route-access-denied';
import { hasDashboardDomainRouteAccess } from '@/lib/auth/domain-route-access';

export const dynamic = 'force-dynamic';

export default async function LibraryCirculationPage() {
  // A-batch: check before any library read.
  if (!(await hasDashboardDomainRouteAccess('library', '/library'))) {
    return <RouteAccessDenied />;
  }
  const session = await requireSession();
  const [items, studentOptions] = await Promise.all([
    listLibraryItems(),
    loadStudentOptions('library'),
  ]);

  return (
    <div className="space-y-6 p-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-foreground">Circulation</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Check items out to borrowers and record returns.
          </p>
        </div>
        <Button asChild variant="outline">
          <Link href="/library">Back to library</Link>
        </Button>
      </div>
      <CirculationDesk
        items={items}
        patronUserId={session.user.sub}
        studentOptions={studentOptions}
      />
    </div>
  );
}
