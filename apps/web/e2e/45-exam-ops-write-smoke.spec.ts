/**
 * Examination ops — invigilators, seating, double entry, re-evaluation (Wave 9 / G-908).
 *
 * Ungated: the list page renders with a heading.
 * Gated (E2E_BACKEND_READY): allocate → clash rejected → double-entry variance
 * → moderator resolve → re-evaluation request → complete; tenant B isolation.
 */
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';

import { createSignedJwt, setupGatewayTenantSession } from './fixtures/fake-session';
import { ensureSharedAcademicYear, unusedGradeOrder } from './fixtures/test-data';

const BACKEND_READY = !!process.env.E2E_BACKEND_READY;
const GATEWAY_URL =
  process.env.E2E_GATEWAY_URL ?? process.env.NEXT_PUBLIC_GATEWAY_URL ?? 'http://127.0.0.1:3000';
const TENANT_A = '00000000-0000-4000-8000-000000000001';
const TENANT_B = '00000000-0000-4000-8000-0000000000bb';
const INSTITUTION_A = 'a2e96cd1-0232-4cce-97e2-00ebbfb9a374';
/** Run-unique room: the room clash check is tenant-wide, so leftover sessions from earlier runs must not collide. */
const ROOM = `HALL-${Date.now().toString(36).toUpperCase()}`;

function headers(tenantId = TENANT_A, sub = 'e2e-admin') {
  const token = createSignedJwt({
    sub,
    email: `${sub}@tenant-a.test`,
    displayName: 'E2E Admin',
    tenantId,
    roles: [{ roleId: 'admin', roleName: 'SUPER_ADMIN', areaId: null }],
    institutions: [],
  });
  return {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    'X-Tenant-ID': tenantId,
  };
}

function isoDate(daysFromNow: number): string {
  const d = new Date();
  d.setDate(d.getDate() + daysFromNow);
  return d.toISOString().slice(0, 10);
}

async function postOk(
  request: APIRequestContext,
  path: string,
  data: unknown,
  expected: number,
  tenantId = TENANT_A,
  sub = 'e2e-admin',
) {
  const res = await request.post(`${GATEWAY_URL}/api/v1${path}`, {
    headers: headers(tenantId, sub),
    data,
  });
  expect(res.status(), `${path}: ${await res.text()}`).toBe(expected);
  return res.json();
}

interface ExamFixture {
  examId: string;
  studentId: string;
  subjectId: string;
  centerId: string;
  candidateId: string;
}

