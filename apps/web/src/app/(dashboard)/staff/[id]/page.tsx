/**
 * /staff/[id] — Staff profile page (Server Component) — v2.0 redesign.
 *
 * Layout uses tabs for: overview, assignments, appraisals, training. Data is
 * loaded in parallel from staff, assignment, appraisal, and training services
 * through the API gateway.
 *
 * v2.0 changes:
 * - Profile head: large avatar + name + status pill inline; EMP-ID · designation
 *   · school · service years sub-meta
 * - "New appraisal" + "New assignment" outline + "Edit" primary in actions
 * - Tabs underline style
 * - Overview tab: 2-col layout — main (assignment cards + service history)
 *   + sidebar (details, leave balance, latest appraisal)
 * - Assignments / Appraisals / Training tabs kept fully intact
 */
import Link from 'next/link';
import { notFound } from 'next/navigation';

import { Award, GitBranch, Pencil, Plus } from 'lucide-react';

import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@proctira/ui/components';
import { cn } from '@/lib/utils';
import {
  getStaff,
  getStaffStatutoryProfile,
  getStaffTaxDeclaration,
  listAppraisalTemplates,
  listStaffAppraisals,
  listStaffAssignments,
  listStaffCertifications,
  listStaffLeavesResult,
  listTrainingPrograms,
  type Appraisal,
  type Assignment,
  type Staff,
  type TrainingCertification,
} from '@/lib/api/staff';
import {
  deriveStaffProfileFacts,
  formatAppraisalScore,
  parseServiceHistory,
  sortAppraisalsDesc,
  summariseLeaveUsage,
  type LeaveUsage,
  type ServiceEvent,
  type StaffProfileFacts,
} from './profile-data';
import { MAX_API_PAGE_SIZE } from '@/lib/api/pagination';
import { listInstitutions } from '@/lib/api/institutions';
import { formatCodeNameLabel, resolveEntityLabel } from '@/lib/entity-label';
import {
  listClassesByInstitution,
  listSubjects,
  type SubjectSummary,
} from '@/lib/institutions/api';
import type { ClassSection } from '@/lib/institutions/types';
import { canEditStatutory, currentTaxYear, resolveProfileTab } from './profile-tab';
import { StatutoryProfileForm } from '../_components/statutory-profile-form';
import { requireSession } from '@/lib/auth/server';
import { RouteAccessDenied } from '@/components/auth/route-access-denied';
import { hasDashboardDomainRouteAccess } from '@/lib/auth/domain-route-access';

export const dynamic = 'force-dynamic';

type LabelMaps = {
  institutionLabels: Map<string, string>;
  classLabels: Map<string, string>;
  subjectLabels: Map<string, string>;
};

async function buildAssignmentLabelMaps(assignments: Assignment[]): Promise<LabelMaps> {
  const institutionIds = [
    ...new Set(assignments.map((a) => a.institutionId).filter(Boolean)),
  ] as string[];

  const [institutions, subjectsRaw, classLists] = await Promise.all([
    listInstitutions({ pageSize: MAX_API_PAGE_SIZE }).catch(() => []),
    listSubjects().catch(() => [] as SubjectSummary[]),
    Promise.all(
      institutionIds.map((institutionId) =>
        listClassesByInstitution(institutionId).catch(() => [] as ClassSection[]),
      ),
    ),
  ]);

  const institutionLabels = new Map(
    (Array.isArray(institutions) ? institutions : []).map((row) => [row.id, row.name]),
  );

  const subjectRows = Array.isArray(subjectsRaw)
    ? subjectsRaw
    : Array.isArray((subjectsRaw as { data?: SubjectSummary[] } | null)?.data)
      ? (subjectsRaw as { data: SubjectSummary[] }).data
      : [];

  const subjectLabels = new Map(
    subjectRows.map((subject) => [
      subject.id,
      formatCodeNameLabel(subject.code, subject.name) || subject.name,
    ]),
  );

  const classLabels = new Map<string, string>();
  for (const classes of classLists) {
    const rows = Array.isArray(classes)
      ? classes
      : Array.isArray((classes as { data?: ClassSection[] } | null)?.data)
        ? (classes as { data: ClassSection[] }).data
        : [];
    for (const row of rows) {
      classLabels.set(row.id, row.name);
    }
  }

  return { institutionLabels, classLabels, subjectLabels };
}

