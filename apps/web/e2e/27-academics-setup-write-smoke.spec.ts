/**
 * Institution academics setup — academic periods → grades → class sections →
 * infrastructure (Wave 9 / G-901).
 *
 * Before G-901 these prefixes were not mounted on the gateway, so
 * `/academic-periods`, `/institutions/[id]/classes`, `/institutions/[id]/grades`
 * and `/institutions/[id]/infrastructure` rendered empty against a live stack.
 *
 * Ungated: the pages render with their headings and the Add controls.
 * Gated (E2E_BACKEND_READY): live API create chain + the pages show the rows,
 * plus cross-tenant isolation on the new prefixes.
 */
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';

import { createSignedJwt, setupGatewayTenantSession } from './fixtures/fake-session';
import { ensureSharedAcademicYear, unusedGradeOrder } from './fixtures/test-data';

const BACKEND_READY = !!process.env.E2E_BACKEND_READY;
/** Server Action + route refresh can exceed 15s on loaded CI runners (fits the 90s CI test timeout). */
const UI_WRITE_TIMEOUT = 30_000;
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

async function ensurePeriod(request: APIRequestContext): Promise<string> {
  // PRC-L122: academic years are overlap-checked per tenant, and
  // tools/e2e/seed-e2e-tenants.sql already seeds a baseline "E2E Academic
  // Year" for TENANT_A with a rolling window around today (CURRENT_DATE - 180
  // .. CURRENT_DATE + 184, SP-R2), so a blind now-centred create here
  // collides with it (and with every other spec sharing
  // TENANT_A). Reuse the shared year instead (see ensureSharedAcademicYear's
  // doc comment).
  const period = await ensureSharedAcademicYear(request, GATEWAY_URL, headers());
  return period.id;
}

async function ensureGrade(request: APIRequestContext): Promise<{ id: string; code: string }> {
  const code = `G${Date.now().toString(36).slice(-5).toUpperCase()}`;
  const res = await request.post(`${GATEWAY_URL}/api/v1/grades`, {
    headers: headers(),
    data: {
      name: `Grade ${code}`,
      code,
      order: await unusedGradeOrder(request, GATEWAY_URL, headers()),
    },
  });
  expect(res.status(), await res.text()).toBe(201);
  return { id: (await res.json()).id as string, code };
}

/**
 * Waits for the streaming duplicate to clear, then for hydration, tolerating
 * more than one oscillation of the race described below.
 *
 * `next start` streams SSR HTML. During the client swap, the streamed
 * fragment can briefly sit outside `<main>` as a direct sibling under
 * `<body>` (`<div id="S:...">`) while the hydrated tree is already mounted
 * inside `<main>` — two nodes with the same test id, byte-identical, for one
 * render frame. On a slower project (observed on `tablet`'s iPad emulation)
 * that duplicate does not always clear in a single pass: `toHaveCount(1)` can
 * resolve, and then a later poll inside the following `toHaveAttribute` call
 * catches a second, later duplicate before the attribute settles. Retrying
 * the whole `toHaveCount` → `toHaveAttribute` pair, rather than only the
 * attribute check, survives more than one oscillation instead of assuming
 * exactly one.
 */
async function hydrated(page: Page, testId: string) {
  const el = page.getByTestId(testId);
  await expect(async () => {
    await expect(el).toHaveCount(1, { timeout: 2_000 });
    await expect(el).toHaveAttribute('data-hydrated', 'true', { timeout: 2_000 });
  }).toPass({ timeout: 20_000 });
  return el;
}

