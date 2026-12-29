/**
 * Statutory PR-A writers: the multi-sheet workbook keeps single-sheet catalogue
 * XLSX bytes identical, adds Export gaps and About sheets, keeps the formula
 * guard, and the PDF ends with the format label (and the CA label for money).
 */
import { createHash } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';

import { describe, expect, it } from 'vitest';

import { generateXlsx } from '../generators.js';
import { buildXlsx, buildXlsxWorkbook } from '../xlsx-writer.js';

import { NEEDS_CA_LABEL, UNVERIFIED_FORMAT_LABEL } from './format-source.js';
import { generateStatutoryBytes } from './generate.js';
import { STATUTORY_REPORTS } from './registry.js';
import type { StatutoryOutput } from './types.js';

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

/** Entry name → inflated text of a stored-deflate zip (our writer's layout). */
function unzip(buf: Buffer): Map<string, string> {
  const files = new Map<string, string>();
  let offset = 0;
  while (buf.readUInt32LE(offset) === 0x04034b50) {
    const size = buf.readUInt32LE(offset + 18);
    const nameLen = buf.readUInt16LE(offset + 26);
    const name = buf.subarray(offset + 30, offset + 30 + nameLen).toString('utf8');
    const data = buf.subarray(offset + 30 + nameLen, offset + 30 + nameLen + size);
    files.set(name, inflateRawSync(data).toString('utf8'));
    offset += 30 + nameLen + size;
  }
  return files;
}

/** Literal strings drawn in a pdf-lite PDF (uncompressed content streams). */
function pdfText(buf: Buffer): string {
  return [...buf.toString('latin1').matchAll(/\(((?:\\.|[^\\)])*)\) Tj/g)]
    .map((m) => m[1])
    .join('\n');
}

const output: StatutoryOutput = {
  sheets: [
    {
      name: 'Daily',
      table: {
        columns: [
          { name: 'date', label: 'Date' },
          { name: 'note', label: 'Note' },
          { name: 'n', label: 'Present', numeric: true },
        ],
        rows: [
          { date: '2026-11-02', note: '=HYPERLINK("http://x")', n: 12 },
          { date: '2026-11-04', note: 'ok', n: 0 },
        ],
      },
    },
    {
      name: 'Monthly',
      table: { columns: [{ name: 'c', label: 'Class' }], rows: [{ c: 'Grade 8 / 8-A' }] },
    },
  ],
  preamble: ['School: Sunrise (UDISE code 07040100417)'],
  footnotes: ['These are students present, not meals served.'],
  gaps: {
    columns: [
      { name: 'section', label: 'Section' },
      { name: 'field', label: 'Field' },
    ],
    rows: [{ section: '1B', field: 'School safety' }],
  },
};

