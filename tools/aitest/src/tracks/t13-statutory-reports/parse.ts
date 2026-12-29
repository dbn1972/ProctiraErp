/**
 * Output parsers for report reconciliation. Each parser reads the bytes the
 * gateway returned, independent of the code that generated them:
 * - CSV: RFC 4180 (quoted fields, doubled quotes, embedded commas/newlines).
 * - XLSX: a zip reader (central directory + raw inflate) and the first sheet's
 *   cells, keeping each cell's type so numbers stored as text are visible.
 * - PDF: literal strings shown with `Tj` (uncompressed content streams), so
 *   PDF checks are text-level only.
 * - HTML: table rows and list items with entities decoded.
 */
import { inflateRawSync } from 'node:zlib';

export type CsvTable = { header: string[]; rows: string[][] };

/** RFC 4180 parser. Accepts LF or CRLF line ends and an optional trailing newline. */
export function parseCsv(text: string): CsvTable {
  const records: string[][] = [];
  let field = '';
  let record: string[] = [];
  let quoted = false;
  let i = 0;
  let sawAny = false;
  while (i < text.length) {
    const ch = text[i]!;
    sawAny = true;
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        quoted = false;
        i += 1;
        continue;
      }
      field += ch;
      i += 1;
      continue;
    }
    if (ch === '"' && field.length === 0) {
      quoted = true;
      i += 1;
      continue;
    }
    if (ch === ',') {
      record.push(field);
      field = '';
      i += 1;
      continue;
    }
    if (ch === '\r' && text[i + 1] === '\n') {
      i += 1;
      continue;
    }
    if (ch === '\n') {
      record.push(field);
      records.push(record);
      record = [];
      field = '';
      i += 1;
      sawAny = false;
      continue;
    }
    field += ch;
    i += 1;
  }
  if (quoted) throw new Error('CSV ends inside a quoted field');
  if (sawAny || field.length > 0 || record.length > 0) {
    record.push(field);
    records.push(record);
  }
  const [header = [], ...rows] = records;
  for (const [n, r] of rows.entries()) {
    if (r.length !== header.length) {
      throw new Error(`CSV row ${n + 1} has ${r.length} fields, header has ${header.length}`);
    }
  }
  return { header, rows };
}

/** Rows as objects keyed by header. */
export function csvObjects(t: CsvTable): Array<Record<string, string>> {
  return t.rows.map((r) => Object.fromEntries(t.header.map((h, i) => [h, r[i] ?? ''])));
}

/** Minimal zip reader: entries by name, stored (0) or deflated (8). */
export function readZip(buf: Buffer): Map<string, Buffer> {
  const eocdSig = 0x06054b50;
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i -= 1) {
    if (buf.readUInt32LE(i) === eocdSig) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('not a zip file (no end of central directory)');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out = new Map<string, Buffer>();
  for (let n = 0; n < count; n += 1) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('bad central directory entry');
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOff = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const start = localOff + 30 + lNameLen + lExtraLen;
    const data = buf.subarray(start, start + compSize);
    if (method === 0) out.set(name, Buffer.from(data));
    else if (method === 8) out.set(name, inflateRawSync(data));
    else throw new Error(`zip entry ${name}: unsupported method ${method}`);
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

export function decodeXml(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&amp;/g, '&');
}

export type XlsxCell = {
  ref: string;
  type: 'string' | 'number' | 'boolean' | 'other';
  value: string;
};

