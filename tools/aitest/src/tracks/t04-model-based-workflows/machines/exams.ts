/**
 * Exam register → marks → publish → certificate, and gradebook moderation.
 *
 * Sources:
 * - examination: EXAMINATION_STATUS_TRANSITIONS (packages/backend/examination/src/
 *   examination-service.ts:52); candidates only in DRAFT/SCHEDULED; updates refused
 *   once COMPLETED/CANCELLED; result-publication-service.ts (publish from
 *   IN_PROGRESS/COMPLETED; marks refused when CANCELLED or published);
 *   document-generation-service.ts (admit cards SCHEDULED/IN_PROGRESS); manual
 *   "Examinations" (result certificates after results are published).
 * - grade entry: packages/backend/gradebook/src/grade-workflow.ts TRANSITIONS (line 34),
 *   gradebook-service.ts upsertGradeEntry (edits only in DRAFT/REJECTED).
 */
import type { ApiResponse, Principal } from '../../../foundation/index.js';
import { isoDay, listOf, must, mustId, S, uid, type WfEnv } from '../env.js';
import type { Machine } from '../model.js';

const EXO = 'examinations_officer';

interface ExamEntity {
  examId: string;
  subjectId: string;
  centerId: string;
  studentIds: string[];
  score: number;
}

let studentPool: string[] | undefined;
let cursor = 0;

async function nextStudent(env: WfEnv): Promise<string> {
  studentPool ??= (
    await env.q<{ id: string }>(
      `SELECT DISTINCT e.student_id::text AS id FROM enrollments e
         JOIN students s ON s.id = e.student_id AND s.deleted_at IS NULL
        WHERE e.tenant_id = $1 AND e.status = 'ENROLLED' AND e.institution_id = $2
          AND e.academic_period_id = $3 ORDER BY 1`,
      [S, env.home.institutionId, env.home.academicPeriodId],
    )
  ).map((r) => r.id);
  if (studentPool.length === 0) throw new Error('no ENROLLED home students');
  const id = studentPool[(cursor + Math.floor(Math.random() * 7)) % studentPool.length]!;
  cursor += 7;
  return id;
}

async function registerCandidate(env: WfEnv, e: ExamEntity, as: Principal) {
  const studentId = await nextStudent(env);
  const r = await env.api.as(as).post(`/api/v1/examinations/${e.examId}/candidates`, {
    studentId,
    centerId: e.centerId,
    subjectIds: [e.subjectId],
  });
  if (r.status === 201) e.studentIds.push(studentId);
  return r;
}

async function newExam(env: WfEnv): Promise<ExamEntity> {
  const api = env.client(EXO);
  const r = must(
    await api.post('/api/v1/examinations', {
      name: `aitest t04 exam ${uid()}`,
      code: `AIT4-${uid().toUpperCase()}`,
      academicPeriodId: env.home.academicPeriodId,
      startDate: isoDay(8),
      endDate: isoDay(20),
      subjects: [{ name: 'Model Mathematics', code: `AIT4${uid().toUpperCase()}`, maxScore: 100 }],
      centers: [
        { name: 'Centre A', code: 'CTR-A', institutionId: env.home.institutionId, capacity: 500 },
      ],
      gradingSchemes: [
        {
          name: 'Standard',
          minScore: 0,
          maxScore: 100,
          passThreshold: 40,
          thresholds: [
            { grade: 'A', minScore: 80, maxScore: 100 },
            { grade: 'B', minScore: 40, maxScore: 79 },
            { grade: 'F', minScore: 0, maxScore: 39 },
          ],
        },
      ],
    }),
    'exam create',
    [201],
  );
  const j = r.json as { id: string; subjects: { id: string }[]; centers: { id: string }[] };
  const e: ExamEntity = {
    examId: j.id,
    subjectId: j.subjects[0]!.id,
    centerId: j.centers[0]!.id,
    studentIds: [],
    score: 50,
  };
  must(await registerCandidate(env, e, env.as(EXO)), 'first candidate', [201]);
  // The first candidate is marked from the start, so a published exam can
  // certify them (an unmarked candidate is withheld as incomplete, PRC-H056).
  must(
    await api.post(`/api/v1/examinations/${e.examId}/results/marks`, {
      entries: [
        { studentId: e.studentIds[0], marks: [{ subjectId: e.subjectId, score: e.score }] },
      ],
    }),
    'first marks',
  );
  return e;
}

