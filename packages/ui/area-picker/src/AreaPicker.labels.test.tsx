/**
 * PRC-L195 — every AreaPicker string can be translated through `labels`;
 * unset keys keep the English defaults.
 */
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, it, expect } from 'vitest';

import { AreaPicker } from './index';
import type { AreaNode } from './types';

const areas: AreaNode[] = [
  {
    id: 'c1',
    name: 'Pays A',
    parentId: null,
    level: 0,
    children: [{ id: 'r1', name: 'Région 1', parentId: 'c1', level: 1 }],
  },
  { id: 'c2', name: 'Pays B', parentId: null, level: 0 },
];

describe('AreaPicker labels (PRC-L195)', () => {
  it('renders translated placeholder, search, expand and select strings', () => {
    render(
      <AreaPicker
        areas={areas}
        onSelect={() => {}}
        ariaLabel="Zone"
        searchable
        labels={{
          placeholder: 'Choisir une zone…',
          search: 'Rechercher des zones',
          searchPlaceholder: 'Rechercher…',
          expand: (name) => `Déplier ${name}`,
          select: (name) => `Choisir ${name}`,
        }}
      />,
    );
    expect(screen.getByText('Choisir une zone…')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Zone' }));
    expect(screen.getByRole('searchbox', { name: 'Rechercher des zones' })).toHaveAttribute(
      'placeholder',
      'Rechercher…',
    );
    expect(screen.getByRole('button', { name: 'Déplier Pays A' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Choisir Pays B' })).toBeInTheDocument();
    expect(screen.queryByText('Select area...')).toBeNull();
  });

  it('translates the multi-select count; an explicit placeholder prop still wins', () => {
    const { rerender } = render(
      <AreaPicker
        areas={areas}
        selectedIds={['c1', 'c2']}
        multiple
        onSelect={() => {}}
        ariaLabel="Zone"
        labels={{ selectedCount: (n) => `${n} zones choisies` }}
      />,
    );
    expect(screen.getByText('2 zones choisies')).toBeInTheDocument();
    rerender(
      <AreaPicker
        areas={areas}
        onSelect={() => {}}
        ariaLabel="Zone"
        placeholder="Explicit"
        labels={{ placeholder: 'Ignored' }}
      />,
    );
    expect(screen.getByText('Explicit')).toBeInTheDocument();
  });
});
