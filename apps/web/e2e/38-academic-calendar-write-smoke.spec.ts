/**
 * Academic calendar — year → term hierarchy, calendar events, year-end
 * rollover (Wave 9 / G-905).
 *
 * Ungated: the periods list renders and the calendar page shows not-found
 * for an unknown id (no crash).
 * Gated (E2E_BACKEND_READY): live API year/term chain with the hierarchy
 * rules enforced, the UI adds + lists a holiday, the rollover previews then
 * executes into the next year (sections cloned), and tenant B sees nothing.
 */
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';

import { createSignedJwt, setupGatewayTenantSession } from './fixtures/fake-session';
import { uniqueFarFutureStartYear, unusedGradeOrder } from './fixtures/test-data';
import { waitForStreamedContent } from './helpers/streamed-content';

const BACKEND_READY = !!process.env.E2E_BACKEND_READY;
const GATEWAY_URL =
  process.env.E2E_GATEWAY_URL ?? process.env.NEXT_PUBLIC_GATEWAY_URL ?? 'http://127.0.0.1:3000';
const TENANT_A = '00000000-0000-4000-8000-000000000001';
const TENANT_B = '00000000-0000-4000-8000-0000000000bb';
/** Seeded by tools/e2e/seed-e2e-tenants.sql. */
const INSTITUTION_A = 'a2e96cd1-0232-4cce-97e2-00ebbfb9a374';