async function examState(env: WfEnv, e: ExamEntity): Promise<string> {
  const r = await env.client(EXO).get(`/api/v1/examinations/${e.examId}`);
  if (r.status !== 200) return `http-${r.status}`;
  const status = (r.json as { status?: string }).status ?? 'missing';
  if (status === 'COMPLETED') {
    const pub = await env.client(EXO).get(`/api/v1/examinations/${e.examId}/results`);
    if (pub.status === 200) return 'PUBLISHED';
  }
  return status;
}

const setExam =
  (status: string) =>
  (env: WfEnv, e: ExamEntity, as: Principal): Promise<ApiResponse> =>
    env.api.as(as).put(`/api/v1/examinations/${e.examId}`, { status });

const jobsCount = async (env: WfEnv, e: ExamEntity) => {
  const r = await env.client(EXO).get(`/api/v1/examinations/${e.examId}/documents/jobs`);
  return String(((r.json as { jobs?: unknown[] } | undefined)?.jobs ?? listOf(r)).length);
};

const generate =
  (documentType: 'admit_card' | 'result_certificate', candidateIds?: string[]) =>
  (env: WfEnv, e: ExamEntity, as: Principal) =>
    env.api.as(as).post(`/api/v1/examinations/${e.examId}/documents/generate`, {
      documentType,
      ...(candidateIds ? { candidateIds } : {}),
    });

/** Candidate id of the first (marked) student. */
async function firstCandidate(env: WfEnv, e: ExamEntity): Promise<string> {
  const r = await env.client(EXO).get(`/api/v1/examinations/${e.examId}/candidates`);
  const c = listOf<{ id: string; studentId: string }>(r).find(
    (x) => x.studentId === e.studentIds[0],
  );
  if (!c) throw new Error(`no candidate for ${String(e.studentIds[0])}: ${r.text.slice(0, 200)}`);
  return c.id;
}

const EXAM_SRC =
  'code examination-service.ts:52 EXAMINATION_STATUS_TRANSITIONS (same→same is a no-op until COMPLETED/CANCELLED)';
const ALL_LIVE = ['DRAFT', 'SCHEDULED', 'IN_PROGRESS', 'COMPLETED'] as const;
const self = (states: readonly string[]) => Object.fromEntries(states.map((s) => [s, s]));

