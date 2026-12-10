/**
 * AIT-T13-007 — catalogue XLSX exports write numeric columns (counts, amounts
 * in cents, marks) as number cells (t="n") so spreadsheet totals and sorting
 * work. Text columns and header labels stay text.
 */
import { inflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { generateXlsx, type ReportTable } from './generators.js';

/** Reads one stored part of the zip written by xlsx-writer (local headers only). */
function zipPart(zip: Buffer, name: string): string {
  let offset = 0;
  while (zip.readUInt32LE(offset) === 0x04034b50) {
    const compressedSize = zip.readUInt32LE(offset + 18);
    const nameLength = zip.readUInt16LE(offset + 26);
    const extraLength = zip.readUInt16LE(offset + 28);
    const partName = zip.toString('utf8', offset + 30, offset + 30 + nameLength);
    const dataStart = offset + 30 + nameLength + extraLength;
    if (partName === name) {
      return inflateRawSync(zip.subarray(dataStart, dataStart + compressedSize)).toString('utf8');
    }
    offset = dataStart + compressedSize;
  }
  throw new Error(`zip part ${name} not found`);
}

function cells(sheetXml: string): Map<string, { type: string | null; xml: string }> {
  const out = new Map<string, { type: string | null; xml: string }>();
  for (const m of sheetXml.matchAll(/<c r="([A-Z]+\d+)"(?: t="([a-zA-Z]+)")?>(.*?)<\/c>/g)) {
    out.set(m[1]!, { type: m[2] ?? null, xml: m[3]! });
  }
  return out;
}

describe('catalogue XLSX numeric cells (AIT-T13-007)', () => {
  const table: ReportTable = {
    columns: [
      { name: 'grade', label: 'Grade' },
      { name: 'admissionNo', label: 'Admission no.' },
      { name: 'present', label: 'Present', numeric: true },
      { name: 'amountCents', label: 'Amount (cents)', numeric: true },
      { name: 'score', label: 'Marks', numeric: true },
    ],
    rows: [
      { grade: 'Class 1', admissionNo: '00123', present: 384, amountCents: '150000', score: -2.5 },
      { grade: 'Class 2', admissionNo: '00124', present: 0, amountCents: '0', score: null },
    ],
  };
  const sheet = cells(zipPart(generateXlsx(table, 'Attendance'), 'xl/worksheets/sheet1.xml'));

  it('writes numeric columns as number cells, including bigint amounts read as strings', () => {
    expect(sheet.get('C2')).toEqual({ type: 'n', xml: '<v>384</v>' });
    expect(sheet.get('D2')).toEqual({ type: 'n', xml: '<v>150000</v>' });
    expect(sheet.get('E2')).toEqual({ type: 'n', xml: '<v>-2.5</v>' });
    expect(sheet.get('C3')).toEqual({ type: 'n', xml: '<v>0</v>' });
  });

  it('keeps text columns, header labels and empty numeric cells as text', () => {
    expect(sheet.get('A2')?.type).toBe('inlineStr');
    // Leading zeros of a text id survive (never coerced to a number).
    expect(sheet.get('B2')).toEqual({ type: 'inlineStr', xml: '<is><t>00123</t></is>' });
    expect(sheet.get('C1')).toEqual({ type: 'inlineStr', xml: '<is><t>Present</t></is>' });
    expect(sheet.get('E3')?.type).toBe('inlineStr');
  });
});
