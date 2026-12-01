'use client';

import React, { useState, useCallback, useMemo, useRef } from 'react';

import { contentMatchesDeclaredType } from './content-sniff';
import type {
  FileScanResult,
  FileScanStatus,
  FileUploadLabels,
  FileUploadProps,
  FileValidationError,
} from './types';

/** English defaults for every FileUpload string (PRC-L195). */
export const DEFAULT_FILE_UPLOAD_LABELS: FileUploadLabels = {
  // PRC-L201: default text for each server scan status.
  scanPending: 'Scanning…',
  scanClean: 'Scan passed',
  scanInfected: 'Blocked: malware detected',
  scanError: 'Scan failed; the file was not accepted',
  tooManyFiles: (limit) => `Maximum ${limit} ${limit === 1 ? 'file' : 'files'} allowed`,
  typeNotAccepted: (type, allowed) => `File type "${type}" is not accepted. Allowed: ${allowed}`,
  unknownType: 'unknown',
  tooLarge: (size, max) => `File size (${size}) exceeds maximum (${max})`,
  contentMismatch: 'File content does not match its declared type',
  dropZoneAria: (accepted, maxSize) =>
    `Drop files here or click to browse. ${accepted ? `Accepted types: ${accepted}` : ''} ${maxSize ? `Maximum size: ${maxSize}` : ''}`,
  dropZoneText: 'Drag and drop files here, or click to browse',
  accepted: (types) => `Accepted: ${types}`,
  maxSize: (size) => ` • Max size: ${size}`,
  maxFiles: (count) => ` • Max files: ${count}`,
  fileList: 'Uploaded files',
  uploading: (name, progress) => `Uploading ${name}: ${progress}%`,
  uploadComplete: 'Upload complete',
  uploadFailed: 'Upload failed',
  remove: (name) => `Remove ${name}`,
};

function scanStatusText(t: FileUploadLabels, status: FileScanStatus): string {
  switch (status) {
    case 'pending':
      return t.scanPending;
    case 'clean':
      return t.scanClean;
    case 'infected':
      return t.scanInfected;
    case 'error':
      return t.scanError;
  }
}

