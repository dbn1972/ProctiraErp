/**
 * Attendance ops — regularisation, leave, ingest, EARLY_DEPARTURE (Wave 9 / G-919).
 *
 * Ungated: the ops page renders with a heading.
 * Gated (E2E_BACKEND_READY): mark ABSENT → regularise (requester self-approve
 * is 403) → a second actor approves → leave approve → register device →
 * ingest twice (idempotent) → tenant B deny.
 * UAT E3: /attendance lists the tenant academic periods and loads the roster.
 */
import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';

import { createSignedJwt, setupGatewayTenantSession } from './fixtures/fake-session';
import { ensureSharedAcademicYear, unusedGradeOrder } from './fixtures/test-data';

const BACKEND_READY = !!process.env.E2E_BACKEND_READY;
const GATEWAY_URL =
  process.env.E2E_GATEWAY_URL ?? process.env.NEXT_PUBLIC_GATEWAY_URL ?? 'http://127.0.0.1:3000';
const TENANT_A = '00000000-0000-4000-8000-000000000001';
const TENANT_B = '00000000-0000-4000-8000-0000000000bb';
const INSTITUTION_A = 'a2e96cd1-0232-4cce-97e2-00ebbfb9a374';
/** Requester subject used by `postOk` (default `headers()` sub). */
const REQUESTER_SUB = 'e2e-admin';
/**
 * Second staff actor for the regularisation decision: ops-service blocks the
 * requester from deciding their own request (two-person control), so approval
 * is done by a different signed subject with an approver role.
 */
const APPROVER_SUB = 'e2e-attendance-approver';

function headers(tenantId = TENANT_A, sub = REQUESTER_SUB) {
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

function stamp() {
  // Two live tests run back-to-back; a timestamp slice collided on grade codes.
  return randomUUID().replace(/-/g, '').slice(0, 6).toUpperCase();
}

function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

function weekdayIso(daysBack: number): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - daysBack);
  while (d.getUTCDay() === 0 || d.getUTCDay() === 6) {
    d.setUTCDate(d.getUTCDate() - 1);
  }
  return d.toISOString().slice(0, 10);
}

function isoDate(daysFromNow: number): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + daysFromNow);
  return d.toISOString().slice(0, 10);
}

async function postOk(
  request: APIRequestContext,
  path: string,
  data: unknown,
  expected: number,
  tenantId = TENANT_A,
  extraHeaders: Record<string, string> = {},
  sub = REQUESTER_SUB,
) {
  const res = await request.post(`${GATEWAY_URL}/api/v1${path}`, {
    headers: { ...headers(tenantId, sub), ...extraHeaders },
    data,
  });
  expect(res.status(), `${path}: ${await res.text()}`).toBe(expected);
  return res.json();
}

interface AttendanceFixture {
  periodId: string;
  gradeId: string;
  classId: string;
  studentId: string;
  studentLastName: string;
}

