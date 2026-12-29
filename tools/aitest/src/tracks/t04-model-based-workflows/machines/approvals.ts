/**
 * Leave and approval workflows.
 *
 * Sources:
 * - staff leave: packages/backend/staff/src/leave-service.ts (decide only pending;
 *   cancel pending or approved, PRC-M373); manual "Staff leave".
 * - student leave: packages/backend/attendance/src/ops-service.ts decideLeave
 *   (only requested).
 * - case: packages/backend/workflow/src/case-service.ts VALID_STATUS_TRANSITIONS
 *   (line 39) and "Cannot modify a closed case".
 * - engine instance: workflow-service.ts transition (definition transitions,
 *   assignee check, one approval per actor per state, requiredApprovals).
 * - scholarship: scholarship-service.ts (draft → submitted; approve/reject only
 *   submitted or under_review).
 */
import type { ApiResponse, Principal } from '../../../foundation/index.js';
import { isoDay, listOf, must, mustId, uid, type WfEnv } from '../env.js';
import type { Machine } from '../model.js';

/** Find a row by id in a paged list (newest rows are on the first pages). */
export async function findInPages<T extends { id: string }>(
  env: WfEnv,
  role: string,
  path: string,
  id: string,
  query: Record<string, string> = {},
  maxPages = 5,
): Promise<T | undefined> {
  for (let page = 1; page <= maxPages; page++) {
    const r = await env.client(role).get(path, {
      query: { ...query, page: String(page), pageSize: '100' },
    });
    if (r.status !== 200) return undefined;
    const rows = listOf<T>(r);
    const hit = rows.find((x) => x.id === id);
    if (hit) return hit;
    if (rows.length < 100) return undefined;
  }
  return undefined;
}

// ─── Staff leave ─────────────────────────────────────────────────────────────

interface StaffLeave {
  leaveId: string;
}

const HR = 'hr_officer';
const STAFF_LEAVE_SRC = 'code leave-service.ts decideLeave/cancelLeave (PRC-M373)';

export const staffLeaveMachine: Machine<StaffLeave, WfEnv> = {
  id: 'staff-leave',
  family: 'leave-approvals',
  module: 'staff',
  title: 'Staff leave request: decide (approve/reject) and cancel',
  states: ['pending', 'approved', 'rejected', 'cancelled'],
  initial: 'pending',
  tables: ['staff_leave_requests', 'staff_leave_balances'],
  async create(env) {
    const d = env.nextDay();
    const staffId = env.staffIds[d % env.staffIds.length]!;
    const leaveId = mustId(
      await env.client(HR).post('/api/v1/staff/leaves', {
        staffId,
        leaveType: 'unpaid',
        startDate: isoDay(d),
        endDate: isoDay(d + 1),
        reason: 'aitest t04',
      }),
      'staff leave',
    );
    return { leaveId };
  },
  read: async (env, e) =>
    (await findInPages<{ id: string; status: string }>(env, HR, '/api/v1/staff/leaves', e.leaveId))
      ?.status ?? 'missing',
  transitions: [
    {
      name: 'approve',
      from: ['pending'],
      to: 'approved',
      role: 'principal',
      deniedRole: 'teacher',
      source: STAFF_LEAVE_SRC,
      fire: (env, e, as) =>
        env.api.as(as).post(`/api/v1/staff/leaves/${e.leaveId}/decide`, { status: 'approved' }),
    },
    {
      name: 'reject',
      from: ['pending'],
      to: 'rejected',
      role: 'principal',
      deniedRole: 'teacher',
      source: STAFF_LEAVE_SRC,
      fire: (env, e, as) =>
        env.api.as(as).post(`/api/v1/staff/leaves/${e.leaveId}/decide`, { status: 'rejected' }),
    },
    {
      // The approver opens the leave queue. Principals and HR officers are
      // normally bound to their school (an institutions claim); the gateway
      // then scopes the list to that school.
      name: 'open-queue',
      from: ['pending', 'approved', 'rejected', 'cancelled'],
      to: {
        pending: 'pending',
        approved: 'approved',
        rejected: 'rejected',
        cancelled: 'cancelled',
      },
      role: 'principal',
      source:
        'manual Staff leave (Leave requests list; approvers are registrars, principals, school administrators); gateway institution-scope.ts',
      fire: (env, e, as) =>
        env.api
          .as({ ...as, institutions: [env.home.institutionId] })
          .get('/api/v1/staff/leaves', { query: { page: '1', pageSize: '100' } }),
    },
    {
      name: 'cancel',
      from: ['pending', 'approved'],
      to: 'cancelled',
      role: HR,
      deniedRole: 'student',
      source: STAFF_LEAVE_SRC,
      fire: (env, e, as) => env.api.as(as).post(`/api/v1/staff/leaves/${e.leaveId}/cancel`, {}),
    },
  ],
};

