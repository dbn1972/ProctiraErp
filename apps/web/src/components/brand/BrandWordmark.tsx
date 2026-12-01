'use client';

/**
 * Tenant brand name for Server Component pages (PRC-L300).
 *
 * Server pages cannot call `useBrand()`, so they render these small client
 * components instead of a hard-coded product name. Both read the brand from
 * `<BrandConfigProvider>` (mounted in the root layout) and fall back to the
 * default brand outside it.
 */
import { DEFAULT_BRAND } from '@/lib/branding/default-brand';
import { useOptionalBrand } from '@/providers/BrandConfigProvider';

function useBrandName(): string {
  return useOptionalBrand()?.brand.name ?? DEFAULT_BRAND.name;
}

/** The brand name as plain text. */
export function BrandName() {
  return <>{useBrandName()}</>;
}

/**
 * The brand name as a wordmark. A trailing "ERP" is accented, as in the
 * default design; any other name renders unstyled.
 */
export function BrandWordmark({ accentClassName }: { accentClassName?: string }) {
  const name = useBrandName();
  const match = /^(.+?)(ERP)$/.exec(name);
  if (!match) return <>{name}</>;
  return (
    <>
      {match[1]}
      <span className={accentClassName}>{match[2]}</span>
    </>
  );
}
