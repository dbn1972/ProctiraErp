import Link from 'next/link';
import { Building2, CircleDot, PauseCircle, Plus, Clock } from 'lucide-react';

import { PageHeader } from '@/components/layout/page-header';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { StatusBadge } from '@/components/ui/status-badge';
import { StubDataBanner } from '@/components/stub-data-banner';
import { GatewayReadError } from '@/components/gateway-read-error';
import { TenantsFilter } from './tenants-filter';
import { listTenants, TENANT_LIST_PAGE_SIZE, type TenantStatus } from '@/lib/api/tenants';
import { requireRole } from '@/lib/auth/server';
import { formatDate } from '@/lib/utils';

const VALID_STATUSES: ReadonlyArray<TenantStatus | 'all'> = [
  'all',
  'provisioning',
  'active',
  'suspended',
  'decommissioning',
  'archived',
];

export default async function TenantsPage({
  searchParams,
}: {
  searchParams: Promise<{ status?: string; q?: string; page?: string }>;
}) {
  await requireRole('tenants', '/tenants');

  const resolvedSearchParams = await searchParams;
  const statusParam = (resolvedSearchParams.status ?? 'all') as TenantStatus | 'all';
  const status = (VALID_STATUSES as ReadonlyArray<string>).includes(statusParam)
    ? statusParam
    : 'all';
  const search = resolvedSearchParams.q ?? '';
  // PRC-L527: one server-side page of the filtered list.
  const rawPage = Number(resolvedSearchParams.page);
  const page = Number.isInteger(rawPage) && rawPage >= 1 ? rawPage : 1;
  const { tenants, source, meta, error } = await listTenants({
    status,
    search,
    page,
    pageSize: TENANT_LIST_PAGE_SIZE,
  });
  const matchCount = meta?.totalItems ?? tenants.length;
  const pageHref = (target: number) => {
    const qs = new URLSearchParams();
    if (status !== 'all') qs.set('status', status);
    if (search) qs.set('q', search);
    qs.set('page', String(target));
    return `/tenants?${qs.toString()}`;
  };

  // Unfiltered counts for the KPI row (real, derived only).
  const { tenants: allTenants, error: allError } = await listTenants();
  const readError = error ?? allError;
  // PRC-H005: a failed read shows '—', never a fabricated 0.
  const count = (value: number) => (allError ? null : value);
  const activeCount = count(allTenants.filter((t) => t.status === 'active').length);
  const provisioningCount = count(allTenants.filter((t) => t.status === 'provisioning').length);
  const suspendedCount = count(allTenants.filter((t) => t.status === 'suspended').length);
  return (
    <>
      <PageHeader
        title="Tenants"
        description="School district organisations running on the platform. Provision, suspend, reactivate, and offboard here."
        actions={
          <Button asChild>
            <Link href="/tenants/new">
              <Plus className="me-2 h-4 w-4" /> New tenant
            </Link>
          </Button>
        }
      />

      <StubDataBanner source={source} />
      <GatewayReadError error={readError} />
      <div className="mb-6 grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <StatTile title="Total tenants" value={count(allTenants.length)} icon={Building2} />
        <StatTile title="Active" value={activeCount} icon={CircleDot} />
        <StatTile title="Provisioning" value={provisioningCount} icon={Clock} />
        <StatTile title="Suspended" value={suspendedCount} icon={PauseCircle} />
      </div>

      <Card>
        <CardHeader>
          <CardTitle>All tenants</CardTitle>
          <CardDescription>
            {error
              ? 'Tenants could not be loaded.'
              : `${matchCount} organisation${matchCount === 1 ? '' : 's'} match the current filters.`}
          </CardDescription>
        </CardHeader>
        <CardContent className="p-0">
          <div className="border-b border-border px-6 pb-4">
            <TenantsFilter status={status} search={search} />
          </div>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Name</TableHead>
                <TableHead>Slug</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Plan</TableHead>
                <TableHead>Region</TableHead>
                <TableHead className="text-end">Active users</TableHead>
                <TableHead>Created</TableHead>
                <TableHead>Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {tenants.length === 0 && (
                <TableRow>
                  <TableCell colSpan={8} className="text-center text-muted-foreground py-12">
                    {error
                      ? 'Tenants could not be loaded. See the error above.'
                      : 'No tenants match the current filters.'}
                  </TableCell>
                </TableRow>
              )}
              {tenants.map((tenant) => (
                <TableRow key={tenant.id}>
                  <TableCell>
                    <Link
                      href={`/tenants/${tenant.id}`}
                      className="font-medium text-foreground hover:underline"
                    >
                      {tenant.name}
                    </Link>
                  </TableCell>
                  <TableCell className="font-mono text-xs text-muted-foreground">
                    {tenant.slug}
                  </TableCell>
                  <TableCell>
                    <StatusBadge status={tenant.status} />
                  </TableCell>
                  <TableCell className="capitalize">{tenant.plan}</TableCell>
                  <TableCell className="font-mono text-xs">{tenant.region}</TableCell>
                  <TableCell className="text-end tabular-nums">
                    {tenant.activeUsers?.toLocaleString() ?? '—'}
                  </TableCell>
                  <TableCell className="font-mono text-xs text-muted-foreground">
                    {formatDate(tenant.createdAt)}
                  </TableCell>
                  <TableCell>
                    <Button asChild variant="outline" size="sm">
                      <Link href={`/tenants/${tenant.id}`} aria-label={`View ${tenant.name}`}>
                        View
                      </Link>
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          {meta && meta.totalPages > 1 ? (
            <nav
              aria-label="Tenant list pages"
              className="flex items-center justify-between border-t border-border px-6 py-3 text-sm text-muted-foreground"
            >
              <span>
                Page {meta.page} of {meta.totalPages}
              </span>
              <div className="flex gap-2">
                {meta.page > 1 ? (
                  <Button asChild variant="outline" size="sm">
                    <Link href={pageHref(meta.page - 1)}>Previous page</Link>
                  </Button>
                ) : null}
                {meta.page < meta.totalPages ? (
                  <Button asChild variant="outline" size="sm">
                    <Link href={pageHref(meta.page + 1)}>Next page</Link>
                  </Button>
                ) : null}
              </div>
            </nav>
          ) : null}
        </CardContent>
      </Card>
    </>
  );
}

function StatTile({
  title,
  value,
  icon: Icon,
}: {
  title: string;
  /** Null when the count is unknown (failed read). */
  value: number | null;
  icon: typeof Building2;
}) {
  return (
    <Card>
      <CardContent className="flex items-center justify-between p-5">
        <div className="space-y-1">
          <div className="text-xs uppercase tracking-wider text-muted-foreground">{title}</div>
          <div className="text-3xl font-extrabold tracking-tight tabular-nums text-foreground">
            {value ?? '—'}
          </div>
        </div>
        <div className="flex h-10 w-10 items-center justify-center rounded-md bg-[hsl(var(--primary))]/10 text-[hsl(var(--primary))]">
          <Icon className="h-5 w-5" aria-hidden="true" />
        </div>
      </CardContent>
    </Card>
  );
}