test.describe('Academics setup — pages render (ungated)', () => {
  test.beforeEach(async ({ page }) => {
    await setupGatewayTenantSession(page);
  });

  test('/academic-periods renders the manager with a New period action', async ({ page }) => {
    await page.goto('/academic-periods', { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(page.getByRole('button', { name: /new period/i })).toBeVisible();
  });

  test('/institutions/[id]/grades and /classes expose Add controls', async ({ page }) => {
    await page.goto(`/institutions/${INSTITUTION_A}/grades`, { waitUntil: 'domcontentloaded' });
    await hydrated(page, 'add-grade');
    await page.goto(`/institutions/${INSTITUTION_A}/classes`, { waitUntil: 'domcontentloaded' });
    // Mobile hydration can leave the server button beside the client one.
    // Retry the hydrated instance the same way `hydrated()` retries a single test id.
    const addSection = page.locator('[data-testid="add-section"][data-hydrated="true"]');
    await expect(async () => {
      await expect(addSection).toHaveCount(1, { timeout: 2_000 });
      await expect(addSection).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 20_000 });
  });
});

test.describe('Academics setup — live chain (E2E_BACKEND_READY)', () => {
  test.skip(!BACKEND_READY, 'Requires E2E_BACKEND_READY=1 and a live gateway + Postgres');

  test.beforeEach(async ({ page }) => {
    await setupGatewayTenantSession(page);
  });

  test('period → grade → section appear on the institution Classes tab', async ({
    page,
    request,
  }) => {
    const periodId = await ensurePeriod(request);
    const grade = await ensureGrade(request);
    const sectionName = `S${Date.now().toString(36).slice(-4)}`;

    const section = await request.post(`${GATEWAY_URL}/api/v1/classes`, {
      headers: headers(),
      data: {
        institutionId: INSTITUTION_A,
        gradeId: grade.id,
        academicPeriodId: periodId,
        name: sectionName,
        capacity: 40,
      },
    });
    expect(section.status(), await section.text()).toBe(201);

    // Classes defaults to the senior band (codes 9–12) and the active period.
    // This section is a fresh grade code on the period just created.
    await page.goto(`/institutions/${INSTITUTION_A}/classes?grade=all&period=${periodId}`, {
      waitUntil: 'domcontentloaded',
    });
    await expect(
      page.getByText(`${grade.code} · ${sectionName}`).filter({ visible: true }),
    ).toBeVisible();

    await page.goto(`/institutions/${INSTITUTION_A}/grades`, { waitUntil: 'domcontentloaded' });
    // `next start` can briefly stream a second copy of the row outside <main>.
    await expect(page.getByText(`Grade ${grade.code}`).filter({ visible: true })).toBeVisible();
  });

  test('Add grade dialog creates a grade from the UI', async ({ page, request }) => {
    await page.goto(`/institutions/${INSTITUTION_A}/grades`, { waitUntil: 'domcontentloaded' });
    await (await hydrated(page, 'add-grade')).click();
    const dialog = page.getByRole('dialog');
    const code = `UI${Date.now().toString(36).slice(-4).toUpperCase()}`;
    await dialog.getByLabel('Name').fill(`Grade ${code}`);
    await dialog.getByLabel('Code').fill(code);
    // PRC-M280: order is unique per tenant. A fixed order (9) answered 409 CONFLICT on every
    // run after the first on a persistent stack (UAT, E3C-N6), so use one no grade has yet.
    await dialog
      .getByLabel('Order')
      .fill(String(await unusedGradeOrder(request, GATEWAY_URL, headers())));
    await dialog.getByRole('button', { name: /create grade/i }).click();
    // The create Server Action stayed pending (button disabled, no error) past 15s on a
    // loaded CI runner; give the action + router.refresh() the same budget as other writes.
    await expect(dialog).toBeHidden({ timeout: UI_WRITE_TIMEOUT });
    await expect(page.getByText(`Grade ${code}`)).toBeVisible({ timeout: UI_WRITE_TIMEOUT });
  });

  test('infrastructure hierarchy persists and renders', async ({ page, request }) => {
    const land = await request.post(`${GATEWAY_URL}/api/v1/infrastructure/lands`, {
      headers: headers(),
      data: {
        name: `Campus ${Date.now().toString(36)}`,
        institutionId: INSTITUTION_A,
        capacity: 5000,
        condition: 'Good',
      },
    });
    expect(land.status(), await land.text()).toBe(201);

    const hierarchy = await request.get(
      `${GATEWAY_URL}/api/v1/infrastructure/hierarchy/${INSTITUTION_A}`,
      { headers: headers() },
    );
    expect(hierarchy.status()).toBe(200);
    expect((await hierarchy.json()).lands.length).toBeGreaterThan(0);

    await page.goto(`/institutions/${INSTITUTION_A}/infrastructure`, {
      waitUntil: 'domcontentloaded',
    });
    const landName = ((await land.json()) as { name: string }).name;
    await expect(page.getByTestId(`facility-${landName}`)).toBeVisible();
  });

  test('cross-tenant: tenant B sees none of tenant A academics or infrastructure', async ({
    request,
  }) => {
    const periodA = await ensurePeriod(request);
    // Specs 107, 114 and 115 create tenant-B academic years in the same run DB
    // (#760, #765), so an empty tenant-B list is order-dependent. The isolation
    // property is "no tenant A row is visible to tenant B".
    const periodsA = await request.get(`${GATEWAY_URL}/api/v1/academic-periods`, {
      headers: headers(),
    });
    expect(periodsA.status()).toBe(200);
    const idsA = new Set(((await periodsA.json()) as Array<{ id: string }>).map((r) => r.id));
    expect(idsA.has(periodA), 'tenant A list contains its own period').toBe(true);

    const periods = await request.get(`${GATEWAY_URL}/api/v1/academic-periods`, {
      headers: headers(TENANT_B),
    });
    expect(periods.status()).toBe(200);
    const rowsB = (await periods.json()) as Array<{ id: string; code: string; tenantId: string }>;
    expect(
      rowsB.filter((r) => r.tenantId !== TENANT_B),
      'tenant B list has no foreign-tenant rows',
    ).toEqual([]);
    expect(
      rowsB.filter((r) => idsA.has(r.id)),
      'tenant B list has none of tenant A ids',
    ).toEqual([]);

    const directRead = await request.get(`${GATEWAY_URL}/api/v1/academic-periods/${periodA}`, {
      headers: headers(TENANT_B),
    });
    expect(directRead.status(), 'tenant B cannot read tenant A period by id').toBe(404);

    const hierarchy = await request.get(
      `${GATEWAY_URL}/api/v1/infrastructure/hierarchy/${INSTITUTION_A}`,
      { headers: headers(TENANT_B) },
    );
    expect(hierarchy.status()).toBe(200);
    expect((await hierarchy.json()).lands).toEqual([]);
  });
});
