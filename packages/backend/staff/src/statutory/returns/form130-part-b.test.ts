/**
 * PR-B7 Form 130 Part B PDF: one page per staff member, figures as text, labels in the
 * footer. Format unverified against official spec; needs CA verification.
 */
import { inspectPdf } from '@proctira/pdf-lite';
import { describe, expect, it } from 'vitest';
import { block } from './test-fixtures.js';
import { computeAnnualSalary } from './annual-salary.js';
import { buildForm130PartB, formatRupees } from './form130-part-b.js';

describe('Form 130 Part B', () => {
  it('groups rupees the Indian way', () => {
    expect(formatRupees(9_750_000)).toBe('97,500');
    expect(formatRupees(150_000_000)).toBe('15,00,000');
    expect(formatRupees(-1_234_567_800)).toBe('-1,23,45,678');
  });

  it('writes one page per employee with the Part B amounts and the labels', () => {
    const annual = computeAnnualSalary({
      taxYear: '2026-27',
      regime: 'new',
      blocks: Array.from({ length: 12 }, () =>
        block({ taxableGrossCents: 12_500_000, tdsCents: 812_500 }),
      ),
      declaration: null,
    });
    const pdf = buildForm130PartB(
      [
        { staffId: 'a', name: 'Asha Rao', pan: 'ABCDE1234F', annual },
        { staffId: 'b', name: 'Ravi', pan: '', annual },
      ],
      {
        taxYear: '2026-27',
        certificateForm: 'Form 130',
        act: 'Income-tax Act, 2025',
        salarySection: '392',
        deductorName: 'Sunrise School',
        tan: 'BLRS12345A',
      },
    );
    const info = inspectPdf(pdf);
    expect(info.pageCount).toBe(2);
    const text = info.literalStrings.join('\n');
    expect(text).toContain('Form 130 Part B (data) - tax year 2026-27');
    expect(text).toContain('Rs 15,00,000');
    expect(text).toContain('Rs 97,500');
    expect(text).toContain('ABCDE1234F');
    expect(text).toContain('PAN not on file');
    expect(text).toContain('Part A must be downloaded from TRACES');
    expect(text).toContain('needs CA verification');
    expect(text).toContain('format unverified against official spec');
  });
});
