/**
 * Staff dunning / reminder console (F2) — overdue feed, suppressions, sandbox send audit.
 */
import Link from 'next/link';

import {
  listOverdueRemindersResult,
  listReminderSendAuditsResult,
  listReminderSuppressionsResult,
} from '@/lib/api/fees';
import { loadStudentOptions } from '@/lib/load-entity-labels';
import { DunningConsole } from '../_components/dunning-console';
import { RouteAccessDenied } from '@/components/auth/route-access-denied';
import { ListLoadFailure } from '@/components/route-state/list-load-failure';
import { hasDashboardDomainRouteAccess } from '@/lib/auth/domain-route-access';

export const dynamic = 'force-dynamic';

export default async function FeesDunningPage() {
  // A-batch: check before any fees read.
  if (!(await hasDashboardDomainRouteAccess('fees', '/fees'))) {
    return <RouteAccessDenied />;
  }
  const [overdue, suppressionsResult, auditPayload, studentOptions] = await Promise.all([
    listOverdueRemindersResult(),
    listReminderSuppressionsResult(),
    listReminderSendAuditsResult(),
    loadStudentOptions('fees'),
  ]);
  // PRC-M146: a failed or denied fees read shows the failure, not an empty console.
  if (!overdue.ok || !suppressionsResult.ok || !auditPayload.ok) {
    const failure = !overdue.ok
      ? overdue
      : !suppressionsResult.ok
        ? suppressionsResult
        : auditPayload.ok
          ? null
          : auditPayload;
    return (
      <div className="p-6">
        <ListLoadFailure
          kind={failure?.kind ?? 'unavailable'}
          status={failure?.status}
          returnTo="/fees/dunning"
        />
      </div>
    );
  }
  const suppressions = suppressionsResult.items;
  const studentLabels = Object.fromEntries(
    studentOptions.map((option) => [option.id, option.label]),
  );

  return (
    <div className="space-y-6 p-6">
      <div>
        <p className="text-sm text-muted-foreground">
          <Link href="/fees" className="underline-offset-4 hover:underline">
            Fees
          </Link>
          <span aria-hidden="true"> / </span>
          Dunning
        </p>
        <h1 className="mt-1 text-2xl font-semibold tracking-tight text-foreground">
          Dunning / reminders
        </h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Operator console over the overdue reminder feed. Sandbox email/SMS honesty only — not a
          live Twilio claim.
        </p>
      </div>
      <DunningConsole
        overdue={overdue.data}
        asOf={overdue.asOf}
        suppressions={suppressions}
        audits={auditPayload.data}
        honestyNote={auditPayload.honestyNote}
        studentLabels={studentLabels}
        studentOptions={studentOptions}
      />
    </div>
  );
}
