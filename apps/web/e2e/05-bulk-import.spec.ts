import { expect, test } from '@playwright/test';
import { signInWithGatewaySession } from './fixtures/auth';
import {
  BACKEND_READY,
  buildImportWorkbook,
  deleteTagged,
  newTag,
  searchStudents,
  stAdmin,
  utcDate,
  waitForReact,
} from './fixtures/students-screens';

/**
 * Critical journey J9: Excel import → error review → only the valid row is imported.
 *
 * PRT-T08-2: rewritten against the current screen. /students/import validates on
 * "Start import", asks for confirmation, then reports the counts and a validation-error
 * table; there is no separate preview step any more.
 */
test.describe('Critical journey: Excel import → error review → confirm import', () => {
  test.skip(
    !BACKEND_READY,
    'E2E_BACKEND_READY is not set; skipping live-backend e2e test. See e2e/README.md.',
  );

  test('importing a workbook with one valid and one invalid row imports only the valid row', async ({
    page,
    request,
  }) => {
    test.slow();
    const tag = newTag();
    const admin = stAdmin(`j9-admin-${tag}`);
    const prefix = `St${tag}M`;
    const dob = utcDate(-(9 * 365 + 20));
    try {
      const workbook = await buildImportWorkbook([
        { first_name: `${prefix}1`, last_name: 'Valid', date_of_birth: dob, gender: 'female' },
        // No first name: the row is reported, not imported.
        { first_name: '', last_name: `${prefix} Invalid`, date_of_birth: dob },
      ]);
      await signInWithGatewaySession(page, admin);
      await page.goto('/students/import', { waitUntil: 'load' });
      await expect(page.getByRole('heading', { level: 1, name: /import/i })).toBeVisible();
      await waitForReact(page.locator('#import-file'));
      await page.locator('#import-file').setInputFiles({
        name: `j9-${tag}.xlsx`,
        mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        buffer: workbook,
      });
      await page.getByRole('button', { name: 'Start import' }).click();
      await page.getByTestId('bulk-import-confirm-confirm').click();

      await expect(
        page.getByRole('status').filter({ hasText: 'Imported 1 of 2 rows.' }),
      ).toBeVisible({ timeout: 60_000 });
      const errors = page.getByRole('table', { name: 'Validation errors' });
      await expect(errors.getByRole('row')).toHaveCount(2);
      await expect(errors.getByRole('row').nth(1).getByRole('cell').nth(1)).toHaveText(
        'first_name',
      );

      const stored = await searchStudents(request, admin, prefix);
      expect(stored.map((r) => `${r.firstName} ${r.lastName}`)).toEqual([`${prefix}1 Valid`]);
      await page.goto(`/students?search=${prefix}`, { waitUntil: 'load' });
      await expect(page.getByTestId('student-row-name')).toHaveCount(1);
      await expect(page.getByRole('link', { name: `${prefix}1 Valid`, exact: true })).toBeVisible();
    } finally {
      await deleteTagged(request, admin, prefix);
    }
  });
});
