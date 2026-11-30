/**
 * Authoring helper for persona scripts: signs a UAT role user in through the
 * app's sign-in form and prints, for each address, the headings, buttons,
 * links, field labels and alerts on screen. A script author uses it to compare
 * the manual with the app before writing an `alt` (no data is changed).
 *
 *   AITEST_STACK_STATE=<state.json> pnpm --filter @proctira/aitest exec tsx \
 *     src/tracks/t12-persona-uat/explore.ts --user uat-bursar [--app web] [--shots <dir>] /fees /fees/invoices
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { chromium } from '@playwright/test';

import { loadStackContext } from '../../foundation/index.js';

import { screenSummary } from './runner.js';
import { passwordFor, usernameFor } from './setup.js';

// Each labelled form control: label, tag, role and the first options of a list.
const CONTROLS_JS = `(() => [...document.querySelectorAll('input,select,textarea,[role=combobox]')]
  .filter((e) => e.getBoundingClientRect().width > 0)
  .map((e) => {
    const id = e.id;
    const lab = (id && document.querySelector('label[for="' + id + '"]')) || e.closest('label');
    const name = (e.getAttribute('aria-label') || (lab && lab.innerText) || e.getAttribute('placeholder') || e.name || '').replace(/\\s+/g, ' ').trim();
    const opts = e.tagName === 'SELECT' ? [...e.options].slice(0, 4).map((o) => o.text.trim() + '=' + o.value.slice(0, 8)).join(',') : '';
    return name + '<' + e.tagName.toLowerCase() + (e.getAttribute('role') ? ' ' + e.getAttribute('role') : '') + (e.type ? ' ' + e.type : '') + '>' + (opts ? '[' + opts + ']' : '');
  }).join(' | '))()`;

async function main(argv: string[]): Promise<void> {
  const arg = (name: string) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv.splice(i, 2)[1] : undefined;
  };
  const user = arg('--user');
  const app = (arg('--app') ?? 'web') as 'web' | 'admin-console' | 'registration-portal';
  const shots = arg('--shots');
  if (!user) throw new Error('--user is required');
  const ctx = loadStackContext();
  const base = ctx.webUrl(app);
  const browser = await chromium.launch();
  try {
    const page = await (
      await browser.newContext({ viewport: { width: 1440, height: 900 } })
    ).newPage();
    await page.goto(new URL('/login', base).toString());
    const email = app === 'admin-console' ? 'Email' : 'Email Address';
    await page.getByLabel(email, { exact: true }).fill(usernameFor(user));
    await page.getByLabel('Password', { exact: true }).fill(passwordFor(ctx, user));
    await page.getByRole('button', { name: /^sign in$/i }).click();
    await page.waitForLoadState('networkidle').catch(() => undefined);
    process.stdout.write(`signed in: ${await screenSummary(page)}\n`);
    for (const [i, path] of argv.entries()) {
      await page.goto(new URL(path, base).toString());
      await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => undefined);
      process.stdout.write(`\n${path}: ${await screenSummary(page)}\n`);
      process.stdout.write(
        `controls: ${String(await page.evaluate(CONTROLS_JS).catch(() => ''))}\n`,
      );
      if (shots) {
        mkdirSync(shots, { recursive: true });
        await page.screenshot({ path: join(shots, `${user}-${i}.png`), fullPage: true });
      }
    }
  } finally {
    await browser.close();
  }
}

main(process.argv.slice(2)).catch((err: unknown) => {
  process.stderr.write(`${(err as Error).message}\n`);
  process.exit(1);
});
