/**
 * PRT-T09-8: CSV input for the student bulk import.
 *
 * A legacy register exported as CSV is parsed into the same rows as the .xlsx
 * template: the header row names the columns (case and spacing as in
 * {@link parseExcelBuffer}), the data rows follow, and every cell stays text, so
 * phone numbers and ids keep their leading zeros. Cells are tokenised per
 * RFC 4180 (quoted cells may hold commas, doubled quotes and newlines). Row
 * numbers count CSV records with the header as row 1, as a spreadsheet shows them.
 */
import {
  EXPECTED_HEADERS,
  parseExcelBuffer,
  type HeaderName,
  type ParseResult,
} from './excel-parser.js';
import { MAX_IMPORT_ROWS, type ImportParseLimits, type ImportStudentRow } from './types.js';

/** True when the buffer is a ZIP container (.xlsx). */
export function isXlsxBuffer(buffer: Buffer): boolean {
  return buffer.length >= 4 && buffer.subarray(0, 2).toString('latin1') === 'PK';
}

/** OLE compound file signature of a legacy BIFF `.xls` workbook. */
const OLE_SIGNATURE = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);

export function isLegacyXlsBuffer(buffer: Buffer): boolean {
  return buffer.length >= OLE_SIGNATURE.length && buffer.subarray(0, 8).equals(OLE_SIGNATURE);
}

/** Parse an upload that is either an .xlsx workbook or a UTF-8 CSV file. */
export function parseImportBuffer(
  buffer: Buffer,
  overrides: Partial<ImportParseLimits> = {},
): Promise<ParseResult> {
  if (isXlsxBuffer(buffer)) return parseExcelBuffer(buffer, overrides);
  return Promise.resolve(parseCsvBuffer(buffer, overrides));
}

interface CsvRecord {
  /** 1-based record number; blank records are counted but not returned. */
  recordNumber: number;
  cells: string[];
}

function tokenize(text: string): { records: CsvRecord[]; error?: string } {
  const records: CsvRecord[] = [];
  let cells: string[] = [];
  let current = '';
  let inQuotes = false;
  let recordNumber = 1;
  const endRecord = () => {
    cells.push(current.trim());
    if (cells.some((c) => c.length > 0)) records.push({ recordNumber, cells });
    cells = [];
    current = '';
    recordNumber += 1;
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          current += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      cells.push(current.trim());
      current = '';
    } else if (ch === '\n') {
      endRecord();
    } else {
      current += ch;
    }
  }
  if (inQuotes) {
    return { records, error: `Unterminated quoted cell starting in row ${recordNumber}` };
  }
  if (current.length > 0 || cells.length > 0) endRecord();
  return { records };
}

function headerKey(cell: string): string {
  return cell.trim().toLowerCase().replace(/\s+/g, '_');
}

/** Parse a UTF-8 CSV buffer into student import rows (same contract as the .xlsx parser). */
export function parseCsvBuffer(
  buffer: Buffer,
  overrides: Partial<ImportParseLimits> = {},
): ParseResult {
  const maxRows = overrides.maxRows ?? MAX_IMPORT_ROWS;
  if (buffer.includes(0)) {
    return { rows: [], headerErrors: ['File is not an .xlsx workbook or a UTF-8 CSV file'] };
  }
  const decoded = new TextDecoder('utf-8', { fatal: false }).decode(buffer);
  if (decoded.includes('\uFFFD')) {
    return { rows: [], headerErrors: ['CSV file must be UTF-8 encoded'] };
  }
  const text = decoded.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const { records, error } = tokenize(text);
  if (error) return { rows: [], headerErrors: [error] };
  const header = records[0];
  if (!header) return { rows: [], headerErrors: ['CSV file is empty'] };

  const dataRecords = records.slice(1);
  if (dataRecords.length > maxRows) {
    return {
      rows: [],
      headerErrors: [`File has ${dataRecords.length} data rows; the maximum is ${maxRows}`],
    };
  }

  const headers = header.cells.map(headerKey);
  const headerErrors: string[] = [];
  for (const required of ['first_name', 'last_name', 'date_of_birth'] as const) {
    if (!headers.includes(required)) headerErrors.push(`Missing required column: ${required}`);
  }
  if (headerErrors.length > 0) return { rows: [], headerErrors };

  const columnMap = new Map<HeaderName, number>();
  for (const name of EXPECTED_HEADERS) {
    const idx = headers.indexOf(name);
    if (idx !== -1) columnMap.set(name, idx);
  }

  const rows: ImportStudentRow[] = dataRecords.map(({ recordNumber, cells }) => {
    const value = (name: HeaderName): string => {
      const idx = columnMap.get(name);
      return idx === undefined ? '' : (cells[idx] ?? '');
    };
    return {
      rowNumber: recordNumber,
      firstName: value('first_name'),
      lastName: value('last_name'),
      dateOfBirth: value('date_of_birth'),
      gender: value('gender') || undefined,
      nationalId: value('national_id') || undefined,
      nationality: value('nationality') || undefined,
      contactPhone: value('contact_phone') || undefined,
      contactEmail: value('contact_email') || undefined,
      guardianName: value('guardian_name') || undefined,
      guardianPhone: value('guardian_phone') || undefined,
      institutionCode: value('institution_code') || undefined,
    };
  });
  return { rows, headerErrors: [] };
}
