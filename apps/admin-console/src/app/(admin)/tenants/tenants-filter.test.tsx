import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));

import { TenantsFilter } from './tenants-filter';

// AIT-T11-001 / AIT-T11-003: the status filter is a Radix Select trigger
// (role combobox). Without an accessible name axe reported button-name
// (critical) and the accessibility tree had an unnamed combobox on /tenants.
describe('TenantsFilter accessibility', () => {
  it('names the status combobox and the search box', () => {
    const html = renderToStaticMarkup(<TenantsFilter status="all" search="" />);
    expect(html).toMatch(/<button[^>]*role="combobox"[^>]*aria-label="Tenant status"/);
    expect(html).toContain('aria-label="Search tenants"');
  });
});
