/**
 * PR-B6: payroll statutory settings (PT slabs per state, EPF/ESI/TDS/bonus switches),
 * versioned and effective from a month. Central EPF/ESI/TDS rates are fixed in the
 * application's rule files; none of this is verified by a CA yet.
 */
import Link from 'next/link';

import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@proctira/ui/components';
import { RouteAccessDenied } from '@/components/auth/route-access-denied';
import { listPayrollStatutorySettings, type StatutorySettingsVersion } from '@/lib/api/staff';
import { hasDashboardDomainRouteAccess } from '@/lib/auth/domain-route-access';

import { StatutorySettingsForm } from '../../_components/statutory-settings-form';
import { formFromSettings } from './settings-form-model';

export const dynamic = 'force-dynamic';

function nextMonth(): string {
  const d = new Date();
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toISOString().slice(0, 7);
}

function summary(v: StatutorySettingsVersion): string {
  const states = Object.keys(v.settings.pt?.byState ?? {});
  return [
    states.length ? `PT: ${states.join(', ')}` : 'PT not configured',
    v.settings.esi?.applicable ? 'ESI on' : 'ESI off',
    v.settings.epf?.restrictToCeiling === false ? 'EPF on full wages' : 'EPF at ceiling',
    v.settings.bonus?.applicable ? 'bonus on' : 'bonus off',
  ].join(' · ');
}

export default async function StatutorySettingsPage() {
  if (!(await hasDashboardDomainRouteAccess('staff', '/staff'))) {
    return <RouteAccessDenied />;
  }
  const result = await listPayrollStatutorySettings();
  if (!result.ok) {
    return result.status === 403 ? (
      <RouteAccessDenied />
    ) : (
      <p className="p-6 text-sm text-destructive" role="alert">
        Statutory settings could not be loaded. Try again later.
      </p>
    );
  }
  const versions = result.data?.data ?? [];
  const latest = versions[0] ?? null;

  return (
    <div className="space-y-6 p-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-foreground">
            Payroll statutory settings
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Professional Tax slabs for your state, and the EPF, ESI, TDS and bonus switches the
            payroll register uses. Each save is a new version from the month you choose.
          </p>
        </div>
        <Button asChild variant="outline">
          <Link href="/staff/payroll">Back to payroll</Link>
        </Button>
      </div>

      <Alert variant="warning" data-testid="statutory-ca-banner">
        <AlertTitle>Needs CA verification</AlertTitle>
        <AlertDescription>
          Rates and rules need CA verification before use. EPF, ESI and income-tax rates come from
          the application&apos;s versioned rule files; Professional Tax uses only the table you
          enter here.
        </AlertDescription>
      </Alert>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">
            {latest ? `New version (current: version ${latest.version})` : 'First version'}
          </CardTitle>
          <CardDescription>
            {latest
              ? 'The form starts from the latest version. Saving never changes an earlier version.'
              : 'Nothing is configured yet: PT is "not configured" and ESI is off.'}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <StatutorySettingsForm
            initial={formFromSettings(latest?.settings ?? null, nextMonth())}
          />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Version history</CardTitle>
          <CardDescription>
            Read-only. A payroll month uses the version in force on its first day.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {versions.length === 0 ? (
            <p className="text-sm text-muted-foreground" role="status">
              No versions yet.
            </p>
          ) : (
            <table className="w-full text-sm" aria-label="Statutory settings versions">
              <thead>
                <tr className="text-start text-xs text-muted-foreground">
                  <th scope="col">Version</th>
                  <th scope="col">Effective from</th>
                  <th scope="col">Settings</th>
                  <th scope="col">Note</th>
                  <th scope="col">Saved</th>
                </tr>
              </thead>
              <tbody>
                {versions.map((v) => (
                  <tr
                    key={v.id}
                    className="border-t border-border"
                    data-testid="statutory-version-row"
                  >
                    <td className="py-2 tabular-nums">{v.version}</td>
                    <td className="py-2">{v.effectiveFrom}</td>
                    <td className="py-2">{summary(v)}</td>
                    <td className="py-2">{v.note ?? '—'}</td>
                    <td className="py-2">{v.createdAt.slice(0, 10)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