export const examinationMachine: Machine<ExamEntity, WfEnv> = {
  id: 'examination',
  family: 'exams',
  module: 'examination',
  title: 'Examination: schedule → register → marks → publish → result certificates',
  states: ['DRAFT', 'SCHEDULED', 'IN_PROGRESS', 'COMPLETED', 'PUBLISHED', 'CANCELLED'],
  initial: 'DRAFT',
  tables: [
    'examinations',
    'examination_candidate_registrations',
    'examination_candidates',
    'examination_publications',
    'examination_document_jobs',
  ],
  untested: [
    {
      name: 'certificate-worker',
      reason:
        'the exam-document worker (queue consumer, full profile) is not run; certificates are rendered through the inline POST /documents/jobs/:jobId/process route instead',
    },
  ],
  create: newExam,
  read: examState,
  transitions: [
    {
      name: 'schedule',
      from: ['DRAFT'],
      to: 'SCHEDULED',
      noopFrom: ['SCHEDULED'],
      role: EXO,
      deniedRole: 'student',
      source: EXAM_SRC,
      fire: setExam('SCHEDULED'),
    },
    {
      name: 'start',
      from: ['SCHEDULED'],
      to: 'IN_PROGRESS',
      noopFrom: ['IN_PROGRESS'],
      role: EXO,
      source: EXAM_SRC,
      fire: setExam('IN_PROGRESS'),
    },
    {
      name: 'complete',
      from: ['IN_PROGRESS'],
      to: 'COMPLETED',
      role: EXO,
      source: `${EXAM_SRC} (no update once COMPLETED, so no replay either)`,
      fire: setExam('COMPLETED'),
    },
    {
      name: 'cancel',
      from: ['DRAFT', 'SCHEDULED', 'IN_PROGRESS'],
      to: 'CANCELLED',
      role: EXO,
      deniedRole: 'student',
      source: EXAM_SRC,
      fire: setExam('CANCELLED'),
    },
    {
      name: 'edit',
      from: ['DRAFT', 'SCHEDULED', 'IN_PROGRESS'],
      to: self(['DRAFT', 'SCHEDULED', 'IN_PROGRESS']),
      role: EXO,
      source: 'code examination-service.ts update (refused in COMPLETED/CANCELLED)',
      observe: async (env, e) =>
        String(
          (
            (await env.client(EXO).get(`/api/v1/examinations/${e.examId}`)).json as {
              name?: string;
            }
          )?.name ?? '',
        ),
      fire: (env, e, as) =>
        env.api
          .as(as)
          .put(`/api/v1/examinations/${e.examId}`, { name: `aitest t04 exam ${uid()}` }),
    },
    {
      name: 'register',
      from: ['DRAFT', 'SCHEDULED'],
      to: self(['DRAFT', 'SCHEDULED']),
      role: EXO,
      deniedRole: 'student',
      source: 'code examination-service.ts registerCandidate (DRAFT/SCHEDULED only)',
      observe: async (env, e) =>
        String(
          listOf(await env.client(EXO).get(`/api/v1/examinations/${e.examId}/candidates`)).length,
        ),
      fire: registerCandidate,
    },
    {
      name: 'record-marks',
      from: [...ALL_LIVE],
      to: self(ALL_LIVE),
      role: EXO,
      deniedRole: 'student',
      source:
        'code result-publication-service.ts recordMarks (refused when CANCELLED or published: "marks are locked"); manual Examinations > Results',
      observe: async (env, e) =>
        (await env.client(EXO).get(`/api/v1/examinations/${e.examId}/results/marks`)).text.replace(
          /"(updatedAt|createdAt|recordedAt)":"[^"]*"/g,
          '',
        ),
      fire: (env, e, as) => {
        e.score = e.score >= 90 ? 41 : e.score + 7;
        return env.api.as(as).post(`/api/v1/examinations/${e.examId}/results/marks`, {
          entries: e.studentIds.map((studentId) => ({
            studentId,
            marks: [{ subjectId: e.subjectId, score: e.score }],
          })),
        });
      },
    },
    {
      name: 'publish',
      from: ['IN_PROGRESS', 'COMPLETED'],
      to: 'PUBLISHED',
      noopFrom: ['PUBLISHED'],
      role: EXO,
      deniedRole: 'teacher',
      source:
        'code result-publication-service.ts publishResults (IN_PROGRESS or COMPLETED); manual Examinations > Results',
      fire: (env, e, as) =>
        env.api.as(as).post(`/api/v1/examinations/${e.examId}/results/publish`, {}),
    },
    {
      name: 'admit-cards',
      from: ['SCHEDULED', 'IN_PROGRESS'],
      to: self(['SCHEDULED', 'IN_PROGRESS']),
      role: EXO,
      source: 'code document-generation-service.ts (admit cards SCHEDULED or IN_PROGRESS)',
      observe: jobsCount,
      fire: generate('admit_card'),
    },
    {
      name: 'certificates',
      from: ['PUBLISHED'],
      to: 'PUBLISHED',
      role: EXO,
      deniedRole: 'student',
      source:
        'manual Examinations > Documents ("Certificates: generates result certificates; after results are published"); code requires COMPLETED',
      observe: jobsCount,
      // Generate, then render the job inline (the worker is not on core): an
      // allowed request ends with a completed certificate job.
      fire: async (env, e, as) => {
        const r = await generate('result_certificate', [await firstCandidate(env, e)])(env, e, as);
        const jobId = (r.json as { id?: string } | undefined)?.id;
        if (r.status !== 202 || !jobId) return r;
        const p = await env.api
          .as(as)
          .post(`/api/v1/examinations/${e.examId}/documents/jobs/${jobId}/process`, {});
        const status = (p.json as { status?: string } | undefined)?.status;
        return status === 'completed' ? p : { ...p, status: p.status === 200 ? 599 : p.status };
      },
    },
  ],
};

// ─── Gradebook entry moderation ─────────────────────────────────────────────

interface GradeEntity {
  entryId: string;
  sectionId: string;
  studentId: string;
  code: string;
  score: number;
}

const GRADE_SRC = 'code grade-workflow.ts:34 TRANSITIONS';
// registrar has no 'read' on 'gradebook' in the gateway registry; the tenant
// administrator holds grade.moderate.
const GRADE_MOD = 'admin';

async function newGradeEntry(env: WfEnv): Promise<GradeEntity> {
  const tt = env.client('timetable_officer');
  const sectionId = mustId(
    await tt.post('/api/v1/timetable/sections', {
      institutionId: env.home.institutionId,
      academicPeriodId: env.home.academicPeriodId,
      name: `aitest t04 marks ${uid()}`,
      capacity: 30,
    }),
    'section',
  );
  const studentId = await nextStudent(env);
  must(
    await tt.post(`/api/v1/timetable/sections/${sectionId}/enrollments`, { studentId }),
    'section enrolment',
    [201],
  );
  const code = `AIT4-${uid()}`;
  const entryId = mustId(
    await env.client('principal').put('/api/v1/gradebook/entries', {
      sectionId,
      studentId,
      assessmentCode: code,
      numericScore: 55,
    }),
    'grade entry',
  );
  return { entryId, sectionId, studentId, code, score: 55 };
}

