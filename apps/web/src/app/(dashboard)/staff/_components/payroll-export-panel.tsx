'use client';

import { useState, useTransition } from 'react';

import { Button, FormField, Input } from '@proctira/ui/components';
import { useHydrated } from '@/hooks/useHydrated';
import { downloadCsv } from '@/lib/download';
import type { PayrollExport } from '@/lib/api/staff';

import { exportPayrollAction } from '../hr-actions';

function defaultMonth(): string {
  return new Date().toISOString().slice(0, 7);
}

/** Paise -> "₹1,234.56" (Indian grouping). */
function inr(paise: number): string {
  return `₹${(paise / 100).toLocaleString('en-IN', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
}

/** PR-B6 statutory columns, appended only when a row carries them (matches the API CSV). */
const STATUTORY_HEADERS = [
  'epfWagesCents',
  'epfEmployeeCents',
  'epsCents',
  'epfEmployerCents',
  'esiWagesCents',
  'esiEmployeeCents',
  'esiEmployerCents',
  'ptCents',
  'tdsCents',
  'statutoryNotes',
];

export function PayrollExportPanel({ initial }: { initial: PayrollExport | null }) {
  const hydrated = useHydrated();
  const [pending, startTransition] = useTransition();
  const [month, setMonth] = useState(initial?.month ?? defaultMonth());
  const [error, setError] = useState<string | null>(null);
  const [payroll, setPayroll] = useState<PayrollExport | null>(initial);

  function onExport() {
    startTransition(async () => {
      setError(null);
      const result = await exportPayrollAction(month);
      if (result.status === 'error') {
        setError(result.message ?? 'Failed');
        return;
      }
      setPayroll(result.payroll ?? null);
    });
  }

  function onDownload() {
    if (!payroll) return;
    const statutory = payroll.rows.some((row) => row.statutory);
    downloadCsv(
      payroll.filename,
      [
        'staffId',
        'name',
        'salaryBand',
        'daysPresent',
        'leaveDays',
        'absentDays',
        'grossCents',
        'deductionsCents',
        'netCents',
        'payableDays',
        ...(statutory ? STATUTORY_HEADERS : []),
      ],
      payroll.rows.map((row) => [
        row.staffId,
        row.name,
        row.salaryBand,
        row.daysPresent,
        row.leaveDays,
        row.absentDays,
        row.grossCents,
        row.deductionsCents,
        row.netCents,
        row.payableDays,
        ...(statutory
          ? row.statutory
            ? [
                row.statutory.epfWagesCents,
                row.statutory.epfEmployeeCents,
                row.statutory.epsCents,
                row.statutory.epfEmployerCents,
                row.statutory.esiWagesCents,
                row.statutory.esiEmployeeCents,
                row.statutory.esiEmployerCents,
                row.statutory.ptCents,
                row.statutory.tdsCents,
                row.statutory.notes.join('; '),
              ]
            : STATUTORY_HEADERS.map(() => '')
          : []),
      ]),
    );
  }

  return (
    <div
      className="space-y-4"
      data-testid="staff-payroll-panel"
      data-hydrated={hydrated ? 'true' : 'false'}
    >
      <div className="flex flex-wrap items-end gap-2">
        <FormField id="payroll-month" label="Month">
          <Input
            id="payroll-month"
            type="month"
            value={month}
            onChange={(e) => setMonth(e.target.value)}
            disabled={!hydrated || pending}
          />
        </FormField>
        <Button type="button" onClick={onExport} disabled={!hydrated || pending}>
          {pending ? 'Exporting…' : 'Build export'}
        </Button>
        <Button
          type="button"
          variant="outline"
          onClick={onDownload}
          disabled={!hydrated || pending || !payroll}
        >
          Download CSV
        </Button>
      </div>
      {error ? (
        <p className="text-sm text-destructive" role="alert">
          {error}
        </p>
      ) : null}
      {payroll?.statutoryNotice ? (
        <p
          className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-200"
          role="status"
          data-testid="payroll-statutory-notice"
        >
          EPF, ESI, Professional Tax and TDS on this register: {payroll.statutoryNotice}. Employer
          shares are shown but not posted to the ledger.
        </p>
      ) : null}
      {payroll ? (
        payroll.rows.length === 0 ? (
          <p className="text-sm text-muted-foreground" role="status">
            No staff rows for {payroll.month}.
          </p>
        ) : (
          <ul className="divide-y divide-border" role="list">
            {payroll.rows.map((row) => (
              <li key={row.staffId} className="py-2 text-sm" data-testid="staff-payroll-row">
                {row.name} · band {row.salaryBand || '—'} · present {row.daysPresent} · leave{' '}
                {row.leaveDays} · payable {row.payableDays}
                {row.statutory ? (
                  <span
                    className="block text-xs text-muted-foreground"
                    data-testid="staff-payroll-statutory"
                  >
                    EPF {inr(row.statutory.epfEmployeeCents)} (employer{' '}
                    {inr(row.statutory.epfEmployerCents)}, EPS {inr(row.statutory.epsCents)}) · ESI{' '}
                    {inr(row.statutory.esiEmployeeCents)} (employer{' '}
                    {inr(row.statutory.esiEmployerCents)}) · PT {inr(row.statutory.ptCents)} · TDS{' '}
                    {inr(row.statutory.tdsCents)} · net {inr(row.netCents)}
                    {row.statutory.notes.length > 0 ? ` · ${row.statutory.notes.join('; ')}` : ''}
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
        )
      ) : (
        <p className="text-sm text-muted-foreground" role="status">
          Choose a month and build the export. Gross, deductions (including unpaid-absence
          deductions) and net pay are shown per employee once the export is built.
        </p>
      )}
    </div>
  );
}
