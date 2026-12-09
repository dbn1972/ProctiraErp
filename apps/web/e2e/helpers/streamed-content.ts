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

const waitsOnNavigation = new WeakSet<Page>();

/**
 * Make every later `page.goto` / `page.reload` on `page` end with
 * {@link waitForStreamedContent}, so no strict locator after a navigation can resolve in the
 * hidden-copy window. Per-test calls (E3C-N5) left the class open: scratch `next start` nightlies
 * failed 1-3 other tests per run on the same strict-mode violation (review S3-1). The session
 * helpers call this once per page; calling it again is a no-op. A navigation that throws (for
 * example a download) rethrows before the wait. This wait never fails a test by itself.
 */
export function waitForStreamedContentOnNavigation(page: Page): void {
  // Unit tests pass a stub page with only `context()`.
  if (waitsOnNavigation.has(page) || typeof page.goto !== 'function') return;
  waitsOnNavigation.add(page);
  const goto = page.goto.bind(page);
  const reload = page.reload.bind(page);
  // Best effort: Next's not-found response for an unknown id keeps a hidden `S:` node for good
  // (spec 38 `/academic-periods/[id]/calendar shows not-found`), so after the timeout the
  // test's own assertions decide. Explicit waitForStreamedContent calls still fail.
  const settle = () => waitForStreamedContent(page, 10_000).catch(() => undefined);
  page.goto = async (...args: Parameters<Page['goto']>) => {
    const response = await goto(...args);
    await settle();
    return response;
  };
  page.reload = async (...args: Parameters<Page['reload']>) => {
    const response = await reload(...args);
    await settle();
    return response;
  };
}
