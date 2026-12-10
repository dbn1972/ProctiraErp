/**
 * The routed legal pages must not publish the marketing chrome.
 *
 * It renders the **route modules**, so whatever chrome the route ends up with is what is
 * checked. PRC-L534 deleted the SPA-era marketing chrome (`MarketingHeader` +
 * `MarketingFooter`, 45 link targets with no route in this app) and the page-less
 * `app/(marketing)/` group, so these assertions now pin that it does not come back on a
 * consent document.
 */
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import PrivacyPolicyRoute from './privacy/page';
import TermsOfServiceRoute from './terms/page';

vi.mock('@/providers/LanguageProvider', () => ({
  useLanguage: () => ({ t: (key: string) => key }),
}));

vi.mock('@/providers/BrandConfigProvider', () => ({
  useBrand: () => ({ brand: { name: 'Test Tenant' } }),
}));

vi.mock('@/components/DocumentTitle', () => ({
  DocumentTitle: () => null,
}));

/**
 * The default (`chrome="marketing"`) variant is asserted by
 * `features/marketing/__tests__/marketing-pages.test.tsx`, which renders both components
 * and checks the header/footer landmarks. Re-asserting it here would duplicate that and
 * need next-intl and brand mocks for chrome this file exists to prove is *absent*.
 */
const PAGES = [
  { name: '/legal/privacy', Page: PrivacyPolicyRoute, testId: 'legal-privacy-page' },
  { name: '/legal/terms', Page: TermsOfServiceRoute, testId: 'legal-terms-page' },
] as const;

describe('legal documents with minimal chrome', () => {
  for (const { name, Page, testId } of PAGES) {
    it(`${name} renders the document without the marketing chrome`, () => {
      render(<Page />);

      expect(screen.getByTestId(testId)).toBeInTheDocument();
      // The chrome that carries the dead links.
      expect(screen.queryByTestId('marketing-header-nav')).not.toBeInTheDocument();
      expect(screen.queryByTestId('marketing-header-brand-logo')).not.toBeInTheDocument();
    });

    it(`${name} still offers a way back and names the tenant`, () => {
      render(<Page />);

      // Minimal is not bare: an anonymous reader arrives from sign-in or signup and needs
      // a route out, and the brand comes from useBrand() rather than a literal.
      expect(screen.getByRole('link', { name: /back to sign in/i })).toHaveAttribute(
        'href',
        '/login',
      );
      expect(screen.getByText('Test Tenant')).toBeInTheDocument();
    });
  }
});