function isPromiseLike<T>(value: unknown): value is PromiseLike<T> {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

/**
 * FileUpload component with drag-and-drop, file type and size validation.
 * Meets WCAG 2.1 Level AA accessibility standards.
 *
 * Security: type/size checks here are advisory UX only (extension and
 * client-reported MIME). Consumers' upload endpoints must enforce size,
 * magic-byte content checks and malware scanning server-side.
 *
 * PRC-L201 / topic 18: `onFilesSelected` may return a promise of per-file
 * server scan results (`FileScanResult[]`). Files show as scanning until it
 * settles, then the verdict is announced in a `role="status"` region. Treat a
 * file as usable only when its `scanStatus` is `clean`.
 *
 * @example
 * ```tsx
 * <FileUpload
 *   accept={['.pdf', '.xlsx', 'image/*']}
 *   maxSize={50 * 1024 * 1024}
 *   maxFiles={5}
 *   multiple
 *   onFilesSelected={(files) => handleUpload(files)}
 *   ariaLabel="Upload student documents"
 * />
 * ```
 */
export function FileUpload({
  accept,
  maxSize,
  maxFiles = 10,
  multiple = false,
  onFilesSelected,
  onValidationError,
  showValidationErrors = true,
  onFileRemove,
  files = [],
  disabled = false,
  dropZoneLabel,
  ariaLabel,
  labels: labelOverrides,
  className = '',
}: FileUploadProps) {
  const t = useMemo(() => ({ ...DEFAULT_FILE_UPLOAD_LABELS, ...labelOverrides }), [labelOverrides]);
  const [isDragOver, setIsDragOver] = useState(false);
  const [validationErrors, setValidationErrors] = useState<FileValidationError[]>([]);
  const [scanResults, setScanResults] = useState<FileScanResult[]>([]);
  // Ignore verdicts from an earlier selection that settle after a newer one.
  const selectionRef = useRef(0);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const dropZoneRef = useRef<HTMLDivElement>(null);

  const formatFileSize = (bytes: number): string => {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  };

  const validateFiles = useCallback(
    (fileList: File[]): { valid: File[]; errors: FileValidationError[] } => {
      const valid: File[] = [];
      const errors: FileValidationError[] = [];

      const currentCount = files.length;
      let addedCount = 0;

      for (const file of fileList) {
        // Check max files
        // Single-file mode also applies to drag-and-drop, which ignores `multiple`
        const limit = multiple ? maxFiles : 1;
        if (currentCount + addedCount >= limit) {
          errors.push({
            file,
            error: 'count',
            message: t.tooManyFiles(limit),
          });
          continue;
        }

        // Check file type
        if (accept && accept.length > 0) {
          const isAccepted = accept.some((type) => {
            if (type.startsWith('.')) {
              return file.name.toLowerCase().endsWith(type.toLowerCase());
            }
            if (type.endsWith('/*')) {
              const category = type.split('/')[0] ?? '';
              return file.type.startsWith(`${category}/`);
            }
            return file.type === type;
          });

          if (!isAccepted) {
            errors.push({
              file,
              error: 'type',
              message: t.typeNotAccepted(file.type || t.unknownType, accept.join(', ')),
            });
            continue;
          }
        }

        // Check file size
        if (maxSize && file.size > maxSize) {
          errors.push({
            file,
            error: 'size',
            message: t.tooLarge(formatFileSize(file.size), formatFileSize(maxSize)),
          });
          continue;
        }

        valid.push(file);
        addedCount++;
      }

      return { valid, errors };
    },
    [accept, maxSize, maxFiles, multiple, files.length, t],
  );

  const handleFiles = useCallback(
    async (fileList: FileList | null) => {
      if (!fileList || fileList.length === 0) return;

      const selection = ++selectionRef.current;
      const fileArray = Array.from(fileList);
      const checked = validateFiles(fileArray);
      // PRC-L200: the bytes must match the declared MIME type / extension.
      const sniffed = await Promise.all(
        checked.valid.map(async (file) => ({
          file,
          ok: await contentMatchesDeclaredType(file).catch(() => false),
        })),
      );
      if (selection !== selectionRef.current) return;
      const valid = sniffed.filter((s) => s.ok).map((s) => s.file);
      const errors: FileValidationError[] = [
        ...checked.errors,
        ...sniffed
          .filter((s) => !s.ok)
          .map((s) => ({
            file: s.file,
            error: 'content' as const,
            message: t.contentMismatch,
          })),
      ];
      // Replace (not append) so the alert reflects the latest attempt only.
      setValidationErrors(errors);

      if (errors.length > 0) {
        onValidationError?.(errors);
      }

      if (valid.length > 0) {
        const outcome = onFilesSelected(valid);
        if (!isPromiseLike<void | FileScanResult[]>(outcome)) {
          setScanResults([]);
          return;
        }
        // PRC-L201: show each file as scanning until the server verdict arrives.
        setScanResults(valid.map((file) => ({ file, scanStatus: 'pending' })));
        outcome.then(
          (results) => {
            if (selection === selectionRef.current) setScanResults(results ?? []);
          },
          (err: unknown) => {
            if (selection !== selectionRef.current) return;
            const message = err instanceof Error && err.message ? err.message : undefined;
            setScanResults(valid.map((file) => ({ file, scanStatus: 'error', message })));
          },
        );
      }
    },
    [validateFiles, onFilesSelected, onValidationError, t],
  );

  const handleDragEnter = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (!disabled) setIsDragOver(true);
    },
    [disabled],
  );

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragOver(false);
  }, []);

  const handleDragOver = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (!disabled) setIsDragOver(true);
    },
    [disabled],
  );

  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      setIsDragOver(false);

      if (disabled) return;
      void handleFiles(e.dataTransfer.files);
    },
    [disabled, handleFiles],
  );

  const handleInputChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      void handleFiles(e.target.files);
      // Reset input so the same file can be selected again
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
      }
    },
    [handleFiles],
  );

  const handleBrowseClick = useCallback(() => {
    fileInputRef.current?.click();
  }, []);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        handleBrowseClick();
      }
    },
    [handleBrowseClick],
  );

  const acceptString = accept?.join(',');

  return (
    <div className={`proctira-file-upload ${className}`} aria-label={ariaLabel}>
      {/* Hidden file input */}
      <input
        ref={fileInputRef}
        type="file"
        accept={acceptString}
        multiple={multiple}
        onChange={handleInputChange}
        disabled={disabled}
        className="proctira-file-upload__input"
        aria-hidden="true"
        tabIndex={-1}
      />

      {/* Drop zone */}
      <div
        ref={dropZoneRef}
        role="button"
        tabIndex={disabled ? -1 : 0}
        onClick={handleBrowseClick}
        onKeyDown={handleKeyDown}
        onDragEnter={handleDragEnter}
        onDragLeave={handleDragLeave}
        onDragOver={handleDragOver}
        onDrop={handleDrop}
        className={`proctira-file-upload__dropzone ${isDragOver ? 'proctira-file-upload__dropzone--active' : ''} ${disabled ? 'proctira-file-upload__dropzone--disabled' : ''}`}
        aria-label={
          dropZoneLabel ??
          t.dropZoneAria(
            accept ? accept.join(', ') : null,
            maxSize ? formatFileSize(maxSize) : null,
          )
        }
        aria-disabled={disabled}
      >
        <div className="proctira-file-upload__icon" aria-hidden="true">
          📁
        </div>
        <p className="proctira-file-upload__text">{dropZoneLabel ?? t.dropZoneText}</p>
        <p className="proctira-file-upload__constraints">
          {accept && <span>{t.accepted(accept.join(', '))}</span>}
          {maxSize && <span>{t.maxSize(formatFileSize(maxSize))}</span>}
          {multiple && <span>{t.maxFiles(maxFiles)}</span>}
        </p>
      </div>

      {/* Validation errors: visible and announced even without onValidationError */}
      {showValidationErrors && validationErrors.length > 0 && (
        <div className="proctira-file-upload__errors" role="alert" data-testid="file-upload-errors">
          <ul>
            {validationErrors.map((err, index) => (
              <li key={`${err.file.name}-${err.error}-${index}`}>
                <span className="proctira-file-upload__error-file">{err.file.name}</span>:{' '}
                {err.message}
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* PRC-L201: server scan status of the latest selection */}
      {scanResults.length > 0 && (
        <ul
          className="proctira-file-upload__scan-status"
          role="status"
          aria-live="polite"
          data-testid="file-upload-scan-status"
        >
          {scanResults.map((result, index) => (
            <li key={`${result.file.name}-${index}`} data-scan-status={result.scanStatus}>
              {result.file.name}: {result.message ?? scanStatusText(t, result.scanStatus)}
            </li>
          ))}
        </ul>
      )}

      {/* File list */}
      {files.length > 0 && (
        <ul className="proctira-file-upload__file-list" aria-label={t.fileList}>
          {files.map((uploadedFile) => (
            <li key={uploadedFile.id} className="proctira-file-upload__file-item">
              <div className="proctira-file-upload__file-info">
                <span className="proctira-file-upload__file-name">{uploadedFile.file.name}</span>
                <span className="proctira-file-upload__file-size">
                  {formatFileSize(uploadedFile.file.size)}
                </span>
              </div>
              <div className="proctira-file-upload__file-status">
                {uploadedFile.status === 'uploading' && (
                  <div
                    className="proctira-file-upload__progress"
                    role="progressbar"
                    aria-valuenow={uploadedFile.progress}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-label={t.uploading(uploadedFile.file.name, uploadedFile.progress)}
                  >
                    <div
                      className="proctira-file-upload__progress-bar"
                      style={{ width: `${uploadedFile.progress}%` }}
                    />
                  </div>
                )}
                {uploadedFile.status === 'complete' && (
                  <span
                    className="proctira-file-upload__status--complete"
                    aria-label={t.uploadComplete}
                  >
                    ✓
                  </span>
                )}
                {uploadedFile.scanStatus && (
                  <span
                    className={`proctira-file-upload__scan proctira-file-upload__scan--${uploadedFile.scanStatus}`}
                    data-testid={`file-upload-file-scan-${uploadedFile.id}`}
                  >
                    {scanStatusText(t, uploadedFile.scanStatus)}
                  </span>
                )}
                {uploadedFile.status === 'error' && (
                  <span className="proctira-file-upload__status--error" role="alert">
                    {uploadedFile.errorMessage ?? t.uploadFailed}
                  </span>
                )}
              </div>
              {onFileRemove && (
                <button
                  type="button"
                  onClick={() => onFileRemove(uploadedFile.id)}
                  className="proctira-file-upload__remove-btn"
                  aria-label={t.remove(uploadedFile.file.name)}
                  disabled={disabled}
                >
                  ✕
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