// ─── Student leave (attendance) ──────────────────────────────────────────────

interface StudentLeave {
  leaveId: string;
}

async function studentLeaveStatus(env: WfEnv, id: string) {
  const r = await env.client('admin').get('/api/v1/attendance/leave-requests');
  return listOf<{ id: string; status: string }>(r).find((x) => x.id === id)?.status ?? 'missing';
}

const STUDENT_LEAVE_SRC = 'code attendance ops-service.ts decideLeave (requested only, PRC-M171)';

export const studentLeaveMachine: Machine<StudentLeave, WfEnv> = {
  id: 'student-leave',
  family: 'leave-approvals',
  module: 'attendance',
  title: 'Student leave request: approve or reject',
  states: ['requested', 'approved', 'rejected'],
  initial: 'requested',
  tables: ['attendance_leave_requests'],
  async create(env) {
    const [row] = await env.q<{ student_id: string; class_id: string }>(
      `SELECT student_id::text, class_id::text FROM enrollments
        WHERE tenant_id = $1 AND status = 'ENROLLED' AND institution_id = $2
          AND academic_period_id = $3 AND class_id IS NOT NULL
        ORDER BY random() LIMIT 1`,
      [env.ctx.fixtures.tenants.S.id, env.home.institutionId, env.home.academicPeriodId],
    );
    if (!row) throw new Error('no ENROLLED home student');
    const d = env.nextDay();
    const leaveId = mustId(
      await env.client('class_teacher').post('/api/v1/attendance/leave-requests', {
        studentId: row.student_id,
        institutionId: env.home.institutionId,
        classId: row.class_id,
        academicPeriodId: env.home.academicPeriodId,
        fromDate: isoDay(d),
        toDate: isoDay(d + 1),
        reason: 'aitest t04',
      }),
      'student leave',
    );
    return { leaveId };
  },
  read: (env, e) => studentLeaveStatus(env, e.leaveId),
  transitions: [
    {
      name: 'approve',
      from: ['requested'],
      to: 'approved',
      role: 'principal',
      deniedRole: 'student',
      source: STUDENT_LEAVE_SRC,
      fire: (env, e, as) =>
        env.api.as(as).post(`/api/v1/attendance/leave-requests/${e.leaveId}/approve`, {}),
    },
    {
      name: 'reject',
      from: ['requested'],
      to: 'rejected',
      role: 'principal',
      deniedRole: 'student',
      source: STUDENT_LEAVE_SRC,
      fire: (env, e, as) =>
        env.api.as(as).post(`/api/v1/attendance/leave-requests/${e.leaveId}/reject`, {}),
    },
  ],
};

// ─── Case (disciplinary / counselling / complaint) ──────────────────────────

interface CaseEntity {
  caseId: string;
}

const CASE_SRC =
  'code case-service.ts VALID_STATUS_TRANSITIONS (line 39); a same-status write is a no-op';
const caseClient = (env: WfEnv, as: Principal) => env.api.as(as);
const setCase =
  (status: string) =>
  (env: WfEnv, e: CaseEntity, as: Principal): Promise<ApiResponse> =>
    caseClient(env, as).put(`/api/v1/workflow-engine/cases/${e.caseId}`, { status });

