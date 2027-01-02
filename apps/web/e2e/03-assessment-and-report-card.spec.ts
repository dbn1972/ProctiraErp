import { expect, test } from '@playwright/test';
import { signInWithGatewaySession } from './fixtures/auth';
import {
  BACKEND_READY,
  PERIOD_A,
  asAdmin,
  chooseRadixOption,
  clickDom,
  createInstitution,
  createSection,
  createStudent,
  createSubject,
  createTeacher,
  ensureGradingBoard,
  getJson,
  goto,
  gradingBoardLive,
  hydratedForm,
  newTag,
  pickStudent,
  publishEntry,
  putEntry,
  rank,
  reportCardJobsFor,
  retireGradingBoard,
  serverAction,
  studentGrade,
  waitForReact,
  type Row,
} from './fixtures/assessments-gradebook-screens';

/**
 * Critical journey J4: grading scheme → weighted assessment items → result entry →
 * report card.
 *
 * PRT-T08-2: rewritten against the current screens. The spec seeds its own institution,
 * subject, student and section through the gateway, then creates the scheme, the items
 * and the scores through their screens, and generates the report card from the
 * gradebook. The report card draws on published gradebook grades, so the journey
 * publishes the student's computed subject score as one (seeded through the API, as
 * spec 113's read set does; spec 113 W6 covers the gradebook moderation screens).
 *
 * Report cards need a board grading scale, which has no API: the spec seeds tenant A's
 * fixed board with psql (so it needs DATABASE_URL) and soft-deletes it again when it was
 * not live before. A live scale gives grades a letter, and the portal specs 57 and 60,
 * which expect the numeric score, fail when they run later on the same database.
 *
 * Not in NIGHTLY_SPECS: the UAT nightly runs that list without database credentials, and
 * excluding this spec there would need a new not-applicable entry. Spec 113 (W1-W7) runs
 * the same screens nightly.
 */