async function buildExam(request: APIRequestContext): Promise<ExamFixture> {
  const stamp = Date.now().toString(36);
  // PRC-L122: academic years are overlap-checked per tenant, so every spec
  // sharing TENANT_A reuses one "current year" instead of each creating its
  // own now-centered window (see ensureSharedAcademicYear's doc comment).
  const period = await ensureSharedAcademicYear(request, GATEWAY_URL, headers());
  const grade = await postOk(
    request,
    '/grades',
    {
      name: `Ops Grade ${stamp}`,
      code: `OG${stamp.slice(-4).toUpperCase()}`,
      order: await unusedGradeOrder(request, GATEWAY_URL, headers()),
    },
    201,
  );
  const klass = await postOk(
    request,
    '/classes',
    {
      institutionId: INSTITUTION_A,
      gradeId: grade.id,
      academicPeriodId: period.id,
      name: `Ops Class ${stamp}`,
      capacity: 40,
    },
    201,
  );
  const student = await postOk(
    request,
    '/students',
    {
      firstName: 'Ops',
      lastName: `Candidate ${stamp}`,
      dateOfBirth: '2010-05-05',
      gender: 'female',
    },
    201,
  );
  await postOk(
    request,
    '/enrollments',
    {
      studentId: student.id,
      institutionId: INSTITUTION_A,
      gradeId: grade.id,
      classId: klass.id,
      academicPeriodId: period.id,
      enrolledAt: isoDate(-10),
    },
    201,
  );

  const gradingScheme = {
    name: 'Standard',
    minScore: 0,
    maxScore: 100,
    passThreshold: 40,
    thresholds: [
      { grade: 'A', minScore: 80, maxScore: 100 },
      { grade: 'B', minScore: 40, maxScore: 79 },
      { grade: 'F', minScore: 0, maxScore: 39 },
    ],
  };
  const subjectSpecs = [{ name: 'Mathematics', code: 'MATH', maxScore: 100 }];

  // PRC-M234: registration now enforces the pre-existing (previously fail-open)
  // eligibility rule that every exam subject must already be a *completed*
  // (passed, published) prerequisite for the student — sourced from
  // `examination_academic_records`. Run one small, prior exam cycle for the
  // same subject (register -> mark -> publish) so this fixture's student has
  // a genuine passed record before registering for the real test exam below.
  // Mirrors the sibling fixture fix in 34-examinations-write-smoke.spec.ts.
  const priorExam = await postOk(
    request,
    '/examinations',
    {
      name: `E2E Ops Prior Exam ${stamp}`,
      code: `E2O-PRIOR-${stamp.toUpperCase()}`,
      academicPeriodId: period.id,
      // Creation requires dates >= 7 days out (examination-service.ts
      // validateExamDates); only create/update enforce this, not marks
      // entry/publish, so this "prior" cycle can still be fully marked and
      // published today even though its dates are in the (near) future.
      startDate: isoDate(8),
      endDate: isoDate(9),
      subjects: subjectSpecs,
      centers: [{ name: 'Main Hall', code: 'HALL', institutionId: INSTITUTION_A, capacity: 200 }],
      gradingSchemes: [gradingScheme],
    },
    201,
  );
  const priorScheduled = await request.put(`${GATEWAY_URL}/api/v1/examinations/${priorExam.id}`, {
    headers: headers(),
    data: { status: 'SCHEDULED' },
  });
  expect(priorScheduled.status(), await priorScheduled.text()).toBe(200);
  const priorSubjectId = (priorExam.subjects as Array<{ id: string }>)[0]!.id;
  const priorCenterId = (priorExam.centers as Array<{ id: string }>)[0]!.id;
  await postOk(
    request,
    `/examinations/${priorExam.id}/candidates`,
    { studentId: student.id, centerId: priorCenterId, subjectIds: [priorSubjectId] },
    201,
  );
  await postOk(
    request,
    `/examinations/${priorExam.id}/results/marks`,
    {
      entries: [{ studentId: student.id, marks: [{ subjectId: priorSubjectId, score: 85 }] }],
    },
    200,
  );
  const priorMoved = await request.put(`${GATEWAY_URL}/api/v1/examinations/${priorExam.id}`, {
    headers: headers(),
    data: { status: 'IN_PROGRESS' },
  });
  expect(priorMoved.status(), await priorMoved.text()).toBe(200);
  const priorPublished = await request.post(
    `${GATEWAY_URL}/api/v1/examinations/${priorExam.id}/results/publish`,
    { headers: headers() },
  );
  expect(priorPublished.status(), await priorPublished.text()).toBe(200);

  const exam = await postOk(
    request,
    '/examinations',
    {
      name: `E2E Ops Exam ${stamp}`,
      code: `E2O-${stamp.toUpperCase()}`,
      academicPeriodId: period.id,
      startDate: isoDate(10),
      endDate: isoDate(12),
      subjects: subjectSpecs,
      centers: [{ name: 'Main Hall', code: 'HALL', institutionId: INSTITUTION_A, capacity: 200 }],
      gradingSchemes: [gradingScheme],
    },
    201,
  );
  const scheduled = await request.put(`${GATEWAY_URL}/api/v1/examinations/${exam.id}`, {
    headers: headers(),
    data: { status: 'SCHEDULED' },
  });
  expect(scheduled.status(), await scheduled.text()).toBe(200);
  const candidate = await postOk(
    request,
    `/examinations/${exam.id}/candidates`,
    {
      studentId: student.id,
      centerId: exam.centers[0].id,
      subjectIds: [exam.subjects[0].id],
    },
    201,
  );

  return {
    examId: exam.id as string,
    studentId: student.id as string,
    subjectId: exam.subjects[0].id as string,
    centerId: exam.centers[0].id as string,
    candidateId: candidate.id as string,
  };
}

/**
 * Waits for exactly one `[data-testid=testId]` node before checking hydration.
 *
 * `next start` streams SSR HTML. During the client swap, the streamed
 * fragment can briefly sit outside `<main>` as a direct sibling under
 * `<body>` while the hydrated tree is already mounted inside `<main>` — two
 * nodes with the same test id, byte-identical, for one render frame.
 * `toHaveAttribute` does not retry past a Playwright strict-mode violation
 * (throws immediately on multiple matches), so wait on `toHaveCount(1)`
 * first — that assertion DOES retry until the transient duplicate clears.
 */
async function hydrated(page: Page, testId: string) {
  const el = page.getByTestId(testId);
  await expect(async () => {
    await expect(el).toHaveCount(1, { timeout: 2_000 });
    await expect(el).toHaveAttribute('data-hydrated', 'true', { timeout: 2_000 });
  }).toPass({ timeout: 20_000 });
  return el;
}