describe('statutory writers', () => {
  it('keeps single-sheet catalogue XLSX bytes identical (golden hashes from origin/main c901d428)', () => {
    const a = buildXlsx(
      ['Name', 'Count', 'Formula'],
      [
        ['Asha & <b>', '12', "'=HYPERLINK(1)"],
        ['Ravi', '-3.5', 'x'],
      ],
      'Fee dues',
      [false, true, false],
    );
    const b = generateXlsx(
      {
        columns: [
          { name: 'a', label: 'A' },
          { name: 'n', label: 'N', numeric: true },
        ],
        rows: [
          { a: '=1+1', n: 5 },
          { a: 'z', n: null },
        ],
      },
      'Students roster',
    );
    expect(sha(a)).toBe('59c0073f53f3a67d8a782b2fa85266fb94d710c795d5b58292f08d26b34b2c7f');
    expect(sha(b)).toBe('4634827a2f0e5fd5f20ccc267709a702c84a451fe407784b4372d957824afd28');
  });

  it('writes data sheets, Export gaps and About; guards formulas; types numbers', async () => {
    const def = STATUTORY_REPORTS.pm_poshan_meal_counts;
    const files = unzip(await generateStatutoryBytes(def, 'xlsx', output));
    const workbook = files.get('xl/workbook.xml')!;
    const names = [...workbook.matchAll(/<sheet name="([^"]+)"/g)].map((m) => m[1]);
    expect(names).toEqual(['Daily', 'Monthly', 'Export gaps', 'About']);
    expect(files.has('xl/worksheets/sheet4.xml')).toBe(true);
    const daily = files.get('xl/worksheets/sheet1.xml')!;
    expect(daily).toContain(`'=HYPERLINK(&quot;http://x&quot;)`);
    expect(daily).toContain('<c r="C2" t="n"><v>12</v></c>');
    const about = files.get('xl/worksheets/sheet4.xml')!;
    expect(about).toContain(UNVERIFIED_FORMAT_LABEL);
    expect(about).toContain(def.formatSource.url!);
    expect(about).not.toContain(NEEDS_CA_LABEL);
    const contentTypes = files.get('[Content_Types].xml')!;
    expect(contentTypes.match(/worksheets\/sheet\d\.xml/g)).toHaveLength(4);
  });

  it('labels money reports with the CA label', async () => {
    const def = STATUTORY_REPORTS.tuition_fee_certificate;
    const files = unzip(await generateStatutoryBytes(def, 'xlsx', output));
    const about = files.get('xl/worksheets/sheet4.xml')!;
    expect(about).toContain(NEEDS_CA_LABEL);
    expect(about).toContain('no official format prescribed');
  });

  it('makes sheet names unique and at most 31 characters', () => {
    const files = unzip(
      buildXlsxWorkbook([
        { name: 'A very long sheet name that exceeds Excel', headers: ['x'], rows: [] },
        { name: 'A very long sheet name that exceeds Excel', headers: ['x'], rows: [] },
        { name: 'bad/name?', headers: ['x'], rows: [] },
      ]),
    );
    const names = [...files.get('xl/workbook.xml')!.matchAll(/<sheet name="([^"]+)"/g)].map(
      (m) => m[1]!,
    );
    expect(new Set(names.map((n) => n.toLowerCase())).size).toBe(3);
    for (const n of names) expect(n.length).toBeLessThanOrEqual(31);
    expect(names[2]).toBe('bad name');
  });

  it('CSV holds the first sheet, then one label row per label after the data', async () => {
    const csv = (
      await generateStatutoryBytes(STATUTORY_REPORTS.pm_poshan_meal_counts, 'csv', output)
    ).toString('utf8');
    const lines = csv.split('\n');
    expect(lines[0]).toBe('Date,Note,Present');
    expect(csv).toContain(`"'=HYPERLINK(""http://x"")"`);
    expect(csv).not.toContain('Grade 8 / 8-A');
    // Header + 2 data rows, then the label row padded to the header's 3 columns.
    expect(lines.slice(3)).toEqual([`# ${UNVERIFIED_FORMAT_LABEL},,`]);
  });

  it('CSV of every statutory report with a CSV format ends with its labels', async () => {
    for (const def of Object.values(STATUTORY_REPORTS)) {
      if (!def.formats.includes('csv')) continue;
      const lines = (await generateStatutoryBytes(def, 'csv', output)).toString('utf8').split('\n');
      const labels = lines.slice(3).map((l) => l.replace(/,+$/, ''));
      const status =
        def.formatSource.status === 'no-official-format'
          ? 'no official format prescribed'
          : UNVERIFIED_FORMAT_LABEL;
      expect(labels, def.key).toEqual([
        `# ${status}`,
        ...(def.money ? [`# ${NEEDS_CA_LABEL}`] : []),
      ]);
    }
    const tuition = (
      await generateStatutoryBytes(STATUTORY_REPORTS.tuition_fee_certificate, 'csv', output)
    ).toString('utf8');
    expect(tuition.trimEnd().endsWith(`# ${NEEDS_CA_LABEL},,`)).toBe(true);
  });

  it('PDF draws the preamble, every table and the label last', async () => {
    const text = pdfText(
      await generateStatutoryBytes(STATUTORY_REPORTS.pm_poshan_meal_counts, 'pdf', output),
    );
    expect(text).toContain('School: Sunrise \\(UDISE code 07040100417\\)');
    expect(text).toContain('Grade 8 / 8-A');
    expect(text).toContain('Export gaps');
    expect(text).toContain(UNVERIFIED_FORMAT_LABEL);
    expect(text).toContain('ProctiraERP statutory report - page 1 of 1');
  });

  it('PDF prints one certificate page per person for the tuition certificate', async () => {
    const buf = await generateStatutoryBytes(STATUTORY_REPORTS.tuition_fee_certificate, 'pdf', {
      ...output,
      pdfPages: [
        { heading: 'Tuition fee certificate', facts: [['Student', 'Asha Rao']], paragraphs: ['p'] },
        {
          heading: 'Tuition fee certificate',
          facts: [['Student', 'Ravi Kumar']],
          paragraphs: ['p'],
        },
      ],
    });
    expect(buf.toString('latin1')).toMatch(/\/Count 2 /);
    const text = pdfText(buf);
    expect(text).toContain('Asha Rao');
    expect(text).toContain('Ravi Kumar');
    expect(text).toContain(NEEDS_CA_LABEL);
  });
});