test.describe('Critical journey: assessment entry → report card generation', () => {
  test.skip(
    !BACKEND_READY,
    'E2E_BACKEND_READY is not set; skipping live-backend e2e test. See e2e/README.md.',
  );

  test('admin can create scheme, items, enter results, and open a report card', async ({
    page,
    request,
  }) => {
    test.slow();
    const tag = newTag();
    const admin = asAdmin();
    const institution = await createInstitution(request, admin, tag);
    const subject = await createSubject(request, admin, `J4${tag}`, `J4 ${tag} Science`);
    const learner = await createStudent(request, admin, tag, 'Learner', 1);
    const teacher = await createTeacher(request, admin, tag, 'Teacher', institution.id, subject.id);
    const section = await createSection(request, admin, tag, institution.id, teacher.staffId, [
      learner.id,
    ]);
    const boardWasLive = gradingBoardLive();
    if (!boardWasLive) ensureGradingBoard();
    try {
      await signInWithGatewaySession(page, admin);

      // 1. Numeric grading scheme: A 90-100, B 75-89.99, C 0-74.99.
      const schemeName = `${rank()} J4 ${tag} Scheme`;
      await goto(page, '/assessments/schemes/new');
      const schemeForm = await hydratedForm(page, 'grading-scheme-form');
      await schemeForm.locator('#name').fill(schemeName);
      const band = (i: number, field: string) =>
        schemeForm.locator(`[id="thresholds.${i}.${field}"]`);
      await band(0, 'minScore').fill('90');
      await band(1, 'minScore').fill('75');
      await band(1, 'maxScore').fill('89.99');
      await band(2, 'maxScore').fill('74.99');
      await serverAction(page, () => schemeForm.getByTestId('grading-scheme-submit').click());
      await page.waitForURL(/\/assessments$/);

      // 2. Two weighted items for the subject: Midterm 40 % (out of 50), Final 60 % (out of 100).
      const midterm = `J4 ${tag} Midterm`;
      const final = `J4 ${tag} Final`;
      await goto(page, `/assessments/items?subjectId=${subject.id}&academicPeriodId=${PERIOD_A}`);
      const itemsForm = page.locator('form').filter({ has: page.locator('#gradingSchemeId') });
      await waitForReact(itemsForm);
      await chooseRadixOption(page, 'gradingSchemeId', `${schemeName} (numeric)`);
      const item = (i: number, field: string) => itemsForm.locator(`[id="items.${i}.${field}"]`);
      await item(0, 'name').fill(midterm);
      await item(0, 'weight').fill('40');
      await item(0, 'maxScore').fill('50');
      await itemsForm.getByRole('button', { name: 'Add item' }).click();
      await item(1, 'name').fill(final);
      await item(1, 'weight').fill('60');
      await serverAction(page, () => itemsForm.getByRole('button', { name: 'Save items' }).click());
      await expect(itemsForm.getByRole('status').filter({ hasText: 'Saved' })).toHaveText(
        'Saved 2 items (total weight 100%).',
      );

      // 3. Scores for the student: 45/50 and 80/100 → 0.9 × 40 + 0.8 × 60 = 84 → B.
      await goto(page, `/assessments/results?subjectId=${subject.id}&academicPeriodId=${PERIOD_A}`);
      const grid = page.getByRole('table', { name: 'Result entry grid' });
      const row = grid.locator('tbody tr');
      await expect(row).toHaveCount(1);
      const select = row.locator('select');
      await waitForReact(select);
      await select.selectOption(learner.id);
      await row.getByLabel(new RegExp(`^${midterm} score for `)).fill('45');
      await row.getByLabel(new RegExp(`^${final} score for `)).fill('80');
      await serverAction(page, () => page.getByRole('button', { name: 'Save scores' }).click());
      await expect(page.getByRole('status').filter({ hasText: 'Saved' })).toHaveText(
        'Saved 2 of 2 results.',
      );
      const grade = await studentGrade(request, admin, subject.id, learner.id);
      expect([grade.weightedAverage, grade.grade, grade.complete]).toEqual([84, 'B', true]);

      // 4. Publish the subject score in the gradebook, then generate the report card there.
      const entry = await putEntry(request, admin, {
        sectionId: section.id,
        studentId: learner.id,
        assessmentCode: `J4${tag}`,
        numericScore: Number(grade.weightedAverage),
      });
      await publishEntry(request, admin, entry.id);
      const gradebook = `/institutions/${institution.id}/gradebook?sectionId=${section.id}`;
      await goto(page, gradebook);
      await hydratedForm(page, 'gradebook-workflow-panel');
      const rcForm = page.locator('form').filter({ has: page.locator('#rcStudentId') });
      await waitForReact(rcForm);
      await pickStudent(rcForm, 'rcStudentId', learner);
      await serverAction(page, () =>
        rcForm.getByRole('button', { name: 'Generate report card' }).click(),
      );
      await expect(rcForm.locator('p').filter({ hasText: 'Report card queued' })).toContainText(
        `${learner.name}.`,
      );
      const jobs = await reportCardJobsFor(request, admin, learner.id);
      expect(jobs.map((j) => [j.status, (j.metadata as Row).gradeCount])).toEqual([
        ['SUCCEEDED', 1],
      ]);
      const jobId = String(jobs[0]!.id);

      // 5. The report card opens from the gradebook.
      await goto(page, gradebook);
      const link = page.getByTestId(`report-card-link-${jobId}`);
      await expect(link).toHaveCount(1);
      await clickDom(link);
      await page.waitForURL(`**/institutions/${institution.id}/gradebook/report-cards/${jobId}`);
      const card = page.getByTestId('report-card-preview');
      await expect(card).toContainText(learner.name);
      await expect(card).toContainText('1 published grade included.');
      expect(
        (await getJson(request, admin, `/gradebook/published?studentId=${learner.id}`)).data,
      ).toEqual([expect.objectContaining({ id: entry.id, numericScore: 84 })]);
    } finally {
      if (!boardWasLive) retireGradingBoard();
    }
  });
});
