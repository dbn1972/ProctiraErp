/**
 * Library catalog (Server Component).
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
import { getTranslations } from 'next-intl/server';

import { canWrite } from '@/lib/auth/route-write-guard';
import { listLibraryItemsResult } from '@/lib/api/library';
import { ListLoadFailure } from '@/components/route-state/list-load-failure';
import { loadStudentOptions } from '@/lib/load-entity-labels';
import { LibraryClearanceForm } from './_components/clearance-form';
import { IsbnImportForm } from './_components/isbn-import-form';
import { NewLibraryItemForm } from './_components/new-item-form';
import { RouteAccessDenied } from '@/components/auth/route-access-denied';
import { hasDashboardDomainRouteAccess } from '@/lib/auth/domain-route-access';

export const dynamic = 'force-dynamic';

export default async function LibraryCatalogPage() {
  // A-batch: check before any library read.
  if (!(await hasDashboardDomainRouteAccess('library', '/library'))) {
    return <RouteAccessDenied />;
  }
  const [t, result, studentOptions, canManage] = await Promise.all([
    getTranslations('library'),
    listLibraryItemsResult(),
    loadStudentOptions('library'),
    // PRC-M480: catalogue/circulation write forms only for roles with library:create.
    canWrite('library', 'create'),
  ]);

  if (!result.ok) {
    return (
      <div className="space-y-6 p-6">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-foreground">{t('title')}</h1>
          <p className="mt-1 text-sm text-muted-foreground">{t('subtitle')}</p>
        </div>
        <ListLoadFailure kind={result.kind} status={result.status} returnTo="/library" />
        <NewLibraryItemForm />
      </div>
    );
  }

  const items = result.items;

  return (
    <div className="space-y-6 p-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-foreground">{t('title')}</h1>
          <p className="mt-1 text-sm text-muted-foreground">{t('subtitle')}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button asChild variant="outline">
            <Link href="/library/opac">OPAC</Link>
          </Button>
          <Button asChild variant="outline">
            <Link href="/library/circulation">{t('circulation')}</Link>
          </Button>
          <Button asChild variant="outline">
            <Link href="/library/holds">Holds</Link>
          </Button>
          <Button asChild variant="outline">
            <Link href="/library/overdues">{t('overdues')}</Link>
          </Button>
          <Button asChild variant="outline">
            <Link href="/library/fines">Fines</Link>
          </Button>
        </div>
      </div>

      {canManage ? (
        <>
          <NewLibraryItemForm />
          <IsbnImportForm />
          <LibraryClearanceForm studentOptions={studentOptions} />
        </>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t('catalog')}</CardTitle>
          <CardDescription>{t('itemCount', { count: items.length })}</CardDescription>
        </CardHeader>
        <CardContent>
          {items.length === 0 ? (
            <p className="text-sm text-muted-foreground" role="status">
              {t('noHoldings')}
            </p>
          ) : (
            <ul className="divide-y divide-border" role="list">
              {items.map((item) => (
                <li
                  key={item.id}
                  className="py-3 first:pt-0 last:pb-0"
                  data-testid="library-item-row"
                >
                  <p className="text-sm font-medium text-foreground">
                    <Link
                      href={`/library/${item.id}`}
                      className="underline-offset-4 hover:underline"
                    >
                      {item.title}
                    </Link>
                  </p>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    {item.author ?? t('unknownAuthor')}
                    {item.isbn ? ` · ${t('isbn', { isbn: item.isbn })}` : ''} ·{' '}
                    {t('availability', { available: item.available, copies: item.copies })}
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
