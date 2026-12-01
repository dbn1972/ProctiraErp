/**
 * Owner topic 19 Option A contract changes:
 * - PRC-M455: after a remap the file is validated again with the new mapping
 *   (`onFileValidate(file, mappings)`), so the preview and valid-row count are
 *   not stale.
 * - PRC-L393: `onImportConfirm` gets a per-file+mapping `importId`; a retry
 *   after a failure reuses it, a new file or mapping gets a new one.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { BulkImport } from './BulkImport';
import type { ImportColumnMapping, ImportValidationResult } from './types';

const targetFields = [
  { name: 'firstName', label: 'First Name', required: true },
  { name: 'lastName', label: 'Last Name', required: true },
  { name: 'email', label: 'Email', required: false },
];

function result(validRows: number, mappings: ImportColumnMapping[]): ImportValidationResult {
  return {
    totalRows: 10,
    validRows,
    errorRows: 10 - validRows,
    warningRows: 0,
    errors: [],
    preview: [
      {
        rowNumber: 1,
        data: { firstName: `valid-${validRows}`, lastName: 'Smith' },
        hasErrors: false,
        errors: [],
      },
    ],
    columnMappings: mappings,
  };
}

const detected: ImportColumnMapping[] = [
  { sourceColumn: 'First Name', targetField: 'firstName', required: true, valid: true },
  { sourceColumn: 'Last Name', targetField: 'lastName', required: true, valid: true },
  { sourceColumn: 'Contact', targetField: '', required: false, valid: false },
];

function xlsx(name: string): File {
  return new File([`PK\u0003\u0004aaaa`], name, {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
}

async function selectFile(name = 'students.xlsx') {
  const input = screen.getByLabelText(/choose a file/i);
  Object.defineProperty(input, 'files', { value: [xlsx(name)], configurable: true });
  fireEvent.change(input);
  await screen.findByText('Map Columns to Fields');
}

describe('PRC-M455 re-validation after remap', () => {
  it('validates again with the edited mapping and shows the new counts', async () => {
    const onFileValidate = vi
      .fn()
      .mockResolvedValueOnce(result(8, detected))
      .mockResolvedValueOnce(result(3, detected));
    render(
      <BulkImport
        title="Import"
        targetFields={targetFields}
        onFileValidate={onFileValidate}
        onImportConfirm={vi.fn()}
      />,
    );
    await selectFile();
    expect(onFileValidate).toHaveBeenCalledTimes(1);
    expect(onFileValidate.mock.calls[0]).toHaveLength(1);

    fireEvent.change(screen.getByLabelText('Map Contact to target field'), {
      target: { value: 'email' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Continue to Preview' }));
    await screen.findByText('Validation Preview');

    expect(onFileValidate).toHaveBeenCalledTimes(2);
    const [, mappings] = onFileValidate.mock.calls[1] as [File, ImportColumnMapping[]];
    expect(mappings.find((m) => m.sourceColumn === 'Contact')).toMatchObject({
      targetField: 'email',
      valid: true,
    });
    expect(screen.getByText('valid-3')).toBeInTheDocument();
    expect(screen.queryByText('valid-8')).not.toBeInTheDocument();
  });

  it('does not validate again when the mapping is unchanged', async () => {
    const onFileValidate = vi.fn().mockResolvedValue(result(8, detected));
    render(
      <BulkImport
        title="Import"
        targetFields={targetFields}
        onFileValidate={onFileValidate}
        onImportConfirm={vi.fn()}
      />,
    );
    await selectFile();
    fireEvent.click(screen.getByRole('button', { name: 'Continue to Preview' }));
    await screen.findByText('Validation Preview');
    expect(onFileValidate).toHaveBeenCalledTimes(1);
  });

  it('stays on mapping with an error when re-validation fails', async () => {
    const onFileValidate = vi
      .fn()
      .mockResolvedValueOnce(result(8, detected))
      .mockRejectedValueOnce(new Error('Server rejected the mapping'));
    render(
      <BulkImport
        title="Import"
        targetFields={targetFields}
        onFileValidate={onFileValidate}
        onImportConfirm={vi.fn()}
      />,
    );
    await selectFile();
    fireEvent.change(screen.getByLabelText('Map Contact to target field'), {
      target: { value: 'email' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Continue to Preview' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Server rejected the mapping');
    expect(screen.getByText('Map Columns to Fields')).toBeInTheDocument();
  });
});

describe('PRC-L393 import id for idempotent retry', () => {
  async function toPreview() {
    fireEvent.click(screen.getByRole('button', { name: 'Continue to Preview' }));
    await screen.findByText('Validation Preview');
  }

  function importButton() {
    return screen.getByRole('button', { name: /^Import \d+ valid rows?$/i });
  }

  it('passes an importId and reuses it when retrying after a failure', async () => {
    const onImportConfirm = vi
      .fn()
      .mockRejectedValueOnce(new Error('Network dropped'))
      .mockResolvedValueOnce({ success: 8, failed: 0 });
    render(
      <BulkImport
        title="Import"
        targetFields={targetFields}
        onFileValidate={vi.fn().mockResolvedValue(result(8, detected))}
        onImportConfirm={onImportConfirm}
      />,
    );
    await selectFile();
    await toPreview();
    fireEvent.click(importButton());
    expect(await screen.findByRole('alert')).toHaveTextContent('Network dropped');
    fireEvent.click(importButton());
    await waitFor(() => expect(onImportConfirm).toHaveBeenCalledTimes(2));

    const first = onImportConfirm.mock.calls[0]![2] as { importId: string };
    const retry = onImportConfirm.mock.calls[1]![2] as { importId: string };
    expect(first.importId).toMatch(/\S{8,}/);
    expect(retry.importId).toBe(first.importId);
  });

  it('uses a new importId for a new file and for a changed mapping', async () => {
    const onImportConfirm = vi.fn().mockResolvedValue({ success: 8, failed: 0 });
    const onFileValidate = vi.fn().mockResolvedValue(result(8, detected));
    render(
      <BulkImport
        title="Import"
        targetFields={targetFields}
        onFileValidate={onFileValidate}
        onImportConfirm={onImportConfirm}
      />,
    );
    await selectFile('a.xlsx');
    await toPreview();
    fireEvent.click(importButton());
    await screen.findByRole('button', { name: /import another/i });
    fireEvent.click(screen.getByRole('button', { name: /import another/i }));

    await selectFile('b.xlsx');
    await toPreview();
    fireEvent.click(importButton());
    await waitFor(() => expect(onImportConfirm).toHaveBeenCalledTimes(2));
    const ids = onImportConfirm.mock.calls.map(
      (call) => (call[2] as { importId: string }).importId,
    );
    expect(ids[1]).not.toBe(ids[0]);

    fireEvent.click(await screen.findByRole('button', { name: /import another/i }));
    await selectFile('c.xlsx');
    await toPreview();
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    fireEvent.change(screen.getByLabelText('Map Contact to target field'), {
      target: { value: 'email' },
    });
    await toPreview();
    fireEvent.click(importButton());
    await waitFor(() => expect(onImportConfirm).toHaveBeenCalledTimes(3));
    const third = (onImportConfirm.mock.calls[2]![2] as { importId: string }).importId;
    expect(new Set([...ids, third]).size).toBe(3);
  });
});
