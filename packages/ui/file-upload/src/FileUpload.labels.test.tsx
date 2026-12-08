/**
 * PRC-L195 — every FileUpload string can be translated through `labels`;
 * unset keys keep the English defaults.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, it, expect } from 'vitest';

import { FileUpload } from './index';

function pick(input: HTMLInputElement, files: File[]) {
  fireEvent.change(input, { target: { files } });
}

describe('FileUpload labels (PRC-L195)', () => {
  it('renders translated drop zone, constraints, list and remove strings', () => {
    render(
      <FileUpload
        ariaLabel="Documents"
        accept={['.pdf']}
        maxSize={1024 * 1024}
        multiple
        maxFiles={3}
        onFilesSelected={() => {}}
        onFileRemove={() => {}}
        files={[
          {
            id: 'f1',
            file: new File(['x'], 'acte.pdf', { type: 'application/pdf' }),
            progress: 100,
            status: 'error',
          },
        ]}
        labels={{
          dropZoneText: 'Glissez vos fichiers ici',
          dropZoneAria: () => 'Zone de dépôt',
          accepted: (types) => `Acceptés : ${types}`,
          maxFiles: (n) => ` • Fichiers max : ${n}`,
          fileList: 'Fichiers envoyés',
          uploadFailed: 'Échec de l’envoi',
          remove: (name) => `Supprimer ${name}`,
        }}
      />,
    );
    expect(screen.getByText('Glissez vos fichiers ici')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Zone de dépôt' })).toBeInTheDocument();
    expect(screen.getByText('Acceptés : .pdf')).toBeInTheDocument();
    expect(screen.getByText('• Fichiers max : 3')).toBeInTheDocument();
    expect(screen.getByRole('list', { name: 'Fichiers envoyés' })).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('Échec de l’envoi');
    expect(screen.getByRole('button', { name: 'Supprimer acte.pdf' })).toBeInTheDocument();
    // Unset keys keep the English default.
    expect(screen.getByText('• Max size: 1.0 MB')).toBeInTheDocument();
  });

  it('translates validation messages', async () => {
    const { container } = render(
      <FileUpload
        ariaLabel="Documents"
        accept={['.pdf']}
        onFilesSelected={() => {}}
        labels={{ typeNotAccepted: (type) => `Type refusé : ${type}` }}
      />,
    );
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    pick(input, [new File(['x'], 'photo.png', { type: 'image/png' })]);
    await waitFor(() =>
      expect(screen.getByTestId('file-upload-errors')).toHaveTextContent('Type refusé : image/png'),
    );
  });
});