interface PageProps {
  params: Promise<{ id: string }>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}

/* ──────────────────────────────────────────── Avatar palette ── */

const AVATAR_PALETTES = [
  'bg-blue-100   text-blue-700   dark:bg-blue-900   dark:text-blue-300',
  'bg-violet-100 text-violet-700 dark:bg-violet-900 dark:text-violet-300',
  'bg-rose-100   text-rose-700   dark:bg-rose-900   dark:text-rose-300',
  'bg-amber-100  text-amber-700  dark:bg-amber-900  dark:text-amber-300',
  'bg-teal-100   text-teal-700   dark:bg-teal-900   dark:text-teal-300',
  'bg-fuchsia-100 text-fuchsia-700 dark:bg-fuchsia-900 dark:text-fuchsia-300',
] as const;

function avatarPalette(name: string): string {
  let hash = 0;
  for (let i = 0; i < name.length; i++) hash = ((hash << 5) - hash + name.charCodeAt(i)) | 0;
  return AVATAR_PALETTES[Math.abs(hash) % AVATAR_PALETTES.length] ?? AVATAR_PALETTES[0];
}

/* ──────────────────────────────────────────── Status pill ── */

const STATUS_PILL: Record<string, string> = {
  ACTIVE: 'bg-emerald-50  text-emerald-700  dark:bg-emerald-950/40 dark:text-emerald-400',
  INACTIVE: 'bg-zinc-100    text-zinc-600     dark:bg-zinc-800       dark:text-zinc-400',
  ON_LEAVE: 'bg-amber-50    text-amber-700    dark:bg-amber-950/40   dark:text-amber-400',
  PROBATION: 'bg-sky-50      text-sky-700      dark:bg-sky-950/40     dark:text-sky-400',
  SUSPENDED: 'bg-red-50      text-red-700      dark:bg-red-950/40     dark:text-red-400',
  RESIGNED: 'bg-zinc-100    text-zinc-500     dark:bg-zinc-800       dark:text-zinc-400',
  RETIRED: 'bg-zinc-100    text-zinc-500     dark:bg-zinc-800       dark:text-zinc-400',
};

const STATUS_LABEL: Record<string, string> = {
  ACTIVE: 'Active',
  INACTIVE: 'Inactive',
  ON_LEAVE: 'On leave',
  PROBATION: 'Probation',
  SUSPENDED: 'Suspended',
  RESIGNED: 'Resigned',
  RETIRED: 'Retired',
};

function StatusPill({ status }: { status: string }) {
  const cls = STATUS_PILL[status] ?? 'bg-zinc-100 text-zinc-500';
  const label = STATUS_LABEL[status] ?? status;
  return (
    <span className={cn('inline-flex rounded-full px-2 py-0.5 text-xs font-semibold', cls)}>
      {label}
    </span>
  );
}

/* ──────────────────────────────────────────── FactRow ── */

function FactRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[120px_1fr] gap-2 border-b border-border/60 py-2 last:border-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="break-words text-xs font-medium text-foreground">{children}</dd>
    </div>
  );
}

/* ──────────────────────────────────────────── Assignment cards ── */

function AssignmentCard({
  assignment,
  labelMaps,
}: {
  assignment: Assignment;
  labelMaps: LabelMaps;
}) {
  const classLabel = resolveEntityLabel(assignment.classId, labelMaps.classLabels, 'Class');
  const subject = resolveEntityLabel(assignment.subjectId, labelMaps.subjectLabels, 'Subject');
  const roleNote = assignment.role !== 'SUBJECT_TEACHER' ? assignment.role : '';
  const meta = [
    roleNote,
    assignment.startDate &&
      `Effective ${new Date(assignment.startDate).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })}`,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <div className="flex items-center gap-3 rounded-lg border border-border bg-muted/30 px-3 py-3">
      <span
        aria-hidden="true"
        className="flex min-w-[52px] shrink-0 items-center justify-center rounded-md bg-primary/10 px-2 py-1.5 text-center text-xs font-bold text-primary"
      >
        {classLabel}
      </span>
      <div className="min-w-0 flex-1">
        <p className="text-sm font-semibold">{subject}</p>
        {meta && <p className="mt-0.5 text-[11px] text-muted-foreground">{meta}</p>}
      </div>
    </div>
  );
}

