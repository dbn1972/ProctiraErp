'use client';

import { LogOut } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { signOut, type PlatformRole, PLATFORM_ROLE_LABELS } from '@/lib/auth';

interface HeaderProps {
  email: string;
  role?: PlatformRole;
}

/**
 * Top header of the admin shell — shows operator identity and role.
 *
 * AIT-T11-009 (WCAG 1.4.10 Reflow): at 200 % zoom the shell has about 400 CSS px beside the
 * sidebar, so the header wraps onto a second row and the email truncates instead of pushing
 * Sign out past the right edge.
 */
export function Header({ email, role }: HeaderProps) {
  const roleLabel = role ? PLATFORM_ROLE_LABELS[role] : 'Operator';

  return (
    <header className="flex min-h-14 flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b border-border bg-[hsl(var(--card))] px-6 py-2">
      <div className="flex min-w-0 items-center gap-3">
        <p className="text-sm font-semibold uppercase tracking-wider text-muted-foreground">
          Platform Admin Console
        </p>
        <Badge variant="info" className="ml-2">
          {roleLabel}
        </Badge>
      </div>

      <div className="ms-auto flex min-w-0 items-center gap-3">
        <span className="min-w-0 truncate text-sm text-foreground" title={email}>
          {email}
        </span>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="shrink-0"
          onClick={() => signOut('/login')}
        >
          <LogOut className="me-2 h-4 w-4" aria-hidden="true" />
          Sign out
        </Button>
      </div>
    </header>
  );
}
