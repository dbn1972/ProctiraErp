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
});
