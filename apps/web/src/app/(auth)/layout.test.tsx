import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import AuthLayout from './layout';

// AIT-T11-013 (twin AIT-T11-015): the ten sign-in, MFA, password and OAuth screens had no
// main landmark, so the t11 skip-link and landmark checks failed. Exactly one <main> wraps
// every (auth) screen.
describe('(auth) AuthLayout', () => {
  it('renders the auth screens inside one main landmark', () => {
    const html = renderToStaticMarkup(
      <AuthLayout>
        <h1>Sign in</h1>
      </AuthLayout>,
    );
    expect(html.match(/<main[\s>]/g)).toHaveLength(1);
    expect(html).toMatch(/^<main[^>]*><h1>Sign in<\/h1><\/main>$/);
  });

  // PRT-T08-3: in the browser `children` is Next's layout router, a client reference that
  // can suspend while its chunk or RSC row loads. When <main> is its direct parent, the
  // React bundled with Next 15.5 replays <main> without rewinding the hydration cursor
  // (react/react#35210, fixed upstream in #35494): React error #418, the whole page is
  // re-rendered on the client and anything typed into the sign-in form is lost (T8,
  // Firefox). A keyed Fragment is its own fiber, so the suspension and replay happen on
  // it, and replaying a Fragment does not move the cursor. The HTML stays the same.
  it('puts a keyed Fragment between <main> and the route content', () => {
    const page = <h1>Sign in</h1>;
    const tree = AuthLayout({ children: page }) as React.ReactElement<{
      children: React.ReactElement<{ children: React.ReactNode }>;
    }>;
    expect(tree.type).toBe('main');
    const child = tree.props.children;
    expect(child.type).toBe(React.Fragment);
    expect(child.key).not.toBeNull();
    expect(child.props.children).toBe(page);
  });
});
