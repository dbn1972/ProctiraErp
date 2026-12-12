import { expect, type Page } from '@playwright/test';
import { demoSurfacesEnabled } from '../../src/lib/demo-surfaces';

/**
 * PRC-L038 / PRC-L424: the web server shows the demo data-warehouse screens
 * (field mapping, GIS map viewer) only when WEB_DEMO_SURFACES=true. Specs read
 * the same variable, so they assert the contract of the server under test:
 * run-e2e-backend-ready.sh and the aitest stack export it as true; the CI
 * Integration Tests lane and the UAT nightly leave it unset, as production does.
 */
export const DEMO_SURFACES_ENABLED = demoSurfacesEnabled();

/** Routes that are a 404 unless WEB_DEMO_SURFACES=true. */
export const DEMO_SURFACE_PATHS: ReadonlySet<string> = new Set([
  '/data-warehouse/field-mapping',
  '/data-warehouse/map',
]);

/** False for a demo route while the flag is off (the route is a 404 then). */
export function isRenderedSurface(path: string): boolean {
  return DEMO_SURFACES_ENABLED || !DEMO_SURFACE_PATHS.has(path);
}

/**
 * Flag off: the route renders the app 404 view. The dashboard `loading.tsx` can
 * stream before the page calls notFound(), so assert the view, not the status.
 */
export async function expectDemoSurfaceNotFound(page: Page, path: string): Promise<void> {
  await page.goto(path, { waitUntil: 'domcontentloaded' });
  await expect(
    page.getByRole('heading', { name: /page not found/i }),
    `${path} is hidden while WEB_DEMO_SURFACES is off`,
  ).toBeVisible({ timeout: 45_000 });
}