export const caseMachine: Machine<CaseEntity, WfEnv> = {
  id: 'case',
  family: 'leave-approvals',
  module: 'workflow',
  title: 'Case lifecycle (open → in progress → review → resolved → closed, escalation)',
  states: ['open', 'in_progress', 'pending_review', 'resolved', 'closed', 'escalated'],
  initial: 'open',
  tables: ['workflow_cases'],
  async create(env) {
    const caseId = mustId(
      await env.client('admin').post('/api/v1/workflow-engine/cases', {
        type: 'counselling',
        title: `aitest t04 case ${uid()}`,
        description: 'Synthetic case for the t04 workflow model.',
        entityType: 'student',
        entityId: `aitest-${uid()}`,
        institutionId: env.home.institutionId,
        priority: 'low',
      }),
      'case',
    );
    return { caseId };
  },
  async read(env, e) {
    const r = await env.client('admin').get(`/api/v1/workflow-engine/cases/${e.caseId}`);
    const j = r.json as { status?: string; data?: { status?: string } } | undefined;
    return r.status === 200 ? (j?.status ?? j?.data?.status ?? 'missing') : `http-${r.status}`;
  },
  transitions: [
    {
      name: 'start',
      from: ['open', 'pending_review', 'resolved', 'escalated'],
      to: 'in_progress',
      noopFrom: ['in_progress'],
      role: 'admin',
      deniedRole: 'student',
      source: CASE_SRC,
      fire: setCase('in_progress'),
    },
    {
      name: 'submit-review',
      from: ['in_progress'],
      to: 'pending_review',
      noopFrom: ['pending_review'],
      role: 'admin',
      source: CASE_SRC,
      fire: setCase('pending_review'),
    },
    {
      name: 'escalate',
      from: ['open', 'in_progress', 'pending_review'],
      to: 'escalated',
      noopFrom: ['escalated'],
      role: 'admin',
      source: CASE_SRC,
      fire: setCase('escalated'),
    },
    {
      name: 'resolve',
      from: ['pending_review'],
      to: 'resolved',
      role: 'admin',
      deniedRole: 'student',
      source: `${CASE_SRC}; resolveCase`,
      fire: (env, e, as) =>
        caseClient(env, as).post(`/api/v1/workflow-engine/cases/${e.caseId}/resolve`, {
          outcome: 'Resolved by aitest t04',
          resolvedBy: 'aitest-t04',
        }),
    },
    {
      // PRC-M460 (DR49): only a resolved case closes (its resolution is recorded first).
      name: 'close',
      from: ['resolved'],
      to: 'closed',
      noopFrom: ['closed'],
      role: 'admin',
      source: CASE_SRC,
      fire: setCase('closed'),
    },
    {
      // "Cannot modify a closed case": an edit (here the title, sent with the
      // case's current status as an edit form does) must be refused once closed.
      name: 'edit',
      from: ['open', 'in_progress', 'pending_review', 'resolved', 'escalated'],
      to: {
        open: 'open',
        in_progress: 'in_progress',
        pending_review: 'pending_review',
        resolved: 'resolved',
        escalated: 'escalated',
      },
      role: 'admin',
      source: 'code case-service.ts updateCase ("Cannot modify a closed case")',
      observe: async (env, e) => {
        const r = await env.client('admin').get(`/api/v1/workflow-engine/cases/${e.caseId}`);
        return String((r.json as { title?: string } | undefined)?.title ?? '');
      },
      fire: async (env, e, as) => {
        const r = await env.client('admin').get(`/api/v1/workflow-engine/cases/${e.caseId}`);
        const status = (r.json as { status?: string } | undefined)?.status;
        return caseClient(env, as).put(`/api/v1/workflow-engine/cases/${e.caseId}`, {
          title: `aitest t04 edited ${uid()}`,
          ...(status ? { status } : {}),
        });
      },
    },
  ],
};

// ─── Workflow engine instance: two-approver approval ────────────────────────

interface InstanceEntity {
  instanceId: string;
}

let definitionId: string | undefined;

async function approvalDefinition(env: WfEnv): Promise<string> {
  if (definitionId) return definitionId;
  definitionId = mustId(
    await env.client('admin').post('/api/v1/workflow-engine', {
      name: `aitest t04 two-approver ${uid()}`,
      entityType: 'aitest_t04_request',
      description: 'draft -> review (2 principal approvals) -> approved; reject; send back',
      states: [
        {
          id: 'draft',
          name: 'Draft',
          type: 'INITIAL',
          assigneeType: 'role',
          assigneeId: 'teacher',
        },
        {
          id: 'review',
          name: 'Review',
          type: 'INTERMEDIATE',
          assigneeType: 'role',
          assigneeId: 'principal',
        },
        {
          id: 'approved',
          name: 'Approved',
          type: 'FINAL',
          assigneeType: 'role',
          assigneeId: 'principal',
        },
        {
          id: 'rejected',
          name: 'Rejected',
          type: 'FINAL',
          assigneeType: 'role',
          assigneeId: 'principal',
        },
      ],
      transitions: [
        { id: 't-submit', fromStateId: 'draft', toStateId: 'review', action: 'submit' },
        {
          id: 't-approve',
          fromStateId: 'review',
          toStateId: 'approved',
          action: 'approve',
          requiredApprovals: 2,
        },
        { id: 't-reject', fromStateId: 'review', toStateId: 'rejected', action: 'reject' },
        { id: 't-send-back', fromStateId: 'review', toStateId: 'draft', action: 'send_back' },
      ],
    }),
    'workflow definition',
  );
  return definitionId;
}