/* ──────────────────────────────────────────── Service history timeline ── */

const TL_DOT_COLORS: Record<string, string> = {
  assignment: 'bg-primary   text-primary-foreground',
  appraisal: 'bg-emerald-500 text-white',
  training: 'bg-primary   text-primary-foreground',
  transfer: 'bg-amber-500 text-white',
  join: 'bg-emerald-500 text-white',
};

function ServiceHistoryCard({ events }: { events: ServiceEvent[] }) {
  if (events.length === 0) {
    return (
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Service history</CardTitle>
          <CardDescription>Postings, promotions, and milestones</CardDescription>
        </CardHeader>
        <CardContent>
          <p className="text-sm text-muted-foreground">No service history recorded yet.</p>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="text-base">Service history</CardTitle>
        <CardDescription>Postings, promotions, and milestones</CardDescription>
      </CardHeader>
      <CardContent className="pb-5">
        <ol className="space-y-0">
          {events.map((ev, i) => {
            const dotCls = TL_DOT_COLORS[ev.type ?? ''] ?? 'bg-muted text-muted-foreground';
            return (
              <li key={i} className="flex gap-3">
                <div className="flex flex-col items-center">
                  <span
                    aria-hidden="true"
                    className={cn(
                      'mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[10px]',
                      dotCls,
                    )}
                  >
                    ●
                  </span>
                  {i < events.length - 1 && (
                    <span aria-hidden="true" className="mt-1 h-8 w-px bg-border" />
                  )}
                </div>
                <div className={cn('min-w-0 pb-5', i === events.length - 1 && 'pb-0')}>
                  <p className="text-sm font-semibold leading-snug text-foreground">
                    {ev.title ?? '—'}
                  </p>
                  {ev.detail && (
                    <p className="mt-0.5 text-[11px] text-muted-foreground">{ev.detail}</p>
                  )}
                </div>
              </li>
            );
          })}
        </ol>
      </CardContent>
    </Card>
  );
}

/* ──────────────────────────────────────────── Leave balance sidebar ── */

function LeaveBalanceCard({ usage, staffId }: { usage: LeaveUsage[] | null; staffId: string }) {
  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="text-sm font-semibold">Leave taken</CardTitle>
        <CardDescription className="text-xs">
          This calendar year, from approved leave records
        </CardDescription>
      </CardHeader>
      <CardContent className="pb-4">
        {usage === null ? (
          <p className="text-xs text-muted-foreground" role="status">
            Leave records are unavailable for your role right now.
          </p>
        ) : usage.length === 0 ? (
          <p className="text-xs text-muted-foreground">No leave recorded this year.</p>
        ) : (
          <dl className="space-y-2" data-testid="staff-leave-usage">
            {usage.map((u) => (
              <div key={u.leaveType} className="flex items-center justify-between text-xs">
                <dt className="text-muted-foreground">{titleCase(u.leaveType)}</dt>
                <dd className="font-semibold tabular-nums">
                  {u.approvedDays} day{u.approvedDays === 1 ? '' : 's'} approved
                  {u.pendingRequests > 0 ? ` · ${u.pendingRequests} pending` : ''}
                </dd>
              </div>
            ))}
          </dl>
        )}
        <Button asChild variant="outline" size="sm" className="mt-4 w-full">
          <Link href={`/staff/leaves?staffId=${encodeURIComponent(staffId)}`}>Apply for leave</Link>
        </Button>
      </CardContent>
    </Card>
  );
}

/* ──────────────────────────────────────────── Latest appraisal sidebar ── */

