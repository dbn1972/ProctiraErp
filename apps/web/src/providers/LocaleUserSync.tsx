'use client';

/**
 * LocaleUserSync — per-user locale persistence (PRC-L273, topic 21 Option A).
 *
 * `LanguageProvider` persists the active locale per browser. On a shared
 * device (school office, computer lab) the next person to sign in would
 * inherit the previous user's language. This component tells the provider
 * who is signed in; the provider then keeps a copy of the locale for that
 * user and restores it when the same user signs in again on this device.
 *
 * Renders nothing. Mounted inside `<AuthProvider>` (see `AppProviders`).
 */
import { useEffect } from 'react';

import { useAuth } from './AuthProvider';
import { useLanguage } from './LanguageProvider';

export function LocaleUserSync(): null {
  const { user } = useAuth();
  const { bindUser } = useLanguage();
  const userId = user?.id ?? null;

  useEffect(() => {
    bindUser(userId);
  }, [userId, bindUser]);

  return null;
}
