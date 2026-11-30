/**
 * Examinations through the year: the tenant-zone 7-day scheduling rule at an
 * IST boundary, exam creation in the calendar's exam window, sessions (the
 * annual one on 29 February in a leap year), candidates, status changes on the
 * simulated dates, marks, publication, and the published results recomputed
 * from the entered marks and the grading scheme.
 */
import { randomUUID } from 'node:crypto';

import { addDays, hashSeed, istInstant, prng, type ExamPlan } from '../calendar.js';
import { brief, S, type World } from '../world.js';

const THRESHOLDS = [
  { grade: 'A', minScore: 80, maxScore: 100 },
  { grade: 'B', minScore: 60, maxScore: 79 },
  { grade: 'C', minScore: 40, maxScore: 59 },
  { grade: 'F', minScore: 0, maxScore: 39 },
];
const PASS = 40;

export function gradeFor(score: number): string {
  return THRESHOLDS.find((t) => score >= t.minScore && score <= t.maxScore)?.grade ?? '?';
}

/** Deterministic integer score 20..99 for (exam, student, subject). */
export function scoreFor(examKey: string, studentId: string, subject: string): number {
  return 20 + Math.floor(prng(hashSeed(`${examKey}|${studentId}|${subject}`))() * 80);
}

interface ExamState {
  id: string;
  subjects: Array<{ id: string; code: string }>;
  centerId: string;
  sessions: Array<{ date: string; id?: string }>;
}

const state = new Map<string, ExamState>();

function examBody(w: World, e: ExamPlan, startDate: string, endDate: string, code: string) {
  return {
    name: e.name,
    code,
    academicPeriodId: w.periodId,
    startDate,
    endDate,
    subjects: [
      { name: 'Mathematics', code: `AIT6M${code.slice(-5)}`, maxScore: 100 },
      { name: 'Science', code: `AIT6S${code.slice(-5)}`, maxScore: 100 },
    ],
    centers: [{ name: 'Main hall', code: 'HALL', institutionId: w.institutionId, capacity: 100 }],
    gradingSchemes: [
      { name: 'Standard', minScore: 0, maxScore: 100, passThreshold: PASS, thresholds: THRESHOLDS },
    ],
  };
}

/** createOn 00:15 IST: the 7-day rule counts from the IST date, not the UTC one. */
export async function examSevenDayRule(w: World, e: ExamPlan): Promise<void> {
  await w.at(istInstant(e.createOn, 0, 15));
  const six = addDays(e.createOn, 6);
  const seven = addDays(e.createOn, 7);
  const tag = () => `AIT6P${randomUUID().slice(0, 5).toUpperCase()}`;
  const r6 = await w
    .as('examinations_officer')
    .post('/api/v1/examinations', examBody(w, e, six, seven, tag()));
  const r7 = await w
    .as('examinations_officer')
    .post('/api/v1/examinations', examBody(w, e, seven, seven, tag()));
  w.rec.record(`ist:exam-${e.key}:7-day-rule-in-ist`, r6.status === 400 && r7.status === 201, {
    detail: `00:15 IST ${e.createOn} (UTC ${addDays(e.createOn, -1)}): start ${six} -> ${brief(r6)}; start ${seven} -> ${r7.status}`,
  });
}

export async function createExam(w: World, e: ExamPlan): Promise<void> {
  await w.at(istInstant(e.createOn, 10, 0));
  const code = `AIT6-${e.key.toUpperCase().slice(0, 4)}-${randomUUID().slice(0, 5).toUpperCase()}`;
  const body = examBody(w, e, e.startDate, e.endDate, code);
  const created = await w.as('examinations_officer').post('/api/v1/examinations', body);
  const exam = created.json as
    | {
        id?: string;
        subjects?: Array<{ id: string; code: string }>;
        centers?: Array<{ id: string }>;
      }
    | undefined;
  w.rec.record(`exam:${e.key}:created-in-window`, created.status === 201 && Boolean(exam?.id), {
    detail: `${e.startDate}..${e.endDate} -> ${brief(created)}`,
  });
  if (created.status !== 201 || !exam?.id) return;
  const st: ExamState = {
    id: exam.id,
    subjects: exam.subjects ?? [],
    centerId: exam.centers?.[0]?.id ?? '',
    sessions: [],
  };
  state.set(e.key, st);
  const failed: string[] = [];
  for (const [i, date] of e.sessionDates.entries()) {
    const subject = st.subjects[i % st.subjects.length]!;
    const r = await w.as('examinations_officer').post(`/api/v1/examinations/${st.id}/sessions`, {
      subjectId: subject.id,
      date,
      startTime: '09:30',
      endTime: '12:30',
      roomId: `HALL-${i + 1}`,
      centerId: st.centerId,
    });
    const id = (r.json as { id?: string } | undefined)?.id;
    if (r.status !== 201) failed.push(`${date}: ${brief(r)}`);
    st.sessions.push({ date, ...(id ? { id } : {}) });
  }
  const stored = await w.q<{ d: string }>(
    `SELECT to_char(session_date, 'YYYY-MM-DD') AS d FROM exam_sessions
      WHERE tenant_id = $1 AND examination_id = $2 ORDER BY 1`,
    [S, st.id],
  );
  const storedDates = stored.map((r) => r.d);
  w.rec.record(
    `exam:${e.key}:sessions-on-calendar-dates`,
    failed.length === 0 &&
      JSON.stringify(storedDates) === JSON.stringify([...e.sessionDates].sort()),
    {
      detail: `sessions ${e.sessionDates.join(', ')}; stored ${storedDates.join(', ')}${failed.length ? `; ${failed.join(' | ')}` : ''}`,
    },
  );
  if (w.plan.leapDay && e.sessionDates.includes(w.plan.leapDay)) {
    w.rec.record(
      `leap:exam-${e.key}:session-${w.plan.leapDay}`,
      storedDates.includes(w.plan.leapDay),
      {
        detail: `stored session dates ${storedDates.join(', ')}`,
      },
    );
  }
  const regFailed: string[] = [];
  for (const studentId of w.freshStudents) {
    const r = await w.as('examinations_officer').post(`/api/v1/examinations/${st.id}/candidates`, {
      studentId,
      centerId: st.centerId,
      subjectIds: st.subjects.map((s) => s.id),
    });
    if (r.status !== 201) regFailed.push(`${studentId.slice(0, 8)}: ${brief(r)}`);
  }
  const sched = await w
    .as('examinations_officer')
    .put(`/api/v1/examinations/${st.id}`, { status: 'SCHEDULED' });
  w.rec.record(
    `exam:${e.key}:candidates-and-scheduled`,
    regFailed.length === 0 && sched.status === 200,
    {
      detail: `${w.freshStudents.length - regFailed.length}/${w.freshStudents.length} candidates; SCHEDULED -> ${brief(sched)}${regFailed.length ? `; ${regFailed.join(' | ')}` : ''}`,
    },
  );
}

