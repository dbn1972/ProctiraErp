/**
 * Monthly payroll CSV export (G-918).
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
import { exportStaffPayroll, type PayrollExport } from '@/lib/api/staff';

import { PayrollExportPanel } from '../_components/payroll-export-panel';
import { RouteAccessDenied } from '@/components/auth/route-access-denied';
import { hasDashboardDomainRouteAccess } from '@/lib/auth/domain-route-access';

export const dynamic = 'force-dynamic';

function defaultMonth(): string {
  return new Date().toISOString().slice(0, 7);
}

export default async function StaffPayrollPage() {
  // A-batch: check before any staff read.
  if (!(await hasDashboardDomainRouteAccess('staff', '/staff'))) {
    return <RouteAccessDenied />;
  }
  let initial: PayrollExport | null = null;
  try {
    initial = await exportStaffPayroll(defaultMonth());
  } catch {
    initial = null;
  }

  return (
    <div className="space-y-6 p-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-foreground">Payroll export</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Per-month register: gross, loss-of-pay and statutory deductions, net pay and payable
            days. EPF, ESI, Professional Tax and TDS apply only to staff with a statutory profile,
            and need CA verification.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button asChild variant="outline">
            <Link href="/staff/payroll/statutory-settings">Statutory settings</Link>
          </Button>
          <Button asChild variant="outline">
            <Link href="/payroll-returns">Statutory returns</Link>
          </Button>
          <Button asChild variant="outline">
            <Link href="/staff">Back to staff</Link>
          </Button>
        </div>
      </div>
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Monthly extract</CardTitle>
          <CardDescription>
            Payable days = calendar days paid less loss-of-pay days. Deductions = loss of pay plus,
            for staff with a statutory profile, employee EPF, ESI, PT and TDS.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <PayrollExportPanel initial={initial} />
        </CardContent>
      </Card>
    </div>
  );
}
