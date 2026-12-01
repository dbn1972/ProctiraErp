import { existsSync } from 'node:fs';

import {
  defineConfig,
  devices,
  type PlaywrightTestConfig,
  type ReporterDescription,
} from '@playwright/test';

import { resolveWebServerCommand } from './e2e/web-server-command';

/**
 * Playwright configuration for ProctiraERP Web E2E tests.
 *
 * The web server runs on port 3001 — `next start` when CI has already built it,
 * `next dev` otherwise (see `e2e/web-server-command.ts`). The base URL can be
 * overridden with `PLAYWRIGHT_BASE_URL` to point the suite at a deployed environment.
 *
 * Most specs gate themselves on `E2E_BACKEND_READY=1` so that the suite can
 * be checked in and only run when an end-to-end backend is available.
 */
const PORT = process.env.PORT ?? '3001';
// UAT-ENV-010: the web server listens on loopback only (Next's own default is
// 0.0.0.0). BASE_URL keeps `localhost`, which specs use as the cookie domain;
// Playwright's URL check and Chromium try both 127.0.0.1 and ::1 for it.
const HOST = process.env.PLAYWRIGHT_WEB_HOST ?? '127.0.0.1';
const BASE_URL = process.env.PLAYWRIGHT_BASE_URL ?? `http://localhost:${PORT}`;

function ciReporter(): PlaywrightTestConfig['reporter'] {
  // UAT-ENV-007: the backend-ready harness sets PLAYWRIGHT_JSON_OUTPUT_FILE so
  // tools/scripts/assert-playwright-skips.mjs can fail the run on unlisted skips.
  const jsonFile = process.env.PLAYWRIGHT_JSON_OUTPUT_FILE;
  const json: ReporterDescription[] = jsonFile ? [['json', { outputFile: jsonFile }]] : [];
  if (!process.env.CI) return [['list'], ...json];
  if (process.env.PLAYWRIGHT_SHARD) {
    return [['list'], ['html', { open: 'never' }], ['blob'], ...json];
  }
  return [['list'], ['html', { open: 'never' }], ...json];
}

export default defineConfig({
  testDir: './e2e',
  testMatch: /.*\.spec\.ts/,
  // PRC-L253: the service-worker runtime spec turns service workers on
  // (test.use) and is nightly-only, so lanes without E2E_BACKEND_READY
  // (Integration Tests, visual regression) do not collect it.
  testIgnore: process.env.E2E_BACKEND_READY ? [] : ['**/80-service-worker-runtime.spec.ts'],
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  // Kept at 90s for the CI jobs that still serve `next dev` — `E2E Backend Ready` and
  // `Visual Regression` build nothing, so first visits there compile routes and server
  // actions on a 2-core runner shared with the gateway, Postgres and Redis. The
  // turbo-driven Integration Tests job serves a prebuilt app and does not need this
  // headroom; the budget stays uniform rather than branching a second time on the same
  // condition.
  timeout: process.env.CI ? 90_000 : 30_000,
  expect: { timeout: process.env.CI ? 20_000 : 5_000 },
  // PLAYWRIGHT_SHARD (CI live gate) adds the blob reporter. Default blob names
  // include the shard index (`report-1.zip` …) so the aggregate job can merge
  // them. Other CI jobs leave the env unset and stay on list + html.
  reporter: ciReporter(),
  use: {
    baseURL: BASE_URL,
    headless: true,
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
    // CI Integration Tests serve `next start`, so the client bundle is
    // production and registers `/sw.js`. That worker re-fetches API GETs
    // from the service worker, which bypasses `page.route()`. The public
    // tracking success mock then never runs (the axe checkpoint gives the
    // worker time to claim the page) and the UI shows "not found". Block
    // registration so network mocks stay deterministic under the production
    // server. e2e/80-service-worker-runtime.spec.ts (nightly) re-enables
    // service workers for itself to test sw.js in a real browser (PRC-L253).
    serviceWorkers: 'block',
  },
  // `pnpm test:e2e` only installs Chromium. Keep the full matrix available
  // locally via PLAYWRIGHT_ALL_BROWSERS=1; CI stays Chromium-only so we
  // don't fail hundreds of specs on missing Firefox/WebKit binaries.
  projects: process.env.PLAYWRIGHT_ALL_BROWSERS
    ? [
        // Desktop browsers (Volume 12 §3.3 — Chrome, Edge, Safari, Firefox)
        {
          name: 'chromium',
          use: { ...devices['Desktop Chrome'] },
        },
        {
          name: 'firefox',
          use: { ...devices['Desktop Firefox'] },
        },
        {
          name: 'webkit',
          use: { ...devices['Desktop Safari'] },
        },
        // Mobile devices (Volume 12 §3.2 — iPhone-size, Android phone)
        {
          name: 'mobile-chrome',
          use: { ...devices['Pixel 5'] },
        },
        {
          name: 'mobile-safari',
          use: { ...devices['iPhone 13'] },
        },
        // Tablet (Volume 12 §3.2 — iPad-size). Force Chromium so CI does not
        // need a WebKit install (device preset defaults to webkit).
        {
          name: 'tablet',
          use: {
            ...devices['iPad (gen 7)'],
            defaultBrowserType: 'chromium',
            browserName: 'chromium',
          },
        },
      ]
    : [
        {
          name: 'chromium',
          use: { ...devices['Desktop Chrome'] },
        },
        // G-723 — always register tablet + Pixel so visual-regression.yml can
        // capture iPad / phone baselines without PLAYWRIGHT_ALL_BROWSERS.
        {
          name: 'mobile-chrome',
          use: { ...devices['Pixel 5'] },
        },
        {
          name: 'tablet',
          use: {
            ...devices['iPad (gen 7)'],
            defaultBrowserType: 'chromium',
            browserName: 'chromium',
          },
        },
      ],
  webServer: process.env.PLAYWRIGHT_BASE_URL
    ? undefined
    : {
        // `next start` when CI has already built, `next dev` otherwise. The decision and
        // the reasoning live in `./e2e/web-server-command.ts` — including why gating on
        // `process.env.CI` alone was wrong and took two CI gates down.
        command: resolveWebServerCommand({
          ci: Boolean(process.env.CI),
          // Resolved from this file, not `process.cwd()`: Playwright loads the config
          // as an ES module (so `__dirname` does not exist) and the working directory
          // differs between a turbo-driven run and a direct `playwright test`.
          hasProductionBuild: existsSync(new URL('.next/BUILD_ID', import.meta.url)),
          host: HOST,
          port: PORT,
        }),
        url: BASE_URL,
        reuseExistingServer: !process.env.CI,
        timeout: 120_000,
        stdout: 'ignore',
        stderr: 'pipe',
      },
});
