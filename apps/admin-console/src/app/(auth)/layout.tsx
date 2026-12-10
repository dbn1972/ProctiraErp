/**
 * Auth layout — full-bleed branded panel for /login and /forbidden.
 *
 * AIT-T11-012 (WCAG 1.3.1 / 2.4.1): the panel is the page's main landmark; these screens have
 * no shell navigation to skip.
 */
export default function AuthLayout({ children }: { children: React.ReactNode }) {
  return <main className="min-h-screen bg-secondary text-foreground">{children}</main>;
}