function colIndex(ref: string): number {
  const letters = /^[A-Z]+/.exec(ref)?.[0] ?? 'A';
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

function sharedStrings(zip: Map<string, Buffer>): string[] {
  const shared: string[] = [];
  const sst = zip.get('xl/sharedStrings.xml')?.toString('utf8');
  if (sst) {
    for (const m of sst.matchAll(/<si>([\s\S]*?)<\/si>/g)) {
      shared.push(
        [...m[1]!.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((t) => decodeXml(t[1]!)).join(''),
      );
    }
  }
  return shared;
}

function sheetRows(xml: string, shared: readonly string[]): XlsxCell[][] {
  const rows: XlsxCell[][] = [];
  for (const rm of xml.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)) {
    const row: XlsxCell[] = [];
    for (const cm of rm[1]!.matchAll(/<c\s+([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = cm[1]!;
      const body = cm[2] ?? '';
      const ref = /r="([A-Z]+\d+)"/.exec(attrs)?.[1] ?? '';
      const t = /t="([a-zA-Z]+)"/.exec(attrs)?.[1];
      let cell: XlsxCell;
      if (t === 'inlineStr') {
        const text = [...body.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((x) => decodeXml(x[1]!));
        cell = { ref, type: 'string', value: text.join('') };
      } else if (t === 's') {
        const idx = Number(/<v>([\s\S]*?)<\/v>/.exec(body)?.[1] ?? '-1');
        cell = { ref, type: 'string', value: shared[idx] ?? '' };
      } else if (t === 'b') {
        cell = { ref, type: 'boolean', value: /<v>([\s\S]*?)<\/v>/.exec(body)?.[1] ?? '' };
      } else if (t === undefined || t === 'n') {
        const v = /<v>([\s\S]*?)<\/v>/.exec(body)?.[1];
        cell = { ref, type: v === undefined ? 'other' : 'number', value: v ?? '' };
      } else {
        cell = { ref, type: 'other', value: decodeXml(/<v>([\s\S]*?)<\/v>/.exec(body)?.[1] ?? '') };
      }
      const idx = colIndex(ref);
      while (row.length < idx) row.push({ ref: '', type: 'other', value: '' });
      row.push(cell);
    }
    rows.push(row);
  }
  return rows;
}

/** First worksheet as rows of typed cells (inline strings, shared strings, numbers). */
export function readXlsx(buf: Buffer): XlsxCell[][] {
  const zip = readZip(buf);
  const sheetName = [...zip.keys()]
    .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/.test(k))
    .sort()[0];
  if (!sheetName) throw new Error('xlsx has no worksheet');
  return sheetRows(zip.get(sheetName)!.toString('utf8'), sharedStrings(zip));
}

/**
 * Every worksheet by its tab name (statutory workbooks). Tab names come from
 * xl/workbook.xml and parts from xl/_rels/workbook.xml.rels.
 */
export function readXlsxSheets(buf: Buffer): Map<string, XlsxCell[][]> {
  const zip = readZip(buf);
  const shared = sharedStrings(zip);
  const workbook = zip.get('xl/workbook.xml')?.toString('utf8') ?? '';
  const rels = zip.get('xl/_rels/workbook.xml.rels')?.toString('utf8') ?? '';
  const target = new Map<string, string>();
  for (const m of rels.matchAll(/<Relationship\s+([^>]*?)\/>/g)) {
    const id = /Id="([^"]+)"/.exec(m[1]!)?.[1];
    const t = /Target="([^"]+)"/.exec(m[1]!)?.[1];
    if (id && t) target.set(id, `xl/${t.replace(/^\/?xl\//, '')}`);
  }
  const out = new Map<string, XlsxCell[][]>();
  for (const m of workbook.matchAll(/<sheet\s+([^>]*?)\/>/g)) {
    const name = decodeXml(/name="([^"]+)"/.exec(m[1]!)?.[1] ?? '');
    const rid = /r:id="([^"]+)"/.exec(m[1]!)?.[1] ?? '';
    const part = zip.get(target.get(rid) ?? '');
    if (part) out.set(name, sheetRows(part.toString('utf8'), shared));
  }
  return out;
}

/** Literal strings drawn with `(…) Tj` in uncompressed PDF content streams. */
export function pdfLiteralStrings(buf: Buffer): string[] {
  const text = buf.toString('latin1');
  if (!text.startsWith('%PDF-')) throw new Error('not a PDF');
  const out: string[] = [];
  for (const m of text.matchAll(/\(((?:\\.|[^\\)])*)\)\s*Tj/g)) {
    out.push(
      m[1]!
        .replace(/\\([0-7]{1,3})/g, (_, o: string) => String.fromCharCode(parseInt(o, 8)))
        .replace(/\\([\\()nrt])/g, (_, c: string) => ({ n: '\n', r: '\r', t: '\t' })[c] ?? c),
    );
  }
  return out;
}

export function pdfPageCount(buf: Buffer): number {
  return (buf.toString('latin1').match(/\/Type\s*\/Page(?!s)/g) ?? []).length;
}

export function decodeHtml(s: string): string {
  return s
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .trim();
}

/** `<tbody>` rows of the first table as decoded cell text. */
export function htmlTableRows(html: string): string[][] {
  const body = /<tbody>([\s\S]*?)<\/tbody>/.exec(html)?.[1] ?? '';
  return [...body.matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map((r) =>
    [...r[1]!.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((c) => decodeHtml(c[1]!)),
  );
}

export function htmlListItems(html: string): string[] {
  return [...html.matchAll(/<li>([\s\S]*?)<\/li>/g)].map((m) => decodeHtml(m[1]!));
}

/** `<p>Label: value</p>` paragraphs as a map. */
export function htmlLabelled(html: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of html.matchAll(/<p>([^<:]+):\s*([\s\S]*?)<\/p>/g))
    out[m[1]!.trim()] = decodeHtml(m[2]!);
  return out;
}
