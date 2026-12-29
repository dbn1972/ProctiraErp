/**
 * PR-B7: payroll statutory returns (EPF ECR, ESI contribution, Form 138/24Q data, Form
 * 130/16 Part B, gratuity provision, bonus register) from posted payroll runs. HR, finance
 * and school admins. Every file: format unverified against official spec, needs CA
 * verification; upload with the school's own portal logins.
 */
import Link from 'next/link';
import { Alert, AlertDescription, AlertTitle, Button } from '@proctira/ui/components';
import { RouteAccessDenied } from '@/components/auth/route-access-denied';
import { hasDashboardDomainRouteAccess } from '@/lib/auth/domain-route-access';
import { PayrollReturnsPanel } from './_components/payroll-returns-panel';

export const dynamic = 'force-dynamic';

export default async function PayrollReturnsPage() {
  if (!(await hasDashboardDomainRouteAccess('payroll-returns', '/payroll-returns'))) {
    return <RouteAccessDenied />;
  }
  const today = new Date().toISOString().slice(0, 10);
  return (
    <div className="space-y-6 p-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-foreground">
            Payroll statutory returns
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Files built from posted payroll runs. Check a return first: the check lists missing data
            (UAN, ESI IP number, PAN) by staff record. Upload the files with your own EPFO, ESIC and
            TRACES logins.
          </p>
        </div>
        <Button asChild variant="outline">
          <Link href="/staff/payroll">Payroll export</Link>
        </Button>
      </div>
      <Alert variant="warning" data-testid="payroll-returns-ca-banner">
        <AlertTitle>Needs CA verification</AlertTitle>
        <AlertDescription>
          Calculations need CA verification, and every file layout is labelled “format unverified
          against official spec”. Nothing here has been checked by the EPFO, ESIC or the Income Tax
          Department.
        </AlertDescription>
      </Alert>
      <PayrollReturnsPanel today={today} />
    </div>
  );
}
