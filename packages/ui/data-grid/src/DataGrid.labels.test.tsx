/**
 * PRC-L195 — every DataGrid string can be translated through `labels`; unset
 * keys keep the English defaults.
 */
import { render, screen } from '@testing-library/react';
import { describe, it, expect } from 'vitest';

import { DataGrid, DEFAULT_DATA_GRID_LABELS } from './index';
import type { DataGridColumn } from './types';

interface Row {
  id: number;
  name: string;
}
const rows: Row[] = [
  { id: 1, name: 'Asha' },
  { id: 2, name: 'Ravi' },
];
const columns: DataGridColumn<Row>[] = [{ id: 'name', header: 'Nom', accessorKey: 'name' }];

describe('DataGrid labels (PRC-L195)', () => {
  it('renders translated toolbar, sort, pagination and page-size strings', () => {
    render(
      <DataGrid
        data={rows}
        columns={columns}
        enableExport
        enableFiltering
        onExport={() => {}}
        ariaLabel="Élèves"
        labels={{
          exportAria: 'Exporter vers Excel',
          exportButton: 'Exporter',
          filterAria: (h) => `Filtrer par ${h}`,
          sortBy: (h) => `Trier par ${h}`,
          pagination: 'Pagination du tableau',
          pageOf: (p, n) => `Page ${p} sur ${n}`,
          firstPage: 'Première page',
          rowsPerPage: 'Lignes par page :',
          rowsPerPageAria: 'Nombre de lignes par page',
        }}
      />,
    );
    expect(screen.getByRole('button', { name: 'Exporter vers Excel' })).toHaveTextContent(
      'Exporter',
    );
    expect(screen.getByLabelText('Filtrer par Nom')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Trier par Nom' })).toBeInTheDocument();
    expect(screen.getByRole('navigation', { name: 'Pagination du tableau' })).toBeInTheDocument();
    expect(screen.getByText('Page 1 sur 1')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Première page' })).toBeInTheDocument();
    expect(screen.getByText('Lignes par page :')).toBeInTheDocument();
    expect(screen.queryByText('Rows per page:')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Export data to Excel' })).toBeNull();
  });

  it('translates empty, loading and error states and keeps English defaults otherwise', () => {
    const { rerender } = render(
      <DataGrid data={[]} columns={columns} ariaLabel="g" labels={{ empty: 'Aucune donnée' }} />,
    );
    expect(screen.getByText('Aucune donnée')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: DEFAULT_DATA_GRID_LABELS.nextPage })).toBeDefined();

    rerender(
      <DataGrid
        data={[]}
        columns={columns}
        ariaLabel="g"
        loading
        labels={{ loading: 'Chargement' }}
      />,
    );
    expect(screen.getByText('Chargement')).toBeInTheDocument();

    rerender(
      <DataGrid
        data={[]}
        columns={columns}
        ariaLabel="g"
        error={new Error('x')}
        onRetry={() => {}}
        labels={{ error: 'Échec du chargement', retry: 'Réessayer' }}
      />,
    );
    expect(screen.getByTestId('data-grid-error')).toHaveTextContent('Échec du chargement');
    expect(screen.getByRole('button', { name: 'Réessayer' })).toBeInTheDocument();
  });
});