async function buildClassStudent(request: APIRequestContext): Promise<AttendanceFixture> {
  const tag = stamp();
  // PRC-L122: academic years are overlap-checked per tenant, so every spec
  // sharing TENANT_A reuses one "current year" instead of each creating its
  // own now-centered window (see ensureSharedAcademicYear's doc comment).
  const period = await ensureSharedAcademicYear(request, GATEWAY_URL, headers());
  const grade = await postOk(
    request,
    '/grades',
    {
      name: `Att-${tag}`,
      code: `A${tag.slice(0, 4)}`,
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
      name: `C${tag}`,
      capacity: 30,
    },
    201,
  );
  const student = await postOk(
    request,
    '/students',
    {
      firstName: 'Ops',
      lastName: `Att ${tag}`,
      dateOfBirth: '2011-04-12',
      gender: 'female',
    },
    201,
  );
  return {
    periodId: period.id as string,
    gradeId: grade.id as string,
    classId: klass.id as string,
    studentId: student.id as string,
    studentLastName: `Att ${tag}`,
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

test.describe('Attendance ops — pages render (ungated)', () => {
  test.beforeEach(async ({ page }) => {
    await setupGatewayTenantSession(page);
  });

  test('/attendance/ops lists with a heading', async ({ page }) => {
    await page.goto('/attendance/ops', { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('heading', { name: /regularisation and leave/i })).toBeVisible();
  });
});

test.describe('Attendance ops — live chain (E2E_BACKEND_READY)', () => {
  test.skip(!BACKEND_READY, 'Requires E2E_BACKEND_READY=1 and a live gateway + Postgres');

  test.beforeEach(async ({ page }) => {
    await setupGatewayTenantSession(page);
  });

  test('regularise approve, leave approve, ingest idempotent', async ({ page, request }) => {
    const fx = await buildClassStudent(request);
    const markDate = weekdayIso(2);
    const marked = await postOk(
      request,
      '/attendance/student',
      {
        studentId: fx.studentId,
        institutionId: INSTITUTION_A,
        classId: fx.classId,
        academicPeriodId: fx.periodId,
        date: markDate,
        status: 'ABSENT',
      },
      201,
    );

    const reg = await postOk(
      request,
      '/attendance/regularisation',
      {
        attendanceId: marked.id,
        studentId: fx.studentId,
        institutionId: INSTITUTION_A,
        classId: fx.classId,
        attendanceDate: markDate,
        fromStatus: 'ABSENT',
        toStatus: 'PRESENT',
        reason: 'bus delay',
      },
      201,
    );
    // Two-person control: the requester cannot decide their own regularisation.
    const selfApprove = await request.post(
      `${GATEWAY_URL}/api/v1/attendance/regularisation/${reg.id}/approve`,
      { headers: headers(TENANT_A, REQUESTER_SUB), data: {} },
    );
    expect(selfApprove.status(), await selfApprove.text()).toBe(403);
    const approved = await postOk(
      request,
      `/attendance/regularisation/${reg.id}/approve`,
      {},
      200,
      TENANT_A,
      {},
      APPROVER_SUB,
    );
    expect(approved.status).toBe('approved');

    const leave = await postOk(
      request,
      '/attendance/leave-requests',
      {
        studentId: fx.studentId,
        institutionId: INSTITUTION_A,
        classId: fx.classId,
        academicPeriodId: fx.periodId,
        fromDate: weekdayIso(5),
        toDate: weekdayIso(5),
        reason: 'family',
      },
      201,
    );
    const leaveApproved = await postOk(
      request,
      `/attendance/leave-requests/${leave.id}/approve`,
      {},
      200,
    );
    expect(leaveApproved.status).toBe('approved');

    const device = await postOk(
      request,
      '/attendance/devices',
      {
        institutionId: INSTITUTION_A,
        deviceId: `gate-${stamp()}`,
        label: 'E2E gate',
      },
      201,
    );
    const ingestBody = {
      deviceId: device.device.deviceId as string,
      institutionId: INSTITUTION_A,
      events: [
        {
          eventId: `evt-${stamp()}`,
          studentId: fx.studentId,
          punchedAt: `${todayIso()}T08:05:00.000Z`,
          type: 'IN',
          classId: fx.classId,
          academicPeriodId: fx.periodId,
        },
      ],
    };
    const first = await postOk(request, '/attendance/ingest', ingestBody, 202, TENANT_A, {
      'X-Device-Api-Key': device.apiKey as string,
    });
    expect(first.accepted).toBe(1);
    expect(first.duplicates).toBe(0);
    const second = await postOk(request, '/attendance/ingest', ingestBody, 202, TENANT_A, {
      'X-Device-Api-Key': device.apiKey as string,
    });
    expect(second.duplicates).toBe(1);
    expect(second.accepted).toBe(0);

    const pct = await request.get(
      `${GATEWAY_URL}/api/v1/attendance/percentage?scope=class&classId=${fx.classId}&startDate=${weekdayIso(10)}&endDate=${todayIso()}`,
      { headers: headers() },
    );
    expect(pct.status(), await pct.text()).toBe(200);
    const pctJson = (await pct.json()) as { studentRows?: unknown[] };
    expect(Array.isArray(pctJson.studentRows)).toBe(true);

    await page.goto('/attendance/ops', { waitUntil: 'domcontentloaded' });
    await hydrated(page, 'attendance-ops-page');
    await expect(page.getByTestId('attendance-ops-panel')).toBeVisible();
  });

  test('UAT E3: Mark attendance offers academic periods and loads the class roster', async ({
    page,
    request,
  }) => {
    const fx = await buildClassStudent(request);
    await postOk(
      request,
      '/enrollments',
      {
        studentId: fx.studentId,
        institutionId: INSTITUTION_A,
        gradeId: fx.gradeId,
        classId: fx.classId,
        academicPeriodId: fx.periodId,
        enrolledAt: weekdayIso(5),
      },
      201,
    );

    // Before the fix the page asked a non-existent per-institution route and
    // the period picker only offered "No academic periods".
    await page.goto(`/attendance?institutionId=${INSTITUTION_A}`, {
      waitUntil: 'domcontentloaded',
    });
    await hydrated(page, 'attendance-marking-form');
    await page.getByLabel('Academic period').click();
    await expect(page.getByRole('option', { name: 'No academic periods' })).toHaveCount(0);
    await expect(page.locator('[role="option"]:not([aria-disabled="true"])').first()).toBeVisible();
    await page.keyboard.press('Escape');

    await page.goto(
      `/attendance?institutionId=${INSTITUTION_A}&classId=${fx.classId}&academicPeriodId=${fx.periodId}&date=${todayIso()}`,
      { waitUntil: 'domcontentloaded' },
    );
    await hydrated(page, 'attendance-marking-form');
    // The "Selected period" fallback is shown only when the period is missing
    // from the list the page loaded.
    await expect(page.getByLabel('Academic period')).not.toContainText('Selected period');
    await expect(page.getByText(fx.studentLastName, { exact: false }).first()).toBeVisible();
  });

  test('cross-tenant: tenant B cannot approve tenant A regularisation', async ({ request }) => {
    const fx = await buildClassStudent(request);
    const markDate = weekdayIso(1);
    const marked = await postOk(
      request,
      '/attendance/student',
      {
        studentId: fx.studentId,
        institutionId: INSTITUTION_A,
        classId: fx.classId,
        academicPeriodId: fx.periodId,
        date: markDate,
        status: 'ABSENT',
      },
      201,
    );
    const reg = await postOk(
      request,
      '/attendance/regularisation',
      {
        attendanceId: marked.id,
        studentId: fx.studentId,
        institutionId: INSTITUTION_A,
        classId: fx.classId,
        attendanceDate: markDate,
        fromStatus: 'ABSENT',
        toStatus: 'EXCUSED',
      },
      201,
    );
    const foreign = await request.post(
      `${GATEWAY_URL}/api/v1/attendance/regularisation/${reg.id}/approve`,
      { headers: headers(TENANT_B), data: {} },
    );
    expect([403, 404], `regularisation approve → ${foreign.status()}`).toContain(foreign.status());
  });
});
