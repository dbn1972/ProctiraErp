import { Fragment } from 'react';

/**
 * Auth layout for unauthenticated routes (login, MFA, password reset, OAuth
 * callback). Centers the content on a light slate background and uses the
 * full viewport. The login page itself overrides this with a split-screen.
 *
 * AIT-T11-013 (WCAG 1.3.1 / 2.4.1): the panel is the page's main landmark; these
 * screens have no shell navigation to skip.
 *
 * PRT-T08-3: `children` is Next's layout router, a client reference that can
 * suspend during hydration. The React bundled with Next 15.5 replays a host
 * element that suspended without rewinding the hydration cursor
 * (react/react#35210), which fails hydration (#418) and re-renders the page,
 * losing what the user typed. The keyed Fragment takes the suspension instead;
 * it renders no markup. Remove it once the bundled react-dom has #35494.
 */
export default function AuthLayout({ children }: { children: React.ReactNode }) {
  return (
    <main className="min-h-screen bg-slate-50 text-foreground">
      <Fragment key="auth-route">{children}</Fragment>
    </main>
  );
}
