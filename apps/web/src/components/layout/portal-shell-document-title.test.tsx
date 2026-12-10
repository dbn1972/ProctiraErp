/**
 * @vitest-environment jsdom
 *
 * UATENV-D32 (parent and student portals): the browser tab names the school.
 *
 * The (parent) and (student) layouts render no page-level <DocumentTitle>, so
 * before this fix the root layout's static "ProctiraERP" title showed on every
 * portal page. Each shell now sets the title from its active tab and the
 * session school's brand name, which `/api/v1/tenant/branding` returns since
 * #803. When that route's host rule does not apply (the inbound host does not
 * match the session tenant), it passes the theme body through without a name,
 * and the tab must not show any school.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, waitFor } from '@testing-library/react';
import React from 'react';

import { NextIntlClientProvider } from 'next-intl';
import en from '@/messages/en.json';

/** The shells read their labels from the catalogue (AIT-T11-010). */
function EnIntl({ children }: { children: React.ReactNode }) {
  return (
    <NextIntlClientProvider locale="en" messages={en}>
      {children}
    </NextIntlClientProvider>
  );
}

let mockPathname = '/parent';

vi.mock('next/navigation', () => ({
  usePathname: () => mockPathname,
}));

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

vi.mock('@/lib/auth', () => ({
  signOut: vi.fn(),
}));

import {
  BrandConfigProvider,
  clearBrandCache,
  DEFAULT_BRAND,
} from '@/providers/BrandConfigProvider';
import { ParentPortalShell } from './ParentPortalShell';
import { StudentPortalShell } from './StudentPortalShell';

const SCHOOL = 'Sunrise Public School';

/** Body the #803 branding route returns when the session school's public brand applies. */
const BRANDED_BODY = { tokens: {}, revision: 3, name: SCHOOL, slug: 'sunrise' };
/** Body when the host rule does not apply: the gateway theme passes through without a name. */
const THEME_ONLY_BODY = { tokens: {}, revision: 3 };

function stubBrandingResponse(body: unknown) {
  const fetchMock = vi.fn(async () => ({
    ok: true,
    status: 200,
    json: async () => body,
  }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function renderShell(Shell: typeof ParentPortalShell) {
  return render(
    <BrandConfigProvider>
      <Shell>
        <p>content</p>
      </Shell>
    </BrandConfigProvider>,
    { wrapper: EnIntl },
  );
}

beforeEach(() => {
  clearBrandCache();
  document.title = DEFAULT_BRAND.name;
  document.head.innerHTML = '';
  document.body.innerHTML = '';
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe.each([
  {
    shell: 'ParentPortalShell',
    Shell: ParentPortalShell,
    home: '/parent',
    tab: '/parent/fees',
    tabLabel: 'Fees',
    homeLabel: 'Home',
  },
  {
    shell: 'StudentPortalShell',
    Shell: StudentPortalShell,
    home: '/student',
    tab: '/student/attendance',
    tabLabel: 'Attendance',
    homeLabel: 'Today',
  },
])('$shell document title (UATENV-D32)', ({ Shell, home, tab, tabLabel, homeLabel }) => {
  it('ends with the school name from the branding response', async () => {
    const fetchMock = stubBrandingResponse(BRANDED_BODY);
    mockPathname = home;
    renderShell(Shell);
    await waitFor(() => {
      expect(document.title).toBe(`${homeLabel} | ${SCHOOL}`);
    });
    expect(fetchMock).toHaveBeenCalledWith('/api/v1/tenant/branding', expect.anything());
  });

  it('names the active portal tab before the school', async () => {
    stubBrandingResponse(BRANDED_BODY);
    mockPathname = tab;
    renderShell(Shell);
    await waitFor(() => {
      expect(document.title).toBe(`${tabLabel} | ${SCHOOL}`);
    });
    expect(document.title.endsWith(`| ${SCHOOL}`)).toBe(true);
  });

  it('shows no school name when the branding host rule does not apply', async () => {
    stubBrandingResponse(THEME_ONLY_BODY);
    mockPathname = tab;
    renderShell(Shell);
    await waitFor(() => {
      expect(document.title).toBe(`${tabLabel} | ${DEFAULT_BRAND.name}`);
    });
    expect(document.title).not.toContain(SCHOOL);
  });
});
