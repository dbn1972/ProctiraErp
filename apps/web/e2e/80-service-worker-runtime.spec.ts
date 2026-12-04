import { expect, test, type Page } from '@playwright/test';

/**
 * PRC-L253 — the real public/sw.js in a real browser.
 *
 * Every other spec runs with `serviceWorkers: 'block'` (playwright.config.ts) so
 * page.route() mocks stay deterministic. This spec turns service workers back on,
 * registers /sw.js itself (the app only registers it in production builds, and the
 * nightly lane serves `next dev`) and checks the runtime behaviour the unit tests
 * can only simulate:
 *
 *   • install precaches the non-personal shell (`proctira-shell-v2`);
 *   • a same-origin image GET is served cache-first and stored (`proctira-static-v2`);
 *   • an `/api/*` GET is bypassed and never written to any cache (PRC-H026/H032);
 *   • an offline navigation gets the synthetic offline page, never a cached page;
 *   • a `PURGE_CACHES` message deletes every `proctira-*` cache (logout path).
 *
 * Nightly only: playwright.config.ts ignores this file unless E2E_BACKEND_READY is set,
 * and the nightly lane lists it in NIGHTLY_SPECS. It needs no gateway data.
 */
test.use({ serviceWorkers: 'allow' });

const PROBE = `prc-l253-${Date.now()}`;

async function registerServiceWorker(page: Page) {
  await page.goto('/manifest.json');
  await page.evaluate(async () => {
    await navigator.serviceWorker.register('/sw.js');
    await navigator.serviceWorker.ready;
  });
  // activate() calls clients.claim(); reload so the page is controlled either way.
  await page.reload();
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
}

async function cacheHas(page: Page, cacheName: string, url: string): Promise<boolean> {
  return page.evaluate(
    async ([name, target]) => {
      if (!(await caches.has(name!))) return false;
      const cache = await caches.open(name!);
      return (await cache.match(target!)) !== undefined;
    },
    [cacheName, url],
  );
}

test.describe('Service worker runtime (PRC-L253)', () => {
  test('precaches the shell, caches images, never caches API GETs, serves offline and purges', async ({
    page,
    context,
  }) => {
    await registerServiceWorker(page);

    await expect.poll(() => cacheHas(page, 'proctira-shell-v2', '/manifest.json')).toBe(true);

    const imageUrl = `/logo.svg?probe=${PROBE}`;
    const apiUrl = `/api/v1/students?probe=${PROBE}`;
    // A cacheable-looking 200, so only the classifier's `bypass` keeps it out of
    // Cache Storage (Chromium routes service-worker fetches through context.route).
    await context.route(`**/api/v1/students?probe=${PROBE}`, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        headers: { 'cache-control': 'public, max-age=600' },
        body: JSON.stringify({ data: [{ id: 'personal-row' }] }),
      }),
    );
    await page.evaluate(
      async ([image, api]) => {
        await fetch(image!);
        await fetch(api!).catch(() => undefined);
      },
      [imageUrl, apiUrl],
    );

    await expect.poll(() => cacheHas(page, 'proctira-static-v2', imageUrl)).toBe(true);
    const apiCached = await page.evaluate(
      async (api) => (await caches.match(api)) !== undefined,
      apiUrl,
    );
    expect(apiCached).toBe(false);

    await context.setOffline(true);
    try {
      const offline = await page.goto(`/offline-probe-${PROBE}`);
      expect(offline?.status()).toBe(503);
      await expect(page.getByRole('heading', { name: 'You are offline' })).toBeVisible();
    } finally {
      await context.setOffline(false);
    }

    await page.goto('/manifest.json');
    await page.evaluate(() => {
      navigator.serviceWorker.controller?.postMessage({ type: 'PURGE_CACHES' });
    });
    await expect
      .poll(() =>
        page.evaluate(async () =>
          (await caches.keys()).filter((name) => name.startsWith('proctira-')),
        ),
      )
      .toEqual([]);
  });
});
