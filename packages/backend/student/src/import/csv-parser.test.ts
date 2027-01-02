/**
 * PRT-T09-8: CSV student import parses into the same rows as the .xlsx template.
 */
import { describe, expect, it } from 'vitest';

import {
  isLegacyXlsBuffer,
  isXlsxBuffer,
  parseCsvBuffer,
  parseImportBuffer,
} from './csv-parser.js';
import { createExcelWorkbook } from './excel-parser.js';

const csv = (text: string) => Buffer.from(text, 'utf8');

describe('parseCsvBuffer (PRT-T09-8)', () => {
  it('maps headers like the xlsx parser and keeps every cell as text', async () => {
    const result = await parseCsvBuffer(
      csv(
        '\uFEFFFirst Name,Last Name,Date Of Birth,National ID,Contact Phone,Guardian Name,Admission No\r\n' +
          'Asha,Rao,2012-05-14,007,09876543210,"Rao, Meena",A-1\r\n' +
          '\r\n' +
          '"Ravi ""RK""",Kumar,2011-11-02,,,,A-2\r\n',
      ),
    );
    expect(result.headerErrors).toEqual([]);
    expect(result.rows).toEqual([
      {
        rowNumber: 2,
        firstName: 'Asha',
        lastName: 'Rao',
        dateOfBirth: '2012-05-14',
        gender: undefined,
        nationalId: '007',
        nationality: undefined,
        contactPhone: '09876543210',
        contactEmail: undefined,
        guardianName: 'Rao, Meena',
        guardianPhone: undefined,
        institutionCode: undefined,
      },
      expect.objectContaining({ rowNumber: 4, firstName: 'Ravi "RK"', lastName: 'Kumar' }),
    ]);
  });

  it('keeps a quoted newline inside one cell and counts rows as records', async () => {
    const result = await parseCsvBuffer(
      csv(
        'first_name,last_name,date_of_birth,guardian_name\nA,B,2010-01-01,"line1\nline2"\nC,D,2010-01-02,\n',
      ),
    );
    expect(result.rows.map((r) => [r.rowNumber, r.guardianName])).toEqual([
      [2, 'line1\nline2'],
      [3, undefined],
    ]);
  });

  it('reports missing required columns, bad encoding and the row cap', async () => {
    expect((await parseCsvBuffer(csv('first_name,last_name\nA,B\n'))).headerErrors).toEqual([
      'Missing required column: date_of_birth',
    ]);
    expect((await parseCsvBuffer(Buffer.from([0x66, 0xff, 0x0a]))).headerErrors).toEqual([
      'CSV file must be UTF-8 encoded',
    ]);
    expect((await parseCsvBuffer(Buffer.from([0x50, 0x00, 0x01]))).headerErrors).toHaveLength(1);
    expect(
      (
        await parseCsvBuffer(csv('first_name,last_name,date_of_birth\nA,B,x\nC,D,y\n'), {
          maxRows: 1,
        })
      ).headerErrors,
    ).toEqual(['File has 2 data rows; the maximum is 1']);
    expect((await parseCsvBuffer(csv('first_name,"open\n'))).headerErrors[0]).toMatch(
      /Unterminated quoted cell/,
    );
  });
});

describe('parseImportBuffer (PRT-T09-8)', () => {
  it('reads an .xlsx workbook and a CSV file to the same rows', async () => {
    const workbook = await createExcelWorkbook();
    const sheet = workbook.addWorksheet('Students');
    sheet.addRow(['first_name', 'last_name', 'date_of_birth', 'national_id']);
    sheet.addRow(['Asha', 'Rao', '2012-05-14', 'N-1']);
    const xlsx = Buffer.from(await workbook.xlsx.writeBuffer());
    const fromXlsx = await parseImportBuffer(xlsx);
    const fromCsv = await parseImportBuffer(
      csv('first_name,last_name,date_of_birth,national_id\nAsha,Rao,2012-05-14,N-1\n'),
    );
    expect(isXlsxBuffer(xlsx)).toBe(true);
    expect(fromCsv).toEqual(fromXlsx);
  });

  it('recognises a legacy BIFF .xls by its signature', () => {
    const ole = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0]);
    expect(isLegacyXlsBuffer(ole)).toBe(true);
    expect(isLegacyXlsBuffer(csv('first_name'))).toBe(false);
  });
});