function LatestAppraisalCard({
  appraisal,
  scoreMax,
  staffId,
}: {
  appraisal: Appraisal | null;
  scoreMax: number | null;
  staffId: string;
}) {
  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="text-sm font-semibold">Latest appraisal</CardTitle>
      </CardHeader>
      <CardContent className="pb-4">
        {appraisal ? (
          <div className="flex items-start gap-3">
            <span className="inline-flex items-center rounded-full bg-emerald-50 px-3 py-1 text-sm font-bold text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-400">
              {formatAppraisalScore(appraisal.totalScore, scoreMax)}
            </span>
            <div className="text-xs text-muted-foreground">
              <p className="font-medium text-foreground">
                {appraisal.status === 'APPROVED' ? 'Approved' : appraisal.status}
              </p>
              <p>{appraisal.appraisalDate}</p>
            </div>
          </div>
        ) : (
          <p className="text-xs text-muted-foreground">No appraisals recorded yet.</p>
        )}
        <Button
          asChild
          variant="ghost"
          size="sm"
          className="mt-3 w-full justify-start px-0 text-xs"
        >
          <Link href={`/staff/${staffId}/appraisals/new`}>Start new appraisal →</Link>
        </Button>
      </CardContent>
    </Card>
  );
}

/* ──────────────────────────────────────────── Overview tab (2-col) ── */

function OverviewTab({
  staff,
  assignments,
  appraisals,
  leaveUsage,
  templateScoreMax,
  labelMaps,
  facts,
}: {
  staff: Staff;
  assignments: Assignment[];
  /** Sorted newest first. */
  appraisals: Appraisal[];
  leaveUsage: LeaveUsage[] | null;
  templateScoreMax: Map<string, number>;
  labelMaps: LabelMaps;
  facts: StaffProfileFacts;
}) {
  const cd = staff.customData ?? {};

  // Assignments
  const activeAssignments = assignments.filter((a) => a.status === 'ACTIVE');
  // Service history from customData, validated (malformed entries dropped)
  const serviceEvents: ServiceEvent[] = parseServiceHistory(cd['serviceHistory']);
  // Latest appraisal
  const latestAppraisal = appraisals.length > 0 ? (appraisals[0] ?? null) : null;

  // PRC-L048: facts from the staff position and assignment records, not customData.
  const { designation, schools, subjects, firstAssignmentDate, unverifiedQualification } = facts;

  return (
    <div className="grid gap-5 lg:grid-cols-[1fr_300px]">
      {/* Main */}
      <div className="space-y-5">
        {/* Teaching assignments */}
        <Card>
          <CardHeader className="pb-3">
            <div className="flex items-start justify-between gap-2">
              <div>
                <CardTitle className="text-base">Teaching assignments</CardTitle>
                <CardDescription>Current academic year</CardDescription>
              </div>
              <Button asChild variant="outline" size="sm">
                <Link href={`/staff/${staff.id}/assignments/new`}>
                  <Plus className="me-1.5 h-4 w-4" aria-hidden="true" />
                  Add
                </Link>
              </Button>
            </div>
          </CardHeader>
          <CardContent className="space-y-2.5 pb-5">
            {activeAssignments.length === 0 ? (
              <p className="text-sm text-muted-foreground">No active assignments.</p>
            ) : (
              activeAssignments.map((a) => (
                <AssignmentCard key={a.id} assignment={a} labelMaps={labelMaps} />
              ))
            )}
          </CardContent>
        </Card>

        {/* Service history */}
        <ServiceHistoryCard events={serviceEvents} />
      </div>

      {/* Sidebar */}
      <aside className="space-y-4" aria-label="Staff details sidebar">
        {/* Details */}
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-semibold">Details</CardTitle>
          </CardHeader>
          <CardContent className="pb-4">
            <dl>
              <FactRow label="Employee ID">
                <span className="font-mono">{staff.identityNumber || '—'}</span>
              </FactRow>
              <FactRow label="Designation">{designation || '—'}</FactRow>
              {subjects.length > 0 && (
                <FactRow label="Subjects">
                  <div className="flex flex-wrap gap-1">
                    {subjects.map((s) => (
                      <span
                        key={s}
                        className="inline-flex items-center rounded-md border border-border bg-muted/50 px-1.5 py-0.5 text-[10px] font-medium"
                      >
                        {s}
                      </span>
                    ))}
                  </div>
                </FactRow>
              )}
              {schools.length > 0 && <FactRow label="School">{schools.join(', ')}</FactRow>}
              {firstAssignmentDate && (
                <FactRow label="First assignment">
                  {new Date(`${firstAssignmentDate}T00:00:00Z`).toLocaleDateString('en-GB', {
                    day: 'numeric',
                    month: 'short',
                    year: 'numeric',
                    timeZone: 'UTC',
                  })}
                </FactRow>
              )}
              {unverifiedQualification && (
                <FactRow label="Qualification">
                  <span data-testid="staff-qualification-unverified">
                    {unverifiedQualification}{' '}
                    <span className="font-normal text-muted-foreground">(not verified)</span>
                  </span>
                </FactRow>
              )}
              {staff.contactPhone && <FactRow label="Mobile">{staff.contactPhone}</FactRow>}
              {staff.contactEmail && (
                <FactRow label="Email">
                  <span className="break-all">{staff.contactEmail}</span>
                </FactRow>
              )}
            </dl>
          </CardContent>
        </Card>

        <LeaveBalanceCard usage={leaveUsage} staffId={staff.id} />
        <LatestAppraisalCard
          appraisal={latestAppraisal}
          scoreMax={
            latestAppraisal ? (templateScoreMax.get(latestAppraisal.templateId) ?? null) : null
          }
          staffId={staff.id}
        />
      </aside>
    </div>
  );
}

