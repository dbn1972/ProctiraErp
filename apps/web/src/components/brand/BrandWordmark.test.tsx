/**
 * @vitest-environment jsdom
 *
 * PRC-L300 — server pages (login, auth shell, student import) render the
 * tenant brand through these components instead of a hard-coded name.
 */
import { cleanup, render, screen } from '@testing-library/react';
import React from 'react';
import { afterEach, describe, expect, it } from 'vitest';

import { DEFAULT_BRAND } from '@/lib/branding/default-brand';
import { BrandConfigProvider } from '@/providers/BrandConfigProvider';

import { BrandName, BrandWordmark } from './BrandWordmark';

afterEach(cleanup);

function withBrand(name: string, node: React.ReactNode) {
  return (
    <BrandConfigProvider
      initialBrand={{ ...DEFAULT_BRAND, name, shortName: 'acme', slug: 'acme' }}
      fetcher={async () => ({ ...DEFAULT_BRAND, name, shortName: 'acme', slug: 'acme' })}
    >
      {node}
    </BrandConfigProvider>
  );
}

describe('BrandWordmark / BrandName (PRC-L300)', () => {
  it('renders the tenant brand, accenting a trailing ERP', () => {
    render(
      withBrand(
        'AcmeERP',
        <p data-testid="mark">
          <BrandWordmark accentClassName="accent" />
        </p>,
      ),
    );
    const mark = screen.getByTestId('mark');
    expect(mark).toHaveTextContent('AcmeERP');
    expect(mark.querySelector('.accent')).toHaveTextContent('ERP');
  });

  it('renders any other tenant name unstyled', () => {
    render(
      withBrand(
        'Acme School Cloud',
        <p data-testid="mark">
          <BrandWordmark accentClassName="accent" /> / <BrandName />
        </p>,
      ),
    );
    const mark = screen.getByTestId('mark');
    expect(mark).toHaveTextContent('Acme School Cloud / Acme School Cloud');
    expect(mark.querySelector('.accent')).toBeNull();
  });

  it('falls back to the default brand outside a BrandConfigProvider', () => {
    render(
      <p data-testid="mark">
        <BrandName />
      </p>,
    );
    expect(screen.getByTestId('mark')).toHaveTextContent(DEFAULT_BRAND.name);
  });
});
