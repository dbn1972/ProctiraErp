/**
 * Statutory reports (statutory program PR-A, Server Component).
 *
 * Lists the statutory reports the caller's role may run (the gateway catalogue
 * is filtered per role), each with its format label. A school picker (plain GET
 * form, works without JavaScript) loads that school's classes and academic
 * periods into the report forms. Roles without institution read (the accounts
 * office) type IDs instead. PR-C8: when the NSP verification list is offered,
 * the tenant's scholarship programs fill its program picker.
 */
import { ScaffoldModeBanner } from '@/components/insights/ScaffoldModeBanner';
import { RouteAccessDenied } from '@/components/auth/route-access-denied';
import { Button, Card, CardContent, FormField } from '@proctira/ui/components';
import {
  listAcademicPeriods,
  listInstitutionClasses,
  listInstitutions,
} from '@/lib/api/institutions';
import { listScholarshipPrograms } from '@/lib/api/scholarships';
import { listStatutoryReports } from '@/lib/api/statutory-reports';
import { hasDashboardDomainRouteAccess } from '@/lib/auth/domain-route-access';
import { StatutoryGeneratePanel, type PickerOption } from './_components/statutory-generate-panel';

export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function StatutoryReportsPage({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  if (!(await hasDashboardDomainRouteAccess('statutory-reports', '/statutory-reports'))) {
    return <RouteAccessDenied />;
  }
  const params = (await searchParams) ?? {};
  const rawInstitution = typeof params.institutionId === 'string' ? params.institutionId : '';
  const institutionId = UUID.test(rawInstitution) ? rawInstitution : '';
  const [{ reports, ok }, institutions] = await Promise.all([
    listStatutoryReports(),
    listInstitutions({ pageSize: 100 }),
  ]);
  const needsPrograms = reports.some((r) => r.filters.some((f) => f.key === 'programId'));
  const [classes, periods, programs] = await Promise.all([
    institutionId ? listInstitutionClasses(institutionId) : Promise.resolve([]),
    institutionId ? listAcademicPeriods(institutionId) : Promise.resolve([]),
    needsPrograms ? listScholarshipPrograms() : Promise.resolve(null),
  ]);
  const pickers: Record<string, PickerOption[]> = {
    institutionId: institutions.map((i) => ({ value: i.id, label: `${i.name} (${i.code})` })),
    classId: classes.map((c) => ({ value: c.id, label: c.name })),
    academicPeriodId: periods.map((p) => ({ value: p.id, label: p.name })),
    // A failed program list leaves the field as a typed ID, never an invented list.
    programId: programs?.ok ? programs.items.map((p) => ({ value: p.id, label: p.name })) : [],
  };
  const defaults: Record<string, string> = institutionId ? { institutionId } : {};

  return (
    <section aria-labelledby="statutory-heading" className="space-y-6">
      <div>
        <h1
          id="statutory-heading"
          className="text-3xl font-extrabold tracking-tight text-foreground"
        >
          Statutory reports
        </h1>
        <p className="mt-1 max-w-3xl text-sm text-muted-foreground">
          Monthly attendance register, tuition fee certificate, UDISE+ DCF workbook, PM POSHAN
          counts, CBSE registration / List of Candidates data, APAAR ID data template, RTE
          reimbursement claim sheet and NSP verification list, built from the data already in the
          system. Each report shows where its layout comes from. None is filed for you: check the
          output and enter or upload it on the official portal yourself. Money figures need your
          accountant&apos;s (CA) verification.
        </p>
      </div>
      {!ok ? (
        <ScaffoldModeBanner
          source="scaffold"
          surface="Statutory reports"
          detail="The statutory report list could not be loaded from the gateway. Nothing is shown rather than an invented list."
        />
      ) : null}
      {institutions.length > 0 ? (
        <Card>
          <CardContent className="pt-6">
            <form
              method="get"
              className="flex flex-wrap items-end gap-3"
              aria-label="Choose a school"
            >
              <FormField id="statutory-school" label="School (loads its classes and periods)">
                <select
                  id="statutory-school"
                  name="institutionId"
                  defaultValue={institutionId}
                  className="flex min-h-11 w-full min-w-64 rounded-md border border-input bg-background px-3 py-2 text-sm"
                >
                  <option value="">Select…</option>
                  {pickers.institutionId!.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
              </FormField>
              <Button type="submit" variant="outline" className="min-h-11">
                Load school
              </Button>
            </form>
          </CardContent>
        </Card>
      ) : null}
      {ok && reports.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          No statutory report is available for your role.
        </p>
      ) : null}
      <div className="grid gap-4 lg:grid-cols-2">
        {reports.map((report) => (
          <StatutoryGeneratePanel
            key={report.reportKey}
            report={report}
            pickers={pickers}
            defaults={defaults}
          />
        ))}
      </div>
    </section>
  );
}
