import { expect, test } from '@playwright/test';
import { signInWithGatewaySession } from './fixtures/auth';
import { runAxe } from './helpers/axe';

const BACKEND_READY = !!process.env.E2E_BACKEND_READY;

/**
 * Critical journey J10: switch to Arabic → the layout flips to RTL → module navigation
 * still works and the RTL students list passes WCAG 2.1 AA.
 *
 * PRT-T08-2: rewritten against the current header. The switcher is the "Select language"
 * button (data-testid language-selector) and each language is a menuitemradio.
 */
test.describe('Critical journey: language switch → RTL layout → module navigation', () => {
  test.skip(
    !BACKEND_READY,
    'E2E_BACKEND_READY is not set; skipping live-backend e2e test. See e2e/README.md.',
  );

  test('switching to Arabic flips layout to RTL and translated nav still works', async ({
    page,
  }) => {
    await signInWithGatewaySession(page);

    const switcher = page.getByTestId('language-selector').first();
    await expect(switcher).toHaveAttribute('data-current-locale', 'en');
    await switcher.click();
    await page.getByRole('menuitemradio', { name: 'العربية' }).click();

    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl', { timeout: 10_000 });
    await expect(page.locator('html')).toHaveAttribute('lang', /^ar(-|$)/);
    await expect(page.getByTestId('language-selector').first()).toHaveAttribute(
      'data-current-locale',
      'ar',
    );

    // Below 1024px the sidebar is a drawer. Open it before reading nav links.
    const menu = page.getByTestId('desktop-shell-menu');
    if (await menu.isVisible()) await menu.click();
    // The Students entry is translated (ar.json "students": "الطلاب").
    await expect(page.getByRole('link', { name: 'الطلاب' }).first()).toBeVisible({
      timeout: 10_000,
    });

    // Module navigation still works in RTL, and the choice survives the navigation.
    await page.goto('/students', { waitUntil: 'load' });
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    await expect(page.getByRole('main')).toBeVisible();
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();

    // Task 56.7: the RTL students list must also pass WCAG 2.1 AA.
    await runAxe(page, { checkpointLabel: 'RTL /students' });
  });
});
