'use client';

import { useState, useTransition } from 'react';

import { issueTranscriptAction } from '@/app/(dashboard)/gradebook-actions';
import { ConfirmActionDialog } from '@/components/shared/confirm-action-dialog';
import { EntitySearchSelect } from '@/components/shared/entity-search-select';
import { Button } from '@proctira/ui/components';

interface NamedStudent {
  id: string;
  label: string;
}

/**
 * Issue a transcript by student name. The stored id stays in component state
 * and is not the visible label.
 *
 * PRC-M129: `students` is only the first directory page; the combobox also searches the
 * whole directory server-side, so a student after the first 100 can still be chosen.
 */
export function IssueTranscriptByName({
  students,
  defaultStudentId = '',
  totalAvailable,
}: {
  students: NamedStudent[];
  defaultStudentId?: string;
  /** Directory size when `students` is a capped first page. */
  totalAvailable?: number;
}) {
  const initial = students.some((student) => student.id === defaultStudentId)
    ? defaultStudentId
    : (students[0]?.id ?? '');
  const [studentId, setStudentId] = useState(initial);
  const [pending, startTransition] = useTransition();
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [pickedLabel, setPickedLabel] = useState('');
  const selectedLabel = students.find((student) => student.id === studentId)?.label ?? pickedLabel;

  function issue() {
    setMessage(null);
    setError(null);
    startTransition(async () => {
      const result = await issueTranscriptAction({ studentId });
      setConfirming(false);
      if (!result.ok) {
        setError(result.error);
        return;
      }
      const version = String(result.extra?.version ?? '');
      setMessage(version ? `Issued transcript version ${version}.` : 'Issued transcript.');
    });
  }

  if (students.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        No students are available to issue a transcript for.
      </p>
    );
  }

  return (
    <form
      className="flex flex-wrap items-end gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        // PRC-L056: issuing an official transcript requires an explicit confirm.
        setConfirming(true);
      }}
    >
      <EntitySearchSelect
        id="transcriptStudent"
        name="transcriptStudentId"
        label="Student"
        presentation="combobox"
        className="min-w-[18rem]"
        options={students}
        defaultValue={initial}
        required
        remoteSearch="student"
        totalAvailable={totalAvailable}
        onValueChange={setStudentId}
        onOptionSelected={(option) => setPickedLabel(option?.label ?? '')}
        placeholder="Search by name or admission number…"
      />
      <Button type="submit" disabled={pending || !studentId}>
        {pending ? 'Issuing…' : 'Issue official transcript'}
      </Button>
      <ConfirmActionDialog
        open={confirming}
        onOpenChange={(open) => !pending && setConfirming(open)}
        title={`Issue official transcript for ${selectedLabel}?`}
        description="A new transcript version will be issued and recorded for this student."
        confirmLabel="Issue transcript"
        pending={pending}
        onConfirm={issue}
        testId="issue-transcript-confirm"
      />
      {message ? (
        <p className="basis-full text-sm text-foreground" role="status">
          {message}
        </p>
      ) : null}
      {error ? (
        <p className="basis-full text-sm text-destructive" role="alert">
          {error}
        </p>
      ) : null}
    </form>
  );
}
