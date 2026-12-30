/**
 * PRT-T09-8 (supersedes PRC-M571's CSV block): the bulk-import panel accepts the
 * files the import route reads, .xlsx and .csv, and blocks the legacy .xls the
 * route refuses (packages/backend/student import-routes.test covers the API side).
 */
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const submitBulkImportAction = vi.fn();
vi.mock('../../actions', () => ({
  submitBulkImportAction: (...args: unknown[]) => submitBulkImportAction(...args),
}));

import { BulkImportPanel } from './bulk-import-panel';

function choose(file: File) {
  const input = document.getElementById('import-file') as HTMLInputElement;
  fireEvent.change(input, { target: { files: [file] } });
}

beforeEach(() => {
  submitBulkImportAction.mockReset();
});

describe('BulkImportPanel file types', () => {
  it('offers .xlsx and .csv, not .xls', () => {
    render(<BulkImportPanel />);
    const input = document.getElementById('import-file') as HTMLInputElement;
    expect(input.accept.split(',')).toEqual(expect.arrayContaining(['.xlsx', '.csv']));
    expect(input.accept).not.toMatch(/\.xls(,|$)/);
    expect(input.accept).not.toMatch(/ms-excel/);
  });

  it.each([
    ['text/csv', 'students.csv'],
    // Windows browsers report .csv files as application/vnd.ms-excel.
    ['application/vnd.ms-excel', 'register.CSV'],
  ])('accepts a CSV file (%s)', (type, name) => {
    render(<BulkImportPanel />);
    choose(new File(['first_name,last_name,date_of_birth\nA,B,2012-01-01\n'], name, { type }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByText(name)).toBeInTheDocument();
  });

  it('blocks a legacy .xls workbook', () => {
    render(<BulkImportPanel />);
    choose(new File(['x'], 'students.xls', { type: 'application/vnd.ms-excel' }));
    expect(screen.getByRole('alert')).toHaveTextContent(/only excel \(\.xlsx\) or csv/i);
    expect(screen.getByRole('button', { name: /import/i })).toBeDisabled();
    expect(submitBulkImportAction).not.toHaveBeenCalled();
  });
});
