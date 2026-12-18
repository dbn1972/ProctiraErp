/**
 * @vitest-environment jsdom
 *
 * AIT-T11-010 (WCAG 3.1.1): the parent and student portal screens showed no text in the
 * selected Indian language, because the portal shells hard-coded English. The shells now read
 * their title, navigation labels and Sign out from the `portal` catalogue namespace, so every
 * portal screen shows the locale's script (the t11 indic check needs at least 20 characters).
 */
import { describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';
import React from 'react';
import { NextIntlClientProvider } from 'next-intl';

import ar from '@/messages/ar.json';
import bn from '@/messages/bn.json';
import en from '@/messages/en.json';
import gu from '@/messages/gu.json';
import hi from '@/messages/hi.json';
import kn from '@/messages/kn.json';
import mr from '@/messages/mr.json';
import ta from '@/messages/ta.json';
import te from '@/messages/te.json';

let mockPathname = '/parent';
vi.mock('next/navigation', () => ({ usePathname: () => mockPathname }));
vi.mock('next/link', () => ({
  default: ({
    href,
    children,
    ...props
  }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));
vi.mock('@/providers/BrandConfigProvider', () => ({
  useBrand: () => ({ name: 'Test School', brand: { name: 'Test School' }, loading: false }),
}));
vi.mock('@/lib/auth', () => ({ signOut: vi.fn() }));

import { ParentPortalShell } from './ParentPortalShell';
import { StudentPortalShell } from './StudentPortalShell';

/** Same script ranges as the t11 indic check (tools/aitest t11 checks.ts). */
const SCRIPTS = {
  hi: [/[\u0900-\u097F]/gu, hi],
  mr: [/[\u0900-\u097F]/gu, mr],
  ta: [/[\u0B80-\u0BFF]/gu, ta],
  te: [/[\u0C00-\u0C7F]/gu, te],
  bn: [/[\u0980-\u09FF]/gu, bn],
  gu: [/[\u0A80-\u0AFF]/gu, gu],
  kn: [/[\u0C80-\u0CFF]/gu, kn],
  ar: [/[\u0600-\u06FF]/gu, ar],
} as const;

function renderShell(Shell: typeof ParentPortalShell, locale: string, messages: unknown) {
  return render(
    <NextIntlClientProvider locale={locale} messages={messages as typeof en}>
      <Shell>
        <p>content</p>
      </Shell>
    </NextIntlClientProvider>,
  );
}

describe.each([
  { shell: 'ParentPortalShell', Shell: ParentPortalShell, path: '/parent' },
  { shell: 'StudentPortalShell', Shell: StudentPortalShell, path: '/student' },
])('$shell in Indian languages (AIT-T11-010)', ({ Shell, path }) => {
  it.each(Object.entries(SCRIPTS))(
    '%s: the shell text is in the locale script',
    (locale, entry) => {
      mockPathname = path;
      const [script, messages] = entry;
      const { container, unmount } = renderShell(Shell, locale, messages);
      const count = (container.textContent ?? '').match(script)?.length ?? 0;
      expect(count).toBeGreaterThanOrEqual(20);
      unmount();
    },
  );

  it('en: keeps the English labels the manual and e2e specs use', () => {
    mockPathname = path;
    const { getAllByText, getByText, unmount } = renderShell(Shell, 'en', en);
    expect(getByText('Sign out')).toBeTruthy();
    expect(getAllByText(path === '/parent' ? 'Family portal' : 'Student portal').length).toBe(1);
    expect(getAllByText('Attendance').length).toBeGreaterThanOrEqual(1);
    unmount();
  });
});

describe('portal catalogue parity (AIT-T11-010)', () => {
  const leaves = (o: unknown, prefix = ''): string[] =>
    o && typeof o === 'object'
      ? Object.entries(o).flatMap(([k, v]) => leaves(v, `${prefix}${k}.`))
      : [prefix.slice(0, -1)];
  it.each(Object.entries(SCRIPTS))('%s has every portal key, none empty', (_locale, entry) => {
    const messages = entry[1] as { portal: unknown };
    expect(leaves(messages.portal).sort()).toEqual(leaves(en.portal).sort());
    for (const key of leaves(messages.portal)) {
      const value = key
        .split('.')
        .reduce<unknown>((o, part) => (o as Record<string, unknown>)[part], messages.portal);
      expect(typeof value === 'string' && value.trim().length > 0, key).toBe(true);
    }
  });
});
