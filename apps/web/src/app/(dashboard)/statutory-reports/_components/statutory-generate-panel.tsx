'use client';
/**
 * Statutory PR-A — one generate form per statutory report. Filters with fixed
 * options (the CBSE class level, PR-CBSE) or a picker list (school, class,
 * academic period) render a labelled select; the rest are labelled text inputs
 * with the expected format. Errors are announced (role="alert") and tied to
 * their field (aria-describedby). PR-CBSE: a report that lists custom fields
 * shows them under its heading (PR-C8: an empty list is not shown).
 */
import { useId, useState, useTransition } from 'react';
import { Download } from 'lucide-react';
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  FormField,
} from '@proctira/ui/components';
import { cn } from '@/lib/utils';
import type { StatutoryReportDefinition } from '@/lib/api/statutory-reports';
import { generateStatutoryReportAction } from '../actions';

export interface PickerOption {
  value: string;
  label: string;
}

const fieldClassName = cn(
  'flex min-h-11 w-full rounded-md border border-input bg-background px-3 py-2',
  'text-sm text-foreground shadow-sm',
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
);

const PLACEHOLDERS: Record<string, string> = {
  month: 'YYYY-MM, e.g. 2026-11',
  financialYear: 'YYYY-YY, e.g. 2026-27',
  studentId: 'Student ID (UUID)',
};

export function StatutoryGeneratePanel({
  report,
  pickers,
  defaults,
}: {
  report: StatutoryReportDefinition;
  pickers: Record<string, PickerOption[]>;
  defaults: Record<string, string>;
}) {
  const formId = useId();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [artifactId, setArtifactId] = useState<string | null>(null);
  const [sha256, setSha256] = useState<string | null>(null);

  function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setFieldErrors({});
    setArtifactId(null);
    const form = new FormData(event.currentTarget);
    const filters: Record<string, string> = {};
    const missing: Record<string, string> = {};
    for (const f of report.filters) {
      const value = String(form.get(f.key) ?? '').trim();
      if (value) filters[f.key] = value;
      else if (f.required) missing[f.key] = `${f.label} is required`;
    }
    if (Object.keys(missing).length > 0) {
      setFieldErrors(missing);
      setError('Fill in the required fields.');
      return;
    }
    const format = String(form.get('format') ?? report.format[0] ?? 'XLSX');
    startTransition(async () => {
      const result = await generateStatutoryReportAction({
        reportKey: report.reportKey,
        format,
        filters,
      });
      if (result.status === 'error') {
        setFieldErrors(result.fieldErrors ?? {});
        setError(result.message ?? 'Failed to generate the report.');
        return;
      }
      setArtifactId(result.artifactId ?? null);
      setSha256(result.sha256 ?? null);
    });
  }

  return (
    <Card data-testid={`statutory-report-${report.reportKey}`}>
      <CardHeader>
        <CardTitle className="text-base">{report.name}</CardTitle>
        <CardDescription>{report.description}</CardDescription>
        <div className="flex flex-wrap gap-2 pt-1">
          <Badge variant="outline" data-testid="statutory-format-label">
            {report.formatLabel}
          </Badge>
          {report.verificationLabel ? (
            <Badge variant="outline" data-testid="statutory-verification-label">
              {report.verificationLabel}
            </Badge>
          ) : null}
        </div>
        <p className="text-xs text-muted-foreground">
          Format source: {report.formatSource.title} ({report.formatSource.version}).
        </p>
        {report.customFields ? (
          <div className="text-xs text-muted-foreground" data-testid="statutory-custom-fields">
            <p>
              Define these custom fields so the export can fill them (missing values are listed on
              the gaps sheet):
            </p>
            {report.customFields.student.length > 0 ? (
              <p>
                Student: <span className="font-mono">{report.customFields.student.join(', ')}</span>
              </p>
            ) : null}
            {report.customFields.institution.length > 0 ? (
              <p>
                School:{' '}
                <span className="font-mono">{report.customFields.institution.join(', ')}</span>
              </p>
            ) : null}
          </div>
        ) : null}
      </CardHeader>
      <CardContent>
        <form
          className="grid gap-4 sm:grid-cols-2"
          onSubmit={onSubmit}
          noValidate
          aria-describedby={error ? `${formId}-error` : undefined}
        >
          {report.filters.map((f) => {
            const id = `${formId}-${f.key}`;
            const errorId = `${id}-error`;
            const options = f.options ?? pickers[f.key] ?? [];
            const invalid = Boolean(fieldErrors[f.key]);
            return (
              <FormField key={f.key} id={id} label={f.label} required={f.required}>
                {options.length > 0 ? (
                  <select
                    id={id}
                    name={f.key}
                    className={fieldClassName}
                    defaultValue={defaults[f.key] ?? ''}
                    aria-invalid={invalid || undefined}
                    aria-describedby={invalid ? errorId : undefined}
                  >
                    <option value="">{f.required ? 'Select…' : 'Any'}</option>
                    {options.map((o) => (
                      <option key={o.value} value={o.value}>
                        {o.label}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    id={id}
                    name={f.key}
                    className={fieldClassName}
                    defaultValue={defaults[f.key] ?? ''}
                    placeholder={PLACEHOLDERS[f.key] ?? (f.type === 'select' ? 'ID (UUID)' : '')}
                    aria-invalid={invalid || undefined}
                    aria-describedby={invalid ? errorId : undefined}
                  />
                )}
                {invalid ? (
                  <p id={errorId} className="text-xs text-destructive">
                    {fieldErrors[f.key]}
                  </p>
                ) : null}
              </FormField>
            );
          })}
          <FormField id={`${formId}-format`} label="Format" required>
            <select
              id={`${formId}-format`}
              name="format"
              className={fieldClassName}
              defaultValue={report.format[0]}
            >
              {report.format.map((fmt) => (
                <option key={fmt} value={fmt}>
                  {fmt}
                </option>
              ))}
            </select>
          </FormField>
          {error ? (
            <p
              id={`${formId}-error`}
              className="sm:col-span-2 text-sm text-destructive"
              role="alert"
            >
              {error}
            </p>
          ) : null}
          {artifactId ? (
            <div
              className="sm:col-span-2 space-y-2 rounded-md border border-border p-3"
              data-testid="statutory-artifact"
              role="status"
            >
              <p className="font-mono text-xs break-all">{sha256}</p>
              <Button asChild size="sm" variant="secondary">
                <a href={`/api/statutory-reports/artifacts/${artifactId}/download`} download>
                  <Download className="me-1.5 h-4 w-4" aria-hidden="true" />
                  Download
                </a>
              </Button>
            </div>
          ) : null}
          <div className="sm:col-span-2">
            <Button type="submit" className="min-h-11" disabled={pending}>
              {pending ? 'Generating…' : 'Generate'}
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}