/* ──────────────────────────────────────────── Assignments tab ── */

function AssignmentsTab({
  assignments,
  staffId,
  labelMaps,
}: {
  assignments: Assignment[];
  staffId: string;
  labelMaps: LabelMaps;
}) {
  const totalAllocation = assignments
    .filter((a) => a.status === 'ACTIVE')
    .reduce((sum, a) => sum + a.allocationPercentage, 0);

  return (
    <Card>
      <CardHeader className="flex flex-row items-start justify-between">
        <div>
          <CardTitle>Assignments</CardTitle>
          <CardDescription>
            Current and historical institution / class / subject assignments. Active total:{' '}
            {totalAllocation}%.
          </CardDescription>
        </div>
        <Button asChild size="sm">
          <Link href={`/staff/${staffId}/assignments/new`}>
            <Plus className="me-2 h-4 w-4" aria-hidden="true" />
            Add assignment
          </Link>
        </Button>
      </CardHeader>
      <CardContent>
        {assignments.length === 0 ? (
          <p className="text-sm text-muted-foreground">No assignments yet.</p>
        ) : (
          <Table aria-label="Staff assignments">
            <TableHeader>
              <TableRow>
                <TableHead>Institution</TableHead>
                <TableHead>Class</TableHead>
                <TableHead>Subject</TableHead>
                <TableHead>Role</TableHead>
                <TableHead>Allocation</TableHead>
                <TableHead>Period</TableHead>
                <TableHead>Status</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {assignments.map((a) => (
                <TableRow key={a.id}>
                  <TableCell>
                    {resolveEntityLabel(a.institutionId, labelMaps.institutionLabels, 'School')}
                  </TableCell>
                  <TableCell>
                    {resolveEntityLabel(a.classId, labelMaps.classLabels, 'Class')}
                  </TableCell>
                  <TableCell>
                    {resolveEntityLabel(a.subjectId, labelMaps.subjectLabels, 'Subject')}
                  </TableCell>
                  <TableCell>{a.role}</TableCell>
                  <TableCell>{a.allocationPercentage}%</TableCell>
                  <TableCell>
                    {a.startDate} → {a.endDate ?? 'present'}
                  </TableCell>
                  <TableCell>
                    <Badge variant={a.status === 'ACTIVE' ? 'success' : 'secondary'}>
                      {titleCase(a.status)}
                    </Badge>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </CardContent>
    </Card>
  );
}

/* ──────────────────────────────────────────── Appraisals tab ── */

function AppraisalsTab({
  appraisals,
  templates,
  staffId,
}: {
  appraisals: Appraisal[];
  templates: Map<string, { name: string; scoreMax: number }>;
  staffId: string;
}) {
  return (
    <Card>
      <CardHeader className="flex flex-row items-start justify-between">
        <div>
          <CardTitle>Appraisals</CardTitle>
          <CardDescription>
            Performance appraisals routed through the workflow engine.
          </CardDescription>
        </div>
        <Button asChild size="sm">
          <Link href={`/staff/${staffId}/appraisals/new`}>
            <Plus className="me-2 h-4 w-4" aria-hidden="true" />
            New appraisal
          </Link>
        </Button>
      </CardHeader>
      <CardContent>
        {appraisals.length === 0 ? (
          <p className="text-sm text-muted-foreground">No appraisals yet.</p>
        ) : (
          <Table aria-label="Staff appraisals">
            <TableHeader>
              <TableRow>
                <TableHead>Date</TableHead>
                <TableHead>Template</TableHead>
                <TableHead>Total score</TableHead>
                <TableHead>Status</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {appraisals.map((a) => (
                <TableRow key={a.id}>
                  <TableCell>{a.appraisalDate}</TableCell>
                  <TableCell>{templates.get(a.templateId)?.name ?? 'Unknown template'}</TableCell>
                  <TableCell className="tabular-nums">
                    {formatAppraisalScore(a.totalScore, templates.get(a.templateId)?.scoreMax, 2)}
                  </TableCell>
                  <TableCell>
                    <Badge variant={a.status === 'APPROVED' ? 'success' : 'secondary'}>
                      {titleCase(a.status)}
                    </Badge>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </CardContent>
    </Card>
  );
}

/* ──────────────────────────────────────────── Training tab ── */

function TrainingTab({
  certifications,
  programNames,
}: {
  certifications: TrainingCertification[];
  programNames: Map<string, string>;
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Training & certifications</CardTitle>
        <CardDescription>
          Programs attended and certifications issued (Requirement 7.4).
        </CardDescription>
      </CardHeader>
      <CardContent>
        {certifications.length === 0 ? (
          <p className="text-sm text-muted-foreground">No training records yet.</p>
        ) : (
          <Table aria-label="Training certifications">
            <TableHeader>
              <TableRow>
                <TableHead>Certification</TableHead>
                <TableHead>Program</TableHead>
                <TableHead>Issued</TableHead>
                <TableHead>Expires</TableHead>
                <TableHead>Status</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {certifications.map((c) => (
                <TableRow key={c.id}>
                  <TableCell>{c.certificationName}</TableCell>
                  <TableCell>{programNames.get(c.programId) ?? 'Unknown program'}</TableCell>
                  <TableCell>{c.issuedDate}</TableCell>
                  <TableCell>{c.expiryDate ?? '—'}</TableCell>
                  <TableCell>
                    <Badge variant={c.status === 'ACTIVE' ? 'success' : 'secondary'}>
                      {titleCase(c.status)}
                    </Badge>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </CardContent>
    </Card>
  );
}

/* ──────────────────────────────────────────── Page ── */

export default async function StaffProfilePage(props: PageProps) {
  // A-batch: check before any staff read.
  if (!(await hasDashboardDomainRouteAccess('staff', '/staff'))) {
    return <RouteAccessDenied />;
  }
  const params = await props.params;
  const staffId = params.id;
  const initialTab = resolveProfileTab((await props.searchParams)?.tab);
  const taxYear = currentTaxYear();
  const [
    staff,
    assignments,
    appraisalsRaw,
    certifications,
    templates,
    programs,
    leaves,
    statutoryProfile,
    taxDeclaration,
    session,
  ] = await Promise.all([
    getStaff(staffId),
    listStaffAssignments(staffId),
    listStaffAppraisals(staffId),
    listStaffCertifications(staffId),
    listAppraisalTemplates().catch(() => []),
    listTrainingPrograms(),
    listStaffLeavesResult(),
    // PR-B6: 403 for roles without payroll access -> the tab says so.
    getStaffStatutoryProfile(staffId).catch(() => ({ ok: false as const, status: 503 })),
    getStaffTaxDeclaration(staffId, taxYear).catch(() => ({ ok: false as const, status: 503 })),
    requireSession(),
  ]);
  if (!staff) {
    notFound();
  }
  const appraisals = sortAppraisalsDesc(appraisalsRaw);
  const templateMap = new Map(
    templates.map((t) => [t.id, { name: t.name, scoreMax: t.scoreMax }] as const),
  );
  const templateScoreMax = new Map(templates.map((t) => [t.id, t.scoreMax] as const));
  const programNames = new Map(
    (programs.ok ? programs.items : []).map((p) => [p.id, p.name] as const),
  );
  // null = leave records could not be read (denied/unavailable), not "no leave".
  const leaveUsage = leaves.ok
    ? summariseLeaveUsage(leaves.items, staff.id, new Date().getUTCFullYear())
    : null;

  const labelMaps = await buildAssignmentLabelMaps(assignments);

  const fullName = `${staff.firstName} ${staff.lastName}`;
  const initials = `${staff.firstName.charAt(0)}${staff.lastName.charAt(0)}`.toUpperCase();
  const palette = avatarPalette(fullName);
  // PRC-L048: structured sources only (position + assignment records).
  const facts = deriveStaffProfileFacts(staff, assignments, labelMaps);
  const { designation, subjects, serviceYears } = facts;
  const school = facts.schools.join(', ');

  // Build sub-meta line for profile head
  const subMetaParts = [
    staff.identityNumber && (
      <span key="id" className="font-mono">
        {staff.identityNumber}
      </span>
    ),
    (designation || subjects.length > 0) && (
      <span key="desig">
        {designation}
        {subjects.length > 0 ? `, ${subjects.join(' & ')}` : ''}
      </span>
    ),
    school && <span key="school">{school}</span>,
    serviceYears !== null && serviceYears > 0 && (
      <span key="service">{serviceYears} yrs service</span>
    ),
  ].filter(Boolean);

  return (
    <section aria-labelledby="staff-profile-heading" className="space-y-6">
      {/* ── Profile head ── */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="flex items-start gap-4">
          <span
            aria-hidden="true"
            className={cn(
              'flex h-16 w-16 shrink-0 items-center justify-center rounded-full text-xl font-bold',
              palette,
            )}
          >
            {initials}
          </span>
          <div>
            <div className="flex flex-wrap items-center gap-2.5">
              <h1
                id="staff-profile-heading"
                className="text-2xl font-extrabold tracking-tight text-foreground"
              >
                {fullName}
              </h1>
              <StatusPill status={staff.status} />
            </div>
            {subMetaParts.length > 0 && (
              <p className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-sm text-muted-foreground">
                {subMetaParts.map((part, i) => (
                  <span key={i} className="flex items-center gap-1.5">
                    {i > 0 && (
                      <span aria-hidden="true" className="select-none">
                        ·
                      </span>
                    )}
                    {part}
                  </span>
                ))}
              </p>
            )}
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap gap-2">
          <Button asChild variant="outline" size="sm">
            <Link href={`/staff/${staff.id}/appraisals/new`}>
              <Award className="me-1.5 h-4 w-4" aria-hidden="true" />
              New appraisal
            </Link>
          </Button>
          <Button asChild variant="outline" size="sm">
            <Link href={`/staff/${staff.id}/assignments/new`}>
              <GitBranch className="me-1.5 h-4 w-4" aria-hidden="true" />
              New assignment
            </Link>
          </Button>
          <Button asChild size="sm">
            <Link href={`/staff/${staff.id}/edit`}>
              <Pencil className="me-1.5 h-4 w-4" aria-hidden="true" />
              Edit
            </Link>
          </Button>
        </div>
      </div>

      {/* ── Tabs ── */}
      <Tabs defaultValue={initialTab}>
        <TabsList
          aria-label="Staff information sections"
          className="rounded-none border-b border-border bg-transparent p-0"
        >
          <TabsTrigger
            value="overview"
            className="rounded-none border-b-2 border-transparent px-4 py-2.5 text-sm data-[state=active]:border-primary data-[state=active]:bg-transparent data-[state=active]:shadow-none"
          >
            Overview
          </TabsTrigger>
          <TabsTrigger
            value="assignments"
            className="rounded-none border-b-2 border-transparent px-4 py-2.5 text-sm data-[state=active]:border-primary data-[state=active]:bg-transparent data-[state=active]:shadow-none"
          >
            Assignments
            {assignments.length > 0 && (
              <span className="ms-1.5 rounded-full bg-muted px-1.5 py-0.5 text-[11px] font-semibold tabular-nums text-muted-foreground">
                {assignments.length}
              </span>
            )}
          </TabsTrigger>
          <TabsTrigger
            value="appraisals"
            className="rounded-none border-b-2 border-transparent px-4 py-2.5 text-sm data-[state=active]:border-primary data-[state=active]:bg-transparent data-[state=active]:shadow-none"
          >
            Appraisals
            {appraisals.length > 0 && (
              <span className="ms-1.5 rounded-full bg-muted px-1.5 py-0.5 text-[11px] font-semibold tabular-nums text-muted-foreground">
                {appraisals.length}
              </span>
            )}
          </TabsTrigger>
          <TabsTrigger
            value="training"
            className="rounded-none border-b-2 border-transparent px-4 py-2.5 text-sm data-[state=active]:border-primary data-[state=active]:bg-transparent data-[state=active]:shadow-none"
          >
            Training
            {certifications.length > 0 && (
              <span className="ms-1.5 rounded-full bg-muted px-1.5 py-0.5 text-[11px] font-semibold tabular-nums text-muted-foreground">
                {certifications.length}
              </span>
            )}
          </TabsTrigger>
          <TabsTrigger
            value="statutory"
            className="rounded-none border-b-2 border-transparent px-4 py-2.5 text-sm data-[state=active]:border-primary data-[state=active]:bg-transparent data-[state=active]:shadow-none"
          >
            Statutory
          </TabsTrigger>
        </TabsList>

        <TabsContent value="overview" className="pt-5">
          <OverviewTab
            staff={staff}
            assignments={assignments}
            appraisals={appraisals}
            leaveUsage={leaveUsage}
            templateScoreMax={templateScoreMax}
            labelMaps={labelMaps}
            facts={facts}
          />
        </TabsContent>

        <TabsContent value="assignments" className="space-y-4 pt-5">
          <AssignmentsTab assignments={assignments} staffId={staff.id} labelMaps={labelMaps} />
        </TabsContent>

        <TabsContent value="appraisals" className="space-y-4 pt-5">
          <AppraisalsTab appraisals={appraisals} templates={templateMap} staffId={staff.id} />
        </TabsContent>

        <TabsContent value="training" className="space-y-4 pt-5">
          <TrainingTab certifications={certifications} programNames={programNames} />
        </TabsContent>

        <TabsContent value="statutory" className="space-y-4 pt-5">
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Statutory (EPF, ESI, PT, TDS)</CardTitle>
              <CardDescription>Calculations need CA verification before use.</CardDescription>
            </CardHeader>
            <CardContent>
              {statutoryProfile.ok ? (
                <StatutoryProfileForm
                  staffId={staff.id}
                  profile={statutoryProfile.data}
                  declaration={taxDeclaration.ok ? taxDeclaration.data : null}
                  taxYear={taxYear}
                  canEdit={canEditStatutory(session.user.roles)}
                />
              ) : (
                <p className="text-sm text-muted-foreground" role="status">
                  {statutoryProfile.status === 403
                    ? 'Your role cannot view statutory payroll details.'
                    : 'Statutory details could not be loaded.'}
                </p>
              )}
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>
    </section>
  );
}

/* ──────────────────────────────────────────── helpers ── */

function titleCase(value: string): string {
  if (!value) return value;
  return value.charAt(0).toUpperCase() + value.slice(1).toLowerCase();
}
