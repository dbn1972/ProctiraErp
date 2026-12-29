/**
 * Statutory bytes on top of the catalogue writers (no parallel writer):
 * - CSV: the first data sheet through `generateCsv` (same formula guard), then
 *   one row per label after the data (`# <label>`, padded to the header width),
 *   so the header stays on line 1 and the labels travel with the file.
 * - XLSX: every data sheet, then "Export gaps" when present, then "About" with
 *   the format source, the status label and (money reports) NEEDS_CA_LABEL.
 * - PDF: preamble, one table per sheet (planPdfTable sizing, landscape when
 *   needed), footnotes, gaps, and the label as the last line. A report with
 *   `pdfPages` (tuition certificates) prints one page per person instead.
 */
import { PdfDocument, PdfFlow } from '@proctira/pdf-lite';

import type { CatalogueReportFormat } from '../catalogue.js';
import {
  csvSafeText,
  escapeCsv,
  generateCsv,
  planPdfTable,
  type ReportTable,
} from '../generators.js';
import { buildXlsxWorkbook, type XlsxSheet } from '../xlsx-writer.js';

import { formatStatusLabel, NEEDS_CA_LABEL } from './format-source.js';
import type { StatutoryDefinition, StatutoryOutput } from './types.js';

/** ASCII only: pdf-lite writes Latin-1 and turns an em dash into '?'. */
export const STATUTORY_PDF_FOOTER = 'ProctiraERP statutory report - page {page} of {pages}';

function cellText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'number' || typeof value === 'bigint') return String(value);
  return csvSafeText(String(value));
}

function tableCells(table: ReportTable): { headers: string[]; rows: string[][] } {
  return {
    headers: table.columns.map((c) => c.label),
    rows: table.rows.map((row) => table.columns.map((c) => cellText(row[c.name]))),
  };
}

function toXlsxSheet(name: string, table: ReportTable): XlsxSheet {
  const { headers, rows } = tableCells(table);
  return { name, headers, rows, numericColumns: table.columns.map((c) => c.numeric === true) };
}

/** Label lines every statutory output carries (About sheet, PDF end). */
export function statutoryLabels(def: StatutoryDefinition): string[] {
  return [formatStatusLabel(def.formatSource), ...(def.money ? [NEEDS_CA_LABEL] : [])];
}

/** CSV rows after the data: `# <label>` in the first cell, the other cells empty. */
function csvLabelRows(def: StatutoryDefinition, width: number): string {
  const pad = ','.repeat(Math.max(0, width - 1));
  return statutoryLabels(def)
    .map((label) => `${escapeCsv(`# ${label}`)}${pad}`)
    .join('\n');
}

function aboutSheet(def: StatutoryDefinition, output: StatutoryOutput): XlsxSheet {
  const src = def.formatSource;
  const rows: string[][] = [
    ['Report', def.name],
    ['Authority', def.authority],
    ['Format status', formatStatusLabel(src)],
    ...(def.money ? [['Verification', NEEDS_CA_LABEL]] : []),
    ['Format source', src.title],
    ['Source URL', src.url ?? 'none'],
    ['Source version', src.version],
    ['Retrieved on', src.retrievedOn],
    ['Source note', src.note],
    ...output.preamble.map((line) => ['Run', line]),
    ...output.footnotes.map((line) => ['Note', line]),
  ].map((r) => r.map((v) => csvSafeText(v)));
  return { name: 'About', headers: ['Item', 'Detail'], rows };
}

function generateStatutoryXlsx(def: StatutoryDefinition, output: StatutoryOutput): Buffer {
  const sheets: XlsxSheet[] = output.sheets.map((s) => toXlsxSheet(s.name, s.table));
  if (output.gaps) sheets.push(toXlsxSheet('Export gaps', output.gaps));
  sheets.push(aboutSheet(def, output));
  return buildXlsxWorkbook(sheets);
}

function pdfTable(flow: PdfFlow, table: ReportTable): void {
  const { headers, rows } = tableCells(table);
  const plan = planPdfTable(headers, rows);
  flow.table(
    headers.map((header, i) => ({ header, weight: plan.weights[i]! })),
    rows.length ? rows : [headers.map((_, i) => (i === 0 ? 'No rows' : ''))],
    { size: plan.size },
  );
}

function generateStatutoryPdf(def: StatutoryDefinition, output: StatutoryOutput): Buffer {
  const labels = statutoryLabels(def);
  // Landscape when any data table needs it at a readable size (AIT-T13-010 rule).
  const landscape = output.sheets.some((s) => {
    const { headers, rows } = tableCells(s.table);
    return planPdfTable(headers, rows).landscape;
  });
  const doc = new PdfDocument({
    title: def.name,
    author: 'ProctiraERP Reports',
    landscape: output.pdfPages ? false : landscape,
  });
  const flow = new PdfFlow(doc, { header: def.name, footer: STATUTORY_PDF_FOOTER });
  if (output.pdfPages) {
    if (output.pdfPages.length === 0) {
      flow.heading(def.name, 16);
      flow.paragraph('No rows for the selected filters.');
    }
    output.pdfPages.forEach((page, i) => {
      if (i > 0) flow.newPage();
      flow.heading(page.heading, 16);
      for (const [label, value] of page.facts) flow.keyValue(label, value);
      flow.spacer(8);
      for (const text of page.paragraphs) flow.paragraph(text);
      flow.spacer(6);
      flow.paragraph(labels.join(' | '), { size: 8 });
    });
    return flow.finish();
  }
  flow.heading(def.name, 16);
  for (const line of output.preamble) flow.paragraph(line);
  flow.spacer(6);
  for (const sheet of output.sheets) {
    if (output.sheets.length > 1) flow.subheading(sheet.name);
    pdfTable(flow, sheet.table);
  }
  if (output.gaps) {
    flow.subheading('Export gaps');
    pdfTable(flow, output.gaps);
  }
  for (const line of output.footnotes) flow.paragraph(line, { size: 8 });
  flow.spacer(4);
  flow.paragraph(`Format source: ${def.formatSource.title} (${def.formatSource.version}).`, {
    size: 8,
  });
  // Each label on its own short line so a wrap never splits it.
  for (const label of labels) flow.paragraph(label, { size: 8 });
  return flow.finish();
}

export async function generateStatutoryBytes(
  def: StatutoryDefinition,
  format: CatalogueReportFormat,
  output: StatutoryOutput,
): Promise<Buffer> {
  if (format === 'csv') {
    const first = output.sheets[0];
    if (!first) throw new RangeError(`Statutory report '${def.key}' produced no sheet`);
    const data = generateCsv(first.table).toString('utf8');
    return Buffer.from(`${data}\n${csvLabelRows(def, first.table.columns.length)}`, 'utf8');
  }
  if (format === 'xlsx') return generateStatutoryXlsx(def, output);
  return generateStatutoryPdf(def, output);
}
