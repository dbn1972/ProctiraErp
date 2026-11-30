/**
 * Student records — transcripts, GPA snapshots, report-card jobs (WS3).
 *
 * Route: /students/records
 * Replaces placeholder-only Student Records surface.
 */
import { Card, CardContent } from '@proctira/ui/components';
import { listGpaSnapshots, listReportCardJobsPage, listTranscriptsPage } from '@/lib/api/gradebook';
import { loadStudentDirectory, withStudentLabels } from '@/lib/load-entity-labels';
import { buildHref, PlatformPagination } from '@/components/platform/PlatformSurfaceState';

import { IssueTranscriptByName } from '../_components/issue-transcript-by-name';
import { RouteAccessDenied } from '@/components/auth/route-access-denied';
import { hasDashboardDomainRouteAccess } from '@/lib/auth/domain-route-access';

export const dynamic = 'force-dynamic';

interface PageProps {
  searchParams?: Promise<{ studentId?: string; page?: string; jobsPage?: string }>;
}

/** PRC-M129: rows per page of the transcripts and report-card job lists. */
const TRANSCRIPTS_PAGE_SIZE = 25;
const JOBS_PAGE_SIZE = 10;

function positivePage(value: string | undefined): number {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 ? n : 1;
}

export default async function StudentRecordsPage(props: PageProps) {
  // A-batch: check before any student read.
  if (!(await hasDashboardDomainRouteAccess('students', '/students'))) {
    return <RouteAccessDenied />;
  }
  const searchParams = await props.searchParams;
  const studentId = searchParams?.studentId?.trim() || '';
  const page = positivePage(searchParams?.page);
  const jobsPage = positivePage(searchParams?.jobsPage);

  // PRC-M129: transcripts and jobs are read one server-side page at a time, and the
  // student picker searches the whole directory instead of the first 100 students.
  const [transcriptsResult, jobsResult, gpaResult, directory] = await Promise.all([
    listTranscriptsPage({
      ...(studentId ? { studentId } : {}),
      page,
      pageSize: TRANSCRIPTS_PAGE_SIZE,
    }),
    listReportCardJobsPage({ page: jobsPage, pageSize: JOBS_PAGE_SIZE }),
    studentId ? listGpaSnapshots(studentId) : Promise.resolve({ ok: true as const, data: [] }),
    loadStudentDirectory(),
  ]);

  const transcripts = transcriptsResult.ok ? transcriptsResult.data.rows : [];
  const jobs = jobsResult.ok ? jobsResult.data.rows : [];
  const snapshots = gpaResult.ok ? gpaResult.data : [];

  // Every shown row gets a name: ids outside the first directory page are resolved by id
  // rather than rendered as a generic "Student".
  const studentNames = await withStudentLabels(
    new Map(directory.options.map((option) => [option.id, option.label])),
    [
      studentId,
      ...transcripts.map((row) => row.studentId),
      ...jobs.map((job) => String(job.metadata.studentId ?? '')),
    ],
  );
  const nameFor = (id: string) => studentNames.get(id) ?? 'Unknown student';
  const namedStudents = directory.options.some((option) => option.id === studentId)
    ? directory.options
    : studentId && studentNames.has(studentId)
      ? [{ id: studentId, label: studentNames.get(studentId)! }, ...directory.options]
      : directory.options;
  const hrefFor = (target: { page?: number; jobsPage?: number }) =>
    buildHref('/students/records', {
      studentId: studentId || undefined,
      page: target.page ?? page,
      jobsPage: target.jobsPage ?? jobsPage,
    });

  const apiError = !transcriptsResult.ok
    ? transcriptsResult.error
    : !jobsResult.ok
      ? jobsResult.error
      : null;

  return (
    <div className="space-y-6 p-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight text-foreground">Student Records</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Official transcripts (versioned), GPA snapshots, and report-card job status from live
          gradebook data.
        </p>
      </div>

      {apiError ? (
        <Card>
          <CardContent className="space-y-2 p-6">
            <p className="text-sm font-semibold">Records API unavailable</p>
            <p className="text-sm text-muted-foreground" role="alert">
              {apiError}
              {transcriptsResult.ok === false &&
                transcriptsResult.code === 'GRADEBOOK_SCHEMA_MISSING' &&
                ' Transcript storage is not set up for this environment yet. Contact your administrator.'}
            </p>
          </CardContent>
        </Card>
      ) : null}

      <Card>
        <CardContent className="space-y-4 p-6">
          <h2 className="text-base font-semibold">Issue transcript</h2>
          <p className="text-sm text-muted-foreground">
            Each issue creates a new immutable version; prior checksums stay unchanged.
          </p>
          <IssueTranscriptByName
            students={namedStudents}
            totalAvailable={directory.total}
            defaultStudentId={studentId}
          />
        </CardContent>
      </Card>

      <Card>
        <CardContent className="space-y-3 p-6">
          <h2 className="text-base font-semibold">Issued transcripts</h2>
          {transcripts.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No transcripts yet
              {studentId ? ` for ${nameFor(studentId)}` : ''}. Issue one above after computing GPA.
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[40rem] text-left text-sm">
                <thead>
                  <tr className="border-b border-border text-muted-foreground">
                    <th className="py-2 pr-3 font-medium">Student</th>
                    <th className="py-2 pr-3 font-medium">Version</th>
                    <th className="py-2 pr-3 font-medium">Status</th>
                    <th className="py-2 pr-3 font-medium">Issued</th>
                    <th className="py-2 font-medium">Checksum</th>
                  </tr>
                </thead>
                <tbody>
                  {transcripts.map((row) => (
                    <tr key={row.id} className="border-b border-border/60">
                      <td className="py-2 pr-3">{nameFor(row.studentId)}</td>
                      <td className="py-2 pr-3 tabular-nums">v{row.version}</td>
                      <td className="py-2 pr-3">{row.status}</td>
                      <td className="py-2 pr-3 text-muted-foreground">
                        {row.issuedAt ? new Date(row.issuedAt).toLocaleString() : '—'}
                      </td>
                      <td className="py-2 font-mono text-xs">
                        {row.checksumSha256?.slice(0, 16) ?? '—'}…
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {transcriptsResult.ok ? (
            <PlatformPagination
              meta={transcriptsResult.data.meta}
              hrefFor={(p) => hrefFor({ page: p })}
              itemLabel="transcripts"
            />
          ) : null}
        </CardContent>
      </Card>

      {studentId ? (
        <Card>
          <CardContent className="space-y-3 p-6">
            <h2 className="text-base font-semibold">GPA snapshots</h2>
            {snapshots.length === 0 ? (
              <p className="text-sm text-muted-foreground">No GPA snapshots for this student.</p>
            ) : (
              <ul className="space-y-1 text-sm">
                {snapshots.map((s) => (
                  <li key={s.id}>
                    {new Date(s.computedAt).toLocaleString()} · weighted {s.weightedGpa ?? 'n/a'} ·
                    unweighted {s.unweightedGpa ?? 'n/a'} · credits {s.creditsEarned ?? 'n/a'}
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>
      ) : null}

      <Card>
        <CardContent className="space-y-3 p-6">
          <h2 className="text-base font-semibold">Report card jobs</h2>
          {jobs.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No report-card jobs yet. Trigger from an institution gradebook.
            </p>
          ) : (
            <ul className="space-y-1 text-sm text-muted-foreground">
              {jobs.map((job) => (
                <li key={job.id}>
                  {job.status} · {nameFor(String(job.metadata.studentId ?? ''))} ·{' '}
                  {job.artifactUri ?? job.errorMessage ?? job.id}
                </li>
              ))}
            </ul>
          )}
          {jobsResult.ok ? (
            <PlatformPagination
              meta={jobsResult.data.meta}
              hrefFor={(p) => hrefFor({ jobsPage: p })}
              itemLabel="report-card jobs"
            />
          ) : null}
        </CardContent>
      </Card>
    </div>
  );
}
