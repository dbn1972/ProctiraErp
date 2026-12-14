/**
 * PRC-M301 — live proof of lms_quiz_attempt_starts (db/sql/374) under the runtime role.
 *
 * Before 374 the table does not exist (RED: starting a timed quiz fails, so it can
 * never be submitted). After: five concurrent starts store one row and all return
 * it; a timed quiz submits inside the limit and is refused past it; another tenant
 * cannot see the start; a start for a student of another tenant is refused by the
 * tenant-composite student FK.
 */
import { randomUUID } from 'node:crypto';
import { withPgTenant } from '@proctira/database';
import { ensurePgTestStudent, ensurePgTestTenant } from '@proctira/database/test-fixtures';
import { describe, expect, it } from 'vitest';
import { isPgLmsEnabled } from './create-lms-repository.js';
import { LmsService, QUIZ_TIME_LIMIT_GRACE_MS } from './lms-service.js';
import { getSharedLmsPool, PgLmsRepository } from './pg-lms-repository.js';

if (
  !isPgLmsEnabled() &&
  (process.env['CI'] === 'true' || process.env['REQUIRE_LIVE_TESTS'] === '1')
) {
  throw new Error('lms-quiz-attempt-starts.live.test requires DATABASE_URL (no silent skip)');
}

describe.skipIf(!isPgLmsEnabled())('lms_quiz_attempt_starts (live, PRC-M301)', () => {
  const pool = getSharedLmsPool()!;
  const repo = new PgLmsRepository(pool);
  const svc = new LmsService(repo);
  const tenant = randomUUID();
  const school = randomUUID();
  const teacher = { userId: randomUUID(), roles: ['teacher'], institutions: [school] };
  const learner = (id: string) => ({ userId: id, roles: ['student'], institutions: [school] });
  const T0 = new Date();

  async function timedQuiz() {
    await ensurePgTestTenant(pool, tenant);
    return svc.createAssignment(
      tenant,
      {
        scope: 'school',
        institutionId: school,
        kind: 'quiz',
        title: `Timed ${randomUUID().slice(0, 6)}`,
        subject: 'Maths',
        publish: true,
        timeLimitMinutes: 10,
        questions: [{ prompt: 'Q1', options: ['A', 'B'], correctOptionIndex: 0 }],
      },
      teacher,
    );
  }

  it('runs as the runtime role', async () => {
    const { rows } = await pool.query('SELECT current_user AS u');
    expect((rows[0] as { u: string }).u).toBe('proctira_app');
  });

  it('five concurrent starts store one row and all return it', async () => {
    const quiz = await timedQuiz();
    const studentId = randomUUID();
    await ensurePgTestStudent(pool, tenant, studentId);
    const starts = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        svc.startQuizAttempt(
          tenant,
          quiz.id,
          { studentId },
          learner(studentId),
          new Date(T0.getTime() + i * 1000),
        ),
      ),
    );
    expect(new Set(starts.map((s) => s.id)).size).toBe(1);
    const { rows } = await withPgTenant(pool, tenant, (client) =>
      client.query(
        `SELECT count(*)::int AS n FROM lms_quiz_attempt_starts
          WHERE assignment_id = $1 AND student_id = $2`,
        [quiz.id, studentId],
      ),
    );
    expect((rows[0] as { n: number }).n).toBe(1);
  });

  it('a timed quiz submits inside the limit and is refused past it', async () => {
    const quiz = await timedQuiz();
    const onTime = randomUUID();
    const late = randomUUID();
    await ensurePgTestStudent(pool, tenant, onTime);
    await ensurePgTestStudent(pool, tenant, late);
    const answers = quiz.questions.map((q) => ({ questionId: q.id, selectedOptionIndex: 0 }));
    await svc.startQuizAttempt(tenant, quiz.id, { studentId: onTime }, learner(onTime), T0);
    await svc.startQuizAttempt(tenant, quiz.id, { studentId: late }, learner(late), T0);
    const pastLimit = new Date(T0.getTime() + 10 * 60_000 + QUIZ_TIME_LIMIT_GRACE_MS + 1);
    await expect(
      svc.submit(tenant, quiz.id, { studentId: onTime, answers }, learner(onTime), T0),
    ).resolves.toMatchObject({ status: 'graded' });
    await expect(
      svc.submit(tenant, quiz.id, { studentId: late, answers }, learner(late), pastLimit),
    ).rejects.toThrow(/time limit/i);
  });

  it('another tenant cannot see a start', async () => {
    const quiz = await timedQuiz();
    const studentId = randomUUID();
    await ensurePgTestStudent(pool, tenant, studentId);
    await svc.startQuizAttempt(tenant, quiz.id, { studentId }, learner(studentId), T0);
    const other = randomUUID();
    await ensurePgTestTenant(pool, other);
    expect(await repo.findQuizAttemptStart(other, quiz.id, studentId)).toBeNull();
    expect(await repo.findQuizAttemptStart(tenant, quiz.id, studentId)).not.toBeNull();
  });

  it('a start for a student of another tenant is refused (tenant-composite FK)', async () => {
    const quiz = await timedQuiz();
    const foreignTenant = randomUUID();
    const foreignStudent = randomUUID();
    await ensurePgTestStudent(pool, foreignTenant, foreignStudent);
    await expect(
      repo.startQuizAttempt({
        id: randomUUID(),
        tenantId: tenant,
        assignmentId: quiz.id,
        studentId: foreignStudent,
        institutionId: school,
        startedAt: T0,
        deadlineAt: new Date(T0.getTime() + 60_000),
      }),
    ).rejects.toMatchObject({ code: '23503' });
  });
});
