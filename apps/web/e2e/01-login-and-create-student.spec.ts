import { expect, test } from '@playwright/test';
import { signInWithGatewaySession } from './fixtures/auth';
import {
  BACKEND_READY,
  chooseOption,
  classLabel,
  deleteStudents,
  deleteTagged,
  enrollmentsOf,
  hydratedForm,
  newTag,
  placement,
  stAdmin,
  utcDate,
  waitForReact,
} from './fixtures/students-screens';
import { runAxe } from './helpers/axe';

/**
 * Critical journeys J1 (staff sign-in → dashboard) and J2 (create a student → enroll).
 *
 * PRT-T08-2: rewritten against the current screens. The session is the HS256 gateway
 * cookie (CI has no password users); the production sign-in form is covered by the T8
 * Keycloak smoke. The student and placement rows are tagged and cleaned up in `finally`.
 */
test.describe('Critical journey: sign in → dashboard → create student → enroll', () => {
  test.skip(
    !BACKEND_READY,
    'E2E_BACKEND_READY is not set; skipping live-backend e2e test. See e2e/README.md.',
  );

  test('admin lands on the dashboard, creates a student and enrolls them', async ({
    page,
    request,
  }) => {
    test.slow();
    const tag = newTag();
    const admin = stAdmin(`j2-admin-${tag}`);
    const pl = await placement(request, admin);
    const firstName = `St${tag}J`;
    let studentId = '';
    try {
      // J1: signed in, on the app shell. The landing must pass WCAG 2.1 AA (Task 56.7).
      await signInWithGatewaySession(page, admin);
      await expect(page.getByRole('main')).toBeVisible();
      await runAxe(page, { checkpointLabel: 'dashboard landing' });

      // J2: the institution directory opens the school the student will join.
      await page.goto(`/institutions?search=${encodeURIComponent(pl.source.institutionName)}`, {
        waitUntil: 'load',
      });
      await expect(page.getByRole('heading', { level: 1, name: /institutions/i })).toBeVisible();
      await page
        .getByRole('link', { name: pl.source.institutionName, exact: true })
        .first()
        .click();
      await expect(page).toHaveURL(new RegExp(`/institutions/${pl.source.institutionId}`));

      // Create the student through the form.
      await page.goto('/students/new', { waitUntil: 'load' });
      const form = await hydratedForm(page, 'student-form');
      await form.locator('#firstName').fill(firstName);
      await form.locator('#lastName').fill('Journey');
      await form.locator('#dateOfBirth').fill(utcDate(-(10 * 365 + 40)));
      await chooseOption(page, 'gender', 'Female');
      await form.getByRole('button', { name: 'Save student' }).click();
      await expect(page).toHaveURL(/\/students\/[0-9a-f-]{36}$/, { timeout: 30_000 });
      studentId = page.url().split('/').pop()!;
      await expect(page.getByTestId('student-profile-heading')).toHaveText(`${firstName} Journey`);

      // Enroll them in the seeded placement class.
      await page.getByTestId('student-enroll-cta').click();
      await expect(page).toHaveURL(new RegExp(`/students/${studentId}/enroll$`));
      const enrollForm = page.getByTestId('enroll-form');
      await waitForReact(enrollForm);
      await chooseOption(page, 'institutionId', pl.source.institutionName);
      await chooseOption(page, 'gradeId', pl.grade.name);
      await chooseOption(page, 'academicPeriodId', pl.period.name);
      await chooseOption(page, 'classId', pl.source.className);
      await page.getByTestId('enroll-submit').click();
      await expect(page).toHaveURL(new RegExp(`/students/${studentId}\\?enrolled=1$`), {
        timeout: 30_000,
      });
      await expect(page.getByTestId('student-profile-class')).toHaveText(classLabel(pl));
      const rows = await enrollmentsOf(request, admin, studentId);
      expect(rows).toEqual([
        expect.objectContaining({
          studentId,
          classId: pl.source.classId,
          academicPeriodId: pl.period.id,
          status: 'ENROLLED',
        }),
      ]);
    } finally {
      if (studentId) await deleteStudents(request, admin, [studentId]);
      await deleteTagged(request, admin, firstName);
    }
  });
});
