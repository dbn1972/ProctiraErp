import { createHash } from 'node:crypto';

import { A4_HEIGHT_PT, A4_WIDTH_PT, PdfDocument, PdfFlow } from '@proctira/pdf-lite';

import type { CatalogueReportFormat, CatalogueReportKey } from './catalogue.js';
import { catalogueEntryFor } from './catalogue.js';
import { buildXlsx } from './xlsx-writer.js';

export interface ReportColumn {
  name: string;
  label: string;
  /** AIT-T13-007: written as a number cell in XLSX (counts, amounts, marks). */
  numeric?: boolean;
}

export interface ReportTable {
  columns: ReportColumn[];
  rows: Record<string, unknown>[];
}

export function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * PRC-M382: OWASP CSV-injection guard — text starting with = + - @ tab or CR is
 * prefixed with a single quote; numbers and plain numeric strings are untouched.
 */
export function csvSafeText(text: string): string {
  if (/^-?\d+(\.\d+)?$/.test(text)) return text;
  return /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
}

function cell(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'number' || typeof value === 'bigint') return String(value);
  return csvSafeText(String(value));
}

/**
 * PRC-M341: neutralise spreadsheet formula injection. Cells starting with
 * `=`, `+`, `-`, `@`, TAB or CR are prefixed with a single quote so Excel /
 * Sheets treat them as text, then RFC 4180 quoting is applied.
 */
export function escapeCsv(field: string): string {
  // One formula guard: PRC-M341 (#545) and PRC-M382 (#551) each added one, and applying
  // both prefixed plain numbers such as -5 with a quote. csvSafeText is idempotent (an
  // already-quoted value starts with ', not a formula character), so double calls are safe.
  const safe = csvSafeText(field);
  if (/[",\n\r]/.test(safe)) return `"${safe.replace(/"/g, '""')}"`;
  return safe;
}

export function generateCsv(table: ReportTable): Buffer {
  const headers = table.columns.map((c) => c.label);
  const lines = [headers.map((h) => escapeCsv(h)).join(',')];
  for (const row of table.rows) {
    lines.push(table.columns.map((col) => escapeCsv(cell(row[col.name]))).join(','));
  }
  return Buffer.from(lines.join('\n'), 'utf8');
}

export function generateXlsx(table: ReportTable, title: string): Buffer {
  const headers = table.columns.map((c) => c.label);
  const rows = table.rows.map((row) => table.columns.map((col) => cell(row[col.name])));
  return buildXlsx(
    headers,
    rows,
    title.slice(0, 31) || 'Report',
    table.columns.map((c) => c.numeric === true),
  );
}

/** pdf-lite's average glyph advance (fraction of the font size) and cell padding. */
const PDF_GLYPH_WIDTH = 0.52;
const PDF_CELL_PADDING = 8;
const PDF_MARGIN = 48;
const PDF_MAX_FONT = 9;
const PDF_MIN_FONT = 6;
/** Below this size on portrait the table switches to landscape. */
const PDF_PORTRAIT_MIN_FONT = 7;

/**
 * AIT-T13-010: lay the catalogue table out so values stay whole. Each column is
 * as wide as its longest unbreakable token (the header label, or the longest
 * word of a value, e.g. a UUID or ISO timestamp); the font shrinks to fit, and a
 * table too wide for portrait at a readable size turns landscape. Anything that
 * still does not fit wraps (pdf-lite never cuts a cell to "...").
 */
export function planPdfTable(
  headers: string[],
  rows: string[][],
): { landscape: boolean; size: number; weights: number[] } {
  const tokenChars = headers.map((header, i) =>
    Math.max(
      header.length,
      ...rows.map((row) => Math.max(0, ...(row[i] ?? '').split(/\s+/).map((word) => word.length))),
      1,
    ),
  );
  const totalChars = tokenChars.reduce((a, b) => a + b, 0);
  const fontFor = (pageWidth: number): number =>
    (pageWidth - PDF_MARGIN * 2 - PDF_CELL_PADDING * headers.length) /
    (totalChars * PDF_GLYPH_WIDTH);
  const portrait = fontFor(A4_WIDTH_PT);
  const landscape = portrait < PDF_PORTRAIT_MIN_FONT;
  const fit = landscape ? fontFor(A4_HEIGHT_PT) : portrait;
  const size = Math.max(PDF_MIN_FONT, Math.min(PDF_MAX_FONT, Math.floor(fit * 10) / 10));
  const weights = tokenChars.map((chars) => chars * PDF_GLYPH_WIDTH * size + PDF_CELL_PADDING);
  return { landscape, size, weights };
}

export async function generatePdf(table: ReportTable, title: string): Promise<Buffer> {
  const headers = table.columns.map((c) => c.label);
  const rows = table.rows.map((row) => table.columns.map((col) => cell(row[col.name])));
  const plan = planPdfTable(headers, rows);
  const doc = new PdfDocument({ title, author: 'ProctiraERP Reports', landscape: plan.landscape });
  const flow = new PdfFlow(doc, {
    header: title,
    footer: 'ProctiraERP report — page {page} of {pages}',
  });
  flow.heading(title, 16);
  flow.table(
    headers.map((header, i) => ({ header, weight: plan.weights[i]! })),
    rows,
    { size: plan.size },
  );
  return flow.finish();
}

export async function generateReportBytes(
  key: CatalogueReportKey,
  format: CatalogueReportFormat,
  table: ReportTable,
): Promise<Buffer> {
  const title = catalogueEntryFor(key).name;
  if (format === 'csv') return generateCsv(table);
  if (format === 'xlsx') return generateXlsx(table, title);
  return generatePdf(table, title);
}

export function contentTypeFor(format: CatalogueReportFormat): string {
  if (format === 'xlsx') {
    return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  }
  if (format === 'pdf') return 'application/pdf';
  return 'text/csv; charset=utf-8';
}

export function filenameFor(key: CatalogueReportKey, format: CatalogueReportFormat): string {
  return `${key}.${format}`;
}
