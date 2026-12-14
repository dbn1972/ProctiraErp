/**
 * PRC-L132 — live proof of lms_practice_items (db/sql/375) under the runtime role.
 *
 * Before 375 the table does not exist (RED: issuing fails, so a learner cannot
 * practise at all once self-report is refused). After: an issued item is answered
 * exactly once even by five concurrent requests (one mastery attempt); the hourly
 * issue count is read from Postgres; another tenant cannot see the item; an item
 * for a student of another tenant is refused by the tenant-composite FK.
 */
import { randomUUID } from 'node:crypto';
import { ensurePgTestStudent, ensurePgTestTenant } from '@proctira/database/test-fixtures';
import { describe, expect, it } from 'vitest';
import { isPgLmsEnabled } from './create-lms-repository.js';
import { LmsService } from './lms-service.js';
import { getSharedLmsPool, PgLmsRepository } from './pg-lms-repository.js';

if (
  !isPgLmsEnabled() &&
  (process.env['CI'] === 'true' || process.env['REQUIRE_LIVE_TESTS'] === '1')
) {
  throw new Error('lms-practice-items.live.test requires DATABASE_URL (no silent skip)');
}

describe.skipIf(!isPgLmsEnabled())('lms_practice_items (live, PRC-L132)', () => {
  const pool = getSharedLmsPool()!;
  const repo = new PgLmsRepository(pool);
  const svc = new LmsService(repo);
  const tenant = randomUUID();
  const school = randomUUID();
  const teacher = { userId: randomUUID(), roles: ['teacher'], institutions: [school] };
  const learner = (id: string) => ({ userId: id, roles: ['student'], institutions: [school] });

  async function skillWithQuestion() {
    await ensurePgTestTenant(pool, tenant);
    const skill = await svc.createSkill(
      tenant,
      {
        scope: 'school',
        institutionId: school,
        code: `L132-${randomUUID().slice(0, 8)}`,
        name: 'Fractions',
        subject: 'Maths',
      },
      teacher,
    );
    await svc.createBankQuestion(
      tenant,
      {
        scope: 'school',
        institutionId: school,
        subject: 'Maths',
        questionType: 'mcq',
        prompt: '1/2 + 1/4 = ?',
        payload: { options: ['1/6', '3/4'], correctOptionIndex: 1 },
        skillId: skill.id,
      },
      teacher,
    );
    return skill;
  }

  it('runs as the runtime role', async () => {
    const { rows } = await pool.query('SELECT current_user AS u');
    expect((rows[0] as { u: string }).u).toBe('proctira_app');
  });

  it('five concurrent answers to one item: exactly one counts', async () => {
    const skill = await skillWithQuestion();
    const studentId = randomUUID();
    await ensurePgTestStudent(pool, tenant, studentId);
    const item = await svc.issuePracticeItem(
      tenant,
      studentId,
      { skillId: skill.id },
      learner(studentId),
    );
    expect(JSON.stringify(item.question)).not.toContain('correctOptionIndex');
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () =>
        svc.recordAttempt(
          tenant,
          studentId,
          { itemId: item.id, answer: { selectedOptionIndex: 1 } },
          learner(studentId),
        ),
      ),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const attempts = await repo.listAttempts(tenant, studentId, { page: 1, pageSize: 20 });
    expect(attempts.data).toHaveLength(1);
    expect(attempts.data[0]).toMatchObject({ correct: true, sourceId: item.id });
    expect(await repo.findPracticeItem(tenant, item.id)).toMatchObject({ correct: true });
  });

  it('the hourly issue count comes from Postgres', async () => {
    const skill = await skillWithQuestion();
    const studentId = randomUUID();
    await ensurePgTestStudent(pool, tenant, studentId);
    const since = new Date(Date.now() - 1000);
    await svc.issuePracticeItem(tenant, studentId, { skillId: skill.id }, learner(studentId));
    await svc.issuePracticeItem(tenant, studentId, { skillId: skill.id }, learner(studentId));
    expect(await repo.countPracticeItemsIssuedSince(tenant, studentId, since)).toBe(2);
  });

  it('another tenant cannot see an issued item', async () => {
    const skill = await skillWithQuestion();
    const studentId = randomUUID();
    await ensurePgTestStudent(pool, tenant, studentId);
    const item = await svc.issuePracticeItem(
      tenant,
      studentId,
      { skillId: skill.id },
      learner(studentId),
    );
    const other = randomUUID();
    await ensurePgTestTenant(pool, other);
    expect(await repo.findPracticeItem(other, item.id)).toBeNull();
  });

  it('an item for a student of another tenant is refused (tenant-composite FK)', async () => {
    const skill = await skillWithQuestion();
    const [bank] = await repo.listPracticeQuestionsForSkill(tenant, skill.id);
    const foreignTenant = randomUUID();
    const foreignStudent = randomUUID();
    await ensurePgTestStudent(pool, foreignTenant, foreignStudent);
    const now = new Date();
    await expect(
      repo.issuePracticeItem({
        id: randomUUID(),
        tenantId: tenant,
        studentId: foreignStudent,
        skillId: skill.id,
        bankQuestionId: bank!.id,
        institutionId: school,
        issuedAt: now,
        expiresAt: new Date(now.getTime() + 60_000),
        answeredAt: null,
        correct: null,
      }),
    ).rejects.toMatchObject({ code: '23503' });
  });
});
