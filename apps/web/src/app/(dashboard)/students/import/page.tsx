/**
 * /students/import — Bulk import workflow — v2.0 redesign.
 *
 * Server Component shell that hosts the client-side multi-step importer.
 * Implements Requirement 6.7 (template download + Excel upload + row errors)
 * and Requirement 6.8 (duplicate handling).
 *
 * v2.0 changes: text-3xl heading, "Download template" in page-head actions,
 * visual 4-step stepper (Upload → Validate → Review → Import).
 */
import Link from 'next/link';
import { ArrowLeft } from 'lucide-react';

import {
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@proctira/ui/components';
import { cn } from '@/lib/utils';

import { BulkImportPanel } from './_components/bulk-import-panel';
import { DownloadTemplateButton } from './_components/download-template-button';
import { IMPORT_TEMPLATE_COLUMNS } from './template/columns';
import { RouteAccessDenied } from '@/components/auth/route-access-denied';
import { hasDashboardDomainRouteAccess } from '@/lib/auth/domain-route-access';
import { BrandName } from '@/components/brand/BrandWordmark';

export const dynamic = 'force-dynamic';

/* ---------------------------------------------------------------- stepper */

const IMPORT_STEPS = [
  { label: 'Upload', hint: 'Select file' },
  { label: 'Validate', hint: 'Check rows' },
  { label: 'Review', hint: 'Resolve issues' },
  { label: 'Import', hint: 'Save records' },
] as const;

/** Visual-only stepper — active step is managed client-side inside BulkImportPanel. */
function ImportStepper({ active = 1 }: { active?: number }) {
  return (
    <nav aria-label="Import steps" className="mb-2">
      <ol className="flex items-start gap-0">
        {IMPORT_STEPS.map((step, i) => {
          const num = i + 1;
          const isDone = num < active;
          const isActive = num === active;
          return (
            <li key={step.label} className="flex flex-1 items-start">
              {/* connector line before (except first) */}
              {i > 0 && (
                <div
                  aria-hidden="true"
                  className={cn('mt-4 h-0.5 flex-1', isDone ? 'bg-primary' : 'bg-border')}
                />
              )}

              <div className="flex flex-col items-center gap-1.5 px-2">
                <span
                  aria-hidden="true"
                  className={cn(
                    'flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-xs font-bold',
                    isDone
                      ? 'bg-primary text-primary-foreground'
                      : isActive
                        ? 'bg-primary text-primary-foreground ring-4 ring-primary/20'
                        : 'bg-muted text-muted-foreground',
                  )}
                >
                  {isDone ? (
                    <svg
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth={3}
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      className="h-4 w-4"
                      aria-hidden="true"
                    >
                      <polyline points="20 6 9 17 4 12" />
                    </svg>
                  ) : (
                    num
                  )}
                </span>
                <span
                  className={cn(
                    'text-center text-xs font-medium leading-tight',
                    isActive ? 'text-foreground' : 'text-muted-foreground',
                  )}
                  aria-current={isActive ? 'step' : undefined}
                >
                  {step.label}
                </span>
              </div>

              {/* connector line after (except last) */}
              {i < IMPORT_STEPS.length - 1 && (
                <div
                  aria-hidden="true"
                  className={cn('mt-4 h-0.5 flex-1', isDone ? 'bg-primary' : 'bg-border')}
                />
              )}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

/* ---------------------------------------------------------------- page */

export default async function StudentBulkImportPage() {
  // A-batch: check before any student read.
  if (!(await hasDashboardDomainRouteAccess('students', '/students'))) {
    return <RouteAccessDenied />;
  }
  return (
    <section aria-labelledby="import-heading" className="space-y-6">
      {/* ── Page head ── */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h1
            id="import-heading"
            className="text-3xl font-extrabold tracking-tight text-foreground"
          >
            Bulk import students
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Map your spreadsheet columns to <BrandName /> fields. On import, every row is validated;
            valid rows are created and invalid rows are reported and skipped. You confirm before
            anything is written.
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap gap-2">
          <Button asChild variant="ghost" size="sm">
            <Link href="/students">
              <ArrowLeft className="me-1.5 h-4 w-4" aria-hidden="true" />
              Back to students
            </Link>
          </Button>
          <DownloadTemplateButton />
        </div>
      </div>

      {/* ── Stepper ── */}
      <ImportStepper active={1} />

      {/* ── Template info card ── */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Step 1 — Prepare your file</CardTitle>
          <CardDescription>
            Use the template above. Keep the header row exactly as shown; the first sheet is
            imported and the Example sheet is reference only.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <ul className="grid gap-1 text-sm sm:grid-cols-2" data-testid="import-template-columns">
            {IMPORT_TEMPLATE_COLUMNS.map((column) => (
              <li key={column.key} data-column={column.key}>
                <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs">{column.key}</code>{' '}
                <span className="text-muted-foreground">
                  {column.label}
                  {column.hint ? ` (${column.hint})` : ''}
                  {column.required ? ' — required' : ' — optional'}
                </span>
              </li>
            ))}
          </ul>
        </CardContent>
      </Card>

      {/* ── Upload + validate + import (client-side multi-step) ── */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Step 2 — Upload and review</CardTitle>
          <CardDescription>
            Drop the completed Excel file (.xlsx) or a CSV file with the same columns (.csv, up to
            50&nbsp;MB). On import we validate every row, create the valid ones and report failures
            or duplicates. You confirm before the import is committed.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <BulkImportPanel />
        </CardContent>
      </Card>
    </section>
  );
}
