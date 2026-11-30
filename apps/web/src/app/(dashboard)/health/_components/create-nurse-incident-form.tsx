'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';

import {
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  FormField,
  Input,
} from '@proctira/ui/components';

import type { EntityLabelOption } from '@/lib/entity-label';
import { HealthSchoolSelect, HealthStudentSelect } from './health-directory-select';
import { nurseIncidentInstitutionError } from './nurse-incident-institution';
import { createNurseIncidentAction } from '../actions';

const SEVERITIES = ['low', 'medium', 'high', 'critical'] as const;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function CreateNurseIncidentForm({
  studentOptionsJson = '[]',
  institutionOptionsJson = '[]',
  recorderLabel = '',
}: {
  studentOptionsJson?: string;
  institutionOptionsJson?: string;
  /** HL-O2: the signed-in user, who the server records as the reporter (PRC-M520). */
  recorderLabel?: string;
}) {
  const studentOptions: EntityLabelOption[] = JSON.parse(studentOptionsJson) as EntityLabelOption[];
  const institutionOptions: EntityLabelOption[] = JSON.parse(
    institutionOptionsJson,
  ) as EntityLabelOption[];
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<
    Partial<Record<'studentId' | 'institutionId' | 'incidentAt' | 'category', string>>
  >({});
  const [pending, startTransition] = useTransition();

  function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fd = new FormData(event.currentTarget);
    const studentId = String(fd.get('studentId') ?? '').trim();
    const institutionId = String(fd.get('institutionId') ?? '').trim();
    const incidentAt = String(fd.get('incidentAt') ?? '').trim();
    const category = String(fd.get('category') ?? '').trim();
    const severity = String(fd.get('severity') ?? 'low').trim();
    const notes = String(fd.get('notes') ?? '').trim();

    // PRC-L240: each validation failure is reported on its own field.
    const nextErrors: typeof fieldErrors = {};
    if (!UUID_RE.test(studentId)) {
      nextErrors.studentId =
        studentOptions.length === 0
          ? 'Student directory is empty — add students before logging a visit.'
          : 'Select a student.';
    }
    const institutionError = nurseIncidentInstitutionError(
      institutionId,
      institutionOptions.length,
    );
    if (institutionError) nextErrors.institutionId = institutionError;
    if (!incidentAt) nextErrors.incidentAt = 'Incident time is required.';
    if (!category) nextErrors.category = 'Category is required.';
    setFieldErrors(nextErrors);
    if (Object.keys(nextErrors).length > 0) {
      setError(null);
      return;
    }

    startTransition(async () => {
      setError(null);
      const result = await createNurseIncidentAction({
        studentId,
        institutionId,
        incidentAt: new Date(incidentAt).toISOString(),
        category,
        severity: severity as (typeof SEVERITIES)[number],
        notes: notes || undefined,
      });
      if (result.status === 'error') {
        setError(result.message ?? 'Failed');
        return;
      }
      router.push('/health/incidents');
      router.refresh();
    });
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Log nurse visit</CardTitle>
      </CardHeader>
      <CardContent>
        <form className="space-y-4" onSubmit={onSubmit} data-testid="create-incident-form">
          <HealthStudentSelect options={studentOptions} error={fieldErrors.studentId} />
          <HealthSchoolSelect options={institutionOptions} error={fieldErrors.institutionId} />
          <FormField label="Incident time" htmlFor="incidentAt" error={fieldErrors.incidentAt}>
            <Input
              id="incidentAt"
              name="incidentAt"
              type="datetime-local"
              required
              className="min-h-11"
            />
          </FormField>
          <FormField label="Category" htmlFor="category" error={fieldErrors.category}>
            <Input
              id="category"
              name="category"
              required
              placeholder="injury / illness / medication"
              className="min-h-11"
            />
          </FormField>
          <FormField label="Severity" htmlFor="severity">
            <select
              id="severity"
              name="severity"
              className="min-h-11 w-full rounded-md border border-input bg-background px-3"
              defaultValue="low"
            >
              {SEVERITIES.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
          </FormField>
          {/* HL-O2: the server always records the signed-in user (PRC-M520), so the
              recorder is shown read-only and not submitted. */}
          <FormField
            label="Reported by"
            htmlFor="reportedBy"
            hint="Recorded as the signed-in user."
          >
            <Input id="reportedBy" value={recorderLabel} readOnly className="min-h-11" />
          </FormField>
          <FormField label="Notes" htmlFor="notes">
            <Input id="notes" name="notes" className="min-h-11" />
          </FormField>
          {error ? (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          ) : null}
          <Button type="submit" disabled={pending} className="min-h-11">
            {pending ? 'Saving…' : 'Save incident'}
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}
