'use client';

/**
 * PR-B7: one card per payroll return: period inputs, "Check" (the JSON summary: totals,
 * gaps, labels, the 409/422 message in place) and "Download" (the file through the
 * same-origin proxy). The format status badge is always shown.
 */
import { useState, useTransition } from 'react';
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Input,
  Label,
} from '@proctira/ui/components';
import type { PayrollReturnSummary } from '@/lib/api/staff';
import {
  NEEDS_CA_LABEL,
  PAYROLL_RETURN_KINDS,
  PAYROLL_RETURN_TITLES,
  payrollReturnQuery,
  UNVERIFIED_FORMAT_LABEL,
  type PayrollReturnKind,
} from '@/lib/payroll-returns';
import { checkPayrollReturnAction } from '../actions';

interface Field {
  name: string;
  label: string;
  placeholder: string;
  optional?: boolean;
}

const FIELDS: Record<PayrollReturnKind, Field[]> = {
  'epf-ecr': [{ name: 'month', label: 'Wage month', placeholder: 'YYYY-MM' }],
  'esi-contribution': [{ name: 'month', label: 'Wage month', placeholder: 'YYYY-MM' }],
  'tds-quarterly': [
    { name: 'taxYear', label: 'Tax year', placeholder: 'YYYY-YY' },
    { name: 'quarter', label: 'Quarter', placeholder: 'Q1-Q4' },
    {
      name: 'part',
      label: 'Part',
      placeholder: 'deductees or salary-details (Q4)',
      optional: true,
    },
  ],
  'form-130-part-b': [
    { name: 'taxYear', label: 'Tax year', placeholder: 'YYYY-YY' },
    {
      name: 'staffId',
      label: 'One staff member (id, optional)',
      placeholder: 'all staff',
      optional: true,
    },
  ],
  'gratuity-provision': [{ name: 'asOf', label: 'As of', placeholder: 'YYYY-MM-DD' }],
  'bonus-register': [{ name: 'financialYear', label: 'Accounting year', placeholder: 'YYYY-YY' }],
};

const DESCRIPTIONS: Record<PayrollReturnKind, string> = {
  'epf-ecr': 'Plain-text member file (#~# separated). Refused until every PF member has a UAN.',
  'esi-contribution':
    'Monthly contribution sheet. Refused until every insured person has an IP number.',
  'tds-quarterly':
    'Deductee rows for the quarter, or the annual salary details in Q4. Not an FVU file.',
  'form-130-part-b': 'One PDF page per employee. Part A must be downloaded from TRACES.',
  'gratuity-provision': 'Simple liability estimate per employee, not an actuarial valuation.',
  'bonus-register': 'Only when bonus is switched on with a rate and ceiling in Statutory settings.',
};

function taxYearOf(date: string): string {
  const y = Number(date.slice(0, 4));
  const start = Number(date.slice(5, 7)) >= 4 ? y : y - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
}

function previousMonth(date: string): string {
  const [y, m] = date.split('-').map(Number) as [number, number];
  return new Date(Date.UTC(y, m - 2, 1)).toISOString().slice(0, 7);
}

function defaults(today: string): Record<PayrollReturnKind, Record<string, string>> {
  const month = previousMonth(today);
  const ty = taxYearOf(`${month}-01`);
  const q = `Q${Math.floor(((Number(month.slice(5, 7)) + 8) % 12) / 3) + 1}`;
  return {
    'epf-ecr': { month },
    'esi-contribution': { month },
    'tds-quarterly': { taxYear: ty, quarter: q, part: '' },
    'form-130-part-b': { taxYear: ty, staffId: '' },
    'gratuity-provision': { asOf: today },
    'bonus-register': { financialYear: ty },
  };
}

type CheckState =
  | { state: 'idle' }
  | { state: 'ok'; summary: PayrollReturnSummary }
  | { state: 'error'; message: string };

