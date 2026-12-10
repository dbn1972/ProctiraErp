/**
 * PRC-L132: PAL practice attempts are bound to server-issued items.
 *
 * Failing-first: on base a learner posted { skillId, correct: true } and mastery
 * moved, as often as they liked; there was no issued item and no server-side
 * grading. With the fix a learner must answer an item the server issued (graded
 * on the server, consumed once, expiring), issuing is rate limited, and only
 * staff may record an observed { skillId, correct } attempt.
 */
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { InMemoryLmsRepository } from './in-memory-repository.js';
import {
  LmsService,
  PAL_PRACTICE_ITEM_TTL_MS,
  PAL_PRACTICE_ITEMS_PER_HOUR,
} from './lms-service.js';

const TENANT = randomUUID();
const SCHOOL = randomUUID();
const teacher = { userId: randomUUID(), roles: ['teacher'], institutions: [SCHOOL] };
const T0 = new Date('2026-12-10T09:00:00Z');
const learner = (id: string) => ({ userId: id, roles: ['student'], institutions: [SCHOOL] });

async function setup() {
  const repo = new InMemoryLmsRepository();
  const svc = new LmsService(repo);
  const skill = await svc.createSkill(
    TENANT,
    { scope: 'school', institutionId: SCHOOL, code: 'FRAC', name: 'Fractions', subject: 'Maths' },
    teacher,
  );
  await svc.createBankQuestion(
    TENANT,
    {
      scope: 'school',
      institutionId: SCHOOL,
      subject: 'Maths',
      questionType: 'mcq',
      prompt: '1/2 + 1/4 = ?',
      payload: {
        options: ['1/6', '3/4'],
        correctOptionIndex: 1,
        explanation: 'Common denominator',
      },
      skillId: skill.id,
    },
    teacher,
  );
  return { repo, svc, skill, studentId: randomUUID() };
}

describe('PRC-L132 practice attempts are server-issued and server-graded', () => {
  it('a learner cannot self-report { skillId, correct }', async () => {
    const { repo, svc, skill, studentId } = await setup();
    await expect(
      svc.recordAttempt(
        TENANT,
        studentId,
        { skillId: skill.id, correct: true },
        learner(studentId),
        T0,
      ),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(await repo.findMastery(TENANT, studentId, skill.id)).toBeNull();
  });

  it('an issued item hides the answer key; a correct answer is graded on the server, once', async () => {
    const { repo, svc, skill, studentId } = await setup();
    const item = await svc.issuePracticeItem(
      TENANT,
      studentId,
      { skillId: skill.id },
      learner(studentId),
      T0,
    );
    const shown = JSON.stringify(item.question);
    expect(shown).not.toContain('correctOptionIndex');
    expect(shown).not.toContain('Common denominator');
    expect(item.question.options).toEqual(['1/6', '3/4']);

    const later = new Date(T0.getTime() + 20_000);
    const mastery = await svc.recordAttempt(
      TENANT,
      studentId,
      { itemId: item.id, answer: { selectedOptionIndex: 1 } },
      learner(studentId),
      later,
    );
    expect(mastery.streak).toBe(1);
    const [attempt] = (await repo.listAttempts(TENANT, studentId, { page: 1, pageSize: 10 })).data;
    expect(attempt).toMatchObject({
      correct: true,
      source: 'practice',
      sourceId: item.id,
      responseTimeMs: 20_000,
    });
    await expect(
      svc.recordAttempt(
        TENANT,
        studentId,
        { itemId: item.id, answer: { selectedOptionIndex: 1 } },
        learner(studentId),
        later,
      ),
    ).rejects.toMatchObject({ statusCode: 409 });
  });

  it('a wrong answer records an incorrect attempt', async () => {
    const { repo, svc, skill, studentId } = await setup();
    const item = await svc.issuePracticeItem(
      TENANT,
      studentId,
      { skillId: skill.id },
      learner(studentId),
      T0,
    );
    await svc.recordAttempt(
      TENANT,
      studentId,
      { itemId: item.id, answer: { selectedOptionIndex: 0 } },
      learner(studentId),
      T0,
    );
    const [attempt] = (await repo.listAttempts(TENANT, studentId, { page: 1, pageSize: 10 })).data;
    expect(attempt?.correct).toBe(false);
  });

  it("another student's item is not found; an expired item is refused", async () => {
    const { svc, skill, studentId } = await setup();
    const item = await svc.issuePracticeItem(
      TENANT,
      studentId,
      { skillId: skill.id },
      learner(studentId),
      T0,
    );
    const other = randomUUID();
    await expect(
      svc.recordAttempt(
        TENANT,
        other,
        { itemId: item.id, answer: { selectedOptionIndex: 1 } },
        learner(other),
        T0,
      ),
    ).rejects.toMatchObject({ statusCode: 404 });
    await expect(
      svc.recordAttempt(
        TENANT,
        studentId,
        { itemId: item.id, answer: { selectedOptionIndex: 1 } },
        learner(studentId),
        new Date(T0.getTime() + PAL_PRACTICE_ITEM_TTL_MS + 1),
      ),
    ).rejects.toThrow(/expired/i);
  });

  it('issuing is rate limited per student per hour', async () => {
    const { svc, skill, studentId } = await setup();
    for (let i = 0; i < PAL_PRACTICE_ITEMS_PER_HOUR; i += 1) {
      await svc.issuePracticeItem(TENANT, studentId, { skillId: skill.id }, learner(studentId), T0);
    }
    await expect(
      svc.issuePracticeItem(TENANT, studentId, { skillId: skill.id }, learner(studentId), T0),
    ).rejects.toMatchObject({ statusCode: 429 });
    // The window rolls: an hour later issuing works again.
    await expect(
      svc.issuePracticeItem(
        TENANT,
        studentId,
        { skillId: skill.id },
        learner(studentId),
        new Date(T0.getTime() + 60 * 60_000 + 1),
      ),
    ).resolves.toBeTruthy();
  });

  it('staff can still record an observed attempt', async () => {
    const { svc, skill, studentId } = await setup();
    const mastery = await svc.recordAttempt(
      TENANT,
      studentId,
      { skillId: skill.id, correct: true },
      teacher,
      T0,
    );
    expect(mastery.streak).toBe(1);
  });
});
