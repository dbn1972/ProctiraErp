/**
 * Staff bank/PSP reconciliation (F3) — import, match/exception list, resolve audit.
 */
import Link from 'next/link';

import { listReconciliationBatchesResult, listReconciliationRowsResult } from '@/lib/api/fees';
import { ReconciliationWorkspace } from '../_components/reconciliation-workspace';
import { RouteAccessDenied } from '@/components/auth/route-access-denied';
import { ListLoadFailure } from '@/components/route-state/list-load-failure';
import { hasDashboardDomainRouteAccess } from '@/lib/auth/domain-route-access';

export const dynamic = 'force-dynamic';

export default async function FeesReconciliationPage({
  searchParams,
}: {
  searchParams?: Promise<{ batch?: string }>;
}) {
  // A-batch: check before any fees read.
  if (!(await hasDashboardDomainRouteAccess('fees', '/fees'))) {
    return <RouteAccessDenied />;
  }
  const params = (await searchParams) ?? {};
  // PRC-M146: a failed or denied read shows the failure, not an empty workspace.
  const batchesResult = await listReconciliationBatchesResult();
  if (!batchesResult.ok) {
    return (
      <div className="p-6">
        <ListLoadFailure
          kind={batchesResult.kind}
          status={batchesResult.status}
          returnTo="/fees/reconciliation"
        />
      </div>
    );
  }
  const batches = batchesResult.items;
  const requested = params?.batch?.trim() || null;
  const selectedBatchId =
    (requested && batches.some((batch) => batch.id === requested) ? requested : null) ??
    batches[0]?.id ??
    null;
  const rowsResult = selectedBatchId ? await listReconciliationRowsResult(selectedBatchId) : null;
  if (rowsResult && !rowsResult.ok) {
    return (
      <div className="p-6">
        <ListLoadFailure
          kind={rowsResult.kind}
          status={rowsResult.status}
          returnTo="/fees/reconciliation"
        />
      </div>
    );
  }
  const rows = rowsResult?.ok ? rowsResult.items : [];

  return (
    <div className="space-y-6 p-6">
      <div>
        <p className="text-sm text-muted-foreground">
          <Link href="/fees" className="underline-offset-4 hover:underline">
            Fees
          </Link>
          <span aria-hidden="true"> / </span>
          Reconciliation
        </p>
        <h1 className="mt-1 text-2xl font-semibold tracking-tight text-foreground">
          Reconciliation
        </h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Clear bank or PSP CSV lines against invoices, triage exceptions, and keep an import /
          resolution audit. Sandbox ledger only — not a live PSP or Blackbaud-complete claim.
        </p>
      </div>
      <ReconciliationWorkspace
        batches={batches}
        initialBatchId={selectedBatchId}
        initialRows={rows}
      />
    </div>
  );
}