interface InstanceBody {
  currentStateId?: string;
  status?: string;
  approvals?: Array<{ stateId: string; action: string; actorId: string }>;
}

const ENGINE_SRC =
  'code workflow-service.ts transition (definition transitions; assignee; one approval per actor per state, PRC-M490; requiredApprovals)';
const engineAction =
  (action: string) =>
  (env: WfEnv, e: InstanceEntity, as: Principal): Promise<ApiResponse> =>
    env.api.as(as).post(`/api/v1/workflow-engine/instances/${e.instanceId}/transition`, {
      action,
      comments: `aitest t04 ${action}`,
    });

export const engineInstanceMachine: Machine<InstanceEntity, WfEnv> = {
  id: 'approval-instance',
  family: 'leave-approvals',
  module: 'workflow',
  title: 'Workflow-engine approval needing two different principals; send back resets',
  states: ['draft', 'review', 'review-a', 'review-b', 'approved', 'rejected'],
  initial: 'draft',
  tables: ['workflow_instances'],
  sequences: [
    {
      name: 'resubmit-after-send-back',
      path: ['submit', 'approve-a', 'send-back', 'submit'],
      why: 'the submitter fixes the request after a send-back and submits it again',
      avoid: (history, next) => next === 'submit' && history.includes('send-back'),
    },
    {
      name: 'new-round-after-send-back',
      path: ['submit', 'approve-a', 'send-back', 'submit-other', 'approve-b'],
      why: 'after a send-back the next review round starts with no approvals, so one approval cannot complete a two-approver step',
      avoid: (history, next) => next === 'submit-other' && history.includes('send-back'),
    },
  ],
  async create(env) {
    const workflowDefinitionId = await approvalDefinition(env);
    const instanceId = mustId(
      await env.client('teacher').post('/api/v1/workflow-engine/instances', {
        workflowDefinitionId,
        entityType: 'aitest_t04_request',
        entityId: `aitest-${uid()}`,
      }),
      'workflow instance',
    );
    return { instanceId };
  },
  async read(env, e) {
    const r = await env.client('admin').get(`/api/v1/workflow-engine/instances/${e.instanceId}`);
    if (r.status !== 200) return `http-${r.status}`;
    const j = r.json as InstanceBody & { data?: InstanceBody };
    const b = j.currentStateId ? j : (j.data ?? {});
    if (b.currentStateId !== 'review') return b.currentStateId ?? 'missing';
    const approvers = new Set(
      (b.approvals ?? [])
        .filter((a) => a.stateId === 'review' && a.action === 'approve')
        .map((a) => a.actorId),
    );
    const a = approvers.has(env.as('principal', 'a').sub);
    const bb = approvers.has(env.as('principal', 'b').sub);
    return a && bb ? 'review-ab' : a ? 'review-a' : bb ? 'review-b' : 'review';
  },
  transitions: [
    {
      name: 'submit',
      from: ['draft'],
      to: 'review',
      role: 'teacher',
      deniedRole: 'student',
      source: ENGINE_SRC,
      fire: engineAction('submit'),
    },
    {
      // A second teacher (the request's co-owner) submits.
      name: 'submit-other',
      from: ['draft'],
      to: 'review',
      role: 'teacher',
      actor: 'other',
      source: ENGINE_SRC,
      fire: engineAction('submit'),
    },
    {
      name: 'approve-a',
      from: ['review', 'review-b'],
      to: { review: 'review-a', 'review-b': 'approved' },
      role: 'principal',
      actor: 'a',
      deniedRole: 'teacher',
      source: ENGINE_SRC,
      fire: engineAction('approve'),
    },
    {
      name: 'approve-b',
      from: ['review', 'review-a'],
      to: { review: 'review-b', 'review-a': 'approved' },
      role: 'principal',
      actor: 'b',
      source: ENGINE_SRC,
      fire: engineAction('approve'),
    },
    {
      name: 'reject',
      from: ['review', 'review-a', 'review-b'],
      to: 'rejected',
      role: 'principal',
      actor: 'a',
      source: ENGINE_SRC,
      fire: engineAction('reject'),
    },
    {
      // A send-back returns the request for rework; approvals given before it
      // must not count towards the next review round.
      name: 'send-back',
      from: ['review', 'review-a', 'review-b'],
      to: 'draft',
      role: 'principal',
      actor: 'b',
      source: `${ENGINE_SRC}; a new review round starts with no approvals`,
      fire: engineAction('send_back'),
    },
  ],
};

// ─── Scholarship application ────────────────────────────────────────────────

