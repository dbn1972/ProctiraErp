import { deflateRawSync } from 'node:zlib';

import { describe, expect, it } from 'vitest';

import {
  csvObjects,
  htmlLabelled,
  htmlListItems,
  htmlTableRows,
  parseCsv,
  pdfLiteralStrings,
  pdfPageCount,
  readXlsx,
  readZip,
} from './parse.js';

/** Minimal zip writer for fixtures (stored or deflated entries). */
function zip(files: Array<{ name: string; data: string; deflate?: boolean }>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const f of files) {
    const raw = Buffer.from(f.data, 'utf8');
    const body = f.deflate ? deflateRawSync(raw) : raw;
    const name = Buffer.from(f.name, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(f.deflate ? 8 : 0, 8);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(f.deflate ? 8 : 0, 10);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, body);
    centrals.push(central, name);
    offset += 30 + name.length + body.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

describe('parseCsv', () => {
  it('handles quotes, doubled quotes, embedded commas and newlines, CRLF', () => {
    const t = parseCsv('a,b,c\r\n1,"x, y","he said ""hi"""\n2,"multi\nline",\n');
    expect(t.header).toEqual(['a', 'b', 'c']);
    expect(t.rows).toEqual([
      ['1', 'x, y', 'he said "hi"'],
      ['2', 'multi\nline', ''],
    ]);
    expect(csvObjects(t)[1]).toEqual({ a: '2', b: 'multi\nline', c: '' });
  });
  it('keeps a formula-guard quote as data and parses a header-only file', () => {
    expect(parseCsv("n\n'=SUM(A1)").rows).toEqual([["'=SUM(A1)"]]);
    expect(parseCsv('a,b')).toEqual({ header: ['a', 'b'], rows: [] });
  });
  it('rejects ragged rows and an unterminated quote', () => {
    expect(() => parseCsv('a,b\n1')).toThrow(/1 fields/);
    expect(() => parseCsv('a\n"open')).toThrow(/quoted/);
  });
});

describe('readXlsx', () => {
  const sheet = `<worksheet><sheetData>
    <row r="1"><c r="A1" t="inlineStr"><is><t>Name</t></is></c><c r="B1" t="s"><v>0</v></c></row>
    <row r="2"><c r="A2" t="inlineStr"><is><t>A &amp; B</t></is></c><c r="C2"><v>42</v></c></row>
  </sheetData></worksheet>`;
  it('reads inline strings, shared strings and typed numbers, padding skipped columns', () => {
    const buf = zip([
      { name: 'xl/sharedStrings.xml', data: '<sst><si><t>Amount</t></si></sst>' },
      { name: 'xl/worksheets/sheet1.xml', data: sheet, deflate: true },
    ]);
    const rows = readXlsx(buf);
    expect(rows[0]!.map((c) => c.value)).toEqual(['Name', 'Amount']);
    expect(rows[1]!.map((c) => [c.value, c.type])).toEqual([
      ['A & B', 'string'],
      ['', 'other'],
      ['42', 'number'],
    ]);
  });
  it('readZip rejects a non-zip buffer', () => {
    expect(() => readZip(Buffer.from('not a zip at all, definitely not'))).toThrow(/zip/);
  });
});

describe('pdf and html text', () => {
  it('extracts Tj literal strings with escapes and counts pages', () => {
    const pdf = Buffer.from(
      '%PDF-1.4\n1 0 obj << /Type /Pages >> endobj\n2 0 obj << /Type /Page >> endobj\nBT (Roll \\(No\\)) Tj (A\\\\B) Tj ET\n%%EOF',
      'latin1',
    );
    expect(pdfLiteralStrings(pdf)).toEqual(['Roll (No)', 'A\\B']);
    expect(pdfPageCount(pdf)).toBe(1);
    expect(() => pdfLiteralStrings(Buffer.from('<html>'))).toThrow(/PDF/);
  });
  it('reads table rows, list items and labelled paragraphs with entities decoded', () => {
    const html =
      '<p>Student: s-1</p><table><tbody><tr><td>N1</td><td>Asha &amp; Co</td></tr></tbody></table><ul><li>ENG: 88</li></ul>';
    expect(htmlTableRows(html)).toEqual([['N1', 'Asha & Co']]);
    expect(htmlListItems(html)).toEqual(['ENG: 88']);
    expect(htmlLabelled(html)).toEqual({ Student: 's-1' });
  });
});
