/**
 * PRC-M301: quiz time limits are enforced from a server-recorded start, and an
 * essay-pending quiz's partial score uses the same scale as every other score.
 *
 * Failing-first: on base timeLimitMinutes was stored but never checked (a timed
 * quiz submitted hours later, or never started, was accepted), there was no
 * start endpoint, and an essay-pending submission stored raw question points
 * while a fully objective one and the rubric total did not.
 */
import { randomUUID } from 'node:crypto';
import { BusinessRuleError } from '@proctira/common';
import { describe, expect, it } from 'vitest';
import { InMemoryLmsRepository } from './in-memory-repository.js';
import { LmsService, QUIZ_TIME_LIMIT_GRACE_MS } from './lms-service.js';

const TENANT = randomUUID();
const SCHOOL = randomUUID();
const teacher = { userId: randomUUID(), roles: ['teacher'], institutions: [SCHOOL] };
const T0 = new Date('2026-12-10T09:00:00Z');

function student(id: string) {
  return { userId: id, roles: ['student'], institutions: [SCHOOL] };
}

async function quiz(
  svc: LmsService,
  extra: { timeLimitMinutes?: number; maxScore?: number; essay?: boolean } = {},
) {
  return svc.createAssignment(
    TENANT,
    {
      scope: 'school',
      institutionId: SCHOOL,
      kind: 'quiz',
      title: 'Timed quiz',
      subject: 'Maths',
      publish: true,
      ...(extra.timeLimitMinutes ? { timeLimitMinutes: extra.timeLimitMinutes } : {}),
      ...(extra.maxScore ? { maxScore: extra.maxScore } : {}),
      questions: [
        { prompt: 'Q1', options: ['A', 'B'], correctOptionIndex: 0, points: 1 },
        { prompt: 'Q2', options: ['A', 'B'], correctOptionIndex: 1, points: 1 },
        ...(extra.essay ? [{ prompt: 'Explain', questionType: 'essay' as const, points: 2 }] : []),
      ],
    },
    teacher,
  );
}

function answers(q: Awaited<ReturnType<typeof quiz>>) {
  return q.questions
    .filter((x) => x.questionType !== 'essay')
    .map((x, i) => ({ questionId: x.id, selectedOptionIndex: i === 0 ? 0 : 1 }));
}

describe('PRC-M301 quiz time limit', () => {
  it('a timed quiz cannot be submitted without a recorded start', async () => {
    const svc = new LmsService(new InMemoryLmsRepository());
    const q = await quiz(svc, { timeLimitMinutes: 10 });
    const id = randomUUID();
    await expect(
      svc.submit(TENANT, q.id, { studentId: id, answers: answers(q) }, student(id), T0),
    ).rejects.toBeInstanceOf(BusinessRuleError);
  });

  it('within the limit (plus grace) the submission is accepted; after it, refused', async () => {
    const svc = new LmsService(new InMemoryLmsRepository());
    const q = await quiz(svc, { timeLimitMinutes: 10 });
    const onTime = randomUUID();
    const late = randomUUID();
    const start = await svc.startQuizAttempt(
      TENANT,
      q.id,
      { studentId: onTime },
      student(onTime),
      T0,
    );
    expect(start.deadlineAt?.toISOString()).toBe('2026-12-10T09:10:00.000Z');
    await svc.startQuizAttempt(TENANT, q.id, { studentId: late }, student(late), T0);

    const lastMoment = new Date(T0.getTime() + 10 * 60_000 + QUIZ_TIME_LIMIT_GRACE_MS);
    await expect(
      svc.submit(
        TENANT,
        q.id,
        { studentId: onTime, answers: answers(q) },
        student(onTime),
        lastMoment,
      ),
    ).resolves.toMatchObject({ status: 'graded' });
    await expect(
      svc.submit(
        TENANT,
        q.id,
        { studentId: late, answers: answers(q) },
        student(late),
        new Date(lastMoment.getTime() + 1),
      ),
    ).rejects.toThrow(/time limit/i);
  });

  it('starting again keeps the first start (the clock cannot be reset)', async () => {
    const svc = new LmsService(new InMemoryLmsRepository());
    const q = await quiz(svc, { timeLimitMinutes: 5 });
    const id = randomUUID();
    const first = await svc.startQuizAttempt(TENANT, q.id, { studentId: id }, student(id), T0);
    const again = await svc.startQuizAttempt(
      TENANT,
      q.id,
      { studentId: id },
      student(id),
      new Date(T0.getTime() + 30 * 60_000),
    );
    expect(again.id).toBe(first.id);
    expect(again.startedAt.toISOString()).toBe(T0.toISOString());
  });

  it('a learner cannot start an attempt for another student', async () => {
    const svc = new LmsService(new InMemoryLmsRepository());
    const q = await quiz(svc, { timeLimitMinutes: 5 });
    await expect(
      svc.startQuizAttempt(TENANT, q.id, { studentId: randomUUID() }, student(randomUUID()), T0),
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  it('an untimed quiz still submits without a start', async () => {
    const svc = new LmsService(new InMemoryLmsRepository());
    const q = await quiz(svc);
    const id = randomUUID();
    await expect(
      svc.submit(TENANT, q.id, { studentId: id, answers: answers(q) }, student(id), T0),
    ).resolves.toMatchObject({ status: 'graded' });
  });
});

describe('PRC-M301 essay-pending scaling', () => {
  it('the partial score of an essay-pending quiz is on the assignment scale', async () => {
    const svc = new LmsService(new InMemoryLmsRepository());
    // Questions carry 4 points (1 + 1 + essay 2); the assignment is out of 20.
    const q = await quiz(svc, { essay: true, maxScore: 20 });
    const id = randomUUID();
    const saved = await svc.submit(
      TENANT,
      q.id,
      { studentId: id, answers: answers(q) },
      student(id),
      T0,
    );
    expect(saved.status).toBe('submitted');
    // 2 of 4 question points = 10 of 20, not the raw 2.
    expect(saved.score).toBe(10);
  });
});