interface GradeRow {
  id: string;
  numericScore?: number | string | null;
  workflowStatus?: string;
  status?: string;
  metadata?: { workflowStatus?: string } | null;
  lockedAt?: string | null;
  publishedAt?: string | null;
}

async function gradeRow(env: WfEnv, e: GradeEntity): Promise<GradeRow | undefined> {
  const r = await env.client('admin').get('/api/v1/gradebook/entries', {
    query: { sectionId: e.sectionId, studentId: e.studentId },
  });
  return listOf<GradeRow>(r).find((x) => x.id === e.entryId);
}

/** Workflow status as the API reports it (published/locked timestamps win, as in the UI). */
export function gradeStatusOf(row: GradeRow | undefined): string {
  if (!row) return 'missing';
  if (row.workflowStatus) return row.workflowStatus;
  if (row.publishedAt) return 'PUBLISHED';
  if (row.lockedAt) return 'LOCKED';
  return row.metadata?.workflowStatus ?? 'DRAFT';
}

const gradeAction =
  (action: string) =>
  (env: WfEnv, e: GradeEntity, as: Principal): Promise<ApiResponse> =>
    env.api.as(as).post(`/api/v1/gradebook/entries/${e.entryId}/transition`, {
      action,
      ...(action === 'reject' || action === 'reopen' ? { reason: 'aitest t04' } : {}),
    });

export const gradeEntryMachine: Machine<GradeEntity, WfEnv> = {
  id: 'grade-entry',
  family: 'exams',
  module: 'gradebook',
  title: 'Gradebook mark moderation: submit → approve → lock → publish, reject, reopen',
  states: ['DRAFT', 'SUBMITTED', 'APPROVED', 'REJECTED', 'LOCKED', 'PUBLISHED'],
  initial: 'DRAFT',
  tables: ['grade_entries'],
  create: newGradeEntry,
  read: async (env, e) => gradeStatusOf(await gradeRow(env, e)),
  transitions: [
    {
      name: 'submit',
      from: ['DRAFT', 'REJECTED'],
      to: 'SUBMITTED',
      role: 'principal',
      deniedRole: 'student',
      source: GRADE_SRC,
      fire: gradeAction('submit'),
    },
    {
      name: 'approve',
      from: ['SUBMITTED'],
      to: 'APPROVED',
      role: GRADE_MOD,
      deniedRole: 'teacher',
      source: GRADE_SRC,
      fire: gradeAction('approve'),
    },
    {
      name: 'reject',
      from: ['SUBMITTED'],
      to: 'REJECTED',
      role: GRADE_MOD,
      deniedRole: 'teacher',
      source: GRADE_SRC,
      fire: gradeAction('reject'),
    },
    {
      name: 'lock',
      from: ['APPROVED'],
      to: 'LOCKED',
      noopFrom: ['LOCKED'],
      role: GRADE_MOD,
      deniedRole: 'teacher',
      source: `${GRADE_SRC} (lock from APPROVED; LOCKED replays)`,
      fire: gradeAction('lock'),
    },
    {
      name: 'publish',
      from: ['LOCKED'],
      to: 'PUBLISHED',
      noopFrom: ['PUBLISHED'],
      role: GRADE_MOD,
      deniedRole: 'teacher',
      source: `${GRADE_SRC} (publish from LOCKED; PUBLISHED replays)`,
      fire: gradeAction('publish'),
    },
    {
      name: 'reopen',
      from: ['APPROVED', 'LOCKED', 'PUBLISHED'],
      to: 'DRAFT',
      role: GRADE_MOD,
      deniedRole: 'teacher',
      source: GRADE_SRC,
      fire: gradeAction('reopen'),
    },
    {
      name: 'edit',
      // grade-workflow.ts header: "REJECTED → DRAFT (re-edit)".
      from: ['DRAFT', 'REJECTED'],
      to: { DRAFT: 'DRAFT', REJECTED: 'DRAFT' },
      role: 'principal',
      source:
        'code gradebook-service.ts upsertGradeEntry (no edits while SUBMITTED/APPROVED/LOCKED/PUBLISHED; a rejected mark is re-edited as DRAFT)',
      observe: async (env, e) => String((await gradeRow(env, e))?.numericScore ?? ''),
      fire: (env, e, as) => {
        e.score = e.score >= 90 ? 41 : e.score + 3;
        return env.api.as(as).put('/api/v1/gradebook/entries', {
          sectionId: e.sectionId,
          studentId: e.studentId,
          assessmentCode: e.code,
          numericScore: e.score,
        });
      },
    },
  ],
};

export const examMachines = [examinationMachine, gradeEntryMachine];
