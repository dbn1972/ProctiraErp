/**
 * Statutory PR-A: tuition fee certificate arithmetic (decision h) on fixed rows.
 * The FY window and payment status are applied in SQL (checked by the live
 * suite); this pins the tuition share, refunds, ad-hoc titles and rounding.
 */
import { describe, expect, it } from 'vitest';

import { NEEDS_CA_LABEL } from '../format-source.js';
import { fakePg } from '../fake-pg.test-helper.js';

import {
  isTuitionComponent,
  isTuitionTitle,
  loadTuitionCertificate,
  validateTuitionFilters,
} from './tuition-fee-certificate.js';

const T = '00000000-0000-4000-8000-0000000000a1';
const S1 = '00000000-0000-4000-8000-000000000001';
const S2 = '00000000-0000-4000-8000-000000000002';
const S3 = '00000000-0000-4000-8000-000000000003';
const FS = '00000000-0000-4000-8000-0000000000f1';
const CLASS = '00000000-0000-4000-8000-0000000000c1';

function client() {
  return fakePg([
    {
      match: /FROM students s/,
      rows: () => [
        {
          id: S1,
          first_name: 'Asha',
          last_name: 'Rao',
          admission_number: 'A1',
          custom_data: {},
          grade_name: 'Grade 8',
          class_name: '8-A',
        },
        {
          id: S2,
          first_name: 'Ravi',
          last_name: 'Kumar',
          admission_number: null,
          custom_data: { admissionNo: 'A2' },
          grade_name: 'Grade 8',
          class_name: '8-A',
        },
        {
          id: S3,
          first_name: 'Zoya',
          last_name: 'Khan',
          admission_number: 'A3',
          custom_data: {},
          grade_name: 'Grade 8',
          class_name: '8-A',
        },
      ],
    },
    {
      match: /FROM parent_fee_invoices i/,
      rows: () => [
        // Structure 10,000 = tuition 6,000 + transport 4,000; paid 5,000 in FY, refund 1,000.
        {
          id: 'i1',
          student_id: S1,
          title: 'Term 1',
          structure_id: FS,
          structure_cents: 1_000_000,
          paid_cents: '500000',
          receipts: 2,
          refund_cents: '100000',
        },
        // Ad-hoc "Tuition fee arrears" counts in full.
        {
          id: 'i2',
          student_id: S2,
          title: 'Tuition fee arrears',
          structure_id: null,
          structure_cents: null,
          paid_cents: 33_333,
          receipts: 1,
          refund_cents: 0,
        },
        // Ad-hoc "Transport" never counts; "tuitions" is not the word "tuition".
        {
          id: 'i3',
          student_id: S2,
          title: 'Transport',
          structure_id: null,
          structure_cents: null,
          paid_cents: 90_000,
          receipts: 1,
          refund_cents: 0,
        },
        {
          id: 'i4',
          student_id: S3,
          title: 'Private tuitions',
          structure_id: null,
          structure_cents: null,
          paid_cents: 90_000,
          receipts: 1,
          refund_cents: 0,
        },
      ],
    },
    {
      match: /FROM fee_structure_components fc/,
      rows: () => [
        { structure_id: FS, name: 'Tuition Fee', amount_cents: 600_000 },
        { structure_id: FS, name: 'Transport', amount_cents: 400_000 },
      ],
    },
  ]);
}

describe('tuition_fee_certificate', () => {
  it('matches tuition by component name and by the word in ad-hoc titles', () => {
    expect(isTuitionComponent('Annual TUITION fee')).toBe(true);
    expect(isTuitionComponent('Development')).toBe(false);
    expect(isTuitionTitle('Tuition fee Q1')).toBe(true);
    expect(isTuitionTitle('Private tuitions')).toBe(false);
  });

  it('needs a financial year and one scope filter', () => {
    expect(() => validateTuitionFilters({ classId: CLASS })).toThrow(/financialYear/);
    expect(() => validateTuitionFilters({ financialYear: '2026-28', classId: CLASS })).toThrow(
      /financialYear/,
    );
    expect(() => validateTuitionFilters({ financialYear: '2026-27' })).toThrow(
      /studentId\|classId\|institutionId/,
    );
    expect(() =>
      validateTuitionFilters({ financialYear: '2026-27', classId: CLASS }),
    ).not.toThrow();
  });

  it('counts (payments - refunds) x tuition share, rounded to the rupee, one row per paying student', async () => {
    const c = client();
    const out = await loadTuitionCertificate(
      c,
      T,
      { financialYear: '2026-27', classId: CLASS },
      { timeZone: 'Asia/Kolkata' },
    );
    const rows = out.sheets[0]!.table.rows;
    expect(rows).toEqual([
      {
        studentId: S1,
        studentName: 'Asha Rao',
        admissionNo: 'A1',
        class: 'Grade 8 / 8-A',
        financialYear: '2026-27',
        tuitionPaidRupees: 2400, // (5,000 - 1,000) x 0.6
        receiptsCounted: 2,
        componentsCounted: 'Tuition Fee',
      },
      {
        studentId: S2,
        studentName: 'Ravi Kumar',
        admissionNo: 'A2',
        class: 'Grade 8 / 8-A',
        financialYear: '2026-27',
        tuitionPaidRupees: 333, // 333.33 rounded
        receiptsCounted: 1,
        componentsCounted: 'invoice "Tuition fee arrears"',
      },
    ]);
    expect(out.pdfPages).toHaveLength(2);
    expect(out.pdfPages![0]!.paragraphs.join(' ')).toContain(NEEDS_CA_LABEL);
    expect(out.pdfPages![0]!.paragraphs.join(' ')).toContain('Income-tax Act, 2025');
    const invoiceCall = c.calls.find((x) => /FROM parent_fee_invoices i/.test(x.text))!;
    expect(invoiceCall.values.slice(2)).toEqual(['Asia/Kolkata', '2026-04-01', '2027-03-31']);
    expect(invoiceCall.text).toMatch(/p\.status = 'succeeded'/);
    expect(invoiceCall.text).toMatch(/r\.status = 'posted'/);
  });

  it('cites s.80C of the 1961 Act for FY 2025-26', async () => {
    const out = await loadTuitionCertificate(
      client(),
      T,
      { financialYear: '2025-26', studentId: S1 },
      { timeZone: 'Asia/Kolkata' },
    );
    expect(out.preamble.join(' ')).toContain('s.80C of the Income-tax Act, 1961');
  });
});