/** First session day, 09:00 IST: the exam starts. */
export async function startExam(w: World, e: ExamPlan): Promise<void> {
  const st = state.get(e.key);
  if (!st) return;
  await w.at(istInstant(e.sessionDates[0]!, 9, 0));
  const r = await w
    .as('examinations_officer')
    .put(`/api/v1/examinations/${st.id}`, { status: 'IN_PROGRESS' });
  w.rec.record(`exam:${e.key}:in-progress-on-first-session`, r.status === 200, {
    detail: brief(r),
  });
}

export async function publishExam(w: World, e: ExamPlan): Promise<void> {
  const st = state.get(e.key);
  if (!st) {
    w.rec.record(`exam:${e.key}:results-match-marks`, 'skip', { reason: 'exam was not created' });
    return;
  }
  await w.at(istInstant(e.publishOn, 10, 0));
  const entries = w.freshStudents.map((studentId) => ({
    studentId,
    marks: st.subjects.map((s) => ({ subjectId: s.id, score: scoreFor(e.key, studentId, s.code) })),
  }));
  const marks = await w
    .as('examinations_officer')
    .post(`/api/v1/examinations/${st.id}/results/marks`, { entries });
  const done = await w
    .as('examinations_officer')
    .put(`/api/v1/examinations/${st.id}`, { status: 'COMPLETED' });
  const pub = await w
    .as('examinations_officer')
    .post(`/api/v1/examinations/${st.id}/results/publish`, {});
  const res = await w.as('examinations_officer').get(`/api/v1/examinations/${st.id}/results`);
  w.rec.record(
    `exam:${e.key}:published`,
    marks.status < 300 && pub.status < 300 && res.status === 200,
    {
      detail: `marks -> ${brief(marks)}; COMPLETED -> ${done.status}; publish -> ${brief(pub)}; results -> ${res.status}`,
    },
  );
  // Recompute every candidate's subject score and grade from what was entered.
  const text = JSON.stringify(res.json ?? {});
  const doc = res.json as { gradeResults?: { data?: unknown[] } | unknown[] } | undefined;
  const gr = doc?.gradeResults;
  const rows = (Array.isArray(gr) ? gr : (gr?.data ?? [])) as Array<Record<string, unknown>>;
  const problems: string[] = [];
  for (const entry of entries) {
    for (const m of entry.marks) {
      const got = rows.find(
        (r) => r['studentId'] === entry.studentId && r['subjectId'] === m.subjectId,
      );
      const want = { score: m.score, grade: gradeFor(m.score), passed: m.score >= PASS };
      if (!got) {
        problems.push(`${entry.studentId.slice(0, 8)}/${m.subjectId.slice(0, 8)} missing`);
        continue;
      }
      const have = { score: got['score'], grade: got['grade'], passed: got['passed'] };
      if (JSON.stringify(have) !== JSON.stringify(want)) {
        problems.push(
          `${entry.studentId.slice(0, 8)}/${m.subjectId.slice(0, 8)}: got ${JSON.stringify(have)}, want ${JSON.stringify(want)}`,
        );
      }
    }
  }
  w.rec.record(`exam:${e.key}:results-match-marks`, rows.length > 0 && problems.length === 0, {
    detail: `${rows.length} result rows for ${entries.length} candidates x ${st.subjects.length} subjects; ${problems.slice(0, 6).join('; ') || 'all scores, grades and pass flags match'}${rows.length === 0 ? `; body ${text.slice(0, 300)}` : ''}`,
  });
}