test.describe('Exam ops — pages render (ungated)', () => {
  test.beforeEach(async ({ page }) => {
    await setupGatewayTenantSession(page);
  });

  test('/examinations lists with a heading', async ({ page }) => {
    await page.goto('/examinations', { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  });
});

test.describe('Exam ops — live chain (E2E_BACKEND_READY)', () => {
  test.skip(!BACKEND_READY, 'Requires E2E_BACKEND_READY=1 and a live gateway + Postgres');

  test.beforeEach(async ({ page }) => {
    await setupGatewayTenantSession(page);
  });

  test('allocate → clash rejected → double entry variance → resolve → re-eval complete', async ({
    page,
    request,
  }) => {
    const fx = await buildExam(request);
    // A real staff parent is required by the strict exam_invigilators FK.
    const staff = await postOk(
      request,
      '/staff',
      {
        firstName: 'E2E',
        lastName: `Invigilator ${Date.now().toString(36)}`,
        dateOfBirth: '1985-01-01',
        identityNumber: `INV-${Date.now().toString(36).toUpperCase()}`,
        contactPhone: '+15551234567',
        position: 'Teacher',
      },
      201,
    );
    const staffId = staff.id as string;
    const sessionA = await postOk(
      request,
      `/examinations/${fx.examId}/sessions`,
      {
        subjectId: fx.subjectId,
        date: isoDate(11),
        startTime: '09:00',
        endTime: '11:00',
        roomId: ROOM,
        centerId: fx.centerId,
      },
      201,
    );
    const sessionB = await postOk(
      request,
      `/examinations/${fx.examId}/sessions`,
      {
        subjectId: fx.subjectId,
        date: isoDate(11),
        startTime: '10:00',
        endTime: '12:00',
        roomId: `${ROOM}-B`,
        centerId: fx.centerId,
      },
      201,
    );

    await postOk(
      request,
      `/examinations/${fx.examId}/sessions/${sessionA.id}/invigilators`,
      { staffId },
      201,
    );
    const clash = await request.post(
      `${GATEWAY_URL}/api/v1/examinations/${fx.examId}/sessions/${sessionB.id}/invigilators`,
      { headers: headers(), data: { staffId } },
    );
    expect(clash.status(), await clash.text()).toBe(409);
    expect((await clash.json()).conflicts[0].kind).toBe('staff_overlap');

    const roomClash = await request.post(
      `${GATEWAY_URL}/api/v1/examinations/${fx.examId}/sessions`,
      {
        headers: headers(),
        data: {
          subjectId: fx.subjectId,
          date: isoDate(11),
          startTime: '09:30',
          endTime: '10:30',
          roomId: ROOM,
          centerId: fx.centerId,
        },
      },
    );
    expect(roomClash.status()).toBe(409);

    const seating = await postOk(request, `/examinations/${fx.examId}/seating/generate`, {}, 200);
    expect(seating.data).toHaveLength(1);

    await postOk(
      request,
      `/examinations/${fx.examId}/marks/entries`,
      { candidateId: fx.candidateId, subjectId: fx.subjectId, entryNo: 1, marks: 70 },
      201,
      TENANT_A,
      'e2e-admin',
    );
    const second = await postOk(
      request,
      `/examinations/${fx.examId}/marks/entries`,
      {
        candidateId: fx.candidateId,
        subjectId: fx.subjectId,
        entryNo: 2,
        marks: 80,
        tolerance: 2,
      },
      201,
      TENANT_A,
      'e2e-marker-2',
    );
    expect(second.varianceFlag).toBe(true);

    const resolved = await postOk(
      request,
      `/examinations/${fx.examId}/marks/resolve`,
      { candidateId: fx.candidateId, subjectId: fx.subjectId, finalMarks: 75 },
      200,
    );
    expect(resolved.finalMarks).toBe(75);

    const reeval = await postOk(
      request,
      `/examinations/${fx.examId}/reevaluations`,
      { candidateId: fx.candidateId, subjectId: fx.subjectId, originalMarks: 75 },
      201,
    );
    await postOk(
      request,
      `/examinations/${fx.examId}/reevaluations/${reeval.id}/assign`,
      { evaluatorId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2' },
      200,
    );
    const completed = await postOk(
      request,
      `/examinations/${fx.examId}/reevaluations/${reeval.id}/complete`,
      { revisedMarks: 78, notes: 'Totalling error' },
      200,
    );
    expect(completed.status).toBe('completed');
    expect(completed.revisedMarks).toBe(78);

    await page.goto(`/examinations/${fx.examId}/ops`, { waitUntil: 'domcontentloaded' });
    await hydrated(page, 'exam-ops-panel');
    await expect(page.getByTestId('variance-badge')).toBeVisible();
    await expect(page.getByText('completed').first()).toBeVisible();
    await expect(page.getByTestId('exam-seat-row')).toBeVisible();
  });

  test('cross-tenant: tenant B cannot read tenant A exam ops', async ({ request }) => {
    const fx = await buildExam(request);
    for (const path of [
      `/examinations/${fx.examId}`,
      `/examinations/${fx.examId}/sessions`,
      `/examinations/${fx.examId}/seating`,
      `/examinations/${fx.examId}/marks/entries`,
      `/examinations/${fx.examId}/reevaluations`,
    ]) {
      const res = await request.get(`${GATEWAY_URL}/api/v1${path}`, { headers: headers(TENANT_B) });
      expect([403, 404], `${path} → ${res.status()}`).toContain(res.status());
    }
  });
});
