/**
 * AIT-T13-010 — catalogue PDF exports keep every value: no cell is cut to
 * "...", header labels and first-column values (UUIDs, codes) are drawn
 * whole, and a table too wide for portrait turns landscape.
 */
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { generatePdf, planPdfTable, type ReportTable } from './generators.js';

/** Literal strings drawn with Tj, as a text extractor (and the t13 harness) sees them. */
function drawnStrings(pdf: Buffer): string[] {
  const text = pdf.toString('latin1');
  return [...text.matchAll(/\(((?:\\.|[^\\)])*)\)\s*Tj/g)].map((m) =>
    m[1]!.replace(/\\([\\()])/g, '$1'),
  );
}

function mediaBoxes(pdf: Buffer): string[] {
  return [...pdf.toString('latin1').matchAll(/\/MediaBox \[([^\]]+)\]/g)].map((m) => m[1]!);
}

const tenantId = randomUUID();

const examResults: ReportTable = {
  columns: [
    { name: 'examinationCode', label: 'Examination code' },
    { name: 'examination', label: 'Examination' },
    { name: 'studentId', label: 'Student' },
    { name: 'subjectId', label: 'Subject' },
    { name: 'score', label: 'Marks', numeric: true },
    { name: 'grade', label: 'Grade' },
    { name: 'result', label: 'Result' },
    { name: 'publishedAt', label: 'Published' },
    { name: 'tenantId', label: 'Tenant' },
  ],
  rows: Array.from({ length: 24 }, (_, i) => ({
    examinationCode: `TERM1-${i}`,
    examination: 'Term 1 examination',
    studentId: randomUUID(),
    subjectId: randomUUID(),
    score: 70 + i,
    grade: 'B1',
    result: 'PASS',
    publishedAt: new Date('2026-09-30T10:00:00Z'),
    tenantId,
  })),
};

const feeDues: ReportTable = {
  columns: [
    { name: 'studentId', label: 'Student' },
    { name: 'title', label: 'Invoice' },
    { name: 'status', label: 'Status' },
    { name: 'amountCents', label: 'Amount (cents)', numeric: true },
    { name: 'tenantId', label: 'Tenant' },
  ],
  rows: Array.from({ length: 7 }, (_, i) => ({
    studentId: randomUUID(),
    title: `Term ${i + 1} tuition fee and transport charges for the academic year 2026-27`,
    status: 'open',
    amountCents: '1250000',
    tenantId,
  })),
};

describe('catalogue PDF keeps every value (AIT-T13-010)', () => {
  it.each([
    ['exam results (9 columns)', examResults],
    ['fee dues (long invoice titles)', feeDues],
  ])('%s: no "..." and every label and first-column value drawn whole', async (_label, table) => {
    const strings = drawnStrings(await generatePdf(table, 'Report'));
    const joined = strings.join('\n');
    expect(strings.filter((s) => s.endsWith('...'))).toEqual([]);
    for (const column of table.columns) expect(joined).toContain(column.label);
    const first = table.columns[0]!.name;
    for (const row of table.rows) expect(strings).toContain(String(row[first]));
    // A long multi-word value wraps; every word of it is still drawn.
    if (table === feeDues) {
      for (const word of String(feeDues.rows[0]!['title']).split(' ')) {
        expect(joined).toContain(word);
      }
    }
  });

  it('turns a table too wide for portrait landscape, and keeps narrow tables portrait', async () => {
    expect(planPdfTable(['A', 'B'], [['x', 'y']])).toMatchObject({ landscape: false, size: 9 });
    expect(mediaBoxes(await generatePdf(examResults, 'Exam results'))[0]).toBe('0 0 841.89 595.28');
    expect(mediaBoxes(await generatePdf(feeDues, 'Fee dues'))[0]).toBe('0 0 595.28 841.89');
  });
});