function headers(tenantId = TENANT_A) {
  const token = createSignedJwt({
    sub: 'e2e-admin',
    email: 'admin@tenant-a.test',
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
  return Date.now().toString(36).slice(-6).toUpperCase();
}

type Year = { id: string; name: string; code: string };
/**
 * Creates `labels.length` consecutive April–March years from one random far-future start
 * year `y` (label i covers y+i). A persistent stack (UAT) keeps every year earlier runs
 * created, so a draw can overlap one (409 CONFLICT); draw again rather than fail (E3C-N4b
 * review F-7). Any other status fails the test.
 */
async function createYears<const L extends readonly string[]>(
  request: APIRequestContext,
  labels: L,
): Promise<{ y: number; years: { [K in keyof L]: Year } }> {
  for (let attempt = 1; ; attempt += 1) {
    const y = uniqueFarFutureStartYear(labels.length);
    const years: Year[] = [];
    for (const [i, label] of labels.entries()) {
      const code = `AY-${label}-${stamp()}`;
      const res = await request.post(`${GATEWAY_URL}/api/v1/academic-periods`, {
        headers: headers(),
        data: {
          name: `E2E Year ${code}`,
          code,
          startDate: `${y + i}-04-01`,
          endDate: `${y + i + 1}-03-31`,
          status: 'inactive',
        },
      });
      if (res.status() === 409 && attempt < 5) break;
      expect(res.status(), await res.text()).toBe(201);
      const body = await res.json();
      years.push({ id: body.id as string, name: body.name as string, code });
    }
    if (years.length === labels.length) return { y, years: years as { [K in keyof L]: Year } };
  }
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

async function pickOption(page: Page, triggerTestId: string, optionName: string) {
  await page.getByTestId(triggerTestId).click();
  await page.getByRole('option', { name: optionName }).click();
}

test.describe('Academic calendar — pages render (ungated)', () => {
  test.beforeEach(async ({ page }) => {
    await setupGatewayTenantSession(page);
  });

  test('/academic-periods renders with the New period action', async ({ page }) => {
    await page.goto('/academic-periods', { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    // `next start` briefly streams an unhydrated duplicate outside <main>
    // during the client swap, sometimes more than once before settling.
    // `toPass` retries the whole count+visibility pair rather than assuming
    // one oscillation, since `toBeVisible()` alone throws immediately on a
    // strict-mode (multiple-match) violation.
    const newPeriod = page.getByTestId('new-period');
    await expect(async () => {
      await expect(newPeriod).toHaveCount(1, { timeout: 2_000 });
      await expect(newPeriod).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 20_000 });
  });

  test('/academic-periods exposes Export calendar (.ics) CTA', async ({ page }) => {
    await page.goto('/academic-periods', { waitUntil: 'domcontentloaded' });
    const exportLink = page.getByTestId('export-calendar');
    // `next start` briefly streams an unhydrated duplicate outside <main>
    // during the client swap, sometimes more than once before settling.
    // `toPass` retries the whole count+visibility+href triple rather than
    // assuming one oscillation, since a bare check throws immediately on a
    // strict-mode (multiple-match) violation.
    await expect(async () => {
      await expect(exportLink).toHaveCount(1, { timeout: 2_000 });
      await expect(exportLink).toBeVisible({ timeout: 2_000 });
      await expect(exportLink).toHaveAttribute('href', '/api/academic-calendar/export', {
        timeout: 2_000,
      });
    }).toPass({ timeout: 20_000 });
  });

  test('/academic-periods/[id]/calendar shows not-found for an unknown period', async ({
    page,
  }) => {
    // The dashboard loading boundary streams before notFound() resolves, so
    // assert on the rendered not-found page rather than the HTTP status.
    await page.goto('/academic-periods/00000000-0000-4000-8000-00000000dead/calendar', {
      waitUntil: 'domcontentloaded',
    });
    await expect(page.getByRole('heading', { name: /page not found/i })).toBeVisible();
    await expect(page.getByTestId('calendar-period-name')).toHaveCount(0);
  });
});

test.describe('Academic calendar — live chain (E2E_BACKEND_READY)', () => {
  test.skip(!BACKEND_READY, 'Requires E2E_BACKEND_READY=1 and a live gateway + Postgres');

  test.beforeEach(async ({ page }) => {
    await setupGatewayTenantSession(page);
  });

  test('year → term hierarchy is enforced by the API and shown nested in the list', async ({
    page,
    request,
  }) => {
    const {
      y,
      years: [year],
    } = await createYears(request, ['H']);

    const orphan = await request.post(`${GATEWAY_URL}/api/v1/academic-periods`, {
      headers: headers(),
      data: {
        name: 'Orphan term',
        code: `ORPHAN-${stamp()}`,
        kind: 'term',
        startDate: `${y}-04-01`,
        endDate: `${y}-09-30`,
      },
    });
    expect(orphan.status()).toBe(400);

    const spill = await request.post(`${GATEWAY_URL}/api/v1/academic-periods`, {
      headers: headers(),
      data: {
        name: 'Spills over',
        code: `SPILL-${stamp()}`,
        kind: 'term',
        parentId: year.id,
        startDate: `${y + 1}-01-01`,
        endDate: `${y + 1}-06-30`,
      },
    });
    expect(spill.status()).toBe(400);

    const termCode = `T1-${stamp()}`;
    const term = await request.post(`${GATEWAY_URL}/api/v1/academic-periods`, {
      headers: headers(),
      data: {
        name: `E2E Term ${termCode}`,
        code: termCode,
        kind: 'term',
        parentId: year.id,
        startDate: `${y}-04-01`,
        endDate: `${y}-09-30`,
      },
    });
    expect(term.status(), await term.text()).toBe(201);
    expect(await term.json()).toMatchObject({ kind: 'term', parentId: year.id });

    const children = await request.get(
      `${GATEWAY_URL}/api/v1/academic-periods?parentId=${year.id}`,
      { headers: headers() },
    );
    expect(children.status()).toBe(200);
    expect((await children.json()).map((p: { code: string }) => p.code)).toEqual([termCode]);

    const del = await request.delete(`${GATEWAY_URL}/api/v1/academic-periods/${year.id}`, {
      headers: headers(),
    });
    expect(del.status()).toBe(422);

    await page.goto('/academic-periods', { waitUntil: 'domcontentloaded' });
    const yearRow = page.locator(`[data-testid="period-row"][data-period-code="${year.code}"]`);
    const termRow = page.locator(`[data-testid="period-row"][data-period-code="${termCode}"]`);
    await expect(yearRow).toBeVisible();
    await expect(termRow).toBeVisible();
    await expect(termRow).toHaveAttribute('data-period-kind', 'term');

    const rows = page.getByTestId('period-row');
    const codes = await rows.evaluateAll((els) =>
      els.map((el) => el.getAttribute('data-period-code')),
    );
    expect(codes.indexOf(termCode)).toBe(codes.indexOf(year.code) + 1);
  });

  test('calendar page adds a holiday from the UI and lists it', async ({ page, request }) => {
    const {
      y,
      years: [year],
    } = await createYears(request, ['C']);

    await page.goto(`/academic-periods/${year.id}/calendar`, { waitUntil: 'domcontentloaded' });
    await waitForStreamedContent(page);
    await expect(page.getByTestId('calendar-period-name')).toHaveText(year.name);
    await expect(page.getByTestId('calendar-empty')).toBeVisible();

    await hydrated(page, 'calendar-event-form');
    const holidayName = `Founders Day ${stamp()}`;
    await page.locator('#ce-name').fill(holidayName);
    await page.locator('#ce-start').fill(`${y}-11-10`);
    await page.locator('#ce-end').fill(`${y}-11-11`);
    await page.locator('#ce-notes').fill('School closed');
    await page.getByTestId('add-calendar-event').click();

    const row = page.locator('[data-testid="calendar-event-row"]', { hasText: holidayName });
    await expect(row).toBeVisible({ timeout: 15_000 });
    await expect(row).toHaveAttribute('data-event-kind', 'holiday');
    await expect(row).toContainText('All institutions');

    const api = await request.get(`${GATEWAY_URL}/api/v1/academic-periods/${year.id}/calendar`, {
      headers: headers(),
    });
    expect(api.status()).toBe(200);
    const events = (await api.json()).data as Array<{ name: string; kind: string; notes: string }>;
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ name: holidayName, kind: 'holiday', notes: 'School closed' });

    // Outside the period → the date inputs are clamped to the period in the
    // UI (min/max), and the API rejects it outright; nothing is added.
    await page.locator('#ce-name').fill('Too early');
    await page.locator('#ce-start').fill(`${y}-01-01`);
    await page.locator('#ce-end').fill(`${y}-01-02`);
    await page.getByTestId('add-calendar-event').click();
    await expect(page.getByTestId('calendar-event-row')).toHaveCount(1);
    const outside = await request.post(
      `${GATEWAY_URL}/api/v1/academic-periods/${year.id}/calendar`,
      {
        headers: headers(),
        data: {
          kind: 'holiday',
          name: 'Too early',
          startDate: `${y}-01-01`,
          endDate: `${y}-01-02`,
        },
      },
    );
    expect(outside.status()).toBe(400);
    const still = await request.get(`${GATEWAY_URL}/api/v1/academic-periods/${year.id}/calendar`, {
      headers: headers(),
    });
    expect((await still.json()).data).toHaveLength(1);
  });

  test('rollover previews then executes into the next year, cloning sections', async ({
    page,
    request,
  }) => {
    const {
      years: [source, target],
    } = await createYears(request, ['S', 'T']);

    const gradeCode = `RG${stamp()}`;
    const grade = await request.post(`${GATEWAY_URL}/api/v1/grades`, {
      headers: headers(),
      data: {
        name: `Grade ${gradeCode}`,
        code: gradeCode,
        order: await unusedGradeOrder(request, GATEWAY_URL, headers()),
      },
    });
    expect(grade.status(), await grade.text()).toBe(201);
    const gradeId = (await grade.json()).id as string;

    const sectionName = `R${stamp()}-A`;
    const section = await request.post(`${GATEWAY_URL}/api/v1/classes`, {
      headers: headers(),
      data: {
        institutionId: INSTITUTION_A,
        gradeId,
        academicPeriodId: source.id,
        name: sectionName,
        capacity: 30,
      },
    });
    expect(section.status(), await section.text()).toBe(201);

    await page.goto(`/academic-periods/${source.id}/calendar`, { waitUntil: 'domcontentloaded' });
    // `next start` briefly streams an unhydrated duplicate outside <main>
    // during the client swap, sometimes more than once before settling.
    // `toPass` retries the whole count+attribute pair rather than assuming
    // one oscillation, since `toBeVisible`/`toHaveAttribute` alone do not
    // retry past a strict-mode (multiple-match) violation.
    const card = page.getByTestId('rollover-card');
    await expect(async () => {
      await expect(card).toHaveCount(1, { timeout: 2_000 });
      await expect(card).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 20_000 });
    const cardHydrated = card.locator('[data-hydrated]');
    await expect(async () => {
      await expect(cardHydrated).toHaveCount(1, { timeout: 2_000 });
      await expect(cardHydrated).toHaveAttribute('data-hydrated', 'true', { timeout: 2_000 });
    }).toPass({ timeout: 20_000 });

    await pickOption(page, 'rollover-target', target.name);
    await expect(page.getByTestId('rollover-execute')).toBeDisabled();

    await page.getByTestId('rollover-preview').click();
    const summary = page.getByTestId('rollover-summary');
    await expect(summary).toBeVisible({ timeout: 15_000 });
    await expect(summary).toHaveAttribute('data-dry-run', 'true');
    await expect(page.getByTestId('rollover-classes')).toHaveText('1');

    const before = await request.get(
      `${GATEWAY_URL}/api/v1/classes?institutionId=${INSTITUTION_A}&academicPeriodId=${target.id}`,
      { headers: headers() },
    );
    expect(await before.json()).toEqual([]);

    await page.getByTestId('rollover-execute').click();
    await page.getByTestId('academic-period-rollover-confirm-confirm').click();
    await expect(summary).toHaveAttribute('data-dry-run', 'false', { timeout: 15_000 });
    await expect(page.getByTestId('rollover-classes')).toHaveText('1');

    const after = await request.get(
      `${GATEWAY_URL}/api/v1/classes?institutionId=${INSTITUTION_A}&academicPeriodId=${target.id}`,
      { headers: headers() },
    );
    expect(after.status()).toBe(200);
    const cloned = (await after.json()) as Array<{ name: string; gradeId: string }>;
    expect(cloned).toHaveLength(1);
    expect(cloned[0]).toMatchObject({ name: sectionName, gradeId });

    // Re-running is idempotent.
    const again = await request.post(
      `${GATEWAY_URL}/api/v1/academic-periods/${source.id}/rollover`,
      {
        headers: headers(),
        data: { targetPeriodId: target.id, dryRun: false },
      },
    );
    expect(again.status(), await again.text()).toBe(200);
    expect(await again.json()).toMatchObject({ classes: { toCreate: 0, existing: 1, created: 0 } });
  });

  test('cross-tenant: tenant B cannot read or write tenant A calendar', async ({ request }) => {
    const {
      y,
      years: [year],
    } = await createYears(request, ['X']);
    const added = await request.post(`${GATEWAY_URL}/api/v1/academic-periods/${year.id}/calendar`, {
      headers: headers(),
      data: {
        kind: 'break',
        name: 'Winter break',
        startDate: `${y}-12-24`,
        endDate: `${y + 1}-01-02`,
      },
    });
    expect(added.status(), await added.text()).toBe(201);

    const foreignList = await request.get(
      `${GATEWAY_URL}/api/v1/academic-periods/${year.id}/calendar`,
      { headers: headers(TENANT_B) },
    );
    expect(foreignList.status()).toBe(404);

    const foreignAdd = await request.post(
      `${GATEWAY_URL}/api/v1/academic-periods/${year.id}/calendar`,
      {
        headers: headers(TENANT_B),
        data: { kind: 'holiday', name: 'Nope', startDate: `${y}-05-01`, endDate: `${y}-05-01` },
      },
    );
    expect(foreignAdd.status()).toBe(404);

    const foreignRollover = await request.post(
      `${GATEWAY_URL}/api/v1/academic-periods/${year.id}/rollover`,
      { headers: headers(TENANT_B), data: { targetPeriodId: year.id, dryRun: true } },
    );
    expect([400, 404]).toContain(foreignRollover.status());
  });
});
