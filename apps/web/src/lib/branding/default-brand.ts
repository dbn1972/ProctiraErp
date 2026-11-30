/**
 * The platform's default brand — the single place the default brand name is
 * written (PRC-L300).
 *
 * Everything else reads the brand from `useBrand()` (client), from the
 * published tenant theme (server), or from this constant when no tenant brand
 * is known (storage-key fallbacks, metadata defaults, boot scripts).
 *
 * This is a plain module, not `'use client'`, so Server Components, the
 * middleware and inline boot scripts can read the values. (A `'use client'`
 * module's runtime exports become client-reference proxies on the server.)
 */
import type { Brand } from '@/providers/BrandConfigProvider';

/** Canonical fallback brand, used when no tenant brand is available (Requirement 43.4). */
export const DEFAULT_BRAND: Brand = {
  name: 'ProctiraERP',
  shortName: 'proctira',
  slug: 'proctira',
  logo: { url: '/logo.svg', alt: 'ProctiraERP' },
  favicon: '/favicon.ico',
  primary_color: 'hsl(222, 47%, 31%)',
  accent_color: 'hsl(174, 62%, 40%)',
  login_background: 'linear-gradient(135deg, hsl(222, 47%, 22%), hsl(222, 47%, 40%))',
  document_title_template: '{page} | {brand}',
};

/** Prefix for browser storage keys when no tenant brand is in scope. */
export const DEFAULT_BRAND_STORAGE_PREFIX = DEFAULT_BRAND.shortName;
