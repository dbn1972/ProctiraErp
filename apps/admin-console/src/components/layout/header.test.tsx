import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth', () => ({
  signOut: vi.fn(),
  PLATFORM_ROLE_LABELS: { platform_admin: 'Platform admin' },
}));

import { Header } from './header';

// AIT-T11-009 (WCAG 1.4.10 Reflow): at 200 % zoom (640 CSS px, 240 px of it the sidebar) the
// header must reflow instead of pushing Sign out outside the viewport. The t11 zoom check
// measures the layout; this pins the classes that make the header reflow.
describe('admin console Header reflow', () => {
  const html = renderToStaticMarkup(
    <Header email="platform-operator@example.test" role={'platform_admin' as never} />,
  );
  const classesOf = (pattern: RegExp) => html.match(pattern)?.[1]?.split(/\s+/) ?? [];

  it('wraps onto a second row and has no fixed height', () => {
    const header = classesOf(/<header class="([^"]*)"/);
    expect(header).toContain('flex-wrap');
    expect(header).not.toContain('h-14');
  });

  it('truncates the email and never shrinks Sign out', () => {
    const email = classesOf(/<span class="([^"]*)" title="platform-operator@example.test"/);
    expect(email).toEqual(expect.arrayContaining(['truncate', 'min-w-0']));
    const button = classesOf(/<button[^>]*class="([^"]*)"[^>]*>(?:(?!<\/button>).)*Sign out/);
    expect(button).toContain('shrink-0');
  });
});
