/**
 * @vitest-environment jsdom
 *
 * PRT-T08-5: `signOut()` must not leave the user looking signed out while the session
 * is still live. When `POST /api/auth/logout` fails (CSRF 403, 5xx, network error) the
 * route never revoked the session upstream and never cleared the httpOnly auth cookies,
 * so the browser goes to the GET logout route instead, which does both and then
 * redirects to /login.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/sw/purge', () => ({ purgeServiceWorkerCaches: vi.fn(async () => undefined) }));
vi.mock('@/lib/draft/storage', () => ({ purgeAllDrafts: vi.fn() }));
vi.mock('@/lib/sync/identity', () => ({ setSyncIdentity: vi.fn() }));
vi.mock('@/lib/sync/syncQueue', () => ({ clearSyncQueue: vi.fn(async () => undefined) }));

import { purgeServiceWorkerCaches } from '@/lib/sw/purge';
import { purgeAllDrafts } from '@/lib/draft/storage';
import { AUTH_ENDPOINTS, signOut } from './session';

const originalFetch = globalThis.fetch;
const originalLocation = window.location;
let href = '';

beforeEach(() => {
  href = '';
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: {
      ...originalLocation,
      get href() {
        return href;
      },
      set href(v: string) {
        href = v;
      },
    },
  });
  vi.mocked(purgeServiceWorkerCaches).mockClear();
  vi.mocked(purgeAllDrafts).mockClear();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  Object.defineProperty(window, 'location', { configurable: true, value: originalLocation });
});

function logoutAnswers(response: Response | Error) {
  const calls: Array<{ url: string; method?: string }> = [];
  globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(url), method: init?.method });
    if (response instanceof Error) throw response;
    return response;
  }) as typeof fetch;
  return calls;
}

describe('signOut (PRT-T08-5)', () => {
  it('goes to /login after the POST logout succeeds', async () => {
    const calls = logoutAnswers(new Response('{"success":true}', { status: 200 }));
    await signOut('/login');
    expect(calls).toEqual([{ url: AUTH_ENDPOINTS.LOGOUT, method: 'POST' }]);
    expect(href).toBe('/login');
  });

  it('falls back to the GET logout route when the POST is refused (403 CSRF)', async () => {
    logoutAnswers(new Response('{"error":"csrf"}', { status: 403 }));
    await signOut('/login');
    expect(href).toBe(AUTH_ENDPOINTS.LOGOUT);
  });

  it('falls back to the GET logout route on a 5xx', async () => {
    logoutAnswers(new Response('', { status: 502 }));
    await signOut('/login');
    expect(href).toBe(AUTH_ENDPOINTS.LOGOUT);
  });

  it('falls back to the GET logout route when the POST throws (network error)', async () => {
    logoutAnswers(new TypeError('Failed to fetch'));
    await signOut('/login');
    expect(href).toBe(AUTH_ENDPOINTS.LOGOUT);
  });

  it('still purges local caches and drafts when the POST fails', async () => {
    logoutAnswers(new Response('', { status: 403 }));
    await signOut('/login');
    expect(purgeServiceWorkerCaches).toHaveBeenCalledTimes(1);
    expect(purgeAllDrafts).toHaveBeenCalledTimes(1);
  });
});