function ReturnCard({
  kind,
  initial,
}: {
  kind: PayrollReturnKind;
  initial: Record<string, string>;
}) {
  const [values, setValues] = useState(initial);
  const [check, setCheck] = useState<CheckState>({ state: 'idle' });
  const [pending, startTransition] = useTransition();
  const query = payrollReturnQuery(kind, values);
  const id = (name: string) => `${kind}-${name}`;
  const onCheck = () =>
    startTransition(async () => {
      const r = await checkPayrollReturnAction(kind, values);
      setCheck(r.ok ? { state: 'ok', summary: r.summary } : { state: 'error', message: r.message });
    });
  return (
    <Card data-testid={`payroll-return-${kind}`}>
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="text-base">{PAYROLL_RETURN_TITLES[kind]}</CardTitle>
          <Badge variant="outline">{UNVERIFIED_FORMAT_LABEL}</Badge>
        </div>
        <CardDescription>{DESCRIPTIONS[kind]}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="flex flex-wrap gap-3">
          {FIELDS[kind].map((f) => (
            <div key={f.name} className="space-y-1">
              <Label htmlFor={id(f.name)}>
                {f.label}
                {f.optional ? ' (optional)' : ''}
              </Label>
              <Input
                id={id(f.name)}
                value={values[f.name] ?? ''}
                placeholder={f.placeholder}
                onChange={(e) => setValues({ ...values, [f.name]: e.target.value })}
              />
            </div>
          ))}
        </div>
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            variant="outline"
            disabled={pending || query === null}
            onClick={onCheck}
          >
            {pending ? 'Checking…' : 'Check'}
          </Button>
          {query === null ? (
            <Button
              type="button"
              disabled
              title="Enter every required field in the shown format to download"
            >
              Download
            </Button>
          ) : (
            <Button asChild>
              <a href={`/api/staff/payroll-returns/${kind}?${query}`} download>
                Download
              </a>
            </Button>
          )}
        </div>
        <div aria-live="polite">
          {check.state === 'error' ? (
            <p className="text-sm text-destructive" role="alert">
              {check.message}
            </p>
          ) : null}
          {check.state === 'ok' ? <SummaryView summary={check.summary} /> : null}
        </div>
      </CardContent>
    </Card>
  );
}

function SummaryView({ summary }: { summary: PayrollReturnSummary }) {
  return (
    <div className="space-y-2 text-sm" data-testid="payroll-return-summary">
      <p className="font-medium">
        {summary.formName} · {summary.period} · {summary.caNotice || NEEDS_CA_LABEL}
      </p>
      {summary.fileBlocked ? (
        <p className="text-destructive" role="alert">
          {summary.fileBlocked}
        </p>
      ) : null}
      <dl className="grid grid-cols-2 gap-x-4 gap-y-1 sm:grid-cols-4">
        {Object.entries(summary.totals).map(([k, v]) => (
          <div key={k}>
            <dt className="text-muted-foreground">{k}</dt>
            <dd>{v.toLocaleString('en-IN')}</dd>
          </div>
        ))}
      </dl>
      {summary.gaps.length > 0 ? (
        <div>
          <p className="font-medium">Missing data ({summary.gaps.length})</p>
          <ul className="list-disc ps-5">
            {summary.gaps.slice(0, 20).map((g) => (
              <li key={`${g.staffId}-${g.field}`}>
                <a className="underline" href={`/staff/${g.staffId}`}>
                  staff record
                </a>{' '}
                · {g.field}: {g.reason}
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <p className="text-muted-foreground">No missing data found.</p>
      )}
      {summary.notes.length > 0 ? (
        <ul className="list-disc ps-5 text-muted-foreground">
          {summary.notes.map((n) => (
            <li key={n}>{n}</li>
          ))}
        </ul>
      ) : null}
      <p className="text-xs text-muted-foreground">
        Layout source: {summary.source.title} ({summary.source.version}), retrieved{' '}
        {summary.source.retrievedOn}. {summary.formatStatus}.
      </p>
    </div>
  );
}

export function PayrollReturnsPanel({ today }: { today: string }) {
  const init = defaults(today);
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      {PAYROLL_RETURN_KINDS.map((kind) => (
        <ReturnCard key={kind} kind={kind} initial={init[kind]} />
      ))}
    </div>
  );
}
