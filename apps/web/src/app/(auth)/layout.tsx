/**
 * Auth layout for unauthenticated routes (login, MFA, password reset, OAuth
 * callback). Centers the content on a light slate background and uses the
 * full viewport. The login page itself overrides this with a split-screen.
 *
 * AIT-T11-013 (WCAG 1.3.1 / 2.4.1): the panel is the page's main landmark; these
 * screens have no shell navigation to skip.
 */
export default function AuthLayout({ children }: { children: React.ReactNode }) {
  return <main className="min-h-screen bg-slate-50 text-foreground">{children}</main>;
}
