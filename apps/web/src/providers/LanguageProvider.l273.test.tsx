/**
 * @vitest-environment jsdom
 *
 * PRC-L273 — locale changes are announced, a failed catalog load reverts to
 * the previous locale instead of showing raw keys, the choice is written to
 * the `locale` cookie the server reads, and each signed-in user's locale is
 * kept and restored on a shared device.
 */
import { act, render, renderHook, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import enMessages from '../messages/en.json';

const auth = vi.hoisted(() => ({ user: null as { id: string } | null }));
vi.mock('./AuthProvider', () => ({ useAuth: () => auth }));

import {
  FALLBACK_LANGUAGE_STORAGE_KEY,
  LanguageProvider,
  useLanguage,
  userLocaleStorageKey,
  type TranslationMap,
} from './LanguageProvider';
import { LocaleUserSync } from './LocaleUserSync';

function Wrapper({ children }: { children: React.ReactNode }) {
  return (
    <LanguageProvider messagesByLocale={{ en: enMessages as TranslationMap }}>
      {children}
    </LanguageProvider>
  );
}

function clearCookie() {
  document.cookie = 'locale=; Path=/; Max-Age=0';
}

beforeEach(() => {
  window.localStorage.clear();
  clearCookie();
  auth.user = null;
});
afterEach(() => {
  clearCookie();
});

describe('LanguageProvider locale change (PRC-L273)', () => {
  it('announces the new language once its catalog has loaded', async () => {
    const { result } = renderHook(() => useLanguage(), { wrapper: Wrapper });
    act(() => result.current.setLocale('ta'));
    await waitFor(() => expect(screen.getByTestId('language-announcer')).toHaveTextContent('தமிழ்'));
    expect(screen.getByTestId('language-announcer')).toHaveAttribute('role', 'status');
    expect(result.current.locale).toBe('ta');
  });

  it('reverts to the previous locale and says so when the catalog cannot load', async () => {
    const { result } = renderHook(() => useLanguage(), { wrapper: Wrapper });
    // `he` is a known RTL code but ships no messages/he.json, so the import fails.
    act(() => result.current.setLocale('he'));
    await waitFor(() => expect(result.current.locale).toBe('en'));
    expect(document.documentElement.lang).toBe('en');
    expect(document.documentElement.dir).toBe('ltr');
    expect(window.localStorage.getItem(FALLBACK_LANGUAGE_STORAGE_KEY)).toBe('en');
    expect(screen.getByTestId('language-announcer')).toHaveTextContent(
      'Could not load he. The language was not changed.',
    );
    expect(result.current.t('common.save')).toBe('Save');
  });

  it('writes the locale cookie the server reads', () => {
    const { result } = renderHook(() => useLanguage(), { wrapper: Wrapper });
    act(() => result.current.setLocale('en'));
    expect(document.cookie).toContain('locale=en');
  });
});

describe('LocaleUserSync (PRC-L273)', () => {
  function SyncHarness() {
    return (
      <Wrapper>
        <LocaleUserSync />
        <Probe />
      </Wrapper>
    );
  }
  let latest: ReturnType<typeof useLanguage> | null = null;
  function Probe() {
    latest = useLanguage();
    return <span data-testid="locale">{latest.locale}</span>;
  }

  it("restores a signed-in user's saved locale and saves later changes for that user", async () => {
    const key = userLocaleStorageKey(FALLBACK_LANGUAGE_STORAGE_KEY, 'user-a');
    window.localStorage.setItem(key, 'hi');
    auth.user = { id: 'user-a' };
    render(<SyncHarness />);
    await waitFor(() => expect(screen.getByTestId('locale')).toHaveTextContent('hi'));

    act(() => latest!.setLocale('ta'));
    await waitFor(() => expect(window.localStorage.getItem(key)).toBe('ta'));
  });

  it("stores the current locale for a user who has none saved, without touching others'", async () => {
    window.localStorage.setItem(
      userLocaleStorageKey(FALLBACK_LANGUAGE_STORAGE_KEY, 'user-b'),
      'kn',
    );
    auth.user = { id: 'user-c' };
    render(<SyncHarness />);
    await waitFor(() =>
      expect(
        window.localStorage.getItem(userLocaleStorageKey(FALLBACK_LANGUAGE_STORAGE_KEY, 'user-c')),
      ).toBe('en'),
    );
    expect(screen.getByTestId('locale')).toHaveTextContent('en');
    expect(
      window.localStorage.getItem(userLocaleStorageKey(FALLBACK_LANGUAGE_STORAGE_KEY, 'user-b')),
    ).toBe('kn');
  });
});
