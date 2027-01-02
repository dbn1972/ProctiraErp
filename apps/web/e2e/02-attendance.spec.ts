import { expect, test, type APIRequestContext } from '@playwright/test';
import { signInWithGatewaySession } from './fixtures/auth';
import {
  BACKEND_READY,
  DEMO_SCHOOL,
  GATEWAY_URL,
  apiHeaders,
  chooseOption,
  deleteStudents,
  newTag,
  reloadUntil,
  stAdmin,
  type Persona,
} from './fixtures/students-screens';
import { postCreated } from './fixtures/hostel-screens';
import { ensureSharedAcademicYear, unusedGradeOrder } from './fixtures/test-data';

/**
 * Critical journey J3: mark a class's attendance → the class report shows the rate.
 *
 * PRT-T08-2: rewritten against the current screens. The spec seeds its own class of five
 * enrolled students in the E2E Demo School (the session tenant had none), marks three
 * Present and two Absent on /attendance, then runs the class report on
 * /attendance/reports: 3 of 5 = 60.00 %.
 */

/** Most recent weekday at least `daysBack` days ago (UTC). */
function weekdayIso(daysBack: number): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - daysBack);
  while (d.getUTCDay() === 0 || d.getUTCDay() === 6) d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

interface ClassOfFive {
  periodId: string;
  classId: string;
  className: string;
  students: Array<{ id: string; name: string }>;
}

async function seedClassOfFive(
  request: APIRequestContext,
  admin: Persona,
  tag: string,
): Promise<ClassOfFive> {
  const headers = apiHeaders(admin);
  const period = await ensureSharedAcademicYear(request, GATEWAY_URL, headers);
  const grade = await postCreated(request, admin, '/grades', {
    name: `J3-${tag}`,
    code: `J${tag.slice(0, 5)}`,
    order: await unusedGradeOrder(request, GATEWAY_URL, headers),
  });
  const className = `J3 ${tag}`;
  const klass = await postCreated(request, admin, '/classes', {
    institutionId: DEMO_SCHOOL.id,
    gradeId: grade.id,
    academicPeriodId: period.id,
    name: className,
    capacity: 30,
  });
  const students: ClassOfFive['students'] = [];
  for (let i = 1; i <= 5; i += 1) {
    const s = await postCreated(request, admin, '/students', {
      firstName: `St${tag}`,
      lastName: `Roll ${i}`,
      dateOfBirth: '2011-04-12',
      gender: i % 2 ? 'female' : 'male',
    });
    await postCreated(request, admin, '/enrollments', {
      studentId: s.id,
      institutionId: DEMO_SCHOOL.id,
      gradeId: grade.id,
      classId: klass.id,
      academicPeriodId: period.id,
      enrolledAt: weekdayIso(10),
    });
    students.push({ id: s.id, name: `St${tag} Roll ${i}` });
  }
  return { periodId: String(period.id), classId: klass.id, className, students };
}

test.describe('Critical journey: attendance marking → percentage verification', () => {
  test.skip(
    !BACKEND_READY,
    'E2E_BACKEND_READY is not set; skipping live-backend e2e test. See e2e/README.md.',
  );

  test('marking 3 present and 2 absent yields a 60% attendance rate report', async ({
    page,
    request,
  }) => {
    test.slow();
    const tag = newTag();
    const admin = stAdmin(`j3-admin-${tag}`);
    const fx = await seedClassOfFive(request, admin, tag);
    const date = weekdayIso(1);
    try {
      await signInWithGatewaySession(page, admin);
      await page.goto(
        `/attendance?institutionId=${DEMO_SCHOOL.id}&classId=${fx.classId}&academicPeriodId=${fx.periodId}&date=${date}`,
        { waitUntil: 'load' },
      );
      const form = page.getByTestId('attendance-marking-form');
      await expect(async () => {
        await expect(form).toHaveCount(1, { timeout: 2_000 });
        await expect(form).toHaveAttribute('data-hydrated', 'true', { timeout: 2_000 });
      }).toPass({ timeout: 30_000 });
      const roster = page.getByRole('table', { name: 'Attendance roster' });
      await expect(roster.locator('tbody tr')).toHaveCount(5, { timeout: 15_000 });

      for (const [i, s] of fx.students.entries()) {
        const status = i < 3 ? 'Present' : 'Absent';
        const toggle = page.getByRole('group', { name: `Attendance status for ${s.name}` });
        await toggle.getByRole('button', { name: status }).click();
        await expect(toggle.getByRole('button', { name: status })).toHaveAttribute(
          'aria-pressed',
          'true',
        );
      }
      await page.getByTestId('attendance-marking-submit').click();
      await expect(page.getByTestId('attendance-marking-success')).toBeVisible({
        timeout: 20_000,
      });

      // The class report over the default range (the last 30 days) shows 3 of 5.
      await page.goto('/attendance/reports', { waitUntil: 'load' });
      await expect(
        page.getByRole('heading', { level: 1, name: 'Attendance analytics' }),
      ).toBeVisible();
      await reloadUntil(page, async () => {
        await chooseOption(page, 'scope', 'Class');
        await chooseOption(page, 'institutionId', DEMO_SCHOOL.name);
        await chooseOption(page, 'classId', fx.className);
      });
      await page.getByRole('button', { name: 'Run report' }).click();
      const result = page.getByRole('status').filter({ hasText: 'attendance ·' });
      await expect(result).toContainText('60.00%', { timeout: 20_000 });
      await expect(result).toContainText('40.00% absence');
    } finally {
      await deleteStudents(
        request,
        admin,
        fx.students.map((s) => s.id),
      );
    }
  });
});