interface ScholarshipEntity {
  applicationId: string;
}

const SCH = 'scholarship_officer';
const SCH_SRC =
  'code scholarship-service.ts (finalizeDraft draft only; approve/reject submitted or under_review)';

async function newScholarship(env: WfEnv): Promise<ScholarshipEntity> {
  const api = env.client(SCH);
  const programId = mustId(
    await api.post('/api/v1/scholarships/programs', {
      name: `aitest t04 programme ${uid()}`,
      applicationStartDate: isoDay(-1),
      applicationEndDate: isoDay(60),
      totalSlots: 5,
      amountPerRecipient: 1000,
      currency: 'INR',
      disbursementFrequency: 'one_time',
      eligibility: {},
    }),
    'scholarship programme',
  );
  must(
    await api.put(`/api/v1/scholarships/programs/${programId}`, { status: 'open' }),
    'open programme',
  );
  const [row] = await env.q<{ student_id: string }>(
    `SELECT student_id::text FROM enrollments
      WHERE tenant_id = $1 AND status = 'ENROLLED' AND institution_id = $2
      ORDER BY random() LIMIT 1`,
    [env.ctx.fixtures.tenants.S.id, env.home.institutionId],
  );
  const applicationId = mustId(
    await api.post('/api/v1/scholarships/applications', {
      programId,
      applicantId: row!.student_id,
      institutionId: env.home.institutionId,
      academicRecords: [
        { institutionName: 'Aitest School', educationLevel: 'secondary', gpa: 3.5 },
      ],
      financialInfo: { familyIncome: 100000, numberOfDependents: 2 },
      documents: [],
      asDraft: true,
    }),
    'scholarship application',
  );
  return { applicationId };
}

export const scholarshipMachine: Machine<ScholarshipEntity, WfEnv> = {
  id: 'scholarship-application',
  family: 'leave-approvals',
  module: 'scholarship',
  title: 'Scholarship application: draft → submitted → approved/rejected',
  states: ['draft', 'submitted', 'approved', 'rejected'],
  initial: 'draft',
  tables: ['scholarship_applications'],
  untested: [
    {
      name: 'under_review',
      reason:
        'submitted → under_review happens only when a workflow-engine client is wired into the service (routeToWorkflow); not set on this stack',
    },
  ],
  create: newScholarship,
  async read(env, e) {
    const r = await env.client(SCH).get(`/api/v1/scholarships/applications/${e.applicationId}`);
    const j = r.json as { status?: string; data?: { status?: string } } | undefined;
    const s = j?.status ?? j?.data?.status;
    if (r.status !== 200 || !s) return `http-${r.status}`;
    return s === 'under_review' ? 'submitted' : s;
  },
  transitions: [
    {
      name: 'submit',
      from: ['draft'],
      to: 'submitted',
      role: SCH,
      deniedRole: 'teacher',
      source: SCH_SRC,
      fire: (env, e, as) =>
        env.api.as(as).post(`/api/v1/scholarships/applications/${e.applicationId}/submit`, {}),
    },
    {
      name: 'approve',
      from: ['submitted'],
      to: 'approved',
      role: SCH,
      deniedRole: 'teacher',
      source: SCH_SRC,
      fire: (env, e, as) =>
        env.api.as(as).post(`/api/v1/scholarships/applications/${e.applicationId}/approve`, {}),
    },
    {
      name: 'reject',
      from: ['submitted'],
      to: 'rejected',
      role: SCH,
      source: SCH_SRC,
      // PRC-L436 (#844): the reject body is ApplicationDecisionSchema { comment }
      // (packages/backend/scholarship/src/schemas.ts) and the comment is mandatory.
      fire: (env, e, as) =>
        env.api.as(as).post(`/api/v1/scholarships/applications/${e.applicationId}/reject`, {
          comment: 'aitest t04',
        }),
    },
    {
      // PRC-L436 (#844, scholarship-service.ts rejectApplication): a reject without a
      // comment is refused (400 "A reason is required") in every state and changes nothing.
      name: 'reject-without-comment',
      from: [],
      to: 'rejected',
      role: SCH,
      source: `${SCH_SRC}; PRC-L436 reject comment required (#844)`,
      fire: (env, e, as) =>
        env.api.as(as).post(`/api/v1/scholarships/applications/${e.applicationId}/reject`, {}),
    },
  ],
};

export const approvalMachines = [
  staffLeaveMachine,
  studentLeaveMachine,
  caseMachine,
  engineInstanceMachine,
  scholarshipMachine,
];
