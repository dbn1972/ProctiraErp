import { expect, type Page } from '@playwright/test';

/**
 * React's streamed server render parks a Suspense boundary's content in a hidden
 * `<div hidden id="S:n">` and an inline script moves it into place. On a deployed
 * `next start` (UAT, E3C-N5 / UATENV-D49) the revealed node and that hidden copy are both in
 * the DOM for about 0.3-1 s after `domcontentloaded` or `load`, so a strict locator that
 * resolves in that window fails at once with "resolved to 2 elements". Users never see the
 * hidden copy (not rendered, not in the accessibility tree).
 */
export const HIDDEN_STREAM_SELECTOR = '[hidden][id^="S:"]';

/**
 * Wait until React has revealed every streamed boundary (no hidden `S:` container left).
 * Call after `page.goto` / `page.reload` and before strict single-node assertions. A
 * boundary that never reveals fails here: the user would not see that content either.
 */
export async function waitForStreamedContent(page: Page, timeout = 15_000): Promise<void> {
  await expect
    .poll(() => page.locator(HIDDEN_STREAM_SELECTOR).count(), {
      message: `streamed content still hidden (${HIDDEN_STREAM_SELECTOR}) after ${timeout} ms`,
      timeout,
    })
    .toBe(0);
}
